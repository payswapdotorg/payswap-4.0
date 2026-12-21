import { describe, expect, it } from "vitest";
import type {
  PayswapProviderObjectRef,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
} from "@zcode/shared/payswap";
import { buildPayswapCheckoutReturnSuccessUrl } from "@zcode/shared/payswap";
import {
  PAYSWAP_STRIPE_WRITE_OPERATIONS,
  createStripeWriteAdapter,
} from "../src/payswap/providers/stripe/writeOperations.js";
import { extractStripeCheckoutActionFaces } from "../src/payswap/providers/stripe/stripeReadBackFaces.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";
/**
 * 夹具密钥**不写成字面量**：`sk_test_…` / `sk_live_…` 形态会被 GitHub push protection
 * 判为真实密钥并拒收整个分支。运行时拼接同样验证「前缀决定环境」这条法则，
 * 且仓库里不留任何密钥形态的连续字符串。
 */
function fixtureKey(mode: "test" | "live"): string {
  return ["sk", mode, "fixture", "0".repeat(24)].join("_");
}

const TEST_KEY = fixtureKey("test");
const LIVE_KEY = fixtureKey("live");

interface Captured {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

/** 假 transport：记录请求，返回预置响应（零网络）。 */
function fakeTransport(responses: readonly { status: number; body: unknown }[]) {
  const captured: Captured[] = [];
  let index = 0;
  const client = {
    async request(input: string | URL, init?: unknown): Promise<Response> {
      const requestInit = (init ?? {}) as {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      };
      captured.push({
        url: String(input),
        method: requestInit.method ?? "GET",
        headers: requestInit.headers ?? {},
        body: requestInit.body ?? null,
      });
      const response = responses[index] ?? responses[responses.length - 1];
      index += 1;
      const status = response?.status ?? 500;
      const payload = response?.body;
      return new Response(payload === undefined ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
  return { client, captured };
}

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "5.2.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_stripe_1",
    providerAccountId: "acct_1Sandbox",
    principalId: "prn_alpha",
    legId: "leg_1",
    operationId: "stripe:transfers.create:leg_1",
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: { value: "50.00", currency: "USD" },
    beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "acct_connected_9" },
    object: null,
    captureMethod: null,
    ...overrides,
  };
}

function adapterWith(
  responses: readonly { status: number; body: unknown }[],
  secret: string | null = TEST_KEY,
  collectionSuccessUrl?: string,
  options: {
    readonly resolveAccount?: (idempotencyKey: string) => { connectedAccountId: string; providerAccountId: string; environment: "sandbox" | "live" } | null;
    readonly customerActionSink?: (action: { readonly actionId: string }) => void | Promise<void>;
  } = {},
) {
  const transport = fakeTransport(responses);
  const adapter = createStripeWriteAdapter({
    apiClient: transport.client as never,
    resolveCredential: async () => secret,
    timeoutMs: 1000,
    ...(collectionSuccessUrl === undefined ? {} : { collectionSuccessUrl }),
    ...(options.resolveAccount === undefined ? {} : { resolveAccount: options.resolveAccount }),
    ...(options.customerActionSink === undefined ? {} : { customerActionSink: options.customerActionSink as never }),
  });
  return { adapter, captured: transport.captured };
}

function bodyOf(captured: Captured): URLSearchParams {
  return new URLSearchParams(captured.body ?? "");
}

describe("Stripe write adapter — request mapping", () => {
  it("declares exactly the six write operations", () => {
    const { adapter } = adapterWith([{ status: 200, body: {} }]);
    expect([...adapter.supportedOperations].sort()).toEqual([...PAYSWAP_STRIPE_WRITE_OPERATIONS].sort());
    expect(adapter.provider).toBe("stripe");
  });

  it("creates a payment intent in minor units with the idempotency header", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { id: "pi_1", status: "requires_payment_method" } },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "manual",
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "pi_1" },
      providerStatus: "requires_payment_method",
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      url: "https://api.stripe.com/v1/payment_intents",
      method: "POST",
    });
    expect(captured[0]?.headers["Authorization"]).toBe(`Bearer ${TEST_KEY}`);
    expect(captured[0]?.headers["Idempotency-Key"]).toBe(KEY);
    expect(captured[0]?.headers["Stripe-Account"]).toBe("acct_1Sandbox");
    const body = bodyOf(captured[0]!);
    expect(body.get("amount")).toBe("5000");
    expect(body.get("currency")).toBe("usd");
    expect(body.get("capture_method")).toBe("manual");
    expect(body.get("automatic_payment_methods[enabled]")).toBe("true");
    // 真实 API 事实（2026-12-08）：缺省 allow_redirects=always 会让 confirm 要求
    // return_url —— 服务端发起的收款声明 never（否则 confirm 一律 400）。
    expect(body.get("automatic_payment_methods[allow_redirects]")).toBe("never");
  });

  it("J-FIX-13 (automatic capture): routes the customer to a Stripe Checkout hosted page — the request is a checkout session bound to the operation", async () => {
    const { adapter, captured } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1",
            object: "checkout.session",
            status: "open",
            url: "https://checkout.stripe.com/c/pay/cs_1",
            payment_intent: { id: "pi_1", object: "payment_intent", status: "requires_payment_method" },
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      // J-FIX-17：providerRef 锚定 **session**（durable 权威对象 —— 独立 retrieve
      // 面读回；PI 是支付完成后的关联面，不冒充结算锚）。
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
      providerStatus: "open:unpaid",
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      url: "https://api.stripe.com/v1/checkout/sessions",
      method: "POST",
    });
    const body = bodyOf(captured[0]!);
    expect(body.get("mode")).toBe("payment");
    expect(body.get("line_items[0][quantity]")).toBe("1");
    expect(body.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(body.get("line_items[0][price_data][unit_amount]")).toBe("5000");
    expect(body.get("line_items[0][price_data][product_data][name]")).toBe("PaySwap payment request");
    // success_url = host 注入的落地面（本臂的测试值 —— 生产由 host 决策）。
    expect(body.get("success_url")).toBe("https://return.example.test/complete");
    expect(body.get("expand[0]")).toBe("payment_intent");
    expect(body.get("metadata[operation_id]")).toBe("stripe:collections.create:leg_1");
    expect(body.get("metadata[authorization_id]")).toBe("auth_1");
    expect(body.get("metadata[leg_id]")).toBe("leg_1");
    expect(body.get("metadata[idempotency_key]")).toBe(KEY);
  });

  it("J-FIX-13 (automatic capture): an unprovisioned payment-success landing URL refuses typed before any network touch — the host decides the landing surface, the adapter never invents one", async () => {
    const { adapter, captured } = adapterWith([], TEST_KEY); // no collectionSuccessUrl
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({
      kind: "failed",
      code: "customer_checkout_landing_unprovisioned",
    });
    expect(captured).toHaveLength(0);
  });

  it("passes only the pinned public HTTPS instructions to the independent payer", async () => {
    const { adapter, captured } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
            metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
              leg_id: "leg_1", idempotency_key: KEY },
            status: "open",
            url: "https://checkout.stripe.com/c/pay/cs_1",
            payment_intent: { id: "pi_1", object: "payment_intent", status: "requires_payment_method" },
          },
        },
      ],
      TEST_KEY,
      buildPayswapCheckoutReturnSuccessUrl(),
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({ kind: "submitted" });
    expect(captured).toHaveLength(1);
    const body = bodyOf(captured[0]!);
    expect(body.get("success_url")).toBe(buildPayswapCheckoutReturnSuccessUrl());
    expect(body.get("success_url")).toMatch(/^https:\/\/github\.com\/payswapdotorg\//);
  });

  it("J-FIX-17 (customer action): the create response's checkout URL is attached to the acknowledged outcome as a validated provider_checkout record — bound to the operation, allowlisted, session expiry carried; the sink is NOT touched during submit (the leg port delivers only after the dispatch record commits)", async () => {
    const received: Array<Record<string, unknown>> = [];
    const { adapter } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
            metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
              leg_id: "leg_1", idempotency_key: KEY },
            status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
            url: "https://checkout.stripe.com/c/pay/cs_1",
            payment_intent: null,
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
      {
        customerActionSink: async (action) => {
          received.push(action as unknown as Record<string, unknown>);
        },
      },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({ kind: "submitted" });
    // 提交路径绝不触 sink：投递是腿端口在派发事实入册之后的职责（§2A 顺序法则）。
    expect(received).toHaveLength(0);
    if (outcome.kind !== "submitted" || outcome.customerAction === undefined) {
      expect.unreachable("the acknowledged outcome must carry the validated customer action");
    }
    const action = outcome.customerAction as unknown as Record<string, unknown>;
    expect(action.kind).toBe("provider_checkout");
    expect(action.origin).toBe("provider_response");
    expect(action.provider).toBe("stripe");
    expect(action.environment).toBe("sandbox");
    expect(action.url).toBe("https://checkout.stripe.com/c/pay/cs_1");
    expect(action.destination).toEqual({ scheme: "https", host: "checkout.stripe.com" });
    expect((action.operationRef as Record<string, unknown>).idempotencyKey).toBe(KEY);
    expect((action.operationRef as Record<string, unknown>).operationId).toBe("stripe:collections.create:leg_1");
    expect(action.instruction).toBe("open_and_authorize");
    expect(typeof action.actionId).toBe("string");
    expect(action.expiresAt).toBe(new Date(1893456000 * 1000).toISOString());
  });

  it("§2A (crash window): a sink fault during submit cannot exist — the adapter never touches the sink on the create path, so a throwing sink leaves the acknowledged Session intact", async () => {
    const { adapter } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
            metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
              leg_id: "leg_1", idempotency_key: KEY },
            status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
            url: "https://checkout.stripe.com/c/pay/cs_1",
            payment_intent: null,
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
      {
        customerActionSink: () => {
          throw new Error("checkout action insert failed");
        },
      },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    // 已收悉的 Session 原样返回（cs_ 引用可读回定位），动作恢复交给读回半。
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
    });
  });

  it("retains a real Session for reconciliation but withholds a link with unbound metadata", async () => {
    const received: unknown[] = [];
    const { adapter } = adapterWith([{ status: 200, body: {
      id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
      status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000, metadata: {}, url: "https://checkout.stripe.com/c/pay/cs_1",
    } }], TEST_KEY, buildPayswapCheckoutReturnSuccessUrl(), {
      customerActionSink: async (action) => { received.push(action); },
    });
    const answer = await adapter.submit(submission({ operation: "collections.create", captureMethod: "automatic" }));
    expect(answer).toMatchObject({ kind: "submitted", providerRef: { providerObjectId: "cs_1" } });
    expect(received).toHaveLength(0);
  });

  it("J-FIX-17 (customer action fail-closed): a hostile URL (off-allowlist host) never reaches the sink — the submission stays honest, the action is simply not presented", async () => {
    const received: Array<unknown> = [];
    const { adapter } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
            metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
              leg_id: "leg_1", idempotency_key: KEY },
            status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
            url: "https://checkout.evil.example/c/pay/cs_1",
            payment_intent: null,
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
      {
        customerActionSink: async (action) => {
          received.push(action);
        },
      },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({ kind: "submitted" });
    expect(received).toHaveLength(0);
    if (outcome.kind === "submitted") {
      expect(outcome.customerAction).toBeUndefined();
    }
  });

  it("§2B (recovery half): a create answer without a URL stays submitted — the Session reference is retained and no action is invented", async () => {
    const received: unknown[] = [];
    const { adapter } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
            metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
              leg_id: "leg_1", idempotency_key: KEY },
            status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
            // Stripe 的 Session URL 可为 null（deferred PaymentIntent / 迟到渲染面）。
            url: null,
            payment_intent: null,
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
      {
        customerActionSink: async (action) => { received.push(action); },
      },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
    });
    if (outcome.kind === "submitted") expect(outcome.customerAction).toBeUndefined();
    expect(received).toHaveLength(0);
  });

  it("§2B (recovery half): an authenticated open-Session GET restores the protected action through the sink when the create answer carried no URL — validated against the plan binding, never a redirect claim", async () => {
    const received: Array<Record<string, unknown>> = [];
    // 创建应答缺 URL；随后一次权威 Session GET（open、带 url、绑定元数据齐全）。
    const transport = fakeTransport([
      {
        status: 200,
        body: {
          id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
          metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
            leg_id: "leg_1", idempotency_key: KEY },
          status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000, url: null, payment_intent: null,
        },
      },
      {
        status: 200,
        body: {
          id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
          metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
            leg_id: "leg_1", idempotency_key: KEY },
          status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
          url: "https://checkout.stripe.com/c/pay/cs_1",
          payment_intent: null,
        },
      },
    ]);
    const adapter = createStripeWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      timeoutMs: 1000,
      collectionSuccessUrl: "https://return.example.test/complete",
      resolveAccount: () => ({
        connectedAccountId: "conn_stripe_1",
        providerAccountId: "acct_1Sandbox",
        environment: "sandbox" as const,
        checkout: {
          approvedAmount: { value: "50.00", currency: "USD" },
          idempotency_key: KEY,
          operation_id: "stripe:collections.create:leg_1",
          leg_id: "leg_1",
          authorization_id: "auth_1",
        },
      }),
      customerActionSink: async (action) => { received.push(action as unknown as Record<string, unknown>); },
    } as never);
    const submitted = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(submitted).toMatchObject({ kind: "submitted" });
    expect(received).toHaveLength(0);
    const restored = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
    });
    // open Session = pending（结算判定不变），同时动作经 sink 恢复。
    expect(restored).toMatchObject({ kind: "pending", providerStatus: "open:unpaid" });
    expect(transport.captured).toHaveLength(2);
    expect(transport.captured[1]).toMatchObject({
      url: "https://api.stripe.com/v1/checkout/sessions/cs_1?expand[0]=payment_intent",
      method: "GET",
    });
    expect(received).toHaveLength(1);
    const action = received[0]!;
    expect(action.kind).toBe("provider_checkout");
    expect(action.url).toBe("https://checkout.stripe.com/c/pay/cs_1");
    expect(action.destination).toEqual({ scheme: "https", host: "checkout.stripe.com" });
    expect((action.operationRef as Record<string, unknown>).idempotencyKey).toBe(KEY);
    expect(action.expiresAt).toBe(new Date(1893456000 * 1000).toISOString());
  });

  it("§2B (recovery half): a hostile or unbound Session GET never restores an action — restoration passes the same validate half as creation", async () => {
    const received: unknown[] = [];
    const transport = fakeTransport([
      {
        status: 200,
        body: {
          id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
          metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
            leg_id: "leg_1", idempotency_key: KEY },
          status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
          // 非允许表 host：恢复半必须拒绝（与创建同一张表）。
          url: "https://checkout.evil.example/c/pay/cs_1",
          payment_intent: null,
        },
      },
      {
        status: 200,
        body: {
          id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
          // 元数据换绑（他键注入）：恢复半必须拒绝。
          metadata: { operation_id: "stripe:collections.create:leg_1", authorization_id: "auth_1",
            leg_id: "leg_1", idempotency_key: "idem_forged_0000000000000000000000" },
          status: "open", payment_status: "unpaid", amount_total: 5000, currency: "usd", expires_at: 1893456000,
          url: "https://checkout.stripe.com/c/pay/cs_1",
          payment_intent: null,
        },
      },
    ]);
    const adapter = createStripeWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      timeoutMs: 1000,
      collectionSuccessUrl: "https://return.example.test/complete",
      resolveAccount: () => ({
        connectedAccountId: "conn_stripe_1",
        providerAccountId: "acct_1Sandbox",
        environment: "sandbox" as const,
        checkout: {
          approvedAmount: { value: "50.00", currency: "USD" },
          idempotency_key: KEY,
          operation_id: "stripe:collections.create:leg_1",
          leg_id: "leg_1",
          authorization_id: "auth_1",
        },
      }),
      customerActionSink: async (action) => { received.push(action); },
    } as never);
    for (let round = 0; round < 2; round += 1) {
      const outcome = await adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
      });
      // 第 1 轮（敌意 URL）：分类照常（open = pending），动作绝不投递。
      // 第 2 轮（元数据换绑）：身份不符 = unknown（矛盾留存调查，绝不认领）。
      expect(outcome).toMatchObject(round === 0 ? { kind: "pending" } : { kind: "unknown" });
    }
    expect(received).toHaveLength(0);
  });

  const CHECKOUT_METADATA = {
    idempotency_key: KEY, operation_id: "op_1", authorization_id: "auth_1", leg_id: "leg_1",
  };

  it.each([
    ["wrong total", { amount_total: 2400 }],
    ["wrong currency", { currency: "eur" }],
    ["missing amount", { amount_total: undefined }],
    ["missing currency", { currency: undefined }],
    ["string total", { amount_total: "2500" }],
    ["fractional cents", { amount_total: 2500.5 }],
    ["already paid", { payment_status: "paid" }],
    ["expired", { expires_at: 1 }],
    ["missing expiry", { expires_at: undefined }],
    ["out-of-range expiry", { expires_at: Number.MAX_SAFE_INTEGER }],
  ] as const)("withholds checkout on create and recovery for %s without discarding the Session", async (_reason, delta) => {
    const command = submission({
      operation: "collections.create", operationId: CHECKOUT_METADATA.operation_id,
      captureMethod: "automatic", amount: { value: "25.00", currency: "USD" },
    });
    const observed = {
      id: "cs_1", object: "checkout.session", mode: "payment", livemode: false,
      metadata: CHECKOUT_METADATA, status: "open", payment_status: "unpaid",
      amount_total: 2500, currency: "usd", expires_at: 1893456000,
      url: "https://checkout.stripe.com/c/pay/cs_1", ...delta,
    };
    const delivered: unknown[] = [];
    const { adapter, captured } = adapterWith([{ status: 200, body: observed }], TEST_KEY,
      "https://return.example.test/complete", {
        resolveAccount: () => ({
          connectedAccountId: "conn_stripe_1", providerAccountId: "acct_1Sandbox", environment: "sandbox",
          checkout: { ...CHECKOUT_METADATA, approvedAmount: command.amount },
        }),
        customerActionSink: (action) => { delivered.push(action); },
      });
    const outcome = await adapter.submit(command);
    expect(outcome).toMatchObject({ kind: "submitted", providerRef: { providerObjectId: "cs_1" } });
    expect(outcome).not.toHaveProperty("customerAction");
    const result = await adapter.readBack({
      idempotencyKey: KEY, providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
    });
    expect(result.kind).toBe("unknown");
    expect(delivered).toHaveLength(0);
    expect(captured.map((call) => call.method)).toEqual(["POST", "GET"]);
  });

  it("never falls back to a direct PaymentIntent read for a Checkout plan", async () => {
    const transport = fakeTransport([]);
    const adapter = createStripeWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => ({ connectedAccountId: "conn_1", providerAccountId: "acct_1QxWiring",
        environment: "sandbox", checkout: { ...CHECKOUT_METADATA, approvedAmount: { value: "25.00", currency: "USD" } } }),
    });
    for (const providerObjectId of ["pi_9", "cs_", "cs_1?expand=customer"]) {
      const outcome = await adapter.readBack({
        idempotencyKey: KEY, providerRef: { canonicalKind: "collection", providerObjectId },
      });
      expect(outcome).toMatchObject({ kind: "unknown", note: "Expected the original Checkout Session reference" });
      expect(transport.captured.length).toBe(0);
    }
  });

  it("requires the original four Session fields on both pending and paid reads", async () => {
    for (const status of ["open", "complete"]) {
      for (const metadata of [undefined, {}, ...Object.keys(CHECKOUT_METADATA).flatMap((key) => [
        { ...CHECKOUT_METADATA, [key]: undefined }, { ...CHECKOUT_METADATA, [key]: "other" },
      ])]) {
        const transport = fakeTransport([{ status: 200, body: {
          id: "cs_1", object: "checkout.session", mode: "payment", metadata, livemode: false, status,
          payment_status: status === "open" ? "unpaid" : "paid", currency: "usd", amount_total: 2500,
          payment_intent: { id: "pi_9", metadata: CHECKOUT_METADATA },
        } }]);
        const adapter = createStripeWriteAdapter({
          apiClient: transport.client as never, resolveCredential: async () => TEST_KEY,
          resolveAccount: () => ({ connectedAccountId: "conn_1", providerAccountId: "acct_1QxWiring",
            environment: "sandbox", checkout: { ...CHECKOUT_METADATA, approvedAmount: { value: "25.00", currency: "USD" } } }),
        });
        const outcome = await adapter.readBack({
          idempotencyKey: KEY, providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
        });
        expect(outcome.kind).toBe("unknown");
        if (outcome.kind === "unknown") expect(outcome.note).toContain("Session metadata");
        expect(transport.captured.length).toBe(1);
      }
    }
  });

  it("J-FIX-17 (session retrieve read-back): a cs_ reference reads the Session (not the PI path) with the PI expanded — open = pending, paid = settled with the amount and PI association, expired = failed", async () => {
    const responses = [
      {
        status: 200,
        body: {
          id: "cs_1", object: "checkout.session", mode: "payment", metadata: CHECKOUT_METADATA,
          status: "complete",
          payment_status: "paid",
          currency: "usd",
          amount_total: 2500,
          payment_intent: { id: "pi_9", object: "payment_intent", status: "succeeded" },
          livemode: false,
        },
      },
      {
        // J-MVP-17：链验证第 2 跳 —— PI 现读（succeeded + amount_received 对齐 +
        // latest_charge 在场 + livemode 同环境）。
        status: 200,
        body: {
          id: "pi_9",
          object: "payment_intent", currency: "usd",
          status: "succeeded",
          amount_received: 2500,
          livemode: false,
          latest_charge: "ch_9",
        },
      },
      {
        // J-MVP-17：链验证第 3 跳 —— Charge 现读（captured && paid + amount 对齐）。
        status: 200,
        body: {
          id: "ch_9",
          object: "charge", currency: "usd", status: "succeeded", payment_intent: "pi_9", amount_captured: 2500,
          captured: true,
          paid: true,
          amount: 2500,
          livemode: false,
        },
      },
    ];
    const transport = fakeTransport(responses);
    const adapter = createStripeWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      timeoutMs: 1000,
      resolveAccount: () => ({ connectedAccountId: "conn_1", providerAccountId: "acct_1QxWiring", environment: "sandbox", checkout: { ...CHECKOUT_METADATA, approvedAmount: { value: "25.00", currency: "USD" } } }),
    });
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
    });
    expect(outcome).toMatchObject({
      kind: "settled",
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
      providerStatus: "paid;payment_intent=pi_9",
      settledAmount: { value: "25.00", currency: "USD" },
    });
    for (const request of transport.captured) {
      expect(request.headers["Stripe-Account"]).toBe("acct_1QxWiring");
    }
    const failures: Array<[number, Record<string, unknown>]> = [
      [0, { id: "cs_other" }], [0, { object: "payment_intent" }], [0, { mode: "setup" }],
      [0, { livemode: undefined }], [0, { metadata: { ...CHECKOUT_METADATA, operation_id: "foreign" } }],
      [1, { id: "pi_other" }], [1, { currency: "eur" }], [1, { livemode: undefined }],
      [1, { amount_received: 2400 }], [1, { status: "processing" }],
      [2, { id: "ch_other" }], [2, { payment_intent: "pi_other" }], [2, { currency: "eur" }],
      [2, { amount: undefined }], [2, { amount_captured: 2400 }], [2, { livemode: undefined }],
      [2, { paid: false }], [2, { captured: false }], [2, { status: "failed" }],
    ];
    for (const [hop, delta] of failures) {
      const bad = fakeTransport(responses.map((r, i) =>
        i === hop ? { ...r, body: { ...r.body, ...delta } } : r));
      const result = await createStripeWriteAdapter({
        apiClient: bad.client as never,
        resolveCredential: async () => TEST_KEY,
        resolveAccount: () => ({ connectedAccountId: "conn_1", providerAccountId: "acct_1QxWiring",
          environment: "sandbox", checkout: { ...CHECKOUT_METADATA, approvedAmount: { value: "25.00", currency: "USD" } } }),
      }).readBack({ idempotencyKey: KEY, providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" } });
      expect(result.kind, "hop " + hop + " " + Object.keys(delta).join(",")).toBe("unknown");
    }
    // 读回 = GET session retrieve（独立于重定向），PI 按需展开。
    expect(transport.captured[0]).toMatchObject({
      method: "GET",
      url: "https://api.stripe.com/v1/checkout/sessions/cs_1?expand[0]=payment_intent",
    });
  });

  it("J-FIX-17 (session retrieve read-back): an open session answers pending; an expired session answers failed; a livemode mismatch answers unknown", async () => {
    const buildAdapter = (body: Record<string, unknown>) =>
      createStripeWriteAdapter({
        apiClient: fakeTransport([{ status: 200, body }]).client as never,
        resolveCredential: async () => TEST_KEY,
        timeoutMs: 1000,
        resolveAccount: () => ({ connectedAccountId: "conn_1", providerAccountId: "acct_1QxWiring", environment: "sandbox", checkout: { ...CHECKOUT_METADATA, approvedAmount: { value: "25.00", currency: "USD" } } }),
      });
    const openRef = { idempotencyKey: KEY, providerRef: { canonicalKind: "collection" as const, providerObjectId: "cs_1" } };
    const pending = await buildAdapter({
      id: "cs_1", object: "checkout.session", mode: "payment", metadata: CHECKOUT_METADATA, status: "open", payment_status: "unpaid", currency: "usd", amount_total: 2500, expires_at: 1893456000, livemode: false,
    }).readBack(openRef);
    expect(pending).toMatchObject({ kind: "pending", providerStatus: "open:unpaid" });

    const expired = await buildAdapter({
      id: "cs_1", object: "checkout.session", mode: "payment", metadata: CHECKOUT_METADATA, status: "expired", payment_status: "unpaid", livemode: false,
    }).readBack(openRef);
    expect(expired).toMatchObject({ kind: "failed", reason: "checkout_session_expired" });

    const crossMode = await buildAdapter({
      id: "cs_1", object: "checkout.session", mode: "payment", metadata: CHECKOUT_METADATA, status: "complete", payment_status: "paid", currency: "usd", amount_total: 2500, livemode: true,
    }).readBack(openRef);
    expect(crossMode).toMatchObject({ kind: "unknown" });
    if (crossMode.kind === "unknown") {
      expect(crossMode.note).toContain("livemode");
    }
  });

  it("J-FIX-17 (deferred PaymentIntent law): a valid create answer is an open Session with payment_intent null — submitted anchored to the SESSION (the durable object; a missing PI is never unknown)", async () => {
    const { adapter, captured } = adapterWith(
      [
        {
          status: 200,
          body: {
            id: "cs_1",
            object: "checkout.session",
            status: "open",
            payment_status: "unpaid",
            url: "https://checkout.stripe.com/c/pay/cs_1",
            payment_intent: null,
            livemode: false,
          },
        },
      ],
      TEST_KEY,
      "https://return.example.test/complete",
    );
    const outcome = await adapter.submit(
      submission({
        operation: "collections.create",
        operationId: "stripe:collections.create:leg_1",
        captureMethod: "automatic",
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_1" },
      providerStatus: "open:unpaid",
    });
    expect(captured).toHaveLength(1);
  });

  it("J-FIX-13: the checkout-action extraction half reads the three faces from an authenticated session response — and refuses partial shapes", () => {
    expect(
      extractStripeCheckoutActionFaces({
        id: "cs_1",
        status: "open",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        payment_intent: { id: "pi_1" },
      }),
    ).toEqual({ ok: true, sessionId: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1", paymentIntentId: "pi_1" });
    // 无 payment_intent（合法性：展开缺席）→ PI 面诚实 null。
    expect(
      extractStripeCheckoutActionFaces({ id: "cs_2", status: "open", url: "https://checkout.stripe.com/c/pay/cs_2" }),
    ).toEqual({ ok: true, sessionId: "cs_2", url: "https://checkout.stripe.com/c/pay/cs_2", paymentIntentId: null });
    // 部分形状绝不通过：缺 id / 缺 url / 非对象。
    expect(extractStripeCheckoutActionFaces({ url: "https://checkout.stripe.com/c/pay/x" })).toEqual({
      ok: false,
      code: "not_a_checkout_session",
    });
    expect(extractStripeCheckoutActionFaces({ id: "cs_3" })).toEqual({ ok: false, code: "missing_checkout_url" });
    expect(extractStripeCheckoutActionFaces("not-an-object")).toEqual({ ok: false, code: "not_a_checkout_session" });
  });

  it("does not send Stripe-Account for a platform transfer, and sends the destination", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { id: "tr_1", amount: 5000, currency: "usd" } },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
    });
    expect(captured[0]?.headers["Stripe-Account"]).toBeUndefined();
    expect(bodyOf(captured[0]!).get("destination")).toBe("acct_connected_9");
    expect(bodyOf(captured[0]!).get("amount")).toBe("5000");
  });

  it("confirms a payment intent without sending an amount", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { id: "pi_1", status: "succeeded" } },
    ]);
    await adapter.submit(
      submission({
        operation: "collections.confirm",
        operationId: "stripe:collections.confirm:leg_1",
        amount: null,
        beneficiary: null,
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
      }),
    );
    expect(captured[0]?.url).toBe("https://api.stripe.com/v1/payment_intents/pi_1/confirm");
    expect(bodyOf(captured[0]!).get("amount")).toBeNull();
    // 真实 API 事实（2026-12-08 sandbox probe）：confirm 端点拒绝 metadata 参数
    // （HTTP 400 parameter_unknown）—— body 必须为空，幂等性只在头里。
    expect(bodyOf(captured[0]!).get("metadata[payswap_operation_id]")).toBeNull();
  });

  it("captures partially when an amount is present, fully when it is not", async () => {
    const partial = adapterWith([{ status: 200, body: { id: "pi_1", status: "succeeded" } }]);
    await partial.adapter.submit(
      submission({
        operation: "collections.capture",
        amount: { value: "20.00", currency: "USD" },
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
      }),
    );
    expect(bodyOf(partial.captured[0]!).get("amount_to_capture")).toBe("2000");

    const full = adapterWith([{ status: 200, body: { id: "pi_1", status: "succeeded" } }]);
    await full.adapter.submit(
      submission({
        operation: "collections.capture",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
      }),
    );
    expect(bodyOf(full.captured[0]!).get("amount_to_capture")).toBeNull();
  });

  it("refunds against the payment intent it was given, full refund without amount", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { id: "re_1", status: "succeeded", amount: 5000, currency: "usd" } },
    ]);
    await adapter.submit(
      submission({
        operation: "refunds.create",
        amount: null,
        beneficiary: null,
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
      }),
    );
    const body = bodyOf(captured[0]!);
    expect(body.get("payment_intent")).toBe("pi_1");
    expect(body.get("amount")).toBeNull();
  });

  it("refuses to refund a transfer (wrong target kind) before touching the network", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({
        operation: "refunds.create",
        object: { canonicalKind: "transfer", providerObjectId: "tr_1" },
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "provider_reference_kind_mismatch" });
    expect(captured).toHaveLength(0);
  });

  it("payouts target the connected account and the named destination", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { id: "po_1", status: "pending", amount: 5000, currency: "usd" } },
    ]);
    await adapter.submit(
      submission({
        operation: "payouts.create",
        beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "ba_1" },
      }),
    );
    expect(captured[0]?.url).toBe("https://api.stripe.com/v1/payouts");
    expect(captured[0]?.headers["Stripe-Account"]).toBe("acct_1Sandbox");
    expect(bodyOf(captured[0]!).get("destination")).toBe("ba_1");
  });
});

