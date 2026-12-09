/**
 * PaySwap P8 wave I-b —— 资金移动控制面面板的页面视图模型（plugin CONTRACT
 * 「P8 wave I-b」；纯函数：工具回答 → 视图状态 → HTML）。
 *
 * 法则（normative）：
 * - **单一数据源**：页面只调 `payswap_get_control_surface`（版本化闭集工具 ——
 *   不是 `payswap_get_account_overview` 的附加臂）；CONTROL_SURFACE_TOOL_NAME /
 *   CONTROL_SURFACE_TOOL_ARGUMENTS 是页面与测试的单一事实源。
 * - **最后一跳仍过同一份 strict 法则**：工具回答先以 shared 的控制面 wire 法则
 *   （`@zcode/shared/payswap-control-surface` —— 与 broker 同一份 schema，Node-free
 *   子路径）校验；成功臂 `{kind:"control_surface", view}`、view 恰
 *   `{schemaVersion, generatedAt, workspaceId, items}`。畸形 → 整面「无法读取」，
 *   零 item、零部分渲染。
 * - **十一态逐字、九域 basis 随行**：item 的 `displayState` 原词呈现（不重排、不
 *   升级、不合并）；九个 basis 域以机器可读属性 + 本地化文本同时呈现。`submitted`
 *   永不呈现为已结算；`reconciled` 只按 `reconciliationVerdict` 区分 settled /
 *   failed；无对账证据时呈现「未报告」，永不发明结局；`consent-refused` 是显式
 *   否决态（不因任何非执行证据静默复活为 authorized）。
 * - **拒绝整体替换**：protected-data 三码 + `control_surface_scope_overflow` +
 *   broker 三码（含聚合空集 `not_connected`）都呈现为 typed 拒绝态 —— 当前视图整体
 *   替换、零 item（已渲染条目即刻消失；控制器不保留数据副本）。
 * - **零持久化**：视图模型是纯数据 —— 不写 widgetState / storage / feed；全部文本
 *   HTML 转义；零金额算术（本视图不呈现金额，只有意图标识、kind、状态与依据）。
 */

import { z } from "zod";
import {
  payswapControlSurfaceViewSchema,
  type PayswapControlSurfaceBrokerRefusalCode,
  type PayswapControlSurfaceDisplayState,
  type PayswapControlSurfaceExecutionStage,
  type PayswapControlSurfaceReconciliationVerdict,
  type PayswapControlSurfaceWireItem,
} from "@zcode/shared/payswap-control-surface";
import type { PayswapRefusalCode } from "../../contract.js";
import { escapeHtml } from "../escapeHtml.js";

/** 页面唯一的控制面工具调用（I-b 闭契约原样：零显式 ID = 聚合模式）。 */
export const CONTROL_SURFACE_TOOL_NAME = "payswap_get_control_surface";
export const CONTROL_SURFACE_TOOL_ARGUMENTS = {} as const;

/**
 * wire 拒绝码闭集 = broker 控制面拒绝码（三门原词 + 溢出）∪ broker 三码业务拒绝。
 * `control_surface_input_invalid` 永不上 wire（host 装配缺陷 → internal_error），
 * 因此不在此闭集 —— 收到它只能是畸形回答，fail-closed。
 */
const CONTROL_SURFACE_REFUSAL_CODES = [
  "protected_data_never_opted_in",
  "protected_data_opted_out",
  "protected_data_revoked",
  "control_surface_scope_overflow",
  "not_opted_in",
  "not_connected",
  "financial_mode_disabled",
] as const satisfies readonly (PayswapControlSurfaceBrokerRefusalCode | PayswapRefusalCode)[];

const refusalEnvelopeSchema = z
  .object({
    kind: z.literal("refused"),
    refusal: z
      .object({
        code: z.enum(CONTROL_SURFACE_REFUSAL_CODES),
        message: z.string().min(1),
      })
      .strict(),
  })
  .strict();

const controlSurfaceEnvelopeSchema = z
  .object({
    kind: z.literal("control_surface"),
    view: payswapControlSurfaceViewSchema,
  })
  .strict();

const bridgeFailureEnvelopeSchema = z
  .object({
    kind: z.literal("bridge_failure"),
    failure: z
      .object({ code: z.string().min(1), message: z.string(), retryable: z.boolean() })
      .strict(),
  })
  .strict();

