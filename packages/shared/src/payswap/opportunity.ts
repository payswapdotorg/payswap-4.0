/**
 * P6 wave O —— multi-intent opportunity contract（TL1 handoff §3 Work package A：
 * 独立提交意图间的义务图、净额/环安排的形状层；`packages/shared/src/payswap/
 * opportunity.ts` —— 纯 schema + 纯函数；无 IO、无凭据、无时钟、无随机、无
 * 候选生成/裁决逻辑 —— 生成与经济裁决住 services 确定性 opportunity 引擎切片）。
 *
 * 法则（normative）：
 * 1. **原义务不可变**：obligation ref 是已声明 intent 的只读投影（intentId +
 *    revision + 事实快照摘要）；机会**永不**改写谁欠谁、金额、用途或
 *    principal/workspace —— netting/cycle 只描述履行原义务的另一种结算方式。
 * 2. **party key 命名空间**：payer party = sender.principalId；beneficiary
 *    party = recipient.recipientId。净额/环的对方匹配要求字符串精确相等
 *    （obl1.beneficiary === obl2.payer 且 obl2.beneficiary === obl1.payer）——
 *    保守、确定性、无身份推断；接收方注册键与 principal 命名空间不一致时
 *    机会诚实地不出现（absence is not fabrication）。
 * 3. **状态分离（handoff §3 WP-B 的五态闭集）**：mathematically_possible /
 *    evidence_supported / feasible / awaiting_acceptance / unavailable ——
 *    数学可行 ≠ 证据支撑 ≠ 可行 ≠ 待接受；unavailable 携带 typed
 *    infeasibility 码。
 * 4. **结算路由复用 P5 法则栈**：opportunity 的 settlement 是
 *    `payswapRouteCandidateSchema` 形状的候选（逐腿 eligibility、货币一致、
 *    cost 分立、确定性排序全部由同一 evaluator 裁决）—— 不立第二套金融权威。
 * 5. **economics 显式**：baseline（各原 intent 直连执行的 totalIncrementalCost
 *    之和）与 settlement（结算候选的 totalIncrementalCost）分立；grossSavings =
 *    baseline − settlement（exact 十进制；币种一致才可比 —— 跨币种 typed
 *    拒绝，FX 证据法则随 route evaluator）。
 */

import { z } from "zod";
import { payswapMoneySchema } from "./parties.js";
import { payswapRouteCandidateSchema } from "./route.js";

/** 机会 kind 闭集 v1（wave O 实现前两枚；后两枚为形状预留，引擎不产）。 */
export const payswapOpportunityKindCodes = [
  "bilateral_netting",
  "cycle_clearing",
  "participant_assisted",
  "conditional",
] as const;
export type PayswapOpportunityKind = (typeof payswapOpportunityKindCodes)[number];

/** 机会状态闭集（handoff §3 WP-B 五态）。 */
export const payswapOpportunityStateCodes = [
  "mathematically_possible",
  "evidence_supported",
  "feasible",
  "awaiting_acceptance",
  "unavailable",
] as const;
export type PayswapOpportunityState = (typeof payswapOpportunityStateCodes)[number];

/** 机会级 typed infeasibility 码闭集（route 级码住在 settlement verdict 里）。 */
export const PAYSWAP_OPPORTUNITY_INFEASIBILITY_CODES = [
  "opportunity_intent_unknown",
  "opportunity_insufficient_intents",
  "opportunity_kind_unsupported",
  "opportunity_self_obligation_refused",
  "opportunity_currency_mismatch",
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
    /** payer party key = send intent 的 sender.principalId。 */
    payerPartyKey: z.string().min(1),
    /** beneficiary party key = send intent 的 recipient.recipientId。 */
    beneficiaryPartyKey: z.string().min(1),
    amount: payswapMoneySchema,
    purpose: z.string().min(1),
    /** 编译时刻的 obligation 事实摘要（快照锚 —— 重编译漂移可检出）。 */
    factsDigest: z.string().min(1),
  })
  .strict();
export type PayswapObligationRef = z.infer<typeof payswapObligationRefSchema>;

/** 履行证明行：结算如何覆盖原义务（exact 十进制等式 —— 引擎构造时逐字验证）。 */
export const payswapFulfillmentProofLineSchema = z
  .object({
    intentId: z.string().min(1),
    coveredAmount: payswapMoneySchema,
    /** 精确等式的人类可读投影（如 "net 90.00 + offset 10.00 = obligation 100.00"）。 */
    equation: z.string().min(1),
  })
  .strict();
export type PayswapFulfillmentProofLine = z.infer<typeof payswapFulfillmentProofLineSchema>;

/** 机会经济学（全部 exact 十进制、单币种；跨币种不可比 = typed 拒绝，永不合并）。 */
export const payswapOpportunityEconomicsSchema = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    /** 各原 intent 直连执行的 totalIncrementalCost 之和（缺席的 baseline 不可比）。 */
    baselineTotalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
    /** 结算候选的 totalIncrementalCost（P5 evaluator 的 verdict）。 */
    settlementTotalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
    /** baseline − settlement（exact；可为负 —— 负值 = 机会不划算，诚实事实）。 */
    grossSavings: z.string().regex(/^-?\d+(\.\d+)?$/),
    /** 直连执行所需的转账笔数 − 结算所需笔数（确定性整数）。 */
    transfersAvoided: z.number().int().nonnegative(),
  })
  .strict();
export type PayswapOpportunityEconomics = z.infer<typeof payswapOpportunityEconomicsSchema>;

/** 机会候选（wave O 形状；schema 不生成候选 —— 生成住 services 引擎）。 */
export const payswapOpportunityCandidateSchema = z
  .object({
    opportunityId: z.string().min(1),
    contractVersion: z.literal(1),
    kind: z.enum(payswapOpportunityKindCodes),
    state: z.enum(payswapOpportunityStateCodes),
    /** 本机会消费的原义务（不可变投影；≥2 —— 单意图不是 multi-intent）。 */
    obligations: z.array(payswapObligationRefSchema).min(2),
    /** 结算候选（P5 route 契约形状 —— 同一 eligibility/cost/ranking 法则栈）。 */
    settlementRoute: payswapRouteCandidateSchema,
    /** 结算候选的 evaluator verdict（逐腿 eligibility + 分立成本）。 */
    settlementVerdict: z.record(z.string(), z.unknown()),
    /** 各原 intent 直连 baseline 的引用（verdict 存在于宿主；此处只带 id + cost）。 */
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
    infeasibilityCodes: z.array(z.enum(PAYSWAP_OPPORTUNITY_INFEASIBILITY_CODES)),
    /** 确定性 trade-off 说明（排序后；引擎产出，永不模型生成）。 */
    tradeOffs: z.array(z.string().min(1)),
    /** 履行证明（netting/cycle 的 exact 等式 —— 原义务金额逐字出现在等式里）。 */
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
        settlementRouteId: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export type PayswapOpportunityCandidate = z.infer<typeof payswapOpportunityCandidateSchema>;

/** discover_opportunities 的 wire 形状（wave O；typed 拒绝臂复用 intent_unknown 语义）。 */
export const payswapOpportunityDiscoverySchema = z
  .object({
    kind: z.literal("opportunities"),
    primaryIntentId: z.string().min(1),
    /** 本 scope 参与发现的全部 intent（含 primary；字典序）。 */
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
