/**
 * PaySwap P8 Windows TL handoff 2026-12-23 §2 —— 支付请求横幅的**商家防错**呈现法则
 * （J-MVP-3 横幅的呈现半；状态、金额与支付 URL 仍只来自 main）。
 *
 * 缺陷根因（受审版本 e24461df 的 PayswapCustomerActionHost）：
 * 1. **链接结果被丢弃**：Copy/Open 以 `void onCopy(...)` 调用，而 main 的拒绝以 `{ok:false}`
 *    解析（不抛出）、缺桥时渲染层回落 `{ok:false}` —— 成功与失败都没有任何反馈。商家在
 *    复制失败后会误把剪贴板里的**旧链接**发给客户。
 * 2. **过期只禁用按钮**：正文恒为「客户可立即付款」，且从不展示过期时刻。
 * 3. **等额请求不可区分**：卡面只有状态 + 金额；payload 已带 createdAt/settledAt 却从未渲染。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **链接结果只认 typed ok**：仅 `ok === true` 记成功；其余（ok:false、畸形、缺桥）一律记
 *    失败 —— 「已复制」只在 main 同步写入剪贴板并应答 ok 之后出现。
 * 2. **过期即改口**：过期卡面的标题/正文声明客户已无法凭此链接付款；Open/Copy 禁用，
 *    Check payment 始终可用（过期前完成的付款仍可被确认）。时效判定与 main 点击时刻复核
 *    同式：`now >= expiresAt` 或时效不可解析 = 过期（fail-closed）。
 * 3. **等额可区分**：卡面带稳定非敏感引用（actionId 首组 8 位十六进制 —— 同一请求在
 *    等待 → 已付之间不变）+ 请求时间 +（paid）支付确认时间。收据半在链接从未入册时以
 *    settledAt 充当 createdAt（请求时间未知）—— 此时省略请求时间，绝不虚构。
 * 4. **陈旧成功不外发**：链接过期后撤回「已复制」提示（它邀请商家立即发送）；失败提示保留。
 */

import type { PayswapCustomerActionCardPayload } from "@zcode/shared/payswap-customer-action-desktop";

/** 支付链接时效投影（仅 awaiting_payment 有支付链接）。 */
export type PayswapCustomerActionExpiry =
  | { readonly kind: "expired"; readonly at: string }
  | { readonly kind: "active"; readonly at: string }
  | { readonly kind: "unknown" };

/** 商家点击 Open/Copy 后的呈现态（idle = 尚无结果）。 */
export type PayswapCustomerActionLinkFeedback = "copied" | "copy_failed" | "open_failed";

/** 横幅 view model —— 组件只做绑定，全部取舍在此纯函数内。 */
export interface PayswapCustomerActionBannerView {
  readonly titleKey: string;
  readonly bodyKey: string;
  /** 稳定非敏感引用（actionId 首组）。 */
  readonly reference: string;
  /** 请求时间（已格式化）；收据半请求时间未知时缺省。 */
  readonly requestedAt?: string;
  /** 支付确认时间（已格式化）；仅 paid。 */
  readonly paidAt?: string;
  /** 时效行：active = 将于 {time} 过期，expired = 已于 {time} 过期；时效未知时缺省。 */
  readonly expiry?: { readonly key: string; readonly value: string };
  /** 控件可用性 —— check 仅 awaiting_payment 为 true；copy/open 另需链接未过期。 */
  readonly controls: { readonly copy: boolean; readonly open: boolean; readonly check: boolean };
}

/** Open/Copy 结果提示（i18n key + 语气；positive = 已确认，danger = 未完成、需商家知晓）。 */
export interface PayswapCustomerActionLinkNotice {
  readonly i18nKey: string;
  readonly tone: "positive" | "danger";
}

const TITLE_KEYS = {
  awaiting: "payswap.customerAction.awaitingTitle",
  expired: "payswap.customerAction.expiredTitle",
  underReview: "payswap.customerAction.underReviewTitle",
  paid: "payswap.customerAction.paidTitle",
} as const;

const BODY_KEYS = {
  awaiting: "payswap.customerAction.awaitingBody",
  expired: "payswap.customerAction.expiredBody",
  underReview: "payswap.customerAction.underReviewBody",
  paid: "payswap.customerAction.paidBody",
} as const;

const EXPIRY_KEYS = {
  active: "payswap.customerAction.expiresAt",
  expired: "payswap.customerAction.expiredAt",
} as const;

