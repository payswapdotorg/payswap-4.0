/**
 * PaySwap P8 §5 —— PayPal 沙盒（sandbox）**写旅程** LIVE conformance（真实
 * api-m.sandbox.paypal.com 网络）。`ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID` /
 * `ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET` 缺席时整组跳过：CI / 电池保持零网络；
 * live 腿只在操作者经 env 供给沙盒凭据对时运行（凭据绝不入库、绝不入日志、
 * 绝不入证据 —— 证据只落结局状态形状）。
 *
 * 被钉住的验收行（每行都是 P8 写契约的真实 API 证明；handoff §8「at least one
 * genuine money-affecting write」+ §5「sandbox refund 完成即时 ≠ 生产退款时序」）：
 * 1. **collections.create**：真实 POST /v2/checkout/orders（PayPal-Request-Id =
 *    契约幂等键）→ `submitted`（order id 在案；HTTP 收悉 ≠ 结算）。
 * 2. **幂等重放**：同 PayPal-Request-Id 重复 create → 同一 order id（provider
 *    去重 —— 重试法则的 provider 侧证明）。
 * 3. **诚实读回**：GET /v2/checkout/orders/{id} → status CREATED → `pending`
 *    （未获买家批准 —— 绝不 settled）。
 * 4. **confirm 无 body**：买家未批准 → ORDER_NOT_APPROVED → typed 拒绝
 *    （declined/failed —— 证明零资金效果）。
 * 5. **收款面模拟（direct API，有据）**：capture 带 payment_source.paypal
 *    （沙盒买家邮箱）= 买家批准那一步（生产发生在受信收款 UI —— adapter 不携带
 *    payment_source 字段，契约正确）→ COMPLETED → 权威读回 `settled` 且
 *    settledAmount 与提交金额一致。
 * 6. **refunds.create**：对 capture 引用（canonicalKind "charge"）真实退款 →
 *    submitted → 读回 settled。
 */

import { describe, expect, it } from "vitest";
import {
  createPaypalWriteAdapter,
  type PayswapPaypalCredentialSlot,
} from "../src/payswap/providers/paypal/writeOperations.js";
import type { PayswapProviderSubmission } from "@zcode/shared/payswap";

const LIVE_CLIENT_ID = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID ?? "").trim();
const LIVE_SECRET = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET ?? "").trim();
const SANDBOX_BUYER_EMAIL = "sb-afiqm336954@personal.example.com";
const API_BASE = "https://api-m.sandbox.paypal.com";

const KEY = `p8live${Date.now().toString(36)}${"0".repeat(6)}`.slice(0, 40) + Date.now().toString(36);

function slot(): PayswapPaypalCredentialSlot {
  return { connectedAccountId: "conn_live", providerAccountId: "app_live", environment: "sandbox" };
}

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "2.0.0",
    operation: "collections.create",
    provider: "paypal",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_live",
    providerAccountId: "app_live",
    principalId: "prn_live",
    legId: "leg_live_1",
    operationId: "paypal:collections.create:leg_live_1",
    authorizationId: "auth_live_1",
    route: { intentId: "int_live", intentRevision: 1, routeId: "rt_live", legId: "leg_live_1" },
    amount: { value: "12.34", currency: "USD" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  };
}

