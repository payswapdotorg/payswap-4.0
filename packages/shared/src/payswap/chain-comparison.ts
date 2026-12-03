/**
 * P6 wave 3B —— 区块链 vs PSP 路由比较契约 + 跨链桥/跨链互换/封装资产 fail-closed
 * 契约（规范路线图 P6 Acceptance 条款实现；纯 schema + 纯类型，无 IO/时钟/随机）。
 *
 * 法则（normative）：
 * 1. **桥/跨链互换/封装资产永不是直连路由**：`bridge` / `cross_chain_swap` /
 *    `wrapped_asset` 在未通过专项证据、风险、合规、一致性与对账门前一律
 *    fail-closed（`eligible: false`、`executable: false`、typed refusal 码）。
 * 2. **估费与实费严格区分**：每项费用必须显式标注 `basis: "estimate" |
 *    "actual_evidence"` —— 汇总时分立 `estimatedCostTotal` 与
 *    `actualEvidenceCostTotal`，绝不混同。
 * 3. **可复现证据快照**：区块链路由必须携带带签章/有效期的链、网络、代币与基础
 *    设施快照；缺失、陈旧或未签名快照 fail-closed。
 * 4. **法律/通道合规不可猜测**：`corridorEligibility` 缺席或为 `"unknown"` 时
 *    fail-closed（`corridor_eligibility_unevidenced`）。
 */

import { z } from "zod";
import { payswapIsoDateTimeSchema, payswapMoneySchema } from "./parties.js";

export const PAYSWAP_CHAIN_COMPARISON_BLOCKER_CODES = [
  "route_bridge_unsupported",
  "route_cross_chain_swap_unsupported",
  "route_wrapped_asset_unsupported",
  "chain_evidence_missing",
  "chain_evidence_stale",
  "chain_evidence_unsigned",
  "corridor_eligibility_unevidenced",
  "corridor_ineligible",
  "comparison_currency_mismatch",
  "psp_evidence_missing",
] as const;
export type PayswapChainComparisonBlockerCode =
  (typeof PAYSWAP_CHAIN_COMPARISON_BLOCKER_CODES)[number];

/** 证据裁决闭集（wave V6 finding E）：比较器仅做存在性/新鲜度检查 —— 真实性裁决
 * 归 host 证据权威（协议验证栈 / P7）；authority-validated 为后续演进预留码位。 */
export const PAYSWAP_EVIDENCE_ADJUDICATION_CODES = [
  "presence-checked-provisional",
] as const;
export type PayswapEvidenceAdjudication =
  (typeof PAYSWAP_EVIDENCE_ADJUDICATION_CODES)[number];

export const payswapCostItemSchema = z
  .object({
    amount: payswapMoneySchema,
    basis: z.enum(["estimate", "actual_evidence"]),
    evidenceRef: z.string().min(1),
  })
  .strict();
export type PayswapCostItem = z.infer<typeof payswapCostItemSchema>;

export const payswapChainInfraSnapshotSchema = z
  .object({
    snapshotId: z.string().min(1),
    chainId: z.string().regex(/^eip155:\d+$/),
    networkName: z.string().min(1),
    tokenSymbol: z.string().min(1),
    tokenContract: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    infrastructureProvider: z.string().min(1),
    capturedAt: payswapIsoDateTimeSchema,
    expiresAt: payswapIsoDateTimeSchema,
    signedAttestationRef: z.string().min(1).optional(),
    networkCongestion: z.enum(["low", "medium", "high", "degraded"]),
    finalityReorgRisk: z.enum(["low", "medium", "high"]),
  })
  .strict();
export type PayswapChainInfraSnapshot = z.infer<typeof payswapChainInfraSnapshotSchema>;

export const payswapRouteComparisonOptionSchema = z
  .object({
    optionId: z.string().min(1),
    railFamily: z.enum(["psp", "blockchain"]),
    mechanism: z.enum([
      "direct_transfer",
      "composed_psp",
      "bridge",
      "cross_chain_swap",
      "wrapped_asset",
    ]),
    transferAmount: payswapMoneySchema,
    gasCost: payswapCostItemSchema.optional(),
    platformRelayerFee: payswapCostItemSchema.optional(),
    conversionLiquidityCost: payswapCostItemSchema.optional(),
    estimatedCompletionMs: z.number().int().positive(),
    privacy: z.enum(["standard", "public_ledger", "minimize_disclosure"]),
    corridorEligibility: z.enum(["evidenced_eligible", "evidenced_ineligible", "unknown"]),
    corridorEvidenceRef: z.string().min(1).optional(),
    chainSnapshot: payswapChainInfraSnapshotSchema.optional(),
    pspEvidenceRef: z.string().min(1).optional(),
  })
  .strict();
export type PayswapRouteComparisonOption = z.infer<typeof payswapRouteComparisonOptionSchema>;

export const payswapChainVsPspVerdictSchema = z
  .object({
    optionId: z.string().min(1),
    railFamily: z.enum(["psp", "blockchain"]),
    mechanism: payswapRouteComparisonOptionSchema.shape.mechanism,
    eligible: z.boolean(),
    executable: z.literal(false),
    currency: z.string().regex(/^[A-Z]{3}$/),
    transferAmount: z.string().regex(/^-?\d+(\.\d+)?$/),
    estimatedCostTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
    actualEvidenceCostTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
    totalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
    estimatedCompletionMs: z.number().int().positive(),
    finalityReorgRisk: z.enum(["none", "low", "medium", "high"]),
    networkCongestion: z.enum(["not_applicable", "low", "medium", "high", "degraded"]),
    privacy: z.enum(["standard", "public_ledger", "minimize_disclosure"]),
    blockerCodes: z.array(z.enum(PAYSWAP_CHAIN_COMPARISON_BLOCKER_CODES)),
    evidenceAdjudication: z.enum(PAYSWAP_EVIDENCE_ADJUDICATION_CODES),
    tradeOffs: z.array(z.string().min(1)),
  })
  .strict();
export type PayswapChainVsPspVerdict = z.infer<typeof payswapChainVsPspVerdictSchema>;
