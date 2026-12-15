/**
 * PaySwap account reader bridge —— intent 值法则（P5 wave A / P6 wave O·O2）。
 *
 * 从 account-reader-bridge.ts 拆出（P8 §6 写面入桥后该文件越过 800 行架构上限）。
 * 法则原样：叶子 schema 单一事实源复用；形状的 TS 单一事实源是 shared operations.ts
 * 的接口 —— 本模块只是传输校验层，永不改写语义。公开导出面不变（bridge 同名再导出）。
 */

import { z } from "zod";
import { payswapEligibilityAnswerSchema } from "./eligibility-answer.js";
import { payswapEligibilityQuerySchema } from "./eligibility-query.js";
import { PAYSWAP_INTENT_REFUSAL_CODES } from "./intent-codes.js";
import { payswapOpportunityDiscoverySchema } from "./opportunity.js";

// ---------------------------------------------------------------------------
// P5 wave A —— intent 值法则（叶子 schema 单一事实源复用；形状的 TS 单一事实源是
// shared operations.ts 的接口 —— 本节只是传输校验层，永不改写语义）
// ---------------------------------------------------------------------------

const clarificationRequestsValueSchema = z.array(
  z.object({ field: z.string().min(1), reason: z.string().min(1) }).strict(),
);

const intentRefusalValueSchema = z
  .object({
    code: z.enum(PAYSWAP_INTENT_REFUSAL_CODES),
    message: z.string().min(1),
  })
  .strict();

const intentCompiledSummaryValueSchema = z
  .object({
    kind: z.string().min(1),
    amount: z.object({ value: z.string().min(1), currency: z.string().min(3).max(3) }).strict(),
    purpose: z.string().min(1),
    operation: z.string().min(1),
    // J-FIX-15（§4 seam 电池暴露）：无对手方的 collect（J-FIX-3 同源，contract
    // 5.2.0）的摘要投影携带 null（operations.ts 的 TS 法则原样 —— 传输校验层曾
    // 漏同步，自收款编译在桥上被误杀为 reader_error）。
    recipientId: z.string().min(1).nullable(),
    sender: z.object({ providerId: z.string().min(1), connectionId: z.string().min(1) }).strict(),
    rail: z.string().min(1).optional(),
    deadline: z.string().min(1).optional(),
    maxTotalCost: z
      .object({ value: z.string().min(1), currency: z.string().min(3).max(3) })
      .strict()
      .optional(),
  })
  .strict();

/** compile 响应值法则（三臂 union —— 与 dispatch seam 输出同形，法则 2 透传）。 */
export const payswapReaderBridgeIntentCompileValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("compiled"),
      intentId: z.string().min(1),
      summary: intentCompiledSummaryValueSchema,
      eligibilityQuery: payswapEligibilityQuerySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("clarification"),
      requests: clarificationRequestsValueSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.union([
        intentRefusalValueSchema,
        z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
      ]),
    })
    .strict(),
]);

/** check_eligibility 响应值法则（含 intent_unknown 拒绝值 —— 法则 2 透传）。 */
export const payswapReaderBridgeIntentCheckValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("eligibility"),
      answer: payswapEligibilityAnswerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("clarification"),
      requests: clarificationRequestsValueSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
    })
    .strict(),
]);

/**
 * P6 wave O/O2 —— discover_opportunities 响应值法则（叶子 schema 单一事实源复用
 * = shared opportunity.ts 的 `payswapOpportunityDiscoverySchema`；refused 臂 =
 * intent_unknown —— 与 route 面同款透传）。
 */
export const payswapReaderBridgeOpportunityValueSchema = z.discriminatedUnion("kind", [
  payswapOpportunityDiscoverySchema,
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
    })
    .strict(),
]);