describe("Stripe write adapter — refusals before the network", () => {
  it("refuses an operation it does not declare", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({ operation: "balances.read" as never }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "adapter_operation_not_supported" });
    expect(captured).toHaveLength(0);
  });

  it("refuses without a credential", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }], null);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "credential_unavailable" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a live key against a sandbox command, with zero network", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }], LIVE_KEY);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "environment_mismatch" });
    expect(captured).toHaveLength(0);
  });

  it("refuses an amount the currency cannot express, instead of rounding", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({ amount: { value: "1.005", currency: "USD" } }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_refused" });
    expect(captured).toHaveLength(0);
  });

  it("refuses an unknown currency rather than assuming two decimals", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({ amount: { value: "10.00", currency: "XYZ" } }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_refused" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a transfer with no beneficiary destination", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(submission({ beneficiary: null }));
    expect(outcome).toMatchObject({ kind: "failed", code: "beneficiary_destination_missing" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a create with no capture method", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({ operation: "collections.create", captureMethod: null }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "capture_method_missing" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a confirm with no object reference", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(
      submission({ operation: "collections.confirm", object: null }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "object_reference_missing" });
    expect(captured).toHaveLength(0);
  });
});

describe("Stripe write adapter — outcome mapping", () => {
  const cases: readonly { status: number; body: unknown; expect: Partial<PayswapProviderSubmitOutcome> }[] = [
    { status: 402, body: { error: { type: "card_error", decline_code: "insufficient_funds" } }, expect: { kind: "declined", code: "insufficient_funds" } },
    { status: 400, body: { error: { type: "invalid_request_error", code: "parameter_invalid" } }, expect: { kind: "failed", code: "parameter_invalid" } },
    { status: 401, body: { error: { type: "authentication_error" } }, expect: { kind: "failed", code: "provider_authentication_failed" } },
    { status: 403, body: { error: { type: "permission_error" } }, expect: { kind: "failed", code: "provider_permission_denied" } },
    { status: 404, body: { error: { type: "invalid_request_error" } }, expect: { kind: "failed", code: "provider_object_not_found" } },
    { status: 409, body: {}, expect: { kind: "unknown" } },
    { status: 429, body: {}, expect: { kind: "unknown" } },
    { status: 500, body: {}, expect: { kind: "unknown" } },
    { status: 503, body: {}, expect: { kind: "unknown" } },
  ];

  for (const testCase of cases) {
    it(`maps HTTP ${testCase.status} to ${testCase.expect.kind}`, async () => {
      const { adapter } = adapterWith([{ status: testCase.status, body: testCase.body }]);
      const outcome = await adapter.submit(submission());
      expect(outcome).toMatchObject(testCase.expect);
    });
  }

  it("treats a 200 without an object id as unknown, not submitted", async () => {
    const { adapter } = adapterWith([{ status: 200, body: { status: "succeeded" } }]);
    const outcome = await adapter.submit(submission());
    expect(outcome.kind).toBe("unknown");
  });

  it("treats a transport failure as unknown, never failed", async () => {
    const adapter = createStripeWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("socket hang up");
        },
      } as never,
      resolveCredential: async () => TEST_KEY,
    });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "unknown" });
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("socket hang up");
  });
});

