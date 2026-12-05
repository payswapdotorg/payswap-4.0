/**
 * PaySwap P8 wave A3 —— 工作区面板的页面视图模型（纯函数：工具回答 → 视图状态 → HTML）。
 *
 * 本模块无 DOM、无 IO —— 单测直接驱动；页面胶水（main.ts）只做 connect → 调用 → 渲染。
 *
 * 法则（normative，plugin CONTRACT「P8 wave A3 —— 工作区面板数据管线」）：
 * - **单一数据源**：页面只调 `payswap_get_account_overview` 的 `workspace` 视图
 *   （WORKSPACE_TOOL_NAME / WORKSPACE_TOOL_ARGUMENTS 是页面与测试的单一事实源）。
 * - **最后一跳仍过法则**：工具回答先以 shared 的 strict 法则
 *   （`@zcode/shared/payswap-workspace-overview` —— 与 broker/reader 桥同一份 schema）
 *   校验，畸形 → 整面板「无法读取」态，零行、零部分渲染；永不复制法则。
 * - **三码业务拒绝照实呈现**：not_opted_in / not_connected / financial_mode_disabled
 *   各自的状态只能来自工具的 typed 回答 —— 状态文案永不进静态 HTML（初始态是读取中）。
 * - **呈现法则**（与工具描述同源）：行是唯一投影单元 —— 无跨连接合计、无汇率换算、
 *   无合并；金额逐字（minor-unit 整数字符串 + 原币种代码，不换算、不加符号）；
 *   `refused` / `unavailable` / `auth-failed` 类别呈现为「未读取」+ typed 码 —— 永不
 *   呈现为零或空；`expired` / `revoked` 行无数据；`capability-gap` 呈现「能力未知」，
 *   永不从数据推断；全部文本 HTML 转义。
 * - **零持久化**：视图模型是纯数据 —— 不写 widgetState / storage / feed。
 */

import { z } from "zod";
import {
  payswapConnectionStatusProjectionSchema,
  payswapWorkspaceOverviewSchema,
} from "@zcode/shared/payswap-workspace-overview";
import type {
  PayswapConnectionStatusProjection,
  PayswapWorkspaceOverviewRow,
} from "@zcode/shared/payswap-workspace-overview";
import type { PayswapRefusalCode } from "../../contract.js";
import { escapeHtml } from "../escapeHtml.js";

/** 页面唯一的工具调用（A2 闭契约原样：workspace 视图、聚合模式、零显式 ID）。 */
export const WORKSPACE_TOOL_NAME = "payswap_get_account_overview";
export const WORKSPACE_TOOL_ARGUMENTS = { workspace: {} } as const;

/** 类别清单展示上限（超出只报条数 —— 展示预算，不是数据法则；展示的每一行仍逐字）。 */
export const WORKSPACE_CATEGORY_LIST_LIMIT = 25;

const refusalEnvelopeSchema = z
  .object({
    kind: z.literal("refused"),
    refusal: z
      .object({
        code: z.enum(["not_opted_in", "not_connected", "financial_mode_disabled"]),
        message: z.string().min(1),
      })
      .strict(),
  })
  .strict();

