import { fields, transform, classify, digest } from './model-reference.mjs';

export const day=86400000, period=7200000;
export const lag=300000, requiredSamples=200, requiredDays=3;
export function* read(db,start,end) {
  const query=db.prepare(`SELECT * FROM model_observations WHERE received_ms>=? AND received_ms<? AND feature_version IN (2,3)`);
  for (const row of query.iterate(start,end+lag)) {
    const s=sample(row);
    if (s.time>=start && s.time<end && row.received_ms<=s.time+lag) yield s;
  }
}
const bin=(n,edges)=>n==null?-1:edges.filter(edge=>n>=edge).length;
export function sample(r) {
  const f=JSON.parse(r.features_json), d=JSON.parse(r.dimensions_json);
  const {account_ref:account,node_ref:node,forwarded_model:model,protocol,effort,feature_version:version}=r;
  const [key,, ,session,route,tier,task,tools]=d;
  const group={account,node,model,protocol,effort,version,route,task,channel:r.channel_ref};
  const ratio=r.input_tokens>0 && r.cached_tokens!=null && r.cached_tokens<=r.input_tokens?r.cached_tokens/r.input_tokens:null;
  const scope=JSON.stringify([node,route,protocol,effort,task,version,tier,tools,bin(r.input_tokens,[8000,32000,128000,272000]),bin(ratio,[.5,.9,.99]),bin(r.output_tokens,[128,512,2048])]);
  // Keep individual paths for controls and reference matching, not for baseline training.
  const id=digest(JSON.stringify(group));
  const tool=version===3 && task.endsWith('tool');
  const bucket=digest(JSON.stringify(['primary-v2',model,effort,tool?'tool':'text']));
  const time=r.started_ms+Math.round(f[4]/1000);
  const read=tool?f[16]:f[10], out=r.output_tokens, reasoning=r.reasoning_tokens<=out?r.reasoning_tokens:null;
  const reads=tool?f[14]:r.text_reads, events=tool?f[11]:r.text_events;
  const first=tool && f[5]!=null?f[5]/1000:r.ttft_ms;
  const eligible=!!(f[0] && account!=='unknown' && model && r.terminal==='completed' && first!=null && read &&
    (tool ? f[5]!=null && reads>=4 && events>=reads && f[15]>=250000 : reads>=16 && events>=32 && r.text_span_ms>=500));
  const x=eligible?[first, f[1]==null?null:Math.max(0,first-f[1]/1000),read[0],read[1],read[2]/(reads-1),
    tool?null:(f[7]-f[8])*1000/r.text_span_ms,out && reasoning!=null?reasoning/out:null,reasoning,out]:null;
  return {id,bucket,group,key,session,scope,time,x,request:r.request_id,attempt:r.attempt_no,state:r.declaration_state,
    merged:events>1?(events-reads)/(events-1):null};
}
function median(a) {
  const v=a.filter(Number.isFinite).sort((a,b)=>a-b);
  return v.length?(v[(v.length-1)>>1]+v[v.length>>1])/2:null;
}
export function freeze(rows,cutoff) {
  const dates=[...new Set(rows.map(s=>Math.floor(s.time/day)))].sort((a,b)=>a-b);
  const days=dates.length;
  if (rows.length<requiredSamples || days<requiredDays) return null;
  const stats=fields.map((_,i)=>{
    const raw=rows.filter(s=>Number.isFinite(s.x[i]));
    if (raw.length<requiredSamples || new Set(raw.map(s=>Math.floor(s.time/day))).size<requiredDays) return null;
    const v=raw.map(s=>transform(s.x[i],i)), m=median(v), mad=median(v.map(n=>Math.abs(n-m)));
    // No calibrated noise floor yet. A constant signal cannot vote.
    return mad>0?{m,mad,base:median(raw.map(s=>s.x[i]))}:null;
  });
  return {cutoff,n:rows.length,days,dates,sessions:new Set(rows.map(s=>s.session).filter(Boolean)).size,stats};
}
function scores(rows) {
  const effects=fields.map((name,i)=>{
    const usable=rows.filter(s=>s.base?.stats[i] && Number.isFinite(s.x[i]));
    if (usable.length<50) return null;
    const z=median(usable.map(s=>{
      const {m,mad}=s.base.stats[i];
      return (transform(s.x[i],i)-m)/(1.4826*mad);
    }));
    return {name,z,base:median(usable.map(s=>s.base.stats[i].base)),value:median(usable.map(s=>s.x[i]))};
  });
  return [effects.slice(0,2),effects.slice(2,6),effects.slice(6)].map(a=>a.filter(Boolean).sort((a,b)=>Math.abs(b.z)-Math.abs(a.z))[0]??null);
}
function matching(a,b) {
  return a.map((v,i)=>v && b?.[i] && v.name===b[i].name && Math.abs(v.z)>2 && Math.abs(b[i].z)>2 && Math.sign(v.z)===Math.sign(b[i].z));
}
export function windowResult(rows,previous,ref) {
  const valid=rows.filter(s=>s.x), scored=valid.filter(s=>s.base), groups=scores(scored);
  const sessions=Object.values(Object.groupBy(valid.filter(s=>s.session),s=>s.session));
  const counts={}, reasons={};
  for (const s of valid) {
    const result=ref.reason ? ref : s.scope!==ref.model.scope?{reason:'路径或任务档位未覆盖'}:classify(ref.model,s.x);
    const dest=result.label?counts:reasons, k=result.label??result.reason;
    dest[k]=(dest[k]??0)+1;
  }
  const reference={counts,reasons,source:ref.model?.source,pin:ref.pin,expires:ref.model?.expires,reason:ref.reason};
  const votes=matching(groups,previous?.groups);
  const enough=groups.filter(Boolean).length>=2;
  const state=valid.length<50?'insufficient_data':scored.length<50?'cold_start':!enough?'insufficient_data':
    votes[2] && (votes[0]||votes[1])?'behavior_change':votes[0]&&votes[1]?'pacing_change':
    groups.some(g=>g && Math.abs(g.z)>2)?'watch':'stable';
  let active=previous?.active??null, quiet=previous?.quiet??0;
  if (state.endsWith('_change')) active=state;
  if (enough) {
    quiet=groups.every((g,i)=>g?Math.abs(g.z)<1:i===2 && active!=='behavior_change')?quiet+1:0;
    if (quiet>=3) active=null;
  }
  return {group:rows[0].group,state,groups,active,quiet,reference,observed:rows.length,eligible:valid.length,scored:scored.length,
    cutoff:scored.length?Math.min(...scored.map(s=>s.base.cutoff)):null,sessions:sessions.length,
    maxShare:sessions.length?Math.max(...sessions.map(a=>a.length))/valid.length:null,merged:median(valid.map(s=>s.merged)),
    keys:[...new Set(rows.map(s=>s.key).filter(Boolean))],declarations:Object.fromEntries(Object.entries(Object.groupBy(rows,s=>s.state)).map(([k,v])=>[k,v.length])),
    attempts:valid.map(s=>[s.request,s.attempt,s.key,s.time,s.x[0],s.x[6]])};
}
export function controls(windows) {
  for (const w of windows) {
    const g=w.group;
    const peers=windows.filter(p=>p.group.node===g.node && p.group.protocol===g.protocol && p.group.route===g.route &&
      (p.group.account!==g.account || p.group.model!==g.model) && p.start<=w.end && p.end>=w.start && p.groups.filter(Boolean).length>=2);
    w.control=!peers.length?'无同期对照':peers.some(p=>matching(w.groups,p.groups).filter(Boolean).length>=2)?'共享环境变化待排查':'同期未见共同变化';
  }
}
