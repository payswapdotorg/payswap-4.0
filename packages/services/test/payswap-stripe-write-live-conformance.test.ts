/**
 * PaySwap P8 §4 —— Stripe 沙盒（test mode）**写旅程** LIVE conformance（真实
 * api.stripe.com 网络）。`ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY` 缺席时整组跳过：
 * CI / 电池保持零网络；live 腿只在操作者经 env 供给 test 秘密键时运行（凭据绝不
 * 入库、绝不入日志、绝不入证据 —— 证据只落结局状态形状）。
 *
 * 被钉住的验收行（每行都是 P8 写契约的真实 API 证明；handoff §4「one real Stripe
 * sandbox test journey before closing Stripe's provider lane」）：
 * 1. **collections.create**：真实 POST /v1/payment_intents（Idempotency-Key =
 *    契约幂等键，metadata 携带 operation/leg/authorization 引用）→ `submitted`
 *    （PI id 在案；HTTP 200 收悉 ≠ 结算）。
 * 2. **collections.confirm**（自动捕获 = 结算路径）：同一 PI 上真实 confirm
 *    （test 支付方式 pm_card_visa）→ submitted；读回 `succeeded` 且
 *    settledAmount 与提交金额一致 —— 权威 provider 读回 + 金额对账面（§2B）。
 * 3. **refunds.create**（全额退款）：真实 POST /v1/refunds（payment_intent 引用）
 *    → submitted；读回 `succeeded`，settledAmount = 全额 → 资金面往返闭合。
 * 4. **读回缺席面**：伪造对象 id 的读回 → 404 → `no-record`（不猜）。
 * 5. **幂等重放**：同键重复 create → provider 去重返回同一 PI id（同键同后果，
 *    无第二次资金效果 —— 重试法则的 provider 侧证明）。
 */

import { describe, expect, it } from "vitest";
import { createStripeWriteAdapter, type PayswapStripeCredentialSlot } from "../src/payswap/providers/stripe/writeOperations.js";
import { buildPayswapCheckoutReturnSuccessUrl, type PayswapProviderSubmission } from "@zcode/shared/payswap";

const LIVE_SECRET = (process.env.ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY ?? "").trim();

const KEY = `p8live_${"0".repeat(8)}${Date.now().toString(36)}`.slice(0, 40) + Date.now().toString(36);
// 本旅程直接作用在**平台自己的账户**上（Stripe-Account: 自有 id = 合法的自引用）；
// 连接账户 journey 需要 platform 先在沙盒创建 connected account（§4 Connect 项）。
const ACCOUNT = "acct_1FPs7UAkPdhgtN6I";

function slot(): PayswapStripeCredentialSlot {
  return { connectedAccountId: "conn_live", providerAccountId: ACCOUNT, environment: "sandbox" };
}

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "5.2.0",
    operation: "collections.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_live",
    providerAccountId: ACCOUNT,
    principalId: "prn_live",
    legId: "leg_live_1",
    operationId: "stripe:collections.create:leg_live_1",
    authorizationId: "auth_live_1",
    route: { intentId: "int_live", intentRevision: 1, routeId: "rt_live", legId: "leg_live_1" },
    amount: { value: "12.34", currency: "USD" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  };
}

