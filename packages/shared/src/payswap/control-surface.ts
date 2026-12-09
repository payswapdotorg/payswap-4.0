/**
 * PaySwap P8 wave I-b —— 统一资金移动控制面的版本化闭契约 wire 形状（shared
 * CONTRACT「P8 wave I-b」+「P8 wave I-b-1」；v1）。
 *
 * 法则（normative）：
 * - **闭集单一事实源**：十一态显示词汇 / executionStage / consent.state /
 *   reconciliation.verdict / recipientRefusalCode 闭集自 services
 *   `durableStateControlSurface.ts` 迁入本模块（I-a 常量单一事实源迁入 —— services
 *   反向 import re-export，永不手写复本 —— P5 wave W 缺陷 7 的漂移教训）。
 * - **params 输入法则**：`payswapControlSurfaceParamsSchema` 恰
 *   `{ intentIds?: string[] }`、`.strict()` —— params 里任何 principal / workspace /
 *   scope / grant / consent / offer / execution / snapshot 键都是未知键 → 结构性拒绝
 *  （模型永不自定访问范围、永不供权威快照 —— 供图义务在 host）。`intentIds` 每项非空
 *   字符串、清单 ≤ 64、重复即拒绝（歧义输入拒绝而非静默去重）；缺席 = 聚合模式。
 * - **输出法则（no-secrets 投影）**：view 恰 `{ schemaVersion, generatedAt,
 *   workspaceId, items }`，每 item 恰 `{ intentId, kind, displayState, basis }`（九域）；
 *   wire 永不携带 `principalId`、grant 原文绑定元组、凭据材料、内部 registry revision；
 *   `offerOutstanding` 只投影布尔。无跨 intent 合计、无金额数学、无排序承诺。
 * - **演化政策**：view 根 `schemaVersion` 只在物质变更时递增，additive 可选键保持 v1
 *   且 strict schema 拒收旧消费方未知键 —— 消费方必须升级，无静默兼容。
 * - **Node-free**：本模块的法则闭包（zod + parties.ts iso schema）可被浏览器页面直接
 *   打包（`@zcode/shared/payswap-control-surface` 子路径）—— 面板在最后一跳以同一份
 *   strict 法则校验工具回答后才渲染（永不复制法则）。桶入口 `@zcode/shared/payswap`
 *   含 Node 模块，页面不可打包。
 */

import { z } from "zod";
import { payswapIsoDateTimeSchema } from "./parties.js";

// ---------------------------------------------------------------------------
// 闭集词汇（I-a 单一事实源迁入 —— services 反向 import re-export，永不手写复本）
// ---------------------------------------------------------------------------

/** 十一态闭集显示词汇（handoff §8 表原词 + I-a 更正 consent-refused 否决态）。 */
export const CONTROL_SURFACE_DISPLAY_STATES = [
  "candidate-route",
  "evidence-backed",
  "offer-outstanding",
  "consent-outstanding",
  "authorized",
  "execution-not-provisioned",
  "submitted",
  "read-back-pending",
  "reconciled",
  "indeterminate",
  // I-a 更正新增（handoff §2.1）：十态词汇无法诚实传达拒绝，显式否决态先于 UI 暴露。
  "consent-refused",
] as const;

export type PayswapControlSurfaceDisplayState = (typeof CONTROL_SURFACE_DISPLAY_STATES)[number];

/** executionStage 闭集（basis 面 —— none = 执行权威快照缺席）。 */
export const CONTROL_SURFACE_EXECUTION_STAGES = [
  "none",
  "eligible-unprovisioned",
  "submitted",
  "read-back-pending",
  "reconciled",
  "indeterminate",
] as const;

export type PayswapControlSurfaceExecutionStage = (typeof CONTROL_SURFACE_EXECUTION_STAGES)[number];

/** consent.state 闭集（快照域 —— 枚举外 = control_surface_input_invalid）。 */
export const CONTROL_SURFACE_CONSENT_STATES = ["outstanding", "granted", "refused"] as const;

export type PayswapControlSurfaceConsentState = (typeof CONTROL_SURFACE_CONSENT_STATES)[number];

