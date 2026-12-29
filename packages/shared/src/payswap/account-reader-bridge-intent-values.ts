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
 * J-FIX-19（handoff 2026-12-16 §1）—— request_authorization 响应值法则（三臂）：
 * - `proposal_issued`：host 已派生 direct 决策并经既有 approval host 发卡（proposal
 *   在 pending-approval 态）。wire 面**零凭据、零 raw provider 面**（customer
 *   next-action 同款纪律）—— 操作身份（intentId/operationKey/digest）与 material
 *   terms（金额/币种/用途/provider/环境）原样；`digest`/`operationKey` 是操作绑定
 *   身份（模型/调用方可见但不可变造 —— 批准卡与 grant 都锚同一派生）。
 * - `refused`：typed 码透传（intent_unknown / proposal_refused —— 发卡面的拒绝
 *   码族）。
 */
export const payswapReaderBridgeRequestAuthorizationValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("existing_collection"),
    merchantReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/),
    provider: z.string().min(1),
    mode: z.enum(["test", "live"]),
    paymentReference: z.string().min(1).nullable(),
    status: z.enum(["submitted", "unknown_do_not_resubmit", "pending_at_provider", "settled", "contradiction_needs_operator"]),
    amount: z.string().min(1),
    currency: z.string().length(3),
    settledAt: z.string().min(1).optional(),
  }).strict(),
  z
    .object({
      kind: z.literal("proposal_issued"),
      proposalId: z.string().min(1),
      intentId: z.string().min(1),
      operationKey: z.string().min(16),
      digest: z.string().min(1),
      amount: z.object({ value: z.string().min(1), currency: z.string().min(3).max(3) }).strict(),
      purpose: z.string().min(1),
      provider: z.string().min(1),
      environment: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.object({ code: z.string().min(1), message: z.string().min(1) }).strict(),
    })
    .strict(),
]);

/**
 * J-FIX-19 —— get_execution_status 响应值法则（read-only 恰一）：durable 证据史 +
 * 规划表的执行状态投影（每腿一行 —— 幂等键/操作/腿/状态；零 provider 触达）。
 *
 * P8.3（2026-12-29 决定）：每行还点名它所回答的东西，全部读自宿主记录、无一来自调用方 ——
 * `intentId`（商户的引用：规划表上的意图）、`provider`（规划所跑的 provider）、
 * `paymentReference`（provider 返回的标识：该操作最近一条 leg-outcome / read-back 的
 * `providerRef`；provider 尚未答过 = null）。两个引用分开保存：商户的是规划表的，
 * provider 的是证据的，互不推导。重启后「AC-44 付了吗？」只凭商户的引用即可找到收据。
 */
const taskExecution = z
  .object({
    idempotencyKey: z.string().min(1),
    operationId: z.string().min(1),
    legId: z.string().min(1),
    status: z.string().min(1),
    intentId: z.string().min(1).nullable(),
    provider: z.string().min(1).nullable(),
    paymentReference: z.string().min(1).nullable(),
    merchantReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/).optional(),
  })
  .strict();

// A summary can cross tasks. An execution handle, grant or internal routing detail cannot.
const merchantReceipt = z.object({
  kind: z.literal("receipt"),
  merchantReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/).optional(),
  provider: z.string().min(1),
  connectionId: z.string().min(1),
  account: z.string().min(1).max(120),
  mode: z.enum(["test", "live"]),
  paymentReference: z.string().min(1).nullable(),
  status: z.string().min(1),
  amount: z.string().min(1),
  currency: z.string().min(1),
  settledAt: z.string().min(1).optional(),
}).strict();

export const payswapReaderBridgeExecutionStatusValueSchema = z.object({
  kind: z.literal("execution_status"),
  items: z.array(z.union([taskExecution, merchantReceipt])).max(64),
  nextOffset: z.number().int().positive().safe().optional(),
}).strict();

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
