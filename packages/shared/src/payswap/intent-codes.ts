/**
 * PaySwap P5 wave A —— intent typed 拒绝码闭集（shared 单一事实源）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **闭集七枚，不扩**：intent_recipient_unverified / intent_sender_evidence_
 *    unavailable / intent_amount_invalid / intent_currency_invalid /
 *    intent_kind_unknown / intent_rail_unsupported / intent_operation_unsupported。
 *    拒绝消息零凭据材料。
 * 2. **迁移纪律（P5 wave A）**：本闭集原住 services intentCompiler.ts（P4 wave 4）；
 *    `compile_intent` 的 wire 响应（shared `operations.ts` 的
 *    `PayswapIntentCompileData` 拒绝臂）需要以本闭集为类型约束 —— 单一事实源
 *    迁入 shared，services re-export 保持 P4 导出面不变（eligibility-answer.ts
 *    同款纪律）。成员资格永不复制：任何新增 arm 必须先扩本表。
 * 3. 本文件只承载数据形状：无 IO、无凭据、无 runtime；拒绝语义（何时出哪个码）
 *    的裁决法则住 services intentCompiler.ts 与其 CONTRACT 块 —— shared 永不
 *    复制裁决逻辑。
 */

export const PAYSWAP_INTENT_REFUSAL_CODES = [
  "intent_recipient_unverified",
  "intent_sender_evidence_unavailable",
  "intent_amount_invalid",
  "intent_currency_invalid",
  "intent_kind_unknown",
  "intent_rail_unsupported",
  "intent_operation_unsupported",
] as const;
export type PayswapIntentRefusalCode = (typeof PAYSWAP_INTENT_REFUSAL_CODES)[number];