describe("Stripe write adapter — read-back", () => {
  const REF: PayswapProviderObjectRef = { canonicalKind: "transfer", providerObjectId: "tr_1" };
  const SLOT = {
    connectedAccountId: "conn_stripe_1",
    providerAccountId: "acct_1Sandbox",
    environment: "sandbox" as const,
  };

  function readBackAdapter(
    responses: readonly { status: number; body: unknown }[],
    slot: typeof SLOT | null = SLOT,
  ) {
    const transport = fakeTransport(responses);
    const adapter = createStripeWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => slot,
      timeoutMs: 1000,
    });
    return { adapter, captured: transport.captured };
  }

  it("settles a transfer that exists (Stripe transfers carry no status field)", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "tr_1", amount: 5000, currency: "usd" } },
    ]);
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: REF });
    expect(outcome).toMatchObject({
      kind: "settled",
      settledAmount: { value: "50.00", currency: "USD" },
      providerStatus: "",
    });
  });

  it("reads a payment intent as settled only on succeeded", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "pi_1", status: "succeeded", amount_received: 5000, currency: "usd" } },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "pi_1" },
    });
    expect(outcome).toMatchObject({ kind: "settled", settledAmount: { value: "50.00", currency: "USD" } });
  });

  it("reports an authorized-but-uncaptured intent as pending, not settled", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "pi_1", status: "requires_capture", amount_received: 0, currency: "usd" } },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "pi_1" },
    });
    expect(outcome).toMatchObject({ kind: "pending", providerStatus: "requires_capture" });
  });

  it("reports a pending payout as pending and a paid one as settled", async () => {
    const pending = readBackAdapter([
      { status: 200, body: { id: "po_1", status: "in_transit", amount: 5000, currency: "usd" } },
    ]);
    expect(
      await pending.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "po_1" },
      }),
    ).toMatchObject({ kind: "pending", providerStatus: "in_transit" });

    const paid = readBackAdapter([
      { status: 200, body: { id: "po_1", status: "paid", amount: 5000, currency: "usd" } },
    ]);
    expect(
      await paid.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "po_1" },
      }),
    ).toMatchObject({ kind: "settled" });
  });

  it("reports a reversed transfer as failed", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "tr_1", amount: 5000, currency: "usd", reversed: true } },
    ]);
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: REF })).toMatchObject({
      kind: "failed",
      reason: "transfer_reversed",
    });
  });

  it("reports no-record on 404", async () => {
    const { adapter } = readBackAdapter([{ status: 404, body: {} }]);
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: REF })).toEqual({
      kind: "no-record",
    });
  });

  it("refuses to guess without a provider reference", async () => {
    const { adapter } = readBackAdapter([{ status: 200, body: {} }]);
    const outcome = await adapter.readBack({ idempotencyKey: KEY });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("no idempotency-key lookup");
  });

  it("refuses to guess when the account cannot be resolved", async () => {
    const { adapter } = readBackAdapter([{ status: 200, body: {} }], null);
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: REF });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("cannot tell which connected account");
  });

  it("treats a read-back transport failure as unknown", async () => {
    const adapter = createStripeWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("ECONNRESET");
        },
      } as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => SLOT,
    });
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: REF });
    expect(outcome.kind).toBe("unknown");
  });
});
