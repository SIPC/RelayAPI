"use client";
import * as React from "react";
import { adminRequest } from "@/lib/admin-api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import type { dubiasSnapshot } from "@/src/server/services/dubias";

type Snapshot = ReturnType<typeof dubiasSnapshot>;
const url = "/api/admin/model-windows";
const labels: Record<string,string> = { consistent: "首选与请求一致", watch: "待复核", alert: "疑似不符", failed: "检测失败", insufficient: "证据不足", running: "抽检中" };
const time = (ms: number) => new Date(ms).toLocaleString("zh-CN", { month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false });

export function ModelWindows() {
  const [data,setData] = React.useState<Snapshot>();
  const [error,setError] = React.useState("");
  const [pending,setPending] = React.useState(false);
  const [revision,refresh] = React.useReducer(n => n+1,0);
  const busy = data?.rows.some(row => row.runs[0]?.state === "running");
  React.useEffect(() => {
    const controller = new AbortController();
    const load = () => adminRequest<Snapshot>(url, { signal:controller.signal, cache:"no-store" })
      .then(result => { if (!controller.signal.aborted) { setData(result); setError(""); } })
      .catch(() => { if (!controller.signal.aborted) setError("读取抽检记录失败，请刷新重试。"); });
    void load();
    const timer = setInterval(load, busy ? 3000 : 30000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [busy,revision]);
  async function start({ credential, model, label }: Snapshot["rows"][number]) {
    if (!window.confirm(`使用 ${label} 抽检 ${model}？最多发送 3 次计费请求，下次定时抽检顺延 6 小时。`)) return;
    setPending(true);
    try { await adminRequest(url, { method:"POST", body:{ credential, model } }); refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "抽检启动失败"); }
    finally { setPending(false); }
  }
  const alerts = data?.rows.filter(row => row.runs[0]?.state === "alert").length ?? 0;
  return <Card className="min-w-0">
    <CardHeader>
      <CardTitle className="flex flex-wrap items-center gap-2">Dubias 数字指纹
        {data && <Badge variant="secondary">{data.scheduled ? "每 6 小时" : "仅手动"}</Badge>}
        <Button className="ml-auto" size="sm" variant="outline" onClick={refresh}>刷新</Button>
      </CardTitle>
      <CardDescription>每个 Codex 凭据和模型串行发送 3 次低推理请求，本地评分。库内排名仅供抽检，不能证明单条请求的执行模型。</CardDescription>
      <CardDescription>连续两轮以至少 90% 的库内概率指向同一其他模型时告警，不自动停用凭据。</CardDescription>
    </CardHeader>
    <CardContent className="text-sm">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {alerts > 0 && <p role="alert" className="mb-3 rounded-lg bg-destructive/10 p-3 text-destructive">{alerts} 项疑似不符，请核对渠道及最近两轮候选。</p>}
      {!data && !error && <p>正在读取抽检记录…</p>}
      {data && !data.rows.length && <p className="text-muted-foreground">暂无可抽检目标。请检查 Codex 凭据和渠道是否启用，并允许 gpt-6.3-astra 或 gpt-6-luna。</p>}
      <div className="divide-y">{data?.rows.map(row => {
        const run = row.runs[0];
        const waiting = row.manualAt > data.now;
        return <section key={`${row.credential}:${row.model}`} className="py-4">
          <div className="grid items-center gap-3 lg:grid-cols-[1.3fr_1fr_1fr_auto]">
            <div className="min-w-0"><strong>{row.model}</strong><p className="break-all text-muted-foreground">{row.label}</p>
              <p className="break-all text-xs text-muted-foreground">{row.channel} · {row.proxy}</p></div>
            <div><Badge variant={run?.state === "alert" ? "destructive" : "secondary"}>{run ? labels[run.state] : "待抽检"}</Badge>
              {run?.candidate && <p className="mt-1 break-all">{run.candidate} {run.probability != null && `${(run.probability*100).toFixed(1)}%`}</p>}
              {run?.reason && <p className="mt-1 text-xs text-muted-foreground">{run.reason}</p>}</div>
            <div className="text-xs leading-5 text-muted-foreground tabular-nums">
              {run && <p>{time(run.started)} · {run.samples}/3 · {run.tokens.toLocaleString()} tokens</p>}
              <p>{row.blocked || (data.scheduled ? row.due > data.now ? `下次 ${time(row.due)}` : "等待调度" : "定时已暂停")}</p></div>
            <Button size="sm" variant="outline" disabled={busy || pending || !!row.blocked || waiting} onClick={() => start(row)}>{waiting && run?.state !== "running" ? "间隔 10 分钟" : "立即抽检"}</Button>
          </div>
          {run && <details className="mt-2 text-xs text-muted-foreground"><summary className="cursor-pointer">最近 {row.runs.length} 轮</summary>
            {row.runs.map(r => <p key={r.id} className="mt-2 break-words">{time(r.started)} · {r.manual ? "手动" : "定时"} · {labels[r.state]} · {r.candidate || r.reason || `${r.samples}/3`} · {r.tokens.toLocaleString()} tokens</p>)}
          </details>}
        </section>;
      })}</div>
    </CardContent>
  </Card>;
}
