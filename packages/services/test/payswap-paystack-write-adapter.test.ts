import { describe, expect, it } from "vitest";
import type {
  PayswapProviderObjectRef,
  PayswapProviderReadBackRef,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
} from "@zcode/shared/payswap";
import { mintPayswapPaystackTransferReference } from "@zcode/shared/payswap";
import {
  PAYSWAP_PAYSTACK_WRITE_OPERATIONS,
  createPaystackWriteAdapter,
  derivePaystackReference,
} from "../src/payswap/providers/paystack/writeOperations.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";
/** 同键必得同一 reference（确定性派生）—— 断言共用这一个值。 */
const DERIVED = derivePaystackReference(KEY);
const KEY_OTHER = "idem_fedcba9876543210fedcba9876543210";

/** 规划时为 transfer 铸出并随规划入册的 reference（2026-12-27 更正；缺省实现前的 RED 只在本组用例内调用）。 */
function mintedReference(key: string = KEY): string {
  return mintPayswapPaystackTransferReference(key);
}

/**
 * 夹具密钥**不写成字面量**：`sk_test_…` / `sk_live_…` 形态会被 GitHub push protection
 * 判为真实密钥并拒收整个分支（Stripe 写适配层测试同一纪律）。运行时拼接同样验证
 * 「前缀决定环境」这条法则，且仓库里不留任何密钥形态的连续字符串。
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

/** 假 transport：记录请求，按序返回预置响应（零网络 —— 本文件不发任何真实请求）。 */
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
    contractVersion: "6.0.0",
    operation: "collections.create",
    provider: "paystack",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_paystack_1",
    providerAccountId: "PS_integration_placeholder",
    principalId: "prn_alpha",
    legId: "leg_1",
    operationId: "paystack:collections.create:leg_1",
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: { value: "50.00", currency: "NGN" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  };
}

interface AdapterDeps {
  readonly secret: string | null;
  readonly account: PayswapPaystackAccountSlot | null;
  readonly payerEmail: string | null;
  readonly withEmailResolver: boolean;
}

/** 槽形状与适配层依赖一致（避免从实现文件多导出一个类型）。 */
interface PayswapPaystackAccountSlot {
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly environment: "sandbox" | "live";
}

function adapterWith(
  responses: readonly { status: number; body: unknown }[],
  deps: Partial<AdapterDeps> = {},
) {
  const transport = fakeTransport(responses);
  const secret = deps.secret === undefined ? TEST_KEY : deps.secret;
  const account = deps.account === undefined ? SLOT : deps.account;
  const adapter = createPaystackWriteAdapter({
    apiClient: transport.client as never,
    resolveCredential: async () => secret,
    resolveAccount: () => account,
    resolvePayerEmail:
      deps.withEmailResolver === false
        ? undefined
        : async () => (deps.payerEmail === undefined ? "payer@example.test" : deps.payerEmail),
    timeoutMs: 1000,
  });
  return { adapter, captured: transport.captured };
}

const SLOT: PayswapPaystackAccountSlot = {
  connectedAccountId: "conn_paystack_1",
  providerAccountId: "PS_integration_placeholder",
  environment: "sandbox" as const,
};

function bodyOf(captured: Captured): Record<string, unknown> {
  return JSON.parse(captured.body ?? "{}") as Record<string, unknown>;
}

describe("Paystack write adapter — declared operations", () => {
  it("declares exactly the matrix-supported operations (initialize, refunds, transfers)", () => {
    const { adapter } = adapterWith([{ status: 200, body: {} }]);
    expect([...adapter.supportedOperations].sort()).toEqual([...PAYSWAP_PAYSTACK_WRITE_OPERATIONS].sort());
    expect(adapter.provider).toBe("paystack");
  });

  it("does not declare capture / payouts / confirm (no capture split, no payout object, no server-side completion)", () => {
    const { adapter } = adapterWith([{ status: 200, body: {} }]);
    const declared = adapter.supportedOperations as readonly string[];
    expect(declared).not.toContain("collections.capture");
    expect(declared).not.toContain("payouts.create");
    expect(declared).not.toContain("collections.confirm");
  });

  it("refuses undeclared operations before any network, with the closed-contract code", async () => {
    for (const operation of ["collections.capture", "payouts.create", "collections.confirm"] as const) {
      const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
      const outcome = await adapter.submit(submission({ operation }));
      expect(outcome).toMatchObject({ kind: "failed", code: "adapter_operation_not_supported" });
      expect(captured).toHaveLength(0);
    }
  });
});