(LIVE_SECRET.startsWith("sk_test_") || LIVE_SECRET.startsWith("rk_test_") ? describe : describe.skip)(
  "payswap stripe sandbox LIVE write conformance (real api.stripe.com; env-provisioned test key only)",
  () => {
    it("pins the write journey rows against the real Stripe test-mode API", { timeout: 120_000 }, async () => {
      const adapter = createStripeWriteAdapter({
        resolveCredential: (s: PayswapStripeCredentialSlot) => (s.environment === "sandbox" ? LIVE_SECRET : null),
        collectionSuccessUrl: buildPayswapCheckoutReturnSuccessUrl(),
        resolveAccount: (key: string) => {
          if (key !== KEY) return key.startsWith("p8live_") ? slot() : null;
          const plan = submission();
          return { ...slot(), checkout: {
            approvedAmount: plan.amount,
            idempotency_key: key, operation_id: plan.operationId,
            leg_id: plan.legId, authorization_id: plan.authorizationId,
          } };
        },
      });

      // ---- 0) J-FIX-13：automatic 捕获 = Checkout Session 机制（客户托管页）----
      // Checkout owns the Session. Its PaymentIntent may not exist yet.
      // providerStatus = 会话状态（"open" —— 区别于 PI 路径的 requires_payment_method）。
      const checkout = await adapter.submit(submission());
      expect(checkout.kind === "submitted" || checkout.kind === "unknown").toBe(true);
      if (checkout.kind !== "submitted") {
        // 实况旅记（无凭据材料）：typed 拒绝码 / provider 消息并入断言文本。
        const detail = `${"code" in checkout ? checkout.code : ""} ${
          "message" in checkout && checkout.message ? checkout.message : ""
        }`;
        throw new Error(`checkout session create did not submit: ${detail}`);
      }
      expect(checkout.providerRef.canonicalKind).toBe("collection");
      const sessionId = checkout.providerRef.providerObjectId;
      expect(sessionId.startsWith("cs_")).toBe(true);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: checkout.providerRef }))
        .toMatchObject({ kind: "pending", providerStatus: "open:unpaid" });
      expect(checkout.providerStatus).toBe("open");

      // ---- 1) collections.create（manual 捕获 = PaymentIntent 路径；J-FIX-13 后
      //         automatic 走 checkout 会话 —— 本行钉住 manual 面的既有旅程）----
      const created = await adapter.submit(submission({ captureMethod: "manual", idempotencyKey: `${KEY}_m`, operationId: "stripe:collections.create:leg_live_m" }));
      // 拒绝码 + provider 消息并入断言文本（无凭据材料 —— 只读结局形状）。
      const createdDetail =
        created.kind === "submitted"
          ? ""
          : `${"code" in created ? created.code : ""} ${
              "message" in created && created.message ? created.message : ""
            }`;
      expect(`${created.kind} ${createdDetail}`.trim()).toBe("submitted");
      if (created.kind !== "submitted") throw new Error("create did not submit");
      expect(created.providerRef.canonicalKind).toBe("collection");
      const manualIntentId = created.providerRef.providerObjectId;
      expect(manualIntentId.startsWith("pi_")).toBe(true);

      // ---- 5) 幂等重放：同键重复 create → 同一对象（provider 去重）----
      const replayed = await adapter.submit(submission());
      expect(replayed.kind).toBe("submitted");
      if (replayed.kind !== "submitted") throw new Error("replay did not submit");
      expect(replayed.providerRef.providerObjectId).toBe(sessionId);

      // ---- 2) 收款面模拟：客户完成支付（生产中发生在受信收款 UI / Checkout ——
      //         adapter 不携带支付方式字段，契约正确；测试经 API 把 test 卡挂到
      //         PI 上，等价于收款面完成的那一步）----
      const attachResponse = await fetch(
        `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(manualIntentId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${LIVE_SECRET}`,
            "Content-Type": "application/x-www-form-urlencoded",
            "Idempotency-Key": `${KEY}_attach`,
          },
          body: new URLSearchParams({ payment_method: "pm_card_visa" }).toString(),
        },
      );
      expect(attachResponse.status).toBe(200);

      // ---- 2b) collections.confirm（自动捕获 → 结算路径）----
      const confirmed = await adapter.submit(
        submission({
          operation: "collections.confirm",
          operationId: "stripe:collections.confirm:leg_live_1",
          idempotencyKey: `${KEY}_c`,
          amount: null,
          captureMethod: null,
          object: { canonicalKind: "collection", providerObjectId: manualIntentId },
        }),
      );
      // confirm 的资金面：succeeded 或已进入结算路径；其他状态如实呈现。
      const confirmedDetail =
        confirmed.kind === "submitted" || confirmed.kind === "unknown"
          ? ""
          : `${"code" in confirmed ? confirmed.code : ""} ${"providerStatus" in confirmed ? confirmed.providerStatus : ""} ${"message" in confirmed && confirmed.message ? confirmed.message : ""}`;
      expect(`confirmed:${confirmed.kind} ${confirmedDetail}`.trim()).toMatch(/^confirmed:(submitted|unknown|declined)( |$)/);

      // ---- 3) 读回：PaymentIntent 权威状态（金额对账锚）----
      let intentReadBack = await adapter.readBack({
        idempotencyKey: `${KEY}_c`,
        providerRef: { canonicalKind: "collection", providerObjectId: manualIntentId },
      });
      // 自动捕获确认可能瞬时 processing —— 轮询至终态（测试内小循环，非生产重试）。
      for (let i = 0; i < 10 && intentReadBack.kind === "pending"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        intentReadBack = await adapter.readBack({
          idempotencyKey: `${KEY}_c`,
          providerRef: { canonicalKind: "collection", providerObjectId: manualIntentId },
        });
      }
      expect(intentReadBack.kind).toBe("settled");
      if (intentReadBack.kind !== "settled") throw new Error("intent not settled");
      expect(intentReadBack.settledAmount).toEqual({ value: "12.34", currency: "USD" });

      // ---- 4) 全额退款 → 读回 settled 且金额一致 ----
      const refund = await adapter.submit(
        submission({
          operation: "refunds.create",
          operationId: "stripe:refunds.create:leg_live_1",
          idempotencyKey: `${KEY}_r`,
          amount: null,
          captureMethod: null,
          object: { canonicalKind: "collection", providerObjectId: manualIntentId },
        }),
      );
      expect(refund.kind).toBe("submitted");
      if (refund.kind !== "submitted") throw new Error("refund did not submit");
      expect(refund.providerRef.canonicalKind).toBe("refund");
      const refundReadBack = await adapter.readBack({
        idempotencyKey: `${KEY}_r`,
        providerRef: refund.providerRef,
      });
      expect(refundReadBack.kind).toBe("settled");
      if (refundReadBack.kind !== "settled") throw new Error("refund not settled");
      expect(refundReadBack.settledAmount).toEqual({ value: "12.34", currency: "USD" });

      // ---- 5) 读回缺席面：伪造 id → no-record（不猜）----
      const missing = await adapter.readBack({
        idempotencyKey: `${KEY}_x`,
        providerRef: { canonicalKind: "collection", providerObjectId: `pi_${"0".repeat(24)}` },
      });
      expect(missing.kind).toBe("no-record");
    });
  },
);
