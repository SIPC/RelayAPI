import { errorToResponse } from "@/src/server/http/errors";
import { getUsageRanking } from "@/src/server/services/usageRanking";
import { requireWebRequest } from "@/src/server/services/webAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Hourly usage and per key, credential and model rankings for one local day
// or the seven local days ending on it. Read-only.
export async function GET(request: Request) {
  try {
    requireWebRequest(request);
    const params = new URL(request.url).searchParams;
    return Response.json(await getUsageRanking({
      date: params.get("date"),
      days: params.has("days") ? Number(params.get("days")) : 1,
      timeZone: params.get("tz"),
    }));
  } catch (error) {
    return errorToResponse(error, { operation: "admin.usage_ranking", request });
  }
}
