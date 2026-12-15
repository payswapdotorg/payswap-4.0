import {
  payswapFromMinorUnits,
} from "@zcode/shared/payswap";
import type {
  PayswapProviderObjectRef,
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

export function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  body: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  const status = readString(body, "status") ?? "";
  const currency = readString(body, "currency");

  const settledFrom = (field: string): PayswapReadBackOutcome => {
    const minor = readIntegerString(body, field);
    if (minor === null || currency === null) {
      return { kind: "unknown", note: `read-back lacks '${field}'/'currency' for settlement` };
    }
    const money = payswapFromMinorUnits(minor, currency.toUpperCase());
    if (!money.ok) {
      return { kind: "unknown", note: `cannot express '${field}' in ${currency}: ${money.code}` };
    }
    return {
      kind: "settled",
      providerRef: ref,
      providerStatus: status,
      settledAt: new Date().toISOString(),
      settledAmount: { value: money.value, currency: currency.toUpperCase() },
    };
  };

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
