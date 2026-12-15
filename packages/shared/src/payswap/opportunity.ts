/**
 * P6 wave O/O2 —— multi-intent opportunity contract（TL1 handoff §3 Work package
 * A/B/C：独立提交意图间的义务图、双边净额、三方/多方环、参与方桥接与条件机会的
 * 形状层；`packages/shared/src/payswap/opportunity.ts` —— 纯 schema + 纯函数；无
 * IO、无凭据、无时钟、无随机、无候选生成/裁决逻辑）。
 *
 * 法则（normative）：
 * 1. **原义务不可变**：obligation ref 是已声明 intent 的只读投影（intentId +
 *    revision + 事实快照摘要）；机会**永不**改写谁欠谁、金额、用途或
 *    principal/workspace —— netting/cycle 只描述履行原义务的另一种结算方式。
 * 2. **party key 命名空间**：payer party = sender.principalId；beneficiary
 *    party = recipient.recipientId。对方匹配要求字符串精确相等 —— 保守、确定性、
 *    无身份推断。
 * 3. **状态分离（handoff §3 WP-B 五态闭集）**：mathematically_possible /
 *    evidence_supported / feasible / awaiting_acceptance / unavailable ——
 *    数学可行 ≠ 证据支撑 ≠ 可行 ≠ 待接受；任何含未满足条件（conditions）的
 *    机会永不可标为可执行（`executable: false` 字面量锁死 —— P6 不执行）。
 * 4. **结算路由复用 P5 法则栈**：当存在剩余结算腿（`settlementMode: "route_legs"`）
 *    时，settlementRoute 是 `payswapRouteCandidateSchema`，逐腿 eligibility、货币
 *    一致、增量成本分立与确定性排序全由同一 `evaluatePayswapRoutes` 裁决；全抵消
 *    安排（`settlementMode: "full_offset_zero_transfer"`）仍要求每条原义务独立
 *    通过同一 eligibility 引擎。
 * 5. **全维度 WP-C 经济学**：显式分立 providerFeeTotal、participantCompensationTotal、
 *    fxCostTotal、principalReduced、baselineTotalIncrementalCost、
 *    settlementTotalIncrementalCost、grossSavings、transfersAvoided 以及腿数/
 *    对手方数/依赖深度/预计完成时延/可靠性/证据新鲜度/隐私披露与未接受承诺计数。
 */

import { z } from "zod";
import { payswapMoneySchema } from "./parties.js";
import { payswapRouteCandidateSchema } from "./route.js";

/** 机会 kind 闭集 v1（覆盖 handoff §3 WP-B 全部四类）+ J-FIX-15 的 `direct`
 *  （§4 直接决策路径 —— 单腿直连 PSP 操作，同一 binding/P7 权威栈裁决）。 */
export const payswapOpportunityKindCodes = [
  "bilateral_netting",
  "cycle_clearing",
  "participant_assisted",
  "conditional",
  "direct",
] as const;
export type PayswapOpportunityKind = (typeof payswapOpportunityKindCodes)[number];

/** 机会状态闭集（handoff §3 WP-B 五态）。 */
export const payswapOpportunityStateCodes = [
  "mathematically_possible",
  "evidence_supported",
  "feasible",
  "awaiting_participant_offer",
  "awaiting_participant_consent",
  "expired_or_stale",
  "unavailable",
] as const;
export type PayswapOpportunityState = (typeof payswapOpportunityStateCodes)[number];

/** 机会前置条件类型闭集（条件未满足前永不可呈现为可执行）。 */
export const payswapOpportunityConditionKindCodes = [
  "participant_acceptance_required",
  "counterparty_commitment_required",
  "fx_evidence_required",
  "evidence_refresh_required",
  "participant_compensation_currency_ambiguous",
  "participant_participation_declined",
  "participant_offer_expired",
] as const;
export type PayswapOpportunityConditionKind =
  (typeof payswapOpportunityConditionKindCodes)[number];

