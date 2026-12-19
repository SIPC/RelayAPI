import { errorToResponse } from "@/src/server/http/errors";
import { getAdminOverviewStats } from "@/src/server/repositories/logs";
import { requireWebRequest } from "@/src/server/services/webAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Web admin routes require the startup Web access key session.
// Overview returns aggregate request, token, cost, and performance metadata.
export async function GET(request: Request) {
  try {
    requireWebRequest(request);
    const params = new URL(request.url).searchParams;
    return Response.json(await getAdminOverviewStats({
      fresh: params.get("fresh") === "1", timeZone: params.get("tz"),
    }));
  } catch (error) {
    return errorToResponse(error);
  }
}
