/**
 * PaySwap P8 — Persistent EVM Network Registry, RPC validation, and explicit policy
 * approval service (testnet-only).
 *
 * Shared by:
 * - Smart-contract adapter Settings UI (N.1 & N.3, works without a model)
 * - New Task propose-network tool seam (N.2, once model is active)
 * - Desktop chain runtime (approved read/write RPC resolution)
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  isBlockedMainnetChainId,
  normalizeAndPrecheckEvmNetwork,
  PAYSWAP_CURATED_EVM_TESTNETS,
  type PayswapEip3085NetworkInput,
  type PayswapNetworkApprovalProposal,
  type PayswapNetworkPermissions,
  type PayswapNetworkValidationCheck,
  type PayswapNetworkValidationResult,
  type PayswapSavedEvmNetwork,
} from "@zcode/shared/payswap";
import {
  checkReviewedRpcEgressUrl,
  createGuardedJsonRpcClient,
  type RpcDnsLookupFn,
} from "./rpcEgressGuard.js";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

interface NetworkRegistryFileV1 {
  readonly schemaVersion: 1;
  readonly networks: PayswapSavedEvmNetwork[];
}

export interface PayswapEvmNetworkRegistryOptions {
  readonly filePath: string;
  /** Optional host-bound HMAC key for approvalDigest integrity (never written in plaintext beside filePath). */
  readonly approvalKey?: Buffer | string;
  /** Optional OS-secure-store-backed HMAC key provider (e.g. Electron safeStorage). Returns null when unavailable (fail-closed). */
  readonly approvalKeyProvider?: () => Buffer | null;
  readonly dnsLookup?: RpcDnsLookupFn;
  readonly rpcClientFactory?: (rpcUrl: string, allowedHosts: readonly string[]) => PayswapContractRpcClient;
  readonly nowIso?: () => string;
}

export interface ApproveNetworkPolicyInput {
  readonly chainIdNum: number;
  readonly allowReads: boolean;
  readonly allowContractWrites?: boolean;
  readonly allowWalletWrites?: boolean;
  readonly dailySpendCapBaseUnits?: string;
  readonly explicitApprovalConfirmed: boolean;
}

export type ApproveNetworkPolicyResult =
  | { readonly ok: true; readonly network: PayswapSavedEvmNetwork; readonly notice?: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface PayswapEvmNetworkRegistry {
  listNetworks(): readonly PayswapSavedEvmNetwork[];
  getNetwork(chainIdNum: number): PayswapSavedEvmNetwork | null;
  getNetworkByCaip2(caip2: string): PayswapSavedEvmNetwork | null;
  validateCandidate(
    input: PayswapEip3085NetworkInput,
    options?: { readonly allowUpdateChainId?: number },
  ): Promise<PayswapNetworkValidationResult>;
  proposeNetworkForApproval(
    input: PayswapEip3085NetworkInput,
  ): Promise<
    | { readonly ok: true; readonly proposal: PayswapNetworkApprovalProposal }
    | { readonly ok: false; readonly code: string; readonly message: string; readonly checks: readonly PayswapNetworkValidationCheck[] }
  >;
  saveValidatedNetwork(
    input: PayswapEip3085NetworkInput,
  ): Promise<
    | { readonly ok: true; readonly network: PayswapSavedEvmNetwork; readonly validation: Extract<PayswapNetworkValidationResult, { ok: true }> }
    | { readonly ok: false; readonly code: string; readonly message: string; readonly checks: readonly PayswapNetworkValidationCheck[] }
  >;
  approveNetworkPolicy(input: ApproveNetworkPolicyInput): ApproveNetworkPolicyResult;
  updateNetworkRpc(input: {
    readonly chainIdNum: number;
    readonly rpcUrls: readonly string[];
  }): Promise<
    | { readonly ok: true; readonly network: PayswapSavedEvmNetwork; readonly reapprovalRequired: true }
    | { readonly ok: false; readonly code: string; readonly message: string; readonly checks?: readonly PayswapNetworkValidationCheck[] }
  >;
  setNetworkEnabled(chainIdNum: number, enabled: boolean): { readonly ok: true; readonly network: PayswapSavedEvmNetwork } | { readonly ok: false; readonly code: string; readonly message: string };
  removeNetwork(chainIdNum: number): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };
}

