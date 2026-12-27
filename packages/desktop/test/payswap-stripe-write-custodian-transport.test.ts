import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ApiRequestInit } from "@zcode/shared";
import { CUSTODIAN_SECRET_MARKER } from "@zcode/services/node";
import { createStripeWriteCustodianApiClient } from "../src/main/payswap/stripeWriteCustodianTransport.js";
import { createStripeWriteAdapter } from "@zcode/services/node";
import type { PayswapProviderSubmission } from "@zcode/shared/payswap";

/**
 * J-MVP-2（Fix B）—— Stripe 写面托管路由 transport 的法则电池。
 *
 * 缺陷根因（trace GAP 1/5）：生产写适配层在 custodian-required 的 Windows 下走
 * legacy 凭据读 + 直连 fetch —— 托管模式下该凭据文件从未持有密钥（写腿必死），
 * 且明文物化进 main。修复后：凭据 = 标记占位符；transport 按方法分派托管代理
 * （POST → stripePost 闭集；GET → get 路径闭集），真实 Bearer 只在 SYSTEM 服务
 * 内按槽补。
 */

const STORAGE_KEY = "payswap:psp:stripe:11111111-2222-4333-8444-555555555555:api-key";
const MARKER_CREDENTIAL = `sk_test_${CUSTODIAN_SECRET_MARKER}:${STORAGE_KEY}`;

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "5.2.0",
    operation: "collections.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: "idem_test_key_0000000000000001",
    attempt: 1,
    connectedAccountId: "11111111-2222-4333-8444-555555555555",
    providerAccountId: "acct_1FPs7UAkPdhgtN6I",
    principalId: "local-desktop-principal",
    workspaceId: "ws",
    legId: "leg-direct:intent-1",
    operationId: "op-1",
    authorizationId: "auth-1",
    route: { intentId: "intent-1", intentRevision: 1, routeId: "direct:intent-1", legId: "leg-direct:intent-1" },
    amount: { value: "25.00", currency: "USD" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  } as PayswapProviderSubmission;
}

