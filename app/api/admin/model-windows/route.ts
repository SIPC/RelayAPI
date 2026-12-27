import { getLogDb } from "@/src/server/db/sqlite";
import { requireWebRequest } from "@/src/server/services/webAccess";
import { errorToResponse } from "@/src/server/http/errors";
import { loadReference } from "@/scripts/model-reference.mjs";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { serverConfig } from "@/src/server/config/env";
import type { baselineStatuses } from "@/scripts/model-baseline.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Snapshot = ReturnType<typeof baselineStatuses>;
let snapshot: Promise<Snapshot> | undefined;
function baselineSnapshot() {
  // Coalesce concurrent dashboard reads. Never scan observation history on the relay thread.
  return snapshot ??= new Promise<Snapshot>((resolve,reject)=>{
    const worker = new Worker(path.join(process.cwd(), "scripts/model-baseline.mjs"),
      {workerData:{dbPath:serverConfig.logDbPath}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(new Error('Baseline snapshot unavailable')));
  }).then(rows=>{
    setTimeout(()=>{snapshot=undefined;},60000).unref();
    return rows;
  },error=>{snapshot=undefined;throw error;});
}

export async function GET(request: Request) {
  try {
    requireWebRequest(request);
    const mode = process.env.RELAY_MODEL_OBSERVATION_MODE ?? "identity";
    if (!["collect","drift","identity"].includes(mode)) {
      return Response.json({mode:mode==='shadow'?mode:'off',rows:[]},{headers:{'Cache-Control':'no-store'}});
    }
    const db = getLogDb();
    const params = new URL(request.url).searchParams;
    const days = [1, 7, 30, 90].find(n => String(n) === params.get("days")) ?? 7;
    const page = Math.max(0, Math.min(10000, Math.floor(Number(params.get("page")) || 0)));
    const filters = ["detector_version=?", "end_ms>=?"];
    const args: (number|string)[] = [`v2:${mode}`,Date.now()-days*86400000];
    const terms: [string,string][]=[];
    for (const field of ["account","node","model","effort","keys","route","protocol","channel"]) {
      const value=params.get(field)?.trim().slice(0,128);
      if (value) {
        terms.push([field,value.toLowerCase()]);
        filters.push(`instr(lower(json_extract(evidence_json,'$.${field==='keys'?'keys':'group.'+field}')), lower(?))>0`);
        args.push(value);
      }
    }
    const ref = mode === "identity" ? loadReference() : {reason:"仅检测漂移"};
    const offset=Math.max(0,Math.min(10000,Math.floor(Number(params.get('baselinePage'))||0)))*6;
    const matches=(await baselineSnapshot()).filter(b=>b.paths.some(path=>terms.every(([field,value])=>{
      const actual=field==='model'||field==='effort'?b.group[field]:path[field];
      return String(actual??'').toLowerCase().includes(value);
    })));
    const models=Object.entries(Object.groupBy(matches,b=>b.group.model));
    const baseline=models.slice(offset,offset+6).map(([model,items])=>({model,
      tracks:items!.map(b=>({...b,paths:undefined}))}));
    const baselineTotal=models.length;
    if (mode==='collect') {
      return Response.json({mode, rows: [], baseline,baselineTotal},{headers:{'Cache-Control':'no-store'}});
    }
    const rows = db.prepare(`SELECT evidence_json FROM model_detection_windows WHERE ${filters.join(' AND ')}
      ORDER BY end_ms DESC, rowid DESC LIMIT 21 OFFSET ?`).all(...args,page*20);
    return Response.json({mode, reason:ref.reason, more:rows.length>20, baseline,baselineTotal, rows:rows.slice(0,20).map(row=>{
      const w=JSON.parse(String(row.evidence_json));
      if (ref.reason || w.reference.pin!==ref.pin || w.reference.expires<=Date.now()) {
        w.reference={reason:ref.reason || w.reference.reason || "参考版本已变更，等待新窗口",counts:{},reasons:{}};
      } else delete w.reference.pin;
      return w;
    })},{headers:{"Cache-Control":"no-store"}});
  } catch (error) { return errorToResponse(error); }
}
