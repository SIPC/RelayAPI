import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

// Order is part of the file contract. No identifiers or declarations enter the logits.
export const fields = ['ttft','wait','read50','read90','pause','speed','share','reasoning','output'];
export const labels = ['6.3 Astra','5.6 Luna','6 Luna','6.2 Sol'];
export const digest = data => createHash('sha256').update(data).digest('hex');
export const transform = (x,i) => i === 4 || i === 6 ? x : Math.log1p(x);
export const valid = x => Array.isArray(x) && x.length === fields.length &&
  x.every((v,i) => Number.isFinite(v) && v >= 0 && (i !== 4 && i !== 6 || v <= 1));
export const normalize = (m,x) => x.map((v,i) => (transform(v,i)-m.mean[i])/m.scale[i]);
export function probabilities(m,z) {
  const logits = m.weights.map(w => z.reduce((s,v,i) => s+v*w[i],w[z.length])/m.temperature);
  const exp = logits.map(v => Math.exp(v-Math.max(...logits)));
  const total = exp.reduce((a,b) => a+b);
  return exp.map(v => v/total);
}
export const distance = (a,b) => Math.hypot(...a.map((v,i) => v-b[i]));
export function classify(m,x) {
  if (!valid(x)) return {reason:'关键特征缺失'};
  const z = normalize(m,x), p = probabilities(m,z);
  const [a,b] = [0,1,2,3].sort((i,j) => p[j]-p[i]);
  if (!(distance(z,m.centers[a]) <= m.radii[a])) return {reason:'超出参考分布'};
  if (!(p[a]-p[b] >= m.margin)) return {reason:'候选差距不足'};
  return {label:labels[a]};
}

// The digest must be pinned independently after auditing provenance and the holdout report.
export function loadReference(env = process.env, now = Date.now()) {
  const file = env.RELAY_REFERENCE_FILE, pin = env.RELAY_REFERENCE_SHA256;
  if (!file || !pin) return {reason:'缺少经独立审核的参考文件或摘要'};
  try {
    if (statSync(file).size > 4*1024*1024) throw Error();
    const bytes = readFileSync(file);
    if (digest(bytes) !== pin) return {reason:'参考摘要不匹配'};
    const m = JSON.parse(bytes);
    const vector = (v,n=fields.length) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
    const four = a => Array.isArray(a) && a.length === 4;
    if (m.version !== 1 || JSON.stringify(m.fields)!==JSON.stringify(fields) || JSON.stringify(m.labels)!==JSON.stringify(labels) ||
        !/^[\w.-]{1,64}$/.test(m.source ?? '') || !m.scope || m.grade !== 'verified' || !m.dataset ||
        !vector(m.mean) || !vector(m.scale) || !m.scale.every(v=>v>0) || !four(m.weights) || !m.weights.every(w=>vector(w,fields.length+1)) ||
        !four(m.centers) || !m.centers.every(v=>vector(v)) || !vector(m.radii,4) || !m.radii.every(v=>v>=0) ||
        !Number.isFinite(m.temperature) || m.temperature<=0 || !Number.isFinite(m.margin) || m.margin<.1 || m.margin>1) throw Error();
    if (!Number.isSafeInteger(m.expires) || !Number.isSafeInteger(m.trained) || now >= m.expires || !(m.trained <= now) || m.expires-m.trained > 90*86400000)
      return {reason:'校准已失效'};
    if (m.calibrated!==true || !Number.isFinite(m.nll) || m.nll<0 || m.nll>=.5 || !/^[0-9a-f]{64}$/.test(m.split) ||
        !passes(m.blind) || !four(m.golden) || !m.golden.every((x,i)=>classify(m,x).label===labels[i]))
      return {reason:'校准、盲测或黄金样例未通过'};
    return {model:m,pin};
  } catch { return {reason:'参考文件损坏或版本不兼容'}; }
}

// Rows: four verified groups + unseen models. Columns: four candidates + rejected.
export function passes(matrix) {
  if (!Array.isArray(matrix) || matrix.length!==5 || !matrix.every(r=>Array.isArray(r) && r.length===5 && r.every(n=>Number.isSafeInteger(n)&&n>=0))) return false;
  const n = matrix.map(r=>r.reduce((a,b)=>a+b));
  // Require the one-sided 95% upper bound on false acceptance to be <= 1%.
  const upper = (k,total) => {
    if (!k) return 1-.05**(1/total);
    const z=1.645, p=k/total;
    return (p+z*z/(2*total)+z*Math.sqrt((p*(1-p)+z*z/(4*total))/total))/(1+z*z/total);
  };
  return n.every(v=>v>=300) && upper(n[4]-matrix[4][4],n[4])<=.01 && labels.every((_,i)=>{
    const fp = matrix.reduce((s,r,j)=>s+(j===i?0:r[i]),0);
    return matrix[i][i]/n[i]>=.7 && matrix[i][i]/(matrix[i][i]+fp)>=.95 &&
      matrix.every((r,j)=>i===j || upper(r[i],n[j])<=.01);
  });
}
