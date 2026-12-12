import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recomputeHourlyStatsBatch } from '../src/uptime';
import { runMonitoringCycle } from '../src/monitor';
import { DB_NOW, envFor, expire, expireOnDatabaseClock, instrument, localD1 } from './final-closure/support';

describe('M1.6.2 C01–C06 real D1 concurrency', () => {
  let local: Awaited<ReturnType<typeof localD1>>;
  let db: D1Database;
  const h = Date.UTC(2025, 0, 1);
  beforeAll(async () => { local = await localD1(); db = local.db; });
  afterAll(async () => { await local?.proxy.dispose(); });
  beforeEach(async () => {
    await db.batch(['DELETE FROM checks', 'DELETE FROM hourly_stats', 'DELETE FROM monitor_state',
      "INSERT INTO monitor_state (id,status) VALUES (1,'unknown')"].map(s => db.prepare(s)));
    await db.prepare('INSERT INTO checks (checked_at,ok,response_time_ms) VALUES (?,1,50),(?,1,50)').bind(h,h+60000).run();
    await db.prepare('INSERT INTO hourly_stats (hour_start) VALUES (?)').bind(h).run();
  });
  const row = () => db.prepare('SELECT * FROM hourly_stats WHERE hour_start=?').bind(h).first<Record<string,number>>();
  const owner = () => db.prepare('SELECT backfill_lock_owner AS owner FROM monitor_state WHERE id=1').first<{owner:string|null}>();
  const isWrite = (sql: string[]) => sql.some(s => s.includes('UPDATE hourly_stats'));

  it('C01 expires during computation; rejects every aggregate write', async () => {
    const measured = instrument(db);
    const r = await recomputeHourlyStatsBatch(measured.db, Date.now, 1, async () => {
      expect((await owner())?.owner).toBeTruthy(); await expire(db);
    });
    expect(r.processedHours).toBe(0); expect(r.staleRejectedHours).toBe(1);
    expect((await row())?.engine_version).toBe(0);
    expect((await row())?.revision).toBe(0);
  });

  async function delayed(mutate = false) {
    let aggregateChanges = -1;
    const wrapped = instrument(db, {
      // The real statements have already been prepared AND bound at this boundary.
      beforeBatch: async sql => { if(isWrite(sql)) await expireOnDatabaseClock(db); },
      transform: sql => mutate ? sql.replace(/backfill_lock_until > CAST\(\(julianday\('now'\) - 2440587\.5\) \* 86400000 AS INTEGER\)/g, 'backfill_lock_until > 0') : sql,
    });
    const r = await recomputeHourlyStatsBatch(wrapped.db, Date.now, 1);
    aggregateChanges = wrapped.records.filter(r=>r.sql.includes('UPDATE hourly_stats')).reduce((n,r)=>n+r.changes,0);
    return {r,aggregateChanges};
  }
  it('C02 expiry between prepared/bound SQL and execution rejects changes=0', async () => {
    const {r,aggregateChanges} = await delayed();
    expect(r.processedHours).toBe(0); expect(r.staleRejectedHours).toBe(1); expect(aggregateChanges).toBe(0);
  });
  it('C02 mutation control detects disabled execution-time expiry guard', async () => {
    const {r,aggregateChanges} = await delayed(true);
    expect(r.processedHours).toBe(1); expect(aggregateChanges).toBe(1);
  });

  async function competing(mutate = false) {
    let bValue = -1;
    const a = instrument(db, {
      transform: sql => mutate && sql.includes('UPDATE hourly_stats') ? sql
        .replace('AND revision = ?', 'AND ? IS NOT NULL')
        .replace(/AND EXISTS \(SELECT 1 FROM monitor_state[^\n]+\)/, 'AND ? IS NOT NULL') : sql,
      beforeBatch: async sql => {
        if(!isWrite(sql)) return;
        expect((await row())?.available_ms).toBe(0);
        await expire(db);
        await db.prepare('UPDATE checks SET checked_at=? WHERE checked_at=?').bind(h+30000,h+60000).run();
        const b = await recomputeHourlyStatsBatch(db,Date.now,1);
        expect(b.processedHours).toBe(1);
        bValue=(await row())!.available_ms!;
        expect(bValue).toBe(30000);
      },
    });
    const result = await recomputeHourlyStatsBatch(a.db,Date.now,1);
    const changes=a.records.filter(r=>r.sql.includes('UPDATE hourly_stats')).reduce((n,r)=>n+r.changes,0);
    expect(changes).toBe(mutate?1:0);
    return {result,bValue,final:await row()};
  }
  it('C03 B saves distinct actual aggregate, resumed A cannot overwrite B', async () => {
    const {result,final,bValue}=await competing();
    expect(result.staleRejectedHours).toBe(1); expect(result.processedHours).toBe(0);
    expect(final?.available_ms).toBe(bValue); expect(final?.revision).toBe(1);
  });
  it('C03 mutation control detects stale overwrite when owner/revision guards are removed', async () => {
    const {result,final,bValue}=await competing(true);
    expect(result.processedHours).toBe(1); expect(final?.available_ms).toBe(60000);
    expect(final?.available_ms).not.toBe(bValue); expect(final?.revision).toBe(2);
  });
  it('C04 expired A cannot release a live B lease', async () => {
    const r=await recomputeHourlyStatsBatch(db,Date.now,1,async()=>{
      await expire(db);
      await db.prepare(`UPDATE monitor_state SET backfill_lock_owner='B',backfill_lock_until=${DB_NOW}+45000 WHERE id=1`).run();
    });
    expect(r.processedHours).toBe(0); expect((await owner())?.owner).toBe('B');
    expect((await row())?.revision).toBe(0);
  });
  for(const empty of [true,false]) it(`F30 completion guard rejects expired lease (${empty?'empty':'last portion'} path)`,async()=>{
    if(empty)await db.prepare('UPDATE hourly_stats SET engine_version=1').run();
    const guarded=instrument(db,{beforeRun:async sql=>{
      if(sql.includes('SET uptime_engine_version'))await expireOnDatabaseClock(db);
    }});
    await recomputeHourlyStatsBatch(guarded.db,Date.now,1);
    const writes=guarded.records.filter(r=>r.sql.includes('SET uptime_engine_version'));
    expect(writes).toHaveLength(1);expect(writes[0]!.changes).toBe(0);
    expect(await db.prepare('SELECT backfill_completed_at FROM monitor_state WHERE id=1').first('backfill_completed_at')).toBeNull();
    expect((await owner())?.owner).toBeTruthy(); // expired caller cannot release even its own expired lease
  });

  it('C05 real monitoring revises aggregate; old recovery writes zero rows', async () => {
    const r=await recomputeHourlyStatsBatch(db,Date.now,1,async()=>{
      const cycle=await runMonitoringCycle(envFor(db),()=>h+120000,async()=>new Response('OK'),h+120000);
      expect(cycle.committed).toBe(true);
      expect((await row())?.revision).toBe(1);
    });
    expect(r.staleRejectedHours).toBe(1); expect(r.processedHours).toBe(0);
    expect((await row())?.total_checks).toBe(1);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM checks').first('n')).toBe(3);
    const fresh=await recomputeHourlyStatsBatch(db,Date.now,1);
    expect(fresh.processedHours).toBe(1); expect((await row())?.total_checks).toBe(3);
  });
  it('C06 crashed execution leaves lease; SQL expiry permits safe continuation and repeat', async () => {
    const crashed=instrument(db,{beforeBatch:async sql=>{if(isWrite(sql)) throw new Error('crash');},
      transform:sql=>sql.includes('SET backfill_lock_owner = NULL')?sql.replace('WHERE id = 1','WHERE id = 0'):sql});
    await expect(recomputeHourlyStatsBatch(crashed.db,Date.now,1)).rejects.toThrow('crash');
    expect((await owner())?.owner).toBeTruthy(); expect((await row())?.revision).toBe(0);
    expect((await recomputeHourlyStatsBatch(db,Date.now,1)).skippedDueToLock).toBe(true);
    await expire(db);
    expect((await recomputeHourlyStatsBatch(db,Date.now,1)).processedHours).toBe(1);
    expect((await recomputeHourlyStatsBatch(db,Date.now,1)).processedHours).toBe(0);
    expect((await row())?.total_checks).toBe(2); expect((await row())?.revision).toBe(1);
  });
});
