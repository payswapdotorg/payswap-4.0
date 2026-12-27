import { randomUUID } from "node:crypto";
import {
  payswapFromMinorUnits,
  payswapToMinorUnits,
  validatePayswapCustomerNextAction,
} from "@zcode/shared/payswap";
import type {
  PayswapCustomerNextAction,
  PayswapOperationEnvironment,
  PayswapProviderObjectRef,
  PayswapProviderSubmission,
  PayswapReadBackOutcome,
} from "@zcode/shared/payswap";

export function readBoolean(body: unknown, key: string): boolean | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : null;
}

/**
 * J-FIX-13（§8 机制选择 —— **adapter 提取半**）：从**已认证的 Checkout Session
 * 应答**提取客户 checkout 动作的三面（session id / 托管页 URL / 结算 PI id）。
 * 纯函数；永不执行 URL 校验之外的语义 —— record 构造与 `actionId` 铸造、durable
 * 持久化、broker 传播是 **host 半**（shared durable schema + 传播 = TL 架构边界，
 * 见 customer-next-action.ts 头注的四半分工）。
 *
 * 拒绝面（typed，fail-closed）：非对象体 / 缺 id / 缺 url / 非字符串 url ——
 * 客户动作绝不部分提取。URL 的 https/允许表/绑定校验由
 * `validatePayswapCustomerNextAction` 在 host 侧执行（本函数不重复 —— 单一校验点）。
 */
export function readString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function readIntegerString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  return null;
}

/** 结算金额投影（collection/charge/refund/session 分类共用 —— 单一换算路径）。 */
export function settledOutcomeFor(
  body: unknown,
  amountField: string,
  currency: string | null,
  status: string,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  const minor = readIntegerString(body, amountField);
  if (minor === null || currency === null) {
    return { kind: "unknown", note: `read-back lacks '${amountField}'/'currency' for settlement` };
  }
  const money = payswapFromMinorUnits(minor, currency.toUpperCase());
  if (!money.ok) {
    return { kind: "unknown", note: `cannot express '${amountField}' in ${currency}: ${money.code}` };
  }
  return {
    kind: "settled",
    providerRef: ref,
    providerStatus: status,
    settledAt: new Date().toISOString(),
    settledAmount: { value: money.value, currency: currency.toUpperCase() },
  };
}

/**
 * J-FIX-17（handoff 2026-12-16 §2 —— **Session retrieve 权威读回**）：checkout
 * session 的分类（GET /v1/checkout/sessions/{id}，payment_intent 按需展开）。
 * 法则：
 * - **重定向永不关闭支付** —— 结算只来自本读回：`status: complete` +
 *   `payment_status: paid` = settled（amount_total）；`open` = pending；
 *   `expired` = failed（typed 原因）。
 * - **PI 引用三态原样支持**（null / 字符串 / 展开对象）：paid 时把关联的
 *   PaymentIntent id 并入 providerStatus 展示面（receipt 关联面 —— 绝不改变
 *   providerRef 锚：session 是 durable 操作的稳定引用）。
 * - livemode 错位（test 凭据读到 live session 或反之）= unknown（绝不跨模式对账）。
 */
export function classifyCheckoutSessionReadBack(
  body: unknown,
  ref: PayswapProviderObjectRef,
  expectedLiveMode: boolean,
): PayswapReadBackOutcome {
  const status = readString(body, "status") ?? "";
  const paymentStatus = readString(body, "payment_status") ?? "";
  const currency = readString(body, "currency");
  const livemode = readBoolean(body, "livemode");
  if (livemode !== null && livemode !== expectedLiveMode) {
    return {
      kind: "unknown",
      note: `checkout session livemode=${String(livemode)} does not match the credential environment`,
    };
  }
  if (status === "complete" && paymentStatus === "paid") {
    const settled = settledOutcomeFor(body, "amount_total", currency, "paid", ref);
    if (settled.kind !== "settled") return settled;
    const piId = checkoutSessionPaymentIntentId(body);
    return {
      ...settled,
      providerStatus: piId === null ? "paid" : `paid;payment_intent=${piId}`,
    };
  }
  if (status === "open") {
    return {
      kind: "pending",
      providerStatus: paymentStatus.length > 0 ? `open:${paymentStatus}` : "open",
    };
  }
  if (status === "expired") {
    return { kind: "failed", reason: "checkout_session_expired", providerStatus: "expired" };
  }
  return { kind: "unknown", note: `unmapped checkout session status '${status}/${paymentStatus}'` };
}

