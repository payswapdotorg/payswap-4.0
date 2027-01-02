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
import {
  PAYSWAP_CONTRACT_ADAPTER_CHAINS,
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_LIVE_WRITES_ENV,
  type PayswapAdapterBindingV2,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
  type PayswapContractAlertNotification,
  type PayswapContractWritePolicy,
  type PayswapWalletToolRequest,
} from "@zcode/shared/payswap";
import {
  computePrivyWriteCallDigest,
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

export interface PayswapDesktopChainRuntimeOptions {
  readonly dataDir: string;
  readonly privyCredentialStore: PrivyCredentialStore;
  readonly isEnabled?: () => boolean;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly rpcClientFactory?: (rpcUrl: string, allowlistedHosts: readonly string[]) => PayswapContractRpcClient;
  readonly simulatorFactory?: (rpcClient: PayswapContractRpcClient) => PayswapContractSimulator;
  readonly writePolicy?: PayswapContractWritePolicy;
  readonly resolveBindingForAlert?: (providerId: string) => PayswapAdapterBindingV2 | null;
  readonly resolveAllowedRpcUrl?: (chainId: string) => { readonly rpcUrl: string; readonly allowedHosts: readonly string[] } | null;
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
          ok: false,
          code: "custodian_unavailable",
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
    listRecentAlerts: async () => alertStore.listHistory(25),
    nowIso,
  });

  let poller: PayswapContractAlertPoller | null = null;
  let pollerTimer: ReturnType<typeof setInterval> | null = null;
  let pollerRunning = false;

  function ensurePoller(): PayswapContractAlertPoller | null {
    if (!options.resolveBindingForAlert) return null;
    if (!poller) {
      poller = new PayswapContractAlertPoller({
        store: alertStore,
        resolveBinding: options.resolveBindingForAlert,
        createRpcClient: (rpcUrl, allowedHosts) => makeRpcClient(rpcUrl, allowedHosts),
        ...(options.onAlertNotification
          ? {
              onNotification: (n: PayswapContractAlertNotification) => {
                walletTools.reconcileWatchesWithAlerts([n]);
                options.onAlertNotification?.(n);
              },
            }
          : {
              onNotification: (n: PayswapContractAlertNotification) => {
                walletTools.reconcileWatchesWithAlerts([n]);
              },
            }),
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });
    }
    return poller;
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
      const rpcClient = makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const res = await executeContractRead({
        abi: request.abi,
        intent: request.intent,
        rpcClient,
        ...(request.blockTag !== undefined ? { blockTag: request.blockTag } : {}),
        ...(request.abiVerified !== undefined ? { abiVerified: request.abiVerified } : {}),
        ...(request.unverifiedPolicy !== undefined ? { unverifiedPolicy: request.unverifiedPolicy } : {}),
        ...(request.staticCallReadSelectors !== undefined
          ? { staticCallReadSelectors: request.staticCallReadSelectors }
          : {}),
        ...(request.allowStaticCallNonpayable !== undefined
          ? { allowStaticCallNonpayable: request.allowStaticCallNonpayable }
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
      const rpcTarget = resolveAllowedRpcUrl(chainId);
      if (!rpcTarget) {
        return {
          ok: false,
          tool: "contract_propose_write",
          code: "unsupported_chain",
          message: `Chain "${chainId}" is not an approved testnet in the network registry.`,
        };
      }
      const rpcClient = makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const simulator = options.simulatorFactory
        ? options.simulatorFactory(rpcClient)
        : createEthSimulateV1Simulator(rpcClient);
      const prepared = await prepareContractWriteFromSignedBinding({
        providerId: request.providerId,
        bindingBytes: request.bindingBytes,
        abi: request.abi,
        intent: request.intent,
        fromAddress: request.fromAddress,
        simulator,
        dailySpendLedger,
        ...(request.tokenAddress !== undefined ? { tokenAddress: request.tokenAddress } : {}),
        ...(request.amountBaseUnits !== undefined ? { amountBaseUnits: request.amountBaseUnits } : {}),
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
    dispose() {
      stopAlertPoller();
    },
  };
}