export type ControlSurfacePanelLocale = "en" | "zh";

export type ControlSurfacePanelRefusalCode =
  | PayswapControlSurfaceBrokerRefusalCode
  | PayswapRefusalCode;

export type ControlSurfacePanelUnavailableReason =
  | "bridge_failure"
  | "tool_error"
  | "malformed"
  | "transport";

export type ControlSurfacePanelView =
  | { state: "loading" }
  | { state: "refused"; code: ControlSurfacePanelRefusalCode; message: string }
  | {
      state: "control-surface";
      schemaVersion: 1;
      generatedAt: string;
      items: readonly PayswapControlSurfaceWireItem[];
    }
  | {
      state: "unavailable";
      reason: ControlSurfacePanelUnavailableReason;
      detail: string;
    };

/**
 * MCP CallToolResult → 视图状态。永不抛出：任何不合法的回答都是 typed「无法读取」
 * 态（fail-closed —— 宁可不显示，也不显示未经法则校验的数据）。
 */
export function controlSurfaceViewFromToolResult(result: unknown): ControlSurfacePanelView {
  if (typeof result !== "object" || result === null) {
    return unavailable("malformed", "tool result is not an object");
  }
  const record = result as { isError?: unknown; content?: unknown };
  if (record.isError === true) {
    return {
      state: "unavailable",
      reason: "tool_error",
      detail: firstText(record.content) ?? "the tool returned an error without a message",
    };
  }
  const text = firstText(record.content);
  if (text === null) return unavailable("malformed", "tool result carries no text content");
  return controlSurfaceViewFromEnvelopeText(text);
}

/** 工具回答的 JSON 文本 → 视图状态（与 controlSurfaceViewFromToolResult 同法则）。 */
export function controlSurfaceViewFromEnvelopeText(text: string): ControlSurfacePanelView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unavailable("malformed", "tool answer is not JSON");
  }
  const refusal = refusalEnvelopeSchema.safeParse(parsed);
  if (refusal.success) {
    // 拒绝 = 整面拒绝态；wire 本身零 item 键 —— 视图模型也不携带任何条目。
    return {
      state: "refused",
      code: refusal.data.refusal.code,
      message: refusal.data.refusal.message,
    };
  }
  const surface = controlSurfaceEnvelopeSchema.safeParse(parsed);
  if (surface.success) {
    return {
      state: "control-surface",
      schemaVersion: surface.data.view.schemaVersion,
      generatedAt: surface.data.view.generatedAt,
      items: surface.data.view.items,
    };
  }
  const failure = bridgeFailureEnvelopeSchema.safeParse(parsed);
  if (failure.success) {
    return {
      state: "unavailable",
      reason: "bridge_failure",
      detail: `${failure.data.failure.code}: ${failure.data.failure.message}`,
    };
  }
  return unavailable("malformed", "tool answer does not satisfy the control-surface law");
}

function unavailable(
  reason: ControlSurfacePanelUnavailableReason,
  detail: string,
): ControlSurfacePanelView {
  return { state: "unavailable", reason, detail };
}

function firstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") return candidate.text;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 呈现（全部文本经 escapeHtml；十一态与九域 basis 逐字；零算术）
// ---------------------------------------------------------------------------

type Bilingual = { readonly en: string; readonly zh: string };

