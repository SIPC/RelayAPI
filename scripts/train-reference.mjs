import { readFileSync, writeFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { fields, labels, digest, valid, normalize, transform, probabilities, distance, classify, passes } from './model-reference.mjs';

const avg = a => a.reduce((v,x)=>v+x,0)/a.length;
const mean = rows => fields.map((_,i)=>avg(rows.map(x=>x[i])));
function evaluate(m,rows) {
  const matrix = Array.from({length:5},()=>Array(5).fill(0));
  for (const {x,y} of rows) {
    const prediction = labels.indexOf(classify(m,x).label);
    matrix[y][prediction<0?4:prediction]++;
  }
  return matrix;
}

// One representative per independent session. Splits are supplied before fitting.
export function train(features, manifest, now=Date.now()) {
  const {source, dataset, records} = manifest;
  if (!dataset || !/^[\w.-]{1,64}$/.test(source??'') || !records.length) throw Error('Missing provenance');
  const sessions = new Set(), accounts = new Set(), ids = new Set();
  const splits = [[],[],[],[]];
  const scope = features[records[0].id]?.scope;
  for (const r of records) {
    const f = features[r.id], y = [...labels,'unknown'].indexOf(r.label);
    if (!f || !scope || f.scope!==scope || !valid(f.x) || !f.session || sessions.has(f.session) || ids.has(r.id) || !f.account ||
        !Number.isSafeInteger(f.time) || f.time>now || r.grade!=='verified' || !r.evidence || y<0 ||
        !Number.isInteger(r.fold) || !splits[r.fold] || (y===4 && r.fold<2)) throw Error('Unverified, duplicate or incomparable sample');
    sessions.add(f.session); ids.add(r.id);
    if (r.fold<3) accounts.add(f.account);
    splits[r.fold].push({...f,y});
  }
  let end = 0;
  for (const [i,rows] of splits.entries()) {
    if (rows.some(r=>r.time<=end || (i===3 && accounts.has(r.account)))) throw Error('Time or blind account leakage');
    for (const group of Object.values(Object.groupBy(rows,r=>`${r.account}:${Math.floor(r.time/86400000)}`))) {
      if (new Set(group.map(r=>r.y)).size < (i>=2?5:4)) throw Error('Account or date confounded');
    }
    for (let j=0;j<(i>=2?5:4);j++) if (rows.filter(r=>r.y===j).length< (i===3?300:50)) throw Error('Insufficient independent sessions');
    end = rows.reduce((v,r)=>Math.max(v,r.time),end);
  }
  const [fit,cal,test,blind] = splits;
  const m = {version:1, fields, labels, source, dataset, scope, grade:'verified', trained:now, expires:now+30*86400000,
    split:digest(JSON.stringify(records)), sizes:splits.map(s=>s.length), runtime:process.version,
    mean:mean(fit.map(r=>r.x.map(transform))), temperature:1, weights:labels.map(()=>Array(fields.length+1).fill(0))};
  m.scale = fields.map((_,i)=>Math.sqrt(avg(fit.map(r=>(transform(r.x[i],i)-m.mean[i])**2))) || 1);
  for (const rows of splits) for (const r of rows) r.z=normalize(m,r.x);
  m.centers = labels.map((_,i)=>mean(fit.filter(r=>r.y===i).map(r=>r.z)));
  for (let epoch=0;epoch<100;epoch++) {
    const grad = m.weights.map(w=>w.map(v=>.005*v));
    for (const {z,y} of fit) {
      const p = probabilities(m,z);
      grad.forEach((g,j)=>{
        const error = (p[j]-Number(j===y))/fit.length;
        for (let k=0;k<g.length;k++) g[k]+=error*(z[k]??1);
      });
    }
    m.weights.forEach((w,j)=>w.forEach((v,k)=>{ w[k]=v-.3*grad[j][k]; }));
  }
  let loss = Infinity;
  for (const temperature of [.25,.5,.75,1,1.5,2,4]) {
    const candidate = {...m,temperature};
    const nll = avg(cal.map(r=>-Math.log(probabilities(candidate,r.z)[r.y])));
    if (nll<loss) { loss=nll; m.temperature=temperature; }
  }
  m.nll=loss;
  m.radii = m.centers.map((c,i)=>{
    const distances=cal.filter(r=>r.y===i).map(r=>distance(r.z,c)).sort((a,b)=>a-b);
    return distances[Math.ceil(.99*distances.length)-1];
  });
  m.margin = [.1,.2,.4,.6,.8].find(margin=>{
    const matrix=evaluate({...m,margin},test);
    return matrix.every((r,i)=>r[i]/r.reduce((a,b)=>a+b)>=(i===4?.99:.8) && r.every((n,j)=>j===i || j===4 || !n));
  });
  if (!m.margin || !(loss<.5)) throw Error('Calibration or validation failed');
  m.calibrated=true;
  m.golden=labels.map((name,i)=>test.find(r=>r.y===i && classify(m,r.x).label===name).x);
  m.blind=evaluate(m,blind);
  return m;
}
if (isMainThread && process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [data,manifest,out]=process.argv.slice(2);
  const m=train(JSON.parse(readFileSync(data)),JSON.parse(readFileSync(manifest)));
  console.log({sizes:m.sizes,nll:m.nll,blind:m.blind,passed:passes(m.blind)});
  if (!passes(m.blind)) process.exitCode=1;
  else {
    const bytes=JSON.stringify(m);
    writeFileSync(out,bytes,{flag:'wx',mode:0o600});
    console.log('SHA256',digest(bytes));
  }
}