describe("Paystack write adapter — request mapping", () => {
  it("initializes a collection with subunit amount, currency, deterministic reference and no idempotency header", async () => {
    const { adapter, captured } = adapterWith([
      {
        status: 200,
        body: {
          status: true,
          message: "Authorization URL created",
          data: {
            authorization_url: "https://checkout.paystack.test/abc",
            access_code: "ACCESS_fixture",
            reference: DERIVED,
          },
        },
      },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: DERIVED },
      providerStatus: "created",
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      url: "https://api.paystack.co/transaction/initialize",
      method: "POST",
    });
    expect(captured[0]?.headers["Authorization"]).toBe(`Bearer ${TEST_KEY}`);
    expect(captured[0]?.headers["Content-Type"]).toBe("application/json");
    // facts §7（检索 2026-12-08）：官方没有任何幂等头 —— 绝不发明。
    expect(captured[0]?.headers["Idempotency-Key"]).toBeUndefined();
    const body = bodyOf(captured[0]!);
    expect(body).toMatchObject({
      email: "payer@example.test",
      amount: 5000,
      currency: "NGN",
      reference: DERIVED,
    });
    expect(DERIVED).toMatch(/^[a-z0-9-]+$/);
  });

  it("falls back to the derived reference when the initialize echo omits it, and uses authorization_url as the proof", async () => {
    const { adapter, captured } = adapterWith([
      {
        status: 200,
        body: { status: true, message: "Authorization URL created", data: { authorization_url: "https://checkout.paystack.test/x" } },
      },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: DERIVED },
    });
    expect(captured).toHaveLength(1);
  });

  it("refunds against the transaction it was given, partially when an amount is present", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { status: true, message: "Refund created", data: { id: 4001, status: "pending" } } },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "refunds.create",
        operationId: "paystack:refunds.create:leg_1",
        amount: { value: "20.00", currency: "NGN" },
        beneficiary: null,
        captureMethod: null,
        object: { canonicalKind: "collection", providerObjectId: "legacy-ref-1" },
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "refund", providerObjectId: "4001" },
      providerStatus: "pending",
    });
    expect(captured[0]?.url).toBe("https://api.paystack.co/refund");
    const body = bodyOf(captured[0]!);
    expect(body).toMatchObject({ transaction: "legacy-ref-1", amount: 2000 });
  });

  it("refunds fully when no amount is given (no amount field on the wire)", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: { status: true, message: "Refund created", data: { id: 4002 } } },
    ]);
    await adapter.submit(
      submission({
        operation: "refunds.create",
        operationId: "paystack:refunds.create:leg_1",
        amount: null,
        captureMethod: null,
        object: { canonicalKind: "collection", providerObjectId: "legacy-ref-1" },
      }),
    );
    const body = bodyOf(captured[0]!);
    expect(body["transaction"]).toBe("legacy-ref-1");
    expect(body["amount"]).toBeUndefined();
  });

  it("transfers from balance to the recipient code with subunit amount, currency and deterministic reference", async () => {
    const { adapter, captured } = adapterWith([
      {
        status: 200,
        body: {
          status: true,
          message: "Transfer created",
          data: { transfer_code: "TRF_fixture1", amount: 5000, currency: "NGN", status: "pending", reference: DERIVED },
        },
      },
    ]);
    const outcome = await adapter.submit(
      submission({
        operation: "transfers.create",
        operationId: "paystack:transfers.create:leg_1",
        beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "RCP_fixture1" },
        captureMethod: null,
      }),
    );
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "transfer", providerObjectId: "TRF_fixture1" },
      providerStatus: "pending",
    });
    expect(captured[0]?.url).toBe("https://api.paystack.co/transfer");
    const body = bodyOf(captured[0]!);
    expect(body).toMatchObject({
      source: "balance",
      amount: 5000,
      recipient: "RCP_fixture1",
      reference: DERIVED,
      currency: "NGN",
      reason: "payswap paystack:transfers.create:leg_1",
    });
  });
});

/**
 * 2026-12-27 更正（facts paystack-write.md §6 trap 20 / matrix §5）：Paystack v2 指南
 * 约束 transfer reference 为 16–50 字符（小写 + `-`/`_`），既有 68 字符派生超上限。
 * 新转账的 reference 在**规划时**铸出（`mintPayswapPaystackTransferReference`）、随
 * 规划入册（planned-operation put 先于首发送）、恢复时逐字复用；适配层只校验与
 * 透传，绝不在提交/恢复时刻另铸新值（新 reference = Paystack 视为**新**转账 →
 * 双贷）。交易初始化**不**受 transfer 上限约束（facts §1：交易 reference 无已记载
 * 长度）—— initialize 恒为 68 字符确定性派生。存量（更正前入册）transfer 规划不
 * 带该字段：读回与再派发沿用当年实际发送的派生值（legacy lookup）。
 */
