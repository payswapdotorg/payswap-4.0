/**
 * PaySwap P8 — Paystack 写适配层的**读回分类半**（纯函数；facts §2/§6/§11）。
 *
 * 从 writeOperations.ts 拆出（该文件顶到 800 行架构上限）；法则原样、行为不变 ——
 * `settled` 只在对象自身表明资金已动时给出且必须带 `settledAmount`；`unknown` 永不
 * 改写成 `failed`。状态枚举按 facts §2（transaction）/ §6（transfer）完整已发布表映射。
 */

import { payswapFromMinorUnits } from "@zcode/shared/payswap";
import type { PayswapProviderObjectRef, PayswapReadBackOutcome } from "@zcode/shared/payswap";

/**
 * 读回载荷 → 类型化结局。`settled` 只在对象自身表明资金已动时给出，且必须带
 * `settledAmount`；`settledAt` 是观测时刻，不是 provider 结算时刻。状态枚举按 facts
 * §2（transaction）/§6（transfer）完整已发布表映射（检索 2026-12-08）。
 */
export function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  data: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  if (typeof data !== "object" || data === null) {
    return { kind: "unknown", note: "paystack read-back answered with status:true but no data object" };
  }
  const record = data as Record<string, unknown>;
  const status = readString(record, "status") ?? "";

  const settledFrom = (field: string): PayswapReadBackOutcome => {
    const minor = readIntegerString(record, field);
    const currency = readString(record, "currency");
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
    // facts §2 完整已发布表（无 refunded/cancelled/expired —— 退款浮出为 reversed）；
    // success 金额按 facts §11 二次核验：data.amount（subunits）+ data.currency。
    if (status === "success") return settledFrom("amount");
    // 缺陷修复（live 探针 2026-12-11）：未支付会话**立刻**读回 abandoned —— 它是「客户尚未
    // 完成」的常态（facts §2 + §3「Every transaction includes a link that can be used to
    // complete payment」），会话仍可支付 → pending；记 failed 会把可支付会话定成终局。
    if (["ongoing", "pending", "processing", "queued", "abandoned"].includes(status)) {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed") {
      return { kind: "failed", reason: "provider_status:failed", providerStatus: status };
    }
    if (status === "reversed") {
      // facts §2：「The transaction was reversed ... refunded, or a chargeback was logged.」
      return { kind: "failed", reason: "transaction_reversed", providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped transaction status '${status}'` };
  }

  if (kind === "transfer") {
    // facts §6 完整枚举。`queued` 不是 transfer 状态（trap 7，只是响应 message）→ unmapped
    // = unknown。conclusive：success/reversed/failed/abandoned/blocked/rejected；非结论：
    // pending/otp/received。
    if (status === "success") return settledFrom("amount");
    if (status === "pending" || status === "otp" || status === "received") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed") {
      return { kind: "failed", reason: "provider_status:failed", providerStatus: status };
    }
    if (status === "reversed") {
      // facts §6：「The transfer amount is returned. Merchant can retry later.」
      return { kind: "failed", reason: "transfer_reversed", providerStatus: status };
    }
    if (status === "abandoned" || status === "blocked" || status === "rejected") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped transfer status '${status}'` };
  }

  return { kind: "unknown", note: `no Paystack read classification for '${kind}'` };
}

export function readString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function readIntegerString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  return null;
}