const COPY = {
  loading: {
    en: "Reading the money movement control surface from the host…",
    zh: "正在从宿主读取资金移动控制面……",
  },
  refresh: { en: "Refresh", zh: "刷新" },
  title: {
    en: "Money movement control surface",
    zh: "资金移动控制面",
  },
  lede: {
    en: "One row per declared intent with the host's eleven-state projection. States come from existing authorities — nothing here is re-ranked, approved, or settled.",
    zh: "每个已声明意图一行，呈现宿主给出的十一态投影。所有状态均来自既有权威 —— 本页不重排、不批准、不声明结算。",
  },
  empty: {
    en: "No declared intents in this workspace yet.",
    zh: "本工作区尚无已声明的意图。",
  },
  readAt: { en: "Read at", zh: "读取时间" },
  basisRoute: { en: "Route", zh: "路线" },
  basisRecipient: { en: "Recipient", zh: "接收方" },
  basisGrant: { en: "Grant", zh: "授权" },
  basisConsent: { en: "Consent", zh: "同意" },
  basisOffer: { en: "Offer", zh: "报价" },
  basisExecution: { en: "Execution", zh: "执行" },
  basisReconciliation: { en: "Reconciliation", zh: "对账" },
  basisRecipientRefusal: { en: "Recipient refusal", zh: "接收方拒绝" },
  present: { en: "present", zh: "存在" },
  absent: { en: "absent", zh: "缺席" },
  verified: { en: "verified", zh: "已验证" },
  notVerified: { en: "not verified", zh: "未验证" },
  outstanding: { en: "outstanding", zh: "未决" },
  refused: { en: "refused", zh: "已拒绝" },
  notOutstanding: { en: "not outstanding", zh: "无未决" },
  none: { en: "none", zh: "无" },
  notReported: { en: "not reported", zh: "未报告" },
  displayStates: {
    "candidate-route": { en: "Candidate route", zh: "候选路线" },
    "evidence-backed": { en: "Evidence backed", zh: "证据支持" },
    "offer-outstanding": { en: "Offer outstanding", zh: "报价未决" },
    "consent-outstanding": { en: "Consent outstanding", zh: "同意未决" },
    authorized: { en: "Authorized", zh: "已授权" },
    "execution-not-provisioned": {
      en: "Execution not provisioned",
      zh: "执行未配置",
    },
    submitted: { en: "Submitted", zh: "已提交" },
    "read-back-pending": { en: "Read-back pending", zh: "等待读回" },
    reconciled: { en: "Reconciled", zh: "已对账" },
    indeterminate: { en: "Indeterminate", zh: "不确定" },
    "consent-refused": { en: "Consent refused", zh: "同意被拒绝" },
  } satisfies Record<PayswapControlSurfaceDisplayState, Bilingual>,
  executionStages: {
    none: { en: "none", zh: "无" },
    "eligible-unprovisioned": { en: "eligible, not provisioned", zh: "符合资格，未配置" },
    submitted: { en: "submitted", zh: "已提交" },
    "read-back-pending": { en: "read-back pending", zh: "等待读回" },
    reconciled: { en: "reconciled", zh: "已对账" },
    indeterminate: { en: "indeterminate", zh: "不确定" },
  } satisfies Record<PayswapControlSurfaceExecutionStage, Bilingual>,
  reconciliationVerdicts: {
    settled: { en: "settled", zh: "已结算" },
    failed: { en: "failed", zh: "失败" },
  } satisfies Record<PayswapControlSurfaceReconciliationVerdict, Bilingual>,
  refusalTitle: {
    protected_data_never_opted_in: {
      en: "Protected-data consent is required",
      zh: "需要受保护数据同意",
    },
    protected_data_opted_out: {
      en: "Protected data is opted out",
      zh: "已选择退出受保护数据处理",
    },
    protected_data_revoked: {
      en: "Protected-data consent was revoked",
      zh: "受保护数据同意已撤销",
    },
    control_surface_scope_overflow: {
      en: "Too many intents to project",
      zh: "意图数量超出投影上限",
    },
    not_opted_in: {
      en: "Financial workspace is off",
      zh: "金融工作区未开启",
    },
    not_connected: {
      en: "No account or no declared intents",
      zh: "无已连接账户或无已声明意图",
    },
    financial_mode_disabled: {
      en: "Financial mode is disabled",
      zh: "金融模式已禁用",
    },
  } satisfies Record<ControlSurfacePanelRefusalCode, Bilingual>,
  refusalNote: {
    protected_data_never_opted_in: {
      en: "No financial data was read. The control surface stays unavailable until protected-data consent is granted.",
      zh: "未读取任何金融数据。在授予受保护数据同意之前，控制面不可用。",
    },
    protected_data_opted_out: {
      en: "No financial data was read. You opted out of protected-data processing for this workspace.",
      zh: "未读取任何金融数据。你已选择退出本工作区的受保护数据处理。",
    },
    protected_data_revoked: {
      en: "No financial data was read. Protected-data consent was revoked for this workspace.",
      zh: "未读取任何金融数据。本工作区的受保护数据同意已撤销。",
    },
    control_surface_scope_overflow: {
      en: "No financial data was shown. This workspace holds more intents than the control surface can project (64); narrow the projection with an explicit intentIds list.",
      zh: "未显示任何金融数据。本工作区的意图数量超过控制面投影上限（64）；请以显式 intentIds 清单收窄投影。",
    },
    not_opted_in: {
      en: "No financial data was read. Turn on the 'Financial workspace' option in the PaySwap plugin settings to enable it.",
      zh: "未读取任何金融数据。在 PaySwap 插件设置中打开「金融工作区」选项后才会读取。",
    },
    not_connected: {
      en: "No financial data was read. There is no connected provider account yet, or this workspace has no declared intents — connect an account or declare an intent first.",
      zh: "未读取任何金融数据。可能尚未连接 provider 账户，或本工作区尚无已声明的意图 —— 请先连接账户或声明意图。",
    },
    financial_mode_disabled: {
      en: "No financial data was read. Calls from this session are refused because the plugin was disabled or uninstalled.",
      zh: "未读取任何金融数据。插件已被禁用或卸载，本会话的调用被拒绝。",
    },
  } satisfies Record<ControlSurfacePanelRefusalCode, Bilingual>,
  hostSays: { en: "Host answer", zh: "宿主回答" },
  unavailableTitle: {
    en: "The control surface could not be read",
    zh: "无法读取资金移动控制面",
  },
  unavailableNote: {
    en: "No financial data is shown. Nothing was rendered from this answer — use Refresh to read again.",
    zh: "未显示任何金融数据。本次回答未渲染任何内容 —— 请点击「刷新」重试。",
  },
} as const;