describe("Paystack write adapter — transfer reference (16–50, persisted once, legacy lookup)", () => {
  function transferSubmission(reference: string | undefined): PayswapProviderSubmission {
    const base = submission({
      operation: "transfers.create",
      operationId: "paystack:transfers.create:leg_1",
      beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "RCP_fixture1" },
      captureMethod: null,
    });
    if (reference === undefined) return base;
    return { ...base, providerReference: reference };
  }

  function transferReadBack(reference: string | undefined): PayswapProviderReadBackRef {
    const base: PayswapProviderReadBackRef = {
      idempotencyKey: KEY,
      providerRef: { canonicalKind: "transfer", providerObjectId: "TRF_fixture1" },
    };
    if (reference === undefined) return base;
    return { ...base, providerReference: reference };
  }

  /** 读回假 transport（与下方 read-back 组的 readBackAdapter 同款 —— 本组自带一份）。 */
  function readBackWith(responses: readonly { status: number; body: unknown }[]) {
    const transport = fakeTransport(responses);
    const adapter = createPaystackWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => SLOT,
      timeoutMs: 1000,
    });
    return { adapter, captured: transport.captured };
  }

  function acceptedTransfer(): readonly { status: number; body: unknown }[] {
    return [
      {
        status: 200,
        body: {
          status: true,
          message: "Transfer created",
          data: { transfer_code: "TRF_fixture1", amount: 5000, currency: "NGN", status: "pending" },
        },
      },
    ];
  }

  it("mints a lowercase psw- + UUID transfer reference of exactly 40 characters", () => {
    const reference = mintedReference();
    expect(reference).toMatch(/^psw-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(reference).toHaveLength(40);
    expect(reference).toBe(reference.toLowerCase());
  });

  it("mints a different reference per attempt (duplicate) and the same reference for the same key (recovery)", () => {
    // duplicate：另一笔尝试（另一幂等键）永不复用同一 reference。
    expect(mintedReference(KEY_OTHER)).not.toBe(mintedReference(KEY));
    // recovery：同一键恒得同一 reference（重启/重问安全）。
    expect(mintedReference(KEY)).toBe(mintedReference(KEY));
  });

  it("sends the persisted reference verbatim at the documented length bounds (16 and 50)", async () => {
    for (const length of [16, 50] as const) {
      const persisted = "a".repeat(length);
      const { adapter, captured } = adapterWith(acceptedTransfer(), { withEmailResolver: false });
      const outcome = await adapter.submit(transferSubmission(persisted));
      expect(outcome).toMatchObject({
        kind: "submitted",
        providerRef: { canonicalKind: "transfer", providerObjectId: "TRF_fixture1" },
      });
      expect(captured).toHaveLength(1);
      expect(bodyOf(captured[0]!)["reference"]).toBe(persisted);
    }
  });

  it("refuses a persisted reference outside the documented constraint before the network (lengths 15, 51, 68 and uppercase)", async () => {
    const cases: readonly { readonly name: string; readonly reference: string }[] = [
      { name: "15 characters (below the documented minimum)", reference: "a".repeat(15) },
      { name: "51 characters (above the documented maximum)", reference: "a".repeat(51) },
      { name: "68 characters (the retired derivation)", reference: "a".repeat(68) },
      { name: "uppercase letters", reference: "a".repeat(15) + "B".repeat(25) },
    ];
    for (const testCase of cases) {
      const { adapter, captured } = adapterWith(acceptedTransfer(), { withEmailResolver: false });
      const outcome = await adapter.submit(transferSubmission(testCase.reference));
      expect(outcome, testCase.name).toMatchObject({
        kind: "failed",
        code: "transfer_reference_invalid",
      });
      // 零网络：越界 reference 在触达 provider 之前拒绝。
      expect(captured, testCase.name).toHaveLength(0);
    }
  });

  it("never applies the transfer limit to transaction initialization (initialize keeps its 68-character derivation)", async () => {
    // 即使 submission 带 providerReference（transfer 专用字段），initialize 也忽略它 ——
    // 交易 reference 恒为幂等键的确定性派生（facts §1 无长度记载；68 在此合法）。
    const withReference = { ...submission(), providerReference: "a".repeat(40) };
    const { adapter, captured } = adapterWith([
      {
        status: 200,
        body: {
          status: true,
          message: "Authorization URL created",
          data: { authorization_url: "https://checkout.paystack.test/abc", reference: DERIVED },
        },
      },
    ]);
    const outcome = await adapter.submit(withReference);
    expect(outcome).toMatchObject({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: DERIVED },
    });
    expect(captured).toHaveLength(1);
    expect(bodyOf(captured[0]!)["reference"]).toBe(DERIVED);
    expect(DERIVED).toHaveLength(68);
  });

  it("reads a new transfer back by the persisted reference and a legacy transfer by the derived one", async () => {
    const persisted = readBackWith([
      {
        status: 200,
        body: { status: true, message: "Transfer retrieved", data: { transfer_code: "TRF_fixture1", status: "success", amount: 5000, currency: "NGN" } },
      },
    ]);
    const reference = "a".repeat(40);
    await persisted.adapter.readBack(transferReadBack(reference));
    // 新转账：读回按**提交时实际发送**的持久 reference 定位（它不可由幂等键重算）。
    expect(persisted.captured[0]?.url).toBe(`https://api.paystack.co/transfer/verify/${reference}`);

    const legacy = readBackWith([
      {
        status: 200,
        body: { status: true, message: "Transfer retrieved", data: { transfer_code: "TRF_fixture1", status: "success", amount: 5000, currency: "NGN" } },
      },
    ]);
    await legacy.adapter.readBack(transferReadBack(undefined));
    // legacy lookup：更正前入册的转账按当年实际发送的 68 字符派生值读回 —— 仍可验证。
    expect(legacy.captured[0]?.url).toBe(`https://api.paystack.co/transfer/verify/${DERIVED}`);
  });

  it("re-dispatches a legacy transfer plan with the same derived reference it was originally sent with", async () => {
    // 更正前入册的存量规划（无 providerReference）：再派发必须沿用当年的 68 字符
    // 派生值 —— 换值会让 Paystack 把重试当成**新**转账（双贷）。68 在此只作存量
    // 重试值；**新**转账恒携带 16–50 的入册 reference（上一用例）。
    const { adapter, captured } = adapterWith(acceptedTransfer(), { withEmailResolver: false });
    const outcome = await adapter.submit(transferSubmission(undefined));
    expect(outcome).toMatchObject({ kind: "submitted" });
    expect(captured).toHaveLength(1);
    expect(bodyOf(captured[0]!)["reference"]).toBe(DERIVED);
    expect(DERIVED).toHaveLength(68);
  });
});

