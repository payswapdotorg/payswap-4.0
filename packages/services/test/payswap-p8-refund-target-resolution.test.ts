/**
 * PaySwap P8 wave J continuation **J-FIX-9**（TL handoff 2026-12-14 §4）—— **受信
 * 退款目标解析**：客户对「我付的那笔款」发起退款时，请求主体是 collection
 * （payment_intent）。J-FIX-2 的临时律（「collection 目标不猜，latest-charge 解析是
 * 调用方职责」）没有任何调用方实现它 —— 退款按 collection 永远死于
 * transaction_binding_invalid：合法退款不可能执行。客户目标（handoff：make Stripe
 * usable by a customer）要求解析半在位，且必须**受信**：目标 charge id 只来自
 * 本连接凭据下的 Stripe 现读（payment_intent → latest_charge → charge 两次权威
 * 读回），绝不采信请求断言之外的编造。
 *
 * 文档事实（docs.stripe.com/api/payment_intents/object，accessed 2026-12-14）：
 * `latest_charge`（string, nullable, expandable）——「ID of the latest Charge object
 * created by this PaymentIntent. This property is `null` until PaymentIntent
 * confirmation is attempted.」旧 `charges` 列表字段已不在对象面上 —— latest_charge
 * 是唯一受信解析面。
 *
 * 被测法则（端口层）：
 * 1. collection 目标 → PI 现读 → latest_charge → charge 现读 → 绑定 charge 投影
 *    （providerObjectId = charge id；会计面全部来自 charge 读回）。
 * 2. PI 404/403 → unbound（对象不存在于本连接账户；跨账户 id 不可达）。
 * 3. PI 在案而 latest_charge = null → owned:true + lifecyclePermitsRefund:false
 *    （款项未动 —— 门答 transaction_binding_invalid，typed fail-closed）。
 * 4. 悬挂指针：PI 在案但 latest_charge 的 charge 404 → unbound（不可信）。
 * 5. 严格面：PI 体缺/非字符串 latest_charge → unavailable。
 * 6. PI 读 401 → auth-failed；PI 读 5xx → unavailable。
 * 7. charge 读 401 → auth-failed。
 * 8. charge 体 id 回显 ≠ latest_charge → unavailable（严格 id 匹配跨解析段生效）。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";

const PI_ID = "pi_1J7TargetResolution";
const CHARGE_ID = "ch_1J7TargetResolutionCharge";
const SK = `sk_test_${"a1b2c3d4".repeat(6)}`;

const PI_BODY = {
  id: PI_ID,
  object: "payment_intent",
  amount: 10000,
  currency: "usd",
  status: "succeeded",
  latest_charge: CHARGE_ID,
};

const CHARGE_BODY = {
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

/** 双对象脚本 transport：PI 读、charge 读与 refunds 列表按 URL 形态应答。 */
function scriptedTransport(scripts: {
  paymentIntent?: { status: number; body: string };
  charge?: { status: number; body: string };
  refunds?: { status: number; body: string };
}): { apiClient: ApiClient; urls: string[] } {
  const urls: string[] = [];
  // J-FIX-6 律：refunds 列表必须作答（非 200 = 证据不完整 → unavailable）——
  // 缺省 = 空页合法信封（无退款历史）。
  const refunds =
    scripts.refunds ?? { status: 200, body: JSON.stringify({ object: "list", data: [], has_more: false }) };
  const apiClient: ApiClient = {
    async request(url) {
      const target = String(url);
      urls.push(target);
      if (target.includes("/v1/payment_intents/")) {
        const script = scripts.paymentIntent ?? { status: 404, body: "" };
        return new Response(script.body, { status: script.status });
      }
      if (target.includes("/v1/charges/")) {
        const script = scripts.charge ?? { status: 404, body: "" };
        return new Response(script.body, { status: script.status });
      }
      if (target.includes("/v1/refunds")) {
        return new Response(refunds.body, { status: refunds.status });
      }
      return new Response("{}", { status: 404 });
    },
  };
  return { apiClient, urls };
}

function runCollection(port: ReturnType<typeof createStripeTransactionEvidencePort>) {
  return port({
    providerId: "stripe",
    secretKind: "api-key",
    secret: SK,
    mode: "test",
    canonicalKind: "collection",
    providerObjectId: PI_ID,
  });
}

describe("trusted refund target resolution (J-FIX-9)", () => {
  it("arm 1: a collection target resolves to its latest charge by two authoritative reads — the projection binds the charge", async () => {
    const { apiClient, urls } = scriptedTransport({
      paymentIntent: { status: 200, body: JSON.stringify(PI_BODY) },
      charge: { status: 200, body: JSON.stringify(CHARGE_BODY) },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: {
        providerObjectId: CHARGE_ID,
        canonicalKind: "charge",
        owned: true,
        lifecyclePermitsRefund: true,
        currency: "USD",
        settledAmount: "100.00",
        refundedAmount: "0.00",
        remainingRefundable: "100.00",
      },
    });
    expect(urls[0]).toContain(`/v1/payment_intents/${PI_ID}`);
    expect(urls[1]).toContain(`/v1/charges/${CHARGE_ID}`);
  });

  it("arm 2: a payment intent that does not exist under this connected account → unbound (owned:false at the gate)", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 404, body: "" },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "unbound" });
  });

  it("arm 3: an existing payment intent with latest_charge null → owned but lifecycle forbids refund (no money moved)", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: {
        status: 200,
        body: JSON.stringify({ ...PI_BODY, latest_charge: null, status: "requires_payment_method" }),
      },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: {
        providerObjectId: PI_ID,
        canonicalKind: "collection",
        owned: true,
        lifecyclePermitsRefund: false,
        currency: "USD",
      },
    });
    if (outcome.kind !== "bound") return;
    expect(outcome.transaction.remainingRefundable).toBeUndefined();
  });

  it("arm 4: a dangling latest_charge (charge read 404) → unbound — a pointer that cannot be read back is not trusted", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 200, body: JSON.stringify(PI_BODY) },
      charge: { status: 404, body: "" },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "unbound" });
  });

  it("arm 5: a payment-intent read-back without a string latest_charge face → unavailable (strict faces)", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: {
        status: 200,
        body: JSON.stringify({ id: PI_ID, object: "payment_intent", currency: "usd" }),
      },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind !== "unavailable") return;
    expect(outcome.detail).toContain("latest_charge");
  });

  it("arm 6: a payment-intent read 401 → auth-failed", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 401, body: "" },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "auth-failed" });
  });

  it("arm 7: a payment-intent read 5xx → unavailable", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 500, body: "" },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
  });

  it("arm 8: a charge read 401 during resolution → auth-failed (the credential is rejected on the target read)", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 200, body: JSON.stringify(PI_BODY) },
      charge: { status: 401, body: "" },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "auth-failed" });
  });

  it("arm 9: a charge body whose id does not echo the latest_charge pointer → unavailable (strict id match across the resolution segments)", async () => {
    const { apiClient } = scriptedTransport({
      paymentIntent: { status: 200, body: JSON.stringify(PI_BODY) },
      charge: { status: 200, body: JSON.stringify({ ...CHARGE_BODY, id: "ch_forged" }) },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await runCollection(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
  });
});
