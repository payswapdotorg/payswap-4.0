import type { PayswapDurableStateProduction } from "@zcode/services/node";
import { recordedPayswapOutcomes } from "./recordedOutcome.js";

/**
 * PaySwap P8 M3（2026-12-30 PO；法则住 shared CONTRACT "A refund names the payment
 * it returns"；PO 评审补充 2026-12-30：**"点名"永不能自证资格**）：退款目标解析半
 * —— 以商户对话点名的 provider reference，在宿主自己的 durable 事实里找到
 * **本连接、已对账结算**的原支付。三重资格，缺一即 null：
 * 1. 证据（leg-outcome/read-back）与派发记录同指该引用；
 * 2. 该键的计划属于**此连接**（connectedAccountId 相等 —— 别家账户的支付永远
 *    解析不出）；
 * 3. 该键的 recorded 对账结局是 **settled**（pending/unknown/failed 的支付不可退
 *    —— 资格由宿主的权威对账链回答，绝不由引用本身宣称）。
 * absence / 跨账户 / 未结算 = null —— face 答 typed `refund_target_unknown`，绝不
 * 出卡。纯读取：零凭据材料、零 provider 触达；绑定事实永不来自调用方。
 */
export function createPayswapRefundTargetResolver(getDurableState: () => PayswapDurableStateProduction) {
  return async ({
    connectionId,
    providerReference,
  }: {
    readonly connectionId: string;
    readonly providerReference: string;
  }): Promise<{ readonly canonicalKind: "charge" | "collection"; readonly providerObjectId: string } | null> => {
    const durable = getDurableState();
    const outcomes = recordedPayswapOutcomes(durable.evidence.records());
    for (const record of durable.evidence.records()) {
      if ((record.kind !== "leg-outcome" && record.kind !== "read-back") ||
          record.providerRef !== providerReference) continue;
      const key = record.idempotencyKey;
      if (!key) continue;
      const plan = durable.plannedOperations.lookup(key);
      if (plan === null || plan.connectedAccountId !== connectionId) continue;
      if (outcomes.get(key)?.status !== "settled") continue;
      const ref = durable.plannedOperations.dispatch(key)?.providerRef;
      return {
        canonicalKind:
          ref !== undefined && ref.providerObjectId === providerReference &&
            (ref.canonicalKind === "charge" || ref.canonicalKind === "collection")
            ? ref.canonicalKind
            : "collection",
        providerObjectId: providerReference,
      };
    }
    return null;
  };
}

/**
 * PaySwap P8.4: resolve a pending collection on this connection for separate capture
 * (`collections.confirm`). A capture may only target an unsettled `collections.create`
 * dispatched on this connection — never an unknown, cross-account, failed, or already-settled order.
 */
export function createPayswapCaptureTargetResolver(getDurableState: () => PayswapDurableStateProduction) {
  return async ({
    connectionId,
    providerReference,
  }: {
    readonly connectionId: string;
    readonly providerReference: string;
  }): Promise<{ readonly canonicalKind: "collection"; readonly providerObjectId: string } | null> => {
    const durable = getDurableState();
    const outcomes = recordedPayswapOutcomes(durable.evidence.records());
    let pendingMatch = false;
    for (const record of durable.evidence.records()) {
      if ((record.kind !== "leg-outcome" && record.kind !== "read-back") ||
          record.providerRef !== providerReference) continue;
      const key = record.idempotencyKey;
      if (!key) continue;
      const plan = durable.plannedOperations.lookup(key);
      if (plan === null || plan.connectedAccountId !== connectionId) continue;
      const status = outcomes.get(key)?.status;
      if (status === "settled") return null;
      if (plan.operation === "collections.create" && (status === "pending_at_provider")) {
        pendingMatch = true;
      }
    }
    return pendingMatch ? { canonicalKind: "collection", providerObjectId: providerReference } : null;
  };
}
