/**
 * PaySwap P8 wave J continuation **J-FIX-10**（TL handoff 2026-12-13 §4）—— 交易
 * 证据端口的**严格校验**法则：只有严格校验、正确绑定的交易证据才能确立退款资格。
 *
 * 文档锚（docs.stripe.com/api/charges/object，accessed 2026-12-13）：
 * - `id`：对象唯一标识 —— 读回应答的 id 必须**逐字等于**请求的 providerObjectId；
 * - `captured`：boolean（"still uncaptured or has since been captured"）—— 缺席/
 *   畸形 = 面不完整 → unavailable（绝不能以无旗证明已捕获）；
 * - `status`：闭集 `failed` / `pending` / `succeeded` —— 闭集外状态 = 载荷与
 *   文档模型不符 → unavailable（绝不当成功或可退）；
 * - `amount_captured` ≤ `amount`（partial capture 文档语义）、`amount_refunded`
 *   ≤ `amount` —— 不可能关系 = 矛盾载荷 → unavailable。
 *
 * 被测法则（handoff 必备回归臂）：
 * 1. 返回对象 id 与请求不符 → unavailable（另一个 charge 的合法形状不立权威）。
 * 2. captured 缺席/畸形（非 boolean）→ unavailable（无旗不证已捕获）。
 * 3. 未捕获支付（captured=false, status=succeeded）→ bound + lifecycle false
 *    → 门答 transaction_binding_invalid（合法观察的不可退状态）。
 * 4. refunds 行币种 ≠ charge 币种 → unavailable（异币种金额永不相加）。
 * 5. 不可能金额关系（amount_refunded > amount；refund 行 > charge amount）→
 *    unavailable。
 * 6. refunds 行闭集外状态 → unavailable（未知退款状态不作安全可退）。
 * 7. 非 JSON 载荷 → unavailable。
 * 8. 携带凭据材料的 transport 错误 → detail 净化（错误名可入、消息/凭据/载荷
 *    永不入）。
 * 9. 关联支付（另一 id 的应答）→ 同臂 1。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";

const CHARGE_ID = "ch_1J10StrictValidation";
const SK = `sk_test_${"c3d4e5f6".repeat(6)}`;

const VALID_CHARGE = {
  id: CHARGE_ID,
  object: "charge",
  amount: 10000,
  amount_captured: 10000,
  amount_refunded: 0,
  captured: true,
  currency: "usd",
  status: "succeeded",
  paid: true,
  refunded: false,
};

function transportWith(handler: (url: string) => Response | Promise<Response>): ApiClient {
  return {
    async request(input) {
      const url = String(input);
      const response = await handler(url);
      return response;
    },
  };
}

function portWith(handler: (url: string) => Response | Promise<Response>) {
  return createStripeTransactionEvidencePort({ apiClient: transportWith(handler) });
}

function run(port: ReturnType<typeof portWith>) {
  return port({
    providerId: "stripe",
    secretKind: "api-key",
    secret: SK,
    mode: "test",
    canonicalKind: "charge",
    providerObjectId: CHARGE_ID,
  });
}

function chargeResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function refundsResponse(rows: Array<{ id: string; status: string; amount: number; currency: string }>): Response {
  return new Response(JSON.stringify({ object: "list", data: rows, has_more: false }), { status: 200 });
}

const VALID_REFUND_ROW = { id: "re_1", status: "pending", amount: 2000, currency: "usd" };

describe("strict transaction evidence validation (J-FIX-10)", () => {
  it("arm 1/9: a response carrying another charge's id does not establish authority", async () => {
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse({ ...VALID_CHARGE, id: "ch_somebodyElses" });
      return refundsResponse([]);
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("different charge id");
  });

  it("arm 2: a missing or malformed captured flag is unavailable (no flag must not prove capture)", async () => {
    const missing = { ...VALID_CHARGE };
    delete (missing as { captured?: unknown }).captured;
    const malformed = { ...VALID_CHARGE, captured: "true" };
    for (const body of [missing, malformed]) {
      const port = portWith((url) => {
        if (url.includes("/v1/charges/")) return chargeResponse(body);
        return refundsResponse([]);
      });
      const outcome = await run(port);
      expect(outcome, `captured=${JSON.stringify((body as { captured?: unknown }).captured)}`).toMatchObject({
        kind: "unavailable",
      });
      if (outcome.kind === "unavailable") expect(outcome.detail).toContain("captured");
    }
  });

  it("arm 3: an uncaptured succeeded charge binds with lifecyclePermitsRefund=false (honest non-refundable observation)", async () => {
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse({ ...VALID_CHARGE, captured: false, amount_captured: 0 });
      return refundsResponse([]);
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { owned: true, lifecyclePermitsRefund: false, currency: "USD" },
    });
  });

  it("arm 4: refund rows in another currency are never summed — unavailable", async () => {
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse(VALID_CHARGE);
      return refundsResponse([{ ...VALID_REFUND_ROW, currency: "eur" }]);
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("never summed");
  });

  it("arm 5: impossible amount relationships are unavailable", async () => {
    // amount_refunded > amount。
    const overRefunded = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse({ ...VALID_CHARGE, amount_refunded: 20000 });
      return refundsResponse([]);
    });
    expect(await run(overRefunded)).toMatchObject({ kind: "unavailable" });
    // amount_captured > amount。
    const overCaptured = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse({ ...VALID_CHARGE, amount_captured: 20000 });
      return refundsResponse([]);
    });
    expect(await run(overCaptured)).toMatchObject({ kind: "unavailable" });
    // 单条退款行金额 > charge 金额。
    const bigRow = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse(VALID_CHARGE);
      return refundsResponse([{ ...VALID_REFUND_ROW, amount: 99999999 }]);
    });
    expect(await run(bigRow)).toMatchObject({ kind: "unavailable" });
  });

  it("arm 6: a refund row with a status outside the documented enum is unavailable", async () => {
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) return chargeResponse(VALID_CHARGE);
      return refundsResponse([{ ...VALID_REFUND_ROW, status: "processing_reversal" }]);
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("status");
  });

  it("arm 7: a non-JSON charge payload is unavailable", async () => {
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) return new Response("not-json", { status: 200 });
      return refundsResponse([]);
    });
    expect(await run(port)).toMatchObject({ kind: "unavailable" });
  });

  it("arm 8: a credential-bearing transport error is sanitized — the detail carries the error name, never the message or secret", async () => {
    const leaking = new Error(`fetch failed for Bearer ${SK} with header Authorization: Bearer ${SK}`);
    (leaking as { name?: string }).name = "TypeError";
    const port = createStripeTransactionEvidencePort({
      apiClient: {
        async request() {
          throw leaking;
        },
      },
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") {
      expect(outcome.detail.includes(SK)).toBe(false);
      expect(outcome.detail.includes("Bearer")).toBe(false);
      expect(outcome.detail.toLowerCase()).not.toContain("fetch failed for");
    }
  });

  it("the strict-valid happy path still binds (baseline unchanged under strictness)", async () => {
    // J-FIX-6 起形状 LIVE 一致：pending 退款在场的 charge 面 amount_refunded 已含
    // pending（2026-12-14 实证）—— 剩余 = captured − refunded（不再减 pending）。
    const port = portWith((url) => {
      if (url.includes("/v1/charges/")) {
        return chargeResponse({ ...VALID_CHARGE, amount_refunded: 2000, refunded: false });
      }
      return refundsResponse([VALID_REFUND_ROW]);
    });
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: {
        providerObjectId: CHARGE_ID,
        owned: true,
        lifecyclePermitsRefund: true,
        currency: "USD",
        settledAmount: "100.00",
        refundedAmount: "20.00",
        pendingRefundAmount: "20.00",
        remainingRefundable: "80.00",
      },
    });
  });
});
