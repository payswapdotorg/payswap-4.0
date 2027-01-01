/**
 * PaySwap P8 wave J（集成冻结 —— TL handoff 2026-12-12 §4 FIX-1）：provider 产生的
 * **客户下一步动作**（customer next action）契约 —— 单一事实源（adapter 提取半、desktop
 * host 持久化半、broker 传播半与 New Task 渲染半共用；永不漂移）。
 *
 * 法则（normative；违反即实现缺陷）：
 * - **闭集**：动作种类只有 `provider_checkout`（PayPal checkout 批准 / Paystack checkout
 *   授权 / Stripe 客户认证同归此臂 —— 动作语义由 provider+instruction 承载）。新种类 =
 *   契约版本升级，不是就地扩字符串。
 * - **provider 起源**：`origin` 恒为字面量 `"provider_response"` —— 动作只能从**已认证的
 *   provider 响应**提取；模型供给的 URL 永不替代 provider 动作（schema 字面量 + host 在
 *   提取调用面校验来源）。
 * - **目的地允许表**：URL 必须 https、必须无 userinfo、无非默认端口，host 必须在
 *   `(provider, environment)` 的官方允许表内且与 `destination` 一致（PayPal sandbox 动作
 *   指 sandbox host、live 指 live host；Stripe/PayStack 两环境同 host）。表外 = typed 拒绝。
 * - **无凭据面**：record 键集封闭（strict）—— continuation token、密钥、raw provider
 *   响应永不入 wire。host 把最小续行状态持久化在 durable 操作状态（按 `operationRef.
 *   idempotencyKey` 锚定，重启可恢复）；wire 只携带 host 铸造的 `actionId`。
 * - **操作绑定**：`operationRef.idempotencyKey` 与 record 的 provider/environment 必须等于
 *   host 期望 —— 别的操作的 checkout 永不被本操作采纳。
 * - **结算无关**：打开或从 checkout 返回永不证明结算 —— 结算只来自权威读回
 *   （operation-outcome 法则原样）。本文件**不改写** `operation-outcome.ts`
 *   （该文件按 blob `86addb0925adae9b4d57f6f766153eb5f296e3d2` 冻结 —— handoff FIX-1）。
 */

import { z } from "zod";
import { PAYSWAP_OPERATION_ENVIRONMENTS, PAYSWAP_PSP_PROVIDERS } from "./operation-ids.js";
import { payswapProviderIdSchema } from "./operation-contract.js";
import { isPayswapExtensionProviderId, type PayswapProviderId } from "./provider-identity.js";
import { payswapIsoDateTimeSchema } from "./parties.js";

/** 动作种类闭集（FIX-1 的最小闭环 —— 只有 provider checkout 一臂）。 */
export const PAYSWAP_CUSTOMER_NEXT_ACTION_KINDS = ["provider_checkout"] as const;
export type PayswapCustomerNextActionKind = (typeof PAYSWAP_CUSTOMER_NEXT_ACTION_KINDS)[number];

/** 用户被指示做的事（闭集；渲染面按 provider + instruction 呈现文案）。 */
export const PAYSWAP_CUSTOMER_ACTION_INSTRUCTIONS = ["open_and_authorize"] as const;
export type PayswapCustomerActionInstruction = (typeof PAYSWAP_CUSTOMER_ACTION_INSTRUCTIONS)[number];

/**
 * 官方 checkout 目的地允许表（检索 2026-12-08/12：Stripe Checkout 托管页、PayPal
 * checkout、PayStack 托管页）。host 必须**全等**命中（大小写归一后）；子域、路径通配、
 * 端口变体一律不在表内。PayPal 两环境 host 不同 —— 环境错位 = 拒绝。
 *
 * 表只按内置三家键控。命名空间 provider（契约 6.0.0 的扩展身份）没有表项：在 release
 * policy 提供批准目的地之前，它的 checkout 动作一律 `customer_action_destination_refused`。
 */
export const PAYSWAP_CUSTOMER_ACTION_ALLOWED_HOSTS: Readonly<
  Record<(typeof PAYSWAP_PSP_PROVIDERS)[number], Readonly<Record<"sandbox" | "live", readonly string[]>>>
> = {
  stripe: { sandbox: ["checkout.stripe.com"], live: ["checkout.stripe.com"] },
  paypal: { sandbox: ["www.sandbox.paypal.com"], live: ["www.paypal.com"] },
  paystack: { sandbox: ["checkout.paystack.com"], live: ["checkout.paystack.com"] },
};

/** 允许表查询（host 归一小写全等；供 validator 与测试共用 —— 不做子域/通配推断）。
 *  `provider` 是任意 provider id：不在表内的 id 恒为不允许（fail-closed）。 */
