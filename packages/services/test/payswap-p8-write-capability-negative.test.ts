/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据的负面闭集（逐条 typed 拒绝）。
 *
 * 被测法则（每条都落在**由证据派生**的记录上 —— 不是手写 fixture）：
 * 1. unsupported currency —— 结算腿币种不在账户读回的默认币种内：引擎 ineligible
 *    + 写门 `capability_currency_not_allowed`。
 * 2. 凭据权限不足 —— 受限键：引擎 ineligible（entitlement blocker）+ 写门
 *    `capability_restriction_not_evaluated`。
 * 3. 证据过期（freshness 法则）—— 引擎 `eligibility_evidence_stale`；写门
 *    `capability_revision_stale`；异连接记录 `capability_record_mismatch`。
 *    （连接撤销的行住 desktop 装配电池 —— 它需要真实账户服务的 revoked 终态。）
 * 4. 账户级 × 事务级分层（J-FIX-2）—— refunds.create 的账户级支持 = 已记载 API
 *    可用性（两门在账户级一致）；**事务级**资格（对象绑定/生命周期/剩余可退）
 *    是规划门的交易绑定裁决（三新码，见 operation-class battery 的事务臂）。
 * 5. unsupported operation —— 读操作不可执行、adapter 未声明即拒、adapter 缺席。
 * 6. 环境错位 —— host 派生环境是唯一权威；live 门恒闭。
 * 7. 未验证接收方 —— `beneficiary_missing` / `beneficiary_unverified`；编译面
 *    `intent_recipient_unverified`。
 * 8. 模型制造能力证据 —— 请求封套无键可携、证据 schema strict、caller 供的
 *    operations 不是推导输入。
 *
 * 另钉**契约残差的修复翻转**（PR #184 以 KNOWN RESIDUAL 立约，J-FIX-3 翻转）：
 * beneficiary-less 收款（collections.create）双门同过；身份/证据缺席仍 fail-closed。
 */