describe("Paystack write adapter — refusals before the network", () => {
  it("refuses without a credential", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }], { secret: null });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "credential_unavailable" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a live key against a sandbox command, with zero network", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }], { secret: LIVE_KEY });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "failed", code: "environment_mismatch" });
    expect(captured).toHaveLength(0);
  });

  it("refuses XOF with the shared minor-unit table code (facts §10: XOF is deliberately out of the table)", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(submission({ amount: { value: "10.00", currency: "XOF" } }));
    expect(outcome).toMatchObject({ kind: "failed", code: "currency_not_in_minor_unit_table" });
    expect(captured).toHaveLength(0);
  });

  it("refuses an amount the currency cannot express, instead of rounding", async () => {
    const { adapter, captured } = adapterWith([{ status: 200, body: {} }]);
    const outcome = await adapter.submit(submission({ amount: { value: "1.005", currency: "NGN" } }));
    expect(outcome).toMatchObject({ kind: "failed", code: "amount_has_more_precision_than_currency" });
    expect(captured).toHaveLength(0);
  });

  it("refuses initialize with no injected payer email (facts §1: email is required; the contract carries none)", async () => {
    const noResolver = adapterWith([{ status: 200, body: {} }], { withEmailResolver: false });
    const refusedNoResolver = await noResolver.adapter.submit(submission());
    expect(refusedNoResolver).toMatchObject({ kind: "failed", code: "payer_email_missing" });
    expect(noResolver.captured).toHaveLength(0);

    const nullResolver = adapterWith([{ status: 200, body: {} }], { payerEmail: null });
    const refusedNull = await nullResolver.adapter.submit(submission());
    expect(refusedNull).toMatchObject({ kind: "failed", code: "payer_email_missing" });
    expect(nullResolver.captured).toHaveLength(0);
  });

  it("refuses a transfer with no beneficiary destination", async () => {
    const { adapter, captured } = adapterWith(
      [{ status: 200, body: {} }],
      { withEmailResolver: false },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "transfers.create",
        operationId: "paystack:transfers.create:leg_1",
        beneficiary: null,
        captureMethod: null,
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "beneficiary_destination_missing" });
    expect(captured).toHaveLength(0);
  });

  it("refuses a refund with no target and a refund against a non-collection object", async () => {
    const missing = adapterWith([{ status: 200, body: {} }], { withEmailResolver: false });
    const missingOutcome = await missing.adapter.submit(
      submission({ operation: "refunds.create", operationId: "paystack:refunds.create:leg_1", object: null, captureMethod: null }),
    );
    expect(missingOutcome).toMatchObject({ kind: "failed", code: "object_reference_missing" });
    expect(missing.captured).toHaveLength(0);

    const wrongKind = adapterWith([{ status: 200, body: {} }], { withEmailResolver: false });
    const wrongKindOutcome = await wrongKind.adapter.submit(
      submission({
        operation: "refunds.create",
        operationId: "paystack:refunds.create:leg_1",
        object: { canonicalKind: "transfer", providerObjectId: "TRF_fixture1" },
        captureMethod: null,
      }),
    );
    expect(wrongKindOutcome).toMatchObject({ kind: "failed", code: "provider_reference_kind_mismatch" });
    expect(wrongKind.captured).toHaveLength(0);
  });
});

