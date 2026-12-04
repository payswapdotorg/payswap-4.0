/**
 * PaySwap P7 wave C —— host 拥有的执行腿端口接口（§7 stage 8；shared CONTRACT
 * 「P7 wave C」）。
 *
 * 法则（normative）：
 * - **端口由 host 拥有**：saga 只依赖本接口 —— 不触碰凭据、不选择 provider、
 *   不重试（重试语义由 provider 按 idempotencyKey 去重承载）。
 * - **P7 无生产实现**：生产接线面缺席至 operator 受控 live gate（§10）—— 测试用
 *   内存 double（定义在电池内）。
 * - **提交携带授权身份**：authorizationId + operationId 入账 —— 每次提交都可
 *   追溯到消耗的那笔 grant（一用户的 grant 永不提交另一方的腿）。
 * - **三态后果**：submitted（providerRef）/ failed（typed reason）/ unknown
 *   （≠ failed —— 保持 unknown 待 P7-D read-back）。
 */

export interface PayswapExecutionLegSubmission {
  readonly legId: string;
  /** 取自授权 grant tuple 的 route.legs —— 绝不重算（P7-A 派生法则的单一落点）。 */
  readonly idempotencyKey: string;
  readonly payerPrincipalId: string;
  readonly payeeRef: string;
  readonly providerOperation: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly authorizationId: string;
  readonly operationId: string;
}

export type PayswapExecutionLegOutcome =
  | { readonly kind: "submitted"; readonly providerRef: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "unknown"; readonly note?: string };

export interface PayswapExecutionLegPort {
  readonly submitLeg: (submission: PayswapExecutionLegSubmission) => Promise<PayswapExecutionLegOutcome>;
}