/** session 应答的 PI 引用三态（null / 字符串 / 展开对象）→ id 或 null。 */
export function checkoutSessionPaymentIntentId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const pi = (body as Record<string, unknown>)["payment_intent"];
  if (typeof pi === "string" && pi.length > 0) return pi;
  if (typeof pi === "object" && pi !== null) return readString(pi, "id");
  return null;
}

export function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  body: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  const status = readString(body, "status") ?? "";
  const currency = readString(body, "currency");

  const settledFrom = (field: string): PayswapReadBackOutcome =>
    settledOutcomeFor(body, field, currency, status, ref);

  if (kind === "collection") {
    if (status === "succeeded") return settledFrom("amount_received");
    if (status === "requires_capture" || status === "processing") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "canceled" || status === "requires_payment_method") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped payment intent status '${status}'` };
  }

  if (kind === "charge") {
    if (status === "succeeded" && readBoolean(body, "captured") !== false) {
      return settledFrom("amount_captured");
    }
    if (status === "pending") return { kind: "pending", providerStatus: status };
    if (status === "failed") {
      return { kind: "failed", reason: "provider_status:failed", providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped charge status '${status}'` };
  }

  if (kind === "refund") {
    if (status === "succeeded") return settledFrom("amount");
    if (status === "pending" || status === "requires_action") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed" || status === "canceled") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped refund status '${status}'` };
  }

  if (kind === "transfer") {
    // Stripe 的 transfer 响应没有 status 字段（provider facts 2026-12-08）：
    // 存在即已从平台余额划出；`reversed` 表示资金被退回。
    if (readBoolean(body, "reversed") === true) {
      return { kind: "failed", reason: "transfer_reversed", providerStatus: "reversed" };
    }
    return settledFrom("amount");
  }

  // payout
  if (status === "paid") return settledFrom("amount");
  if (status === "pending" || status === "in_transit") {
    return { kind: "pending", providerStatus: status };
  }
  if (status === "failed" || status === "canceled") {
    return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
  }
  return { kind: "unknown", note: `unmapped payout status '${status}'` };
}


export const READ_BACK_PATHS: Readonly<Record<PayswapProviderObjectRef["canonicalKind"], string>> = {
  collection: "/v1/payment_intents/{id}",
  charge: "/v1/charges/{id}",
  refund: "/v1/refunds/{id}",
  transfer: "/v1/transfers/{id}",
  payout: "/v1/payouts/{id}",
};

/**
 * 读回载荷 → 类型化结局。`settled` 只在**该对象自身**表明资金已动时给出：
 * PaymentIntent `succeeded`、Charge `captured`、Refund `succeeded`、Transfer 存在
 * （Stripe 的 transfer 无状态字段，见 provider facts）、Payout `paid`。
 *
 * `settledAt` 是**观测时刻**，不是 provider 的结算时刻 —— 这些对象不带结算时间戳，
 * 把 `created` 当结算法时刻会伪造证据。需要真实结算时间的场合由账本时刻与读回时刻对齐。
 */

// ---------------------------------------------------------------------------
// J-FIX-17（handoff §2）—— checkout 会话的**客户动作**（adapter 提取半 + host sink
// 提交面）：从已认证的 create 应答提取三面 → validate 半（单一校验点）→ host 持久
// 化半的 sink。移入本模块仅为 max-file-lines 门（与 writeOperations 同一职责域）。
// ---------------------------------------------------------------------------

/**
 * J-FIX-17 —— checkout 会话应答 → 客户 checkout 动作（提取半 → validate 半）。
 * P8 Windows TL handoff 2026-12-21 §2A：本函数**只产出**已 validate 的动作记录，
 * 绝不投递 —— 提交路径把它附着在已收悉结局上（腿端口在派发事实入册后再投递），
 * 读回恢复路径（§2B）把它交给 host sink（故障被容器接住，绝不改写读回答案）。
 * 法则：
 * - 提取失败（非 session 形状 / 缺 url）= null（提交照常；读回可再提取）。
 * - validate 拒绝（形状 / https / 允许表 / 操作绑定）= null —— **绝不**产出未
 *   校验动作（同因审计留在调用方诊断面；URL/凭据绝不入证据）。
 */
