/**
 * PaySwap P8 — Smart-contract proxy resolver & verified ABI fetcher.
 *
 * Uses injectable HTTP and JSON-RPC clients so all tests run 100% offline with
 * recorded-shape fixtures and zero network calls.
 *
 * Proxy standards supported:
 * - EIP-1967 implementation slot (0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)
 * - EIP-1967 beacon slot (0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50) -> beacon.implementation()
 * - EIP-1822 UUPS proxiable slot (0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7)
 * - EIP-897 DelegateProxy fallback (eth_call implementation() 0x5c60da1b)
 *
 * ABI sources:
 * - Primary: Sourcify v2 API (`/server/v2/contract/{chainId}/{address}?fields=abi,compilation`)
 * - Fallback: Block explorer API (Etherscan/Basescan v2 shape `?chainid=...&module=contract&action=getabi&address=...`)
 */

import { lookup as dnsLookupPromise } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { getAddress, isAddress, type Abi } from "viem";
import type { PayswapContractAbiSource, PayswapContractProxyKind } from "@zcode/shared/payswap";

export const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
export const EIP1967_BEACON_SLOT =
  "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as const;
export const EIP1822_PROXIABLE_SLOT =
  "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7" as const;
export const ZEPPELINOS_IMPLEMENTATION_SLOT =
  "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" as const;
export const IMPLEMENTATION_SELECTOR = "0x5c60da1b" as const; // implementation()

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface PayswapContractHttpClient {
  getJson(
    url: string,
    headers?: Readonly<Record<string, string>>,
  ): Promise<{ readonly status: number; readonly body: unknown }>;
}

export interface PayswapContractRpcClient {
  call(method: string, params: readonly unknown[]): Promise<unknown>;
}

export interface PayswapProxyResolution {
  readonly proxyAddress: string;
  readonly resolvedAddress: string;
  readonly proxyKind: PayswapContractProxyKind;
  readonly beaconAddress?: string;
}

export type PayswapAbiFetchResult =
  | {
      readonly kind: "verified";
      readonly abi: Abi;
      readonly source: Exclude<PayswapContractAbiSource, "bundled-fixture">;
      readonly contractName?: string;
      readonly proxyResolution: PayswapProxyResolution;
    }
  | {
      readonly kind: "unverified";
      readonly proxyResolution: PayswapProxyResolution;
      readonly reason: string;
    };

function extractAddressFromWord(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{40,64}$/.test(raw)) return null;
  const last40 = raw.slice(-40);
  const candidate = `0x${last40}`;
  if (!isAddress(candidate)) return null;
  const checksummed = getAddress(candidate);
  return checksummed === ZERO_ADDRESS ? null : checksummed;
}

async function readStorageAddress(
  rpc: PayswapContractRpcClient,
  address: string,
  slot: string,
): Promise<string | null> {
  try {
    const raw = await rpc.call("eth_getStorageAt", [address, slot, "latest"]);
    return extractAddressFromWord(raw);
  } catch {
    return null;
  }
}

async function callImplementationGetter(
  rpc: PayswapContractRpcClient,
  address: string,
): Promise<string | null> {
  try {
    const raw = await rpc.call("eth_call", [{ to: address, data: IMPLEMENTATION_SELECTOR }, "latest"]);
    return extractAddressFromWord(raw);
  } catch {
    return null;
  }
}

