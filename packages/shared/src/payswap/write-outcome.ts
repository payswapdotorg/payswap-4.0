/**
 * PaySwap P8 §6（handoff TL 设计）—— `submit_provider_write` 的 wire 结局形状
 * （单一事实源：dispatch 数据半、reader 桥值法则与桌面 host 链共用，永不漂移）。
 *
 * 法则（normative）：
 * - **五臂闭集**（handoff TL 设计 4(k) + 审批臂）：refused / approval_required /
 *   halted / executed / reconciled —— executed 与 reconciled 的分界：saga 全腿
 *   submitted 且对账已给出**终结裁决**（settled / failed / no-provider-record）→
 *   reconciled；对账仍开放（open-pending / indeterminate）或未做 → executed
 *   （finalStatus 按 derivePayswapFinalStatus 如实降级 —— provider 承认 ≠ 结算）。
 * - **unknown ≠ failed**（§6 硬法则）：腿投影的 outcome 是执行权威的三态闭集
 *   submitted / failed / unknown —— unknown 永不改写为 failed，halting 腿如实投影。
 * - **每个拒绝都 typed**：refused 臂的 code 恒来自 host 侧 typed 拒绝码闭集
 *   （binding_* / plan 阶段码 / recovery 码 / adapter 码 / 三码业务码；TS 类型 =
 *   各源闭集的联合，wire 校验面 = 非空字符串 —— 永不裸错误、永不上抛细节）。
 * - **no-secrets 投影**：腿投影只携带引用面（legId / 幂等键 / authorizationId /
 *   payer / 对象引用 id / reason 码）—— 凭据、raw provider URL/参数、principal
 *   workspace 之外的宿主内部标识永不入 wire（与 dispatch/evidence 记录同一纪律）。
 * - **approval_required 是结局不是错误**：无已批准 proposal 覆盖该精确规划操作时
 *   host 恒答本臂（永不执行）—— 与 refused（否定性裁决）分开，让工作区显示能区分
 *   「等待人批准」与「被拒绝」。
 */

import { z } from "zod";
import {
  PAYSWAP_FINAL_STATUSES,
  PAYSWAP_RECONCILIATION_VERDICTS,
  PAYSWAP_RETRY_MODES,
  type PayswapFinalStatusView,
} from "./operation-outcome.js";

/** 结局臂闭集（handoff TL 设计 4(k) 的四臂 + 审批臂 approval_required）。 */
export const PAYSWAP_WRITE_OUTCOME_KINDS = [
  "refused",
  "approval_required",
  "halted",
  "executed",
  "reconciled",
] as const;
export type PayswapWriteOutcomeKind = (typeof PAYSWAP_WRITE_OUTCOME_KINDS)[number];

/** 腿投影（PayswapExecutedLegRecord 的 no-secrets wire 面 —— 字段面逐字对应）。 */
export const payswapWriteLegProjectionSchema = z
  .object({
    legId: z.string().min(1),
    idempotencyKey: z.string().min(1),
    authorizationId: z.string().min(1),
    payerPrincipalId: z.string().min(1),
    outcome: z.enum(["submitted", "failed", "unknown"]),
    providerRef: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
    note: z.string().min(1).optional(),
  })
  .strict();
export type PayswapWriteLegProjection = z.infer<typeof payswapWriteLegProjectionSchema>;

/** 对账腿投影（PayswapReconciledLeg 的 wire 面 —— verdict/contradiction 原词）。 */
export const payswapWriteReconciledLegSchema = z
  .object({
    legId: z.string().min(1),
    idempotencyKey: z.string().min(1),
    verdict: z.enum(PAYSWAP_RECONCILIATION_VERDICTS),
    contradiction: z.boolean(),
    localOutcome: z.enum(["submitted", "failed", "unknown", "unobserved"]),
    readBackEventId: z.number().int().nonnegative(),
  })
  .strict();
export type PayswapWriteReconciledLeg = z.infer<typeof payswapWriteReconciledLegSchema>;

/** finalStatus 视图 schema（operation-outcome 闭集的 wire 面 —— 本模块只引用）。 */
const finalStatusViewSchema = z
  .object({
    status: z.enum(PAYSWAP_FINAL_STATUSES),
    settled: z.boolean(),
    retry: z.enum(PAYSWAP_RETRY_MODES),
    requiresOperator: z.boolean(),
    userMessage: z.string().min(1),
  })
  .strict();
export type PayswapWriteFinalStatusView = PayswapFinalStatusView;

/**
 * `submit_provider_write` 的成功 data（五臂 union）。与业务三码拒绝
 * （`{kind:"refused", refusal:{code: 三码}}`）同形不同集：写面拒绝码是执行/规划/
 * 绑定闭集 —— 两族码永不混淆（dispatch 的三码法则先于本面回答连接/模式态）。
 */
export type PayswapWriteOutcomeWire =
  | {
      readonly kind: "refused";
      readonly refusal: {
        readonly code: string;
        readonly stage?: string;
        readonly message: string;
      };
    }
  | {
      readonly kind: "approval_required";
      readonly message: string;
    }
  | {
      readonly kind: "halted";
      readonly legs: readonly PayswapWriteLegProjection[];
      readonly notAttempted: readonly string[];
      readonly grantRefusal?: {
        readonly payerPartyKey: string;
        readonly reason: string;
      };
      readonly evidenceFailure?: {
        readonly stage: "authorization-consumed" | "leg-submitted" | "leg-outcome";
        readonly code: string;
        readonly operationId: string;
        readonly legId?: string;
        readonly authorizationId: string;
        readonly payerPartyKey: string;
      };
      readonly note?: string;
    }
  | {
      readonly kind: "executed";
      readonly legs: readonly PayswapWriteLegProjection[];
      /** derivePayswapFinalStatus 的视图（工作区显示的唯一结算语义面）。 */
      readonly finalStatus: PayswapWriteFinalStatusView;
    }
  | {
      readonly kind: "reconciled";
      readonly legs: readonly PayswapWriteLegProjection[];
      readonly reconciledLegs: readonly PayswapWriteReconciledLeg[];
      /** 终结裁决后的 finalStatus 视图（contradiction → requiresOperator 原样）。 */
      readonly finalStatus: PayswapWriteFinalStatusView;
    };

/** wire 值法则（桥两端各校一次 —— 法则 4 + stub 再校；五臂 strict）。 */
export const payswapWriteOutcomeValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("refused"),
      refusal: z
        .object({
          code: z.string().min(1),
          stage: z.string().min(1).optional(),
          message: z.string().min(1),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("approval_required"),
      message: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("halted"),
      legs: z.array(payswapWriteLegProjectionSchema),
      notAttempted: z.array(z.string().min(1)),
      grantRefusal: z
        .object({ payerPartyKey: z.string().min(1), reason: z.string().min(1) })
        .strict()
        .optional(),
      evidenceFailure: z
        .object({
          stage: z.enum(["authorization-consumed", "leg-submitted", "leg-outcome"]),
          code: z.string().min(1),
          operationId: z.string().min(1),
          legId: z.string().min(1).optional(),
          authorizationId: z.string().min(1),
          payerPartyKey: z.string().min(1),
        })
        .strict()
        .optional(),
      note: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("executed"),
      legs: z.array(payswapWriteLegProjectionSchema),
      finalStatus: finalStatusViewSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("reconciled"),
      legs: z.array(payswapWriteLegProjectionSchema),
      reconciledLegs: z.array(payswapWriteReconciledLegSchema),
      finalStatus: finalStatusViewSchema,
    })
    .strict(),
]);
