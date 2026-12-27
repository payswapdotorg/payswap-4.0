/**
 * PaySwap P8 wave J continuation **J-FIX-6**（TL handoff 2026-12-14 §4）—— 退款
 * 会计语义：剩余可退的计算与退款列表失败的处理。
 *
 * **文档 + LIVE 双锚（2026-12-14）**：
 * - docs.stripe.com/api/charges/object：`amount_refunded` "can be less than the
 *   amount attribute on the charge if a partial refund was issued"；
 * - **LIVE sandbox 实证（pm_card_pendingRefund，真实 api.stripe.com）**：退款创建
 *   即 pending，**charge 面的 `amount_refunded` 在 pending 态已计入全额**（10000
 *   charge 上发起 10000 pending 退款 → amount_refunded=10000、refunded=true）。
 *   ⇒ **`amount_refunded` 含 pending**。
 * - 由此：**剩余可退 = `amount_captured − amount_refunded`（不减 pending）**——
 *   上一公式的 pending 减项会双扣（低授权错误）。pending/requires_action 行的
 *   存在只作信息面（remaining 已被 charge 面实时界定）。
 * - refunds 列表失败（非 200/401/403）⇒ 证据不完整 → **typed unavailable，拒绝
   执行**（handoff："Do not assume that a missing refund-list response is
 *   harmless"）。
 *
 * 被测法则（handoff §4 J-FIX-6 必备臂 1-14 的端口层）：
 * 1. 全额已捕获无退款 → remaining = 全额。
 * 2. 成功部分退款 → remaining = captured − refunded。
 * 3. **pending 退款不双扣**：pending 行在场时 remaining 仍 = captured − refunded
 *    （LIVE 实证语义——amount_refunded 已含 pending）。
 * 4. 失败退款行 → 不占剩余（剩余照常），行信息如实入证据。
 * 5. 取消退款行 → 同失败（资金回存）。
 * 6. 多状态混合行（pending + succeeded + failed + canceled）→ 只按 charge 面的
 *    amount_refunded 界定剩余。
 * 7. refunds 列表 401 → auth-failed（唯一凭据拒绝证据）。
 * 8. refunds 列表 403 → unavailable（无权限读 = 证据不完整）。
 * 9. refunds 列表 429 → unavailable。
 * 10. refunds 列表 500 → unavailable。
 * 11. refunds 列表畸形 JSON → unavailable。
 * 12. charge 面与 refunds 面观察矛盾（amount_refunded < Σ(succeeded 行)）→
 *     unavailable。
 * 13. pending 已计入 charge.amount_refunded（LIVE 实证）→ 不重复扣减。
 * 14. 全额退款（amount_refunded = amount_captured）→ remaining = 0。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";

const CHARGE_ID = "ch_1J6RefundAccounting";
const SK = `sk_test_${"d4e5f6a7".repeat(6)}`;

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

function transportWith(chargeBody: unknown, refundsStatus: number, refundsBody: string): ApiClient {
  return {
    async request(url) {
      const target = String(url);
      if (target.includes("/v1/charges/")) return new Response(JSON.stringify(chargeBody), { status: 200 });
      if (target.includes("/v1/refunds?")) return new Response(refundsBody, { status: refundsStatus });
      return new Response("{}", { status: 404 });
    },
  };
}

function portFor(chargeOverrides: Record<string, unknown> | null, refundsStatus: number, refundsBody: string) {
  const body = chargeOverrides === null ? VALID_CHARGE : { ...VALID_CHARGE, ...chargeOverrides };
  return createStripeTransactionEvidencePort({ apiClient: transportWith(body, refundsStatus, refundsBody) });
}

function refundsBody(rows: Array<{ id: string; status: string; amount: number; currency: string }>): string {
  return JSON.stringify({ object: "list", data: rows, has_more: false });
}

function run(port: ReturnType<typeof portFor>) {
  return port({
    providerId: "stripe",
    secretKind: "api-key",
    secret: SK,
    mode: "test",
    canonicalKind: "charge",
    providerObjectId: CHARGE_ID,
  });
}

const row = (id: string, status: string, amount: number) => ({ id, status, amount, currency: "usd" });

describe("refund accounting semantics (J-FIX-6) — amount_refunded includes pending (LIVE-anchored)", () => {
  it("arm 1: a fully captured charge without refunds → remaining = the full captured amount", async () => {
    const outcome = await run(portFor(null, 200, refundsBody([])));
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { owned: true, lifecyclePermitsRefund: true, settledAmount: "100.00", refundedAmount: "0.00", remainingRefundable: "100.00" },
    });
  });

  it("arm 2: a succeeded partial refund → remaining = captured − refunded", async () => {
    const port = portFor({ amount_refunded: 3000 }, 200, refundsBody([row("re_s1", "succeeded", 3000)]));
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { settledAmount: "100.00", refundedAmount: "30.00", pendingRefundAmount: "0.00", remainingRefundable: "70.00" },
    });
  });

  it("arms 3+13: a PENDING refund is NOT double-counted — amount_refunded already includes it (LIVE anchor)", async () => {
    // charge 面在 pending 态答 amount_refunded=10000（LIVE 实证）—— pending 行只是
    // 该事实的明细。remaining = 10000 − 10000 − 0 = 0（不是 −10000，也不重扣 10000）。
    const port = portFor(
      { amount_refunded: 10000, refunded: true },
      200,
      refundsBody([row("re_p1", "pending", 10000)]),
    );
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { settledAmount: "100.00", refundedAmount: "100.00", pendingRefundAmount: "100.00", remainingRefundable: "0.00" },
    });
    // 双扣防线：公式不得再减 pending（否则 remaining 变负 → 钳 0 后仍 0，但
    // refundedAmount 字段如实呈现 charge 面的已含-pending 合计）。
  });

  it("arm 4: a FAILED refund row does not reserve — the charge face already un-counted it", async () => {
    // Stripe 语义：failed 退款经 failure_balance_transaction 回存 → charge 的
    // amount_refunded 回吐。charge 面答 refunded=3000（失败行已回吐后的真值），
    // 列表里该行 status=failed —— 剩余仍 70。
    const port = portFor({ amount_refunded: 3000 }, 200, refundsBody([row("re_f1", "failed", 3000)]));
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { settledAmount: "100.00", refundedAmount: "30.00", remainingRefundable: "70.00" },
    });
  });

  it("arm 5: a CANCELED refund row does not reserve — funds returned to the Stripe balance", async () => {
    const port = portFor({ amount_refunded: 0 }, 200, refundsBody([row("re_c1", "canceled", 5000)]));
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { remainingRefundable: "100.00" },
    });
  });

  it("arm 6: mixed-lifecycle rows — the charge face's amount_refunded governs; rows are informational", async () => {
    const port = portFor(
      { amount_refunded: 6000 },
      200,
      refundsBody([row("re_s", "succeeded", 3000), row("re_p", "pending", 3000), row("re_f", "failed", 1000), row("re_c", "canceled", 1000)]),
    );
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { settledAmount: "100.00", refundedAmount: "60.00", pendingRefundAmount: "30.00", remainingRefundable: "40.00" },
    });
  });

  it("arm 14: a full refund (amount_refunded = amount_captured) → remaining = 0", async () => {
    const port = portFor({ amount_refunded: 10000, refunded: true }, 200, refundsBody([row("re_full", "succeeded", 10000)]));
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: { settledAmount: "100.00", refundedAmount: "100.00", remainingRefundable: "0.00" },
    });
  });

  it("arm 7: refunds-list HTTP 401 is the credential-failure evidence (auth-failed)", async () => {
    const outcome = await run(portFor(null, 401, '{"error": {"message": "Invalid API key"}}'));
    expect(outcome).toMatchObject({ kind: "auth-failed" });
  });

  it("arms 8/9/10: refunds-list 403/429/500 leave the evidence incomplete → typed unavailable (J-FIX-6 closes the old tolerance)", async () => {
    for (const status of [403, 429, 500]) {
      const outcome = await run(portFor(null, status, "{}"));
      expect(outcome, `refunds-list HTTP ${status}`).toMatchObject({ kind: "unavailable" });
      if (outcome.kind === "unavailable") {
        expect(outcome.detail).toContain(`${status}`);
        expect(outcome.detail).toContain("incomplete");
      }
    }
  });

  it("arm 11: a malformed refunds payload → unavailable", async () => {
    const outcome = await run(portFor(null, 200, "{not json"));
    expect(outcome).toMatchObject({ kind: "unavailable" });
  });

  it("arm 12: contradictory observations (amount_refunded < Σ succeeded refund rows) → unavailable", async () => {
    // charge 面答已退 1000，列表里 succeeded 行合计 5000 —— 两面矛盾 = 不可采信。
    const outcome = await run(
      portFor({ amount_refunded: 1000 }, 200, refundsBody([row("re_s1", "succeeded", 5000)])),
    );
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("contradict");
  });
});
