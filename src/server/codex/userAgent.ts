import { serverConfig } from "@/src/server/config/env";

const BUILTIN_IDENTIFIERS = ["codex-desktop", "codex desktop", "codex-rs", "codex_cli_rs", "codex-tui", "codex_exec", "codex-acp", "codex_acp"];

/** CPA-compatible product-boundary matching; this only classifies inbound clients. */
export function isCodexClientUserAgent(userAgent: string | null | undefined, extra = serverConfig.codexExtraUserAgents) {
  const ua = String(userAgent || "").trim().toLowerCase();
  if (!ua) return false;
  if (BUILTIN_IDENTIFIERS.some(identifier => ua.includes(identifier))) return true;
  return extra.some((raw) => {
    const entry = String(raw || "").trim().toLowerCase();
    if (!entry || entry.replace(/\/+$/, "") === "") return false;
    if (entry.endsWith("/")) return ua.startsWith(entry);
    return ua === entry || (["/", " ", "\t"].includes(ua[entry.length] || "") && ua.startsWith(entry));
  });
}

export function isCodexClientOriginator(originator: string | null | undefined, extra = serverConfig.codexExtraUserAgents) {
  const value = String(originator || "").trim().toLowerCase();
  return extra.some((raw) => {
    const entry = String(raw || "").trim().toLowerCase().replace(/\/+$/, "");
    return Boolean(entry) && (value === entry || value.startsWith(`${entry}/`));
  });
}
