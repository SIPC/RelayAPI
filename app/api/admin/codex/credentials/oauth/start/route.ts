import { errorToResponse } from "@/src/server/http/errors";
import { startOAuthLoginSession } from "@/src/server/services/codexCredentials";
import { requireWebRequest } from "@/src/server/services/webAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Web admin routes require the startup Web access key session.
// Starting OAuth returns no Codex token plaintext.
export async function POST(request: Request) {
  try {
    requireWebRequest(request);
    const body = await request.text();
    const input = body ? JSON.parse(body) : {};
    return Response.json(await startOAuthLoginSession(input));
  } catch (error) {
    return errorToResponse(error, {
      operation: "codex.oauth.start",
      request,
    });
  }
}
