/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据（Stripe 纵切）的法则证明。
 *
 * 缺陷史（TL handoff 2026-12-12 §3 GAP-1）：生产 resolver 的能力记录只从读回推
 * 导**读**操作 —— 词汇表 card_payments/transfers/payouts 全部映射到 `.read`，六个
 * 写操作从不进记录；§6 New Task 写管线电池能绿只因测试注入了手写 fixture 记录。
 * 本电池立法则：写操作条目只从**可信 provider 证据**派生（账户读回 / 凭据权限 /
 * 已记载限制）+ host 政策事实（结构性 restriction，如实标注不是 provider 读回），
 * 且**同一条记录**同时过资格引擎与写能力门（不变量 I23/I24）。负面闭集的逐条
 * typed 拒绝住 payswap-p8-write-capability-negative.test.ts。
 *
 * 被测法则：
 * 1. **证据端口（Stripe，IO 半）**：`GET /v1/account` 的五个已记载面
 *    （charges_enabled / payouts_enabled / capabilities / default_currency /
 *    country）全部捕获；401 = 唯一 auth-failed 证据；403 = 凭据权限边界
 *    （typed 错误表 → restricted）；其余一切 = unavailable（unknown ≠ failed）；
 *    模式与前缀不一致 = 零网络；秘密只进 Authorization 头。
 * 2. **面缺席 = unknown**：wire 上缺席/畸形的面不发明任何操作条目；
 *    `refunds.create` 没有账户级读回面 —— 永不凭相关旗推断 enabled。
 * 3. **凭据类别是事实不是声明**：sk（已记载 unrestricted）/ rk（受限键 —— 写权限
 *    无任何只读面可证 → restricted）/ 托管占位（键类别在宿主进程内不可读 ——
 *    **绝不**把合成 sk_ 前缀当成 unrestricted 证据 → restricted）。
 * 4. **结构化 restriction**：结算腿查询的每个维度（currency / purpose /
 *    recipientKind）都有同类 restriction；币种 allow = 账户读回的 default_currency
 *    经已核验 ISO-4217 指数表表达；purpose/recipientKind = host 政策（note 如实
 *    标注）。
 * 5. **同记录同过两法**（I23/I24）：带写证据的记录在真实编译器产出的腿上，
 *    资格引擎 eligible 且写能力门 permitted；读半不变；无写证据 = 写条目缺席。
 *
 * 载荷 fixture 镜像 2026-12-12 对真实 Stripe test-mode `/v1/account` 的只读观测
 * （Standard 账户自读 = 13 键精简形，`requirements` 整个缺席）；真实键的端到端
 * 证明住 desktop 的 live 装配电池（payswap-p8-write-capability-live.test.ts）。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import {
  PAYSWAP_PURPOSE_CODES,
  PAYSWAP_WRITE_OPERATIONS,
  evaluatePayswapOperationCapability,
  type PayswapCapabilityGateInput,
} from "@zcode/shared/payswap";
import {
  CUSTODIAN_SECRET_MARKER,
  compilePayswapIntent,
  createStripeWriteCapabilityEvidencePort,
  derivePayswapCapabilityRecord,
  derivePayswapWriteOperationCapabilities,
  evaluatePayswapEligibility,
  payswapCapabilityRecordSchema,
  payswapWriteCapabilityEvidenceSchema,
  type PayswapCapabilityRecord,
  type PayswapCapabilityRestriction,
  type PayswapWriteCapabilityEvidence,
} from "@zcode/services/node";

const NOW = "2026-12-12T12:00:00.000Z";
const INTENT_ID = "01926f1a-7c3b-7e21-8a9b-4c1d2e3f4a5b";
const PURPOSE = "business_payment";
const SK = `sk_test_${"a1b2c3d4".repeat(6)}`;
const RK = `rk_test_${"a1b2c3d4".repeat(6)}`;

// ---------------------------------------------------------------------------
// fixture：真实形状的 /v1/account 载荷（id 为占位 —— 真实账户 id 不入库）
// ---------------------------------------------------------------------------

function stripeAccountBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "acct_1W1FixtureAccount0",
    object: "account",
    business_type: null,
    capabilities: {
      bancontact_payments: "active",
      blik_payments: "active",
      card_payments: "active",
      cartes_bancaires_payments: "pending",
      eps_payments: "active",
      giropay_payments: "active",
      ideal_payments: "active",
      klarna_payments: "active",
      link_payments: "active",
      p24_payments: "active",
      sepa_debit_payments: "inactive",
      sofort_payments: "active",
      transfers: "active",
    },
    charges_enabled: true,
    country: "FR",
    created: 1700000000,
    default_currency: "usd",
    details_submitted: true,
    payouts_enabled: false,
    settings: {},
    type: "standard",
    ...overrides,
  };
}

interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function portWith(respond: (capture: CapturedRequest) => Response) {
  const calls: CapturedRequest[] = [];
  const apiClient: ApiClient = {
    async request(input, init) {
      const capture: CapturedRequest = { url: String(input), init };
      calls.push(capture);
      return respond(capture);
    },
  };
  return {
    calls,
    port: createStripeWriteCapabilityEvidencePort({
      apiClient,
      accountUrl: "https://api.stripe.test/v1/account",
    }),
  };
}

const baseInput = { providerId: "stripe", mode: "test" as const, secretKind: "api-key" as const };

async function evidenced(secret = SK, body: unknown = stripeAccountBody()) {
  const { port } = portWith(() => jsonResponse(body));
  const outcome = await port({ ...baseInput, secret });
  if (outcome.kind !== "evidenced") throw new Error(`expected evidenced, got ${outcome.kind}`);
  return outcome.evidence;
}

const operationsOf = (evidence: PayswapWriteCapabilityEvidence) =>
  Object.fromEntries(evidence.operations.map((op) => [op.operation, op]));

// ---------------------------------------------------------------------------
// 同记录过两法的台架（约束维度取自真实编译器 —— 交叉电池同款）
// ---------------------------------------------------------------------------

const READ_BACK_EVIDENCE = {
  capabilities: [
    { name: "card_payments", status: "active" as const },
    { name: "transfers", status: "active" as const },
  ],
  requirements: null,
};

function recordOf(evidence: PayswapWriteCapabilityEvidence | null): PayswapCapabilityRecord | null {
  return derivePayswapCapabilityRecord({
    providerId: "stripe",
    connectionId: "conn-1",
    outcome: { kind: "verified", providerAccountId: "acct_1", evidence: READ_BACK_EVIDENCE },
    now: NOW,
    ...(evidence === null ? {} : { writeCapabilityEvidence: evidence }),
  });
}

function recipientEvidence(currency = "USD") {
  return {
    kind: "verified-recipient" as const,
    recipientId: "rcpt-1",
    identity: { evidenceRef: "evd-rcpt-1", source: "verified-recipient-registry", verifiedAt: NOW },
    acceptances: [{ rail: { class: "psp_internal" as const }, currency }],
    freshnessBoundMs: 3_600_000,
  };
}

/** 真实编译器的原始结局（提名 transfers.create —— 约束维度不由本电池手写）。 */
function compileLeg(record: PayswapCapabilityRecord, currency = "USD") {
  return compilePayswapIntent({
    draft: {
      description: "pay Acme 100 USD for October services",
      kind: "send",
      amount: "100.00",
      currency,
      senderConnectionId: "conn-1",
      recipientId: "rcpt-1",
      purpose: { code: PURPOSE },
      operation: "transfers.create",
    },
    intentId: INTENT_ID,
    principalId: "principal-1",
    senderCapabilityRecord: record,
    recipientEvidence: recipientEvidence(currency),
    now: NOW,
  });
}

function legQuery(record: PayswapCapabilityRecord, currency = "USD") {
  const outcome = compileLeg(record, currency);
  if (outcome.kind !== "intent") throw new Error(`expected a compiled intent, got ${outcome.kind}`);
  return outcome.eligibilityQuery;
}

function gate(record: PayswapCapabilityRecord, currency = "USD") {
  const input: PayswapCapabilityGateInput = {
    environment: "sandbox",
    operation: "transfers.create",
    record: { providerId: record.providerId, connectionId: record.connectionId, revision: record.revision, operations: record.operations },
    expectedConnectionId: record.connectionId,
    expectedProviderId: record.providerId,
    expectedRevision: record.revision,
    money: { value: "100.00", currency },
    purpose: PURPOSE,
    beneficiaryRequired: true,
    beneficiary: {
      beneficiaryId: "rcpt-1",
      revision: 1,
      verified: true,
      payoutEligible: true,
      destinationKind: "connect_account",
      providerDestinationId: "acct_connected_9",
    },
  };
  return evaluatePayswapOperationCapability(input);
}

