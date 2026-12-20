import { randomUUID } from "node:crypto";
import {
  payswapFromMinorUnits,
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
 * J-FIX-17 —— checkout 会话应答 → 客户 checkout 动作（提取半 → validate 半 →
 * host sink）。法则：
 * - 提取失败（非 session 形状 / 缺 url）= 静默跳过（提交照常；读回可再提取）。
 * - validate 拒绝（形状 / https / 允许表 / 操作绑定）= 静默跳过 —— **绝不**把未
 *   校验动作交给 host；同因审计留在本函数的返回值（调用方仅当面向诊断时使用，
 *   绝不携带 URL/凭据入证据 —— 动作失败不在 provider 提交结果里改写结局）。
 * - sink 抛错 = 动作未持久化（提交照常 —— 持久化半的故障不由 provider 路径放大）。
 */
export async function emitCheckoutCustomerAction(
  responseBody: unknown,
  command: PayswapProviderSubmission,
  sink: (action: PayswapCustomerNextAction) => void | Promise<void>,
): Promise<void> {
  const faces = extractStripeCheckoutActionFaces(responseBody);
  if (!faces.ok) return;
  let host: string;
  try {
    host = new URL(faces.url).host;
  } catch {
    return;
  }
  const candidate = {
    kind: "provider_checkout",
    origin: "provider_response",
    provider: "stripe",
    environment: command.environment,
    url: faces.url,
    destination: { scheme: "https" as const, host },
    operationRef: {
      idempotencyKey: command.idempotencyKey,
      operationId: command.operationId,
      legId: command.legId,
    },
    actionId: randomUUID(),
    instruction: "open_and_authorize" as const,
    createdAt: new Date().toISOString(),
    expiresAt: sessionExpiryIso(responseBody),
  };
  const verdict = validatePayswapCustomerNextAction(candidate, {
    provider: "stripe",
    environment: command.environment,
    idempotencyKey: command.idempotencyKey,
  });
  if (!verdict.ok) return;
  await sink(verdict.action);
}

/** session 应答的 expires_at（unix 秒）→ ISO；缺席 = 无过期投影（schema 可选）。 */
function sessionExpiryIso(responseBody: unknown): string | undefined {
  if (typeof responseBody !== "object" || responseBody === null) return undefined;
  const value = (responseBody as Record<string, unknown>)["expires_at"];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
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

/**
 * J-MVP-17（架构裁定 2026-12-20 —— Session → PaymentIntent → Charge 全链验证）：
 * session 的 paid 主张**不足以入账** —— 必须逐跳核实：
 *   1. PaymentIntent（GET /v1/payment_intents/{id}）：status=succeeded、
 *      amount_received == session.amount_total、livemode 同环境；
 *   2. Charge（GET /v1/charges/{latest_charge}）：captured && paid、
 *      amount == session.amount_total、livemode 同环境。
 * 任一跳缺席/不符 = unknown（诚实未证 —— 绝不让未核实的 paid 主张变成收据）。
 * getObject 由 adapter 注入（同凭据同 transport 的 GET 面）。
 */
export async function verifyCheckoutSessionChain(
  body: unknown,
  ref: PayswapProviderObjectRef,
  expectedLiveMode: boolean,
  getObject: (path: string) => Promise<{ ok: boolean; body: unknown }>,
): Promise<PayswapReadBackOutcome> {
  const base = classifyCheckoutSessionReadBack(body, ref, expectedLiveMode);
  if (base.kind !== "settled") return base;
  const piId = checkoutSessionPaymentIntentId(body);
  if (piId === null) {
    return { kind: "unknown", note: "session paid but carries no payment_intent reference; the Session→PaymentIntent→Charge chain cannot be verified" };
  }
  const pi = await getObject(`/v1/payment_intents/${encodeURIComponent(piId)}`);
  if (!pi.ok) {
    return { kind: "unknown", note: "session paid but the PaymentIntent read-back did not answer 200" };
  }
  const piStatus = readString(pi.body, "status");
  if (piStatus !== "succeeded") {
    return { kind: "unknown", note: `session paid but PaymentIntent status is '${piStatus ?? "absent"}'` };
  }
  const piLivemode = readBoolean(pi.body, "livemode");
  if (piLivemode !== null && piLivemode !== expectedLiveMode) {
    return { kind: "unknown", note: "PaymentIntent livemode does not match the credential environment" };
  }
  const piReceived = readIntegerString(pi.body, "amount_received");
  const sessionAmount = readIntegerString(body, "amount_total");
  if (piReceived === null || sessionAmount === null) {
    return { kind: "unknown", note: "PaymentIntent/session amounts missing; the chain cannot be verified" };
  }
  if (piReceived !== sessionAmount) {
    return { kind: "unknown", note: `PaymentIntent amount_received (${piReceived}) != session amount_total (${sessionAmount})` };
  }
  const chargeId = readString(pi.body, "latest_charge");
  if (chargeId === null || chargeId.length === 0) {
    return { kind: "unknown", note: "PaymentIntent succeeded but carries no latest_charge; the chain cannot be verified" };
  }
  const charge = await getObject(`/v1/charges/${encodeURIComponent(chargeId)}`);
  if (!charge.ok) {
    return { kind: "unknown", note: "the Charge read-back did not answer 200" };
  }
  const captured = readBoolean(charge.body, "captured");
  const paid = readBoolean(charge.body, "paid");
  if (captured !== true || paid !== true) {
    return { kind: "unknown", note: `charge captured=${String(captured)} paid=${String(paid)} — settlement not proven` };
  }
  const chargeAmount = readIntegerString(charge.body, "amount");
  if (chargeAmount !== null && chargeAmount !== sessionAmount) {
    return { kind: "unknown", note: `charge amount (${chargeAmount}) != session amount_total (${sessionAmount})` };
  }
  const chargeLivemode = readBoolean(charge.body, "livemode");
  if (chargeLivemode !== null && chargeLivemode !== expectedLiveMode) {
    return { kind: "unknown", note: "Charge livemode does not match the credential environment" };
  }
  return base;
}
