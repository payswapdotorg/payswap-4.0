/**
 * PaySwap P8 — Desktop chain & smart-contract runtime wiring (flag-gated, off by default).
 *
 * Wires together:
 * - Wallet tools service (5 closed-set wallet tools)
 * - Contract read executor (eth_call via egress-guarded RPC)
 * - Contract write preparation gate (signed writePolicy + durable daily spend ledger + simulator;
 *   returns approval-required proposals only — live writes stay off by default behind
 *   PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1)
 * - On-chain alerts store & poller (started only when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1
 *   and at least one enabled alert rule exists; stopped cleanly on dispose)
 * - Network-addition proposal seam (for New Task N.2 once the model is active)
 *
 * Security invariants:
 * - All features are off by default when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI !== "1".
 * - Zero network calls occur while disabled.
 * - Live writes remain off unless PAYSWAP_ENABLE_PRIVY_LIVE_WRITES === "1".
 * - Mainnet chain IDs are never permitted.
 */

import { join } from "node:path";
import { getAddress, isAddress, type Abi } from "viem";
import {
  PAYSWAP_CONTRACT_ADAPTER_CHAINS,
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_LIVE_WRITES_ENV,
  checkContractAlertAllowed,
  refusePayswapModelSenderField,
  computeAbiDigest,
  encodeAlertEventTopics,
  isBlockedMainnetChainId,
  parseEvmChainId,
  parsePayswapAdapterBinding,
  type PayswapAdapterBindingV2,
  type PayswapContractAlertRule,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
  type PayswapContractAlertNotification,
  type PayswapContractWritePolicy,
  type PayswapWalletToolRequest,
} from "@zcode/shared/payswap";
import {
  checkReviewedRpcEgressUrl,
  computePrivyWriteCallDigest,
  createFetchContractHttpClient,
  fetchVerifiedContractAbi,
  type PayswapContractHttpClient,
  createEthSimulateV1Simulator,
  createGuardedJsonRpcClient,
  createPayswapContractDailySpendLedger,
  createPayswapWalletToolsService,
  createPrivyWriteCoordinator,
  executeContractRead,
  PayswapContractAlertPoller,
  PayswapContractAlertStore,
  prepareContractWriteFromSignedBinding,
  type PayswapContractAlertPollSummary,
  type PayswapContractDailySpendLedger,
  type PayswapContractRpcClient,
  type PayswapContractSimulator,
  type PayswapWalletToolsService,
  type PrivyWriteCoordinator,
  type RpcDnsLookupFn,
} from "@zcode/services/node";
import type { PrivyCredentialStore } from "./privyCredentialStore.js";
import { createPayswapProtocolToolDispatcher, type ProtocolBundleGuardResult, type ProtocolBundleSubmitter } from "./protocolRuntimeWiring.js";
import type { PayswapProtocolReleaseSnapshot } from "./protocolInstalledReleases.js";
import { resolveConfiguredPrivyWallet, walletNotConfiguredResponse } from "./configuredPrivyWallet.js";

export interface PayswapDesktopChainRuntimeOptions {
  readonly dataDir: string;
  readonly privyCredentialStore: PrivyCredentialStore;
  readonly isEnabled?: () => boolean;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly rpcClientFactory?: (rpcUrl: string, allowlistedHosts: readonly string[]) => PayswapContractRpcClient;
  readonly simulatorFactory?: (rpcClient: PayswapContractRpcClient) => PayswapContractSimulator;
  readonly writePolicy?: PayswapContractWritePolicy;
  readonly resolveInstalledContractBundle?: (providerId: string) => {
    readonly bindingBytes: Uint8Array;
    readonly resolveAbiByDigest: (input: {
      readonly abiDigest: string;
      readonly contractAddress: string;
      readonly chainId: string;
    }) => Promise<Abi | null> | Abi | null;
  } | null;
  readonly resolveBindingForAlert?: (providerId: string) => PayswapAdapterBindingV2 | null;
  readonly resolveAbiForAlert?: (providerId: string) => Abi | null;
  readonly alertHttpClient?: PayswapContractHttpClient;
  readonly resolveAllowedRpcUrl?: (chainId: string, purpose?: "read" | "write") => { readonly rpcUrl: string; readonly allowedHosts: readonly string[] } | null;
  readonly readInstalledProtocolReleases?: () => PayswapProtocolReleaseSnapshot;
  readonly builtinProtocolIds?: readonly string[];
  readonly submitProtocolBundleToChain?: ProtocolBundleSubmitter;
  readonly onAlertNotification?: (notification: PayswapContractAlertNotification) => void;
  readonly dnsLookup?: RpcDnsLookupFn;
  readonly alertPollIntervalMs?: number;
  readonly proposeNetworkAddition?: (
    req: Extract<PayswapChainTaskToolRequest, { tool: "network_propose_add" }>,
  ) => Promise<PayswapChainTaskToolResponse>;
  readonly nowIso?: () => string;
}