function buildDefaultBaseSepolia(now: string, approvalKey: Buffer | null): PayswapSavedEvmNetwork {
  const base = PAYSWAP_CURATED_EVM_TESTNETS[0]!;
  const baseEntry: PayswapSavedEvmNetwork = Object.freeze({
    family: "evm",
    chainIdNum: base.chainIdNum,
    caip2: base.caip2,
    chainIdHex: base.chainIdHex,
    chainName: base.chainName,
    nativeCurrency: base.nativeCurrency,
    rpcUrls: base.rpcUrls,
    blockExplorerUrls: base.blockExplorerUrls,
    iconUrls: base.iconUrls,
    classification: "testnet",
    testnetConfirmed: true,
    curated: true,
    builtIn: true,
    enabled: true,
    feeModel: base.feeModel,
    privySigningSupported: base.privySigningSupported,
    privyGasSponsorshipSupported: base.privyGasSponsorshipSupported,
    custodianWriteSupported: true,
    custodianWriteNotice: "Built-in Base Sepolia testnet supported by the installed custodian helper.",
    ...(base.defaultTokenCaip19 ? { defaultTokenCaip19: base.defaultTokenCaip19 } : {}),
    permissions: Object.freeze({
      rpcApproved: true,
      allowReads: true,
      allowContractWrites: false,
      allowWalletWrites: false,
      approvedAt: now,
    }),
    addedAt: now,
    updatedAt: now,
  });
  if (!approvalKey) {
    return baseEntry;
  }
  const signedPermissions: PayswapNetworkPermissions = Object.freeze({
    ...baseEntry.permissions,
    approvalDigest: computeApprovalDigest(baseEntry, baseEntry.permissions, approvalKey),
  });
  return Object.freeze({
    ...baseEntry,
    permissions: signedPermissions,
  });
}

function createApprovalKeyResolver(options: PayswapEvmNetworkRegistryOptions): () => Buffer | null {
  if (options.approvalKeyProvider) {
    return options.approvalKeyProvider;
  }
  if (options.approvalKey !== undefined) {
    const buf =
      typeof options.approvalKey === "string"
        ? Buffer.from(options.approvalKey, "utf8")
        : options.approvalKey;
    return () => buf;
  }
  // Never persist a plaintext .key file next to evm-networks.json.
  // Standalone/test callers without safeStorage or explicit approvalKey use an ephemeral in-memory key.
  const ephemeral = randomBytes(32);
  return () => ephemeral;
}

function computeApprovalDigest(
  network: PayswapSavedEvmNetwork,
  permissions: PayswapNetworkPermissions,
  approvalKey: Buffer,
): string {
  const payload = JSON.stringify({
    caip2: network.caip2,
    chainIdNum: network.chainIdNum,
    rpcUrls: network.rpcUrls,
    allowReads: permissions.allowReads,
    allowContractWrites: permissions.allowContractWrites,
    allowWalletWrites: permissions.allowWalletWrites,
    dailySpendCapBaseUnits: permissions.dailySpendCapBaseUnits ?? null,
  });
  return createHmac("sha256", approvalKey).update(payload).digest("hex");
}

