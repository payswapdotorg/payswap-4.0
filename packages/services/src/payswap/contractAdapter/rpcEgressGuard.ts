/**
 * PaySwap P8 — Reviewed-RPC egress guard for smart-contract alert polling.
 *
 * Mirrors the public-egress hardening pattern used by PaySwap custom-PSP work:
 * - HTTPS only (no http:, file:, ws:, or embedded credentials)
 * - Hostname must appear in the signed binding's reviewed `rail.infrastructure` allowlist
 * - Rejects raw IP literals, single-label hostnames, and localhost/private/link-local/
 *   CGNAT/multicast/reserved IPv4, IPv6, and IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
 * - Resolves DNS before connecting and rejects if ANY resolved IP is non-public
 */

import { lookup as dnsLookupPromise } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

export interface RpcDnsAddress {
  readonly address: string;
  readonly family: number;
}

export type RpcDnsLookupFn = (hostname: string) => Promise<readonly RpcDnsAddress[]>;

export type RpcEgressCheckResult =
  | {
      readonly kind: "allowed";
      readonly url: URL;
      readonly hostname: string;
      readonly resolvedAddresses: readonly RpcDnsAddress[];
    }
  | {
      readonly kind: "blocked";
      readonly code:
        | "invalid_url"
        | "https_required"
        | "credentials_forbidden"
        | "host_not_allowlisted"
        | "ip_literal_forbidden"
        | "single_label_host_forbidden"
        | "dns_failed"
        | "private_ip_blocked";
      readonly message: string;
    };

interface BlockedRange {
  readonly address: string;
  readonly family: "ipv4" | "ipv6";
  readonly prefix: number;
  readonly reason: string;
}

const BLOCKED_RANGES: readonly BlockedRange[] = [
  { address: "0.0.0.0", family: "ipv4", prefix: 8, reason: "unspecified IPv4 address" },
  { address: "10.0.0.0", family: "ipv4", prefix: 8, reason: "private IPv4 address" },
  { address: "127.0.0.0", family: "ipv4", prefix: 8, reason: "loopback IPv4 address" },
  { address: "100.64.0.0", family: "ipv4", prefix: 10, reason: "carrier-grade NAT IPv4 address" },
  { address: "169.254.0.0", family: "ipv4", prefix: 16, reason: "link-local IPv4 address" },
  { address: "172.16.0.0", family: "ipv4", prefix: 12, reason: "private IPv4 address" },
  { address: "192.168.0.0", family: "ipv4", prefix: 16, reason: "private IPv4 address" },
  { address: "192.0.0.0", family: "ipv4", prefix: 24, reason: "IETF protocol assignment IPv4 address" },
  { address: "198.18.0.0", family: "ipv4", prefix: 15, reason: "benchmark IPv4 address" },
  { address: "224.0.0.0", family: "ipv4", prefix: 4, reason: "multicast IPv4 address" },
  { address: "240.0.0.0", family: "ipv4", prefix: 4, reason: "reserved IPv4 address" },
  { address: "::", family: "ipv6", prefix: 128, reason: "unspecified IPv6 address" },
  { address: "::1", family: "ipv6", prefix: 128, reason: "loopback IPv6 address" },
  { address: "fc00::", family: "ipv6", prefix: 7, reason: "unique-local IPv6 address" },
  { address: "fe80::", family: "ipv6", prefix: 10, reason: "link-local IPv6 address" },
  { address: "ff00::", family: "ipv6", prefix: 8, reason: "multicast IPv6 address" },
];

const COMPILED_BLOCK_RANGES = BLOCKED_RANGES.map((range) => {
  const blockList = new BlockList();
  blockList.addSubnet(range.address, range.prefix, range.family);
  return { ...range, blockList };
});

