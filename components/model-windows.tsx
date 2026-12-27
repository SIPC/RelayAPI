"use client";
import * as React from "react";
import { adminRequest } from "@/lib/admin-api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

type Evidence = {
  id:string; start:number; end:number; slot:number; state:string; active:string|null; control:string;
  group:{model:string;account:string;node:string;protocol:string;effort:string;route:string;task:string};
  groups:({name:string;z:number;base:number;value:number}|null)[];
  observed:number; eligible:number; scored:number; sessions:number; maxShare:number|null; merged:number|null; cutoff:number|null;
  declarations:Record<string,number>; reference:{source?:string;reason?:string;counts:Record<string,number>;reasons:Record<string,number>};
  attempts:[string,number,string|null,number,number,number|null][];
};
type Result={mode:string;reason?:string;more:boolean;rows:Evidence[];baseline?:{model:string;tracks:Baseline[]}[];baselineTotal:number};
type Baseline={bucket:string;group:{model:string;effort:string|null;task:string};samples:number;sessions:number|null;days:number;dates?:number[];requiredSamples:number;requiredDays:number;progress:number;state:'cold_start'|'ready'|'insufficient_data';missing:string[];cutoff?:number};
const modes:Record<string,string>={off:'采集已关闭',collect:'仅采集，未评估',shadow:'后台评估，不展示结果',drift:'仅检测行为变化',identity:'行为变化与参考匹配'};
const states:Record<string,string>={cold_start:'基线不足',insufficient_data:'样本不足',stable:'未见持续变化',watch:'待下一窗口确认',behavior_change:'推理行为变化',pacing_change:'传输或推理节奏变化'};
const metrics:Record<string,string>={ttft:'首字 ms',wait:'首包后等待 ms',read50:'读块 P50 ms',read90:'读块 P90 ms',pause:'暂停率',speed:'字节/秒',share:'推理占比',reasoning:'推理 Token',output:'输出 Token'};
const pct=(v:number|null)=>v===null?'未知':`${(v*100).toFixed(1)}%`;
const date=(v:number)=>new Date(v).toLocaleString('zh-CN',{hour12:false});
const baselineStates={cold_start:'建立中',ready:'已就绪',insufficient_data:'数据不足'};

