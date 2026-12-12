import { writeFileSync } from 'node:fs';
import { expect,it } from 'vitest';
import { calculateUptimeFromEngine,recomputeHourlyStatsBatch } from '../src/uptime';
import { cleanupOldRecords,runMonitoringCycle } from '../src/monitor';
import { handleTelegramWebhook } from '../src/telegram';
import { runScheduledTasks } from '../src/index';
import { handleHelpCommand,handleHistoryCommand,handleStatusCommand,handleUptimeCommand } from '../src/commands';
import { END,history,MINUTES,START } from './final-closure/history';
import { envFor,instrument,localD1,type Metrics } from './final-closure/support';

it('M1.6.2 full 365-day real D1: R01–R05, independent oracle, complete operation metrics', {timeout:1800000}, async()=>{
 const local=await localD1();const db=local.db;let measured=instrument(db);let env=envFor(measured.db);
 const metrics:Record<string,Metrics>={};
 try {
  const data=history();expect(data.samples.length+data.missing).toBe(MINUTES);
  for(let i=0;i<data.samples.length;i+=2000) {
   await db.prepare(`INSERT INTO checks (checked_at,ok,status_code,response_time_ms)
    SELECT json_extract(value,'$.ts'),json_extract(value,'$.ok'),CASE json_extract(value,'$.ok') WHEN 1 THEN 200 ELSE 502 END,50 FROM json_each(?)`)
     .bind(JSON.stringify(data.samples.slice(i,i+2000))).run();
  }
  for(const inc of data.incidents) await db.prepare(`INSERT INTO incidents (started_at,confirmed_at,recovered_at,reason,status)
   VALUES (?,?,?,'fixture',?)`).bind(inc.started_at,inc.confirmed_at,inc.recovered_at,inc.recovered_at===null?'open':'resolved').run();
  // Legacy rows are placeholders only. No expected durations/counts are inserted.
  await db.prepare(`WITH RECURSIVE hours(h) AS (SELECT ? UNION ALL SELECT h+3600000 FROM hours WHERE h+3600000<?)
   INSERT INTO hourly_stats(hour_start,engine_version) SELECT h,0 FROM hours`).bind(START,END).run();
  expect(await db.prepare('SELECT COUNT(*) AS n FROM checks').first('n')).toBe(data.samples.length);
  const active=await db.prepare("SELECT id FROM incidents WHERE status='open'").first('id');
  await db.prepare("UPDATE monitor_state SET status='down', first_check_at=?,last_check_at=?,last_ok=0,current_incident_id=? WHERE id=1")
   .bind(START,END-60000,active).run();
  let batches=0,processed=0,maxBatchMs=0;
  const t=performance.now();measured.reset();
  // R02: stop between portions, verify persisted progress, then resume with a fresh adapter.
  for(let i=0;i<5;i++) {
   const begin=performance.now();const r=await recomputeHourlyStatsBatch(measured.db,Date.now,12);
   processed+=r.processedHours;batches++;maxBatchMs=Math.max(maxBatchMs,performance.now()-begin);
   expect(r.staleRejectedHours).toBe(0);
  }
  expect(await db.prepare('SELECT COUNT(*) AS n FROM hourly_stats WHERE engine_version=1').first('n')).toBe(60);
  const firstPart=measured.snapshot();
  measured=instrument(db); env=envFor(measured.db); // no client-side recovery cursor/state survives interruption
  // R04: real monitoring while historical restoration remains pending (new hour, outside oracle year).
  const monitor=await runMonitoringCycle(envFor(measured.db),()=>END+120000,async()=>new Response('ERR',{status:502}),END+120000);
  expect(monitor.committed).toBe(true);
  const monitorRow=await db.prepare('SELECT * FROM checks WHERE checked_at=?').bind(END+120000).first();
  expect(monitorRow).toBeTruthy();
  while(true) {
   const begin=performance.now();const r=await recomputeHourlyStatsBatch(measured.db,Date.now,12);
   processed+=r.processedHours;batches++;maxBatchMs=Math.max(maxBatchMs,performance.now()-begin);
   expect(r.staleRejectedHours).toBe(0);expect(r.skippedDueToLock).toBe(false);
   if(r.completed)break;
   if(batches>800)throw new Error('Nonterminating recovery');
  }
  metrics.fullRecovery={...measured.snapshot(),wallMs:performance.now()-t};
  for(const key of ['queries','rowsRead','rowsWritten','sqlMs','changes','missingMeta'] as const)metrics.fullRecovery[key]+=firstPart[key];
  expect(metrics.fullRecovery.rowsRead).toBeLessThan(2000000);
  expect(metrics.fullRecovery.rowsWritten).toBeLessThan(30000);
  const stored=await db.prepare('SELECT * FROM hourly_stats WHERE hour_start>=? AND hour_start<? ORDER BY hour_start').bind(START,END).all<Record<string,number>>();
  expect(stored.results).toHaveLength(8760);expect(processed).toBe(8760);
  for(let i=0;i<8760;i++) {
   const got=stored.results[i]!;const oracle=data.hours[i]!;
   expect(got.engine_version,`version hour ${i}`).toBe(1);
   for(const field of ['total_checks','ok_checks','failed_checks','sum_response_ms','available_ms','unavailable_ms'] as const)
    expect(got[field],`${field} hour ${i}`).toBe(oracle[field]);
   expect(3600000-got.available_ms!-got.unavailable_ms!).toBe(oracle.unknown_ms);
  }
  expect(await db.prepare('SELECT COUNT(*) AS n FROM hourly_stats WHERE engine_version<1').first('n')).toBe(0);
  expect(await db.prepare('SELECT * FROM checks WHERE checked_at=?').bind(END+120000).first()).toEqual(monitorRow);
  const before=JSON.stringify(stored.results);
  const repeat=await measured.measure(()=>recomputeHourlyStatsBatch(measured.db,Date.now,12));metrics.repeat=repeat.metrics;
  expect(repeat.value.processedHours).toBe(0);expect(repeat.value.completed).toBe(true);
  expect(JSON.stringify((await db.prepare('SELECT * FROM hourly_stats WHERE hour_start>=? AND hour_start<? ORDER BY hour_start').bind(START,END).all()).results)).toBe(before);
  for(const days of [1,7,30,365]) {
   const r=await measured.measure(()=>calculateUptimeFromEngine(measured.db,`${days}d`,days*86400000,END,START));
   metrics[`uptime${days}d`]=r.metrics;
   const hours=data.hours.slice(8760-days*24);
   const sum=(key:'available_ms'|'unavailable_ms'|'unknown_ms'|'total_checks')=>hours.reduce((a,h)=>a+h[key],0);
   expect(r.value.availableMs).toBe(sum('available_ms'));expect(r.value.unavailableMs).toBe(sum('unavailable_ms'));
   expect(r.value.unknownMs).toBe(sum('unknown_ms'));expect(r.value.totalChecks).toBe(sum('total_checks'));
   expect(r.metrics.rowsWritten).toBe(0);expect(r.metrics.rowsRead).toBeLessThan(20000);
  }
  // Measure a single genuine portion independently, preserving the original yearly results above.
  await db.prepare('UPDATE hourly_stats SET engine_version=0 WHERE hour_start<?').bind(START+12*3600000).run();
  metrics.portion=(await measured.measure(()=>recomputeHourlyStatsBatch(measured.db,Date.now,12))).metrics;
  let now=END+180000;
  const cycle=async(ok:boolean)=>runMonitoringCycle(env,()=>now,async()=>new Response(ok?'OK':'ERR',{status:ok?200:502}),now);
  // Resolve seeded active incident, then establish normal/outage/recovery transitions.
  await cycle(true);now+=60000;await cycle(true);now+=60000;
  const normal=await measured.measure(()=>cycle(true));metrics.monitoring=normal.metrics;expect(normal.value.committed).toBe(true);
  now+=60000;await cycle(false);now+=60000;await cycle(false);now+=60000;
  const outage=await measured.measure(()=>cycle(false));metrics.outage=outage.metrics;expect(outage.value.committed).toBe(true);
  expect(await db.prepare("SELECT status FROM monitor_state WHERE id=1").first('status')).toBe('down');
  expect(await db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE status='open'").first('n')).toBe(1);
  now+=60000;await cycle(true);now+=60000;
  const recovery=await measured.measure(()=>cycle(true));metrics.recovery=recovery.metrics;expect(recovery.value.committed).toBe(true);
  expect(await db.prepare("SELECT status FROM monitor_state WHERE id=1").first('status')).toBe('up');
  expect(await db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE status='open'").first('n')).toBe(0);
  metrics.cleanup=(await measured.measure(()=>cleanupOldRecords(measured.db,END,365))).metrics;
  for(const [label,handler] of Object.entries({status:handleStatusCommand,uptime:handleUptimeCommand,history:handleHistoryCommand,help:handleHelpCommand})) {
   const r=await measured.measure(async()=>handler(env,now));metrics[`command_${label}`]=r.metrics;
  }
  const telegram=await measured.measure(()=>handleTelegramWebhook(new Request('https://example.com/telegram/webhook',{
   method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test'},body:JSON.stringify({update_id:162,message:{from:{id:1},chat:{id:1,type:'private'},text:'/uptime'}})
  }),env,()=>now,async()=>new Response(JSON.stringify({ok:true,result:{message_id:162}}))));
  expect(telegram.value.status).toBe(200);metrics.telegram_uptime=telegram.metrics;
  expect(await db.prepare('SELECT status FROM telegram_updates WHERE update_id=162').first('status')).toBe('done');
  // Includes notification delivery and retries using a controlled test Telegram endpoint.
  const scheduled=await measured.measure(()=>runScheduledTasks(env,now+60000,{nowMs:()=>now+60000,
   fetchImpl:async input=>String(input).includes('api.telegram.org')?new Response(JSON.stringify({ok:true,result:{message_id:1}})):new Response('OK')}));
  metrics.scheduled=scheduled.metrics;expect(scheduled.value.monitoringOk).toBe(true);expect(scheduled.value.errors).toEqual([]);
  const plans={checks:(await db.prepare('EXPLAIN QUERY PLAN SELECT checked_at,ok FROM checks WHERE checked_at>=? AND checked_at<? ORDER BY checked_at').bind(START,START+3600000).all()).results,
   aggregates:(await db.prepare('EXPLAIN QUERY PLAN SELECT SUM(available_ms) FROM hourly_stats WHERE hour_start>=? AND hour_start<? AND engine_version=1').bind(START,END).all()).results,
   pending:(await db.prepare('EXPLAIN QUERY PLAN SELECT hour_start,revision FROM hourly_stats INDEXED BY idx_hourly_stats_engine_version WHERE engine_version<1 ORDER BY engine_version,hour_start LIMIT 12').all()).results};
  const sizeMeta=(await db.prepare('SELECT COUNT(*) AS n FROM checks').all()).meta.size_after;
  for(const m of Object.values(metrics))expect(m.missingMeta).toBe(0);
  const result={seed:data.seed,planned:MINUTES,checks:data.samples.length,missing:data.missing,incidents:data.incidents.length,
   formed:8760,restored:processed,remaining:0,batches,maxBatchMs,bytes:sizeMeta,metrics,plans,
   scenarios:{R01:true,R02:true,R03:true,R04:true,R05:true},limits:'Local wall/SQL time is not deployed Workers CPU. Full recovery metrics include R04 monitoring.'};
  writeFileSync('/private/tmp/status-m162-year.json',JSON.stringify(result,null,2));
  console.info('M162_YEAR_RESULT',JSON.stringify(result));
 } finally {await local.proxy.dispose();}
});
