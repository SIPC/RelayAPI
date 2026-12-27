import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { day, read, requiredDays, requiredSamples } from './model-window.mjs';

export function baselineStatuses(samples, lookup) {
  const buckets = new Map();
  for (const {bucket,group,key,session,time,x} of samples) {
    if (!group.model) continue;
    let b = buckets.get(bucket);
    if (!b) {
      const base = JSON.parse(lookup?.get(bucket)?.stats ?? 'null');
      const {model,effort,task}=group;
      b = {bucket,group:{model,effort,task:String(task??'text').endsWith('tool')?'tool':'text'},base,paths:new Set(),sessions:new Set(),dates:new Set(),n:0};
      buckets.set(bucket,b);
    }
    const {account,node,route,protocol,channel}=group;
    b.paths.add(JSON.stringify({account,node,route,protocol,channel,keys:key}));
    if (!x || b.base) continue;
    b.n++;
    if (session) b.sessions.add(session);
    b.dates.add(Math.floor(time/day));
  }
  return Array.from(buckets.values(), b => {
    const {base,bucket,group} = b;
    const samples = base?.n ?? b.n, days = base?.days ?? b.dates.size;
    const dates = base ? base.dates : [...b.dates].sort((a,b)=>a-b);
    const sessions = base ? base.sessions ?? null : b.sessions.size;
    const missing = [];
    if (samples < requiredSamples) missing.push(`还需 ${requiredSamples-samples} 条有效样本`);
    if (days < requiredDays) missing.push(`还需覆盖 ${requiredDays-days} 天`);
    const state = base ? 'ready' : samples ? 'cold_start' : 'insufficient_data';
    if (!base && !missing.length) missing.push('采集量已达标，尚未按完整日期结算冻结');
    const progress = Math.floor(100*Math.min(1,samples/requiredSamples,days/requiredDays));
    return {bucket,group,paths:[...b.paths].map(p=>JSON.parse(p)),samples,sessions,days,dates,requiredSamples,requiredDays,
      progress,state,missing,cutoff:base?.cutoff};
  }).sort((a,b)=>b.samples-a.samples || a.bucket.localeCompare(b.bucket));
}

if (parentPort && workerData?.dbPath) {
  const db = new DatabaseSync(workerData.dbPath,{readOnly:true,timeout:250});
  try {
    const now=Date.now();
    parentPort.postMessage(baselineStatuses(read(db,Math.floor(now/day)*day-6*day,now),
      db.prepare('SELECT stats FROM model_baselines WHERE bucket=?')));
  } finally { db.close(); }
}