/** workspace 视图回答的信封法则：恰 {kind, connections, workspace}（此臂永不附带 account）。 */
const overviewEnvelopeSchema = z
  .object({
    kind: z.literal("overview"),
    connections: z.array(payswapConnectionStatusProjectionSchema),
    workspace: payswapWorkspaceOverviewSchema,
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

export type WorkspacePanelLocale = "en" | "zh";

export type WorkspacePanelUnavailableReason =
  | "bridge_failure"
  | "tool_error"
  | "malformed"
  | "transport";

export type WorkspacePanelView =
  | { state: "loading" }
  | { state: "refused"; code: PayswapRefusalCode; message: string }
  | { state: "overview"; generatedAt: string; rows: readonly PayswapWorkspaceOverviewRow[] }
  | { state: "unavailable"; reason: WorkspacePanelUnavailableReason; detail: string };

export function localeFromHostContext(context: unknown): WorkspacePanelLocale {
  const locale = (context as { locale?: unknown } | null | undefined)?.locale;
  return typeof locale === "string" && locale.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/**
 * MCP CallToolResult → 视图状态。永不抛出：任何不合法的回答都是 typed「无法读取」态
 * （fail-closed —— 宁可不显示，也不显示未经法则校验或只通过一半的数据）。
 */
export function workspaceViewFromToolResult(result: unknown): WorkspacePanelView {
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
  return workspaceViewFromEnvelopeText(text);
}

/** 工具回答的 JSON 文本 → 视图状态（与 workspaceViewFromToolResult 同法则）。 */
export function workspaceViewFromEnvelopeText(text: string): WorkspacePanelView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unavailable("malformed", "tool answer is not JSON");
  }
  const refusal = refusalEnvelopeSchema.safeParse(parsed);
  if (refusal.success) {
    return {
      state: "refused",
      code: refusal.data.refusal.code,
      message: refusal.data.refusal.message,
    };
  }
  const overview = overviewEnvelopeSchema.safeParse(parsed);
  if (overview.success) {
    return {
      state: "overview",
      generatedAt: overview.data.workspace.generatedAt,
      rows: overview.data.workspace.rows,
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
  return unavailable("malformed", "tool answer does not satisfy the workspace overview law");
}

function unavailable(
  reason: WorkspacePanelUnavailableReason,
  detail: string,
): WorkspacePanelView {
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
// 呈现（全部文本经 escapeHtml；金额逐字；无合计 / 换算 / 合并）
// ---------------------------------------------------------------------------

type Bilingual = { readonly en: string; readonly zh: string };

const COPY = {
  loading: {
    en: "Reading the workspace overview from the host…",
    zh: "正在从宿主读取工作区概览……",
  },
  refresh: { en: "Refresh", zh: "刷新" },
  refusedTitle: {
    not_opted_in: { en: "Financial workspace is off", zh: "金融工作区未开启" },
    not_connected: { en: "No account connected yet", zh: "尚未连接账户" },
    financial_mode_disabled: { en: "Financial mode is disabled", zh: "金融模式已禁用" },
  } satisfies Record<PayswapRefusalCode, Bilingual>,
  refusedNote: {
    not_opted_in: {
      en: "No financial data was read. Turn on the 'Financial workspace' option in the PaySwap plugin settings to enable it.",
      zh: "未读取任何金融数据。在 PaySwap 插件设置中打开「金融工作区」选项后才会读取。",
    },
    not_connected: {
      en: "No financial data was read. Connect a provider account in the PaySwap plugin settings first.",
      zh: "未读取任何金融数据。请先在 PaySwap 插件设置中连接一个 provider 账户。",
    },
    financial_mode_disabled: {
      en: "No financial data was read. Calls from this session are refused because the plugin was disabled or uninstalled.",
      zh: "未读取任何金融数据。插件已被禁用或卸载，本会话的调用被拒绝。",
    },
  } satisfies Record<PayswapRefusalCode, Bilingual>,
  hostSays: { en: "Host answer", zh: "宿主回答" },
  unavailableTitle: { en: "The workspace overview could not be read", zh: "无法读取工作区概览" },
  unavailableNote: {
    en: "No financial data is shown. Nothing was rendered from this answer — use Refresh to read again.",
    zh: "未显示任何金融数据。本次回答未渲染任何内容 —— 请点击「刷新」重试。",
  },
  readAt: { en: "Read at", zh: "读取时间" },
  minorUnits: {
    en: "Amounts are shown verbatim in minor units with their currency code — no conversion, no totals across accounts.",
    zh: "金额按最小单位与原始币种代码逐字展示 —— 不做换算，不做跨账户合计。",
  },
  capabilityEvidence: {
    en: "Capabilities: read back from the provider (evidence-backed).",
    zh: "能力：由 provider 读回（以证据为准）。",
  },
  capabilityGap: {
    en: "Capabilities: unknown — this provider exposes no capability surface; they cannot be inferred from the data below.",
    zh: "能力：未知 —— 该 provider 未暴露能力读取面，且不能从下方数据推断。",
  },
  noDataExpired: {
    en: "No data — this connection has expired (re-authenticate it in the plugin settings).",
    zh: "无数据 —— 该连接已过期（请在插件设置中重新认证）。",
  },
  noDataRevoked: { en: "No data — this connection was revoked.", zh: "无数据 —— 该连接已被撤销。" },
  notRead: { en: "Not read", zh: "未读取" },
  notReadAuthFailed: {
    en: "the provider rejected the credentials (401)",
    zh: "provider 拒绝了凭据（401）",
  },
  notReadRefused: { en: "refused by the provider or account boundary", zh: "被 provider 或账户边界拒绝" },
  notReadUnavailable: { en: "the provider surface is unavailable", zh: "provider 读取面不可用" },
  categories: {
    balance: { en: "Balance", zh: "余额" },
    payment_objects: { en: "Payment objects", zh: "支付对象" },
    customers: { en: "Customers", zh: "客户" },
    disputes: { en: "Disputes", zh: "争议" },
  },
  available: { en: "Available", zh: "可用" },
  pending: { en: "Pending", zh: "待入账" },
  emptyOk: {
    en: "The provider returned no entries for this category.",
    zh: "provider 对该类别未返回任何条目。",
  },
  more: { en: "more not shown", zh: "条未展示" },
} as const;

const t = (copy: Bilingual, locale: WorkspacePanelLocale): string => copy[locale];

/** 视图状态 → 面板主体 HTML（调用方把它放进 [data-payswap-panel] 容器）。 */
export function renderWorkspacePanel(
  view: WorkspacePanelView,
  locale: WorkspacePanelLocale = "en",
): string {
  const refresh =
    view.state === "loading"
      ? ""
      : `<button type="button" class="refresh" data-payswap-action="refresh">${escapeHtml(t(COPY.refresh, locale))}</button>`;
  const body =
    view.state === "overview" ? renderOverview(view, locale) : renderNotice(view, locale);
  return `${body}${refresh}`;
}

function renderNotice(
  view: Exclude<WorkspacePanelView, { state: "overview" }>,
  locale: WorkspacePanelLocale,
): string {
  if (view.state === "loading") {
    return `<p class="state" data-payswap-state="loading" role="status">${escapeHtml(t(COPY.loading, locale))}</p>`;
  }
  if (view.state === "refused") {
    return `<div class="card" data-payswap-state="refused" data-payswap-refusal="${view.code}">
  <div class="state">${escapeHtml(t(COPY.refusedTitle[view.code], locale))}</div>
  <p>${escapeHtml(t(COPY.refusedNote[view.code], locale))}</p>
  <p class="host-says">${escapeHtml(t(COPY.hostSays, locale))}: ${escapeHtml(view.message)}</p>
</div>`;
  }
  return `<div class="card" data-payswap-state="unavailable" data-payswap-reason="${view.reason}">
  <div class="state">${escapeHtml(t(COPY.unavailableTitle, locale))}</div>
  <p>${escapeHtml(t(COPY.unavailableNote, locale))}</p>
  <p class="detail">${escapeHtml(view.detail)}</p>
</div>`;
}

function renderOverview(
  view: Extract<WorkspacePanelView, { state: "overview" }>,
  locale: WorkspacePanelLocale,
): string {
  const generatedAt = escapeHtml(view.generatedAt);
  const rows = view.rows.map((row) => renderRow(row, locale)).join("\n");
  return `<div class="overview" data-payswap-state="overview" data-payswap-rows="${view.rows.length}">
  <p class="meta">${escapeHtml(t(COPY.readAt, locale))} <time datetime="${generatedAt}">${generatedAt}</time></p>
  <p class="meta note">${escapeHtml(t(COPY.minorUnits, locale))}</p>
${rows}
</div>`;
}

function connectionHeader(connection: PayswapConnectionStatusProjection): string {
  return `<header><span class="name">${escapeHtml(connection.displayName)}</span> <span class="badge provider">${escapeHtml(connection.providerId)}</span> <span class="badge mode-${connection.mode}">${escapeHtml(connection.mode.toUpperCase())}</span> <span class="badge status-${connection.status}">${escapeHtml(connection.status)}</span></header>
  <div class="cid">${escapeHtml(connection.connectionId)}</div>`;
}

function renderRow(row: PayswapWorkspaceOverviewRow, locale: WorkspacePanelLocale): string {
  const connectionId = "connection" in row ? row.connection.connectionId : row.connectionId;
  const open = `<article class="row" data-payswap-row-outcome="${row.outcome}" data-payswap-connection-id="${escapeHtml(connectionId)}">`;
  const notRead = (reason: string): string =>
    `<p class="not-read" data-payswap-not-read="row">${escapeHtml(t(COPY.notRead, locale))} — ${escapeHtml(reason)}</p>`;
  switch (row.outcome) {
    case "detail":
      return `${open}
  ${connectionHeader(row.connection)}
  <p class="capability">${escapeHtml(t(row.capability.kind === "evidence" ? COPY.capabilityEvidence : COPY.capabilityGap, locale))}</p>
${renderCategories(row.data, locale)}
</article>`;
    case "expired":
      return `${open}
  ${connectionHeader(row.connection)}
  <p class="no-data">${escapeHtml(t(COPY.noDataExpired, locale))}</p>
</article>`;
    case "revoked":
      return `${open}
  ${connectionHeader(row.connection)}
  <p class="no-data">${escapeHtml(t(COPY.noDataRevoked, locale))}</p>
</article>`;
    case "refused":
      return `${open}
  <header><span class="name mono">${escapeHtml(row.connectionId)}</span></header>
  ${notRead(`${t(COPY.notReadRefused, locale)} (${row.refusal.code}: ${row.refusal.message})`)}
</article>`;
    default:
      return `${open}
  <header><span class="name mono">${escapeHtml(row.connectionId)}</span></header>
  ${notRead(`${row.code}: ${row.message}`)}
</article>`;
  }
}

const CATEGORY_ORDER = ["balance", "payment_objects", "customers", "disputes"] as const;
type Category = (typeof CATEGORY_ORDER)[number];

/** 类别结局的页面侧投影（wire 已过法则；此处只是把判别式读到可判别类型上）。 */
type CategoryResult =
  | { status: "ok"; data: unknown }
  | { status: "auth-failed"; detail: string }
  | { status: "refused"; refusal: { code: string; message: string } }
  | { status: "unavailable"; detail: string };

function renderCategories(data: Record<Category, unknown>, locale: WorkspacePanelLocale): string {
  return CATEGORY_ORDER.map((category) => renderCategory(category, data[category] as CategoryResult, locale)).join(
    "\n",
  );
}

function renderCategory(
  category: Category,
  result: CategoryResult,
  locale: WorkspacePanelLocale,
): string {
  const open = `<section class="category" data-payswap-category="${category}" data-payswap-category-status="${result.status}">
  <h3>${escapeHtml(t(COPY.categories[category], locale))}</h3>`;
  if (result.status === "auth-failed") {
    return `${open}
  <p class="not-read" data-payswap-not-read="category">${escapeHtml(t(COPY.notRead, locale))} — ${escapeHtml(t(COPY.notReadAuthFailed, locale))}</p>
</section>`;
  }
  if (result.status === "refused") {
    return `${open}
  <p class="not-read" data-payswap-not-read="category">${escapeHtml(t(COPY.notRead, locale))} — ${escapeHtml(t(COPY.notReadRefused, locale))} (${escapeHtml(result.refusal.code)}: ${escapeHtml(result.refusal.message)})</p>
</section>`;
  }
  if (result.status === "unavailable") {
    return `${open}
  <p class="not-read" data-payswap-not-read="category">${escapeHtml(t(COPY.notRead, locale))} — ${escapeHtml(t(COPY.notReadUnavailable, locale))} (${escapeHtml(result.detail)})</p>
</section>`;
  }
  if (category === "balance") {
    const balance = result.data as { available: readonly AmountEntry[]; pending: readonly AmountEntry[] };
    if (balance.available.length === 0 && balance.pending.length === 0) {
      return `${open}
  <p class="empty">${escapeHtml(t(COPY.emptyOk, locale))}</p>
</section>`;
    }
    return `${open}
  <dl>
    <dt>${escapeHtml(t(COPY.available, locale))}</dt>
    <dd>${balance.available.map(amountCell).join(" ")}</dd>
    <dt>${escapeHtml(t(COPY.pending, locale))}</dt>
    <dd>${balance.pending.map(amountCell).join(" ")}</dd>
  </dl>
</section>`;
  }
  const items = result.data as readonly unknown[];
  if (items.length === 0) {
    return `${open}
  <p class="empty">${escapeHtml(t(COPY.emptyOk, locale))}</p>
</section>`;
  }
  const shown = items.slice(0, WORKSPACE_CATEGORY_LIST_LIMIT);
  const hidden = items.length - shown.length;
  const more =
    hidden > 0 ? `\n  <p class="more">${hidden} ${escapeHtml(t(COPY.more, locale))}</p>` : "";
  return `${open}
  ${renderList(category, shown)}${more}
</section>`;
}

type AmountEntry = { amount: string; currency: string };

/** 金额逐字：minor-unit 整数字符串 + 原币种代码（不换算、不加符号、不做任何算术）。 */
function amountCell(entry: AmountEntry): string {
  return `<span class="amount" data-amount="${escapeHtml(entry.amount)}" data-currency="${escapeHtml(entry.currency)}">${escapeHtml(entry.amount)} ${escapeHtml(entry.currency)}</span>`;
}

type ListItem = {
  id?: string;
  amount?: string;
  currency?: string;
  status?: string;
  reason?: string | null;
  created?: number;
  description?: string | null;
};

function cell(value: unknown): string {
  return `<td>${escapeHtml(value === null || value === undefined ? "" : String(value))}</td>`;
}

function createdCell(value: number | undefined): string {
  return cell(value === undefined ? "" : new Date(value * 1000).toISOString());
}

function renderList(category: Exclude<Category, "balance">, items: readonly unknown[]): string {
  const head = {
    payment_objects: ["ID", "Amount", "Status", "Created", "Description"],
    customers: ["ID", "Created", "Description"],
    disputes: ["ID", "Amount", "Status", "Reason", "Created"],
  }[category];
  const body = items
    .map((item) => {
      const record = item as ListItem;
      const amount =
        record.amount !== undefined && record.currency !== undefined
          ? `<td>${amountCell({ amount: record.amount, currency: record.currency })}</td>`
          : cell("");
      if (category === "customers") {
        return `<tr>${cell(record.id)}${createdCell(record.created)}${cell(record.description)}</tr>`;
      }
      if (category === "disputes") {
        return `<tr>${cell(record.id)}${amount}${cell(record.status)}${cell(record.reason)}${createdCell(record.created)}</tr>`;
      }
      return `<tr>${cell(record.id)}${amount}${cell(record.status)}${createdCell(record.created)}${cell(record.description)}</tr>`;
    })
    .join("\n    ");
  return `<table>
    <thead><tr>${head.map((label) => `<th>${label}</th>`).join("")}</tr></thead>
    <tbody>
    ${body}
    </tbody>
  </table>`;
}