/** 机会级 typed infeasibility 码闭集（route 级码住在 settlementVerdict 里）。 */
export const PAYSWAP_OPPORTUNITY_INFEASIBILITY_CODES = [
  "opportunity_intent_unknown",
  "opportunity_insufficient_intents",
  "opportunity_kind_unsupported",
  "opportunity_self_obligation_refused",
  "opportunity_currency_mismatch",
  "opportunity_fx_evidence_missing",
  "opportunity_conditions_unsatisfied",
  "opportunity_netting_equation_invalid",
  "opportunity_not_beneficial",
  "opportunity_settlement_ineligible",
] as const;
export type PayswapOpportunityInfeasibilityCode =
  (typeof PAYSWAP_OPPORTUNITY_INFEASIBILITY_CODES)[number];

/** 已声明 intent 的只读义务投影（原义务不可变 —— 法则 1）。 */
export const payswapObligationRefSchema = z
  .object({
    intentId: z.string().min(1),
    intentRevision: z.number().int().positive(),
    payerPartyKey: z.string().min(1),
    beneficiaryPartyKey: z.string().min(1),
    amount: payswapMoneySchema,
    purpose: z.string().min(1),
    factsDigest: z.string().min(1),
  })
  .strict();
export type PayswapObligationRef = z.infer<typeof payswapObligationRefSchema>;

/** 履行证明行：结算如何覆盖原义务（exact 十进制等式 —— 引擎构造时逐字验证）。 */
export const payswapFulfillmentProofLineSchema = z
  .object({
    intentId: z.string().min(1),
    coveredAmount: payswapMoneySchema,
    equation: z.string().min(1),
  })
  .strict();
export type PayswapFulfillmentProofLine = z.infer<typeof payswapFulfillmentProofLineSchema>;

/** 条件机会显式条件项。 */
export const payswapOpportunityConditionSchema = z
  .object({
    conditionId: z.string().min(1),
    kind: z.enum(payswapOpportunityConditionKindCodes),
    description: z.string().min(1),
    satisfied: z.boolean(),
    subjectRef: z.string().min(1).optional(),
  })
  .strict();
export type PayswapOpportunityCondition = z.infer<typeof payswapOpportunityConditionSchema>;

/** WP-C 全维度质量与风险度量（零浮点 —— 全部整数/精确值）。 */
export const payswapOpportunityMetricsSchema = z
  .object({
    legCount: z.number().int().nonnegative(),
    counterpartyCount: z.number().int().positive(),
    dependencyDepth: z.number().int().nonnegative(),
    estimatedCompletionMs: z.number().int().positive().nullable(),
    reliabilityBps: z.number().int().min(0).max(10_000).nullable(),
    minEvidenceFreshnessMs: z.number().int().nullable(),
    privacyDisclosureCount: z.number().int().nonnegative(),
    unacceptedCommitmentCount: z.number().int().nonnegative(),
  })
  .strict();
export type PayswapOpportunityMetrics = z.infer<typeof payswapOpportunityMetricsSchema>;

/** 机会经济学（全部 exact 十进制、单币种；跨币种无 FX 证据 = null，永不合并）。 */
export const payswapOpportunityEconomicsSchema = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    baselineTotalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
    settlementTotalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
    providerFeeTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
    participantCompensationTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
    fxCostTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
    principalReduced: z.string().regex(/^-?\d+(\.\d+)?$/),
    grossSavings: z.string().regex(/^-?\d+(\.\d+)?$/),
    transfersAvoided: z.number().int().nonnegative(),
  })
  .strict();
export type PayswapOpportunityEconomics = z.infer<typeof payswapOpportunityEconomicsSchema>;