const t = (copy: Bilingual, locale: ControlSurfacePanelLocale): string => copy[locale];

/** 视图状态 → 面板主体 HTML（调用方把它放进 [data-payswap-control-surface] 容器）。 */
export function renderControlSurfacePanel(
  view: ControlSurfacePanelView,
  locale: ControlSurfacePanelLocale = "en",
): string {
  const refresh =
    view.state === "loading"
      ? ""
      : `<button type="button" class="refresh" data-payswap-action="refresh">${escapeHtml(t(COPY.refresh, locale))}</button>`;
  const body =
    view.state === "control-surface" ? renderSurface(view, locale) : renderNotice(view, locale);
  return `${body}${refresh}`;
}

function renderNotice(
  view: Exclude<ControlSurfacePanelView, { state: "control-surface" }>,
  locale: ControlSurfacePanelLocale,
): string {
  if (view.state === "loading") {
    return `<p class="state" data-payswap-state="loading" role="status">${escapeHtml(t(COPY.loading, locale))}</p>`;
  }
  if (view.state === "refused") {
    // 门 / 业务拒绝 = 整面替换（调用方已用本 HTML 覆盖整个容器 —— 零 item 留存）。
    return `<div class="card" data-payswap-state="refused" data-payswap-refusal="${view.code}">
  <div class="state">${escapeHtml(t(COPY.refusalTitle[view.code], locale))}</div>
  <p>${escapeHtml(t(COPY.refusalNote[view.code], locale))}</p>
  <p class="host-says">${escapeHtml(t(COPY.hostSays, locale))}: ${escapeHtml(view.message)}</p>
</div>`;
  }
  return `<div class="card" data-payswap-state="unavailable" data-payswap-reason="${view.reason}">
  <div class="state">${escapeHtml(t(COPY.unavailableTitle, locale))}</div>
  <p>${escapeHtml(t(COPY.unavailableNote, locale))}</p>
  <p class="detail">${escapeHtml(view.detail)}</p>
</div>`;
}

function renderSurface(
  view: Extract<ControlSurfacePanelView, { state: "control-surface" }>,
  locale: ControlSurfacePanelLocale,
): string {
  const generatedAt = escapeHtml(view.generatedAt);
  const items =
    view.items.length === 0
      ? `<p class="empty">${escapeHtml(t(COPY.empty, locale))}</p>`
      : view.items.map((item) => renderItem(item, locale)).join("\n");
  return `<div class="control-surface" data-payswap-state="control-surface" data-payswap-items="${view.items.length}">
  <div class="state">${escapeHtml(t(COPY.title, locale))}</div>
  <p>${escapeHtml(t(COPY.lede, locale))}</p>
  <p class="meta">${escapeHtml(t(COPY.readAt, locale))} <time datetime="${generatedAt}">${generatedAt}</time></p>
${items}
</div>`;
}