function verifyApprovalDigest(
  network: PayswapSavedEvmNetwork,
  permissions: PayswapNetworkPermissions,
  approvalKey: Buffer,
): boolean {
  const digest = permissions.approvalDigest;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/i.test(digest)) return false;
  const expected = computeApprovalDigest(network, permissions, approvalKey);
  const a = Buffer.from(digest, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseRpcHexInt(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^0x[0-9a-f]+$/i.test(raw.trim())) return null;
  const val = Number.parseInt(raw.trim(), 16);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

export function createPayswapEvmNetworkRegistry(
  options: PayswapEvmNetworkRegistryOptions,
): PayswapEvmNetworkRegistry {
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const resolveApprovalKey = createApprovalKeyResolver(options);

  let networks: PayswapSavedEvmNetwork[] = [];

  function revalidateLoadedNetwork(entry: PayswapSavedEvmNetwork): PayswapSavedEvmNetwork | null {
    if (!entry || typeof entry !== "object") return null;
    if (!Number.isInteger(entry.chainIdNum) || entry.chainIdNum <= 0) return null;
    const pre = normalizeAndPrecheckEvmNetwork({
      chainId: entry.chainIdNum,
      chainName: entry.chainName,
      nativeCurrency: entry.nativeCurrency,
      rpcUrls: entry.rpcUrls,
      ...(entry.blockExplorerUrls ? { blockExplorerUrls: entry.blockExplorerUrls } : {}),
      ...(entry.iconUrls ? { iconUrls: entry.iconUrls } : {}),
      testnetConfirmed: entry.testnetConfirmed,
    });
    if (!pre.ok) return null;

    const perms = entry.permissions;
    const hasAnyGrant = Boolean(
      perms?.rpcApproved || perms?.allowReads || perms?.allowContractWrites || perms?.allowWalletWrites,
    );
    const approvalKey = resolveApprovalKey();
    if (hasAnyGrant && (!approvalKey || !verifyApprovalDigest(entry, perms, approvalKey))) {
      // Tampered or unsigned approvalDigest on disk: fail closed by stripping permissions.
      return Object.freeze({
        ...entry,
        permissions: Object.freeze({
          rpcApproved: false,
          allowReads: false,
          allowContractWrites: false,
          allowWalletWrites: false,
        }),
      });
    }
    return entry;
  }

  function load(): void {
    const now = nowIso();
    if (!existsSync(options.filePath)) {
      networks = [buildDefaultBaseSepolia(now, resolveApprovalKey())];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as Partial<NetworkRegistryFileV1>;
      if (parsed.schemaVersion === 1 && Array.isArray(parsed.networks)) {
        const validated: PayswapSavedEvmNetwork[] = [];
        const seen = new Set<number>();
        for (const item of parsed.networks) {
          const clean = revalidateLoadedNetwork(item);
          if (clean && !seen.has(clean.chainIdNum)) {
            seen.add(clean.chainIdNum);
            validated.push(clean);
          }
        }
        networks = validated;
      } else {
        networks = [];
      }
    } catch {
      networks = [];
    }
    if (!networks.some((n) => n.chainIdNum === 84532)) {
      networks = [buildDefaultBaseSepolia(now, resolveApprovalKey()), ...networks];
    }
  }

  function persist(): void {
    mkdirSync(dirname(options.filePath), { recursive: true });
    const tmp = `${options.filePath}.tmp-${process.pid}-${Date.now()}`;
    const snapshot: NetworkRegistryFileV1 = { schemaVersion: 1, networks };
    writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    renameSync(tmp, options.filePath);
  }

  load();

  function makeRpcClient(rpcUrl: string, allowedHosts: readonly string[]): PayswapContractRpcClient {
    if (options.rpcClientFactory) {
      return options.rpcClientFactory(rpcUrl, allowedHosts);
    }
    return createGuardedJsonRpcClient({
      rpcUrl,
      allowedHosts,
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });
  }

  async function validateCandidate(
    input: PayswapEip3085NetworkInput,
    valOptions?: { readonly allowUpdateChainId?: number },
  ): Promise<PayswapNetworkValidationResult> {
    const pre = normalizeAndPrecheckEvmNetwork(input, {
      existingNetworks: networks,
      ...(valOptions?.allowUpdateChainId !== undefined
        ? { allowUpdateChainId: valOptions.allowUpdateChainId }
        : {}),
    });
    if (!pre.ok) return pre;

    const checks: PayswapNetworkValidationCheck[] = [...pre.checks];
    const warnings = [...pre.warnings];
    let latestBlockNumber: number | undefined;

    for (const rpcUrl of pre.candidate.rpcUrls) {
      const host = new URL(rpcUrl).hostname.toLowerCase();
      const egress = await checkReviewedRpcEgressUrl({
        rpcUrl,
        allowedHosts: [host],
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });
      if (egress.kind === "blocked") {
        checks.push({ name: "rpc_egress", status: "fail", detail: egress.message });
        return {
          ok: false,
          code: "egress_blocked",
          message: `RPC egress check blocked ${rpcUrl}: ${egress.message}`,
          checks,
        };
      }
    }
    checks.push({
      name: "rpc_egress",
      status: "pass",
      detail: "All RPC endpoints passed HTTPS and public-address egress checks.",
    });

    for (let i = 0; i < pre.candidate.rpcUrls.length; i++) {
      const rpcUrl = pre.candidate.rpcUrls[i]!;
      const host = new URL(rpcUrl).hostname.toLowerCase();
      const client = makeRpcClient(rpcUrl, [host]);

      let rawChainId: unknown;
      try {
        rawChainId = await client.call("eth_chainId", []);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        checks.push({
          name: "rpc_chain_id",
          status: "fail",
          detail: `RPC unreachable (${host}): ${detail}`,
        });
        return {
          ok: false,
          code: "rpc_unreachable",
          message: `Could not reach RPC ${rpcUrl} for eth_chainId: ${detail}`,
          checks,
        };
      }

      const returnedChainId = parseRpcHexInt(rawChainId);
      if (returnedChainId !== null && isBlockedMainnetChainId(returnedChainId)) {
        checks.push({
          name: "rpc_chain_id",
          status: "fail",
          detail: `RPC ${host} returned blocked mainnet chainId ${returnedChainId}.`,
        });
        return {
          ok: false,
          code: "mainnet_blocked",
          message: `RPC ${rpcUrl} returned mainnet chain ID ${returnedChainId}, which is blocked.`,
          checks,
        };
      }
      if (returnedChainId === null || returnedChainId !== pre.candidate.chainIdNum) {
        checks.push({
          name: "rpc_chain_id",
          status: "fail",
          detail: `RPC ${host} returned chainId ${String(rawChainId)}, expected ${pre.candidate.chainIdHex} (${pre.candidate.chainIdNum}).`,
        });
        return {
          ok: false,
          code: "chain_id_mismatch",
          message: `RPC ${rpcUrl} returned chain ID ${returnedChainId ?? String(rawChainId)}, which does not match expected chain ID ${pre.candidate.chainIdNum}.`,
          checks,
        };
      }

      if (i === 0) {
        try {
          const rawBlock = await client.call("eth_blockNumber", []);
          const blockNum = parseRpcHexInt(rawBlock);
          if (blockNum === null || blockNum === 0) {
            checks.push({
              name: "rpc_health",
              status: "fail",
              detail: `Primary RPC ${host} returned invalid block number: ${String(rawBlock)}`,
            });
            return {
              ok: false,
              code: "rpc_health_failed",
              message: `Primary RPC ${rpcUrl} failed health check (invalid eth_blockNumber).`,
              checks,
            };
          }
          latestBlockNumber = blockNum;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          checks.push({
            name: "rpc_health",
            status: "fail",
            detail: `Primary RPC ${host} failed eth_blockNumber: ${detail}`,
          });
          return {
            ok: false,
            code: "rpc_unreachable",
            message: `Primary RPC ${rpcUrl} failed eth_blockNumber health check: ${detail}`,
            checks,
          };
        }
      }
    }

    checks.push({
      name: "rpc_chain_id",
      status: "pass",
      detail: `Verified eth_chainId == ${pre.candidate.chainIdHex} (${pre.candidate.chainIdNum}) on ${pre.candidate.rpcUrls.length} RPC endpoint(s).`,
    });
    checks.push({
      name: "rpc_health",
      status: "pass",
      detail: `Primary RPC healthy (latest block #${latestBlockNumber ?? 0}).`,
    });

    return {
      ok: true,
      candidate: pre.candidate,
      checks,
      warnings,
      ...(latestBlockNumber !== undefined ? { latestBlockNumber } : {}),
    };
  }

  async function proposeNetworkForApproval(input: PayswapEip3085NetworkInput) {
    const validation = await validateCandidate(input);
    if (!validation.ok) {
      return {
        ok: false as const,
        code: validation.code,
        message: validation.message,
        checks: validation.checks,
      };
    }
    const proposal: PayswapNetworkApprovalProposal = {
      kind: "add_evm_network_proposal",
      candidate: validation.candidate,
      checks: validation.checks,
      warnings: validation.warnings,
      requestedPermissions: {
        allowReads: true,
        allowContractWrites: false,
        allowWalletWrites: false,
      },
      ...(!validation.candidate.custodianWriteSupported
        ? { custodianWriteBlockedNotice: validation.candidate.custodianWriteNotice }
        : {}),
      untrustedTextNotice:
        "Network name and RPC metadata are untrusted external text. Review chain ID, RPC host, and permissions before approving.",
    };
    return { ok: true as const, proposal };
  }

  async function saveValidatedNetwork(input: PayswapEip3085NetworkInput) {
    const validation = await validateCandidate(input);
    if (!validation.ok) {
      return {
        ok: false as const,
        code: validation.code,
        message: validation.message,
        checks: validation.checks,
      };
    }
    const now = nowIso();
    // Saving a network NEVER extends any policy or allowlist by itself.
    const saved: PayswapSavedEvmNetwork = Object.freeze({
      family: "evm",
      chainIdNum: validation.candidate.chainIdNum,
      caip2: validation.candidate.caip2,
      chainIdHex: validation.candidate.chainIdHex,
      chainName: validation.candidate.chainName,
      nativeCurrency: validation.candidate.nativeCurrency,
      rpcUrls: validation.candidate.rpcUrls,
      blockExplorerUrls: validation.candidate.blockExplorerUrls,
      iconUrls: validation.candidate.iconUrls,
      classification: validation.candidate.classification,
      testnetConfirmed: validation.candidate.testnetConfirmed,
      curated: validation.candidate.curated,
      builtIn: false,
      enabled: true,
      feeModel: validation.candidate.feeModel,
      privySigningSupported: validation.candidate.privySigningSupported,
      privyGasSponsorshipSupported: validation.candidate.privyGasSponsorshipSupported,
      custodianWriteSupported: validation.candidate.custodianWriteSupported,
      custodianWriteNotice: validation.candidate.custodianWriteNotice,
      ...(validation.candidate.defaultTokenCaip19
        ? { defaultTokenCaip19: validation.candidate.defaultTokenCaip19 }
        : {}),
      permissions: Object.freeze({
        rpcApproved: false,
        allowReads: false,
        allowContractWrites: false,
        allowWalletWrites: false,
      }),
      addedAt: now,
      updatedAt: now,
    });
    networks = [...networks, saved];
    persist();
    return { ok: true as const, network: saved, validation };
  }

  function approveNetworkPolicy(input: ApproveNetworkPolicyInput): ApproveNetworkPolicyResult {
    if (!input.explicitApprovalConfirmed) {
      return {
        ok: false,
        code: "approval_required",
        message: "Extending RPC or spending/contract policy to a network requires explicit merchant approval.",
      };
    }
    const idx = networks.findIndex((n) => n.chainIdNum === input.chainIdNum);
    if (idx < 0) {
      return {
        ok: false,
        code: "network_not_found",
        message: `Network eip155:${input.chainIdNum} is not saved in the registry.`,
      };
    }
    const existing = networks[idx]!;
    const wantsWrites = Boolean(input.allowContractWrites || input.allowWalletWrites);

    // Unknown fee model or unsupported Privy signing: reads only.
    if (wantsWrites && (existing.feeModel === "unknown" || !existing.privySigningSupported)) {
      return {
        ok: false,
        code: "writes_not_supported_on_network",
        message:
          "Writes cannot be enabled on this network because its fee model or Privy signing support is not verified. Enable reads only.",
      };
    }

    // Non-84532 networks: block writes until custodian helper upgrade ships, while clearly allowing reads.
    if (wantsWrites && !existing.custodianWriteSupported) {
      return {
        ok: false,
        code: "custodian_helper_write_blocked",
        message: existing.custodianWriteNotice,
      };
    }

    const now = nowIso();
    const nextPermissionsBase: PayswapNetworkPermissions = {
      rpcApproved: input.allowReads || wantsWrites,
      allowReads: Boolean(input.allowReads),
      allowContractWrites: Boolean(input.allowContractWrites),
      allowWalletWrites: Boolean(input.allowWalletWrites),
      ...(input.dailySpendCapBaseUnits ? { dailySpendCapBaseUnits: input.dailySpendCapBaseUnits } : {}),
      approvedAt: now,
    };
    const approvalKey = resolveApprovalKey();
    if (!approvalKey) {
      return {
        ok: false,
        code: "secure_storage_unavailable",
        message: "OS secure storage is unavailable; cannot sign network approval policy.",
      };
    }
    const digest = computeApprovalDigest(existing, nextPermissionsBase, approvalKey);
    const updated: PayswapSavedEvmNetwork = Object.freeze({
      ...existing,
      permissions: Object.freeze({
        ...nextPermissionsBase,
        approvalDigest: digest,
      }),
      updatedAt: now,
    });
    networks = networks.map((n, i) => (i === idx ? updated : n));
    persist();
    return {
      ok: true,
      network: updated,
      ...(!updated.custodianWriteSupported ? { notice: updated.custodianWriteNotice } : {}),
    };
  }

  async function updateNetworkRpc(input: { readonly chainIdNum: number; readonly rpcUrls: readonly string[] }) {
    const idx = networks.findIndex((n) => n.chainIdNum === input.chainIdNum);
    if (idx < 0) {
      return {
        ok: false as const,
        code: "network_not_found",
        message: `Network eip155:${input.chainIdNum} is not saved in the registry.`,
      };
    }
    const existing = networks[idx]!;
    const validation = await validateCandidate(
      {
        chainId: existing.chainIdNum,
        chainName: existing.chainName,
        nativeCurrency: existing.nativeCurrency,
        rpcUrls: input.rpcUrls,
        blockExplorerUrls: existing.blockExplorerUrls,
        iconUrls: existing.iconUrls,
        testnetConfirmed: existing.testnetConfirmed,
      },
      { allowUpdateChainId: existing.chainIdNum },
    );
    if (!validation.ok) {
      return {
        ok: false as const,
        code: validation.code,
        message: validation.message,
        checks: validation.checks,
      };
    }
    const now = nowIso();
    // Changing an RPC URL resets policy approval until the merchant re-approves.
    const updated: PayswapSavedEvmNetwork = Object.freeze({
      ...existing,
      rpcUrls: validation.candidate.rpcUrls,
      permissions: Object.freeze({
        rpcApproved: false,
        allowReads: false,
        allowContractWrites: false,
        allowWalletWrites: false,
      }),
      updatedAt: now,
    });
    networks = networks.map((n, i) => (i === idx ? updated : n));
    persist();
    return { ok: true as const, network: updated, reapprovalRequired: true as const };
  }

  function setNetworkEnabled(chainIdNum: number, enabled: boolean) {
    const idx = networks.findIndex((n) => n.chainIdNum === chainIdNum);
    if (idx < 0) {
      return { ok: false as const, code: "network_not_found", message: `Network eip155:${chainIdNum} not found.` };
    }
    const updated: PayswapSavedEvmNetwork = Object.freeze({
      ...networks[idx]!,
      enabled,
      updatedAt: nowIso(),
    });
    networks = networks.map((n, i) => (i === idx ? updated : n));
    persist();
    return { ok: true as const, network: updated };
  }

  function removeNetwork(chainIdNum: number) {
    const existing = networks.find((n) => n.chainIdNum === chainIdNum);
    if (!existing) {
      return { ok: false as const, code: "network_not_found", message: `Network eip155:${chainIdNum} not found.` };
    }
    if (existing.builtIn) {
      return {
        ok: false as const,
        code: "cannot_remove_builtin_network",
        message: "Base Sepolia (eip155:84532) is the built-in default testnet and cannot be removed.",
      };
    }
    networks = networks.filter((n) => n.chainIdNum !== chainIdNum);
    persist();
    return { ok: true as const };
  }

  return {
    listNetworks: () => [...networks],
    getNetwork: (chainIdNum) => networks.find((n) => n.chainIdNum === chainIdNum) ?? null,
    getNetworkByCaip2: (caip2) =>
      networks.find((n) => n.caip2.toLowerCase() === caip2.trim().toLowerCase()) ?? null,
    validateCandidate,
    proposeNetworkForApproval,
    saveValidatedNetwork,
    approveNetworkPolicy,
    updateNetworkRpc,
    setNetworkEnabled,
    removeNetwork,
  };
}