const entryOf = (record: PayswapCapabilityRecord, operation: string) =>
  record.operations.find((candidate) => candidate.operation === operation);

const writeEntries = (record: PayswapCapabilityRecord) =>
  record.operations.filter((candidate) => (PAYSWAP_WRITE_OPERATIONS as readonly string[]).includes(candidate.operation));

// ---------------------------------------------------------------------------
// §A Stripe 证据端口（IO 半）
// ---------------------------------------------------------------------------

describe("Stripe write-capability evidence port — all documented faces captured from the account read-back", () => {
  it("captures charges_enabled / payouts_enabled / capabilities / default_currency / country and maps them onto the write operations", async () => {
    const evidence = await evidenced();
    expect(evidence.providerId).toBe("stripe");
    expect(evidence.providerAccountId).toBe("acct_1W1FixtureAccount0");
    expect(evidence.credential).toEqual({ class: "unrestricted" });
    // 币种与国家规范化为大写 ISO（与意图币种 ^[A-Z]{3}$、ISO 3166-1 alpha-2 同域）。
    expect(evidence.defaultCurrency).toBe("USD");
    expect(evidence.country).toBe("FR");
    const byOp = operationsOf(evidence);
    expect(byOp["collections.create"]?.status).toBe("enabled");
    expect(byOp["collections.confirm"]?.status).toBe("enabled");
    expect(byOp["collections.capture"]?.status).toBe("enabled");
    expect(byOp["transfers.create"]?.status).toBe("enabled");
    // 真实沙盒账户上的诚实负例：payouts_enabled=false → restricted，理由指名读回面。
    expect(byOp["payouts.create"]?.status).toBe("restricted");
    expect(byOp["payouts.create"]?.reason).toContain("payouts_enabled");
    // J-FIX-2：refunds.create 的账户级支持 = 已记载 API 可用性（无 capability 旗）
    // —— 条目恒发 + 诚实 note（事务级资格归规划门的交易绑定证据）。
    expect(byOp["refunds.create"]?.status).toBe("enabled");
    expect(byOp["refunds.create"]?.reason).toContain("documented provider API support");
    expect(byOp["refunds.create"]?.reason).toContain("transaction-specific eligibility is enforced at planning");
    expect(payswapWriteCapabilityEvidenceSchema.safeParse(evidence).success).toBe(true);
  });

  it("sends the secret only in the Authorization header and never in the outcome", async () => {
    const { port, calls } = portWith(() => jsonResponse(stripeAccountBody()));
    const outcome = await port({ ...baseInput, secret: SK });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.stripe.test/v1/account");
    expect(calls[0]?.init?.method).toBe("GET");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SK}`);
    const serialized = JSON.stringify(outcome);
    expect(serialized.includes(SK)).toBe(false);
    expect(serialized.includes(SK.slice("sk_test_".length))).toBe(false);
  });

  it("a face absent or malformed on the wire is unknown — no operation entry is invented from it", async () => {
    const { charges_enabled: _charges, ...noCharges } = stripeAccountBody();
    const withoutCharges = operationsOf(await evidenced(SK, noCharges));
    expect(withoutCharges["collections.create"]).toBeUndefined();
    expect(withoutCharges["collections.confirm"]).toBeUndefined();
    expect(withoutCharges["collections.capture"]).toBeUndefined();
    expect(withoutCharges["transfers.create"]?.status).toBe("enabled");

    const { capabilities: _capabilities, ...noCapabilities } = stripeAccountBody();
    expect(operationsOf(await evidenced(SK, noCapabilities))["transfers.create"]).toBeUndefined();

    const { default_currency: _currency, ...noCurrency } = stripeAccountBody();
    expect((await evidenced(SK, noCurrency)).defaultCurrency).toBeNull();

    const malformed = operationsOf(await evidenced(SK, stripeAccountBody({ charges_enabled: "yes", payouts_enabled: 1 })));
    expect(malformed["collections.create"]).toBeUndefined();
    expect(malformed["payouts.create"]).toBeUndefined();
  });

  it("transfers rides capabilities.transfers (or the documented legacy_payments) with the read-back status semantics", async () => {
    const transferOf = async (capabilities: Record<string, string>) =>
      operationsOf(await evidenced(SK, stripeAccountBody({ capabilities })))["transfers.create"];
    expect(await transferOf({ transfers: "pending" })).toMatchObject({ status: "pending" });
    expect(await transferOf({ transfers: "inactive" })).toMatchObject({ status: "restricted" });
    // 能力面在场但未请求该能力 = 非 active（「capability 须 active 才能执行其动作」）。
    expect(await transferOf({ card_payments: "active" })).toMatchObject({ status: "restricted" });
    // 已记载：「legacy_payments 能力启用 charges、payouts 与 transfers」。
    expect(await transferOf({ legacy_payments: "active" })).toMatchObject({ status: "enabled" });
  });

  it("HTTP 401 is the only auth-failed evidence; every other failure is unavailable (unknown ≠ failed)", async () => {
    const unauthorized = portWith(() => jsonResponse({ error: { type: "invalid_request_error" } }, 401));
    const outcome = await unauthorized.port({ ...baseInput, secret: SK });
    expect(outcome).toMatchObject({ kind: "auth-failed" });
    expect(JSON.stringify(outcome).includes(SK)).toBe(false);

    for (const status of [400, 404, 429, 500, 503]) {
      const failing = portWith(() => jsonResponse({ error: { type: "server_error" } }, status));
      expect(await failing.port({ ...baseInput, secret: SK })).toMatchObject({ kind: "unavailable" });
    }
    const nonJson = portWith(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await nonJson.port({ ...baseInput, secret: SK })).toMatchObject({ kind: "unavailable" });
    const noId = portWith(() => jsonResponse({ object: "account", charges_enabled: true }));
    expect(await noId.port({ ...baseInput, secret: SK })).toMatchObject({ kind: "unavailable" });
    const thrown = portWith(() => {
      throw new Error("socket hang up");
    });
    expect(await thrown.port({ ...baseInput, secret: SK })).toMatchObject({ kind: "unavailable" });
  });

  it("a key prefix that disagrees with the connection record's mode is a local inconsistency — unavailable, zero network", async () => {
    const { port, calls } = portWith(() => jsonResponse(stripeAccountBody()));
    const outcome = await port({ ...baseInput, mode: "live", secret: SK });
    expect(outcome).toMatchObject({ kind: "unavailable" });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(outcome).includes(SK)).toBe(false);
  });

  it("assembly mismatches throw before any network reach (providerId / secretKind routing errors)", async () => {
    const { port, calls } = portWith(() => jsonResponse(stripeAccountBody()));
    await expect(port({ ...baseInput, providerId: "paystack", secret: SK })).rejects.toThrow(/stripe/i);
    await expect(port({ ...baseInput, secretKind: "client-secret", secret: SK })).rejects.toThrow(/api-key/);
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// §B 凭据类别（事实不是声明）
// ---------------------------------------------------------------------------

describe("credential class is a fact, never a claim", () => {
  it("a restricted key (rk_) derives restricted entries — no read face evidences its write permission", async () => {
    const evidence = await evidenced(RK);
    expect(evidence.credential).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    // 账户面读起来全部 enabled 也没用 —— 凭据边界压过账户面（保守序）。
    expect(operationsOf(evidence)["transfers.create"]?.status).toBe("enabled");
    const entries = derivePayswapWriteOperationCapabilities(evidence);
    // J-FIX-2：refunds.create 条目在场（账户级已记载支持）—— 凭据受限保守压 restricted。
    expect(entries).toHaveLength(6);
    for (const entry of entries) expect(entry.status).toBe("restricted");
    const refunds = entries.find((op) => op.operation === "refunds.create");
    expect(refunds?.status).toBe("restricted");
    expect(refunds?.restrictions).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "entitlement" })]),
    );
  });

  it("a custodian routing placeholder is never read as an unrestricted key class", async () => {
    // 托管占位恒带合成 sk_test_ 前缀（runtime.ts：为模式推导而设）—— 真实键可能是 rk。
    const placeholder = `sk_test_${CUSTODIAN_SECRET_MARKER}:payswap:psp:stripe:conn-1:api-key`;
    const evidence = await evidenced(placeholder);
    expect(evidence.credential).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    // 零凭据材料：占位值本身与其槽后缀都不外泄（边界 note 只说事实）。
    const serialized = JSON.stringify(evidence);
    expect(serialized.includes(placeholder)).toBe(false);
    expect(serialized.includes("payswap:psp:stripe:conn-1:api-key")).toBe(false);
    expect(derivePayswapWriteOperationCapabilities(evidence).every((op) => op.status === "restricted")).toBe(true);
  });

  it("HTTP 403 (the documented permission failure) is the typed error-table row for insufficient credential permission → every write restricted", async () => {
    const { port } = portWith(() =>
      jsonResponse(
        {
          error: {
            type: "invalid_request_error",
            message: "This API key does not have the required permissions to perform this request.",
          },
        },
        403,
      ),
    );
    const outcome = await port({ ...baseInput, secret: RK });
    if (outcome.kind !== "evidenced") throw new Error(`expected evidenced, got ${outcome.kind}`);
    expect(outcome.evidence.credential).toMatchObject({ class: "restricted", writeAccess: "denied" });
    expect(outcome.evidence.operations).toHaveLength(PAYSWAP_WRITE_OPERATIONS.length);
    expect(outcome.evidence.operations.every((op) => op.status === "restricted")).toBe(true);
    // 账户面未读到 = unknown；provider 的错误消息不外泄进证据（只留 typed 结论）。
    expect(outcome.evidence.defaultCurrency).toBeNull();
    expect(outcome.evidence.country).toBeNull();
    expect(JSON.stringify(outcome.evidence)).not.toContain("required permissions");
    const entries = derivePayswapWriteOperationCapabilities(outcome.evidence);
    expect(entries.find((op) => op.operation === "payouts.create")?.restrictions[0]).toMatchObject({ kind: "entitlement" });
  });
});

// ---------------------------------------------------------------------------
// §C 纯派生法则（provider 无关半）
// ---------------------------------------------------------------------------

describe("derivation law — one enabled entry carries every settlement-leg dimension as a structured restriction", () => {
  it("an enabled write entry carries exactly currency / purpose / recipientKind, each host-evaluable by both engines", async () => {
    const entries = derivePayswapWriteOperationCapabilities(await evidenced());
    const transfer = entries.find((op) => op.operation === "transfers.create");
    if (transfer === undefined) throw new Error("transfers.create entry missing");
    expect(transfer.status).toBe("enabled");
    expect(transfer.restrictions.map((r) => r.kind)).toEqual(["currency", "purpose", "recipientKind"]);
    const [currency, purpose, recipientKind] = transfer.restrictions as [
      PayswapCapabilityRestriction,
      PayswapCapabilityRestriction,
      PayswapCapabilityRestriction,
    ];
    expect(currency.allow).toEqual(["USD"]);
    // 注解是 provider 中性的（Stripe 的端点出处住 Stripe 证据模块的头注），指名读回
    // 币种与它经以表达的那张已核验指数表。
    expect(currency.note).toContain("USD");
    expect(currency.note).toContain("minor-unit");
    expect(currency.note).toContain("FR");
    expect(purpose.allow).toEqual([...PAYSWAP_PURPOSE_CODES]);
    expect(recipientKind.allow).toEqual(["verified-recipient"]);
    // host 政策事实如实标注 —— 不是 provider 读回。
    expect(purpose.note).toContain("host policy");
    expect(recipientKind.note).toContain("host policy");
    // 每个可被放行的条目只携带 host 能求值的限制类别（country / feeCap / other /
    // entitlement 在生产写面上无法求值 —— 见 negative 电池的残留法则说明）。
    for (const entry of entries.filter((candidate) => candidate.status === "enabled")) {
      for (const restriction of entry.restrictions) {
        expect(["currency", "purpose", "recipientKind"]).toContain(restriction.kind);
      }
    }
  });

  it("the currency allow-list is the read-back default currency expressed through the verified minor-unit table — never the whole table", async () => {
    const sek = await evidenced(SK, stripeAccountBody({ default_currency: "sek" }));
    expect(sek.defaultCurrency).toBe("SEK");
    const sekTransfer = derivePayswapWriteOperationCapabilities(sek).find((op) => op.operation === "transfers.create");
    // 账户默认币种在已核验指数表之外 → 无可证币种（空 allow = 一律拒绝），绝不默认
    // 指数、绝不并入整张表。
    expect(sekTransfer?.status).toBe("enabled");
    expect(sekTransfer?.restrictions.find((r) => r.kind === "currency")).toMatchObject({ allow: [] });

    const jpy = await evidenced(SK, stripeAccountBody({ default_currency: "jpy" }));
    expect(
      derivePayswapWriteOperationCapabilities(jpy).find((op) => op.operation === "transfers.create")?.restrictions[0],
    ).toMatchObject({ kind: "currency", allow: ["JPY"] });
  });

  it("a restricted entry puts its unevidenced or unmet boundary first so both engines refuse before any dimension is adjudicated", async () => {
    const payout = derivePayswapWriteOperationCapabilities(await evidenced()).find((op) => op.operation === "payouts.create");
    expect(payout?.status).toBe("restricted");
    expect(payout?.restrictions[0]).toMatchObject({ kind: "entitlement", note: expect.stringContaining("payouts_enabled") });
    const restrictedKey = derivePayswapWriteOperationCapabilities(await evidenced(RK)).find((op) => op.operation === "transfers.create");
    expect(restrictedKey?.status).toBe("restricted");
    expect(restrictedKey?.restrictions[0]).toMatchObject({ kind: "entitlement" });
  });

  it("a pending capability stays pending (not enabled, not restricted)", async () => {
    const pending = await evidenced(SK, stripeAccountBody({ capabilities: { transfers: "pending" } }));
    const transfer = derivePayswapWriteOperationCapabilities(pending).find((op) => op.operation === "transfers.create");
    expect(transfer?.status).toBe("pending");
    expect(transfer?.restrictions.map((r) => r.kind)).toEqual(["currency", "purpose", "recipientKind"]);
  });

  it("without a currency face an enabled verdict is not emitted at all — a settlement leg always queries currency", async () => {
    const { default_currency: _currency, ...noCurrency } = stripeAccountBody();
    const entries = derivePayswapWriteOperationCapabilities(await evidenced(SK, noCurrency));
    expect(entries.some((op) => op.operation === "transfers.create")).toBe(false);
    expect(entries.some((op) => op.operation === "collections.create")).toBe(false);
    // 拒绝型条目仍在（理由可见）。
    expect(entries.find((op) => op.operation === "payouts.create")?.status).toBe("restricted");
  });

  it("every derived entry satisfies the existing record schema (no second status vocabulary, no new restriction kind)", async () => {
    for (const secret of [SK, RK]) {
      const record = recordOf(await evidenced(secret));
      if (record === null) throw new Error("record missing");
      expect(payswapCapabilityRecordSchema.safeParse(record).success).toBe(true);
      expect(payswapCapabilityRecordSchema.safeParse(JSON.parse(JSON.stringify(record))).success).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// §D 同一条记录同时过资格引擎与写能力门（I23 / I24）
// ---------------------------------------------------------------------------

describe("one record satisfies both laws (I23/I24) — the write half rides the existing record schema", () => {
  it("a record derived with write evidence passes the eligibility engine and the write gate on the same compiled leg", async () => {
    const record = recordOf(await evidenced());
    if (record === null) throw new Error("record missing");
    const query = legQuery(record);
    expect(Object.keys(query.constraints).sort()).toEqual(["currency", "purpose", "recipientKind"]);
    expect(evaluatePayswapEligibility({ query, record, now: NOW })).toMatchObject({ kind: "answer", eligible: true });
    expect(gate(record)).toEqual({ kind: "permitted" });
  });

  it("first Windows MVP (2026-12-26) — a refused nomination names the evidenced operations, and the named collection compiles: a merchant's payment request reaches collections.create without an engineered draft", async () => {
    // Installed build `62494a59`, GLM-5.3-Flash, plain "Create a $25 payment request":
    // the model nominated `create_payment_request`, the refusal named no operation, the
    // nomination was dropped and the intent compiled to the read-half operation — which
    // cannot execute. No approval card was ever raised.
    const record = recordOf(await evidenced());
    if (record === null) throw new Error("record missing");
    const request = (operation: string) =>
      compilePayswapIntent({
        draft: {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: "conn-1",
          operation,
          purpose: { code: PURPOSE },
        },
        intentId: INTENT_ID,
        principalId: "principal-1",
        senderCapabilityRecord: record,
        recipientEvidence: null,
        now: NOW,
      });
    const guess = request("create_payment_request");
    expect(guess.kind).toBe("refused");
    if (guess.kind !== "refused") return;
    expect(guess.refused.code).toBe("intent_operation_unsupported");
    const evidencedOperations = record.operations
      .filter((op) => op.status !== "unavailable")
      .map((op) => op.operation);
    expect(evidencedOperations).toContain("collections.create");
    // The refusal is where the model learns which operations this account can run.
    for (const operation of evidencedOperations) expect(guess.refused.message).toContain(operation);
    // Operation ids only — the provider account never reaches a refusal message.
    expect(guess.refused.message).not.toContain("acct_1");

    // The operation the refusal names is the draft that executes.
    const corrected = request("collections.create");
    expect(corrected.kind).toBe("intent");
    if (corrected.kind === "intent") expect(corrected.intent.operation).toBe("collections.create");
  });

  it("the read half is unchanged — the same record still carries the read operations from capability flags", async () => {
    const record = recordOf(await evidenced());
    if (record === null) throw new Error("record missing");
    expect(entryOf(record, "collections.read")?.status).toBe("enabled");
    expect(entryOf(record, "transfers.read")?.status).toBe("enabled");
    // 写条目与读条目在同一记录里并存、互不覆盖（J-FIX-2 起 refunds.create 亦在场）。
    expect(writeEntries(record).map((op) => op.operation).sort()).toEqual(
      [
        "collections.capture",
        "collections.confirm",
        "collections.create",
        "payouts.create",
        "refunds.create",
        "transfers.create",
      ].sort(),
    );
    expect(record.evidence.hasCapabilityEvidence).toBe(true);
  });

  it("without structured write evidence the card_payments flag opens only the read mappings — every write op stays unknown in both engines (J-MVP-12)", () => {
    const record = recordOf(null);
    if (record === null) throw new Error("record missing");
    // J-MVP-12（GAP-1 × J-MVP-7 调和）：读回旗对写操作的映射只在写证据在场时应用
    // —— key 类权威住 custodian 写证据半（J-FIX-1），restricted key 的账户照样
    // 读回 card_payments active。写证据缺席 → collections.create 不产条目
    // （unknown）；读映射（collections.read / payment_objects.read）原样。
    // live 路径不变：生产装配的写证据 reader 在场（wiring 钉），写半由
    // captureStripeWriteOperationEvidence（charges_enabled 面）开 collections.create。
    expect(writeEntries(record)).toEqual([]);
    expect(entryOf(record, "collections.create")).toBeUndefined();
    expect(entryOf(record, "collections.read")?.status).toBe("enabled");
    // 编译面：提名 transfers 写操作 = typed 拒绝（transfers 词汇仍只映射读 ——
    // 用户提名永不压过证据）。
    expect(compileLeg(record)).toMatchObject({ kind: "refused", refused: { code: "intent_operation_unsupported" } });
    // 引擎/写门：按编译器对已证据操作产出的同一腿查询形状（§D 首行已证三维度）
    // 直接求值 —— 无条目 = unknown。写操作一律 unknown（collections.create 与
    // transfers.create 同门 —— 这是与 J-MVP-7 原钉的分歧点，调和后的法则）。
    for (const operation of ["collections.create", "transfers.create"] as const) {
      const query = {
        operation,
        connectionId: "conn-1",
        constraints: { currency: "USD", purpose: PURPOSE, recipientKind: "verified-recipient" },
      };
      expect(evaluatePayswapEligibility({ query, record, now: NOW })).toMatchObject({ kind: "answer", eligible: false });
      const verdict = evaluatePayswapOperationCapability({
        environment: "sandbox",
        operation,
        record,
        expectedConnectionId: "conn-1",
        expectedProviderId: "stripe",
        money: { value: "100.00", currency: "USD" },
        beneficiaryRequired: false,
        beneficiary: null,
      });
      expect(verdict).toEqual({ kind: "refused", code: "capability_operation_unknown" });
    }
  });

  it("a typed capability-gap connection never gains write entries even if write evidence is supplied (the gap wins)", async () => {
    const evidence = await evidenced();
    const record = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: "conn-1",
      outcome: {
        kind: "verified",
        providerAccountId: null,
        identityGap: { code: "provider_identity_not_exposed", message: "no identity surface" },
        capabilityGap: { code: "capability_evidence_not_exposed", message: "no capability surface" },
      },
      writeCapabilityEvidence: evidence,
      now: NOW,
    });
    if (record === null) throw new Error("record missing");
    // J-MVP-7：typed 缺口连接的全部词汇表操作都 unavailable —— 条目在场（gap wins）
    // 但无一可执行（写条目同样 unavailable —— 缺口永不被提升）。
    expect(writeEntries(record).map((op) => op.operation)).toEqual(["collections.create"]);
    for (const op of record.operations) expect(op.status).toBe("unavailable");
  });
});
