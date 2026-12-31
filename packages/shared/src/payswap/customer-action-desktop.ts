/**
 * PaySwap **J-MVP-3**（Fix D/E —— customer 动作的受信桌面投影通道）。
 *
 * 缺陷根因（trace GAP 2/3）：checkout 动作（hosted payment link）被持久化进 durable
 * 表（J-FIX-19d）之后没有任何受信 UI 呈现它 —— 客户拿不到链接；重启后也没有任何
 * 路径把「仍在等待支付」的会话重新呈现，或把已确认的支付呈现为收据。同时资金纪律
 * 原样：**支付 URL 绝不进 agent/模型面**（customer-next-action 的零凭据纪律）——
 * 链接只经 host → renderer 的结构化 IPC 投影（与 Class-B 授权卡同模式，内容
 * origin = host）。
 *
 * 法则（normative）：
 * 1. **单一校验点**：卡片 payload 由 host 从 durable 动作记录构造（本模块纯函数）
 *    —— URL 的 https + 允许表校验复用 customer-next-action 的允许表
 *    （`payswapCustomerActionHostAllowed`）；任何校验拒绝 = 不推送（fail-closed，
 *    绝不呈现未校验 URL）。
 * 2. **两态投影**：`awaiting_payment`（动作在册、结算未证实）与 `paid`（权威对账
 *    settled）。重定向/截图/panel 状态永不升级状态 —— 升级只来自对账裁决。
 * 3. **open/copy 通道同样校验**：renderer 请求打开/复制链接时，main 侧对 URL 重新
 *    走 https + 允许表裁决（renderer 输入永不信任）。
 */

import { z } from "zod";
import { payswapIsoDateTimeSchema, payswapMoneySchema } from "./parties.js";
import { payswapCustomerActionHostAllowed } from "./customer-next-action.js";
import { payswapProviderIdSchema } from "./operation-contract.js";
import {
  PAYSWAP_OPERATION_ENVIRONMENTS,
  PAYSWAP_PSP_PROVIDERS,
  type PayswapOperationEnvironment,
} from "./operation-ids.js";
import { isPayswapProviderId, parsePayswapProviderId } from "./provider-identity.js";

/** main → renderer 的结构化推送通道（与 Class-B 卡面通道同模式）。 */
export const PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHANNEL = "payswap:customer-action" as const;

/** renderer → main：请求系统浏览器打开 checkout 链接（main 侧重新校验）。 */
export const PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL =
  "payswap:customer-action:open" as const;

/** renderer → main：请求把 checkout 链接写入剪贴板（main 侧重新校验）。 */
export const PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL =
  "payswap:customer-action:copy" as const;

/** J-MVP-14：renderer 挂载时的**拉取**通道（main 现算同一次启动投影 —— 挂载竞态下推送不再丢）。 */
export const PAYSWAP_DESKTOP_CUSTOMER_ACTION_LIST_CHANNEL =
  "payswap:customer-action:list" as const;

/** handoff 2026-12-21 §2C：renderer → main 的显式支付查询通道（受信 host 内按幂等键
 *  作用域对账 —— 单飞收敛、零 provider 写；属主三检与 open/copy 同一法则）。 */
export const PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL =
  "payswap:customer-action:check" as const;

// J-MVP-15：under_review = 资金事实与批准错位（settled + contradiction —— 金额/币种
// 与批准不符）。收据扣发，操作员复核后才定性；卡面展示**观察到的**金额。
export type PayswapCustomerActionCardStatus = "awaiting_payment" | "paid" | "under_review";

export const payswapCustomerActionCardPayloadSchema = z
  .object({
    actionId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    status: z.enum(["awaiting_payment", "paid", "under_review"]),
    provider: payswapProviderIdSchema,
    environment: z.enum(PAYSWAP_OPERATION_ENVIRONMENTS),
    /** 结算金额/币种（awaiting = 请求金额；paid = 请求金额 —— 金额对账在证据层）。 */
    amount: payswapMoneySchema,
    /** 已验证的 checkout URL（构造半重新走允许表 —— renderer 永不自解析）。
     *  收据面（paid without stored action）没有支付入口 —— 缺席。 */
    openUrl: z.string().min(12).max(2048).optional(),
    destination: z
      .object({ scheme: z.literal("https"), host: z.string().min(1).max(253) })
      .strict()
      .optional(),
    /** Session 过期时刻（handoff 2026-12-21 §2C：Open/Copy 按它在 renderer 禁用、
     *  main 在点击时刻复核 —— renderer 的禁用按钮从来不是权威）。 */
    expiresAt: payswapIsoDateTimeSchema.optional(),
    createdAt: payswapIsoDateTimeSchema,
    settledAt: payswapIsoDateTimeSchema.optional(),
  })
  .strict();
export type PayswapCustomerActionCardPayload = z.infer<
  typeof payswapCustomerActionCardPayloadSchema
>;

export type PayswapCustomerActionDesktopEvent =
  | { readonly kind: "payswap-customer-actions-changed" }
  | { readonly kind: "payswap-customer-action-issued"; readonly payload: PayswapCustomerActionCardPayload }
  | { readonly kind: "payswap-customer-action-closed"; readonly actionId: string };