export function prepareCheckoutCustomerAction(input: {
  readonly responseBody: unknown;
  readonly environment: PayswapProviderSubmission["environment"];
  readonly binding: StripeCheckoutBinding;
}): PayswapCustomerNextAction | null {
  if (!matchesOpenCheckoutTerms(input.responseBody, input.binding)) return null;
  const faces = extractStripeCheckoutActionFaces(input.responseBody);
  if (!faces.ok) return null;
  let host: string;
  try {
    host = new URL(faces.url).host;
  } catch {
    return null;
  }
  const candidate = {
    kind: "provider_checkout",
    origin: "provider_response",
    provider: "stripe",
    environment: input.environment,
    url: faces.url,
    destination: { scheme: "https" as const, host },
    operationRef: {
      idempotencyKey: input.binding.idempotency_key,
      operationId: input.binding.operation_id,
      legId: input.binding.leg_id,
    },
    actionId: randomUUID(),
    instruction: "open_and_authorize" as const,
    createdAt: new Date().toISOString(),
    expiresAt: sessionExpiryIso(input.responseBody),
  };
  const verdict = validatePayswapCustomerNextAction(candidate, {
    provider: "stripe",
    environment: input.environment,
    idempotencyKey: input.binding.idempotency_key,
  });
  return verdict.ok ? verdict.action : null;
}

/** session 应答的 expires_at（unix 秒）→ ISO；缺席 = 无过期投影（schema 可选）。 */
function sessionExpiryIso(responseBody: unknown): string | undefined {
  if (typeof responseBody !== "object" || responseBody === null) return undefined;
  const value = (responseBody as Record<string, unknown>)["expires_at"];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 ||
      value > 8_640_000_000_000) return undefined;
  return new Date(value * 1000).toISOString();
}
export type StripeCheckoutActionFaces =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly url: string;
      readonly paymentIntentId: string | null;
    }
  | { readonly ok: false; readonly code: "not_a_checkout_session" | "missing_checkout_url" };

export function extractStripeCheckoutActionFaces(
  responseBody: unknown,
): StripeCheckoutActionFaces {
  if (typeof responseBody !== "object" || responseBody === null) {
    return { ok: false, code: "not_a_checkout_session" };
  }
  const body = responseBody as Record<string, unknown>;
  const sessionId = readString(body, "id");
  if (sessionId === null) {
    return { ok: false, code: "not_a_checkout_session" };
  }
  const url = readString(body, "url");
  if (url === null) {
    return { ok: false, code: "missing_checkout_url" };
  }
  const intentObject =
    typeof body.payment_intent === "object" && body.payment_intent !== null
      ? (body.payment_intent as Record<string, unknown>)
      : null;
  const paymentIntentId = intentObject === null ? null : readString(intentObject, "id");
  return { ok: true, sessionId, url, paymentIntentId };
}

/** 身份和金额必须由同一条已认证的证据链给出；缺失不能按匹配处理。 */
export interface StripeCheckoutBinding {
  /** 来自宿主的已批准规划，绝不取自 Stripe metadata 或渲染器。 */
  readonly approvedAmount: PayswapProviderSubmission["amount"];
  readonly idempotency_key: string;
  readonly operation_id: string;
  readonly leg_id: string;
  readonly authorization_id: string;
}

/** open 时就核准付款条件。仅在 paid 后对账会让客户先看到错价的支付入口。 */
function matchesOpenCheckoutTerms(body: unknown, binding: StripeCheckoutBinding): boolean {
  const expected = binding.approvedAmount;
  if (!expected || !body || typeof body !== "object") return false;
  const session = body as Record<string, unknown>;
  const minor = payswapToMinorUnits(expected);
  const total = session.amount_total;
  const expiry = sessionExpiryIso(body);
  return session.status === "open" && session.payment_status === "unpaid" &&
    session.currency === expected.currency.toLowerCase() &&
    minor.ok && typeof total === "number" && Number.isSafeInteger(total) &&
    total > 0 && String(total) === minor.value &&
    expiry !== undefined && Date.parse(expiry) > Date.now();
}

/** Report field names only. Never include actual or expected identifiers in a diagnostic. */
export function checkoutMetadataProblem(body: unknown, binding: StripeCheckoutBinding): string | null {
  const metadata = (body as { metadata?: unknown } | null)?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "Session metadata missing";
  for (const key of ["idempotency_key", "operation_id", "leg_id", "authorization_id"] as const) {
    if (!Object.prototype.hasOwnProperty.call(metadata, key)) return "Session metadata missing " + key;
    if (!binding?.[key] || (metadata as Record<string, unknown>)[key] !== binding[key]) {
      return "Session metadata mismatch on " + key;
    }
  }
  return null;
}