export function normalizeRpcHostOrIp(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

export function getRpcIpBlockReason(ip: string): string | undefined {
  const normalized = normalizeRpcHostOrIp(ip);
  const version = isIP(normalized);
  if (version === 0) return "not a valid IP address";
  const family = version === 4 ? "ipv4" : "ipv6";
  for (const range of COMPILED_BLOCK_RANGES) {
    if (range.blockList.check(normalized, family)) {
      return range.reason;
    }
  }
  return undefined;
}

export async function defaultRpcDnsLookup(hostname: string): Promise<readonly RpcDnsAddress[]> {
  const rows = await dnsLookupPromise(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
}

export async function checkReviewedRpcEgressUrl(input: {
  readonly rpcUrl: string;
  readonly allowedHosts: readonly string[];
  readonly dnsLookup?: RpcDnsLookupFn;
}): Promise<RpcEgressCheckResult> {
  let url: URL;
  try {
    url = new URL(input.rpcUrl);
  } catch {
    return { kind: "blocked", code: "invalid_url", message: "Invalid RPC URL" };
  }

  if (url.protocol !== "https:") {
    return {
      kind: "blocked",
      code: "https_required",
      message: `RPC URL must use https: (got ${url.protocol})`,
    };
  }

  if (url.username !== "" || url.password !== "") {
    return {
      kind: "blocked",
      code: "credentials_forbidden",
      message: "RPC URL must not contain embedded credentials",
    };
  }

  const hostname = normalizeRpcHostOrIp(url.hostname);
  if (!hostname || !hostname.includes(".")) {
    return {
      kind: "blocked",
      code: "single_label_host_forbidden",
      message: `Single-label or empty RPC hostname "${hostname}" is forbidden`,
    };
  }

  if (isIP(hostname) !== 0) {
    return {
      kind: "blocked",
      code: "ip_literal_forbidden",
      message: `Raw IP literal RPC host "${hostname}" is forbidden`,
    };
  }

  const allowSet = new Set(input.allowedHosts.map((h) => normalizeRpcHostOrIp(h)));
  if (!allowSet.has(hostname)) {
    return {
      kind: "blocked",
      code: "host_not_allowlisted",
      message: `RPC host "${hostname}" is not in the signed profile's reviewed infrastructure allowlist`,
    };
  }

  const lookup = input.dnsLookup ?? defaultRpcDnsLookup;
  let resolved: readonly RpcDnsAddress[];
  try {
    resolved = await lookup(hostname);
  } catch (err) {
    return {
      kind: "blocked",
      code: "dns_failed",
      message: err instanceof Error ? err.message : "DNS resolution failed",
    };
  }

  if (!resolved || resolved.length === 0) {
    return {
      kind: "blocked",
      code: "dns_failed",
      message: `DNS lookup for "${hostname}" returned no addresses`,
    };
  }

  for (const entry of resolved) {
    const reason = getRpcIpBlockReason(entry.address);
    if (reason) {
      return {
        kind: "blocked",
        code: "private_ip_blocked",
        message: `RPC host "${hostname}" resolved to blocked ${reason} (${entry.address})`,
      };
    }
  }

  return Object.freeze({
    kind: "allowed" as const,
    url,
    hostname,
    resolvedAddresses: Object.freeze([...resolved]),
  });
}

export function createGuardedJsonRpcClient(options: {
  readonly rpcUrl: string;
  readonly allowedHosts: readonly string[];
  readonly dnsLookup?: RpcDnsLookupFn;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): PayswapContractRpcClient {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let requestId = 1;

  return {
    async call(method: string, params: readonly unknown[]): Promise<unknown> {
      const egress = await checkReviewedRpcEgressUrl({
        rpcUrl: options.rpcUrl,
        allowedHosts: options.allowedHosts,
        dnsLookup: options.dnsLookup,
      });
      if (egress.kind === "blocked") {
        throw new Error(`RPC egress blocked (${egress.code}): ${egress.message}`);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(egress.url.toString(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId++,
            method,
            params,
          }),
          signal: controller.signal,
          redirect: "error",
        });
        if (!res.ok) {
          throw new Error(`RPC HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          result?: unknown;
          error?: { code?: number; message?: string };
        };
        if (json.error) {
          throw new Error(`RPC error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"}`);
        }
        return json.result;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
