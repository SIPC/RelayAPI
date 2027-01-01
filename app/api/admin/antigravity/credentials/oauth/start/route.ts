import { errorToResponse, HttpError } from "@/src/server/http/errors";
import { startAntigravityOAuthLoginSession } from "@/src/server/services/antigravityCredentials";
import { requireWebRequest } from "@/src/server/services/webAccess";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    requireWebRequest(request);
    const body = await request.text();
    if (body && JSON.parse(body)?.proxyPoolId != null) {
      throw new HttpError(400, "oauth_proxy_unsupported", "Antigravity 暂不支持代理池授权");
    }
    return Response.json(startAntigravityOAuthLoginSession());
  } catch (error) {
    return errorToResponse(error);
  }
}
