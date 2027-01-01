import { after } from "next/server";
import { requireWebRequest } from "@/src/server/services/webAccess";
import { errorToResponse, HttpError } from "@/src/server/http/errors";
import { claimProbe, dubiasSnapshot, runProbe } from "@/src/server/services/dubias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireWebRequest(request);
    return Response.json(dubiasSnapshot(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorToResponse(error); }
}

export async function POST(request: Request) {
  try {
    requireWebRequest(request);
    if (!request.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "invalid_type", "需要 JSON 请求");
    const body = await request.json().catch(() => null);
    if (typeof body?.credential !== "string" || typeof body.model !== "string") throw new HttpError(400, "invalid_target", "请选择凭据和模型");
    const job = claimProbe({ credential: body.credential, model: body.model });
    if (!job) throw new HttpError(409, "probe_unavailable", "抽检正在进行、目标不可用或距上次抽检不足 10 分钟");
    after(() => runProbe(job));
    return Response.json({ id: job.id }, { status: 202 });
  } catch (error) { return errorToResponse(error); }
}
