import "server-only";

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  CredentialProxyConfig,
  CredentialProxyType,
} from "@/src/shared/types/entities";

const projectRoot = path.join(/*turbopackIgnore: true*/ process.cwd());

function projectPath(...segments: string[]) {
  return path.join(/*turbopackIgnore: true*/ process.cwd(), ...segments);
}

function resolveFromProject(inputPath: string | undefined, fallback: string) {
  const value = inputPath?.trim();
  if (!value) {
    return fallback;
  }
  return path.isAbsolute(value) ? value : projectPath(value);
}

function intEnv(name: string, fallback: number) {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function listEnv(name: string) {
  return (process.env[name] || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function ensureLocalSecret(dataDir: string) {
  const secretPath = path.join(dataDir, ".relay-encryption-key");
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing) {
      return existing;
    }
  }
  const generated = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 });
  return generated;
}

function resolvePathList(value: string | undefined) {
  if (!value?.trim()) {
    return [];
  }
  return value
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (path.isAbsolute(item) ? item : projectPath(item)));
}

function resolveGlobalProxy(): CredentialProxyConfig | null {
  const raw =
    process.env.RELAY_GLOBAL_SOCKS_PROXY ||
    process.env.RELAY_GLOBAL_PROXY ||
    process.env.CODEX_PROXY ||
    "";
  const value = raw.trim();
  if (!value) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Global proxy must be a valid socks5:// or socks5h:// URL");
  }

  const type = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (type !== "socks5" && type !== "socks5h") {
    throw new Error("Global proxy only supports socks5:// and socks5h:// URLs");
  }

  const port = Number.parseInt(parsed.port || "", 10);
  if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Global proxy URL must include host and port");
  }

  return {
    enabled: true,
    type: type as CredentialProxyType,
    host: parsed.hostname,
    port,
    username: decodeURIComponent(parsed.username || ""),
    password: decodeURIComponent(parsed.password || ""),
  };
}

const DEFAULT_CODEX_USER_AGENT =
  "codex-tui/0.179.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.179.0)";
const codexUserAgentFromEnv = process.env.CODEX_USER_AGENT?.trim() || "";
const codexUserAgentSource: "environment" | "default" = codexUserAgentFromEnv
  ? "environment"
  : "default";

const port = intEnv("PORT", 3000);
const dataDir = resolveFromProject(process.env.DATA_DIR, projectPath("data"));

export function getEncryptionSecret() {
  // Token encryption is lazy so build-time dashboard reads do not create a secret file.
  return (
    process.env.RELAY_ENCRYPTION_KEY ||
    process.env.RELAY_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    ensureLocalSecret(dataDir)
  );
}

export const serverConfig = {
  projectRoot,
  port,
  dataDir,
  mainDbPath: resolveFromProject(
    process.env.RELAY_MAIN_DB_PATH,
    path.join(dataDir, "relay-main.sqlite"),
  ),
  logDbPath: resolveFromProject(
    process.env.RELAY_LOG_DB_PATH,
    path.join(dataDir, "relay-log.sqlite"),
  ),
  sqliteBusyTimeoutMs: intEnv("SQLITE_BUSY_TIMEOUT_MS", 10_000),
  codexRedirectUri:
    process.env.CODEX_REDIRECT_URI || "http://localhost:1455/auth/callback",
  codexBaseUrl: (
    process.env.CODEX_BASE_URL || "https://chatgpt.com/backend-api/codex"
  ).replace(/\/+$/, ""),
  codexDefaultModel: process.env.CODEX_DEFAULT_MODEL || "gpt-6.1-sol",
  // Additional inbound native Codex client products. These never alter the
  // unified outbound User-Agent profile.
  codexExtraUserAgents: listEnv("CODEX_EXTRA_USER_AGENTS"),
  claudeRedirectUri:
    process.env.CLAUDE_REDIRECT_URI || "http://localhost:54545/callback",
  claudeBaseUrl: (
    process.env.CLAUDE_BASE_URL || "https://api.anthropic.com"
  ).replace(/\/+$/, ""),
  claudeDefaultModel: process.env.CLAUDE_DEFAULT_MODEL || "claude-sonnet-4-5",
  // Extra Claude Code entrypoint labels treated as native, mirroring CPA's
  // header-defaults.native-entrypoints. Comma-separated, case-insensitive.
  claudeNativeEntrypoints: listEnv("CLAUDE_NATIVE_ENTRYPOINTS"),
  // How long a conversation stays bound to one upstream account. Deliberately
  // independent of the prompt-cache TTL: a short 5m cache must not move a
  // running session to another account (cold cache) after a brief pause.
  claudeSessionAffinityTtlMs: intEnv("CLAUDE_SESSION_AFFINITY_TTL_MS", 3_600_000),
  claudeUserAgent:
    process.env.CLAUDE_USER_AGENT || "claude-cli/2.1.354 (external, cli)",
  claudeStainlessPackageVersion:
    process.env.CLAUDE_STAINLESS_PACKAGE_VERSION || "0.128.0",
  claudeStainlessRuntimeVersion:
    process.env.CLAUDE_STAINLESS_RUNTIME_VERSION || "v26.12.1",
  claudeStainlessOs: process.env.CLAUDE_STAINLESS_OS || "MacOS",
  claudeStainlessArch: process.env.CLAUDE_STAINLESS_ARCH || "arm64",
  requestTimeoutMs: intEnv("REQUEST_TIMEOUT_MS", 300_000),
  streamRequestTimeoutMs: intEnv("STREAM_REQUEST_TIMEOUT_MS", 1_800_000),
  globalProxy: resolveGlobalProxy(),
  userAgent: codexUserAgentFromEnv || DEFAULT_CODEX_USER_AGENT,
  userAgentSource: codexUserAgentSource,
  codexOriginator: process.env.CODEX_ORIGINATOR || "codex-tui",
  autoImportLegacyCredentials:
    process.env.RELAY_IMPORT_LEGACY_CREDENTIALS === "1",
  legacyCredentialDirs: [
    path.join(dataDir, "auths"),
    ...resolvePathList(process.env.RELAY_LEGACY_CREDENTIAL_DIRS),
  ],
};