describe("Paystack write adapter — duplicate reference is an error, not a replay (facts §1/§7)", () => {
  const DUPLICATE_BODY = {
    status: false,
    message: "Duplicate Transaction Reference: This transaction reference has already been used on this integration",
  };
  const VERIFY_BODY = {
    status: true,
    message: "Verification successful",
    data: { id: 12345, status: "pending", amount: 5000, currency: "NGN", reference: DERIVED },
  };

  it("reads back by the same reference and returns the existing session's honest state, without a second initialize", async () => {
    const { adapter, captured } = adapterWith([
      { status: 400, body: DUPLICATE_BODY },
      { status: 200, body: VERIFY_BODY },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({
      kind: "submitted",
      // 缺陷修复回归钉：同一操作恒以**同一身份**命名 —— 首次 initialize 以 reference
      //（verify 的定位键）标识 collection；duplicate 和解路径此前却优先回数值 id，
      // 于是「重问」与「首问」对同一会话给出两个不同的 provider object id。
      providerRef: { canonicalKind: "collection", providerObjectId: DERIVED },
      providerStatus: "pending",
    });
    // 恰一次 initialize + 恰一次按同一 reference 的 verify；绝不重发 initialize。
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({ method: "POST", url: "https://api.paystack.co/transaction/initialize" });
    expect(captured[1]).toMatchObject({
      method: "GET",
      url: `https://api.paystack.co/transaction/verify/${DERIVED}`,
    });
    expect(captured[1]?.headers["Authorization"]).toBe(`Bearer ${TEST_KEY}`);
    const initializeCalls = captured.filter((call) => call.url.endsWith("/transaction/initialize"));
    expect(initializeCalls).toHaveLength(1);
  });

  it("names the collection identically on first submit and on duplicate reconciliation (one operation, one identity)", async () => {
    const first = adapterWith([
      {
        status: 200,
        body: {
          status: true,
          message: "Authorization URL created",
          data: { authorization_url: "https://checkout.paystack.com/acc_fixture", access_code: "acc_fixture", reference: DERIVED },
        },
      },
    ]);
    const initial = await first.adapter.submit(submission());
    const duplicate = adapterWith([
      { status: 400, body: DUPLICATE_BODY },
      { status: 200, body: VERIFY_BODY },
    ]);
    const reconciled = await duplicate.adapter.submit(submission());
    expect(initial.kind).toBe("submitted");
    expect(reconciled.kind).toBe("submitted");
    if (initial.kind !== "submitted" || reconciled.kind !== "submitted") return;
    expect(reconciled.providerRef).toEqual(initial.providerRef);
  });

  it("detects the duplicate by the documented message even when it arrives on HTTP 200 (status NOT STATED, facts Gap 1)", async () => {
    const { adapter, captured } = adapterWith([
      { status: 200, body: DUPLICATE_BODY },
      { status: 200, body: VERIFY_BODY },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "submitted", providerStatus: "pending" });
    expect(captured).toHaveLength(2);
    expect(captured[1]?.method).toBe("GET");
  });

  it("maps the second documented duplicate phrasing (Inline/Popup) the same way", async () => {
    const { adapter, captured } = adapterWith([
      {
        status: 400,
        body: {
          status: false,
          message: "Duplicate charge request for reference: You passed the same reference while trying to initialize a transaction using the Inline or Popup method",
        },
      },
      { status: 200, body: VERIFY_BODY },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "submitted", providerStatus: "pending" });
    expect(captured).toHaveLength(2);
  });

  it("never claims failed when duplicate and verify contradict (404 on verify) — unknown instead", async () => {
    const { adapter, captured } = adapterWith([
      { status: 400, body: DUPLICATE_BODY },
      { status: 404, body: { status: false, message: "Transaction not found" } },
    ]);
    const outcome = await adapter.submit(submission());
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("do not resubmit");
    expect(captured).toHaveLength(2);
  });

  it("maps a duplicate-reconciliation transport failure to unknown, never failed", async () => {
    // 第一次调用（initialize）返回 duplicate 错误，第二次调用（和解 verify）传输失败 ——
    // 提交本体已收到答复，失败发生在读回阶段，仍必须 unknown。
    let calls = 0;
    const adapter = createPaystackWriteAdapter({
      apiClient: {
        async request() {
          calls += 1;
          if (calls === 1) {
            return new Response(JSON.stringify(DUPLICATE_BODY), { status: 400 });
          }
          throw new Error("socket hang up");
        },
      } as never,
      resolveCredential: async () => TEST_KEY,
      resolvePayerEmail: async () => "payer@example.test",
    });
    const outcome = await adapter.submit(submission());
    expect(calls).toBe(2);
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("duplicate-reference reconciliation");
  });
});

describe("Paystack write adapter — outcome mapping", () => {
  it("maps a status:false validation error to failed (proves nothing moved)", async () => {
    const { adapter, captured } = adapterWith(
      [{ status: 200, body: { status: false, message: "You must specify a valid amount" } }],
      { withEmailResolver: false },
    );
    const outcome = await adapter.submit(
      submission({
        operation: "transfers.create",
        operationId: "paystack:transfers.create:leg_1",
        beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "RCP_fixture1" },
        captureMethod: null,
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", code: "provider_rejected_request", message: "You must specify a valid amount" });
    expect(captured).toHaveLength(1);
  });

  it("maps insufficient-balance and recipient errors to failed (rejected before any effect)", async () => {
    const cases: readonly { status: number; body: unknown }[] = [
      { status: 200, body: { status: false, message: "Insufficient balance on this integration" } },
      { status: 400, body: { status: false, message: "Recipient not found" } },
    ];
    for (const response of cases) {
      const { adapter } = adapterWith([response], { withEmailResolver: false });
      const outcome = await adapter.submit(
        submission({
          operation: "transfers.create",
          operationId: "paystack:transfers.create:leg_1",
          beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "RCP_fixture1" },
          captureMethod: null,
        }),
      );
      expect(outcome.kind).toBe("failed");
    }
  });

  it("maps 401 to failed authentication and carries the provider's message", async () => {
    const unauthorized = adapterWith([{ status: 401, body: { status: false, message: "Invalid key" } }]);
    expect(await unauthorized.adapter.submit(submission())).toEqual({
      kind: "failed",
      code: "provider_authentication_failed",
      message: "Invalid key",
    });
  });

  it("maps a 403 to failed and lets the provider's own message say why (403 is not only a scope signal)", async () => {
    // 缺陷修复回归钉（live 探针 2026-12-11）：真实 API 对**商户级**拒绝同样答 403 +
    // status:false + message ——「Currency not supported by merchant」（本商户未开通
    // KES/ZAR 收款）。HTTP 403 只能证明「被拒、未生效」；一律记 provider_permission_denied
    // 会把币种未开通误述成 key 权限问题，并丢掉 provider 自己的说明。带封套 message =
    // 以原文为准（provider_rejected_request）；无封套说明才按 facts §9 记权限缺失。
    const merchantRule = adapterWith([
      { status: 403, body: { status: false, message: "Currency not supported by merchant" } },
    ]);
    expect(
      await merchantRule.adapter.submit(submission({ amount: { value: "10.00", currency: "KES" } })),
    ).toEqual({
      kind: "failed",
      code: "provider_rejected_request",
      message: "Currency not supported by merchant",
    });
    const withMessage = adapterWith([{ status: 403, body: { status: false, message: "Missing scope" } }]);
    expect(await withMessage.adapter.submit(submission())).toEqual({
      kind: "failed",
      code: "provider_rejected_request",
      message: "Missing scope",
    });
    // 裸 403（无可读封套）：不发明原因 —— facts §9 的权限缺失。
    const bare = adapterWith([{ status: 403, body: null }]);
    expect(await bare.adapter.submit(submission())).toEqual({
      kind: "failed",
      code: "provider_permission_denied",
      message: "HTTP 403",
    });
  });

  it("maps 429/5xx/transport to unknown, never failed", async () => {
    const cases: readonly { status: number; body: unknown }[] = [
      { status: 429, body: { status: false, message: "Too many requests" } },
      { status: 500, body: {} },
      { status: 503, body: null },
    ];
    for (const response of cases) {
      const { adapter } = adapterWith([response]);
      const outcome = await adapter.submit(submission());
      expect(outcome.kind).toBe("unknown");
    }

    const adapter = createPaystackWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("ECONNRESET");
        },
      } as never,
      resolveCredential: async () => TEST_KEY,
      resolvePayerEmail: async () => "payer@example.test",
    });
    const outcome = await adapter.submit(submission());
    expect(outcome).toMatchObject({ kind: "unknown" });
    if (outcome.kind !== "unknown") return;
    expect(outcome.note).toContain("ECONNRESET");
  });

  it("treats status:true without an object identifier as unknown, not submitted", async () => {
    const refundWithoutId = adapterWith([{ status: 200, body: { status: true, message: "ok", data: {} } }]);
    expect(
      await refundWithoutId.adapter.submit(
        submission({
          operation: "refunds.create",
          operationId: "paystack:refunds.create:leg_1",
          amount: null,
          captureMethod: null,
          object: { canonicalKind: "collection", providerObjectId: "legacy-ref-1" },
        }),
      ),
    ).toMatchObject({ kind: "unknown" });

    const noEnvelope = adapterWith([{ status: 200, body: { hello: "world" } }]);
    expect(await noEnvelope.adapter.submit(submission())).toMatchObject({ kind: "unknown" });
  });
});