export async function resolveContractProxy(input: {
  readonly contractAddress: string;
  readonly rpcClient: PayswapContractRpcClient;
  readonly maxDepth?: number;
}): Promise<PayswapProxyResolution> {
  if (!isAddress(input.contractAddress)) {
    throw new Error(`Invalid EVM address: ${input.contractAddress}`);
  }
  const initialAddress = getAddress(input.contractAddress);
  const maxDepth = Math.min(Math.max(input.maxDepth ?? 2, 1), 3);

  let current: string = initialAddress;
  let detectedKind: PayswapContractProxyKind = "none";
  let beaconAddress: string | undefined;
  const visited = new Set<string>([current.toLowerCase()]);

  for (let depth = 0; depth < maxDepth; depth++) {
    // 1. EIP-1967 implementation slot
    const eip1967Impl = await readStorageAddress(input.rpcClient, current, EIP1967_IMPLEMENTATION_SLOT);
    if (eip1967Impl && !visited.has(eip1967Impl.toLowerCase())) {
      if (detectedKind === "none") detectedKind = "eip-1967";
      current = eip1967Impl;
      visited.add(current.toLowerCase());
      continue;
    }

    // 2. EIP-1967 beacon slot -> beacon.implementation()
    const beacon = await readStorageAddress(input.rpcClient, current, EIP1967_BEACON_SLOT);
    if (beacon) {
      const beaconImpl = await callImplementationGetter(input.rpcClient, beacon);
      if (beaconImpl && !visited.has(beaconImpl.toLowerCase())) {
        if (detectedKind === "none") {
          detectedKind = "eip-1967-beacon";
          beaconAddress = beacon;
        }
        current = beaconImpl;
        visited.add(current.toLowerCase());
        continue;
      }
    }

    // 3. EIP-1822 UUPS proxiable slot
    const eip1822Impl = await readStorageAddress(input.rpcClient, current, EIP1822_PROXIABLE_SLOT);
    if (eip1822Impl && !visited.has(eip1822Impl.toLowerCase())) {
      if (detectedKind === "none") detectedKind = "eip-1822";
      current = eip1822Impl;
      visited.add(current.toLowerCase());
      continue;
    }

    // 4. ZeppelinOS / Legacy OpenZeppelin proxy slot (e.g. Circle FiatTokenProxy USDC)
    const zeppelinosImpl = await readStorageAddress(input.rpcClient, current, ZEPPELINOS_IMPLEMENTATION_SLOT);
    if (zeppelinosImpl && !visited.has(zeppelinosImpl.toLowerCase())) {
      if (detectedKind === "none") detectedKind = "zeppelinos";
      current = zeppelinosImpl;
      visited.add(current.toLowerCase());
      continue;
    }

    // 5. EIP-897 DelegateProxy fallback (implementation())
    const eip897Impl = await callImplementationGetter(input.rpcClient, current);
    if (eip897Impl && !visited.has(eip897Impl.toLowerCase())) {
      if (detectedKind === "none") detectedKind = "eip-897";
      current = eip897Impl;
      visited.add(current.toLowerCase());
      continue;
    }

    break;
  }

  return Object.freeze({
    proxyAddress: initialAddress,
    resolvedAddress: current,
    proxyKind: detectedKind,
    ...(beaconAddress ? { beaconAddress } : {}),
  });
}

export function extractNumericEvmChainId(caip2ChainId: string): string | null {
  const match = /^eip155:([1-9][0-9]*)$/.exec(caip2ChainId);
  return match ? match[1]! : null;
}

function parseSourcifyV2Body(body: unknown): { abi: Abi; contractName?: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  if (!Array.isArray(obj.abi) || obj.abi.length === 0) return null;
  const match = typeof obj.match === "string" ? obj.match : undefined;
  if (match && match !== "exact_match" && match !== "match") return null;
  const compilation =
    typeof obj.compilation === "object" && obj.compilation !== null
      ? (obj.compilation as Record<string, unknown>)
      : null;
  const contractName =
    compilation && typeof compilation.name === "string" ? compilation.name : undefined;
  return { abi: obj.abi as Abi, ...(contractName ? { contractName } : {}) };
}

function parseExplorerAbiBody(body: unknown): Abi | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  if (obj.status !== "1" || typeof obj.result !== "string") return null;
  try {
    const parsed = JSON.parse(obj.result) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as Abi) : null;
  } catch {
    return null;
  }
}

export async function fetchVerifiedContractAbi(input: {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly httpClient: PayswapContractHttpClient;
  readonly rpcClient: PayswapContractRpcClient;
  readonly sourcifyBaseUrl?: string;
  readonly explorerBaseUrl?: string;
}): Promise<PayswapAbiFetchResult> {
  const numericChainId = extractNumericEvmChainId(input.chainId);
  if (!numericChainId) {
    throw new Error(`Unsupported CAIP-2 EVM chainId: ${input.chainId}`);
  }

  const proxyResolution = await resolveContractProxy({
    contractAddress: input.contractAddress,
    rpcClient: input.rpcClient,
  });

  const targetAddress = proxyResolution.resolvedAddress;
  const sourcifyBase = (input.sourcifyBaseUrl ?? "https://sourcify.dev/server/v2").replace(/\/+$/, "");

  // 1. Primary: Sourcify v2 API
  try {
    const sourcifyUrl = `${sourcifyBase}/contract/${numericChainId}/${targetAddress}?fields=abi,compilation`;
    const res = await input.httpClient.getJson(sourcifyUrl);
    if (res.status >= 200 && res.status < 300) {
      const parsed = parseSourcifyV2Body(res.body);
      if (parsed) {
        return Object.freeze({
          kind: "verified" as const,
          abi: parsed.abi,
          source: "sourcify" as const,
          ...(parsed.contractName ? { contractName: parsed.contractName } : {}),
          proxyResolution,
        });
      }
    }
  } catch {
    // Fall through to explorer fallback
  }

  // 2. Fallback: Block explorer API (Etherscan / Basescan v2 shape)
  if (input.explorerBaseUrl) {
    try {
      const explorerBase = input.explorerBaseUrl.replace(/\?+$/, "");
      const explorerUrl = `${explorerBase}?chainid=${numericChainId}&module=contract&action=getabi&address=${targetAddress}`;
      const res = await input.httpClient.getJson(explorerUrl);
      if (res.status >= 200 && res.status < 300) {
        const abi = parseExplorerAbiBody(res.body);
        if (abi) {
          return Object.freeze({
            kind: "verified" as const,
            abi,
            source: "explorer" as const,
            proxyResolution,
          });
        }
      }
    } catch {
      // Fall through to unverified
    }
  }

  return Object.freeze({
    kind: "unverified" as const,
    proxyResolution,
    reason: `Contract ${targetAddress} on ${input.chainId} is not verified on Sourcify or block explorer`,
  });
}

