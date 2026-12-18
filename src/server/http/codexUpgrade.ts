import "server-only";

import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CodexResponsesSseFramer } from "@/src/server/codex/sse";
import { CodexSocket } from "@/src/server/codex/websocket";
import { authenticateRelayRequest } from "@/src/server/services/apiKeys";
import { handleRawCodexResponses } from "@/src/server/http/relay";
import { isHttpError } from "@/src/server/http/errors";

// Next App Router handles POST but not Upgrade. Only the two Responses upgrade
// routes are rewritten here. Each turn still runs normal auth, routing and metering.
export async function startCodexUpgradeServer(port: number) {
  const server = createServer((_, res) => res.writeHead(426).end());
  const gateway = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const path = req.url?.split("?")[0];
    if (path !== "/v1/responses" && path !== "/backend-api/codex/responses") return socket.destroy();
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === "string" && !/^(sec-websocket-|upgrade$|connection$|content-length$|content-encoding$)/i.test(name)) headers.set(name, value);
    }
    const url = `http://localhost${path}`;
    try { authenticateRelayRequest(new Request(url, { headers })); }
    catch (error) {
      const status = isHttpError(error) ? error.status : 500;
      socket.end(`HTTP/1.1 ${status} Request rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    gateway.handleUpgrade(req, socket, head, client => {
      req.socket.setTimeout(30 * 60 * 1000, () => client.terminate());
      serve(client, url, headers);
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

function serve(client: WebSocket, url: string, headers: Headers) {
  const upstream = new CodexSocket();
  let active = false;
  let previous: { model: string; managed: boolean; tier?: string } | undefined;
  client.on("error", () => client.terminate());
  client.on("close", () => upstream.close());
  const fail = (status: number, code: string) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "error", status, error: { code, message: code } }));
  };
  client.on("message", async data => {
    if (active) return fail(409, "response_in_progress");
    active = true;
    try {
      let turn;
      try { turn = JSON.parse(data.toString()); }
      catch { return fail(400, "invalid_json"); }
      if (turn?.type !== "response.create" && turn?.type !== "response.append") return fail(400, "invalid_request");
      if (turn.type === "response.append") turn.previous_response_id ??= upstream.lastId;
      if (turn.previous_response_id || turn.type === "response.append") {
        if (!previous || !upstream.lastId || turn.previous_response_id !== upstream.lastId) return fail(409, "previous_response_not_found");
        turn.model ??= previous.model;
        turn.prompt_cache_key ??= upstream.cacheKey;
        turn.service_tier ??= previous.tier;
        if (previous.managed) turn.client_metadata = { ...turn.client_metadata, cpa_session_instructions: "reuse" };
        else if (turn.client_metadata?.cpa_session_instructions) return fail(409, "session_instructions_missing");
      }
      if (typeof turn.model !== "string" || !turn.model.trim()) return fail(400, "missing_model");
      delete turn.type;
      turn.stream = true;
      const response = await handleRawCodexResponses(new Request(url, { method: "POST", headers, body: JSON.stringify(turn) }), upstream);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return fail(response.status, response.status === 409 ? "previous_response_not_found" : "request_failed");
      }
      const framer = new CodexResponsesSseFramer();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let terminal = false;
      while (true) {
        const chunk = await reader.read();
        if (client.readyState !== WebSocket.OPEN) return await reader.cancel();
        for (const frame of chunk.done ? framer.flush() : framer.push(chunk.value)) {
          if (!frame.event || terminal) continue;
          if (frame.event.type === "response.completed") {
            previous = { model: turn.model, tier: turn.service_tier, managed: !!turn.client_metadata?.cpa_session_instructions };
            terminal = true;
          } else if (["error", "response.failed", "response.incomplete"].includes(String(frame.event.type))) terminal = true;
          if (client.bufferedAmount > 16 << 20) return client.terminate();
          client.send(frame.data);
        }
        if (chunk.done) break;
      }
    } catch {
      upstream.close();
      client.close(1011, "Codex stream interrupted");
    } finally {
      active = false;
    }
  });
}
