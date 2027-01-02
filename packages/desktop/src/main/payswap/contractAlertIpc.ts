import { getAddress, isAddress } from "viem";
import type {
  PayswapContractAdapterDraftRequest,
  PayswapContractAdapterDraftResponse,
} from "@zcode/shared/payswap";
import type { PayswapDesktopChainRuntime } from "./chainRuntimeWiring.js";

export type AlertIpcRequest = Extract<
  PayswapContractAdapterDraftRequest,
  { kind: "alertList" | "alertCreate" | "alertRemove" | "alertPollNow" }
>;

export function isAlertIpcRequest(req: PayswapContractAdapterDraftRequest): req is AlertIpcRequest {
  return (
    req.kind === "alertList" ||
    req.kind === "alertCreate" ||
    req.kind === "alertRemove" ||
    req.kind === "alertPollNow"
  );
}

export async function handleAlertIpcRequest(
  req: AlertIpcRequest,
  chainRuntime?: PayswapDesktopChainRuntime,
): Promise<PayswapContractAdapterDraftResponse> {
  if (req.kind === "alertList") {
    if (!chainRuntime) {
      return { kind: "alertListResult", rules: [], pollerRunning: false };
    }
    return {
      kind: "alertListResult",
      rules: chainRuntime.alertStore.listRules(),
      pollerRunning: chainRuntime.isAlertPollerRunning(),
    };
  }

  if (req.kind === "alertCreate") {
    if (!chainRuntime) {
      return {
        kind: "alertMutateResult",
        ok: false,
        code: "unavailable",
        message: "Chain runtime alert store is not available.",
      };
    }
    if (!isAddress(req.rule.contractAddress)) {
      return {
        kind: "alertMutateResult",
        ok: false,
        code: "invalid_contract_address",
        message: "Alert rule contractAddress must be a valid EVM address.",
      };
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(req.rule.topic0)) {
      return {
        kind: "alertMutateResult",
        ok: false,
        code: "invalid_topic0",
        message: "Alert rule topic0 must be a 32-byte 0x hex hash.",
      };
    }
    const saved = {
      alertId: req.rule.alertId?.trim() || `alert-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      providerId: req.rule.providerId.trim(),
      chainId: req.rule.chainId.trim(),
      contractAddress: getAddress(req.rule.contractAddress),
      eventName: req.rule.eventName.trim(),
      topic0: req.rule.topic0.toLowerCase() as `0x${string}`,
      enabled: req.rule.enabled ?? true,
    };
    chainRuntime.alertStore.upsertRule(saved);
    chainRuntime.startAlertPoller();
    return {
      kind: "alertMutateResult",
      ok: true,
      rule: saved,
      pollerRunning: chainRuntime.isAlertPollerRunning(),
    };
  }

  if (req.kind === "alertRemove") {
    if (!chainRuntime) {
      return {
        kind: "alertMutateResult",
        ok: false,
        code: "unavailable",
        message: "Chain runtime alert store is not available.",
      };
    }
    const existed = chainRuntime.alertStore.listRules().some((r) => r.alertId === req.alertId);
    chainRuntime.alertStore.removeRule(req.alertId);
    if (chainRuntime.alertStore.listRules().filter((r) => r.enabled).length === 0) {
      chainRuntime.stopAlertPoller();
    }
    return {
      kind: "alertMutateResult",
      ok: true,
      removed: existed,
      pollerRunning: chainRuntime.isAlertPollerRunning(),
    };
  }

  if (!chainRuntime) {
    return { kind: "alertPollResult", ok: false, summary: null };
  }
  const summary = await chainRuntime.pollAlertsOnce();
  return { kind: "alertPollResult", ok: summary !== null, summary };
}