export async function verifyCheckoutSessionChain(
  body: unknown,
  ref: PayswapProviderObjectRef,
  expectedLiveMode: boolean,
  binding: StripeCheckoutBinding,
  getObject: (path: string) => Promise<{ ok: boolean; body: unknown }>,
): Promise<PayswapReadBackOutcome> {
  const unknown = (note: string): PayswapReadBackOutcome => ({ kind: "unknown", note });
  const field = (obj: unknown, name: string): unknown =>
    obj && typeof obj === "object" ? (obj as Record<string, unknown>)[name] : undefined;
  if (field(body, "livemode") !== expectedLiveMode) return unknown("Session livemode missing or mismatched");
  if (field(body, "object") !== "checkout.session" || field(body, "mode") !== "payment" ||
      field(body, "id") !== ref.providerObjectId) return unknown("Session identity mismatch");
  const problem = checkoutMetadataProblem(body, binding);
  if (problem !== null) return unknown(problem);
  const base = classifyCheckoutSessionReadBack(body, ref, expectedLiveMode);
  // 已有动作也必须失效，不能把错价 GET 记成仍可支付的 pending。
  if (base.kind === "pending" && !matchesOpenCheckoutTerms(body, binding)) {
    return unknown("Open Checkout Session terms missing, expired or inconsistent with approval");
  }
  if (base.kind !== "settled") return base;
  const currency = field(body, "currency");
  const total = field(body, "amount_total");
  if (typeof currency !== "string" || !/^[a-z]{3}$/.test(currency) ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total <= 0) {
    return unknown("Session amount or currency invalid");
  }
  const piId = checkoutSessionPaymentIntentId(body);
  if (!piId || !/^pi_[A-Za-z0-9]+$/.test(piId)) return unknown("PaymentIntent reference missing");
  const pi = await getObject("/v1/payment_intents/" + piId);
  if (!pi.ok || field(pi.body, "id") !== piId || field(pi.body, "object") !== "payment_intent" ||
      field(pi.body, "livemode") !== expectedLiveMode || field(pi.body, "status") !== "succeeded" ||
      field(pi.body, "amount_received") !== total || field(pi.body, "currency") !== currency) {
    return unknown("PaymentIntent identity or settlement details disagree with the Session");
  }
  const chargeId = field(pi.body, "latest_charge");
  if (typeof chargeId !== "string" || !/^ch_[A-Za-z0-9]+$/.test(chargeId)) {
    return unknown("Charge reference missing");
  }
  const charge = await getObject("/v1/charges/" + chargeId);
  if (!charge.ok || field(charge.body, "id") !== chargeId || field(charge.body, "object") !== "charge" ||
      field(charge.body, "payment_intent") !== piId || field(charge.body, "livemode") !== expectedLiveMode ||
      field(charge.body, "status") !== "succeeded" || field(charge.body, "paid") !== true ||
      field(charge.body, "captured") !== true || field(charge.body, "amount") !== total ||
      field(charge.body, "amount_captured") !== total || field(charge.body, "currency") !== currency) {
    return unknown("Charge identity or capture details disagree with the PaymentIntent");
  }
  return base;
}

/**
 * P8 Windows TL handoff 2026-12-21 §2B —— checkout 会话读回的**完整半**（分类 +
 * PI/Charge 全链验证 + 动作恢复）。从 writeOperations 切出仅为 max-file-lines 门
 * （J-FIX-17 同款切片纪律 —— 与 writeExecutionContinuation 先例一致；同一职责域）。
 *
 * 恢复法则：创建应答可能未持久化动作（缺 URL / sink 故障 / 崩溃）。同一**已验证、
 * 仍开放**的 Session 在权威 GET 上重新铸发受保护动作（同一 validate 半：属主/商户/
 * 环境/操作绑定/HTTPS 允许表全过才投递；重复读的去重由 host sink 的同键幂等半负责
 * —— adapter 无状态，绝不自记第二事实源）。恢复故障被容器接住，绝不改写分类答案
 * （下一次读回可再试）；paid Session 不需要动作（收据另投影）。
 */
export async function readBackCheckoutSession(input: {
  readonly body: unknown;
  readonly ref: PayswapProviderObjectRef;
  readonly environment: PayswapOperationEnvironment;
  readonly binding: StripeCheckoutBinding;
  readonly getObject: (path: string) => Promise<{ ok: boolean; body: unknown }>;
  readonly restoreSink: ((action: PayswapCustomerNextAction) => void | Promise<void>) | null;
}): Promise<PayswapReadBackOutcome> {
  const verdict = await verifyCheckoutSessionChain(
    input.body,
    input.ref,
    input.environment === "live",
    input.binding,
    input.getObject,
  );
  if (verdict.kind === "pending" && input.restoreSink !== null) {
    const restored = prepareCheckoutCustomerAction({
      responseBody: input.body,
      environment: input.environment,
      binding: input.binding,
    });
    if (restored !== null) {
      try {
        await input.restoreSink(restored);
      } catch {
        // 动作未持久化 —— 分类照答；重启投影/下一次读回可再恢复。
      }
    }
  }
  return verdict;
}