const NOTICE_KEYS = {
  copied: "payswap.customerAction.linkCopied",
  copy_failed: "payswap.customerAction.linkCopyFailed",
  open_failed: "payswap.customerAction.linkOpenFailed",
} as const satisfies Record<PayswapCustomerActionLinkFeedback, string>;

/** 本模块可能产出的全部 i18n key（双语在场性由测试逐枚断言）。 */
export const PAYSWAP_CUSTOMER_ACTION_BANNER_I18N_KEYS = [
  ...Object.values(TITLE_KEYS),
  ...Object.values(BODY_KEYS),
  ...Object.values(EXPIRY_KEYS),
  ...Object.values(NOTICE_KEYS),
  "payswap.customerAction.reference",
  "payswap.customerAction.requestedAt",
  "payswap.customerAction.paidAt",
] as const;

const formatTimeLocal = (iso: string): string => new Date(iso).toLocaleString();

/** 支付链接时效（与 main 点击时刻复核同式；不可解析 = 过期，fail-closed）。 */
export function resolvePayswapCustomerActionExpiry(
  payload: Pick<PayswapCustomerActionCardPayload, "status" | "expiresAt">,
  nowMs: number,
): PayswapCustomerActionExpiry {
  const { expiresAt } = payload;
  if (payload.status !== "awaiting_payment" || expiresAt === undefined) return { kind: "unknown" };
  const expiresAtMs = Date.parse(expiresAt);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs
    ? { kind: "expired", at: expiresAt }
    : { kind: "active", at: expiresAt };
}

/** Open/Copy 的 bridge 结果裁决：仅 typed `ok === true` 记成功，其余一律记失败。 */
export function payswapCustomerActionLinkSucceeded(result: unknown): boolean {
  return !!result && typeof result === "object" && "ok" in result && result.ok === true;
}

/** 稳定非敏感引用：actionId 首组 8 位十六进制（大写）。不含 provider id、URL 或凭据。 */
export function payswapCustomerActionReference(actionId: string): string {
  return actionId.slice(0, 8).toUpperCase();
}

export function presentPayswapCustomerActionBanner(
  payload: PayswapCustomerActionCardPayload,
  nowMs: number,
  options: { readonly formatTime?: (iso: string) => string } = {},
): PayswapCustomerActionBannerView {
  const formatTime = options.formatTime ?? formatTimeLocal;
  const expiry = resolvePayswapCustomerActionExpiry(payload, nowMs);
  // 支付链接只属于等待态；过期另算（与 main 点击时刻复核同向）。
  const awaiting = payload.status === "awaiting_payment";
  const linkUsable = awaiting && expiry.kind !== "expired";
  const heading =
    expiry.kind === "expired" ? "expired"
    : payload.status === "paid" ? "paid"
    : payload.status === "under_review" ? "underReview"
    : "awaiting";
  return {
    titleKey: TITLE_KEYS[heading],
    bodyKey: BODY_KEYS[heading],
    reference: payswapCustomerActionReference(payload.actionId),
    // 法则 3：收据半以 settledAt 充当 createdAt = 请求时间未知 → 省略，不虚构。
    ...(payload.status === "paid" && payload.createdAt === payload.settledAt
      ? {}
      : { requestedAt: formatTime(payload.createdAt) }),
    ...(payload.settledAt !== undefined ? { paidAt: formatTime(payload.settledAt) } : {}),
    ...(expiry.kind === "unknown"
      ? {}
      : { expiry: { key: EXPIRY_KEYS[expiry.kind], value: formatTime(expiry.at) } }),
    controls: { copy: linkUsable, open: linkUsable, check: awaiting },
  };
}

/** Open/Copy 结果提示；无支付入口的状态（paid / under_review）没有链接可谈。 */
export function presentPayswapCustomerActionLinkNotice(
  feedback: PayswapCustomerActionLinkFeedback | "idle",
  view: PayswapCustomerActionBannerView,
): PayswapCustomerActionLinkNotice | null {
  if (!view.controls.check || feedback === "idle") return null;
  if (feedback === "copied") {
    // 法则 4：链接已过期 → 撤回「已复制」（它邀请商家立即发送）。
    return view.controls.copy ? { i18nKey: NOTICE_KEYS.copied, tone: "positive" } : null;
  }
  return { i18nKey: NOTICE_KEYS[feedback], tone: "danger" };
}
