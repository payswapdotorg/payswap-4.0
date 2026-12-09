import { describe, expect, it } from "vitest";
import type {
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_PAYPAL_WRITE_OPERATIONS,
  createPaypalWriteAdapter,
} from "../src/payswap/providers/paypal/writeOperations.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";
/**
 * 夹具凭据对**不模仿任何真实形态**：PayPal 官方不记载凭据字符模式
 * （PAYSWAP_PAYPAL_EVIDENCE_PIN），因此不存在需要规避的前缀字面量；
 * 值本身是纯夹具，零网络，零真实凭据。
 */
const CLIENT_ID = "fixture-paypal-client-id";
const CLIENT_SECRET = "fixture-paypal-client-secret";
const TOKEN = "fixture-access-token";

interface Captured {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

interface FakeReply {
  readonly status: number;
  readonly body: unknown;
}

const TOKEN_REPLY: FakeReply = { status: 200, body: { access_token: TOKEN, expires_in: 3600 } };

/**
 * 假 transport：记录请求，返回预置响应（零网络）。
 * `writeReplies` 之外自动前置一个成功的 token 交换应答（除非测试显式给出
 * token 应答序列）。
 */
function paypalTransport(writeReplies: readonly FakeReply[], tokenReplies?: readonly FakeReply[]) {
  const replies: FakeReply[] = [...(tokenReplies ?? [TOKEN_REPLY]), ...writeReplies];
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
      const response = replies[index] ?? replies[replies.length - 1];
      index += 1;
      const status = response?.status ?? 500;
      const payload = response?.body;
      return new Response(payload === undefined ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
  return { client, captured, replies };
}

function submission(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "2.0.0",
    operation: "collections.create",
    provider: "paypal",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_paypal_1",
    providerAccountId: "app_fixture",
    principalId: "prn_alpha",
    legId: "leg_1",
    operationId: "paypal:collections.create:leg_1",
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: { value: "50.00", currency: "USD" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  };
}

function adapterWith(
  writeReplies: readonly FakeReply[],
  credential: { clientId: string; clientSecret: string } | null = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
) {
  const transport = paypalTransport(writeReplies);
  const adapter = createPaypalWriteAdapter({
    apiClient: transport.client as never,
    resolveCredential: async () => credential,
    timeoutMs: 1000,
  });
  return { adapter, captured: transport.captured };
}

function tokenCalls(captured: readonly Captured[]): readonly Captured[] {
  return captured.filter((request) => request.url.endsWith("/v1/oauth2/token"));
}

function writeCalls(captured: readonly Captured[]): readonly Captured[] {
  return captured.filter((request) => !request.url.endsWith("/v1/oauth2/token"));
}

function jsonBodyOf(captured: Captured): Record<string, unknown> {
  if (captured.body === null) throw new Error("expected a JSON body");
  return JSON.parse(captured.body) as Record<string, unknown>;
}

describe("PayPal write adapter — declared surface", () => {
  it("declares exactly the matrix-supported write operations", () => {
    const { adapter } = adapterWith([{ status: 201, body: {} }]);
    expect([...adapter.supportedOperations].sort()).toEqual([...PAYSWAP_PAYPAL_WRITE_OPERATIONS].sort());
    expect(adapter.provider).toBe("paypal");
  });

  it("does not declare transfers.create (PayPal has no connected-account transfer)", () => {
    const { adapter } = adapterWith([{ status: 201, body: {} }]);
    expect(adapter.supportedOperations).not.toContain("transfers.create");
  });

  it("does not declare collections.capture (AUTHORIZE-only flow, not implemented)", () => {
    const { adapter } = adapterWith([{ status: 201, body: {} }]);
    expect(adapter.supportedOperations).not.toContain("collections.capture");
  });
});

describe("PayPal write adapter — request mapping", () => {
  it("creates an order with the approved decimal passed through and the idempotency header", async () => {
    const { adapter, captured } = adapterWith([
      { status: 201, body: { id: "ord_1", status: "CREATED" } },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
      providerStatus: "CREATED",
    });
    const [tokenCall, writeCall] = captured;
    // token 交换：POST /v1/oauth2/token，Basic 头，form body；不带幂等头。
    expect(tokenCall).toMatchObject({ method: "POST", url: "https://api-m.sandbox.paypal.com/v1/oauth2/token" });
    expect(tokenCall?.headers["Authorization"]?.startsWith("Basic ")).toBe(true);
    expect(tokenCall?.headers["PayPal-Request-Id"]).toBeUndefined();
    expect(tokenCall?.body).toBe("grant_type=client_credentials");
    // 写调用：POST /v2/checkout/orders，Bearer token，PayPal-Request-Id = 幂等键。
    expect(writeCall).toMatchObject({
      method: "POST",
      url: "https://api-m.sandbox.paypal.com/v2/checkout/orders",
    });
    expect(writeCall?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(writeCall?.headers["PayPal-Request-Id"]).toBe(KEY);
    expect(writeCall?.headers["Content-Type"]).toBe("application/json");
    const body = jsonBodyOf(writeCall!);
    expect(body).toMatchObject({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: { currency_code: "USD", value: "50.00" },
          custom_id: "payswap:paypal:collections.create:leg_1:leg_1",
          reference_id: "payswap:auth_1",
        },
      ],
    });
  });

  it("captures an approved order with no body and the idempotency header", async () => {
    const { adapter, captured } = adapterWith([
      { status: 201, body: { id: "ord_1", status: "COMPLETED" } },
    ]);
    await adapter.submit(
      submission({
        operation: "collections.confirm",
        operationId: "paypal:collections.confirm:leg_1",
        amount: null,
        beneficiary: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    const writeCall = writeCalls(captured)[0];
    expect(writeCall?.url).toBe("https://api-m.sandbox.paypal.com/v2/checkout/orders/ord_1/capture");
    expect(writeCall?.body).toBeNull();
    expect(writeCall?.headers["PayPal-Request-Id"]).toBe(KEY);
    // 真实沙盒旅程（2026-12-09）：空体 POST 无 Content-Type → PayPal 回 HTTP 415 ——
    // 官方要求所有 POST 带 Content-Type（空体亦然）。
    expect(writeCall?.headers["Content-Type"]).toBe("application/json");
  });

  it("maps a 200 capture replay to submitted with the same order id", async () => {
    const { adapter } = adapterWith([
      { status: 200, body: { id: "ord_1", status: "COMPLETED" } },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.confirm",
        operationId: "paypal:collections.confirm:leg_1",
        amount: null,
        beneficiary: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
  });

  it("refunds a capture fully (empty body) when no amount is given", async () => {
    const { adapter, captured } = adapterWith([
      { status: 201, body: { id: "ref_1", status: "PENDING" } },
    ]);
    await adapter.submit(
      submission({
        operation: "refunds.create",
        operationId: "paypal:refunds.create:leg_1",
        amount: null,
        object: { canonicalKind: "charge", providerObjectId: "cap_1" },
      }),
    );
    const writeCall = writeCalls(captured)[0];
    expect(writeCall?.url).toBe("https://api-m.sandbox.paypal.com/v2/payments/captures/cap_1/refund");
    expect(writeCall?.body).toBeNull();
    expect(writeCall?.headers["PayPal-Request-Id"]).toBe(KEY);
  });

  it("refunds partially with the approved amount passed through", async () => {
    const { adapter, captured } = adapterWith([
      { status: 201, body: { id: "ref_1", status: "PENDING" } },
    ]);
    await adapter.submit(
      submission({
        operation: "refunds.create",
        operationId: "paypal:refunds.create:leg_1",
        amount: { value: "12.34", currency: "USD" },
        object: { canonicalKind: "charge", providerObjectId: "cap_1" },
      }),
    );
    expect(jsonBodyOf(writeCalls(captured)[0]!)).toMatchObject({
      amount: { currency_code: "USD", value: "12.34" },
    });
  });

  it("creates a single-item payout batch keyed by the idempotency identity", async () => {
    const { adapter, captured } = adapterWith([
      { status: 201, body: { batch_header: { payout_batch_id: "pb_1", batch_status: "PENDING" } } },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "payouts.create",
        operationId: "paypal:payouts.create:leg_1",
        amount: { value: "100.00", currency: "USD" },
        beneficiary: {
          beneficiaryId: "ben_1",
          revision: 2,
          providerDestinationId: "sb-fixture@business.example.com",
        },
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      providerStatus: "PENDING",
    });
    const writeCall = writeCalls(captured)[0];
    expect(writeCall?.url).toBe("https://api-m.sandbox.paypal.com/v1/payments/payouts");
    expect(jsonBodyOf(writeCall!)).toMatchObject({
      sender_batch_header: { sender_batch_id: KEY },
      items: [
        {
          amount: { currency_code: "USD", value: "100.00" },
          receiver: "sb-fixture@business.example.com",
        },
      ],
    });
  });

  it("exchanges the token once and reuses it across submissions", async () => {
    const { adapter, captured } = adapterWith(
      [
        { status: 201, body: { id: "ord_1", status: "CREATED" } },
        { status: 201, body: { id: "ord_2", status: "CREATED" } },
      ],
    );
    await adapter.submit(submission({ operationId: "paypal:collections.create:leg_1" }));
    await adapter.submit(submission({ legId: "leg_2", operationId: "paypal:collections.create:leg_2" }));
    expect(tokenCalls(captured)).toHaveLength(1);
    expect(writeCalls(captured)).toHaveLength(2);
  });
});

describe("PayPal write adapter — refusals before the network", () => {
  it("refuses an operation it does not declare (transfers.create)", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ operation: "transfers.create" }));
    expect(outcome).toMatchObject({ kind: "failed", code: "adapter_operation_not_supported" });
    expect(captured).toHaveLength(0);
  });

  it("refuses collections.capture before any network touch", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.capture",
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "adapter_operation_not_supported" });
    expect(captured).toHaveLength(0);
  });