/** reconciliation.verdict 闭集（D2 对账权威词汇 —— settled/failed 皆权威结局）。 */
export const CONTROL_SURFACE_RECONCILIATION_VERDICTS = ["settled", "failed"] as const;

export type PayswapControlSurfaceReconciliationVerdict =
  (typeof CONTROL_SURFACE_RECONCILIATION_VERDICTS)[number];

/** recipientRefusalCode 闭集（I-a 更正 —— resolveRecipientRecord refused code 原词直载 basis）。 */
export const CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES = [
  "recipient_absent",
  "recipient_unverified",
  "recipient_revoked",
  "recipient_pseudo_ref_refused",
  "recipient_input_invalid",
  "recipient_unreadable",
] as const;

export type PayswapControlSurfaceRecipientRefusalCode =
  (typeof CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES)[number];

// ---------------------------------------------------------------------------
// 版本化闭契约常量（P8 wave I-b）
// ---------------------------------------------------------------------------

export const PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION = 1;

/**
 * 显式 intentIds 清单上限（= 聚合溢出阈值）：权威聚合候选数超过本值 → typed
 * `control_surface_scope_overflow`（指示显式收窄，永不静默截断 —— 截断是不可见的
 * 金钱显示丢失）。取 64：单面板可读上界 + 单次投影的有界读。
 */
export const PAYSWAP_CONTROL_SURFACE_MAX_INTENTS = 64;

// ---------------------------------------------------------------------------
// 输入法则（单一事实源 —— broker op params 与 reader 桥请求共用同一 schema，永不复制）
// ---------------------------------------------------------------------------

/** 显式 ID 清单法则：非空清单（缺席 = 聚合模式）、每项非空、≤ 上限、无重复。 */
export const payswapControlSurfaceIntentIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(PAYSWAP_CONTROL_SURFACE_MAX_INTENTS)
  .refine((intentIds) => new Set(intentIds).size === intentIds.length, {
    message: "intentIds must not contain duplicates",
  });

/**
 * `get_control_surface` / `control_surface`（桥）params：恰 `{ intentIds?: string[] }`
 * —— 未知键即结构性拒绝（strict）。**params 里任何 principal / workspace / scope /
 * grant / consent / offer / execution / snapshot 键都是未知键**（strict schema 的
 * 结构性保证 —— 模型永不自定访问范围、永不供权威快照；供图义务在 host）。
 */
export const payswapControlSurfaceParamsSchema = z
  .object({
    intentIds: payswapControlSurfaceIntentIdsSchema
      .optional()
      .describe(
        "Explicit intent ids to narrow the projection to (1-64, no duplicates). " +
          "Omit to project every durable intent in the resolved scope.",
      ),
  })
  .strict();

// ---------------------------------------------------------------------------
// 输出法则（strict wire view —— 单一事实源；no-secrets 投影原样）
// ---------------------------------------------------------------------------

/** basis 九域（I-a 更正 +2 域 —— 机器可读 why；词表闭集逐域校验）。 */
export const payswapControlSurfaceBasisSchema = z
  .object({
    routePresent: z.boolean(),
    recipientVerified: z.boolean(),
    grantPresent: z.boolean(),
    consentOutstanding: z.boolean(),
    consentRefused: z.boolean(),
    offerOutstanding: z.boolean(),
    executionStage: z.enum(CONTROL_SURFACE_EXECUTION_STAGES),
    reconciliationVerdict: z.enum(CONTROL_SURFACE_RECONCILIATION_VERDICTS).nullable(),
    recipientRefusalCode: z.enum(CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES).nullable(),
  })
  .strict();

export const payswapControlSurfaceItemSchema = z
  .object({
    intentId: z.string().min(1),
    kind: z.string().min(1),
    displayState: z.enum(CONTROL_SURFACE_DISPLAY_STATES),
    basis: payswapControlSurfaceBasisSchema,
  })
  .strict();

export type PayswapControlSurfaceWireItem = z.infer<typeof payswapControlSurfaceItemSchema>;

