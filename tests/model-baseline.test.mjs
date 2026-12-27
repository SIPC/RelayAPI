import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baselineStatuses } from '../scripts/model-baseline.mjs';

function sample(i, state='ready') {
  return {bucket:'bucket-1', group:{account:'acct',model:'model',node:'node',protocol:'responses_sse',effort:'high',route:'direct',task:'text'},
    session:`session-${i%7}`, time:Date.UTC(2026,0,1+i%3), x:state==='cold'?null:[1,2,3], key:'key'};
}

test('baseline status reports frozen, cold-start, and missing conditions without accuracy fields', () => {
  const ready = baselineStatuses(Array.from({length: 200}, (_, i) => sample(i)), {get:()=>({stats:JSON.stringify({n:200,days:3,dates:[20454,20455,20456],sessions:7,cutoff:Date.now()})})})[0];
  assert.equal(ready.state, 'ready');
  assert.equal(ready.samples, 200);
  assert.equal(ready.sessions, 7);
  assert.equal(ready.days, 3);
  assert.equal(ready.progress, 100);
  const cold = baselineStatuses([sample(0,'cold')], {get:()=>undefined})[0];
  assert.equal(cold.state, 'insufficient_data');
  assert.deepEqual(Object.keys(ready).filter(key => /accuracy|probability|confidence/i.test(key)), []);
});

test('independent paths cannot pool samples; dates limit progress and sessions are deduplicated',()=>{
  const rows=Array.from({length:200},(_,i)=>({...sample(i),time:Date.UTC(2026,0,1)}));
  const [a,b]=baselineStatuses([...rows,...rows.slice(0,80).map(s=>({...s,bucket:'other',session:null}))]);
  assert.equal(a.state,'cold_start');
  assert.equal(a.progress,33);
  assert.equal(a.sessions,7);
  assert.deepEqual(a.missing,['还需覆盖 2 天']);
  assert.equal(b.samples,80);
  assert.equal(b.sessions,0);
  assert.deepEqual(b.missing,['还需 120 条有效样本','还需覆盖 2 天']);
  const [pending]=baselineStatuses(rows.map((_,i)=>({...sample(i),time:Date.UTC(2026,0,1+i%3)})));
  assert.equal(pending.progress,100);
  assert.equal(pending.state,'cold_start');
  assert.match(pending.missing[0],/冻结/);
});

test('primary baseline pools compatible paths while retaining them for filtering',()=>{
  const rows=[sample(0), {...sample(1),group:{...sample(1).group,account:'other',node:'node-2'}}];
  const [status]=baselineStatuses(rows);
  assert.equal(status.samples,2);
  assert.equal(status.paths.length,2);
  assert.deepEqual(status.group,{model:'model',effort:'high',task:'text'});
});