export function ModelWindows(){
  const [query,setQuery]=React.useState({filters:'days=7',page:0,baselinePage:0});
  const [data,setData]=React.useState<Result>();
  const [error,setError]=React.useState(false);
  React.useEffect(()=>{
    const controller=new AbortController();
    adminRequest<Result>(`/api/admin/model-windows?${query.filters}&page=${query.page}&baselinePage=${query.baselinePage}`,{signal:controller.signal,cache:'no-store'})
      .then(r=>{if(!controller.signal.aborted)setData(r);}).catch(()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[query]);
  function load(filters:string,page:number,baselinePage=0){setError(false);setData(undefined);setQuery({filters,page,baselinePage});}
  const visible=data && ['identity','drift'].includes(data.mode);
  return <div className="grid min-w-0 gap-4">
    <Card><CardHeader className="pb-3"><CardTitle className="flex flex-wrap items-center gap-2">模型观测{data?.baseline && <Badge variant="outline">{data.baselineTotal} 个模型</Badge>}</CardTitle><CardDescription>{error?'加载失败，请重试':data?modes[data.mode]:'正在读取窗口…'}{data?.reason && data.mode==='identity' && ` · 无法判断：${data.reason}`}</CardDescription></CardHeader>
      <CardContent><form className="grid grid-cols-2 items-end gap-3 text-xs font-medium md:grid-cols-5" onSubmit={e=>{e.preventDefault();load(new URLSearchParams(new FormData(e.currentTarget) as unknown as Record<string,string>).toString(),0);}}>
        <label className="grid gap-1.5">窗口时间<select aria-label="时间范围" name="days" defaultValue="7" className="h-9 rounded-md border bg-background px-2 text-sm">{[1,7,30,90].map(n=><option key={n} value={n}>近 {n} 天</option>)}</select></label>
        {Object.entries({model:'转发模型',account:'账号标识',node:'节点标识',keys:'Key 标识',effort:'推理档位',route:'路径',protocol:'协议',channel:'渠道标识'}).map(([name,label])=><label key={name} className="grid min-w-0 gap-1.5">{label}<Input name={name} aria-label={label} placeholder="不限" maxLength={128}/></label>)}
        <Button type="submit">查询</Button></form>
        {visible && <p className="mt-3 text-xs text-muted-foreground">每 50 条有效样本一个窗口，按 UTC 每两小时结算，预留 5 分钟接收迟到数据。筛选 Key 只定位包含它的分组和窗口。参考相似度不能证明执行模型。</p>}
      </CardContent></Card>
    {data?.baseline && <Card className="min-w-0"><CardHeader className="pb-3"><CardTitle>基线建立进度</CardTitle>
      <CardDescription>展开模型查看各推理档位的文本和工具基线。每条基线需 200 条有效样本，覆盖至少 3 个 UTC 日期。</CardDescription>
      <CardDescription>近 7 天含今天，时间筛选仅影响窗口。辅助筛选只定位基线，不改变共享样本数。{data.mode==='collect'?'仅采集模式不冻结基线。':'已就绪基线展示冻结时的数据。'}</CardDescription></CardHeader>
      <CardContent className="grid gap-3">
        {!data.baseline.length && <p className="text-sm text-muted-foreground">暂无匹配的观测数据，无法判断基线进度。</p>}
        {data.baseline.map(({model,tracks})=>{
          const ready=tracks.filter(b=>b.state==='ready').length;
          const maxProgress=Math.max(...tracks.map(b=>b.progress));
          return <details key={model} className="group min-w-0 rounded-lg border bg-card p-3 text-sm shadow-sm">
          <summary className="flex cursor-pointer list-none items-start gap-3 font-medium [&::-webkit-details-marker]:hidden">
            <span className="text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true">›</span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="break-all">{model}</span>
                <span className="font-normal text-foreground tabular-nums">有效样本 {tracks.reduce((n,b)=>n+b.samples,0)} · 已就绪 {ready}/{tracks.length} 条基线</span>
              </span>
              <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-muted"><span className="block h-full rounded-full bg-primary" style={{width:`${maxProgress}%`}} /></span>
              <span className="mt-1 block text-xs font-normal text-muted-foreground">单条基线最高进度 {maxProgress}%</span>
            </span>
          </summary>
          <div className="mt-3 grid gap-2 border-t pt-3">{tracks.map(({group:g,...b})=><section key={b.bucket} className="rounded-md bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{g.effort??'未指定档位'} · {g.task==='tool'?'工具请求':'文本请求'}</span><Badge variant={b.state==='ready'?'default':'secondary'}>{baselineStates[b.state]}</Badge></div>
          <div className="mt-3 grid grid-cols-2 gap-2 text-xs tabular-nums text-muted-foreground sm:grid-cols-4"><span>有效样本 <strong className="text-foreground">{b.samples}/{b.requiredSamples}</strong></span><span>有效会话 <strong className="text-foreground">{b.sessions??'未知'}</strong></span><span>覆盖日期 <strong className="text-foreground">{b.days}/{b.requiredDays}</strong></span><strong className="text-foreground sm:text-right">{b.progress}%</strong></div>
          <div role="progressbar" aria-label="基线采集进度" aria-valuenow={b.progress} className="my-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-all" style={{width:`${b.progress}%`}} /></div>
          <p className="text-xs text-muted-foreground">{b.cutoff?`基线已冻结 · 截止 ${date(b.cutoff)}`:b.missing.join('；')}</p>
          {!!b.dates?.length && <p className="mt-1 text-xs text-muted-foreground">覆盖日期（UTC）：{b.dates.map(d=>new Date(d*86400000).toISOString().slice(0,10)).join('、')}</p>}
        </section>)}</div></details>})}
        {(query.baselinePage>0 || data.baselineTotal>6) && <div className="flex items-center justify-end gap-2 text-sm"><Button variant="outline" disabled={!query.baselinePage} onClick={()=>load(query.filters,query.page,query.baselinePage-1)}>上一组</Button>{query.baselinePage+1} / {Math.ceil(data.baselineTotal/6)}<Button variant="outline" disabled={(query.baselinePage+1)*6>=data.baselineTotal} onClick={()=>load(query.filters,query.page,query.baselinePage+1)}>下一组</Button></div>}
      </CardContent></Card>}
    {visible && !data.rows.length && <p className="p-6 text-center text-sm text-muted-foreground">没有符合条件的已结算窗口</p>}
    {data?.rows.map(w=>{
      const g=w.group,r=w.reference,accepted=Object.values(r.counts).reduce((a,b)=>a+b,0);
      const first=g.task.endsWith('tool')?'首个工具参数':'首字';
      return <Card key={`${w.id}:${w.slot}`} className="min-w-0 break-words">
        <CardHeader><CardTitle className="flex flex-wrap items-center gap-2"><span className="break-all">{g.model??'模型缺失'}</span><Badge variant="secondary">{states[w.state]}</Badge>{w.active && w.active!==w.state && <Badge variant="outline">未恢复：{states[w.active]}</Badge>}</CardTitle>
          <CardDescription>{date(w.start)} 至 {date(w.end)} · 账号 {g.account.slice(0,10)} · 节点 {g.node.slice(0,10)} · {g.route} · {g.protocol} · {g.task} · {g.effort??'未指定推理档位'}</CardDescription></CardHeader>
        <CardContent className="grid gap-4 text-sm md:grid-cols-[1fr_1.5fr_1.2fr]">
          <section><h3 className="mb-2 font-medium">上游声明</h3><p>可见 {w.observed-(w.declarations.missing??0)}/{w.observed} · 冲突 {w.declarations.conflict??0}</p><p>一致 {w.declarations.match??0} · 不同 {w.declarations.mismatch??0}</p><p className="text-muted-foreground">有效 {w.eligible}/{w.observed} · 可评分 {w.scored}</p><p className="text-muted-foreground">已知会话 {w.sessions} · 最大占比 {pct(w.maxShare)}</p></section>
          <section><h3 className="mb-2 font-medium">行为变化</h3>{w.groups.map((m,i)=><p key={i} className="tabular-nums">{[first,'节奏','推理与输出'][i]} · {m?`${m.name==='ttft'?first+' ms':metrics[m.name]} ${m.base.toFixed(2)} → ${m.value.toFixed(2)} (z ${m.z.toFixed(1)})`:'无法评分'}</p>)}<p className="text-muted-foreground">{w.control} · 合包 {pct(w.merged)}</p><p className="text-muted-foreground">{w.cutoff?`最早基线截止 ${date(w.cutoff)}`:'基线需跨 3 天且至少 200 条'}</p></section>
          <section><h3 className="mb-2 font-medium">参考匹配</h3>{!accepted && <p>无法判断：{r.reason??(w.eligible?'样本均被拒识':'没有有效样本')}</p>}
          {Object.entries(r.counts).map(([label,n])=><p key={label}>更接近 {label} 参考组：{n}/{w.eligible}（{pct(n/w.eligible)}）</p>)}
          {r.source && <p className="text-muted-foreground">来源 {r.source} · 拒识 {w.eligible?pct(1-accepted/w.eligible):'无样本'}</p>}
          {Object.entries(r.reasons).map(([k,n])=><p key={k}>{k} · {n}</p>)}</section>
          {!!w.attempts.length && <details className="min-w-0 border-t pt-3 md:col-span-3"><summary className="cursor-pointer">查看脱敏尝试（{w.attempts.length}）</summary><div className="mt-2 max-h-56 overflow-auto font-mono text-xs">{w.attempts.map(([id,n,key,t,ms,share])=><p key={`${id}:${n}`} className="py-1">{date(t)} · {id.slice(-10)} #{n} · Key {key?.slice(0,10)??'未知'} · {first} {ms.toFixed(1)} ms · 推理占比 {pct(share)}</p>)}</div></details>}
        </CardContent></Card>;
    })}
    {visible && (query.page>0 || data.more) && <div className="flex justify-end gap-2">{[-1,1].map(d=><Button variant="outline" key={d} disabled={d<0?!query.page:!data.more} onClick={()=>load(query.filters,query.page+d,query.baselinePage)}>{d<0?'上一页':'下一页'}</Button>)}</div>}
  </div>;
}