/** Boolean → 人类可读词（不推断、不升级 —— 只把既有事实换个词）。 */
function word(
  present: boolean,
  yes: Bilingual,
  no: Bilingual,
  locale: ControlSurfacePanelLocale,
): string {
  return escapeHtml(t(present ? yes : no, locale));
}

function consentWord(
  basis: PayswapControlSurfaceWireItem["basis"],
  locale: ControlSurfacePanelLocale,
): string {
  if (basis.consentOutstanding) return escapeHtml(t(COPY.outstanding, locale));
  if (basis.consentRefused) return escapeHtml(t(COPY.refused, locale));
  return escapeHtml(t(COPY.notOutstanding, locale));
}

function renderItem(item: PayswapControlSurfaceWireItem, locale: ControlSurfacePanelLocale): string {
  const stateLabel = t(COPY.displayStates[item.displayState], locale);
  const basis = item.basis;
  const execution = t(COPY.executionStages[basis.executionStage], locale);
  const reconciliation =
    basis.reconciliationVerdict === null
      ? t(COPY.notReported, locale)
      : t(COPY.reconciliationVerdicts[basis.reconciliationVerdict], locale);
  const recipientRefusal = basis.recipientRefusalCode ?? t(COPY.none, locale);
  // 机器可读 basis 属性与可见文本同源；未知永远是未知（拒绝域缺席 = "none"）。
  const attributes = [
    `data-payswap-route="${basis.routePresent ? "present" : "absent"}"`,
    `data-payswap-recipient="${basis.recipientVerified ? "verified" : "not-verified"}"`,
    `data-payswap-grant="${basis.grantPresent ? "present" : "absent"}"`,
    `data-payswap-consent="${basis.consentOutstanding ? "outstanding" : basis.consentRefused ? "refused" : "not-outstanding"}"`,
    `data-payswap-consent-refused="${basis.consentRefused}"`,
    `data-payswap-offer="${basis.offerOutstanding ? "outstanding" : "not-outstanding"}"`,
    `data-payswap-execution="${basis.executionStage}"`,
    `data-payswap-reconciliation="${basis.reconciliationVerdict ?? "none"}"`,
    `data-payswap-recipient-refusal="${basis.recipientRefusalCode ?? "none"}"`,
  ].join(" ");
  return `<article class="cs-item" data-payswap-intent-id="${escapeHtml(item.intentId)}" data-payswap-display-state="${item.displayState}">
  <header><span class="name mono">${escapeHtml(item.intentId)}</span> <span class="badge kind">${escapeHtml(item.kind)}</span> <span class="badge display-state">${escapeHtml(stateLabel)}</span></header>
  <dl class="basis" ${attributes}>
    <dt>${escapeHtml(t(COPY.basisRoute, locale))}</dt><dd>${word(basis.routePresent, COPY.present, COPY.absent, locale)}</dd>
    <dt>${escapeHtml(t(COPY.basisRecipient, locale))}</dt><dd>${word(basis.recipientVerified, COPY.verified, COPY.notVerified, locale)}</dd>
    <dt>${escapeHtml(t(COPY.basisGrant, locale))}</dt><dd>${word(basis.grantPresent, COPY.present, COPY.absent, locale)}</dd>
    <dt>${escapeHtml(t(COPY.basisConsent, locale))}</dt><dd>${consentWord(basis, locale)}</dd>
    <dt>${escapeHtml(t(COPY.basisOffer, locale))}</dt><dd>${word(basis.offerOutstanding, COPY.outstanding, COPY.notOutstanding, locale)}</dd>
    <dt>${escapeHtml(t(COPY.basisExecution, locale))}</dt><dd>${escapeHtml(execution)}</dd>
    <dt>${escapeHtml(t(COPY.basisReconciliation, locale))}</dt><dd>${escapeHtml(reconciliation)}</dd>
    <dt>${escapeHtml(t(COPY.basisRecipientRefusal, locale))}</dt><dd>${escapeHtml(recipientRefusal)}</dd>
  </dl>
</article>`;
}
