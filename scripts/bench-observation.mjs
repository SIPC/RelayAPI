import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay, setImmediate as tick } from 'node:timers/promises';

// Independent processes include worker RSS and CPU. No real upstream, accounts or databases.
const mode = process.argv[2];
if (!mode) {
  const rows = [];
  for (const arm of 'off default default off off default default off off default'.split(' ')) {
    const result = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), arm], {encoding:'utf8'});
    if (result.status !== 0) throw new Error(result.stderr);
    const row = JSON.parse(result.stdout);
    console.log(row);
    rows.push(row);
  }
  for (const field of ['us','rss','peak','bytes','wal','rps','firstMs','dropped']) {
    const [a,b] = ['off','default'].map(m => rows.filter(r => r.mode === m).map(r => r[field]).sort((a,b) => a-b)[2]);
    console.log(field, a, b, b-a, a ? 100*(b/a-1) : 'N/A');
  }
  process.exit(0);
}
assert.ok(['off','default'].includes(mode));
const dir = mkdtempSync(join(tmpdir(),'relay-observation-'));
process.env.DATA_DIR = dir;
for (const name of ['RELAY_MAIN_DB_PATH','RELAY_LOG_DB_PATH','RELAY_OBSERVATION_SECRET','RELAY_MODEL_OBSERVATION_MODE','RELAY_ENCRYPTION_KEY','RELAY_SECRET','NEXTAUTH_SECRET']) delete process.env[name];
if (mode === 'off') process.env.RELAY_MODEL_OBSERVATION_MODE = 'off';
registerHooks({ resolve(s,c,next) {
  if (s === 'server-only') return {url:'data:text/javascript,export {};',shortCircuit:true};
  return next(s.startsWith('@/') ? new URL('../'+s.slice(2)+'.ts',import.meta.url).href : s,c);
} });
const {startAttempt} = await import('../src/server/http/modelTrace.ts');
const {SseTracker} = await import('../src/server/upstream/stream.ts');
const {observations:q} = await import('../src/server/repositories/observationQueue.ts');
const {getLogDb} = await import('../src/server/db/sqlite.ts');
const {appendRequestLog} = await import('../src/server/repositories/logs.ts');
const db = getLogDb(), file = join(dir,'relay-log.sqlite');
const frame = e => Buffer.from('data: '+JSON.stringify(e)+'\n\n');
const model = 'gpt-synthetic', payload = {model,input:'x'.repeat(4096),reasoning:{effort:'high'}};
const headers = new Headers({'openai-model':model,'x-request-id':'mock'});
const chunks = [frame({type:'response.created',response:{id:'fixture',model}}),
  ...Array(64).fill(frame({type:'response.output_text.delta',delta:'abcdefgh'})),
  frame({type:'response.completed',response:{model,usage:{input_tokens:1000,input_tokens_details:{cached_tokens:800},output_tokens:120,output_tokens_details:{reasoning_tokens:90}}}})];
const first = [];
async function run(n) {
  for (let i=0; i<n; i++) {
    const start = performance.now();
    const tracker = new SseTracker('responses');
    const trace = tracker.trace = startAttempt({requestModel:model,keyRef:'mock'},payload,{account:'a',channel:'c',route:'api:direct',protocol:'responses_sse',session:'mock-'+i});
    trace?.http(headers,200);
    for (let j=0; j<chunks.length; j++) {
      tracker.push(chunks[j]);
      if (j===1) first.push(performance.now()-start);
    }
    tracker.finish();
    trace?.finish('success');
    appendRequestLog({id:trace?.id,startedAt:new Date().toISOString(),method:'POST',path:'/v1/responses',requestType:'responses',stream:true,model,statusCode:200,latencyMs:1,usage:tracker.tokens.usage});
    if (i%16===15) await tick();
  }
  q.flush();
  while (q.pending.length) await delay(2);
}
try {
  await run(300);
  first.length=0;
  db.exec('pragma wal_checkpoint(truncate)');
  const before=statSync(file).size;
  global.gc();
  const start=performance.now(), cpu=process.cpuUsage();
  await run(3000);
  const sec=(performance.now()-start)/1000, used=process.cpuUsage(cpu);
  const wal=statSync(file+'-wal').size;
  db.exec('pragma wal_checkpoint(truncate)');
  global.gc();
  const rows=db.prepare('select count(*) n from model_observations').get().n;
  assert.equal(rows+q.dropped,mode==='off'?0:3300);
  assert.equal(q.errors,0);
  first.sort((a,b)=>a-b);
  console.log(JSON.stringify({mode,rows,us:(used.user+used.system)/3000,rss:process.memoryUsage.rss()/1048576,peak:process.resourceUsage().maxRSS/1024,bytes:(statSync(file).size-before)/3000,wal,rps:3000/sec,firstMs:first[2849],dropped:q.dropped}));
} finally {
  db.close();
  rmSync(dir,{recursive:true,force:true});
}
