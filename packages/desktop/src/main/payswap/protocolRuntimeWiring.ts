/**
 * PaySwap P8 — Desktop protocol tools dispatch wiring (N5).
 *
 * Exposes the 4 curated protocol tools through the desktop chain runtime:
 * - protocol_describe
 * - protocol_read
 * - protocol_plan_action
 * - protocol_action_status
 *
 * Low-level protocol_call remains OFF and is never dispatched.
 */

import { join } from "node:path";
import {
  PAYSWAP_CURATED_PROTOCOL_MANIFESTS,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import {
  createEthSimulateV1Simulator,
  createPayswapProtocolActionStatusStore,
  createPayswapProtocolToolsService,
  type PayswapContractDailySpendLedger,
  type PayswapContractRpcClient,
  type PayswapContractSimulator,
  type PayswapProtocolActionStatusStore,
  type ProtocolActionStepIntent,
} from "@zcode/services/node";
import type { Abi } from "viem";
import type { PrivyCredentialStore } from "./privyCredentialStore.js";

export type ProtocolTaskToolRequest = Extract<
  PayswapChainTaskToolRequest,
  | { tool: "protocol_describe" }
  | { tool: "protocol_read" }
  | { tool: "protocol_plan_action" }
  | { tool: "protocol_action_status" }
>;

export interface PayswapProtocolRuntimeWiringDeps {
  readonly dataDir: string;
  readonly privyCredentialStore: PrivyCredentialStore;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly resolveAllowedRpcUrl: (
    chainId: string,
    purpose?: "read" | "write",
  ) => { readonly rpcUrl: string; readonly allowedHosts: readonly string[] } | null;
  readonly makeRpcClient: (rpcUrl: string, allowlistedHosts: readonly string[]) => PayswapContractRpcClient;
  readonly simulatorFactory?: (rpcClient: PayswapContractRpcClient) => PayswapContractSimulator;
  readonly protocolManifests?: readonly PayswapProtocolManifestV1[];
  readonly protocolAbisByProtocol?: Readonly<Record<string, Readonly<Record<string, Abi>>>>;
  readonly nowIso?: () => string;
}

export function createPayswapProtocolToolDispatcher(deps: PayswapProtocolRuntimeWiringDeps): {
  readonly statusStore: PayswapProtocolActionStatusStore;
  dispatchProtocolTool(request: ProtocolTaskToolRequest): Promise<PayswapChainTaskToolResponse>;
} {
  const statusStore = createPayswapProtocolActionStatusStore({
    filePath: join(deps.dataDir, "protocol-actions.json"),
  });
  const manifests = deps.protocolManifests ?? PAYSWAP_CURATED_PROTOCOL_MANIFESTS;
  const abisByProtocol = deps.protocolAbisByProtocol ?? {
    "protocol.uniswap-v3": PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  };

  const baseService = createPayswapProtocolToolsService({
    manifests,
    abisByProtocol,
    dailySpendLedger: deps.dailySpendLedger,
    statusStore,
  });

  async function dispatchProtocolTool(
    request: ProtocolTaskToolRequest,
  ): Promise<PayswapChainTaskToolResponse> {
    if (request.tool === "protocol_describe") {
      const desc = baseService.describe();
      if (request.protocolId) {
        return {
          ...desc,
          protocols: desc.protocols.filter((p) => p.protocolId === request.protocolId),
        };
      }
      return desc;
    }

    if (request.tool === "protocol_action_status") {
      return baseService.actionStatus(
        request.bundleDigest !== undefined ? { bundleDigest: request.bundleDigest } : undefined,
      );
    }

    if (request.tool === "protocol_read") {
      const chainId = request.chainId ?? PAYSWAP_PRIVY_CHAIN_ID;
      const rpcTarget = deps.resolveAllowedRpcUrl(chainId, "read");
      if (!rpcTarget) {
        return {
          ok: false,
          tool: "protocol_read",
          code: "unsupported_chain",
          message: `Chain "${chainId}" is not an approved testnet for reads in the network registry.`,
        };
      }
      const rpcClient = deps.makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const svc = createPayswapProtocolToolsService({
        manifests,
        abisByProtocol,
        rpcClient,
        dailySpendLedger: deps.dailySpendLedger,
        statusStore,
      });
      return svc.read({
        protocolId: request.protocolId,
        chainId,
        contractId: request.contractId,
        functionName: request.functionName,
        args: request.args,
        ...(request.blockTag !== undefined ? { blockTag: request.blockTag } : {}),
        ...(request.childPoolLookup !== undefined ? { childPoolLookup: request.childPoolLookup } : {}),
      });
    }

    // protocol_plan_action
    const chainId = request.chainId ?? PAYSWAP_PRIVY_CHAIN_ID;
    const rpcTarget = deps.resolveAllowedRpcUrl(chainId, "write");
    if (!rpcTarget) {
      return {
        ok: false,
        tool: "protocol_plan_action",
        code: "unsupported_chain",
        message: `Chain "${chainId}" is not an approved testnet with contract writes enabled in the network registry.`,
      };
    }
    const walletAddress =
      request.fromAddress ?? (await deps.privyCredentialStore.getStatus()).walletAddress ?? undefined;
    if (!walletAddress) {
      return {
        ok: false,
        tool: "protocol_plan_action",
        code: "wallet_not_configured",
        message: "Privy wallet is not configured on this desktop.",
      };
    }
    const rpcClient = deps.makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
    const simulator = deps.simulatorFactory
      ? deps.simulatorFactory(rpcClient)
      : createEthSimulateV1Simulator(rpcClient);
    const svc = createPayswapProtocolToolsService({
      manifests,
      abisByProtocol,
      rpcClient,
      simulator,
      dailySpendLedger: deps.dailySpendLedger,
      statusStore,
    });
    const res = await svc.planAction({
      protocolId: request.protocolId,
      actionId: request.actionId,
      chainId,
      fromAddress: walletAddress,
      stepIntents: request.stepIntents as readonly ProtocolActionStepIntent[],
      ...(deps.nowIso ? { nowIso: deps.nowIso() } : {}),
    });
    return res as PayswapChainTaskToolResponse;
  }

  return {
    statusStore,
    dispatchProtocolTool,
  };
}
