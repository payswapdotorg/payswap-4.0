/**
 * PaySwap P8 §5 —— PayPal 沙盒（sandbox）**写旅程** LIVE conformance（真实
 * api-m.sandbox.paypal.com 网络）。`ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID` /
 * `ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET` 缺席时整组跳过：CI / 电池保持零网络；
 * live 腿只在操作者经 env 供给沙盒凭据对时运行（凭据绝不入库、绝不入日志、
 * 绝不入证据 —— 证据只落结局状态形状）。
 *
 * 真实 API 修正常（live 旅程冻结进适配层的两条 + 一条旅程结构事实）：
 * 1. 空 body 的写 POST 不带 Content-Type → HTTP 415（真实 2026-12-09）—— 适配层
 *    现在对全部写 POST 恒发 `Content-Type: application/json`。
 * 2. HTTP 422（UNPROCESSABLE_ENTITY，如 ORDER_NOT_APPROVED）= 确定性状态错误 =
 *    **provably nothing moved** → typed failed（先于 409 检查；decline 面仍最先 ——
 *    422+INSTRUMENT_DECLINED → declined 不变）。
 * 3. **买家批准是真实的一致性步骤**（事实 §1.2 证伪）：capture 带
 *    `payment_source.paypal.email_address` 并**不**替代批准 —— 真实沙盒回答
 *    HTTP 200 + order status PAYER_ACTION_REQUIRED（payer-action URL 指向真实
 *    结账 UI）。批准发生在受信收款面（生产）或沙盒结账 UI（本旅程：guest 卡
 *    路径真实点击完成）—— 因此旅程分两相：
 *      - **相 A**（默认，全自动）：create → 同键重放 → 诚实读回 CREATED=pending
 *        → 未批准 confirm → typed failed（ORDER_NOT_APPROVED，零资金效果）。
 *      - **相 B**（env `ZCODE_PAYSWAP_PAYPAL_APPROVED_ORDER_ID` 供给一个已在结账
 *        UI 完成买家批准的 order id）：adapter confirm（空 body capture）→ 权威
 *        读回 `settled` 且 settledAmount 与提交金额一致 → refunds.create → 读回
 *        settled —— 资金面往返闭合。
 *    adapter 契约不含 payment_source 字段是**正确的**：那是收款面（buyer 端）的
 *    事，不是商家写 API 的事。
 *
 * 被钉住的验收行（每行都是 P8 写契约的真实 API 证明；handoff §8「at least one
 * genuine money-affecting write」+ §5「sandbox refund 完成即时 ≠ 生产退款时序」）。
 */

import { describe, expect, it } from "vitest";
import {
  createPaypalWriteAdapter,
  type PayswapPaypalCredentialSlot,
} from "../src/payswap/providers/paypal/writeOperations.js";
import type { PayswapProviderSubmission } from "@zcode/shared/payswap";

const LIVE_CLIENT_ID = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID ?? "").trim();
const LIVE_SECRET = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET ?? "").trim();
const APPROVED_ORDER_ID = (process.env.ZCODE_PAYSWAP_PAYPAL_APPROVED_ORDER_ID ?? "").trim();
const APPROVED_AMOUNT = (process.env.ZCODE_PAYSWAP_PAYPAL_APPROVED_AMOUNT ?? "12.34").trim();
const API_BASE = "https://api-m.sandbox.paypal.com";

const KEY = `p8live${Date.now().toString(36)}${"0".repeat(6)}`.slice(0, 40) + Date.now().toString(36);

function slot(): PayswapPaypalCredentialSlot {
  return { connectedAccountId: "conn_live", providerAccountId: "app_live", environment: "sandbox" };
}

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "3.0.0",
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