export type PayswapCustomerActionCardBuild =
  | { readonly ok: true; readonly payload: PayswapCustomerActionCardPayload }
  | { readonly ok: false; readonly code: "customer_action_input_invalid" | "customer_action_url_not_allowed" };

/**
 * 卡片 payload 的构造半（单一校验点）：durable 动作记录 + 投影状态 → 受信卡片
 * payload。URL 校验 = 解析 + https + 允许表（与 validate 半同一张表）；任何拒绝
 * = 不推送。
 */
export function buildPayswapCustomerActionCardPayload(input: {
  readonly reviewedCheckoutOrigin?: string;
  readonly action: {
    readonly kind: string;
    readonly provider: string;
    readonly environment: string;
    readonly url: string;
    readonly destination: { readonly scheme: string; readonly host: string };
    readonly operationRef: { readonly idempotencyKey: string };
    readonly actionId: string;
    readonly createdAt: string;
    readonly expiresAt?: string;
  };
  readonly status: PayswapCustomerActionCardStatus;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly settledAt?: string;
}): PayswapCustomerActionCardBuild {
  if (input.action.kind !== "provider_checkout") {
    return { ok: false, code: "customer_action_input_invalid" };
  }
  // provider id 先过身份法则（内置三家或命名空间 id）；命名空间 id 在官方允许表里没有
  // 表项 —— 其 checkout 动作在 release policy 提供批准目的地之前一律不投影。
  const identity = parsePayswapProviderId(input.action.provider);
  if (identity === null) {
    return { ok: false, code: "customer_action_input_invalid" };
  }
  const provider = identity.providerId;
  const environment = input.action.environment as PayswapOperationEnvironment;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.action.url);
  } catch {
    return { ok: false, code: "customer_action_url_not_allowed" };
  }
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username || parsedUrl.password || parsedUrl.port ||
    !payswapCustomerActionHostAllowed(provider, environment, parsedUrl.host, input.reviewedCheckoutOrigin)
  ) {
    return { ok: false, code: "customer_action_url_not_allowed" };
  }
  const parsed = payswapCustomerActionCardPayloadSchema.safeParse({
    actionId: input.action.actionId,
    status: input.status,
    provider: input.action.provider,
    environment: input.action.environment,
    amount: input.amount,
    openUrl: input.action.url,
    destination: { scheme: "https", host: parsedUrl.host },
    ...(input.action.expiresAt !== undefined ? { expiresAt: input.action.expiresAt } : {}),
    createdAt: input.action.createdAt,
    ...(input.status === "paid" && input.settledAt !== undefined ? { settledAt: input.settledAt } : {}),
  });
  if (!parsed.success) {
    return { ok: false, code: "customer_action_input_invalid" };
  }
  return { ok: true, payload: parsed.data };
}

/**
 * P8 Windows TL handoff 2026-12-21 §2B —— **收据面**构造半：paid 收据独立于动作
 * 存储（链接从未入册 —— sink 故障 / 创建应答缺 URL）也能从 owned plan + 已验证的
 * durable 裁决渲染。收据**不携带** openUrl/destination（重定向本身证明不了任何事；
 * 未验证的动作面绝不借收据复活）。单一校验点：同一 schema、同一 provider/environment
 * 闭集。
 */
export function buildPayswapCustomerActionReceiptPayload(input: {
  readonly provider: string;
  readonly environment: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly settledAt: string;
  /** host 铸造的稳定收据标识（uuid 形状 —— 由幂等键确定性派生，重启不漂移）。 */
  readonly receiptId: string;
  readonly createdAt: string;
}): PayswapCustomerActionCardBuild {
  const provider = input.provider;
  const environment = input.environment as PayswapOperationEnvironment;
  if (!isPayswapProviderId(provider) || !PAYSWAP_OPERATION_ENVIRONMENTS.includes(environment)) {
    return { ok: false, code: "customer_action_input_invalid" };
  }
  const parsed = payswapCustomerActionCardPayloadSchema.safeParse({
    actionId: input.receiptId,
    status: "paid",
    provider,
    environment,
    amount: input.amount,
    createdAt: input.createdAt,
    settledAt: input.settledAt,
  });
  if (!parsed.success) {
    return { ok: false, code: "customer_action_input_invalid" };
  }
  return { ok: true, payload: parsed.data };
}

/** open/copy 请求的 main 侧裁决（renderer 输入永不信任 —— 同一张允许表）。
 *  URL 无 provider/environment 语境 → 对该 provider 的两个环境 host 都接受
 *  （host 全等命中，无子域/通配推断 —— 与 validate 半同一纪律）。 */
export function payswapCustomerActionLinkAllowed(url: string, reviewedCheckoutOrigin?: string): boolean {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password || parsedUrl.port) return false;
  if (reviewedCheckoutOrigin !== undefined) return parsedUrl.origin === reviewedCheckoutOrigin && !parsedUrl.hash;
  return PAYSWAP_PSP_PROVIDERS.some((provider) =>
    payswapCustomerActionHostAllowed(provider, "sandbox", parsedUrl.host) ||
    payswapCustomerActionHostAllowed(provider, "live", parsedUrl.host),
  );
}

export * from "./payment-conversation.js";
