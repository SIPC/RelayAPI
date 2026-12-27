import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { replay } from '../scripts/model-replay.mjs';
import { day, period, sample } from '../scripts/model-window.mjs';
import { train } from '../scripts/train-reference.mjs';
import { labels, digest, loadReference } from '../scripts/model-reference.mjs';

const start=Math.floor((Date.now()-300000)/period)*period-period;
function row(model,i,time,change=false,account='account-01') {
  const v=i%5-2, ttft=(change?200:600)+v*10;
  return {request_id:`test-${account}-${model}-${i}`,attempt_no:1,started_ms:time-2000,received_ms:time+50,
    account_ref:account,node_ref:'node-1',protocol:'responses_sse',forwarded_model:model,effort:'high',feature_version:2,
    declaration_state:'missing',terminal:'completed',input_tokens:1000,cached_tokens:800,output_tokens:120,reasoning_tokens:(change?30:90)+v,
    ttft_ms:ttft,text_events:64,text_reads:40,text_span_ms:1000,
    dimensions_json:JSON.stringify(['key-01',200,null,`session-${i}`,'codex:direct',null,'text','0']),
    features_json:JSON.stringify([true,100000,0,100000,2000000,null,null,512,8,[10,40,0],[20+v,45+v,0]])};
}

test('synthetic replay: frozen baseline, two votes, recovery, incomplete and independent cohorts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'model-test-'));
  process.env.DATA_DIR=dir;
  process.env.RELAY_LOG_DB_PATH=join(dir,'relay-log.sqlite');
  process.env.RELAY_MAIN_DB_PATH=join(dir,'relay-main.sqlite');
  registerHooks({resolve(s,c,next){
    if(s==='server-only')return {url:'data:text/javascript,export {};',shortCircuit:true};
    return next(s.startsWith('@/')?new URL('../'+s.slice(2)+'.ts',import.meta.url).href:s,c);
  }});
  const {getLogDb}=await import('../src/server/db/sqlite.ts');
  const db=getLogDb();
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const columns=Object.keys(row('x',0,start));
  const put=db.prepare(`INSERT INTO model_observations (${columns}) VALUES (${columns.map(()=>'?')})`);
  db.exec('BEGIN');
  for (const account of ['account-01','account-02']) {
    for(let i=0;i<105;i++)put.run(...Object.values(row('custom',i,start-(3+i%3)*day+i*1000,false,account)));
    for(let i=0;i<251;i++)put.run(...Object.values(row('custom',i+210,start+5000+i*1000,i<100,account)));
  }
  for(let i=0;i<50;i++)put.run(...Object.values(row('another',i,start+i*1000)));
  db.exec('COMMIT');
  const now=start+period+300000;
  db.prepare('INSERT INTO model_replay VALUES(?,?)').run('v1:identity',start+period);
  const original=sample(row('custom',0,start));
  const legacy=digest(original.id+original.scope);
  db.prepare('INSERT INTO model_baselines VALUES(?,?,?)').run(legacy,start-7*day,'{"n":999}');
  assert.notEqual(original.bucket,sample({...row('custom',0,start),effort:'low'}).bucket);
  for(const mode of ['off','collect'])assert.equal(replay(db,now,{RELAY_MODEL_OBSERVATION_MODE:mode}),0);
  assert.equal(replay(db,now,{}),13);
  assert.equal(replay(db,now,{}),0);
  const all=db.prepare('SELECT evidence_json FROM model_detection_windows ORDER BY start_ms').all().map(r=>JSON.parse(r.evidence_json));
  const windows=all.filter(w=>w.group.model==='custom' && w.group.account==='account-01');
  assert.deepEqual(windows.map(w=>w.state),['watch','behavior_change','stable','stable','stable','insufficient_data']);
  assert.equal(windows[1].control,'共享环境变化待排查');
  assert.equal(windows[3].active,'behavior_change');
  assert.equal(windows[4].active,null);
  assert.equal(windows[0].sessions,50);
  assert.match(windows[0].reference.reason,/缺少/);
  assert.equal(all.find(w=>w.group.model==='another').state,'cold_start');
  // Two accounts share one compatible primary baseline; the incomplete model stays unfrozen.
  const frozen=db.prepare("SELECT json_extract(stats,'$.n') AS n FROM model_baselines WHERE bucket=?");
  assert.equal(frozen.get(original.bucket).n,210);
  assert.equal(frozen.get(legacy).n,999);
});

test('separate sessions, dates, held-out account, unknown challenge and exact reference scope', t=>{
  const features={},records=[];
  const groups=[...labels,'unknown'];
  for(let fold=0;fold<4;fold++)for(let j=0;j<(fold>=2?5:4);j++)for(let i=0;i<(fold===3?300:50);i++){
    const id=`${fold}-${j}-${i}`;
    const s=sample(row('arbitrary',i,start,true));
    const x=s.x;
    if(j!==1) {x[j]=j===4?1:1e5; if(j===4)x[5]=1e8;}
    features[id]={x,scope:s.scope,account:fold===3?'blind':'training',session:id,time:start-(5-fold)*day};
    records.push({id,fold,label:groups[j],grade:'verified',evidence:`fixture-${id}`});
  }
  const manifest={dataset:'synthetic-only',source:'synthetic',records};
  const m=train(features,manifest,start);
  const dir=mkdtempSync(join(tmpdir(),'ref-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'fixture.json'), bytes=JSON.stringify(m);
  writeFileSync(file,bytes);
  const env={RELAY_REFERENCE_FILE:file,RELAY_REFERENCE_SHA256:digest(bytes)};
  assert.equal(loadReference(env,start).reason,undefined);
  assert.match(loadReference(env,m.expires).reason,/失效/);
  assert.match(loadReference({...env,RELAY_REFERENCE_SHA256:'bad'},start).reason,/摘要/);
  assert.equal(m.blind[1][1],300);
  assert.equal(m.blind[4][4],300);
  assert.throws(()=>train(features,{...manifest,records:records.filter(r=>r.label!=='5.6 Luna')},start));
  records[0].grade='weak';
  assert.throws(()=>train(features,manifest,start));
});