export function payswapCustomerActionHostAllowed(
  provider: string,
  environment: "sandbox" | "live",
  host: string,
  reviewedCheckoutOrigin?: string,
): boolean {
  const table: Readonly<Record<string, Readonly<Record<"sandbox" | "live", readonly string[]>> | undefined>> =
    PAYSWAP_CUSTOMER_ACTION_ALLOWED_HOSTS;
  const key = environment === "sandbox" && provider === "paypal-sandbox.paypal" ? "paypal"
    : environment === "sandbox" && provider === "paystack-sandbox.paystack" ? "paystack" : provider;
  const allowed = Object.hasOwn(table, key) ? (table[key]?.[environment] ?? []) : [];
  if (allowed.length || key !== provider) return allowed.includes(host.toLowerCase());
  return environment === "sandbox" && isPayswapExtensionProviderId(provider) &&
    reviewedCheckoutOrigin === "https://" + host.toLowerCase();
}

/** provider 铸造的 checkout 动作 record（键集封闭；无凭据面 —— 见头注法则）。 */
export const payswapCustomerNextActionSchema = z
  .object({
    kind: z.literal("provider_checkout"),
    origin: z.literal("provider_response"),
    provider: payswapProviderIdSchema,
    environment: z.enum(PAYSWAP_OPERATION_ENVIRONMENTS),
    /** provider 响应里的 checkout URL 原文（≤2048；解析与允许表校验在 validate 半）。 */
    url: z.string().min(12).max(2048),
    /** URL 的已验证投影（scheme+host）—— 渲染面只信任此投影，不自行解析 url。 */
    destination: z
      .object({ scheme: z.literal("https"), host: z.string().min(1).max(253) })
      .strict(),
    operationRef: z
      .object({
        idempotencyKey: z.string().min(16).max(128),
        operationId: z.string().min(1).max(160),
        legId: z.string().min(1).max(160).optional(),
      })
      .strict(),
    /** host 铸造的动作 id（uuid 形状；durable 续行状态的定位键）。 */
    actionId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    instruction: z.enum(PAYSWAP_CUSTOMER_ACTION_INSTRUCTIONS),
    createdAt: payswapIsoDateTimeSchema,
    expiresAt: payswapIsoDateTimeSchema.optional(),
  })
  .strict();
export type PayswapCustomerNextAction = z.infer<typeof payswapCustomerNextActionSchema>;

/** 校验拒绝码闭集（typed；host 侧逐因审计）。 */
export const PAYSWAP_CUSTOMER_ACTION_REFUSAL_CODES = [
  "customer_action_invalid",
  "customer_action_destination_refused",
  "customer_action_operation_mismatch",
] as const;
export type PayswapCustomerActionRefusalCode = (typeof PAYSWAP_CUSTOMER_ACTION_REFUSAL_CODES)[number];

export type PayswapCustomerNextActionValidation =
  | { readonly ok: true; readonly action: PayswapCustomerNextAction }
  | {
      readonly ok: false;
      readonly code: PayswapCustomerActionRefusalCode;
      readonly message: string;
    };

/**
 * host 侧校验门（固定顺序 fail-closed）：形状 → URL 解析（scheme/无 userinfo/无端口/
 * 与 destination 一致）→ 允许表（provider+environment 精确 host）→ 操作绑定
 * （idempotencyKey + provider + environment 全等）。任何一步不过 = 拒绝码原样；
 * 绝不部分采纳、绝不重写 URL。`origin` 由 schema 字面量强制 —— "provider_response"
 * 之外的值在形状步即拒（模型供给的 URL 没有通过本门的路径）。
 */
export function validatePayswapCustomerNextAction(
  input: unknown,
  expected: {
    readonly provider: PayswapProviderId;
    readonly environment: "sandbox" | "live";
    readonly idempotencyKey: string;
    readonly reviewedCheckoutOrigin?: string;
  },
): PayswapCustomerNextActionValidation {
  const parsed = payswapCustomerNextActionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "customer_action_invalid", message: "checkout action failed the closed record shape" };
  }
  const action = parsed.data;
  if (
    action.provider !== expected.provider ||
    action.environment !== expected.environment ||
    action.operationRef.idempotencyKey !== expected.idempotencyKey
  ) {
    return {
      ok: false,
      code: "customer_action_operation_mismatch",
      message: "checkout action is bound to a different operation, provider or environment",
    };
  }
  let url: URL;
  try {
    url = new URL(action.url);
  } catch {
    return { ok: false, code: "customer_action_invalid", message: "checkout url does not parse" };
  }
  if (url.protocol !== "https:" || action.destination.scheme !== "https") {
    return { ok: false, code: "customer_action_destination_refused", message: "checkout url must be https" };
  }
  if (url.username.length > 0 || url.password.length > 0 || url.port.length > 0) {
    return {
      ok: false,
      code: "customer_action_destination_refused",
      message: "checkout url must not carry userinfo or a non-default port",
    };
  }
  if (url.host.toLowerCase() !== action.destination.host.toLowerCase()) {
    return {
      ok: false,
      code: "customer_action_destination_refused",
      message: "checkout destination does not match the verified url host",
    };
  }
  if (!payswapCustomerActionHostAllowed(action.provider, action.environment, action.destination.host, expected.reviewedCheckoutOrigin)) {
    return {
      ok: false,
      code: "customer_action_destination_refused",
      message: `checkout host is not on the official ${action.provider} ${action.environment} allowlist`,
    };
  }
  return { ok: true, action };
}
