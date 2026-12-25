/**
 * PaySwap P8 wave J **J-FIX-9** —— 受信退款目标解析 LIVE conformance（真实
 * api.stripe.com 网络）。`ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY` 缺席时整组跳过：
 * CI / 电池保持零网络；live 腿只在操作者经 env 供给 test 秘密键时运行（凭据绝不
 * 入库、绝不入日志、绝不入证据 —— 证据只落结局状态形状）。
 *
 * 被钉住的验收行（handoff DoD：真实连接的 Stripe 沙盒账户能合法地授权 collection
 * 与 refund —— 退款目标解析半必须对真实 API 形状成立）：
 * 1. **collection → latest_charge → charge 两段权威读回**：真实 POST
 *    /v1/payment_intents（confirm=true + pm_card_visa = 自动捕获结算路径）→ 以
 *    PI id 走端口 collection 解析 → bound 投影绑定真实 charge id，会计面
 *    （settled/refunded/remaining）与创建金额一致。
 * 2. **chargeless collection**：未确认 PI（latest_charge = null，文档锚）→
 *    owned 在案 + lifecyclePermitsRefund=false（款项未动 —— 门答
 *    transaction_binding_invalid，typed fail-closed）。
 * 3. **缺席目标**：不存在的 PI id → unbound（跨账户/不存在无存在性泄露）。
 */

import { describe, expect, it } from "vitest";
import { createStripeTransactionEvidencePort } from "../src/payswap/providers/stripe/transactionEvidence.js";

const LIVE_SECRET = (process.env.ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY ?? "").trim();
// test 模式两类键均可（sk_test_ 全权限 / rk_test_ 受限统一键）—— 解析半只需要
// PI 写 + 三面读；受限键缺权限会在 API 层红（门永不掩盖真实失败）。live 键拒绝。
const LIVE_KEY_CLASS_OK = LIVE_SECRET.startsWith("sk_test_") || LIVE_SECRET.startsWith("rk_test_");

(LIVE_KEY_CLASS_OK ? describe : describe.skip)(
  "payswap J-FIX-9 refund target resolution LIVE conformance (real api.stripe.com; env-provisioned test-mode key only)",
  () => {
    it("resolves a real confirmed payment intent to its latest charge and pins the accounting faces", { timeout: 120_000 }, async () => {
      const port = createStripeTransactionEvidencePort({});
      const idempotencyKey = `jfix9live_${Date.now().toString(36)}`;

      // ---- 真实创建 + 确认（自动捕获 = 结算路径；test 支付方式 pm_card_visa）----
      const created = await fetch("https://api.stripe.com/v1/payment_intents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${LIVE_SECRET}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "Idempotency-Key": idempotencyKey,
        },
        body: new URLSearchParams({
          amount: "5000",
          currency: "usd",
          payment_method: "pm_card_visa",
          confirm: "true",
        }),
      });
      expect(created.status).toBe(200);
      const createdBody = (await created.json()) as { id: string; latest_charge: string | null };
      expect(createdBody.id).toMatch(/^pi_/);
      expect(createdBody.latest_charge).toMatch(/^ch_/);

      // ---- 受信解析：collection 目标 → 端口两段读回 → 绑定 charge 投影 ----
      const outcome = await port({
        providerId: "stripe",
        secretKind: "api-key",
        secret: LIVE_SECRET,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: createdBody.id,
      });
      expect(outcome).toMatchObject({
        kind: "bound",
        transaction: {
          providerObjectId: createdBody.latest_charge,
          canonicalKind: "charge",
          owned: true,
          lifecyclePermitsRefund: true,
          currency: "USD",
          settledAmount: "50.00",
          refundedAmount: "0.00",
          remainingRefundable: "50.00",
        },
      });
    });

    it("resolves a real unconfirmed payment intent (latest_charge null) to owned-but-not-refundable", { timeout: 120_000 }, async () => {
      const port = createStripeTransactionEvidencePort({});
      const idempotencyKey = `jfix9idle_${Date.now().toString(36)}`;

      const created = await fetch("https://api.stripe.com/v1/payment_intents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${LIVE_SECRET}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "Idempotency-Key": idempotencyKey,
        },
        body: new URLSearchParams({ amount: "5000", currency: "usd" }),
      });
      expect(created.status).toBe(200);
      const createdBody = (await created.json()) as { id: string; latest_charge: string | null };
      expect(createdBody.latest_charge).toBeNull();

      const outcome = await port({
        providerId: "stripe",
        secretKind: "api-key",
        secret: LIVE_SECRET,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: createdBody.id,
      });
      expect(outcome).toMatchObject({
        kind: "bound",
        transaction: {
          providerObjectId: createdBody.id,
          canonicalKind: "collection",
          owned: true,
          lifecyclePermitsRefund: false,
          currency: "USD",
        },
      });
      if (outcome.kind !== "bound") return;
      expect(outcome.transaction.remainingRefundable).toBeUndefined();
    });

    it("answers unbound for a payment intent id that does not exist under this connected account", { timeout: 120_000 }, async () => {
      const port = createStripeTransactionEvidencePort({});
      const outcome = await port({
        providerId: "stripe",
        secretKind: "api-key",
        secret: LIVE_SECRET,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: `pi_${"0".repeat(24)}`,
      });
      expect(outcome).toMatchObject({ kind: "unbound" });
    });
  },
);