async function bearerToken(): Promise<string> {
  const response = await fetch(`${API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${LIVE_CLIENT_ID}:${LIVE_SECRET}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { access_token?: string };
  const token = body.access_token ?? "";
  expect(token.length).toBeGreaterThan(10);
  return token;
}

const LIVE_READY = LIVE_CLIENT_ID.length > 0 && LIVE_SECRET.length > 0;
const PHASE_B = LIVE_READY && APPROVED_ORDER_ID.length > 0;
const suite = LIVE_READY ? describe : describe.skip;

suite("payswap paypal sandbox LIVE write conformance (real api-m.sandbox.paypal.com; env-provisioned pair only)", () => {
  it(
    "phase A — create, idempotent replay, honest read-back, unapproved-capture typed refusal",
    { timeout: 180_000 },
    async () => {
      const adapter = createPaypalWriteAdapter({
        resolveCredential: (s: PayswapPaypalCredentialSlot) =>
          s.environment === "sandbox" ? { clientId: LIVE_CLIENT_ID, clientSecret: LIVE_SECRET } : null,
        resolveAccount: (idempotencyKey: string) =>
          idempotencyKey.startsWith("p8live") ? slot() : null,
      });

      // ---- A1) collections.create（真实 order）----
      const created = await adapter.submit(submission());
      expect(created.kind).toBe("submitted");
      if (created.kind !== "submitted") throw new Error("create did not submit");
      expect(created.providerRef.canonicalKind).toBe("collection");
      const orderId = created.providerRef.providerObjectId;
      expect(orderId.length).toBeGreaterThan(10);

      // ---- A2) 幂等重放：同 PayPal-Request-Id → 同一 order id ----
      const replayed = await adapter.submit(submission());
      expect(replayed.kind).toBe("submitted");
      if (replayed.kind !== "submitted") throw new Error("replay did not submit");
      expect(replayed.providerRef.providerObjectId).toBe(orderId);

      // ---- A3) 诚实读回：CREATED = pending（绝不 settled）----
      const createdReadBack = await adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "collection", providerObjectId: orderId },
      });
      expect(createdReadBack.kind).toBe("pending");

      // ---- A4) confirm 无 body：未批准 → typed failed（ORDER_NOT_APPROVED，零资金效果）----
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
    },
  );

  it(
    "phase B — buyer-approved order: capture, settled read-back, refund, refund read-back",
    { timeout: 180_000, skip: !PHASE_B },
    async () => {
      const adapter = createPaypalWriteAdapter({
        resolveCredential: (s: PayswapPaypalCredentialSlot) =>
          s.environment === "sandbox" ? { clientId: LIVE_CLIENT_ID, clientSecret: LIVE_SECRET } : null,
        resolveAccount: (idempotencyKey: string) =>
          idempotencyKey.startsWith("p8live") ? slot() : null,
      });

      // ---- B1) collections.confirm：APPROVED 订单空 body capture（自动捕获）----
      const confirmed = await adapter.submit(
        submission({
          operation: "collections.confirm",
          operationId: "paypal:collections.confirm:leg_b_1",
          idempotencyKey: `${KEY}_c`,
          amount: null,
          captureMethod: null,
          object: { canonicalKind: "collection", providerObjectId: APPROVED_ORDER_ID },
        }),
      );
      const confirmedDetail =
        confirmed.kind === "submitted" || confirmed.kind === "unknown"
          ? "note" in confirmed && confirmed.note ? confirmed.note : ""
          : "code" in confirmed ? confirmed.code : "";
      expect(`confirmed:${confirmed.kind} ${confirmedDetail}`.trim()).toMatch(/^confirmed:(submitted|unknown)( |$)/);

      // ---- B2) 权威读回：capture 后 COMPLETED → settled 且金额一致 ----
      let settledReadBack = await adapter.readBack({
        idempotencyKey: `${KEY}_cb`,
        providerRef: { canonicalKind: "collection", providerObjectId: APPROVED_ORDER_ID },
      });
      // capture 可能瞬时 PENDING —— 轮询至终态（测试内小循环，非生产重试）。
      for (let i = 0; i < 6 && settledReadBack.kind === "pending"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        settledReadBack = await adapter.readBack({
          idempotencyKey: `${KEY}_cb`,
          providerRef: { canonicalKind: "collection", providerObjectId: APPROVED_ORDER_ID },
        });
      }
      expect(settledReadBack.kind).toBe("settled");
      if (settledReadBack.kind !== "settled") throw new Error("order not settled after capture");
      expect(settledReadBack.settledAmount).toEqual({ value: APPROVED_AMOUNT, currency: "USD" });

      // ---- B3) capture 引用（canonicalKind "charge"）：来自 order 权威载荷（
      //         生产等价物 = durable dispatch ref / 证据；测试里以 order id 取回）----
      const token = await bearerToken();
      const orderResponse = await fetch(
        `${API_BASE}/v2/checkout/orders/${encodeURIComponent(APPROVED_ORDER_ID)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(orderResponse.status).toBe(200);
      const orderBody = (await orderResponse.json()) as {
        purchase_units?: ReadonlyArray<{ payments?: { captures?: ReadonlyArray<{ id?: string; status?: string }> } }>;
      };
      const capture = orderBody.purchase_units?.[0]?.payments?.captures?.[0];
      if (capture?.id === undefined || capture.status !== "COMPLETED") {
        throw new Error(`capture not present/complete after B2: ${capture?.status ?? "none"}`);
      }

      // ---- B4) refunds.create：对 capture 真实退款（canonicalKind "charge"）----
      const refunded = await adapter.submit(
        submission({
          operation: "refunds.create",
          operationId: "paypal:refunds.create:leg_b_1",
          idempotencyKey: `${KEY}_r`,
          amount: null,
          captureMethod: null,
          object: { canonicalKind: "charge", providerObjectId: capture.id },
        }),
      );
      expect(refunded.kind).toBe("submitted");
      if (refunded.kind !== "submitted") {
        const detail = "code" in refunded ? refunded.code : "";
        throw new Error(`refund did not submit: ${refunded.kind} ${detail}`);
      }
      expect(refunded.providerRef.canonicalKind).toBe("refund");

      // ---- B5) 退款读回：settled 且金额 = 全额（§5：沙盒即时 ≠ 生产时序）----
      const refundReadBack = await adapter.readBack({
        idempotencyKey: `${KEY}_r`,
        providerRef: refunded.providerRef,
      });
      expect(refundReadBack.kind).toBe("settled");
      if (refundReadBack.kind !== "settled") throw new Error("refund not settled");
      expect(refundReadBack.settledAmount).toEqual({ value: APPROVED_AMOUNT, currency: "USD" });
    },
  );
});