export interface PayswapDesktopChainRuntime {
  readonly isEnabled: () => boolean;
  readonly isLiveWritesEnabled: () => boolean;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly alertStore: PayswapContractAlertStore;
  readonly walletTools: PayswapWalletToolsService;
  readonly isAlertPollerRunning: () => boolean;
  startAlertPoller(): boolean;
  stopAlertPoller(): void;
  pollAlertsOnce(): Promise<PayswapContractAlertPollSummary | null>;
  dispatchTool(request: PayswapChainTaskToolRequest): Promise<PayswapChainTaskToolResponse>;
  /** Trusted host only. Every protocol bundle approval and submission must use these entry points. */
  approveProtocolBundle(bundleDigest: string): Promise<ProtocolBundleGuardResult>;
  submitProtocolBundle(bundleDigest: string): Promise<ProtocolBundleGuardResult>;
  dispose(): void;
}

const DEFAULT_BASE_SEPOLIA = PAYSWAP_CONTRACT_ADAPTER_CHAINS[0]!;

function defaultResolveRpc(chainId: string): { readonly rpcUrl: string; readonly allowedHosts: readonly string[] } | null {
  const match = PAYSWAP_CONTRACT_ADAPTER_CHAINS.find((c) => c.id === chainId);
  if (!match) return null;
  try {
    const parsed = new URL(match.rpcUrl);
    return { rpcUrl: match.rpcUrl, allowedHosts: [parsed.hostname.toLowerCase()] };
  } catch {
    return null;
  }
}