import { describe, expect, it } from "vitest";
import {
  createPayswapProviderAdapterRegistry,
  evaluatePayswapOperationCapability,
  payswapLegIdempotencyKey,
  payswapOperationRequestSchema,
  planPayswapWrite,
  type PayswapCapabilityGateInput,
  type PayswapExtensionReleaseRef,
  type PayswapOperationId,
  type PayswapOperationRequest,
  type PayswapProviderAdapter,
  type PayswapProviderAdapterRegistry,
  type PayswapResolvedBeneficiary,
} from "@zcode/shared/payswap";
import {
  compilePayswapIntent,
  createStripeWriteCapabilityEvidencePort,
  derivePayswapCapabilityRecord,
  evaluatePayswapEligibility,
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
// 证据 fixture（经真实证据端口从真实形状的 /v1/account 载荷派生 —— 法则电池同款）
// ---------------------------------------------------------------------------

function stripeAccountBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "acct_1W1FixtureAccount0",
    object: "account",
    business_type: null,
    capabilities: { card_payments: "active", transfers: "active" },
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

async function evidenced(secret = SK, body: unknown = stripeAccountBody()) {
  const port = createStripeWriteCapabilityEvidencePort({
    apiClient: { async request() { return new Response(JSON.stringify(body), { status: 200 }); } },
    accountUrl: "https://api.stripe.test/v1/account",
  });
  const outcome = await port({ providerId: "stripe", mode: "test", secretKind: "api-key", secret });
  if (outcome.kind !== "evidenced") throw new Error(`expected evidenced, got ${outcome.kind}`);
  return outcome.evidence;
}

function recordOf(evidence: PayswapWriteCapabilityEvidence, providerId = "stripe"): PayswapCapabilityRecord {
  const record = derivePayswapCapabilityRecord({
    providerId,
    connectionId: "conn-1",
    outcome: {
      kind: "verified",
      providerAccountId: "acct_1",
      evidence: { capabilities: [{ name: "card_payments", status: "active" }], requirements: null },
    },
    writeCapabilityEvidence: evidence,
    now: NOW,
  });
  if (record === null) throw new Error("record missing");
  return record;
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

const BENEFICIARY: PayswapResolvedBeneficiary = {
  beneficiaryId: "rcpt-1",
  revision: 1,
  verified: true,
  payoutEligible: true,
  destinationKind: "connect_account",
  providerDestinationId: "acct_connected_9",
};

function compile(record: PayswapCapabilityRecord, draft: Record<string, unknown>, recipient = recipientEvidence("USD") as ReturnType<typeof recipientEvidence> | null) {
  return compilePayswapIntent({
    draft: {
      description: "pay Acme for October services",
      kind: "send",
      amount: "100.00",
      currency: "USD",
      senderConnectionId: "conn-1",
      recipientId: "rcpt-1",
      purpose: { code: PURPOSE },
      operation: "transfers.create",
      ...draft,
    } as never,
    intentId: INTENT_ID,
    principalId: "principal-1",
    senderCapabilityRecord: record,
    recipientEvidence: recipient,
    now: NOW,
  });
}

/** 结算腿查询 —— 约束维度由真实编译器产出（不手写）。 */
function legQuery(record: PayswapCapabilityRecord, currency = "USD", operation = "transfers.create") {
  const outcome = compile(record, { currency, operation });
  if (outcome.kind !== "intent") throw new Error(`expected a compiled intent, got ${JSON.stringify(outcome)}`);
  return outcome.eligibilityQuery;
}

function gate(input: Partial<PayswapCapabilityGateInput> & { record: PayswapCapabilityRecord }) {
  return evaluatePayswapOperationCapability({
    environment: "sandbox",
    operation: "transfers.create",
    expectedConnectionId: "conn-1",
    expectedProviderId: "stripe",
    expectedRevision: input.record.revision,
    money: { value: "100.00", currency: "USD" },
    purpose: PURPOSE,
    beneficiaryRequired: true,
    beneficiary: BENEFICIARY,
    ...input,
    // record 恒取自 input（门的记录视图 = 传入记录的投影 —— 调用方不可用 spread
    // 塞入另一条不一致的记录）。J-FIX-3 起投影必须保留 evidence 身份半（入账
    // 收款类的权威主体读它 —— 剥掉即假 fail-closed）。
    record: {
      providerId: input.record.providerId,
      connectionId: input.record.connectionId,
      revision: input.record.revision,
      operations: input.record.operations,
      evidence: input.record.evidence,
    },
  });
}

function refusalCode(verdict: ReturnType<typeof evaluatePayswapOperationCapability>): string {
  if (verdict.kind !== "refused") throw new Error(`expected a refusal, got ${JSON.stringify(verdict)}`);
  return verdict.code;
}

const entryOf = (record: PayswapCapabilityRecord, operation: string) =>
  record.operations.find((candidate) => candidate.operation === operation);

const engine = (record: PayswapCapabilityRecord, currency = "USD", operation = "transfers.create", now = NOW) =>
  evaluatePayswapEligibility({ query: legQuery(record, currency, operation), record, now });

// ---------------------------------------------------------------------------
// 八类 typed 拒绝
// ---------------------------------------------------------------------------

describe("negative closure on an evidence-derived record — every refusal is typed (fail-closed)", () => {
  it("unsupported currency: both engines refuse a leg whose currency is not the account's read-back default", async () => {
    const record = recordOf(await evidenced());
    const answer = engine(record, "EUR");
    expect(answer).toMatchObject({ kind: "answer", eligible: false });
    if (answer.kind === "answer") expect(answer.blockers.map((b) => b.kind)).toContain("currency");
    expect(refusalCode(gate({ record, money: { value: "100.00", currency: "EUR" } }))).toBe("capability_currency_not_allowed");
    // 账户默认币种在已核验指数表之外：任何币种都无可证 allow。
    const sek = recordOf(await evidenced(SK, stripeAccountBody({ default_currency: "sek" })));
    expect(refusalCode(gate({ record: sek }))).toBe("capability_currency_not_allowed");
  });

  it("insufficient credential permission: a restricted key refuses in both engines — even though the account faces read enabled", async () => {
    const record = recordOf(await evidenced(RK));
    expect(entryOf(record, "transfers.create")?.status).toBe("restricted");
    const answer = engine(record);
    expect(answer).toMatchObject({ kind: "answer", eligible: false });
    if (answer.kind === "answer") expect(answer.blockers.map((b) => b.kind)).toContain("entitlement");
    const verdict = gate({ record });
    expect(refusalCode(verdict)).toBe("capability_restriction_not_evaluated");
    if (verdict.kind === "refused") expect(verdict.restrictionKind).toBe("entitlement");
    // 账户面拒绝同理（payouts_enabled=false）：两法同向。
    const accountRestricted = recordOf(await evidenced());
    expect(engine(accountRestricted, "USD", "payouts.create")).toMatchObject({ kind: "answer", eligible: false });
    expect(refusalCode(gate({ record: accountRestricted, operation: "payouts.create" }))).toBe("capability_restriction_not_evaluated");
  });

  it("evidence staleness: the engine refuses a record older than the freshness bound; the gate refuses a stale asserted revision and a foreign connection", async () => {
    const record = recordOf(await evidenced());
    expect(engine(record)).toMatchObject({ eligible: true });
    expect(engine(record, "USD", "transfers.create", "2026-12-13T12:00:00.001Z")).toMatchObject({
      kind: "refused",
      refused: { code: "eligibility_evidence_stale" },
    });
    expect(refusalCode(gate({ record, expectedRevision: record.revision + 1 }))).toBe("capability_revision_stale");
    expect(refusalCode(gate({ record, expectedConnectionId: "conn-other" }))).toBe("capability_record_mismatch");
    expect(refusalCode(gate({ record, expectedProviderId: "paypal" }))).toBe("capability_record_mismatch");
  });

  it("account-level vs transaction-level (J-FIX-2): refunds.create is evidenced at the account level and both engines agree — without the transaction binding the planning gate owns the typed refusal", async () => {
    const record = recordOf(await evidenced());
    const refunds = entryOf(record, "refunds.create");
    if (refunds === undefined) throw new Error("refunds.create entry missing (J-FIX-2 account-level support)");
    expect(refunds.status).toBe("enabled");
    expect(refunds.restrictions.map((r) => r.kind)).toContain("recipientKind");
    // 编译面：提名有证据的操作 → 编译成立（账户级）。
    expect(compile(record, { operation: "refunds.create" })).toMatchObject({ kind: "intent" });
    const query = { ...legQuery(record), operation: "refunds.create" };
    const answer = evaluatePayswapEligibility({ query, record, now: NOW });
    expect(answer).toMatchObject({ kind: "answer", eligible: true });
    // 写门（账户级限制）：条目限制全过 → permitted（transactionRequired 缺席 =
    // 计划面尚未接线交易绑定的形态；接线后 reversal 类恒 transactionRequired，
    // 缺绑定答 transaction_binding_missing —— 见 operation-class battery 的事务臂）。
    expect(gate({ record, operation: "refunds.create", beneficiaryRequired: false, beneficiary: null })).toEqual({
      kind: "permitted",
    });
  });

  it("unverified recipient: the beneficiary must be host-verified — in the gate and at compile time", async () => {
    const record = recordOf(await evidenced());
    expect(refusalCode(gate({ record, beneficiary: null }))).toBe("beneficiary_missing");
    expect(refusalCode(gate({ record, beneficiary: { ...BENEFICIARY, verified: false } }))).toBe("beneficiary_unverified");
    // recipientKind 限制在收款方未经 host 核验时同样拒绝（值域只有 verified-recipient）。
    expect(refusalCode(gate({ record, beneficiaryRequired: false, beneficiary: { ...BENEFICIARY, verified: false } }))).toBe(
      "beneficiary_unverified",
    );
    expect(compile(record, {}, null)).toMatchObject({ kind: "refused", refused: { code: "intent_recipient_unverified" } });
  });

  it("a model cannot fabricate capability evidence: no request field carries it, extra evidence keys are refused, and caller-supplied operations are not a derivation input", async () => {
    const evidence = await evidenced();
    const request = writeRequest("transfers.create");
    // 请求封套是 strict 的 —— 没有任何键能携带能力证据。
    expect(payswapOperationRequestSchema.safeParse(request).success).toBe(true);
    const forgedCapability = { operations: [{ operation: "refunds.create", status: "enabled", restrictions: [] }] };
    expect(payswapOperationRequestSchema.safeParse({ ...request, capability: forgedCapability }).success).toBe(false);
    expect(payswapOperationRequestSchema.safeParse({ ...request, operations: forgedCapability.operations }).success).toBe(false);

    // 证据 schema 是 strict 的 —— 伪造的结论、未知操作、闭集外状态都进不来。
    expect(payswapWriteCapabilityEvidenceSchema.safeParse({ ...evidence, claims: forgedCapability.operations }).success).toBe(false);
    expect(
      payswapWriteCapabilityEvidenceSchema.safeParse({
        ...evidence,
        operations: [...evidence.operations, { operation: "refunds.create", status: "enabled", enabled: true }],
      }).success,
    ).toBe(false);
    expect(
      payswapWriteCapabilityEvidenceSchema.safeParse({
        ...evidence,
        operations: [...evidence.operations, { operation: "payouts_unknown", status: "enabled" }],
      }).success,
    ).toBe(false);
    for (const status of ["unavailable", "available", "unknown"]) {
      expect(
        payswapWriteCapabilityEvidenceSchema.safeParse({
          ...evidence,
          operations: [...evidence.operations, { operation: "refunds.create", status }],
        }).success,
      ).toBe(false);
    }
    expect(payswapWriteCapabilityEvidenceSchema.safeParse({ ...evidence, credential: { class: "unrestricted", writeAccess: "denied" } }).success).toBe(false);

    // 推导输入面没有「caller 供 operations」的入口 —— 运行时多余键被忽略，写条目仍
    // 只来自证据。
    const forgedRecord = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: "conn-1",
      outcome: { kind: "verified", providerAccountId: "acct_1", evidence: { capabilities: [{ name: "card_payments", status: "active" }], requirements: null } },
      writeCapabilityEvidence: evidence,
      now: NOW,
      operations: forgedCapability.operations,
      writeOperations: forgedCapability.operations,
    } as never);
    if (forgedRecord === null) throw new Error("record missing");
    // J-FIX-2 下 refunds.create 条目在证（来自推导自身的 capture）；caller 供的
    // operations 不是推导输入 —— 记录条目恰等于合法推导集（伪造输入零增量）。
    const legitRecord = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: "conn-1",
      outcome: { kind: "verified", providerAccountId: "acct_1", evidence: { capabilities: [{ name: "card_payments", status: "active" }], requirements: null } },
      writeCapabilityEvidence: evidence,
      now: NOW,
    });
    if (legitRecord === null) throw new Error("legit record missing");
    expect(forgedRecord.operations).toEqual(legitRecord.operations);
    expect(entryOf(forgedRecord, "transfers.create")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 规划门（环境错位 / unsupported operation）—— 全门次序在证据派生记录上复核
// ---------------------------------------------------------------------------

function writeRequest(operation: string, environment: "sandbox" | "live" = "sandbox"): PayswapOperationRequest {
  const intent = { intentId: INTENT_ID, intentRevision: 1, routeId: "rt-standalone", legId: "leg-standalone", factsDigest: "facts-standalone" };
  return {
    contractVersion: "6.0.0",
    operation,
    provider: "stripe",
    environment,
    principal: { principalId: "principal-1", workspaceId: "ws-1" },
    account: { connectionId: "conn-1", providerAccountId: "acct_1", capabilityRevision: 1 },
    subject: { kind: "outbound", money: { value: "60.00", currency: "USD" }, beneficiary: { beneficiaryId: "rcpt-1", revision: 1 } },
    fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
    intent,
    authorization: { authorizationId: "auth-1", grantId: "auth-1", grantSequence: 1 },
    approval: { approvalId: "apv-1", cardDigest: "0".repeat(64) },
    idempotency: { key: payswapLegIdempotencyKey({ intentId: intent.intentId, intentRevision: 1 }, intent.legId), derivationVersion: 1 },
    requestedAt: NOW,
  };
}

function registryWith(supported: readonly PayswapOperationId[] | null): PayswapProviderAdapterRegistry {
  const registry = createPayswapProviderAdapterRegistry();
  if (supported !== null) {
    registry.register({
      provider: "stripe",
      supportedOperations: supported,
      async submit() {
        throw new Error("the planning gate must never dispatch");
      },
      async readBack() {
        throw new Error("the planning gate must never dispatch");
      },
    });
  }
  return registry;
}

type PlanInput = Parameters<typeof planPayswapWrite>[0];

describe("planning gate on an evidence-derived record — environment and operation refusals stay typed", () => {
  const record = recordOf({
    providerId: "stripe",
    providerAccountId: "acct_1",
    credential: { class: "unrestricted" },
    defaultCurrency: "USD",
    country: "FR",
    operations: [{ operation: "transfers.create", status: "enabled" }],
  });
  const host: PlanInput["host"] = {
    principal: { principalId: "principal-1", workspaceId: "ws-1" },
    account: { connectionId: "conn-1", providerAccountId: "acct_1" },
    environment: "sandbox",
    capability: record,
    beneficiary: BENEFICIARY,
    fee: null,
    purpose: PURPOSE,
    approval: { kind: "approved" },
    attempt: 1,
  };

  function plan(input: { request?: Partial<PayswapOperationRequest>; host?: Partial<PlanInput["host"]>; supported?: readonly PayswapOperationId[] | null } = {}) {
    return planPayswapWrite({
      request: { ...writeRequest("transfers.create"), ...input.request },
      host: { ...host, ...input.host },
      deriveIdempotencyKey: (derivation) =>
        payswapLegIdempotencyKey({ intentId: derivation.intent.intentId, intentRevision: derivation.intent.intentRevision }, derivation.intent.legId),
      computeDisclosureDigest: () => "0".repeat(64),
      adapters: registryWith(input.supported === undefined ? ["transfers.create"] : input.supported),
    });
  }

  it("an evidence-derived record passes every planning stage (never dispatching)", () => {
    expect(plan()).toEqual({ kind: "planned", submission: expect.objectContaining({ operation: "transfers.create", amount: { value: "60.00", currency: "USD" } }) });
  });

  it("environment mismatch: a request that disagrees with the host-derived environment is refused before the capability gate; live stays closed", () => {
    expect(plan({ request: { environment: "live" } })).toMatchObject({ kind: "refused", code: "environment_mismatch", stage: "environment" });
    // live 门恒闭：host 派生环境为 live 时能力门前即拒（请求自称什么都没用）。
    expect(plan({ request: { environment: "live" }, host: { environment: "live" } })).toMatchObject({
      kind: "refused",
      code: "environment_live_gate_closed",
      stage: "capability",
    });
  });

  it("unsupported operation: a read operation is not executable; an adapter that does not declare the operation refuses; a missing adapter is named", () => {
    expect(plan({ request: { operation: "collections.read" } })).toMatchObject({ kind: "refused", code: "operation_not_executable", stage: "capability" });
    expect(plan({ supported: ["collections.create"] })).toMatchObject({ kind: "refused", code: "adapter_operation_not_supported", stage: "adapter" });
    expect(plan({ supported: null })).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "adapter" });
  });

  it("a namespaced provider id is well-formed wire text and never falls back to a built-in adapter", () => {
    // Provider identity law (contract 6.0.0): the request and the capability record may speak a
    // namespaced id, and every earlier gate passes. Nothing is registered for that id, so the
    // planning gate answers adapter_missing — the prefix "stripe" buys no access to Stripe's adapter.
    const evidence = recordOf({
      providerId: "stripe-labs.example-pay",
      providerAccountId: "acct_1",
      credential: { class: "unrestricted" },
      defaultCurrency: "USD",
      country: "FR",
      operations: [{ operation: "transfers.create", status: "enabled" }],
    }, "stripe-labs.example-pay");
    const parsed = payswapOperationRequestSchema.safeParse({ ...writeRequest("transfers.create"), provider: "stripe-labs.example-pay" });
    expect(parsed.success).toBe(true);
    expect(plan({ request: { provider: "stripe-labs.example-pay" }, host: { capability: evidence } })).toMatchObject({
      kind: "refused",
      code: "adapter_missing",
      stage: "adapter",
    });
  });

  it("an unknown operation stays unknown through the whole planning gate — no later stage rescues it", () => {
    expect(plan({ request: { operation: "refunds.create" } })).toMatchObject({ kind: "refused", code: "capability_operation_unknown", stage: "capability" });
    expect(plan({ request: { operation: "payouts.create" } })).toMatchObject({ kind: "refused", code: "capability_operation_unknown", stage: "capability" });
  });
});

describe("P8.3 — the planning gate binds an installed provider's plan to the adapter's release", () => {
  const PROVIDER = "stripe-labs.example-pay" as PayswapOperationRequest["provider"];
  const RELEASE: PayswapExtensionReleaseRef = {
    providerId: PROVIDER,
    version: "1.0.0",
    definitionDigest: "a".repeat(64),
    policyRevision: 1,
  };
  const EVIDENCE = {
    providerAccountId: "acct_1",
    credential: { class: "unrestricted" },
    defaultCurrency: "USD",
    country: "FR",
    operations: [{ operation: "transfers.create", status: "enabled" }],
  } as const;

  function neverDispatches(): Pick<PayswapProviderAdapter, "submit" | "readBack"> {
    return {
      async submit() {
        throw new Error("the planning gate must never dispatch");
      },
      async readBack() {
        throw new Error("the planning gate must never dispatch");
      },
    };
  }

  function installedAdapter(overrides: Partial<PayswapProviderAdapter> = {}): PayswapProviderAdapter {
    return { ...neverDispatches(), provider: PROVIDER, release: RELEASE, supportedOperations: ["transfers.create"], ...overrides };
  }

  /** 绕过注册表形状检查的 adapter 集 —— 规划门必须自己判，不依赖注册表先替它判过。 */
  function looseAdapters(adapter: PayswapProviderAdapter | null): PayswapProviderAdapterRegistry {
    return {
      register() {
        throw new Error("not used by the planning gate");
      },
      resolve: (provider) => (adapter !== null && provider === adapter.provider ? adapter : null),
      supports: (_provider, operation) => adapter !== null && adapter.supportedOperations.includes(operation),
    };
  }

  function planWith(provider: string, adapters: PayswapProviderAdapterRegistry) {
    return planPayswapWrite({
      request: { ...writeRequest("transfers.create"), provider },
      host: {
        principal: { principalId: "principal-1", workspaceId: "ws-1" },
        account: { connectionId: "conn-1", providerAccountId: "acct_1" },
        environment: "sandbox",
        capability: recordOf({ ...EVIDENCE, providerId: provider }, provider),
        beneficiary: BENEFICIARY,
        fee: null,
        purpose: PURPOSE,
        approval: { kind: "approved" },
        attempt: 1,
      },
      deriveIdempotencyKey: (derivation) =>
        payswapLegIdempotencyKey({ intentId: derivation.intent.intentId, intentRevision: derivation.intent.intentRevision }, derivation.intent.legId),
      computeDisclosureDigest: () => "0".repeat(64),
      adapters,
    });
  }

  function registryOf(adapter: PayswapProviderAdapter): PayswapProviderAdapterRegistry {
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter);
    return registry;
  }

  it("a registered installed adapter plans, and the plan carries exactly the adapter's release", () => {
    expect(planWith(PROVIDER, registryOf(installedAdapter()))).toEqual({
      kind: "planned",
      submission: expect.objectContaining({
        provider: PROVIDER,
        operation: "transfers.create",
        release: RELEASE,
      }),
    });
  });

  it("a plan for a built-in provider carries no release — the key is absent, not empty", () => {
    const planned = planWith("stripe", registryWith(["transfers.create"]));
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    expect("release" in planned.submission).toBe(false);
  });

  it("an installed adapter that carries no release is no adapter for the plan", () => {
    expect(planWith(PROVIDER, looseAdapters(installedAdapter({ release: undefined })))).toMatchObject({
      kind: "refused",
      code: "adapter_missing",
      stage: "adapter",
    });
  });

  it("an installed adapter whose release belongs to another provider is no adapter for the plan", () => {
    const foreign = installedAdapter({ release: { ...RELEASE, providerId: "example-labs.example-pay" } });
    expect(planWith(PROVIDER, looseAdapters(foreign))).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "adapter" });
  });

  it("a built-in adapter that carries a release is no adapter for the plan", () => {
    const builtIn: PayswapProviderAdapter = {
      ...neverDispatches(),
      provider: "stripe",
      release: { ...RELEASE, providerId: "example-labs.example-pay" },
      supportedOperations: ["transfers.create"],
    };
    expect(planWith("stripe", looseAdapters(builtIn))).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "adapter" });
  });

  it("the plan carries the adapter's installation barrier once a removal or revocation has happened, and carries none before", () => {
    expect(planWith(PROVIDER, registryOf(installedAdapter({ consentBarrier: 7 })))).toEqual({
      kind: "planned",
      submission: expect.objectContaining({ release: RELEASE, consentBarrier: 7 }),
    });
    const before = planWith(PROVIDER, registryOf(installedAdapter()));
    if (before.kind !== "planned") throw new Error(`expected a plan, got ${JSON.stringify(before)}`);
    expect("consentBarrier" in before.submission).toBe(false);
  });

  it("an installed adapter with a malformed installation barrier is no adapter for the plan", () => {
    for (const consentBarrier of [0, -1, 1.5, NaN]) {
      expect(
        planWith(PROVIDER, looseAdapters(installedAdapter({ consentBarrier }))),
        String(consentBarrier),
      ).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "adapter" });
    }
  });

  it("a built-in adapter that carries an installation barrier is no adapter for the plan", () => {
    const builtIn: PayswapProviderAdapter = {
      ...neverDispatches(),
      provider: "stripe",
      consentBarrier: 7,
      supportedOperations: ["transfers.create"],
    };
    expect(planWith("stripe", looseAdapters(builtIn))).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "adapter" });
  });

  it("a request has no field to choose a release or an installation: the wire refuses either outright", () => {
    const request = { ...writeRequest("transfers.create") };
    expect(payswapOperationRequestSchema.safeParse({ ...request, release: RELEASE }).success).toBe(false);
    expect(payswapOperationRequestSchema.safeParse({ ...request, consentBarrier: 7 }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 既有契约残留（绊线 —— 契约修复之日翻红）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// J-FIX-3（TL handoff 2026-12-13 §4）—— 残差修复的翻转钉（本绊线在 PR #184 里
// 以「TL 修复后此处变红即提醒同步」立约）：beneficiary-less collections.create
// 自此**双门同过**（权威 = 记录自身的已验证账户身份），而身份未验证 / recipientKind
// 证据缺席仍然 fail-closed。跨类全法则住 payswap-p8-operation-class-authority.test.ts。
// ---------------------------------------------------------------------------

describe("RESIDUAL FIXED (J-FIX-3, contract 4.0.0): a beneficiary-less collection now passes both gates — and still fails closed without identity", () => {
  it("collections.create: both gates pass on the record's verified merchant identity; stripping identity or recipientKind fails closed either way", async () => {
    const record = recordOf(await evidenced());
    const entry = entryOf(record, "collections.create");
    if (entry === undefined) throw new Error("collections.create entry missing");
    expect(entry.restrictions.map((r) => r.kind)).toContain("recipientKind");
    const collection = compile(record, { kind: "collect", operation: "collections.create" });
    if (collection.kind !== "intent") throw new Error(`expected a compiled intent, got ${JSON.stringify(collection)}`);
    const answer = evaluatePayswapEligibility({ query: collection.eligibilityQuery, record, now: NOW });
    // 资格引擎：条目带 recipientKind → eligible（不变）。
    expect(answer).toMatchObject({ kind: "answer", eligible: true });
    // 写门（J-FIX-3）：权威主体 = 接收商户账户自身（记录 evidence.providerAccountId
    // 非空）→ permitted —— 无人工受益人记录。
    expect(
      evaluatePayswapOperationCapability({
        environment: "sandbox",
        operation: "collections.create",
        record,
        expectedConnectionId: "conn-1",
        expectedProviderId: "stripe",
        money: { value: "100.00", currency: "USD" },
        purpose: PURPOSE,
        beneficiaryRequired: false,
        beneficiary: null,
      }),
    ).toEqual({ kind: "permitted" });
    // 身份未验证（providerAccountId null —— Paystack 式缺口）→ 写门 fail-closed。
    const identityUnverified: PayswapCapabilityRecord = {
      ...record,
      evidence: { ...record.evidence, providerAccountId: null },
    };
    expect(
      evaluatePayswapOperationCapability({
        environment: "sandbox",
        operation: "collections.create",
        record: identityUnverified,
        expectedConnectionId: "conn-1",
        expectedProviderId: "stripe",
        money: { value: "100.00", currency: "USD" },
        purpose: PURPOSE,
        beneficiaryRequired: false,
        beneficiary: null,
      }),
    ).toMatchObject({ kind: "refused", code: "capability_destination_unknown", restrictionKind: "recipientKind" });
    // 去掉 recipientKind 则引擎 unevidenced（两门证据对称性不变）。
    const withoutRecipientKind: PayswapCapabilityRecord = {
      ...record,
      operations: record.operations.map((op) =>
        op.operation === "collections.create"
          ? { ...op, restrictions: op.restrictions.filter((r: PayswapCapabilityRestriction) => r.kind !== "recipientKind") }
          : op,
      ),
    };
    expect(evaluatePayswapEligibility({ query: collection.eligibilityQuery, record: withoutRecipientKind, now: NOW })).toMatchObject({
      kind: "refused",
      refused: { code: "eligibility_constraint_unevidenced" },
    });
  });
});