/** 规范路线图 P6 条款：逐参与主体成本/收益、同意要求与无资金使用拒绝权。 */
export const payswapOpportunityPartyOutcomeSchema = z
  .object({
    partyKey: z.string().min(1),
    role: z.enum(["payer", "beneficiary", "net_payer", "net_beneficiary", "participant_bridge"]),
    originalOutflow: payswapMoneySchema,
    originalInflow: payswapMoneySchema,
    netSettlementOutflow: payswapMoneySchema,
    netSettlementInflow: payswapMoneySchema,
    consentRequired: z.literal(true),
    consentSatisfied: z.boolean(),
    /** 任何受影响方均可拒绝而不动用其账户或资金（规范路线图 P6 强条款）。 */
    canRejectWithoutFundUse: z.literal(true),
    projectedCompensation: payswapMoneySchema.optional(),
  })
  .strict();
export type PayswapOpportunityPartyOutcome = z.infer<typeof payswapOpportunityPartyOutcomeSchema>;

/** 机会候选（wave O/O2/3B 形状；P6 永远 `executable: false`）。 */
export const payswapOpportunityCandidateSchema = z
  .object({
    opportunityId: z.string().min(1),
    contractVersion: z.literal(1),
    kind: z.enum(payswapOpportunityKindCodes),
    state: z.enum(payswapOpportunityStateCodes),
    /** P6 只发现与评估 —— 任何机会（尤其条件机会）均不可标为可执行。 */
    executable: z.literal(false),
    settlementMode: z.enum(["route_legs", "full_offset_zero_transfer"]),
    obligations: z.array(payswapObligationRefSchema).min(1),
    /** 每个受影响主体的原义务/净结算/同意与无损拒绝权投影。 */
    partyOutcomes: z.array(payswapOpportunityPartyOutcomeSchema).min(1),
    /** 显式失败后果声明（不静默回滚、不动用拒绝方资金、原义务不变）。 */
    failureConsequences: z.array(z.string().min(1)).min(1),
    /** 显式区分估费与实费的契约标记。 */
    estimatesDistinguishedFromActuals: z.literal(true),
    settlementRoute: payswapRouteCandidateSchema.nullable(),
    settlementVerdict: z.record(z.string(), z.unknown()),
    baselineRefs: z
      .array(
        z
          .object({
            intentId: z.string().min(1),
            baselineRouteId: z.string().min(1).nullable(),
            totalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/).nullable(),
          })
          .strict(),
      )
      .min(1),
    economics: payswapOpportunityEconomicsSchema.nullable(),
    metrics: payswapOpportunityMetricsSchema,
    conditions: z.array(payswapOpportunityConditionSchema),
    infeasibilityCodes: z.array(z.enum(PAYSWAP_OPPORTUNITY_INFEASIBILITY_CODES)),
    rankingRationale: z.string().min(1),
    tradeOffs: z.array(z.string().min(1)),
    fulfillmentProof: z.array(payswapFulfillmentProofLineSchema).min(1),
    evidenceSnapshot: z
      .object({
        intentRevisions: z.array(
          z
            .object({
              intentId: z.string().min(1),
              revision: z.number().int().positive(),
            })
            .strict(),
        ),
        settlementRouteId: z.string().min(1).nullable(),
      })
      .strict(),
  })
  .strict();
export type PayswapOpportunityCandidate = z.infer<typeof payswapOpportunityCandidateSchema>;

/** discover_opportunities 的 wire 形状（wave O/O2）。 */
export const payswapOpportunityDiscoverySchema = z
  .object({
    kind: z.literal("opportunities"),
    primaryIntentId: z.string().min(1),
    consideredIntentIds: z.array(z.string().min(1)),
    opportunities: z.array(payswapOpportunityCandidateSchema),
  })
  .strict();
export type PayswapOpportunityDiscovery = z.infer<typeof payswapOpportunityDiscoverySchema>;

/** scope 不可解析 / 未知 intentId → intent_unknown（absence is not disclosure）。 */
export interface PayswapOpportunityUnknownData {
  kind: "refused";
  refusal: { code: "intent_unknown"; message: string };
}

export type PayswapOpportunityDiscoveryWireData =
  | PayswapOpportunityDiscovery
  | PayswapOpportunityUnknownData;
