/**
 * PaySwap P8 — Desktop IPC handler helpers for EVM Network Registry (Add-a-network UI).
 *
 * Keeps contractAdapterDraftIpc.ts compact while routing all network registry actions
 * through the same origin-checked, flag-gated IPC channel.
 */

import {
  PAYSWAP_CURATED_EVM_TESTNETS,
  type PayswapContractAdapterChainOption,
  type PayswapContractAdapterDraftRequest,
  type PayswapContractAdapterDraftResponse,
} from "@zcode/shared/payswap";
import type { PayswapEvmNetworkRegistry } from "@zcode/services/node";

export type NetworkIpcRequest = Extract<
  PayswapContractAdapterDraftRequest,
  {
    kind:
      | "networkList"
      | "networkValidate"
      | "networkSave"
      | "networkApprovePolicy"
      | "networkUpdateRpc"
      | "networkSetEnabled"
      | "networkRemove";
  }
>;

export function isNetworkIpcRequest(
  req: PayswapContractAdapterDraftRequest,
): req is NetworkIpcRequest {
  return (
    req.kind === "networkList" ||
    req.kind === "networkValidate" ||
    req.kind === "networkSave" ||
    req.kind === "networkApprovePolicy" ||
    req.kind === "networkUpdateRpc" ||
    req.kind === "networkSetEnabled" ||
    req.kind === "networkRemove"
  );
}

export function resolveRegistryChainOptions(
  registry: PayswapEvmNetworkRegistry | undefined,
  fallbackChains: readonly PayswapContractAdapterChainOption[],
): readonly PayswapContractAdapterChainOption[] {
  if (!registry) return fallbackChains;
  const approved = registry
    .listNetworks()
    .filter((n) => n.enabled && n.permissions.rpcApproved && n.permissions.allowReads && n.rpcUrls.length > 0);
  if (approved.length === 0) return fallbackChains;
  return approved.map((n) => ({
    id: n.caip2,
    label: `${n.chainName} (${n.caip2})`,
    rpcUrl: n.rpcUrls[0]!,
    defaultTokenCaip19:
      n.defaultTokenCaip19 ?? `${n.caip2}/slip44:60`,
  }));
}

export async function handleNetworkIpcRequest(
  req: NetworkIpcRequest,
  registry: PayswapEvmNetworkRegistry | undefined,
): Promise<PayswapContractAdapterDraftResponse> {
  if (!registry) {
    return {
      kind: "refused",
      code: "unavailable",
      message: "EVM network registry is not configured in this host.",
    };
  }

  if (req.kind === "networkList") {
    return {
      kind: "networkListResult",
      saved: registry.listNetworks(),
      curated: PAYSWAP_CURATED_EVM_TESTNETS,
    };
  }

  if (req.kind === "networkValidate") {
    return {
      kind: "networkValidateResult",
      result: await registry.validateCandidate(req.input),
    };
  }

  if (req.kind === "networkSave") {
    const res = await registry.saveValidatedNetwork(req.input);
    return res.ok
      ? { kind: "networkSaveResult", ok: true, network: res.network, checks: res.validation.checks }
      : { kind: "networkSaveResult", ok: false, code: res.code, message: res.message, checks: res.checks };
  }

  if (req.kind === "networkApprovePolicy") {
    const res = registry.approveNetworkPolicy({
      chainIdNum: req.chainIdNum,
      allowReads: req.allowReads,
      ...(req.allowContractWrites !== undefined ? { allowContractWrites: req.allowContractWrites } : {}),
      ...(req.allowWalletWrites !== undefined ? { allowWalletWrites: req.allowWalletWrites } : {}),
      ...(req.dailySpendCapBaseUnits !== undefined ? { dailySpendCapBaseUnits: req.dailySpendCapBaseUnits } : {}),
      explicitApprovalConfirmed: req.explicitApprovalConfirmed,
    });
    return res.ok
      ? { kind: "networkApproveResult", ok: true, network: res.network, ...(res.notice ? { notice: res.notice } : {}) }
      : { kind: "networkApproveResult", ok: false, code: res.code, message: res.message };
  }

  if (req.kind === "networkUpdateRpc") {
    const res = await registry.updateNetworkRpc({
      chainIdNum: req.chainIdNum,
      rpcUrls: req.rpcUrls,
    });
    return res.ok
      ? { kind: "networkUpdateRpcResult", ok: true, network: res.network, reapprovalRequired: true }
      : {
          kind: "networkUpdateRpcResult",
          ok: false,
          code: res.code,
          message: res.message,
          ...(res.checks ? { checks: res.checks } : {}),
        };
  }

  if (req.kind === "networkSetEnabled") {
    const res = registry.setNetworkEnabled(req.chainIdNum, req.enabled);
    return res.ok
      ? { kind: "networkMutateResult", ok: true, network: res.network }
      : { kind: "networkMutateResult", ok: false, code: res.code, message: res.message };
  }

  const res = registry.removeNetwork(req.chainIdNum);
  return res.ok
    ? { kind: "networkMutateResult", ok: true }
    : { kind: "networkMutateResult", ok: false, code: res.code, message: res.message };
}