const DEFAULT_ALERT_ABI: Abi = [
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Approval",
    anonymous: false,
    inputs: [
      { name: "owner", type: "address", indexed: true },
      { name: "spender", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

function abiMatchesAlertRule(abi: Abi, rule: PayswapContractAlertRule): boolean {
  const encoded = encodeAlertEventTopics({
    abi,
    eventName: rule.eventName,
    ...(rule.addressFilters ? { addressFilters: rule.addressFilters } : {}),
  });
  return encoded.kind === "encoded" && encoded.topic0.toLowerCase() === rule.topic0.toLowerCase();
}

function isWalletToolRequest(req: PayswapChainTaskToolRequest): req is PayswapWalletToolRequest {
  return (
    req.tool === "wallet_status" ||
    req.tool === "wallet_balances" ||
    req.tool === "wallet_propose_transfer" ||
    req.tool === "wallet_create_payment_request" ||
    req.tool === "wallet_recent_activity"
  );
}

export function createPayswapDesktopChainRuntime(
  options: PayswapDesktopChainRuntimeOptions,
): PayswapDesktopChainRuntime {
  const isEnabled =
    options.isEnabled ?? (() => process.env[PAYSWAP_CONTRACT_ADAPTER_UI_ENV] === "1");
  const isLiveWritesEnabled =
    options.isLiveWritesEnabled ?? (() => process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1");
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const resolveAllowedRpcUrl = options.resolveAllowedRpcUrl ?? defaultResolveRpc;

  const dailySpendLedger = createPayswapContractDailySpendLedger({
    filePath: join(options.dataDir, "contract-spend-ledger.json"),
  });

  const alertStore = new PayswapContractAlertStore({
    filePath: join(options.dataDir, "contract-alerts.json"),
  });

  const makeRpcClient = (rpcUrl: string, allowlistedHosts: readonly string[]): PayswapContractRpcClient => {
    if (options.rpcClientFactory) {
      return options.rpcClientFactory(rpcUrl, allowlistedHosts);
    }
    return createGuardedJsonRpcClient({
      rpcUrl,
      allowedHosts: allowlistedHosts,
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });
  };

  const defaultBaseRpcHost = new URL(DEFAULT_BASE_SEPOLIA.rpcUrl).hostname.toLowerCase();
  const baseSepoliaRpcClient = makeRpcClient(DEFAULT_BASE_SEPOLIA.rpcUrl, [defaultBaseRpcHost]);

  const lazyWriteCoordinator: PrivyWriteCoordinator = {
    async executeApprovedWrite(input) {
      const client = options.privyCredentialStore.createCustodianPrivyClient();
      if (!client) {
        return {
          kind: "refused" as const,
          code: "custodian_unavailable" as const,
          mayHaveSubmitted: false,
          message:
            "Privy custodian client is not available. Connect a Privy wallet in Settings → Contract Adapter first.",
        };
      }
      const coordinator = createPrivyWriteCoordinator({
        privyClient: client,
        dailySpendLedger,
        isLiveWritesEnabled,
        nowIso,
      });
      return coordinator.executeApprovedWrite(input);
    },
  };

  const protocolTools = createPayswapProtocolToolDispatcher({
    dataDir: options.dataDir,
    privyCredentialStore: options.privyCredentialStore,
    dailySpendLedger,
    resolveAllowedRpcUrl,
    makeRpcClient,
    isEnabled: () => isEnabled(),
    isLiveWritesEnabled: () => isLiveWritesEnabled(),
    ...(options.readInstalledProtocolReleases ? { readInstalledProtocolReleases: options.readInstalledProtocolReleases } : {}),
    ...(options.builtinProtocolIds ? { builtinProtocolIds: options.builtinProtocolIds } : {}),
    ...(options.submitProtocolBundleToChain ? { submitProtocolBundleToChain: options.submitProtocolBundleToChain } : {}),
    ...(options.simulatorFactory ? { simulatorFactory: options.simulatorFactory } : {}),
    ...(options.nowIso ? { nowIso: options.nowIso } : {}),
  });

  const walletTools = createPayswapWalletToolsService({
    isEnabled,
    isLiveWritesEnabled,
    getWalletConnection: async () => {
      const status = await options.privyCredentialStore.getStatus();
      return {
        connected: status.configured && Boolean(status.walletAddress),
        accountModel: status.accountModel,
        walletId: status.walletId,
        walletAddress: status.walletAddress,
        managedAppConfigured: status.managedAppConfigured ?? false,
        managedEmail: status.managedEmail,
      };
    },
    rpcClient: baseSepoliaRpcClient,
    ...(options.writePolicy ? { writePolicy: options.writePolicy } : {}),
    dailySpendLedger,
    writeCoordinator: lazyWriteCoordinator,
    listRecentAlerts: async () => alertStore.listNotifications({ limit: 25 }),
    nowIso,
  });

  interface AlertPollerEntry {
    readonly signature: string;
    readonly poller: PayswapContractAlertPoller;
    allowedAlertIds: Set<string>;
  }
  const pollerCache = new Map<string, AlertPollerEntry>();
  const alertAbiCache = new Map<string, Abi>();
  let pollerTimer: ReturnType<typeof setInterval> | null = null;
  let pollerRunning = false;
  let pollInFlight: Promise<PayswapContractAlertPollSummary> | null = null;

  const multiProviderPoller = {
    pollOnce(): Promise<PayswapContractAlertPollSummary> {
      if (!pollInFlight) {
        pollInFlight = runAlertPoll().finally(() => {
          pollInFlight = null;
        });
      }
      return pollInFlight;
    },
  };

  async function runAlertPoll(): Promise<PayswapContractAlertPollSummary> {
    const notifications: PayswapContractAlertNotification[] = [];
    const refusedRules: { alertId: string; code: string; message: string }[] = [];
    const summaries: PayswapContractAlertPollSummary[] = [];
    const groups = new Map<string, PayswapContractAlertRule[]>();
    const enabledRules = isEnabled() ? alertStore.listRules().filter((r) => r.enabled) : [];
    for (const rule of enabledRules) {
      const key = JSON.stringify([rule.providerId, rule.chainId]);
      const group = groups.get(key);
      if (group) group.push(rule);
      else groups.set(key, [rule]);
    }
    for (const key of pollerCache.keys()) {
      if (!groups.has(key)) pollerCache.delete(key);
    }
    const refuseGroup = (rules: readonly PayswapContractAlertRule[], code: string, message: string) => {
      for (const rule of rules) refusedRules.push({ alertId: rule.alertId, code, message });
    };

    for (const [key, rules] of groups) {
      const first = rules[0]!;
      const binding = options.resolveBindingForAlert?.(first.providerId) ?? null;
      if (!binding) {
        refuseGroup(rules, "binding_invalid", "A signed v2 smart-contract binding is required for alerts");
        continue;
      }
      const chainNum = parseEvmChainId(first.chainId);
      if (
        chainNum === null ||
        isBlockedMainnetChainId(chainNum) ||
        binding.providerId !== first.providerId ||
        binding.rail.chainId !== first.chainId
      ) {
        refuseGroup(rules, "binding_invalid", "Alert rule does not match an approved testnet binding");
        continue;
      }

      const checked: { rule: PayswapContractAlertRule; abiDigest: string }[] = [];
      for (const rule of rules) {
        const policy = checkContractAlertAllowed({
          binding,
          contractAddress: rule.contractAddress,
          topic0: rule.topic0,
        });
        if (policy.kind === "refused") {
          refusedRules.push({ alertId: rule.alertId, code: policy.code, message: policy.message });
        } else {
          checked.push({ rule, abiDigest: policy.target.abiDigest });
        }
      }
      if (checked.length === 0) continue;

      const rpcTarget = resolveAllowedRpcUrl(first.chainId);
      if (!rpcTarget) {
        refuseGroup(checked.map((c) => c.rule), "unsupported_chain", "Alert network is not an approved testnet");
        continue;
      }
      const signedHosts = new Set(binding.rail.infrastructure.map((h) => h.toLowerCase()));
      const allowedHosts = rpcTarget.allowedHosts
        .map((h) => h.toLowerCase())
        .filter((h) => signedHosts.has(h));
      const egress = await checkReviewedRpcEgressUrl({
        rpcUrl: rpcTarget.rpcUrl,
        allowedHosts,
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });
      if (egress.kind === "blocked") {
        refuseGroup(checked.map((c) => c.rule), egress.code, "Alert RPC endpoint is blocked by the egress policy");
        continue;
      }
      if (!isEnabled()) break;

      const rpcClient = makeRpcClient(rpcTarget.rpcUrl, allowedHosts);
      const providedAbi = options.resolveAbiForAlert?.(first.providerId) ?? null;
      const abi: Abi[number][] = [...(providedAbi ?? DEFAULT_ALERT_ABI)];
      const allowed = new Set<string>();
      for (const { rule, abiDigest } of checked) {
        const eventExists = abi.some((item) => item.type === "event" && item.name === rule.eventName);
        if (!providedAbi && !eventExists && !abiMatchesAlertRule(abi, rule)) {
          const cacheKey = JSON.stringify([first.chainId, rule.contractAddress.toLowerCase(), abiDigest]);
          let fetchedAbi = alertAbiCache.get(cacheKey);
          if (!fetchedAbi) {
            try {
              const fetched = await fetchVerifiedContractAbi({
                chainId: first.chainId,
                contractAddress: rule.contractAddress,
                httpClient: options.alertHttpClient ?? createFetchContractHttpClient(),
                rpcClient,
              });
              if (fetched.kind === "verified" && computeAbiDigest(fetched.abi) === abiDigest) {
                fetchedAbi = fetched.abi;
                alertAbiCache.set(cacheKey, fetchedAbi);
              }
            } catch {
              // Keep the rule refused for this poll; the next poll can retry.
            }
          }
          if (fetchedAbi) {
            for (const item of fetchedAbi) {
              if (item.type === "event" && !abi.some((existing) =>
                existing.type === "event" && existing.name === item.name)) {
                abi.push(item);
              }
            }
          }
        }
        if (abiMatchesAlertRule(abi, rule)) allowed.add(rule.alertId);
        else refusedRules.push({
          alertId: rule.alertId,
          code: "unknown_event",
          message: `Event "${rule.eventName}" does not match the verified contract ABI`,
        });
      }
      if (allowed.size === 0 || !isEnabled()) continue;

      const signature = JSON.stringify([binding, rpcTarget.rpcUrl, allowedHosts, abi]);
      let entry = pollerCache.get(key);
      if (!entry || entry.signature !== signature) {
        const state = { allowedAlertIds: allowed };
        const poller = new PayswapContractAlertPoller({
          store: alertStore,
          ruleFilter: (rule) => state.allowedAlertIds.has(rule.alertId),
          rpcUrl: rpcTarget.rpcUrl,
          abi,
          binding,
          allowedHosts,
          rpcClient,
          waitForMinRequestInterval: true,
          ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
          onNotifications: (items) => {
            walletTools.reconcileWatchesWithAlerts([...items]);
            if (options.onAlertNotification) {
              for (const item of items) options.onAlertNotification(item);
            }
          },
        });
        entry = { signature, poller, get allowedAlertIds() { return state.allowedAlertIds; }, set allowedAlertIds(v) { state.allowedAlertIds = v; } };
        pollerCache.set(key, entry);
      } else {
        entry.allowedAlertIds = allowed;
      }
      const summary = await entry.poller.pollOnce();
      summaries.push(summary);
      notifications.push(...summary.notifications);
      if (summary.refusedRules) refusedRules.push(...summary.refusedRules);
    }

    const failed = summaries.find((s) => s.kind === "error")
      ?? summaries.find((s) => s.kind === "backoff")
      ?? summaries.find((s) => s.kind === "rate_limited")
      ?? summaries.find((s) => s.kind === "refused");
    const allRefused = summaries.length === 0 && refusedRules.length > 0;
    const latest = summaries.find((s) => s.latestBlock !== undefined);
    return Object.freeze({
      kind: failed ? failed.kind : allRefused ? "refused" as const : "ok" as const,
      notifications: Object.freeze(notifications),
      reorgDetected: summaries.some((s) => s.reorgDetected),
      chunksScanned: summaries.reduce((sum, s) => sum + s.chunksScanned, 0),
      ...(latest?.latestBlock !== undefined ? { latestBlock: latest.latestBlock } : {}),
      ...(latest?.safeHead !== undefined ? { safeHead: latest.safeHead } : {}),
      ...(refusedRules.length > 0 ? { refusedRules: Object.freeze(refusedRules) } : {}),
      ...(failed?.retryAfterMs !== undefined ? { retryAfterMs: failed.retryAfterMs } : {}),
      ...(failed?.errorCode !== undefined
        ? { errorCode: failed.errorCode }
        : allRefused ? { errorCode: refusedRules[0]!.code } : {}),
      ...(failed?.errorMessage !== undefined
        ? { errorMessage: failed.errorMessage }
        : allRefused ? { errorMessage: refusedRules[0]!.message } : {}),
    });
  }

  function ensurePoller(): typeof multiProviderPoller | null {
    if (!options.resolveBindingForAlert) return null;
    return multiProviderPoller;
  }

  function startAlertPoller(): boolean {
    if (!isEnabled()) return false;
    const enabledRules = alertStore.listRules().filter((r) => r.enabled);
    if (enabledRules.length === 0) return false;
    const activePoller = ensurePoller();
    if (!activePoller) return false;
    if (pollerRunning) return true;
    pollerRunning = true;
    const intervalMs = Math.max(5_000, options.alertPollIntervalMs ?? 30_000);
    pollerTimer = setInterval(() => {
      if (!isEnabled()) {
        stopAlertPoller();
        return;
      }
      void activePoller.pollOnce().catch(() => {
        // Non-fatal background poll errors are tracked inside the poller's backoff state.
      });
    }, intervalMs);
    pollerTimer.unref?.();
    return true;
  }

  function stopAlertPoller(): void {
    if (pollerTimer !== null) {
      clearInterval(pollerTimer);
      pollerTimer = null;
    }
    pollerRunning = false;
  }

  async function pollAlertsOnce(): Promise<PayswapContractAlertPollSummary | null> {
    if (!isEnabled()) return null;
    const activePoller = ensurePoller();
    if (!activePoller) return null;
    return activePoller.pollOnce();
  }

  async function dispatchTool(
    request: PayswapChainTaskToolRequest,
  ): Promise<PayswapChainTaskToolResponse> {
    if (!isEnabled()) {
      return {
        ok: false,
        tool: request.tool,
        code: "feature_disabled",
        message: `PaySwap chain and contract tools are disabled by default. Set ${PAYSWAP_CONTRACT_ADAPTER_UI_ENV}=1 to enable testnet tools.`,
      };
    }

    const senderRefusal = refusePayswapModelSenderField(request);
    if (senderRefusal) return senderRefusal;

    if (isWalletToolRequest(request)) {
      return walletTools.executeTool(request);
    }

    if (request.tool === "contract_read") {
      const chainId = request.chainId ?? PAYSWAP_PRIVY_CHAIN_ID;
      const rpcTarget = resolveAllowedRpcUrl(chainId);
      if (!rpcTarget) {
        return {
          ok: false,
          tool: "contract_read",
          code: "unsupported_chain",
          message: `Chain "${chainId}" is not an approved testnet in the network registry.`,
        };
      }
      const installedBundle = options.resolveInstalledContractBundle?.(request.providerId);
      if (!installedBundle) {
        return {
          ok: false,
          tool: "contract_read",
          code: "contract_bundle_not_installed",
          message: `No installed signed contract binding found for provider "${request.providerId}".`,
        };
      }
      const parsedBinding = parsePayswapAdapterBinding(installedBundle.bindingBytes);
      if (
        parsedBinding.kind !== "valid" ||
        parsedBinding.binding.schemaVersion !== 2 ||
        !parsedBinding.binding.contract ||
        parsedBinding.binding.providerId !== request.providerId ||
        parsedBinding.binding.rail.chainId !== chainId
      ) {
        return {
          ok: false,
          tool: "contract_read",
          code: "invalid_binding",
          message: "The installed signed binding is invalid or does not match the requested provider and network.",
        };
      }
      const target = parsedBinding.binding.contract.contracts.find(
        (c) => c.address.toLowerCase() === request.intent.contractAddress.toLowerCase(),
      );
      if (!target) {
        return {
          ok: false,
          tool: "contract_read",
          code: "contract_not_in_binding",
          message: `Contract ${request.intent.contractAddress} is not listed in the installed signed binding.`,
        };
      }
      const resolvedAbi = await installedBundle.resolveAbiByDigest({
        abiDigest: target.abiDigest,
        contractAddress: target.address,
        chainId,
      });
      if (!resolvedAbi || computeAbiDigest(resolvedAbi) !== target.abiDigest) {
        return {
          ok: false,
          tool: "contract_read",
          code: "abi_digest_mismatch",
          message: `Verified ABI matching signed abiDigest ${target.abiDigest} could not be loaded.`,
        };
      }
      const rpcClient = makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const res = await executeContractRead({
        abi: resolvedAbi,
        intent: request.intent,
        rpcClient,
        ...(request.blockTag !== undefined ? { blockTag: request.blockTag } : {}),
        abiVerified: target.abiVerified,
        unverifiedPolicy: parsedBinding.binding.contract.writePolicy?.unverifiedPolicy ?? "read_only",
        ...(target.staticCallReadSelectors
          ? { staticCallReadSelectors: target.staticCallReadSelectors }
          : {}),
      });
      if (res.kind === "refused") {
        return {
          ok: false,
          tool: "contract_read",
          code: res.code,
          message: res.message,
        };
      }
      return {
        ok: true,
        tool: "contract_read",
        chainId,
        selector: res.encoded.selector,
        rawResult: res.rawResult,
        decoded: res.decoded,
      };
    }

    if (request.tool === "contract_propose_write") {
      const chainId = request.chainId ?? PAYSWAP_PRIVY_CHAIN_ID;
      const rpcTarget = resolveAllowedRpcUrl(chainId, "write");
      if (!rpcTarget) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "unsupported_chain",
          message: `Chain "${chainId}" is not an approved testnet in the network registry.`,
        };
      }
      const installedBundle = options.resolveInstalledContractBundle?.(request.providerId);
      if (!installedBundle) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "contract_bundle_not_installed",
          message: `No installed signed contract binding found for provider "${request.providerId}".`,
        };
      }
      const writeBindingBytes = installedBundle.bindingBytes;
      const writeBinding = parsePayswapAdapterBinding(writeBindingBytes);
      if (
        writeBinding.kind !== "valid" ||
        writeBinding.binding.schemaVersion !== 2 ||
        !writeBinding.binding.contract ||
        writeBinding.binding.providerId !== request.providerId ||
        writeBinding.binding.rail.chainId !== chainId
      ) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "invalid_binding",
          message: "The installed signed binding is invalid or does not match the requested provider and network.",
        };
      }
      const target = writeBinding.binding.contract.contracts.find(
        (c) => c.address.toLowerCase() === request.intent.contractAddress.toLowerCase(),
      );
      if (!target) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "contract_not_in_binding",
          message: `Contract ${request.intent.contractAddress} is not listed in the installed signed binding.`,
        };
      }
      const resolvedAbi = await installedBundle.resolveAbiByDigest({
        abiDigest: target.abiDigest,
        contractAddress: target.address,
        chainId,
      });
      if (!resolvedAbi || computeAbiDigest(resolvedAbi) !== target.abiDigest) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "abi_digest_mismatch",
          message: `Verified ABI matching signed abiDigest ${target.abiDigest} could not be loaded.`,
        };
      }
      const rpcClient = makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const simulator = options.simulatorFactory
        ? options.simulatorFactory(rpcClient)
        : createEthSimulateV1Simulator(rpcClient);
      if (request.amountBaseUnits !== undefined && !/^[0-9]{1,78}$/.test(request.amountBaseUnits)) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "invalid_input",
          message: "amountBaseUnits must be a non-negative integer in base units.",
        };
      }
      let tokenAsset: string | undefined;
      if (request.tokenAddress !== undefined) {
        if (isAddress(request.tokenAddress)) {
          tokenAsset = chainId + "/erc20:" + getAddress(request.tokenAddress);
        } else if (request.tokenAddress.startsWith(chainId + "/")) {
          tokenAsset = request.tokenAddress;
        } else {
          return {
            ok: false,
            tool: "contract_propose_write",
            code: "token_not_allowlisted",
            message: "The requested token is not a valid token on the selected network.",
          };
        }
      }
      const walletAddress = await resolveConfiguredPrivyWallet(options.privyCredentialStore);
      if (!walletAddress) return walletNotConfiguredResponse(request.tool);
      const prepared = await prepareContractWriteFromSignedBinding({
        bindingBytes: writeBindingBytes,
        abi: resolvedAbi,
        intent: request.intent,
        fromAddress: walletAddress,
        simulator,
        dailySpendLedger,
        ...(tokenAsset !== undefined ? { tokenAsset } : {}),
        ...(request.amountBaseUnits !== undefined ? { requestedAmountBaseUnits: request.amountBaseUnits } : {}),
        ...(request.slippageBps !== undefined ? { slippageBps: request.slippageBps } : {}),
        ...(request.erc7730 !== undefined ? { erc7730: request.erc7730 } : {}),
        nowIso: nowIso(),
      });
      if (prepared.kind === "refused") {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: prepared.code,
          message: prepared.message,
        };
      }
      const callDigest = computePrivyWriteCallDigest({
        chainId,
        contractAddress: prepared.encodedCall.contractAddress,
        selector: prepared.encodedCall.selector,
        calldata: prepared.encodedCall.calldata,
        valueBaseUnits: prepared.encodedCall.valueBaseUnits,
      });
      return {
        ok: true,
        tool: "contract_propose_write",
        approvalRequired: true,
        liveWritesEnabled: isLiveWritesEnabled(),
        chainId,
        callDigest,
        approvalCard: prepared.approvalCard,
        dailySpentBeforeBaseUnits: prepared.dailySpentBeforeBaseUnits,
        dailyMaxAmountBaseUnits: prepared.dailyMaxAmountBaseUnits,
        utcDate: prepared.utcDate,
      };
    }

    if (
      request.tool === "protocol_describe" ||
      request.tool === "protocol_read" ||
      request.tool === "protocol_plan_action" ||
      request.tool === "protocol_action_status"
    ) {
      return protocolTools.dispatchProtocolTool(request);
    }

    if (request.tool === "network_propose_add") {
      if (options.proposeNetworkAddition) {
        return options.proposeNetworkAddition(request);
      }
      return {
        ok: false,
        tool: "network_propose_add",
        code: "network_registry_not_wired",
        message: "Network registry proposal seam is not wired in this host.",
      };
    }

    return {
      ok: false,
      tool: (request as { tool?: string }).tool ?? "unknown",
      code: "unknown_tool",
      message: "Unknown PaySwap chain tool.",
    };
  }

  return {
    isEnabled,
    isLiveWritesEnabled,
    dailySpendLedger,
    alertStore,
    walletTools,
    isAlertPollerRunning: () => pollerRunning,
    startAlertPoller,
    stopAlertPoller,
    pollAlertsOnce,
    dispatchTool,
    approveProtocolBundle: protocolTools.approveProtocolBundle,
    submitProtocolBundle: protocolTools.submitProtocolBundle,
    dispose() {
      protocolTools.dispose();
      stopAlertPoller();
      pollerCache.clear();
      alertAbiCache.clear();
    },
  };
}
