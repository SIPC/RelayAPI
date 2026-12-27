import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, fields, labels, classify, loadReference, passes } from '../scripts/model-reference.mjs';

function fixture() {
  const now=Date.now(), m={version:1,fields,labels,source:'synthetic',scope:'same-path',grade:'verified',dataset:'blind-v1',trained:now-1000,expires:now+86400000,calibrated:true,
    nll:.01,split:digest('fixture'),mean:Array(9).fill(0),scale:Array(9).fill(1),temperature:1,margin:.1,radii:Array(4).fill(100),centers:Array.from({length:4},()=>Array(9).fill(0)),
    weights:Array.from({length:4},(_,j)=>Array.from({length:10},(__,i)=>i===j?10:0)),blind:Array.from({length:5},(_,i)=>Array.from({length:5},(__,j)=>i===j?300:0)),golden:[]};
  m.golden=labels.map((_,i)=>{const x=Array(9).fill(0);x[i]=1;return x;});
  const dir=mkdtempSync(join(tmpdir(),'relay-reference-')),file=join(dir,'reference.json'),bytes=Buffer.from(JSON.stringify(m));writeFileSync(file,bytes,{mode:0o600});
  return {dir,file,m,env:{RELAY_REFERENCE_FILE:file,RELAY_REFERENCE_SHA256:digest(bytes)}};
}
test('identity remains refused without an independently pinned reference',()=>{const r=loadReference({},Date.now());assert.equal(r.reason,'缺少经独立审核的参考文件或摘要');});
test('a calibrated reference accepts only covered, separated samples',()=>{const f=fixture();try{const r=loadReference(f.env,Date.now());assert.equal(r.reason,undefined);assert.equal(classify(r.model,f.m.golden[1]).label,'5.6 Luna');assert.match(classify(r.model,Array(9).fill(0)).reason,/候选差距/);assert.equal(passes(f.m.blind),true);}finally{rmSync(f.dir,{recursive:true,force:true});}});
test('a blind report that misses unknown rejection cannot enable identity',()=>{const f=fixture();try{f.m.blind[4][0]=1;const bytes=Buffer.from(JSON.stringify(f.m));writeFileSync(f.file,bytes);const r=loadReference({...f.env,RELAY_REFERENCE_SHA256:digest(bytes)},Date.now());assert.match(r.reason,/校准/);}finally{rmSync(f.dir,{recursive:true,force:true});}});
