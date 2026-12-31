/**
 * PaySwap 六操作 params schema、§6.1 请求信封 schema 与三码业务拒绝（契约 w2-01
 * §6.1(3)、§6.2、§7.1、§7.3；Step 4 落地本文件）。
 *
 * 纪律（§6.1(3)，normative）：params schema per-op、`.strict()`、住在
 * `packages/shared/src/payswap/` —— 与 Wave 1 工具面（deliverable 05 §9，
 * `payswap-plugin/src/contract.ts` 的 `TOOL_NAMES` + inputSchema）**1:1 结构映射**：
 * 每个工具的 params schema 就是其操作的 params schema（§7.1）。七个操作不存在；
 * `authorizationId` 不是 Wave 1 已知键 —— §7.4 的 dormant grant hook 在 Wave 2 只
 * 存在于 dispatch 层的预留设计里，schema 层按未知键拒绝（绝不到达任何 grant 逻辑）。
 *
 * P8 wave I-b（2026-12-09）：闭集第八 op `get_control_surface` 的 params 单一事实源
 * 在 shared `control-surface.ts`（`payswapControlSurfaceParamsSchema` —— 恰
 * `{ intentIds?: string[] }` strict；模型永不自定访问范围、永不供权威快照）。
 *
 * 三码法则（§7.3）的单一事实源在插件契约（`PayswapRefusalCode`）；本文件给出
 * **broker 侧**的业务拒绝 data（§6.2：业务拒绝骑在 `data` 里，与桥接错误
 * （§6.3）永不混淆）。插件侧 Wave 1 快照拒绝（`snapshotRefusal`）与其消息同文 ——
 * bootstrap 不能 import 插件包（方向相反），单一事实源注释在此（与 Step 3 的
 * not_connected 临时回答同一条纪律）。
 *
 * P5 wave A：`compile_intent` 的 wire 响应 data（三臂 union）入本文件 ——
 * compiled（意图投影 + 派生 eligibilityQuery）/ clarification（P4 wave 4 形状
 * 复用）/ refused（intent 拒绝码闭集，单一事实源 = shared `intent-codes.ts`）。
 * dispatch 数据半（seam 转发链 boot/server/spawn-wiring + reader 桥意图 ops）
 * 随 P5 wave A 同波落地。
 */

import { z } from "zod";
import type { PayswapConnectionStatusProjection } from "./account-connection.js";
import type { PayswapAccountOverviewDetail } from "./account-data.js";
import type { PayswapBrokerOp } from "./envelope.js";
import { PAYSWAP_BROKER_OPS } from "./envelope.js";
import { PAYSWAP_RETIRED_SEQS_MAX } from "./replay.js";
import { payswapSubmitProviderWriteParamsSchema } from "./operation-contract.js";
import { payswapControlSurfaceParamsSchema } from "./control-surface.js";
import {
  payswapIsoDateTimeSchema,
  payswapMoneyNonNegativeSchema,
  payswapPaymentRailRefSchema,
  payswapPurposeCodeSchema,
} from "./parties.js";
import type { PayswapEligibilityAnswer } from "./eligibility-answer.js";
import type { PayswapEligibilityQuery } from "./eligibility-query.js";
import type { PayswapIntentRefusalCode } from "./intent-codes.js";
import { payswapWorkspaceConnectionIdsSchema } from "./workspace-overview.js";
import type { PayswapWorkspaceOverviewWire } from "./workspace-overview.js";
import { payswapAdapterLookupInputSchema } from "./adapter-read.js";

// ---------------------------------------------------------------------------
// per-op params schema（§6.1(3)/§7.1 —— Wave 1 工具面 1:1）
// ---------------------------------------------------------------------------

const compileIntentParams = z
  .object({
    description: z
      .string()
      .min(1)
      .describe("What the merchant asked for, in plain language (for example 'Collect 25.00 USD into my Stripe account through hosted checkout')."),
    amount: z.string().optional().describe("Amount as a decimal string, for example '25.00'."),
    currency: z.string().optional().describe("Three-letter ISO currency code, for example 'USD'."),
    recipient: z
      .string()
      .optional()
      .describe("Free-text note about the payer or recipient; never evidence (recipientId carries verified evidence)."),
    reference: z.string().optional().describe("Merchant reference for this request."),
    payerEmail: z.string().optional().describe("Payer email address supplied per payment when required by the provider (for example Paystack hosted checkout)."),
  })
  .strict();

