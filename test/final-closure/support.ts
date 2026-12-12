import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import type { Env } from '../../src/types';

export async function localD1() {
  const proxy = await getPlatformProxy<Env>({ configPath: resolve('wrangler.example.toml'), persist: false });
  const db = proxy.env.DB;
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    for (const sql of readFileSync(`migrations/${file}`, 'utf8').replace(/^--.*$/gm, '').split(';').filter(s => s.trim())) {
      await db.prepare(sql).run();
    }
  }
  return { proxy, db };
}
export function envFor(DB: D1Database): Env {
  return { DB, MONITOR_URL: 'https://example.com/health', MONITOR_HOST: 'example.com', TIMEZONE: 'Asia/Yekaterinburg',
    CHECK_TIMEOUT_MS: '10000', FAILURE_THRESHOLD: '3', RECOVERY_THRESHOLD: '2', RETENTION_DAYS: '365',
    TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_WEBHOOK_SECRET: 'test', ALLOWED_TELEGRAM_USER_ID: '1' };
}
export interface Metrics { queries: number; rowsRead: number; rowsWritten: number; sqlMs: number; changes: number; missingMeta: number; wallMs: number }
export function instrument(real: D1Database, options: {
  beforeRun?: (sql: string) => Promise<void>;
  beforeBatch?: (sql: string[]) => Promise<void>;
  transform?: (sql: string) => string;
} = {}) {
  let metrics: Metrics;
  const records: Array<{sql:string;changes:number;rowsRead:number;rowsWritten:number}> = [];
  const reset = () => { metrics = { queries: 0, rowsRead: 0, rowsWritten: 0, sqlMs: 0, changes: 0, missingMeta: 0, wallMs: 0 }; };
  reset();
  const info = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();
  const record = (r: D1Result, sql: string) => {
    records.push({sql,changes:r.meta.changes ?? 0,rowsRead:r.meta.rows_read ?? 0,rowsWritten:r.meta.rows_written ?? 0});
    metrics.queries++;
    for (const k of ['rows_read', 'rows_written', 'duration'] as const) if (typeof r.meta[k] !== 'number') metrics.missingMeta++;
    metrics.rowsRead += r.meta.rows_read ?? 0; metrics.rowsWritten += r.meta.rows_written ?? 0;
    metrics.sqlMs += r.meta.duration ?? 0; metrics.changes += r.meta.changes ?? 0;
  };
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const wrapped = {
      bind(...values: unknown[]) { return wrap(stmt.bind(...values), sql); },
      async all() { const r = await stmt.all(); record(r, sql); return r; },
      async run() { await options.beforeRun?.(sql); const r = await stmt.run(); record(r, sql); return r; },
      async first(column?: string) { const r = await stmt.all<Record<string, unknown>>(); record(r, sql); const row = r.results[0] ?? null; return column ? row?.[column] ?? null : row; },
      async raw(options?: { columnNames?: boolean }) {
        const r = await stmt.all<Record<string, unknown>>(); record(r, sql);
        const rows = r.results.map(row => Object.values(row));
        return options?.columnNames && r.results[0] ? [Object.keys(r.results[0]), ...rows] : rows;
      },
    } as D1PreparedStatement;
    info.set(wrapped, { stmt, sql }); return wrapped;
  };
  const db = {
    prepare(sql: string) { return wrap(real.prepare(options.transform?.(sql) ?? sql), sql); },
    async batch(statements: D1PreparedStatement[]) {
      const items = statements.map(s => { const i = info.get(s); if (!i) throw new Error('Uninstrumented statement'); return i; });
      await options.beforeBatch?.(items.map(i => i.sql));
      const results = await real.batch(items.map(i => i.stmt)); results.forEach((r,i)=>record(r,items[i]!.sql)); return results;
    },
  } as D1Database;
  return { db, reset, records, snapshot: () => ({ ...metrics }), async measure<T>(fn: () => Promise<T>) {
    reset(); const t = performance.now(); const value = await fn(); metrics.wallMs = performance.now() - t;
    return { value, metrics: { ...metrics } };
  } };
}
export const DB_NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
export async function expire(db: D1Database) {
  await db.prepare(`UPDATE monitor_state SET backfill_lock_until = ${DB_NOW} - 1 WHERE id = 1`).run();
}

export async function expireOnDatabaseClock(db: D1Database) {
  await db.prepare(`UPDATE monitor_state SET backfill_lock_until = ${DB_NOW}+25 WHERE id=1`).run();
  const deadline=Date.now()+5000;
  while(true) {
    const row=await db.prepare(`SELECT backfill_lock_until <= ${DB_NOW} AS expired FROM monitor_state WHERE id=1`).first<{expired:number}>();
    if(row?.expired===1)return;
    if(Date.now()>deadline)throw new Error('Database clock failed to advance');
  }
}
