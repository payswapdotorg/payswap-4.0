/**
 * PaySwap P8 wave J continuation **J-FIX-2**（TL handoff 2026-12-13 §4）—— 写面
 * 的 reversal 类事务绑定解析半（自 writeExecutionFace 抽出的单一职责模块 —— 只
 * 解析、不裁决：三段裁决在能力门）。
 *
 * 法则：
 * 1. 触发条件由需求表推导（`requirement.kind === "reversal"` —— 与
 *    beneficiaryRequired 同源同纪律），宿主不参与选择。
 * 2. 证据读取半缺席（未接线）/ 解析抛错 → null → 门答
 *    `transaction_binding_missing`（typed fail-closed，永不执行）。
 * 3. 解析半的 owned:false 投影原样上呈 → 门答 `transaction_binding_invalid`。
 */

import type {
  PayswapOperationRequest,
  PayswapOperationId,
  PayswapResolvedTransaction,
} from "@zcode/shared/payswap";
import { PAYSWAP_OPERATION_REQUIREMENTS } from "@zcode/shared/payswap";

/** 交易绑定证据读取半（真实装配 = 运行时 `transactionEvidence` 面的接线）。 */
export type PayswapTransactionResolver = (input: {
  readonly connectionId: string;
  readonly providerId: string;
  readonly mode: "test" | "live";
  readonly canonicalKind: "charge" | "collection";
  readonly providerObjectId: string;
}) => Promise<PayswapResolvedTransaction | null>;

/**
 * reversal 类请求的事务绑定解析（非 reversal = null 且永不触达解析半）。
 */
export async function resolveTransactionForReversal(options: {
  readonly request: PayswapOperationRequest;
  readonly payerConnectionId: string;
  readonly mode: "test" | "live";
  readonly resolveTransaction?: PayswapTransactionResolver;
}): Promise<PayswapResolvedTransaction | null> {
  const requirement = PAYSWAP_OPERATION_REQUIREMENTS[options.request.operation as PayswapOperationId];
  if (requirement.kind !== "reversal") return null;
  const objectRef = options.request.subject.kind === "existing_object" ? options.request.subject.object : null;
  if (objectRef === null || options.resolveTransaction === undefined) return null;
  return options.resolveTransaction({
    connectionId: options.payerConnectionId,
    providerId: options.request.provider,
    mode: options.mode,
    canonicalKind: objectRef.canonicalKind === "collection" ? "collection" : "charge",
    providerObjectId: objectRef.providerObjectId,
  }).catch(() => null);
}