/**
 * compile_intent params v2（P4 wave 4 PR(b)；doc 05 §9 版本化工具面演化 —— additive
 * optional 字段，v1 五键不变；CONTRACT「P4 wave 4」）。kind 的闭集成员资格是语义
 * 检查（编译器 typed `intent_kind_unknown`），wire 层不 enum-gate；rail/purpose/
 * maxTotalCost/deadline/privacy/数值字段由 wave 3 parties.ts schema 结构性 gate
 * （违例 = §6.1(4) request_invalid，pre-binding）。P5 wave A 起导出为
 * `payswapIntentCompileParamsSchema` —— dispatch compile seam 与 reader 桥的
 * 意图 op 以本 schema 为输入形状单一事实源（schema 演化即类型演化，永不手写复本）。
 */
// First Windows MVP (2026-12-26): the v2 fields carry descriptions. On the installed
// build the model saw bare field names, so a merchant's plain "create a $25 payment
// request" never reached the approval card: the nomination was guessed, refused without
// naming an evidenced operation, and dropped — the intent then compiled to the read-half
// operation, which cannot execute. Descriptions are additive (no key, gate or shape
// changes) and state only contract facts: the closed kind set, the hosted-checkout
// collection operation, and that a self-collection has no recipient.
export const payswapIntentCompileParamsSchema = compileIntentParams
  .extend({
    kind: z
      .string()
      .optional()
      .describe(
        "Closed set: send, collect, refund, convert, sweep, review. A payment request or collection into the connected account is 'collect'.",
      ),
    senderConnectionId: z
      .string()
      .optional()
      .describe(
        "connectionId of the connected account the money is collected into or sent from (take it from payswap_get_account_overview).",
      ),
    recipientId: z
      .string()
      .optional()
      .describe(
        "Only for a payment to a recipient the host has verified. Omit it for a collection into the connected account — a hosted-checkout payment request has no verified-recipient counterparty.",
      ),
    rail: payswapPaymentRailRefSchema
      .optional()
      .describe("Optional preferred payment rail; honoured only when the sender's capability record evidences it for the operation."),
    operation: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Provider operation to execute. For a payment request or hosted-checkout collection nominate 'collections.create' — without a nomination the intent maps to its read-half operation and cannot be executed. The nomination must be evidenced by the sender's capability record; a refusal names the operations that are evidenced.",
      ),
    purpose: payswapPurposeCodeSchema
      .optional()
      .describe("Purpose code from the closed set (business_payment, supplier_payment, payroll, family_support, tax, education, medical, other) plus optional freeText."),
    deadline: payswapIsoDateTimeSchema.optional().describe("Optional ISO date-time after which the request should no longer be paid."),
    maxTotalCost: payswapMoneyNonNegativeSchema.optional().describe("Optional ceiling on total cost."),
    privacy: z.enum(["standard", "minimize_disclosure"]).optional().describe("Optional disclosure preference."),
    allowPartial: z.boolean().optional().describe("Optional: whether a partial amount is acceptable."),
    fxToleranceBps: z.number().int().nonnegative().optional().describe("Optional FX tolerance in basis points."),
    minimumReliability: z.number().min(0).max(1).optional().describe("Optional minimum route reliability."),
  })
  .strict();

const intentIdParams = z
  .object({
    intentId: z.string().min(1),
  })
  .strict();

// P8 M3：授权请求携退款的原支付点名（provider reference）—— 它是**查找键**，不是
// 绑定字段：face 在宿主自己的证据账本里解析它，unknown = typed 拒绝（shared
// CONTRACT "A refund names the payment it returns"）。
const requestAuthorizationParams = intentIdParams.extend({
  originalPaymentReference: z.string().min(1).optional(),
});

export const payswapExecutionStatusParamsSchema = z
  .object({
    executionId: z.string().min(1).optional(),
    merchantReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/).optional(),
    history: z.enum(["all", "outstanding"]).optional(),
    offset: z.number().int().nonnegative().safe().optional(),
    intentId: z.string().min(1).optional(),
  })
  .strict();

/**
 * `get_account_overview` params（§6.1(3)/§7.1 per-op strict schema）：v1 单键
 * `connectionId`（P2.2 slice 3）不动 + P8 wave A2 的 **additive 可选键** `workspace`
 * （统一工作区视图 —— 闭集 op 上的版本化臂，闭集不扩/N21 原样）。法则（shared
 * CONTRACT「P8 wave A2」）：`workspace` 与 `connectionId` **互斥**（同时出现 =
 * request_invalid，永不静默取其一）；`connectionIds` 法则单一事实源 =
 * `payswapWorkspaceConnectionIdsSchema`（非空清单 / 每项非空 / ≤ 32 / 无重复）；params
 * 里任何 principal / workspace / scope 键都是未知键 → request_invalid（模型永不自定
 * 访问范围 —— strict schema 的结构性保证）。P8-A2 起导出为
 * `payswapAccountOverviewParamsSchema`：dispatch 与 MCP tool 面的输入形状单一事实源。
 */
