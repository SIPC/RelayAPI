import { errorToResponse, HttpError } from "@/src/server/http/errors";
import {
  finishOAuthCallback,
  parseOAuthCallbackInput,
} from "@/src/server/services/codexCredentials";
import { requireWebRequest } from "@/src/server/services/webAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Web admin routes require the startup Web access key session.
// OAuth completion returns a public credential record; token plaintext is never returned.
export async function POST(request: Request) {
  try {
    requireWebRequest(request);
    const body = await request.json();
    const callbackInput = getCallbackInput(body);
    const searchParams = parseOAuthCallbackInput(callbackInput);
    if (body?.expectedState && body.expectedState !== searchParams.get("state")) {
      throw new HttpError(400, "oauth_state_mismatch", "回调与当前授权链接不匹配，请使用最新链接");
    }
    return Response.json(await finishOAuthCallback(searchParams));
  } catch (error) {
    return errorToResponse(error, {
      operation: "codex.oauth.callback",
      request,
    });
  }
}

export async function GET(request: Request) {
  try {
    requireWebRequest(request);
    return Response.json(
      await finishOAuthCallback(new URL(request.url).searchParams),
    );
  } catch (error) {
    return errorToResponse(error, {
      operation: "codex.oauth.callback",
      request,
    });
  }
}

function getCallbackInput(body: unknown) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const input = body as { callbackUrl?: unknown; callback_url?: unknown };
    return input.callbackUrl ?? input.callback_url;
  }
  return body;
}
