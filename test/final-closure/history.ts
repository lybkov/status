// Independent fixed-seed minute grid and incident oracle; never imports production engine.
export const START = Date.UTC(2025,0,1);
export const MINUTES = 525600;
export const END = START + MINUTES*60000;
export interface Sample { ts: number; ok: number }
export interface Incident { started_at:number; confirmed_at:number; recovered_at:number|null }
export function history() {
  let seed=162;
  const samples:Sample[]=[];
  let missing=0;
  for(let minute=0;minute<MINUTES;minute++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    // Multi-day incident, hour/day boundaries, shorter incidents, active final incident.
    const outage=(minute>=2879&&minute<2910)||(minute>=14399&&minute<14430)||
      (minute>=100000&&minute<105000)||(minute>=240000&&minute<240800)||minute>=MINUTES-180;
    const gap=(minute>=500&&minute<510)||(minute>=100500&&minute<100540)||
      (minute>=300000&&minute<300120)||(seed%20000===0&&minute>20&&minute<MINUTES-200);
    if(gap) {missing++;continue;}
    const transient=minute%10000===100||minute%10000===200||minute%10000===201;
    samples.push({ts:START+minute*60000,ok:outage||transient?0:1});
  }
  const incidents:Incident[]=[];
  let down=false,failures:number[]=[],successes:number[]=[],previous=-Infinity;
  for(const c of samples) {
    if(c.ts-previous>90000) { failures=[];successes=[]; }
    previous=c.ts;
    if(!down) {
      if(c.ok) failures=[]; else failures.push(c.ts);
      if(failures.length===3) {incidents.push({started_at:failures[0]!,confirmed_at:c.ts,recovered_at:null});down=true;successes=[];}
    } else {
      if(!c.ok) successes=[];else successes.push(c.ts);
      if(successes.length===2) {incidents[incidents.length-1]!.recovered_at=successes[0]!;down=false;failures=[];}
    }
  }
  const hours=Array.from({length:8760},(_,i)=>({hour_start:START+i*3600000,total_checks:0,ok_checks:0,failed_checks:0,sum_response_ms:0,available_ms:0,unavailable_ms:0,unknown_ms:3600000}));
  let incIndex=0;
  for(let i=0;i<samples.length;i++) {
    const c=samples[i]!;const hour=hours[Math.floor((c.ts-START)/3600000)]!;
    hour.total_checks++;hour.ok_checks+=c.ok;hour.failed_checks+=1-c.ok;hour.sum_response_ms+=50;
    const next=samples[i+1];
    if(!next||next.ts-c.ts!==60000) continue;
    while(incIndex<incidents.length&&(incidents[incIndex]!.recovered_at??Infinity)<=c.ts) incIndex++;
    const inc=incidents[incIndex];
    const unavailable=!!inc&&inc.started_at<=c.ts&&c.ts<(inc.recovered_at??Infinity);
    if(unavailable)hour.unavailable_ms+=60000;else hour.available_ms+=60000;
    hour.unknown_ms-=60000;
  }
  return {samples,missing,incidents,hours,seed:162};
}
