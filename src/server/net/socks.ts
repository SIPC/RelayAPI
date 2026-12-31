import "server-only";

import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { connect, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import { SocksClient } from "socks";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { CredentialProxyConfig } from "@/src/shared/types/entities";

export function proxyUrl(proxy: CredentialProxyConfig) {
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
    : "";
  return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
}

const transientCodes = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

export function createProxyAgent(url: string, timeout: number, retry: boolean, handshakeSignal?: AbortSignal) {
  const agent = new SocksProxyAgent(url, { keepAlive: false, maxSockets: 64, timeout });
  agent.connect = async (req, options) => {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(timeout), ...(handshakeSignal ? [handshakeSignal] : [])]);
    req.once("abort", abort);
    try {
      if (req.destroyed) abort();
      signal.throwIfAborted();
      const target = options.host;
      if (!target) throw new Error("Missing SOCKS destination");
      const host = agent.shouldLookup ? (await lookup(target)).address : target;
      // Only negotiate a tunnel twice. Once handed to HTTP/ws, even a reset
      // before response headers cannot tell us whether the POST was processed.
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const tunnel = connect({ host: agent.proxy.host || agent.proxy.ipaddress!, port: agent.proxy.port });
        const close = () => tunnel.destroy();
        signal.addEventListener("abort", close, { once: true });
        try {
          await once(tunnel, "connect", { signal });
          await SocksClient.createConnection({ proxy: agent.proxy, destination: { host, port: Number(options.port) },
            command: "connect", existing_socket: tunnel, timeout });
          signal.throwIfAborted();
        } catch (error) {
          tunnel.destroy();
          signal.throwIfAborted();
          // socks drops the original errno during negotiation.
          const transient = error instanceof Error && (transientCodes.has((error as NodeJS.ErrnoException).code || "") ||
            ["Socket closed", "read ECONNRESET", "write EPIPE"].includes(error.message));
          if (!retry || attempt || req.destroyed || !transient) throw error;
          continue;
        } finally {
          signal.removeEventListener("abort", close);
        }
        if (!handshakeSignal) tunnel.setTimeout(timeout, close);
        if (!options.secureEndpoint) return tunnel;
        const tls = connectTls({ ...options, socket: tunnel,
          servername: options.servername || (isIP(target) ? undefined : target) });
        tls.once("error", error => { req.destroy(error); tunnel.destroy(); });
        return tls;
      }
    } finally {
      req.off("abort", abort);
    }
  };
  return agent;
}