describe("stripe write custodian transport (J-MVP-2 Fix B)", () => {
  it("law 1: a POST with the marker credential routes to bridge.stripePost — slot from the marker, Idempotency-Key/Stripe-Account from the request headers, response re-cast", async () => {
    const stripePostCalls: Array<Record<string, unknown>> = [];
    const transport = createStripeWriteCustodianApiClient({
      bridge: {
        async stripePost(input) {
          stripePostCalls.push({ ...input });
          return { status: 200, body: JSON.stringify({ id: "cs_test_123", status: "open" }) };
        },
      } as never,
    });
    const init: ApiRequestInit = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MARKER_CREDENTIAL}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": "idem_test_key_0000000000000001",
        "Stripe-Account": "acct_1FPs7UAkPdhgtN6I",
      },
      body: "mode=payment&line_items%5B0%5D%5Bquantity%5D=1",
      timeoutMs: 20_000,
    };
    const response = await transport.request("https://api.stripe.com/v1/checkout/sessions", init);
    expect(stripePostCalls).toHaveLength(1);
    expect(stripePostCalls[0]).toMatchObject({
      path: "/v1/checkout/sessions",
      slot: STORAGE_KEY,
      account: "acct_1FPs7UAkPdhgtN6I",
      idempotencyKey: "idem_test_key_0000000000000001",
      body: "mode=payment&line_items%5B0%5D%5Bquantity%5D=1",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id?: string };
    expect(body.id).toBe("cs_test_123");
  });

  it("law 2: a GET read-back routes to bridge.get with path+query and the optional account — never to fetch", async () => {
    const getCalls: Array<Record<string, unknown>> = [];
    const transport = createStripeWriteCustodianApiClient({
      bridge: {
        async get(path, slot, host, account) {
          getCalls.push({ path, slot, host, account });
          return {
            status: 200,
            body: JSON.stringify({ id: "cs_test_123", status: "complete", payment_status: "paid" }),
          };
        },
      } as never,
    });
    const response = await transport.request(
      "https://api.stripe.com/v1/checkout/sessions/cs_test_123?expand%5B0%5D=payment_intent",
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${MARKER_CREDENTIAL}`,
          "Stripe-Account": "acct_1FPs7UAkPdhgtN6I",
        },
        timeoutMs: 20_000,
      },
    );
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0]).toMatchObject({
      path: "/v1/checkout/sessions/cs_test_123?expand%5B0%5D=payment_intent",
      slot: STORAGE_KEY,
      host: "api.stripe.com",
      account: "acct_1FPs7UAkPdhgtN6I",
    });
    expect(response.status).toBe(200);
  });

  it("law 3: a request without the custodian marker throws — a real credential is never allowed to flow through fetch from this transport", async () => {
    const transport = createStripeWriteCustodianApiClient({ bridge: {} as never });
    await expect(
      transport.request("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { Authorization: "Bearer sk_test_realMaterialMustNeverFlow" },
        body: "mode=payment",
      }),
    ).rejects.toThrow(/custodian-managed credential marker/);
  });

  it("law 4: a custodian transport failure (status 0) re-casts to 502 — the adapter answers unknown, never failed (an in-flight POST must not be reported as failed)", async () => {
    const transport = createStripeWriteCustodianApiClient({
      bridge: {
        async stripePost() {
          return { status: 0, body: "custodian-unavailable" };
        },
      } as never,
    });
    const response = await transport.request("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${MARKER_CREDENTIAL}` },
      body: "mode=payment",
    });
    expect(response.status).toBe(502);
  });

  it("law 5: adapter integration — the marker credential passes the environment gate and the whole submit POST rides the custodian transport (zero direct fetch, zero materialized secret)", async () => {
    const stripePostCalls: Array<Record<string, unknown>> = [];
    const transport = createStripeWriteCustodianApiClient({
      bridge: {
        async stripePost(input) {
          stripePostCalls.push({ ...input });
          return {
            status: 200,
            body: JSON.stringify({
              id: "cs_test_123", object: "checkout.session", mode: "payment", livemode: false,
              status: "open",
              url: "https://checkout.stripe.com/c/pay/cs_test_123",
            }),
          };
        },
      } as never,
    });
    const adapter = createStripeWriteAdapter({
      apiClient: transport,
      collectionSuccessUrl: "https://127.0.0.1:0/payswap-checkout/return",
      resolveCredential: async () => MARKER_CREDENTIAL,
    });
    const outcome = await adapter.submit(submission());
    expect(outcome.kind).toBe("submitted");
    expect(stripePostCalls).toHaveLength(1);
    expect(stripePostCalls[0]).toMatchObject({
      path: "/v1/checkout/sessions",
      slot: STORAGE_KEY,
      account: "acct_1FPs7UAkPdhgtN6I",
    });
    const body = stripePostCalls[0]!.body as string;
    expect(body).toContain("mode=payment");
    const fields = new URLSearchParams(body);
    expect(fields.get("metadata[idempotency_key]")).toBe(submission().idempotencyKey);
    expect(fields.get("metadata[authorization_id]")).toBe(submission().authorizationId);
    expect(fields.get("metadata[operation_id]")).toBe(submission().operationId);
    expect(fields.get("metadata[leg_id]")).toBe(submission().legId);
    expect(body).toContain("unit_amount%5D=2500");
    // 秘密零外泄：请求体永不携带凭据材料。
    expect(body).not.toContain(CUSTODIAN_SECRET_MARKER);
    expect(body).not.toContain("sk_test");
  });

  it("law 6 (source): production composition wires the custodian transport and the describe-based marker credential for the Stripe write adapter", () => {
    const indexSource = readFileSync(
      new URL("../src/main/index.ts", import.meta.url),
      "utf8",
    );
    expect(indexSource).toContain("createStripeWriteCustodianApiClient");
    expect(indexSource).toContain("CUSTODIAN_SECRET_MARKER");
    expect(indexSource).toContain("stripeWriteCustodianBridge.describe(storageKey)");
  });
});