/** 控制面 wire view（v1 —— 根恰四键；永不携带 principalId / grant 原文 / revision）。 */
export const payswapControlSurfaceViewSchema = z
  .object({
    schemaVersion: z.literal(PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION),
    generatedAt: payswapIsoDateTimeSchema,
    workspaceId: z.string().min(1),
    items: z.array(payswapControlSurfaceItemSchema).max(PAYSWAP_CONTROL_SURFACE_MAX_INTENTS),
  })
  .strict();

export type PayswapControlSurfaceWireView = z.infer<typeof payswapControlSurfaceViewSchema>;

// ---------------------------------------------------------------------------
// reader 桥 value（P8 wave I-b-1 face 契约 —— wave I-a assemble 结果 wire 形状；
// 两端口各校一次。ok 臂携带 principalId = 桌面内部属主面的诚实投影；broker wire
// view 永不携带 —— no-secrets 分界面在本 schema 的 ok/refused 两臂上钉死）
// ---------------------------------------------------------------------------

/** 桥 value refused 臂码闭集：三门原词 + 溢出码 + 装配输入无效（typed 权威答案）。 */
export const PAYSWAP_CONTROL_SURFACE_ASSEMBLE_REFUSAL_CODES = [
  "protected_data_never_opted_in",
  "protected_data_opted_out",
  "protected_data_revoked",
  "control_surface_scope_overflow",
  "control_surface_input_invalid",
] as const;

export type PayswapControlSurfaceAssembleRefusalCode =
  (typeof PAYSWAP_CONTROL_SURFACE_ASSEMBLE_REFUSAL_CODES)[number];

export const payswapControlSurfaceAssembleResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      surface: z
        .object({
          workspaceId: z.string().min(1),
          principalId: z.string().min(1),
          generatedAt: payswapIsoDateTimeSchema,
          items: z.array(payswapControlSurfaceItemSchema).max(PAYSWAP_CONTROL_SURFACE_MAX_INTENTS),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal("refused"),
      code: z.enum(PAYSWAP_CONTROL_SURFACE_ASSEMBLE_REFUSAL_CODES),
    })
    .strict(),
]);

export type PayswapControlSurfaceAssembleResultWire = z.infer<
  typeof payswapControlSurfaceAssembleResultSchema
>;

// ---------------------------------------------------------------------------
// broker 拒绝码闭集 + 单一消息源（P8 wave I-b —— 业务拒绝骑
// `{kind:"refused", refusal:{code,message}}`；input_invalid 是 host 装配缺陷的
// typed 内部信号，永不上 wire —— 对外 = internal_error）
// ---------------------------------------------------------------------------

export type PayswapControlSurfaceBrokerRefusalCode =
  | "protected_data_never_opted_in"
  | "protected_data_opted_out"
  | "protected_data_revoked"
  | "control_surface_scope_overflow";

/** broker 拒绝消息单一事实源（三门原词透传 + 溢出码指示显式收窄）。 */
export const PAYSWAP_CONTROL_SURFACE_REFUSAL_MESSAGES: Record<
  PayswapControlSurfaceBrokerRefusalCode,
  string
> = {
  protected_data_never_opted_in:
    "The control surface is protected data for this workspace and the operator has not opted in yet.",
  protected_data_opted_out:
    "The control surface is protected data for this workspace and the operator opted out; rendered data was invalidated.",
  protected_data_revoked:
    "The control surface is protected data for this workspace and access was revoked; rendered data was invalidated.",
  control_surface_scope_overflow:
    "The resolved scope holds more intents than the control surface can project (64). Pass an explicit intentIds list to narrow the projection.",
};

// ---------------------------------------------------------------------------
// dispatch seam 结果（host 组装面 → broker dispatch 的 typed 联合；桥接失败与
// 业务拒绝永不混淆 —— §6.2 原样）
// ---------------------------------------------------------------------------

export type PayswapControlSurfaceReadOutcome =
  | { readonly kind: "surface"; readonly view: PayswapControlSurfaceWireView }
  | { readonly kind: "refused"; readonly code: PayswapControlSurfaceBrokerRefusalCode };