  it("refuses without a credential pair", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }], null);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "credential_unavailable" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a live command with zero network (the live base is never routed to)", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ environment: "live" }));
    expect(outcome).toMatchObject({ kind: "failed", code: "environment_live_gate_closed" });
    expect(captured).toHaveLength(0);
  });

  it("refuses an amount the currency cannot express, instead of rounding", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ amount: { value: "1.005", currency: "USD" } }));
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_refused" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a zero-exponent currency with fraction digits", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ amount: { value: "12.3", currency: "JPY" } }));
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_refused" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a currency outside the minor-unit table", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ amount: { value: "10.00", currency: "XYZ" } }));
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_refused" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a manual capture order (AUTHORIZE flow is not implemented, silent downgrade forbidden)", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ captureMethod: "manual" }));
    expect(outcome).toMatchObject({ kind: "failed", code: "capture_method_manual_unavailable" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a create with no capture method", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(submission({ captureMethod: null }));
    expect(outcome).toMatchObject({ kind: "failed", code: "capture_method_missing" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a confirm against a non-order object before the network", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.confirm",
        amount: null,
        object: { canonicalKind: "charge", providerObjectId: "cap_1" },
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "provider_reference_kind_mismatch" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a refund against an order (only captures are refundable)", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(
      submission({
        operation: "refunds.create",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "provider_reference_kind_mismatch" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a refund with no object reference", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(
      submission({ operation: "refunds.create", amount: null, object: null }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "object_reference_missing" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a payout with no beneficiary destination", async () => {
    const { adapter, captured } = adapterWith([{ status: 201, body: {} }]);
    const outcome = await adapter.submit(
      submission({ operation: "payouts.create", beneficiary: null }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "beneficiary_destination_missing" });
    expect(captured).toHaveLength(0);
  });
});

describe("PayPal write adapter — outcome mapping", () => {
  const cases: readonly {
    status: number;
    body: unknown;
    expect: Partial<PayswapProviderSubmitOutcome>;
  }[] = [
    { status: 400, body: { name: "INVALID_REQUEST", message: "bad" }, expect: { kind: "failed", code: "INVALID_REQUEST" } },
    { status: 401, body: { name: "AUTHENTICATION_FAILURE" }, expect: { kind: "failed", code: "provider_authentication_failed" } },
    { status: 403, body: { name: "NOT_AUTHORIZED" }, expect: { kind: "failed", code: "provider_permission_denied" } },
    { status: 404, body: { name: "RESOURCE_NOT_FOUND" }, expect: { kind: "failed", code: "provider_object_not_found" } },
    { status: 409, body: {}, expect: { kind: "unknown" } },
    { status: 429, body: { name: "RATE_LIMIT_REACHED" }, expect: { kind: "unknown" } },
    { status: 500, body: {}, expect: { kind: "unknown" } },
    { status: 503, body: {}, expect: { kind: "unknown" } },
    // 拒付（任务映射：402 / INSTRUMENT_DECLINED → declined，绝不是 failed）。
    { status: 402, body: { name: "PAYMENT_DECLINED" }, expect: { kind: "declined", code: "instrument_declined" } },
    {
      status: 422,
      body: { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "INSTRUMENT_DECLINED", description: "x" }] },
      expect: { kind: "declined", code: "INSTRUMENT_DECLINED" },
    },
  ];

  for (const testCase of cases) {
    it(`maps HTTP ${testCase.status} to ${testCase.expect.kind}`, async () => {
      const { adapter } = adapterWith([{ status: testCase.status, body: testCase.body }]);
      const outcome = await adapter.submit(submission());
      expect(outcome).toMatchObject(testCase.expect);
    });
  }

  it("treats a 201 without an object id as unknown, not submitted", async () => {
    const { adapter } = adapterWith([{ status: 201, body: { status: "CREATED" } }]);
    const outcome = await adapter.submit(submission());
    expect(outcome.kind).toBe("unknown");
  });

  it("maps a 202 with an object id to submitted (async handling is documented)", async () => {
    const { adapter } = adapterWith([{ status: 202, body: { id: "ord_1" } }]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.confirm",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
  });

  it("maps a 202 without an object id to unknown (never invented)", async () => {
    const { adapter } = adapterWith([{ status: 202, body: null }]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.confirm",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome.kind).toBe("unknown");
  });

  it("maps a 207 mixed multi-unit outcome to unknown (never settled, never failed)", async () => {
    const { adapter } = adapterWith([
      {
        status: 207,
        body: { id: "ord_1", purchase_units: [{ payments: { captures: [{ status: "COMPLETED" }] } }, { status: "DECLINED" }] },
      },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "collections.confirm",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    );
    expect(outcome.kind).toBe("unknown");
  });

  it("treats a transport failure as unknown, never failed", async () => {
    const adapter = createPaypalWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("socket hang up");
        },
      } as never,
      resolveCredential: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
    });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "unknown" });
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("socket hang up");
  });

  it("maps a rejected token exchange (HTTP 401) to failed: no write was ever sent", async () => {
    const transport = paypalTransport([{ status: 201, body: {} }], [{ status: 401, body: {} }]);
    const adapter = createPaypalWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
    });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "provider_authentication_failed" });
    // 只有 token 调用发生过；写端点零触达。
    expect(transport.captured).toHaveLength(1);
    expect(transport.captured[0]?.url).toContain("/v1/oauth2/token");
  });

  it("treats a token-exchange transport failure as unknown, never failed", async () => {
    const adapter = createPaypalWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("timeout");
        },
      } as never,
      resolveCredential: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
    });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "unknown" });
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("token exchange");
  });
});

