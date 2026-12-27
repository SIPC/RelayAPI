import { DatabaseSync } from 'node:sqlite';
import { workerData, isMainThread } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import { loadReference } from './model-reference.mjs';
import { sample, day, period, freeze, windowResult, controls } from './model-window.mjs';

const lag=300000;
function* read(db,start,end) {
  const query=db.prepare(`SELECT * FROM model_observations WHERE received_ms>=? AND received_ms<? AND feature_version=2`);
  for (const row of query.iterate(start,end+lag)) {
    const s=sample(row);
    if (s.time>=start && s.time<end && row.received_ms<=s.time+lag) yield s;
  }
}

export function replay(db,now=Date.now(),env=process.env) {
  const mode=env.RELAY_MODEL_OBSERVATION_MODE??'identity';
  if (!['shadow','drift','identity'].includes(mode)) return 0;
  const version=`v1:${mode}`;
  const until=Math.floor((now-lag)/period)*period;
  const saved=db.prepare('SELECT watermark FROM model_replay WHERE version=?').get(version);
  let start=Math.max(saved?.watermark??until-period,until-day);
  if (start>=until) return 0;
  const ref=mode==='identity'?loadReference(env,now):{reason:'当前模式仅检测漂移'};
  const lookup=db.prepare('SELECT * FROM model_baselines WHERE bucket=?');
  const put=db.prepare('INSERT OR REPLACE INTO model_baselines VALUES(?,?,?)');
  const prev=db.prepare(`SELECT evidence_json FROM model_detection_windows WHERE cohort_id=? AND detector_version=? ORDER BY start_ms DESC LIMIT 1`);
  const insert=db.prepare(`INSERT OR IGNORE INTO model_detection_windows(cohort_id,start_ms,end_ms,detector_version,eligible_n,observed_n,drift_state,evidence_json) VALUES(?,?,?,?,?,?,?,?)`);
  let count=0;
  for (; start<until; start+=period) {
    const cutoff=Math.floor((start-period)/day)*day;
    const current=Array.from(read(db,start,start+period)).sort((a,b)=>a.time-b.time || a.request.localeCompare(b.request) || a.attempt-b.attempt);
    const bases=new Map(), missing=new Map();
    for (const s of current) if (s.x && !bases.has(s.bucket) && !missing.has(s.bucket)) {
      const b=lookup.get(s.bucket);
      if (b && b.cutoff<=cutoff && (b.stats!=='null' || b.cutoff===cutoff)) bases.set(s.bucket,JSON.parse(b.stats));
      else missing.set(s.bucket,[]);
    }
    if (missing.size) {
      for (const s of read(db,cutoff-7*day,cutoff)) {
        const a=missing.get(s.bucket);
        if (s.x && a) a.push({time:s.time,x:s.x});
      }
      for (const [key,a] of missing) {
        const base=freeze(a,cutoff);
        bases.set(key,base);
        put.run(key,cutoff,JSON.stringify(base));
      }
    }
    const windows=[];
    for (const [id,rows] of Map.groupBy(current,s=>s.id)) {
      let previous=JSON.parse(prev.get(id,version)?.evidence_json??'null');
      let from=0,n=0,seq=0;
      for (const [i,s] of rows.entries()) {
        s.base=bases.get(s.bucket);
        if (s.x) n++;
        if (n<50 && i<rows.length-1) continue;
        const w=windowResult(rows.slice(from,i+1),previous,ref);
        Object.assign(w,{id,start:rows[from].time,end:s.time,slot:start+seq++});
        windows.push(w);
        previous=w; from=i+1; n=0;
      }
    }
    controls(windows);
    const encoded=windows.map(w=>[w.id,w.slot,w.end,version,w.eligible,w.observed,w.state,JSON.stringify(w)]);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of encoded) count+=Number(insert.run(...row).changes);
      db.prepare(`INSERT INTO model_replay VALUES(?,?) ON CONFLICT(version) DO UPDATE SET watermark=max(watermark,excluded.watermark)`).run(version,start+period);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return count;
}
if (!isMainThread || (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)) {
  const output=isMainThread && process.argv[3];
  const db=new DatabaseSync(isMainThread?process.argv[2]:workerData,{timeout:250,readOnly:!!output});
  try {
    if (output) {
      const data={};
      for (const s of read(db,0,Date.now()-lag)) if (s.x && s.session) {
        data[`${s.request}:${s.attempt}`]={x:s.x,account:s.group.account,scope:s.scope,session:s.session,time:s.time};
      }
      writeFileSync(output,JSON.stringify(data),{flag:'wx',mode:0o600});
    } else replay(db);
  } finally { db.close(); }
}