export function createFetchContractHttpClient(options?: {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): PayswapContractHttpClient {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  return {
    async getJson(url, headers) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { accept: "application/json", ...headers },
          signal: controller.signal,
        });
        let body: unknown = null;
        try { body = await res.json(); } catch { body = null; }
        return { status: res.status, body };
      } finally { clearTimeout(timer); }
    },
  };
}

const RPC_BLOCKLIST = (() => {
  const bl = new BlockList();
  bl.addSubnet("0.0.0.0", 8, "ipv4");
  bl.addSubnet("10.0.0.0", 8, "ipv4");
  bl.addSubnet("100.64.0.0", 10, "ipv4");
  bl.addSubnet("127.0.0.0", 8, "ipv4");
  bl.addSubnet("169.254.0.0", 16, "ipv4");
  bl.addSubnet("172.16.0.0", 12, "ipv4");
  bl.addSubnet("192.168.0.0", 16, "ipv4");
  bl.addSubnet("224.0.0.0", 4, "ipv4");
  bl.addSubnet("240.0.0.0", 4, "ipv4");
  bl.addAddress("::", "ipv6");
  bl.addAddress("::1", "ipv6");
  bl.addSubnet("fc00::", 7, "ipv6");
  bl.addSubnet("fe80::", 10, "ipv6");
  bl.addSubnet("ff00::", 8, "ipv6");
  return bl;
})();

async function assertPublicRpcEgressAtUseTime(
  rpcUrl: string,
  dnsLookup?: (hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error(`Refused JSON-RPC egress: invalid URL "${rpcUrl}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Refused JSON-RPC egress: HTTPS is required (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refused JSON-RPC egress: credentials in URL are forbidden");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || isIP(hostname) !== 0) {
    throw new Error(`Refused JSON-RPC egress: disallowed hostname "${hostname}"`);
  }
  const lookup =
    dnsLookup ??
    (async (host: string) =>
      (await dnsLookupPromise(host, { all: true })) as readonly { address: string; family: number }[]);
  const addrs = await lookup(hostname);
  if (!addrs || addrs.length === 0) {
    throw new Error(`Refused JSON-RPC egress: DNS returned no addresses for "${hostname}"`);
  }
  for (const entry of addrs) {
    const ip = entry.address.replace(/^::ffff:/i, "");
    const fam = isIP(ip);
    if (fam === 0) {
      throw new Error(`Refused JSON-RPC egress: invalid DNS IP "${entry.address}"`);
    }
    if (RPC_BLOCKLIST.check(ip, fam === 6 ? "ipv6" : "ipv4")) {
      throw new Error(`Refused JSON-RPC egress: host "${hostname}" resolved to non-public IP ${entry.address}`);
    }
  }
}

export function createJsonRpcContractClient(
  rpcUrl: string,
  options?: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly dnsLookup?: (hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>;
  },
): PayswapContractRpcClient {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  let nextId = 1;
  return {
    async call(method, params) {
      await assertPublicRpcEgressAtUseTime(rpcUrl, options?.dnsLookup);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`JSON-RPC HTTP ${res.status} for ${method}`);
        const payload = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
        if (payload.error) throw new Error(`JSON-RPC ${method} failed: ${payload.error.message ?? payload.error.code ?? "unknown"}`);
        return payload.result;
      } finally { clearTimeout(timer); }
    },
  };
}