export const payswapAccountOverviewParamsSchema = z
  .object({
    connectionId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Restrict to one connection, if known; required for the detail when several accounts are connected.",
      ),
    workspace: z
      .object({
        connectionIds: payswapWorkspaceConnectionIdsSchema
          .optional()
          .describe(
            "Explicit connection ids to read, in the requested order (1–32, no duplicates). " +
              "Omit to aggregate every connected account.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Select the unified workspace overview: one typed row per connected account " +
          "(detail / expired / revoked / refused / failed). Mutually exclusive with connectionId.",
      ),
    /**
     * P8.3：按引用查一笔支付（经已安装 adapter）—— additive 第三视图。法则单一事实源 =
     * `payswapAdapterLookupInputSchema`（provider + reference + 可选账户 —— 调用方永不选择
     * 操作 / profile / 字段 / 目的地）；与 connectionId / workspace 互斥。
     */
    lookup: payswapAdapterLookupInputSchema
      .optional()
      .describe(
        "Look up one payment by its reference through an installed adapter — for example to answer " +
          "'Did booking AC-42 get paid?'. The answer carries only the fields that adapter's release " +
          "requests. Mutually exclusive with connectionId and workspace.",
      ),
  })
  .strict()
  .refine((params) => [params.connectionId, params.workspace, params.lookup].filter((view) => view !== undefined).length <= 1, {
    message: "connectionId, workspace and lookup are mutually exclusive",
  });

/** 闭集 dispatch 表的 per-op params（§7.1 六读操作 + P8 §6 写 op submit_provider_write
 *  + P8 wave I-b 读 op get_control_surface）。 */
export const PAYSWAP_OPERATION_PARAMS_SCHEMAS: Readonly<Record<PayswapBrokerOp, z.ZodType>> = {
  compile_intent: payswapIntentCompileParamsSchema,
  check_eligibility: intentIdParams,
  discover_routes: intentIdParams,
  request_authorization: requestAuthorizationParams,
  get_execution_status: payswapExecutionStatusParamsSchema,
  get_account_overview: payswapAccountOverviewParamsSchema,
  /** P8 §6 —— 写路径唯一准入/派发 op：wire 形状 = P8 请求契约本体（closed
   *  strict schema；模型可带的面 = 契约面，无 raw endpoint 参数）。 */
  // J-MVP-1：工具面参数 = 提案引用续接 ∪ 全量请求契约（host 侧展开续接）。
  submit_provider_write: payswapSubmitProviderWriteParamsSchema,
  /** P8 wave I-b —— 版本化闭契约读操作（统一资金移动控制面投影；params 单一事实源
   *  = shared control-surface.ts；read-only 恰一法则：零写入、零 provider 触达、
   *  零授权副作用）。 */
  get_control_surface: payswapControlSurfaceParamsSchema,
};

/**
 * compile_intent 解析后的 params 类型（P5 wave A）：dispatch 的 compile seam 与
 * reader 桥的意图 op 以本类型为输入形状 —— 与 per-op schema 单一事实源（schema
 * 演化即类型演化，永不手写复本）。
 */
export type PayswapIntentCompileParams = z.infer<typeof payswapIntentCompileParamsSchema>;
export type PayswapExecutionStatusParams = z.infer<typeof payswapExecutionStatusParamsSchema>;

// ---------------------------------------------------------------------------
// §6.1 请求信封 schema（`.strict()` —— 未知键拒绝；shipped trace triple）
// ---------------------------------------------------------------------------

const traceSchema = z
  .object({
    traceId: z.string().trim().min(1),
    spanId: z.string().trim().min(1).optional(),
    parentSpanId: z.string().trim().min(1).optional(),
  })
  .strict();

/** §6.1 请求 schema：host 解析（§5.5 步 (2)），child 构造 —— 共享单一实现（§6.4(5)）。 */
export const payswapBrokerRequestSchema = z
  .object({
    instanceId: z.string().uuid(),
    seq: z.number().int().positive(),
    op: z.enum(PAYSWAP_BROKER_OPS),
    params: z.record(z.string(), z.unknown()),
    token: z.string().length(64),
    sessionId: z.string().trim().min(1),
    // §6.1(4)/§9.3(6)：有界传输簿记 —— 形状违例（>8 条、非正/非整数元素）在此即拒
    // （request_invalid，pre-binding）；语义错报（非严格递增/≥载体 seq）由引擎容忍。
    retiredSeqs: z.array(z.number().int().positive()).max(PAYSWAP_RETIRED_SEQS_MAX).optional(),
    trace: traceSchema.optional(),
  })
  .strict();

/** 解析后的请求类型（schema 输出）。 */
export type PayswapBrokerRequest = z.infer<typeof payswapBrokerRequestSchema>;

// ---------------------------------------------------------------------------
// §7.3 三码业务拒绝（broker 侧 data；§6.2：骑在 data 里，永不与桥接错误混淆）
// ---------------------------------------------------------------------------

/** 业务拒绝 data（`{kind:"refused", refusal:{code,message}}`，merged PR #3 的信封形状）。 */
export interface PayswapBusinessRefusalData {
  kind: "refused";
  refusal: {
    code: "not_opted_in" | "not_connected" | "financial_mode_disabled";
    message: string;
  };
}

/**
 * 三码法则的 broker 侧单一实现（§7.3）：插件禁用/卸载（残留调用）→
 * financial_mode_disabled；enabled + 未 opt-in（S1）→ not_opted_in；enabled +
 * opted-in + 无账户（S2）→ not_connected（§13：本 wave 无账户数据）。
 */
export function payswapBusinessRefusal(
  code: "not_opted_in" | "not_connected" | "financial_mode_disabled",
): PayswapBusinessRefusalData {
  return {
    kind: "refused",
    refusal: {
      code,
      message: PAYSWAP_REFUSAL_MESSAGES[code],
    },
  };
}

// ---------------------------------------------------------------------------
// §7.3/P2.2 get_account_overview 真数据半（slice 3）—— 业务 data 的成功形态
// ---------------------------------------------------------------------------

/**
 * `get_account_overview` 的成功 data（与业务拒绝 data `{kind:"refused",...}` 对称的
 * `{kind:"overview",...}`）：连接状态投影数组（五字段、schema 级无秘密 ——
 * `payswapConnectionStatusProjectionSchema` 是投影面的法则证明）。broker 的
 * dispatch 在 enabled + opted-in 且读回非空时回答此形态；空清单 / reader 缺席仍答
 * 三码法则的 `not_connected`（S2 唯一真话）。投影本身住 account-connection.ts ——
 * 本接口只是 wire 形状的单一事实源（broker 与插件侧共用，永不漂移）。
 *
 * ADR-P2-1（P2 只读工具面）：`connectionId` 收窄时携带 `account` detail ——
 * 连接投影 + 能力证据（doc 04 §1.2 读回）+ 四类别只读数据（闭集，无 write 类别）
 * —— 全部现读、schema 级无秘密/PII。detail 联合住 account-data.ts（法则单一
 * 事实源）；本接口只是 wire 形状的引用。
 */
export interface PayswapAccountOverviewData {
  kind: "overview";
  connections: readonly PayswapConnectionStatusProjection[];
  /** ADR-P2-1：connectionId 收窄时的 detail 回答（法则住 account-data.ts）。 */
  account?: PayswapAccountOverviewDetail;
  /**
   * P8 wave A2：`workspace` 视图请求时的统一工作区概览 wire（services wave A 读面的
   * 逐字透传 —— 法则住 workspace-overview.ts）；此臂永不附带 `account`。
   */
  workspace?: PayswapWorkspaceOverviewWire;
}

/** 与 payswap-plugin/src/contract.ts 的 snapshotRefusal 同文（单一事实源注释；见文件头）。 */
const PAYSWAP_REFUSAL_MESSAGES = {
  not_opted_in:
    "PaySwap financial workspace is not enabled. Turn on the 'Financial workspace' " +
    "option in the PaySwap plugin settings, then try again.",
  not_connected:
    "PaySwap financial workspace is enabled, but no account is connected yet. " +
    "Connect a provider account before using financial tools.",
  financial_mode_disabled:
    "PaySwap financial mode is disabled (the plugin was disabled or uninstalled). " +
    "Calls from this session are refused; re-enable the plugin and start a new " +
    "session to continue.",
} as const;

// ---------------------------------------------------------------------------
// §6.2/P4 wave 4 PR(b) —— check_eligibility 的 wire 形状单一事实源（broker 与
// 插件共用，永不漂移）。intent_unknown 是新的 typed 业务拒绝码（TL 决定
// 2026-11-26：intent 解析失败不复用三码连接/模式法则）。
// ---------------------------------------------------------------------------

export interface PayswapClarificationRequest {
  readonly field: string;
  readonly reason: string;
}

export interface PayswapIntentEligibilityData {
  kind: "eligibility";
  answer: PayswapEligibilityAnswer;
}

export interface PayswapIntentClarificationData {
  kind: "clarification";
  requests: readonly PayswapClarificationRequest[];
}

export type PayswapIntentCheckData = PayswapIntentEligibilityData | PayswapIntentClarificationData;

export interface PayswapIntentUnknownData {
  kind: "refused";
  refusal: { code: "intent_unknown"; message: string };
}

export function payswapIntentUnknown(): PayswapIntentUnknownData {
  return {
    kind: "refused",
    refusal: {
      code: "intent_unknown",
      message:
        "The requested intentId does not resolve to any intent declared in this broker scope; intent resolution failure is its own typed refusal (not a connection or financial-mode state).",
    },
  };
}

// ---------------------------------------------------------------------------
// §6.2/P5 wave A —— compile_intent 的 wire 响应形状单一事实源（broker 与插件
// 共用，永不漂移）。三臂 union：compiled（no-secrets 投影 + 派生
// eligibilityQuery）/ clarification（P4 wave 4 形状复用）/ refused（intent
// 拒绝码闭集 —— shared intent-codes.ts 单一事实源）。
// ---------------------------------------------------------------------------

/**
 * `compiled` 臂的意图投影（**no-secrets 投影法则**，normative）：只投影操作者/
 * 模型确认编译结果所需的事实 —— kind/金额/用途/操作/收付方引用与用户约束；
 * **永不**投影 principalId、sender 的 capabilityRevision、registry revision
 * 等宿主内部标识。完整 intent 是宿主注册表的私有权威数据，wire 面只答投影
 * （与 account-connection 投影面同一纪律）。
 */
export interface PayswapIntentCompiledSummary {
  readonly kind: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly purpose: string;
  readonly operation: string;
  /** 无对手方的 collect（J-FIX-3 同源，contract 5.2.0）：自收款的对手方 = 发送方
   *  记录自身 —— 摘要投影携带 null 而非编造 id。 */
  readonly recipientId: string | null;
  readonly sender: { readonly providerId: string; readonly connectionId: string };
  readonly rail?: string;
  readonly deadline?: string;
  readonly maxTotalCost?: { readonly value: string; readonly currency: string };
}

/** compile 成功臂：host 分配的 intentId + 意图投影 + 编译器派生的 eligibilityQuery。 */
export interface PayswapIntentCompiledData {
  kind: "compiled";
  intentId: string;
  summary: PayswapIntentCompiledSummary;
  eligibilityQuery: PayswapEligibilityQuery;
}

/** intent 拒绝臂：P4 wave 4 七枚闭集（shared intent-codes.ts；消息零凭据材料）。 */
export interface PayswapIntentRefusedData {
  kind: "refused";
  refusal: { code: PayswapIntentRefusalCode; message: string };
}

/**
 * `compile_intent` 的 wire 响应 data（三臂）。与 `PayswapIntentCheckData`
 * （check_eligibility）的分界（normative）：compile 回答「意图被编译成什么 /
 * 缺什么材料 / 为什么被拒绝」；check 回答「编译产物对连接证据的裁决」。两个面
 * 永不互换 —— compile 的 refused 永不是三码连接/模式法则，check 的
 * intent_unknown 永不是 compile 的拒绝码。
 */
export type PayswapIntentCompileData =
  | PayswapIntentCompiledData
  | PayswapIntentClarificationData
  | PayswapIntentUnknownData
  | PayswapIntentRefusedData;

/**
 * `discover_routes` 的 wire 响应 data（P5 wave E；candidates + evaluation 的
 * 联合来自 wave D1 composer + wave C1 evaluator 的 services 面类型 —— 这里是
 * wire 形状声明，非重复定义）。typed 拒绝臂 = intent_unknown（与
 * check_intent_eligibility 同法：absence is not disclosure）。
 */
export interface PayswapRouteDiscoveryData {
  kind: "routes";
  candidates: unknown[];
  evaluation: unknown;
  /**
   * P6 wave 3A —— additive multi-intent 机会发现结果（同一闭集六操作
   * `discover_routes` 上浮 —— 闭集不扩；缺席 = 未接线机会 seam，向后兼容）。
   */
  opportunities?: unknown;
}

export type PayswapRouteDiscoveryWireData = PayswapRouteDiscoveryData | PayswapIntentUnknownData;