/** 沙盒买家批准模拟 + capture（checkout 面那一步；返回 capture id）。 */
async function checkoutSurfaceCapture(orderId: string, accessToken: string): Promise<string> {
  const response = await fetch(`${API_BASE}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      // 买家批准模拟（沙盒）：payment_source.paypal.email_address = 沙盒买家。
      "PayPal-Request-Id": `${KEY}_approve`,
    },
    body: JSON.stringify({
      payment_source: { paypal: { email_address: SANDBOX_BUYER_EMAIL } },
    }),
  });
  const body = (await response.json()) as {
    status?: string;
    purchase_units?: ReadonlyArray<{ payments?: { captures?: ReadonlyArray<{ id?: string; status?: string }> } }>;
    details?: ReadonlyArray<{ issue?: string }>;
  };
  if (response.status !== 201 && response.status !== 200) {
    throw new Error(
      `checkout-surface capture did not complete: HTTP ${response.status} ${
        body.details?.[0]?.issue ?? ""
      }`,
    );
  }
  const capture = body.purchase_units?.[0]?.payments?.captures?.[0];
  if (capture?.id === undefined || capture.status !== "COMPLETED") {
    throw new Error(`checkout-surface capture incomplete: ${capture?.status ?? "no capture"}`);
  }
  return capture.id;
}

(LIVE_CLIENT_ID.length > 0 && LIVE_SECRET.length > 0 ? describe : describe.skip)(
  "payswap paypal sandbox LIVE write conformance (real api-m.sandbox.paypal.com; env-provisioned pair only)",
  () => {
    it(
      "pins the write journey rows against the real PayPal sandbox API",
      { timeout: 180_000 },
      async () => {
        const adapter = createPaypalWriteAdapter({
          resolveCredential: (s: PayswapPaypalCredentialSlot) =>
            s.environment === "sandbox" ? { clientId: LIVE_CLIENT_ID, clientSecret: LIVE_SECRET } : null,
          resolveAccount: (idempotencyKey: string) =>
            idempotencyKey.startsWith("p8live") ? slot() : null,
        });

        // ---- 1) collections.create（真实 order）----
        const created = await adapter.submit(submission());
        expect(created.kind).toBe("submitted");
        if (created.kind !== "submitted") throw new Error("create did not submit");
        expect(created.providerRef.canonicalKind).toBe("collection");
        const orderId = created.providerRef.providerObjectId;
        expect(orderId.length).toBeGreaterThan(10);

        // ---- 2) 幂等重放：同 PayPal-Request-Id → 同一 order id ----
        const replayed = await adapter.submit(submission());
        expect(replayed.kind).toBe("submitted");
        if (replayed.kind !== "submitted") throw new Error("replay did not submit");
        expect(replayed.providerRef.providerObjectId).toBe(orderId);

        // ---- 3) 诚实读回：CREATED = pending（绝不 settled）----
        const createdReadBack = await adapter.readBack({
          idempotencyKey: KEY,
          providerRef: { canonicalKind: "collection", providerObjectId: orderId },
        });
        expect(createdReadBack.kind).toBe("pending");

        // ---- 4) confirm 无 body：未批准 → typed 拒绝（零资金效果）----
        const unapproved = await adapter.submit(
          submission({
            operation: "collections.confirm",
            operationId: "paypal:collections.confirm:leg_live_1",
            idempotencyKey: `${KEY}_c0`,
            amount: null,
            captureMethod: null,
            object: { canonicalKind: "collection", providerObjectId: orderId },
          }),
        );
        const unapprovedDetail =
          unapproved.kind === "declined" || unapproved.kind === "failed"
            ? "code" in unapproved ? unapproved.code : ""
            : "note" in unapproved && unapproved.note ? unapproved.note : "";
        expect(`unapproved:${unapproved.kind} ${unapprovedDetail}`.trim()).toMatch(/^unapproved:(declined|failed)( |$)/);

        // ---- 5) 收款面模拟（direct API）→ capture id → 权威读回 settled ----
        const tokenResponse = await fetch(`${API_BASE}/v1/oauth2/token`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${LIVE_CLIENT_ID}:${LIVE_SECRET}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
        });
        expect(tokenResponse.status).toBe(200);
        const tokenBody = (await tokenResponse.json()) as { access_token?: string };
        const accessToken = tokenBody.access_token ?? "";
        expect(accessToken.length).toBeGreaterThan(10);
        const captureId = await checkoutSurfaceCapture(orderId, accessToken);

        const settledReadBack = await adapter.readBack({
          idempotencyKey: `${KEY}_c`,
          providerRef: { canonicalKind: "collection", providerObjectId: orderId },
        });
        expect(settledReadBack.kind).toBe("settled");
        if (settledReadBack.kind !== "settled") throw new Error("order not settled after capture");
        expect(settledReadBack.settledAmount).toEqual({ value: "12.34", currency: "USD" });

        // ---- 6) refunds.create：capture 引用（canonicalKind "charge"）----
        const refunded = await adapter.submit(
          submission({
            operation: "refunds.create",
            operationId: "paypal:refunds.create:leg_live_1",
            idempotencyKey: `${KEY}_r`,
            amount: null,
            captureMethod: null,
            object: { canonicalKind: "charge", providerObjectId: captureId },
          }),
        );
        expect(refunded.kind).toBe("submitted");
        if (refunded.kind !== "submitted") {
          const detail =
            "code" in refunded ? refunded.code : "";
          throw new Error(`refund did not submit: ${refunded.kind} ${detail}`);
        }
        expect(refunded.providerRef.canonicalKind).toBe("refund");
        const refundReadBack = await adapter.readBack({
          idempotencyKey: `${KEY}_r`,
          providerRef: refunded.providerRef,
        });
        expect(refundReadBack.kind).toBe("settled");
        if (refundReadBack.kind !== "settled") throw new Error("refund not settled");
        expect(refundReadBack.settledAmount).toEqual({ value: "12.34", currency: "USD" });
      },
    );
  },
);
