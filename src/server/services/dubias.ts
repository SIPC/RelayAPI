import "server-only";
import { once } from "node:events";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { getLogDb } from "@/src/server/db/sqlite";
import { listChannels } from "@/src/server/repositories/channels";
import { listCodexCredentials } from "@/src/server/repositories/codexCredentials";
import { reserveCredentialLease, releaseCredentialLease } from "@/src/server/repositories/credentialLeases";
import { codexQuotaFloorState } from "@/src/server/services/codexQuota";
import { codexFetch, parseCodexSseResponse, extractTextFromCodexResponse, extractUsageFromCodexResponse } from "@/src/server/codex/client";
import { HttpError } from "@/src/server/http/errors";

const interval = 6 * 3600_000;
const manualGap = 10 * 60_000;
const models = ["gpt-6.3-astra", "gpt-6-luna"];
type Run = {
  id: number; channel: string; started: number; state: string; samples: number; tokens: number;
  candidate: string | null; probability: number | null; reason: string | null; bank: string | null; manual: number;
};

function targets(now: number) {
  const channels = listChannels().filter(c => c.provider === "codex" && c.enabled && c.status !== "disabled" && c.capabilities.includes("responses"));
  const history = getLogDb().prepare("SELECT * FROM dubias_runs WHERE credential=? AND model=? ORDER BY started DESC LIMIT 5");
  return listCodexCredentials().filter(c => c.enabled).flatMap(c => models.flatMap(model => {
    const channel = channels.find(ch => ch.credentialIds.includes(c.id) && (!ch.modelAllowlist.length || ch.modelAllowlist.includes(model)));
    if (!channel) return [];
    const runs = history.all(c.id, model) as Run[];
    if (runs[0]?.state === "running" && runs[0].started <= now - manualGap) {
      runs[0].state = "failed";
      runs[0].reason = "任务中断";
    }
    const last = runs[0]?.started ?? 0;
    const blocked = [c.cooldownUntil, channel.cooldownUntil].some(t => t && Date.parse(t) > now) ? "冷却中"
      : c.expiresAt && Date.parse(c.expiresAt) <= now ? "凭据已过期"
      : codexQuotaFloorState(c.id, { now }).skipped ? "额度保护" : null;
    return [{ credential: c.id, label: c.email || c.id, model, channel: { ...channel, credentialId: c.id },
      proxy: c.proxy?.enabled ? "独立代理" : c.proxyPoolId ? "代理池绑定" : c.useGlobalProxy ? "全局代理" : "直连",
      blocked, runs, due: last + interval, manualAt: last + manualGap }];
  }));
}

export function dubiasSnapshot() {
  const now = Date.now();
  return { now, scheduled: process.env.RELAY_DUBIAS_SCHEDULE !== "off", rows: targets(now).map(({ channel, ...row }) => ({ ...row, channel: channel.name })) };
}

export function claimProbe(manual?: { credential: string; model: string }, now = Date.now()) {
  const db = getLogDb();
  db.prepare("UPDATE dubias_runs SET state='failed',reason='任务中断' WHERE state='running' AND started<=?").run(now - manualGap);
  if (db.prepare("SELECT 1 FROM dubias_runs WHERE state='running'").get()) return;
  const target = targets(now).filter(t => !t.blocked && (manual
    ? t.credential === manual.credential && t.model === manual.model && t.manualAt <= now : t.due <= now))
    .sort((a,b) => a.due - b.due)[0];
  if (!target) return;
  const { credential, model, channel } = target;
  // One global in-flight slot; recheck the target's deadline under the SQLite write lock.
  const result = db.prepare(`INSERT OR IGNORE INTO dubias_runs(credential,channel,model,started,manual,state)
    SELECT ?,?,?,?,?,'running' WHERE NOT EXISTS (SELECT 1 FROM dubias_runs WHERE credential=? AND model=? AND started>?)`)
    .run(credential, channel.id, model, now, Number(!!manual), credential, model, now - (manual ? manualGap : interval));
  if (result.changes) return { id: Number(result.lastInsertRowid), credential, model, channel };
}