describe("Paystack write adapter — read-back (authoritative; facts §2/§6/§11)", () => {
  const COLLECTION_REF: PayswapProviderObjectRef = { canonicalKind: "collection", providerObjectId: "12345" };
  const TRANSFER_REF: PayswapProviderObjectRef = { canonicalKind: "transfer", providerObjectId: "TRF_fixture1" };
  const REFUND_REF: PayswapProviderObjectRef = { canonicalKind: "refund", providerObjectId: "4001" };

  function readBackAdapter(responses: readonly { status: number; body: unknown }[], slot: typeof SLOT | null = SLOT) {
    const transport = fakeTransport(responses);
    const adapter = createPaystackWriteAdapter({
      apiClient: transport.client as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => slot,
      timeoutMs: 1000,
    });
    return { adapter, captured: transport.captured };
  }

  it("settles a successful transaction with the amount converted from subunits", async () => {
    const { adapter, captured } = readBackAdapter([
      {
        status: 200,
        body: {
          status: true,
          message: "Verification successful",
          data: { id: 12345, status: "success", amount: 5000, currency: "NGN", reference: DERIVED },
        },
      },
    ]);
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF });
    expect(outcome).toMatchObject({
      kind: "settled",
      providerRef: COLLECTION_REF,
      providerStatus: "success",
      settledAmount: { value: "50.00", currency: "NGN" },
    });
    // 读回按幂等键再派生同一 reference（facts §11：verify by reference）。
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toBe(`https://api.paystack.co/transaction/verify/${DERIVED}`);
  });

  it("reads the non-conclusive transaction statuses as pending", async () => {
    const cases = ["ongoing", "pending", "processing", "queued"] as const;
    for (const status of cases) {
      const { adapter } = readBackAdapter([
        {
          status: 200,
          body: { status: true, message: "Verification successful", data: { id: 12345, status, amount: 5000, currency: "NGN" } },
        },
      ]);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toMatchObject({
        kind: "pending",
        providerStatus: status,
      });
    }
  });

  it("reads an unpaid session's `abandoned` as pending, never as failed (it is the standing state of a payable session)", async () => {
    // 缺陷修复回归钉（live 探针 2026-12-11）：fresh initialize 的未支付会话**立刻**读回
    // abandoned —— 它是「客户尚未完成」的常态（facts §2「The customer hasn't completed
    // the transaction」+ §3「Every transaction includes a link that can be used to complete
    // payment」），会话仍可支付。映射为 failed 会让 host 把仍可支付的会话记成
    // failed_not_settled（终局），而客户随后仍可能付款。
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: { status: true, message: "Verification successful", data: { id: 12345, status: "abandoned", amount: 5000, currency: "NGN" } },
      },
    ]);
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toEqual({
      kind: "pending",
      providerStatus: "abandoned",
    });
  });

  it("reads a failed transaction as failed and a reversed one as failed(transaction_reversed)", async () => {
    const cases: readonly { status: string; reason: string }[] = [
      { status: "failed", reason: "provider_status:failed" },
      { status: "reversed", reason: "transaction_reversed" },
    ];
    for (const testCase of cases) {
      const { adapter } = readBackAdapter([
        {
          status: 200,
          body: { status: true, message: "Verification successful", data: { id: 12345, status: testCase.status, amount: 5000, currency: "NGN" } },
        },
      ]);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toMatchObject({
        kind: "failed",
        reason: testCase.reason,
        providerStatus: testCase.status,
      });
    }
  });

  it("reports no-record on 404 and unknown on other non-200 answers", async () => {
    const missing = readBackAdapter([{ status: 404, body: { status: false, message: "Transaction not found" } }]);
    expect(await missing.adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toEqual({
      kind: "no-record",
    });

    const broken = readBackAdapter([{ status: 500, body: null }]);
    expect(await broken.adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toMatchObject({
      kind: "unknown",
    });
  });

  it("settles a successful transfer by its documented verify endpoint", async () => {
    const { adapter, captured } = readBackAdapter([
      {
        status: 200,
        body: {
          status: true,
          message: "Transfer retrieved",
          data: { id: 9001, transfer_code: "TRF_fixture1", status: "success", amount: 5000, currency: "NGN" },
        },
      },
    ]);
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF });
    expect(outcome).toMatchObject({
      kind: "settled",
      settledAmount: { value: "50.00", currency: "NGN" },
      providerStatus: "success",
    });
    expect(captured[0]?.url).toBe(`https://api.paystack.co/transfer/verify/${DERIVED}`);
  });

  it("maps the documented transfer status enum: pending/otp/received → pending; conclusive failures → failed; queued stays unknown (facts trap 7)", async () => {
    const pendingStatuses = ["pending", "otp", "received"] as const;
    for (const status of pendingStatuses) {
      const { adapter } = readBackAdapter([
        { status: 200, body: { status: true, data: { transfer_code: "TRF_fixture1", status, amount: 5000, currency: "NGN" } } },
      ]);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF })).toMatchObject({
        kind: "pending",
        providerStatus: status,
      });
    }

    const failedCases: readonly { status: string; reason: string }[] = [
      { status: "failed", reason: "provider_status:failed" },
      { status: "reversed", reason: "transfer_reversed" },
      { status: "abandoned", reason: "provider_status:abandoned" },
      { status: "blocked", reason: "provider_status:blocked" },
      { status: "rejected", reason: "provider_status:rejected" },
    ];
    for (const testCase of failedCases) {
      const { adapter } = readBackAdapter([
        { status: 200, body: { status: true, data: { transfer_code: "TRF_fixture1", status: testCase.status, amount: 5000, currency: "NGN" } } },
      ]);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF })).toMatchObject({
        kind: "failed",
        reason: testCase.reason,
      });
    }

    // facts §6 trap 7：`queued` 不是 transfer 状态（只是响应 message）—— 不发明映射。
    const queued = readBackAdapter([
      { status: 200, body: { status: true, data: { transfer_code: "TRF_fixture1", status: "queued", amount: 5000, currency: "NGN" } } },
    ]);
    expect(await queued.adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF })).toMatchObject({
      kind: "unknown",
    });
  });

  it("reads a transaction whose refund is in flight as pending — `reversal-pending` is non-final in both directions", async () => {
    // 缺陷修复回归钉（live 旅程 2026-12-11/12）：已付成的交易提交退款后立刻读回
    // `reversal-pending`。它不在 facts §2 的已发布枚举里，但 facts §4 的退款状态表把
    // 「Reversal Pending」记为退款 pending/processing 时的**交易**状态：退款 processed →
    // Reversed；退款 failed → 回到 Success。两个去向都还开着 → pending（非终局）。
    // live：2026-12-11T23:30Z 读回 reversal-pending，退款 23:45:05Z processed，
    // 2026-12-12 同一交易读回 reversed —— 两次读回之间没有任何人工干预。
    // 记 failed = 把尚未发生的逆转当成已发生；记 settled = 在逆转途中声称资金在位；
    // 永久 unknown = 一个已记载的 provider 状态永远无法对账。
    const { adapter } = readBackAdapter([
      {
        status: 200,
        body: {
          status: true,
          message: "Verification successful",
          data: { id: 12345, status: "reversal-pending", amount: 5000, currency: "NGN" },
        },
      },
    ]);
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: COLLECTION_REF })).toEqual({
      kind: "pending",
      providerStatus: "reversal-pending",
    });
  });

  it("reads a refund back by the documented Fetch Refund endpoint, by the refund id the submit returned", async () => {
    // 缺陷修复（live 旅程 2026-12-12）：此前法则 9 / facts §4 记「退款无已记载读回端点」，
    // 每一笔退款读回恒答 unknown（本用例的位置曾是一枚把该错误事实钉成法则的用例）。
    // 官方 API 参考列有 GET /refund/:id（Fetch Refund）与 GET /refund（List Refunds）；
    // 真实 API 对 2026-12-11 的测试退款答 200 + status:true + data.status "processed"
    // + refunded_at。读回端点是已记载事实 —— 不是发明。
    const { adapter, captured } = readBackAdapter([
      {
        status: 200,
        body: {
          status: true,
          message: "Refund retrieved",
          data: {
            id: 19594465,
            status: "processed",
            amount: 1000,
            currency: "GHS",
            refunded_at: "2026-12-11T23:45:05.000Z",
            fully_deducted: 1,
          },
        },
      },
    ]);
    const refundRef: PayswapProviderObjectRef = { canonicalKind: "refund", providerObjectId: "19594465" };
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: refundRef });
    expect(outcome).toMatchObject({
      kind: "settled",
      providerRef: refundRef,
      providerStatus: "processed",
      settledAmount: { value: "10.00", currency: "GHS" },
    });
    // 退款对象由 id 定位（提交答复给出的 data.id）—— 不是幂等键派生的 reference。
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toBe("https://api.paystack.co/refund/19594465");
  });

  it("maps the refund status table: pending/processing → pending; failed → failed; needs-attention and unmapped stay unknown", async () => {
    const refundRecord = (status: string) => ({ id: 4001, status, amount: 5000, currency: "NGN" });
    for (const status of ["pending", "processing"] as const) {
      const { adapter } = readBackAdapter([{ status: 200, body: { status: true, data: refundRecord(status) } }]);
      expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF })).toEqual({
        kind: "pending",
        providerStatus: status,
      });
    }
    // facts §4：「Refund cannot be processed. Your account is credited with refund amount.」
    // —— 未生效（唯一能证明「没动钱」的退款终局）。
    const failed = readBackAdapter([{ status: 200, body: { status: true, data: refundRecord("failed") } }]);
    expect(await failed.adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF })).toEqual({
      kind: "failed",
      reason: "provider_status:failed",
      providerStatus: "failed",
    });
    // needs-attention：仅由 retry 端点记载 —— 需商户以客户银行资料重试；自身读回不会
    // 自行了结，资金结局未定 → 具名 unknown（交 operator），不当 pending 轮询、不记 failed。
    const attention = readBackAdapter([{ status: 200, body: { status: true, data: refundRecord("needs-attention") } }]);
    const attentionOutcome = await attention.adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF });
    expect(attentionOutcome.kind).toBe("unknown");
    if (attentionOutcome.kind !== "unknown") return;
    expect(attentionOutcome.note).toContain("needs-attention");

    // 表外状态不发明映射。
    const unmapped = readBackAdapter([{ status: 200, body: { status: true, data: refundRecord("reversed") } }]);
    expect((await unmapped.adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF })).kind).toBe("unknown");
  });

  it("never settles a processed refund it cannot state, and reports no-record for a refund id Paystack does not know", async () => {
    // processed 但缺 amount/currency：说不出结算金额 = 不声称结算。
    const mute = readBackAdapter([{ status: 200, body: { status: true, data: { id: 4001, status: "processed" } } }]);
    const muteOutcome = await mute.adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF });
    expect(muteOutcome.kind).toBe("unknown");

    // live 2026-12-12：GET /refund/1 → HTTP 404 + status:false + "Refund not found"。
    const missing = readBackAdapter([{ status: 404, body: { status: false, message: "Refund not found" } }]);
    expect(await missing.adapter.readBack({ idempotencyKey: KEY, providerRef: REFUND_REF })).toEqual({
      kind: "no-record",
    });
  });

  it("refuses to guess without a canonical object kind, and when no plan resolves for the key", async () => {
    const noRef = readBackAdapter([{ status: 200, body: {} }]);
    expect((await noRef.adapter.readBack({ idempotencyKey: KEY })).kind).toBe("unknown");

    const noSlot = readBackAdapter([{ status: 200, body: {} }], null);
    const noSlotOutcome = await noSlot.adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF });
    expect(noSlotOutcome.kind).toBe("unknown");
    if (noSlotOutcome.kind !== "unknown") return;
    expect(noSlotOutcome.note).toContain("which Paystack connection");
    expect(noSlot.captured).toHaveLength(0);
  });

  it("treats a read-back credential/environment mismatch as unknown, never failed", async () => {
    const { adapter } = readBackAdapter([{ status: 200, body: {} }]);
    const mismatched = createPaystackWriteAdapter({
      apiClient: (async () => new Response(null, { status: 500 })) as never,
      resolveCredential: async () => LIVE_KEY,
      resolveAccount: () => SLOT,
    });
    const outcome = await mismatched.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF });
    expect(outcome.kind).toBe("unknown");
    void adapter;
  });

  it("treats a read-back transport failure as unknown", async () => {
    const adapter = createPaystackWriteAdapter({
      apiClient: {
        async request() {
          throw new Error("ECONNRESET");
        },
      } as never,
      resolveCredential: async () => TEST_KEY,
      resolveAccount: () => SLOT,
    });
    const outcome = await adapter.readBack({ idempotencyKey: KEY, providerRef: TRANSFER_REF });
    expect(outcome.kind).toBe("unknown");
  });
});

describe("Paystack write adapter — submit outcome typing sanity", () => {
  it("every outcome it returns is one of the closed submit kinds", async () => {
    const outcomes: PayswapProviderSubmitOutcome[] = [];
    const submitted = adapterWith([
      { status: 200, body: { status: true, message: "ok", data: { authorization_url: "https://checkout.paystack.test/a", reference: DERIVED } } },
    ]);
    outcomes.push(await submitted.adapter.submit(submission()));

    const failed = adapterWith([{ status: 400, body: { status: false, message: "bad" } }]);
    outcomes.push(await failed.adapter.submit(submission()));

    const unknown = adapterWith([{ status: 503, body: null }]);
    outcomes.push(await unknown.adapter.submit(submission()));

    for (const outcome of outcomes) {
      expect(["submitted", "declined", "failed", "unknown"]).toContain(outcome.kind);
    }
  });
});