describe("PayPal write adapter — read-back", () => {
  const SLOT = {
    connectedAccountId: "conn_paypal_1",
    providerAccountId: "app_fixture",
    environment: "sandbox" as const,
  };

  function readBackAdapter(
    readReplies: readonly FakeReply[],
    slot: typeof SLOT | null = SLOT,
  ) {
    const transport = paypalTransport(readReplies);
    const adapter = createPaypalWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      resolveAccount: () => slot,
      timeoutMs: 1000,
    });
    return { adapter, captured: transport.captured };
  }

  it("settles a completed order capture with the actual captured amount", async () => {
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: {
          id: "ord_1",
          status: "COMPLETED",
          purchase_units: [
            { payments: { captures: [{ status: "COMPLETED", amount: { currency_code: "USD", value: "50.00" } }] } },
          ],
        },
      },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({
      kind: "settled",
      providerStatus: "COMPLETED",
      settledAmount: { value: "50.00", currency: "USD" },
    });
  });

  it("settles a capture whose funds landed and were later (partially) refunded", async () => {
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: {
          id: "ord_1",
          status: "COMPLETED",
          purchase_units: [
            { payments: { captures: [{ status: "PARTIALLY_REFUNDED", amount: { currency_code: "USD", value: "50.00" } }] } },
          ],
        },
      },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({ kind: "settled", settledAmount: { value: "50.00", currency: "USD" } });
  });

  it("reports an approved-but-uncaptured order as pending", async () => {
    const { adapter } = readBackAdapter([{ status: 200, body: { id: "ord_1", status: "APPROVED" } }]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({ kind: "pending", providerStatus: "APPROVED" });
  });

  it("reports a pending capture as pending (PENDING is a first-class capture outcome)", async () => {
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: {
          id: "ord_1",
          status: "COMPLETED",
          purchase_units: [{ payments: { captures: [{ status: "PENDING", amount: { currency_code: "USD", value: "50.00" } }] } }],
        },
      },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({ kind: "pending", providerStatus: "PENDING" });
  });

  it("reports a declined capture as failed", async () => {
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: {
          id: "ord_1",
          status: "COMPLETED",
          purchase_units: [{ payments: { captures: [{ status: "DECLINED" }] } }],
        },
      },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "provider_status:DECLINED" });
  });

  it("stays unknown on a COMPLETED order without capture evidence (authorized is possible too)", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "ord_1", status: "COMPLETED", purchase_units: [{}] } },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome.kind).toBe("unknown");
  });

  it("reports a voided order as failed", async () => {
    const { adapter } = readBackAdapter([{ status: 200, body: { id: "ord_1", status: "VOIDED" } }]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "provider_status:VOIDED" });
  });

  it("settles a completed refund with the actual refunded amount", async () => {
    const { adapter } = readBackAdapter([
      { status: 200, body: { id: "ref_1", status: "COMPLETED", amount: { currency_code: "USD", value: "12.34" } } },
    ]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "refund", providerObjectId: "ref_1" },
    });
    expect(outcome).toMatchObject({
      kind: "settled",
      settledAmount: { value: "12.34", currency: "USD" },
    });
  });

  it("reads a pending refund as pending and failed/cancelled refunds as failed", async () => {
    const pending = readBackAdapter([{ status: 200, body: { id: "ref_1", status: "PENDING" } }]);
    expect(
      await pending.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "refund", providerObjectId: "ref_1" },
      }),
    ).toMatchObject({ kind: "pending", providerStatus: "PENDING" });

    const failed = readBackAdapter([{ status: 200, body: { id: "ref_1", status: "FAILED" } }]);
    expect(
      await failed.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "refund", providerObjectId: "ref_1" },
      }),
    ).toMatchObject({ kind: "failed", reason: "provider_status:FAILED" });

    const cancelled = readBackAdapter([{ status: 200, body: { id: "ref_1", status: "CANCELLED" } }]);
    expect(
      await cancelled.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "refund", providerObjectId: "ref_1" },
      }),
    ).toMatchObject({ kind: "failed", reason: "provider_status:CANCELLED" });
  });

  it("settles a payout batch only when its single item succeeded and the amount is present", async () => {
    const settled = readBackAdapter([
      {
        status: 200,
        body: {
          batch_header: { batch_status: "SUCCESS" },
          items: [
            { transaction_status: "SUCCESS", amount: { currency_code: "USD", value: "100.00" } },
          ],
        },
      },
    ]);
    expect(
      await settled.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      }),
    ).toMatchObject({ kind: "settled", settledAmount: { value: "100.00", currency: "USD" } });

    // 事实 trap 7：批 SUCCESS ≠ item SUCCESS。
    const itemFailed = readBackAdapter([
      {
        status: 200,
        body: {
          batch_header: { batch_status: "SUCCESS" },
          items: [{ transaction_status: "FAILED" }],
        },
      },
    ]);
    expect(
      await itemFailed.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      }),
    ).toMatchObject({ kind: "failed", reason: "provider_status:FAILED" });

    // 无金额证据 = 绝不出 settled 主张（契约：settled 必须带 settledAmount）。
    const noAmount = readBackAdapter([
      {
        status: 200,
        body: { batch_header: { batch_status: "SUCCESS" }, items: [{ transaction_status: "SUCCESS" }] },
      },
    ]);
    const unknownOutcome = await noAmount.adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
    });
    expect(unknownOutcome.kind).toBe("unknown");

    // 非单 item 批 = 本层不可判定的形态。
    const multiItem = readBackAdapter([
      {
        status: 200,
        body: {
          batch_header: { batch_status: "SUCCESS" },
          items: [{ transaction_status: "SUCCESS" }, { transaction_status: "SUCCESS" }],
        },
      },
    ]);
    expect(
      await multiItem.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      }),
    ).toMatchObject({ kind: "unknown" });
  });

  it("reads a payout batch that is still processing as pending and a denied batch as failed", async () => {
    const processing = readBackAdapter([
      { status: 200, body: { batch_header: { batch_status: "PROCESSING" } } },
    ]);
    expect(
      await processing.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      }),
    ).toMatchObject({ kind: "pending", providerStatus: "PROCESSING" });

    const denied = readBackAdapter([{ status: 200, body: { batch_header: { batch_status: "DENIED" } } }]);
    expect(
      await denied.adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "payout", providerObjectId: "pb_1" },
      }),
    ).toMatchObject({ kind: "failed", reason: "provider_status:DENIED" });
  });

  it("reports no-record on 404", async () => {
    const { adapter } = readBackAdapter([{ status: 404, body: { name: "RESOURCE_NOT_FOUND" } }]);
    expect(
      await adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
      }),
    ).toEqual({ kind: "no-record" });
  });

  it("treats a non-200 read-back answer as unknown", async () => {
    const { adapter } = readBackAdapter([{ status: 500, body: {} }]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome.kind).toBe("unknown");
  });

  it("refuses to guess without a provider reference (PayPal has no key-based lookup)", async () => {
    const { adapter, captured } = readBackAdapter([{ status: 200, body: {} }]);
    const outcome = await adapter.readBack({ idempotencyKey: KEY });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("no idempotency-key lookup");
    expect(captured).toHaveLength(0);
  });

  it("refuses to guess when the credential slot cannot be resolved", async () => {
    const { adapter, captured } = readBackAdapter([{ status: 200, body: {} }], null);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("cannot tell which credential");
    expect(captured).toHaveLength(0);
  });

  it("has no read path for transfer objects (PayPal has none)", async () => {
    const { adapter, captured } = readBackAdapter([{ status: 200, body: {} }]);
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
    });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("transfer");
    expect(captured).toHaveLength(0);
  });

  it("treats a read-back transport failure as unknown", async () => {
    const adapter = createPaypalWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("ECONNRESET");
        },
      } as never,
      resolveCredential: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      resolveAccount: () => SLOT,
    });
    const outcome = await adapter.readBack({
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "collection", providerObjectId: "ord_1" },
    });
    expect(outcome.kind).toBe("unknown");
  });
});
