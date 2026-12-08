import "server-only";

import dns from "node:dns";
import type { LookupFunction } from "node:net";
import { Agent, setGlobalDispatcher } from "undici";

type Address = { address: string; family: number };
type Resolve = (hostname: string, options: dns.LookupOptions) => Promise<Address[]>;

interface Entry {
  addresses: Address[];
  resolvedAt: number;
  freshUntil: number;
}

export interface DnsCacheOptions {
  resolve?: Resolve;
  now?: () => number;
  /** How long a successful lookup is reused without asking the resolver again. */
  ttlMs?: number;
  /** How long past its resolution time an entry may still be served when the resolver fails. */
  staleMs?: number;
  /** After a failed refresh, how long the stale entry is served without retrying the resolver. */
  failureBackoffMs?: number;
}

// Temporary resolver failures. ENOTFOUND is an answer, so it never falls back to a stale entry.
const STALE_ERROR_CODES = new Set(["EAI_AGAIN", "EAI_FAIL", "ETIMEDOUT", "ESERVFAIL", "ECONNREFUSED"]);
const MAX_ENTRIES = 256;

const defaultResolve: Resolve = (hostname, options) =>
  dns.promises.lookup(hostname, { ...options, all: true });

/**
 * A `lookup` for net.connect that remembers successful answers and, when the
 * resolver fails temporarily, keeps connecting to the last known addresses.
 * Plain dns.lookup has no cache and each failure blocks a libuv thread for ~5s.
 */
export function createCachingLookup(options: DnsCacheOptions = {}): LookupFunction {
  const resolve = options.resolve ?? defaultResolve;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 60_000;
  const staleMs = options.staleMs ?? 60 * 60_000;
  const failureBackoffMs = options.failureBackoffMs ?? 5_000;
  const entries = new Map<string, Entry>();
  const pending = new Map<string, Promise<Address[]>>();

  function refresh(key: string, hostname: string, lookupOptions: dns.LookupOptions) {
    const promise = resolve(hostname, lookupOptions).then(
      (addresses) => {
        pending.delete(key);
        if (addresses.length === 0) {
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
        }
        const resolvedAt = now();
        entries.delete(key);
        entries.set(key, { addresses, resolvedAt, freshUntil: resolvedAt + ttlMs });
        if (entries.size > MAX_ENTRIES) {
          entries.delete(entries.keys().next().value as string);
        }
        return addresses;
      },
      (error: unknown) => {
        pending.delete(key);
        const entry = entries.get(key);
        const code = (error as { code?: unknown } | null)?.code;
        if (entry && typeof code === "string" && STALE_ERROR_CODES.has(code) && now() - entry.resolvedAt <= staleMs) {
          entry.freshUntil = now() + failureBackoffMs;
          return entry.addresses;
        }
        throw error;
      },
    );
    pending.set(key, promise);
    return promise;
  }

  function resolveCached(hostname: string, lookupOptions: dns.LookupOptions) {
    const key = `${hostname}|${lookupOptions.family ?? 0}|${lookupOptions.hints ?? 0}`;
    const entry = entries.get(key);
    if (entry && now() < entry.freshUntil) {
      return Promise.resolve(entry.addresses);
    }
    const inflight = pending.get(key);
    if (inflight) {
      // A refresh is already running: don't make every caller wait for it when an answer is at hand.
      return entry ? Promise.resolve(entry.addresses) : inflight;
    }
    return refresh(key, hostname, lookupOptions);
  }

  return (hostname, lookupOptions, callback) => {
    resolveCached(hostname, lookupOptions).then(
      (addresses) => {
        if (lookupOptions.all) {
          (callback as (error: null, addresses: Address[]) => void)(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 0),
    );
  };
}

let installed = false;

/** Makes every global fetch in this process resolve upstream hosts through the caching lookup. */
export function installCachingDns() {
  if (installed) {
    return;
  }
  installed = true;
  setGlobalDispatcher(new Agent({ connect: { lookup: createCachingLookup() } }));
}