type Job = NonNullable<ReturnType<typeof claimProbe>>;
type Score = { candidate: string | null; probability: number | null; valid: boolean; replay: boolean };

export function finishProbe(job: Job, bank: string, score: Score) {
  const db = getLogDb();
  const previous = db.prepare("SELECT * FROM dubias_runs WHERE credential=? AND model=? AND id<? ORDER BY id DESC LIMIT 1")
    .get(job.credential, job.model, job.id) as Run | undefined;
  // This is a local alert policy on a closed-set ranking, not a Dubias identity verdict.
  const weak = score.replay || !score.valid || !score.candidate || (score.probability ?? 0) < 0.9;
  const repeat = previous && previous.channel === job.channel.id && previous.bank === bank &&
    previous.candidate === score.candidate && ["watch", "alert"].includes(previous.state);
  const state = weak ? "insufficient" : score.candidate === job.model ? "consistent" : repeat ? "alert" : "watch";
  db.prepare(`UPDATE dubias_runs SET state=?,candidate=?,probability=?,bank=?,reason=? WHERE id=? AND state='running'`)
    .run(state, score.candidate, score.probability, bank, score.replay ? "疑似重放" : weak ? "样本不足或库内概率低于 90%" : null, job.id);
}

export async function runProbe(job: Job) {
  const db = getLogDb();
  const lease = `dubias-${crypto.randomUUID()}`;
  let worker: Worker | undefined;
  let reason = "本地指纹库加载失败";
  try {
    worker = new Worker(path.join(process.cwd(), "scripts/dubias.mjs"));
    const [{ challenges, bank }] = await once(worker, "message", { signal: AbortSignal.timeout(30_000) });
    const answers: string[] = [];
    const probe = {};
    if (challenges.length !== 3) throw new Error();
    for (const { prompt } of challenges) {
      reason = "凭据、渠道或额度不可用";
      const target = targets(Date.now()).find(t => t.credential === job.credential && t.model === job.model);
      if (!target || target.blocked || target.channel.id !== job.channel.id || target.channel.baseUrl !== job.channel.baseUrl ||
        target.runs[0]?.id !== job.id || target.runs[0].state !== "running" || !reserveCredentialLease(job.credential, lease)) throw new Error();
      try {
        reason = "上游连接失败或超时";
        const { response } = await codexFetch("/responses", {
          model: job.model, stream: true, store: false, instructions: "", reasoning: { effort: "low" },
          input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
        }, { native: true, probe, stream: true, channel: job.channel, sourceHeaders: new Headers(), signal: AbortSignal.timeout(120_000) });
        if (!response.ok) {
          reason = `上游返回 HTTP ${response.status}`;
          await response.body?.cancel();
          throw new Error();
        }
        reason = "上游未返回完整回答";
        const result = parseCodexSseResponse(await response.text());
        if (!result || result.status !== "completed") throw new Error();
        answers.push(extractTextFromCodexResponse(result));
        db.prepare("UPDATE dubias_runs SET samples=samples+1,tokens=tokens+? WHERE id=?").run(extractUsageFromCodexResponse(result).totalTokens, job.id);
      } finally { releaseCredentialLease(job.credential, lease); }
    }
    reason = "本地评分失败";
    const score = once(worker, "message", { signal: AbortSignal.timeout(30_000) });
    worker.postMessage(answers);
    finishProbe(job, bank, (await score)[0]);
  } catch (error) {
    if (error instanceof HttpError && error.code === "probe_proxy_unavailable") reason = "绑定代理不可用";
    db.prepare("UPDATE dubias_runs SET state='failed',reason=? WHERE id=? AND state='running'").run(reason, job.id);
  } finally { await worker?.terminate(); }
}

export function startDubiasScheduler() {
  if (process.env.RELAY_DUBIAS_SCHEDULE === "off") return;
  setInterval(async () => {
    try {
      const job = claimProbe();
      if (job) await runProbe(job);
    } catch { console.warn("Dubias scheduling unavailable"); }
  }, 60_000).unref();
}
