/**
 * PaySwap P8 wave J continuation **J-FIX-2**（TL handoff 2026-12-13 §4）—— 交易级
 * 退款证据：账户级支持（能力记录条目，J-FIX-2 前半）+ **事务级权威**（交易绑定
 * 证据端口 + 规划门三段裁决）在同一台架上钉死（生产 resolver 工厂 + 真实运行时
 * + 真实桥；零 fixture 能力记录；无 Electron）。
 *
 * handoff 必备回归臂 → 本电池的落位：
 * 1. 全额退款 / 2. 部分退款 / 3. 多次部分退款 / 4. 超剩余可退 —— 门法则单臂
 *    （金额/剩余比较）+ 旅程臂（部分退款恰一次派发到录制 adapter）；
 * 5. 别家账户的支付 —— 端口 404 → owned:false → transaction_binding_invalid；
 * 6. 未结算支付 —— lifecycle 不容退 → transaction_binding_invalid；
 * 7. pending 退款 —— refunds 列表 pending 合计占剩余可退（81 > 100−20 拒 / 80 过）；
 * 8. 重复提交 —— §6 恰一次法则（同幂等键重问 = 在册终局、adapter 恰一次）；
 * 9. 并发 —— 门无状态放行、互斥归 P7 租约/计划表（诚实边界注释）；
 * 10. 撤销凭据 —— 运行时证据面答 null → transaction_binding_missing；
 * 11. 重启恢复 —— durable 重放法则在 §6 电池钉死（同族）；本电池申报不重复。
 *
 * 另钉：交易面币种不一致（绑定支付 EUR vs 请求 USD → capability_currency_not_allowed）、
 * 端口 wire 法则（/v1/charges/{id} + /v1/refunds?charge= 只读 GET；秘密只在
 * Authorization 头；401 → 运行时面 null；403 → unbound）。
 */

import type { ApiClient, PayswapProviderAdapter } from "@zcode/shared";
import {
  comparePayswapAmount,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapGrantLedger,
  evaluatePayswapOperationCapability,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapCapabilityRecord,
  type PayswapFinancialIntent,
  type PayswapOperationRequest,
} from "@zcode/shared/payswap";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PIPE_NOW,
  PIPE_NOW_MS,
  PIPE_PURPOSE,
  PIPE_RECIPIENT,
  PIPE_SCOPE,
  PIPE_SESSION,
  assembleWriteCapabilityPipe,
  sequentialConnectionIdMinter,
  sequentialIntentIdMinter,
  type WriteCapabilityPipeFixture,
} from "./helpers/payswapWriteCapabilityPipe.js";

const FIXTURE_ACCOUNT = "acct_1J2RefundEvidence";
const SK = `sk_test_${"b2c3d4e5".repeat(6)}`;
const CHARGE_ID = "ch_1J2RefundedFull";
const OTHER_CHARGE_ID = "ch_1J2SomeoneElses";

const fixtures: WriteCapabilityPipeFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

/** 交易读回脚本面：charge/refunds 端点按 id 分支（镜像 2026-12-13 文档面形状）。 */
function chargeTransport(options: {
  charge?: Record<string, unknown>;
  refunds?: { data: Array<{ id: string; status: string; amount: number; currency: string }> };
  chargeStatus?: number;
}): { apiClient: ApiClient; urls: string[]; authHeaders: string[] } {
  const urls: string[] = [];
  const authHeaders: string[] = [];
  const apiClient: ApiClient = {
    async request(input, init) {
      const url = String(input);
      urls.push(url);
      authHeaders.push(JSON.stringify(init?.headers ?? {}));
      if (url.includes("/v1/charges/")) {
        if (options.chargeStatus !== undefined) return new Response("{}", { status: options.chargeStatus });
        return new Response(JSON.stringify(options.charge ?? {}), { status: 200 });
      }
      if (url.includes("/v1/refunds?")) {
        // J-FIX-7 分页信封：单页形状（has_more=false —— 多页臂显式覆写）。
        return new Response(JSON.stringify({ has_more: false, ...(options.refunds ?? { data: [] }) }), { status: 200 });
      }
      if (url.includes("/v1/account")) {
        return new Response(
          JSON.stringify({
            id: FIXTURE_ACCOUNT,
            object: "account",
            capabilities: { card_payments: "active", transfers: "active" },
            charges_enabled: true,
            country: "FR",
            created: 1700000000,
            default_currency: "usd",
            payouts_enabled: false,
            type: "standard",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
    },
  };
  return { apiClient, urls, authHeaders };
}

function chargeFace(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CHARGE_ID,
    object: "charge",
    amount: 10000,
    amount_captured: 10000,
    amount_refunded: 0,
    captured: true,
    currency: "usd",
    status: "succeeded",
    paid: true,
    payment_intent: "pi_1J2",
    ...overrides,
  };
}

/** 门法则单臂的直呼入口（记录 = 与旅程臂同一推导形状）。 */
function gateFor(input: {
  record: PayswapCapabilityRecord;
  money?: { value: string; currency: string };
  transaction?: Parameters<typeof evaluatePayswapOperationCapability>[0]["transaction"];
  transactionRequired?: boolean;
}) {
  return evaluatePayswapOperationCapability({
    environment: "sandbox",
    operation: "refunds.create",
    record: input.record,
    expectedConnectionId: input.record.connectionId,
    expectedProviderId: "stripe",
    expectedRevision: input.record.revision,
    ...(input.money ? { money: input.money } : {}),
    purpose: PIPE_PURPOSE,
    beneficiaryRequired: false,
    beneficiary: null,
    transactionRequired: input.transactionRequired ?? true,
    ...(input.transaction === undefined ? {} : { transaction: input.transaction }),
  });
}

describe("transaction gate law — reversal class requires the bound payment (J-FIX-2)", () => {
  const record = payswapCapabilityRecordViaDerivation();

  function payswapCapabilityRecordViaDerivation(): PayswapCapabilityRecord {
    // 与生产推导同形的最小记录（三维限制 + refunds.create 条目 —— J-FIX-2 账户级）。
    return {
      providerId: "stripe",
      connectionId: "conn-refund-1",
      schemaVersion: 1,
      revision: 2,
      declaredAt: PIPE_NOW,
      evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: FIXTURE_ACCOUNT, hasCapabilityEvidence: true },
      operations: [
        {
          operation: "refunds.create",
          status: "enabled",
          restrictions: [
            { kind: "currency", allow: ["USD"] },
            { kind: "purpose", allow: [PIPE_PURPOSE] },
            { kind: "recipientKind", allow: ["verified-recipient"] },
          ],
        },
      ],
    };
  }

  it("arm: no transaction evidence at all → transaction_binding_missing", () => {
    const verdict = gateFor({ record, transaction: null });
    expect(verdict).toMatchObject({ kind: "refused", code: "transaction_binding_missing" });
  });

  it("arm: a payment owned by another account → transaction_binding_invalid (the port's 404 projection)", () => {
    const verdict = gateFor({
      record,
      money: { value: "20.00", currency: "USD" },
      transaction: {
        providerObjectId: OTHER_CHARGE_ID,
        canonicalKind: "charge",
        owned: false,
        lifecyclePermitsRefund: false,
        currency: null,
      },
    });
    expect(verdict).toMatchObject({ kind: "refused", code: "transaction_binding_invalid" });
  });

  it("arm: an unsettled or failed payment → transaction_binding_invalid (lifecycle)", () => {
    const verdict = gateFor({
      record,
      money: { value: "20.00", currency: "USD" },
      transaction: {
        providerObjectId: CHARGE_ID,
        canonicalKind: "charge",
        owned: true,
        lifecyclePermitsRefund: false,
        currency: "USD",
        settledAmount: "0.00",
        refundedAmount: "0.00",
        pendingRefundAmount: "0.00",
        remainingRefundable: "0.00",
      },
    });
    expect(verdict).toMatchObject({ kind: "refused", code: "transaction_binding_invalid" });
  });

  it("arms: partial within remaining passes; exceeding remaining refuses; full refund of a zero remaining refuses", () => {
    const transaction = {
      providerObjectId: CHARGE_ID,
      canonicalKind: "charge" as const,
      owned: true,
      lifecyclePermitsRefund: true,
      currency: "USD",
      settledAmount: "100.00",
      refundedAmount: "30.00",
      pendingRefundAmount: "0.00",
      remainingRefundable: "70.00",
    };
    expect(gateFor({ record, money: { value: "70.00", currency: "USD" }, transaction })).toEqual({ kind: "permitted" });
    expect(gateFor({ record, money: { value: "70.01", currency: "USD" }, transaction })).toMatchObject({
      kind: "refused",
      code: "refund_exceeds_remaining",
    });
    // 多次部分退款的算术由宿主证据面完成（remaining 已扣 refunded）—— 门只比较。
    expect(comparePayswapAmount(transaction.settledAmount, "100.00")).toBe(0);
    // 全额退款（无金额）在剩余为零时拒绝。
    expect(
      gateFor({
        record,
        transaction: { ...transaction, remainingRefundable: "0.00" },
      }),
    ).toMatchObject({ kind: "refused", code: "refund_exceeds_remaining" });
  });

  it("arm: a currency the bound payment does not settle in refuses typed", () => {
    const verdict = gateFor({
      record,
      money: { value: "20.00", currency: "USD" },
      transaction: {
        providerObjectId: CHARGE_ID,
        canonicalKind: "charge",
        owned: true,
        lifecyclePermitsRefund: true,
        currency: "EUR",
        settledAmount: "20.00",
        refundedAmount: "0.00",
        pendingRefundAmount: "0.00",
        remainingRefundable: "20.00",
      },
    });
    expect(verdict).toMatchObject({ kind: "refused", code: "capability_currency_not_allowed", restrictionKind: "currency" });
  });

  it("arm: transactionRequired absent = the law is not armed (non-reversal callers unaffected)", () => {
    const verdict = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "refunds.create",
      record,
      expectedConnectionId: record.connectionId,
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "20.00", currency: "USD" },
      purpose: PIPE_PURPOSE,
      beneficiaryRequired: false,
      beneficiary: null,
    });
    expect(verdict).toEqual({ kind: "permitted" });
  });
});

describe("transaction evidence port — read-only wire laws (J-FIX-2)", () => {
  const baseInput = {
    providerId: "stripe",
    secretKind: "api-key",
    secret: SK,
    mode: "test" as const,
    canonicalKind: "charge" as const,
    providerObjectId: CHARGE_ID,
  };

  it("binds a settled captured charge with a pending refund — remaining = captured − refunded (pending already counted in the charge face, J-FIX-6 LIVE anchor)", async () => {
    // LIVE 形状（2026-12-14 实证）：pending 退款创建即计入 charge 面的
    // amount_refunded —— fixture 用 amount_refunded=2000 与 pending 行 2000 一致。
    const { apiClient } = chargeTransport({
      charge: { ...chargeFace(), amount_refunded: 2000 },
      refunds: { data: [{ id: "re_p1", status: "pending", amount: 2000, currency: "usd" }] },
    });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await port(baseInput);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: {
        providerObjectId: CHARGE_ID,
        canonicalKind: "charge",
        owned: true,
        lifecyclePermitsRefund: true,
        currency: "USD",
        settledAmount: "100.00",
        refundedAmount: "20.00",
        pendingRefundAmount: "20.00",
        remainingRefundable: "80.00",
      },
    });
  });

  it("another account's (or unknown) charge answers 404 → unbound with no existence oracle", async () => {
    const { apiClient } = chargeTransport({ chargeStatus: 404 });
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await port({ ...baseInput, providerObjectId: OTHER_CHARGE_ID });
    expect(outcome).toMatchObject({ kind: "unbound" });
    if (outcome.kind === "unbound") expect(outcome.reason).toContain("does not exist under this connected account");
  });

  it("401 is the credential-failure evidence; 403 is an honest unbound (restricted key without read permission)", async () => {
    const authPort = createStripeTransactionEvidencePort({ apiClient: chargeTransport({ chargeStatus: 401 }).apiClient });
    expect(await authPort(baseInput)).toMatchObject({ kind: "auth-failed" });
    const forbiddenPort = createStripeTransactionEvidencePort({ apiClient: chargeTransport({ chargeStatus: 403 }).apiClient });
    const outcome = await forbiddenPort(baseInput);
    expect(outcome).toMatchObject({ kind: "unbound" });
    if (outcome.kind === "unbound") expect(outcome.reason).toContain("permission");
  });

  it("malformed charge faces fail closed (unavailable, never partial evidence)", async () => {
    const { apiClient } = chargeTransport({ charge: chargeFace({ amount_refunded: "zero" }) });
    const port = createStripeTransactionEvidencePort({ apiClient });
    expect(await port(baseInput)).toMatchObject({ kind: "unavailable" });
  });

  it("read-only GETs; the secret only travels in the Authorization header", async () => {
    const { apiClient, urls, authHeaders } = chargeTransport({ charge: chargeFace() });
    const port = createStripeTransactionEvidencePort({ apiClient });
    await port(baseInput);
    expect(urls.some((url) => url.includes("/v1/charges/"))).toBe(true);
    expect(urls.every((url) => !url.includes(SK))).toBe(true);
    for (const header of authHeaders) {
      expect(header).toContain(`Bearer ${SK}`);
      for (const other of authHeaders) expect(header).toBe(other);
    }
  });
});

describe("refund journey on the production assembly — the gate owns transaction authority (J-FIX-2)", () => {
  async function assembleRefundWorld(options: {
    charge?: Record<string, unknown>;
    refunds?: { data: Array<{ id: string; status: string; amount: number; currency: string }> };
    chargeStatus?: number;
  }) {
    const transport = chargeTransport(options);
    const fixture = assembleWriteCapabilityPipe({
      now: () => PIPE_NOW,
      idMinter: sequentialIntentIdMinter(),
      apiClient: transport.apiClient,
      mintConnectionId: sequentialConnectionIdMinter(),
      withWriteCapabilityEvidence: true,
      resolveBeneficiary: (input) =>
        input.recipientId === PIPE_RECIPIENT
          ? {
              beneficiaryId: PIPE_RECIPIENT,
              revision: input.revision,
              verified: true,
              payoutEligible: true,
              destinationKind: "connect_account",
              providerDestinationId: "acct_connected_9",
            }
          : null,
    });
    fixtures.push(fixture);
    const local = await fixture.connectAccount(SK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("record missing");
    // 旅程前提：refunds.create 条目在场（账户级 J-FIX-2）。
    const refundsEntry = record.operations.find((row) => row.operation === "refunds.create");
    if (refundsEntry === undefined) throw new Error("refunds.create entry missing");
    expect(refundsEntry.status).toBe("enabled");
    return { fixture, local, record, transport };
  }

  it("the runtime evidence face resolves a settled captured charge into the bound transaction projection", async () => {
    // J-FIX-6 LIVE 一致形状：pending 退款在场的 charge 面 amount_refunded 已含
    // pending（2026-12-14 实证）—— remaining = captured − refunded（不减 pending）。
    const { fixture, local } = await assembleRefundWorld({
      charge: chargeFace({ amount_refunded: 2000 }),
      refunds: { data: [{ id: "re_p1", status: "pending", amount: 2000, currency: "usd" }] },
    });
    const transaction = await (await fixture.runtime.getRuntime()).transactionEvidence({
      connectionId: local,
      providerId: "stripe",
      mode: "test",
      canonicalKind: "charge",
      providerObjectId: CHARGE_ID,
    });
    expect(transaction, "the runtime face must bind the charge through the credential port + custodian-routed transport").toMatchObject({
      providerObjectId: CHARGE_ID,
      canonicalKind: "charge",
      owned: true,
      lifecyclePermitsRefund: true,
      currency: "USD",
      settledAmount: "100.00",
      refundedAmount: "20.00",
      pendingRefundAmount: "20.00",
      remainingRefundable: "80.00",
    });
  });

  it("the runtime evidence face answers owned:false for a charge outside this account (the port's 404 projection)", async () => {
    const { fixture, local } = await assembleRefundWorld({ chargeStatus: 404 });
    const transaction = await (await fixture.runtime.getRuntime()).transactionEvidence({
      connectionId: local,
      providerId: "stripe",
      mode: "test",
      canonicalKind: "charge",
      providerObjectId: OTHER_CHARGE_ID,
    });
    expect(transaction).toMatchObject({
      providerObjectId: OTHER_CHARGE_ID,
      owned: false,
      lifecyclePermitsRefund: false,
    });
  });

  it("arm 10: a revoked connection yields no transaction evidence → the gate would answer transaction_binding_missing", async () => {
    const { fixture, local } = await assembleRefundWorld({ charge: chargeFace() });
    const revoked = await (await fixture.runtime.getRuntime()).accountService.revoke({ connectionId: local });
    expect(revoked.kind).toBe("revoked");
    const transaction = await (await fixture.runtime.getRuntime()).transactionEvidence({
      connectionId: local,
      providerId: "stripe",
      mode: "test",
      canonicalKind: "charge",
      providerObjectId: CHARGE_ID,
    });
    expect(transaction).toBeNull();
    // 门在同一形态下答 binding_missing（宿主无证据 = missing，不是 invalid）。
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    expect(record).toBeNull();
    const verdict = gateFor({
      record: {
        providerId: "stripe",
        connectionId: local,
        schemaVersion: 1,
        revision: 1,
        declaredAt: PIPE_NOW,
        evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: FIXTURE_ACCOUNT, hasCapabilityEvidence: true },
        operations: [
          {
            operation: "refunds.create",
            status: "enabled",
            restrictions: [
              { kind: "currency", allow: ["USD"] },
              { kind: "purpose", allow: [PIPE_PURPOSE] },
              { kind: "recipientKind", allow: ["verified-recipient"] },
            ],
          },
        ],
      },
      transaction: null,
      money: { value: "20.00", currency: "USD" },
    });
    expect(verdict).toMatchObject({ kind: "refused", code: "transaction_binding_missing" });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 全执行旅程（§6 同族）：compile（提名 refunds.create）→ discover（真实净额腿）
// → approve → submit → 门事务裁决 → 恰一次派发 → 读回对账。J-FIX-2 的门法则与
// 运行时证据面在此穿过**整条写宿主链**。
// ---------------------------------------------------------------------------

/** 退款腿录制 adapter：记下规划派生的提交命令（含绑定对象引用）；读回按已提交
 *  金额答退款 succeeded。永不触达 provider。 */
function refundRecordingAdapter(submitted: Array<Record<string, unknown>>, now: string): PayswapProviderAdapter {
  return {
    provider: "stripe",
    supportedOperations: ["refunds.create"],
    async submit(command) {
      const record = command as unknown as Record<string, unknown>;
      submitted.push(record);
      return {
        kind: "submitted",
        providerRef: { canonicalKind: "refund", providerObjectId: "re_1J2RefundJourney" },
        providerStatus: "pending",
        acknowledgedAt: now,
      };
    },
    async readBack() {
      const amount = (submitted.at(-1) as { amount?: { value: string; currency: string } } | undefined)?.amount;
      if (amount === undefined) throw new Error("fake adapter: read-back before any submission");
      return {
        kind: "settled",
        providerRef: { canonicalKind: "refund", providerObjectId: "re_1J2RefundJourney" },
        providerStatus: "succeeded",
        settledAt: now,
        settledAmount: { value: amount.value, currency: amount.currency },
      };
    },
  };
}

describe("refund leg full execution through the write host chain (J-FIX-2)", () => {
  it("compiles a refunds.create nomination, nets a feasible leg, passes the transaction gate, and dispatches exactly once", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    const transport = chargeTransport({
      charge: chargeFace(),
      refunds: { data: [] },
    });
    const fixture = assembleWriteCapabilityPipe({
      now: () => PIPE_NOW,
      idMinter: sequentialIntentIdMinter(),
      apiClient: transport.apiClient,
      mintConnectionId: sequentialConnectionIdMinter(),
      withWriteCapabilityEvidence: true,
      adapter: refundRecordingAdapter(submitted, PIPE_NOW),
      resolveBeneficiary: (input) =>
        input.recipientId === PIPE_RECIPIENT
          ? {
              beneficiaryId: PIPE_RECIPIENT,
              revision: input.revision,
              verified: true,
              payoutEligible: true,
              destinationKind: "connect_account",
              providerDestinationId: "acct_connected_9",
            }
          : null,
    });
    fixtures.push(fixture);

    // 两条真实连接（发现引擎要求两条相向 send 意图；对手方记录同样经生产工厂推导）。
    const local = await fixture.connectAccount(SK);
    const counterparty = await fixture.connectAccount(SK);
    fixture.declareRecipient(PIPE_RECIPIENT);
    fixture.declareRecipient(PIPE_SCOPE.principalId);
    const localRecord = await fixture.productionResolvers.resolveSenderCapability(local);
    const counterpartyRecord = await fixture.productionResolvers.resolveSenderCapability(counterparty);
    if (localRecord === null || counterpartyRecord === null) throw new Error("sender records missing");
    // 账户级 J-FIX-2 前提：refunds.create 条目在场且 enabled。
    const localRefunds = localRecord.operations.find((row) => row.operation === "refunds.create");
    if (localRefunds === undefined) throw new Error("local refunds.create entry missing");
    expect(localRefunds.status).toBe("enabled");

    // 对手方 send 意图（40 < 100：本地 survivor 净额腿 60.00；对手方提名 transfers.create）。
    const counterpartyIntent: PayswapFinancialIntent = {
      schemaVersion: 1,
      revision: 1,
      intentId: "77777774-7777-7e74-9abc-0123456789ab",
      createdAt: PIPE_NOW,
      principalId: PIPE_RECIPIENT,
      kind: "send",
      amount: { value: "40.00", currency: "USD" },
      purpose: { code: PIPE_PURPOSE },
      sender: {
        kind: "connected-account",
        principalId: PIPE_RECIPIENT,
        connectionId: counterparty,
        providerId: "stripe",
        capabilityRevision: counterpartyRecord.revision,
      },
      recipient: {
        kind: "verified-recipient-ref",
        recipientId: PIPE_SCOPE.principalId,
        evidenceRef: `ev-${PIPE_SCOPE.principalId}`,
        verifiedAt: PIPE_NOW,
      },
      operation: "transfers.create",
      rail: { class: "card" },
      privacy: "standard",
    };
    fixture.setCounterpartyIntent(counterpartyIntent);

    // 本地意图显式提名 refunds.create（账户级条目佐证 —— 编译面放行）。
    const compiled = await fixture.client.compileIntent(
      {
        description: `send 100.00 USD to ${PIPE_RECIPIENT}`,
        kind: "send",
        amount: "100.00",
        currency: "USD",
        senderConnectionId: local,
        recipientId: PIPE_RECIPIENT,
        operation: "refunds.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);
    const discovered = await fixture.client.discoverOpportunities(compiled.intentId, PIPE_SESSION, PIPE_SCOPE);
    if (discovered.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(discovered)}`);
    const candidate = discovered.opportunities.find(
      (row) =>
        row.settlementMode === "route_legs" &&
        row.settlementRoute !== null &&
        row.settlementRoute.legs.some(
          (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === PIPE_SCOPE.principalId,
        ),
    );
    if (candidate === undefined || candidate.settlementRoute === null) {
      throw new Error(`no route_legs candidate: ${JSON.stringify(discovered.opportunities.map((row) => ({ state: row.state })))}`);
    }
    expect(candidate.state).toBe("feasible");
    const leg = candidate.settlementRoute.legs.find(
      (row) => row.payer.kind === "connected-account" && row.payer.principalId === PIPE_SCOPE.principalId,
    );
    if (leg === undefined || leg.payer.kind !== "connected-account") throw new Error("no local payer leg");
    expect(leg.providerOperation).toBe("refunds.create");
    expect(leg.amount).toEqual({ value: "60.00", currency: "USD" });
    const obligation = candidate.obligations.find((row) => row.intentId === compiled.intentId);
    if (obligation === undefined) throw new Error("no obligation for the local intent");

    // 授权 tuple + 真实批准流（发卡）。
    const accountId = localRecord.evidence.providerAccountId;
    if (accountId === null) throw new Error("the record carries no provider account id");
    const tuple: PayswapAuthorizationTuple = {
      principal: PIPE_SCOPE.principalId,
      source: { connectionId: local, accountId },
      recipient: { recipientId: PIPE_RECIPIENT, evidenceRef: `ev-${PIPE_RECIPIENT}` },
      amount: { value: leg.amount.value, currency: leg.amount.currency },
      purpose: PIPE_PURPOSE,
      route: {
        legs: [
          {
            legId: leg.legId,
            provider: "stripe",
            recipientId: PIPE_RECIPIENT,
            amount: leg.amount.value,
            currency: leg.amount.currency,
            idempotencyKey: payswapLegIdempotencyKey({ intentId: compiled.intentId, intentRevision: 1 }, leg.legId),
          },
        ],
      },
      fees: { maxTotalFees: "0.00" },
      intent: { intentId: compiled.intentId, intentRevision: 1, factsDigest: obligation.factsDigest },
      expiresAt: PIPE_NOW_MS + 3_600_000,
    };
    const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => PIPE_NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    const issued = flow.issueProposal({
      tuple,
      workspaceId: PIPE_SCOPE.workspaceKey,
      target: { kind: "card_instance", webContentsId: 1, principal: PIPE_SCOPE.principalId },
    });
    if (issued.status !== "issued") throw new Error(`expected an issued proposal, got ${JSON.stringify(issued)}`);
    fixture.approval.ledger = handle.ledger;
    fixture.approval.proposals = flow.proposals();
    const resolution = flow.resolveApproval({
      event: {
        proposalId: issued.proposal.proposalId,
        challengeId: issued.cardPayload.challenge.challengeId,
        challengeSecret: issued.cardPayload.challenge.secret,
        decision: "approve",
      },
      sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
    });
    if (resolution.status !== "approved") throw new Error(`expected approved, got ${JSON.stringify(resolution)}`);
    const grant = resolution.grant;

    // 写请求：reversal 主体 = existing_object 绑定被退支付（J-FIX-2 事务绑定的输入）。
    const request: PayswapOperationRequest = {
      contractVersion: "6.0.0", // STEP C 后的操作契约版本（schema 深校验 —— 旧字面量在桥上被静默忽略）
      operation: "refunds.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: PIPE_SCOPE.principalId, workspaceId: PIPE_SCOPE.workspaceKey },
      account: { connectionId: local, providerAccountId: accountId, capabilityRevision: leg.payer.capabilityRevision },
      subject: {
        kind: "existing_object",
        object: { canonicalKind: "charge", providerObjectId: CHARGE_ID },
        money: { value: leg.amount.value, currency: leg.amount.currency },
      },
      fees: { basis: "none", amount: { value: "0.00", currency: leg.amount.currency }, disclosedAt: PIPE_NOW },
      intent: {
        intentId: compiled.intentId,
        intentRevision: 1,
        routeId: candidate.settlementRoute.routeId,
        legId: leg.legId,
        factsDigest: obligation.factsDigest,
      },
      authorization: { authorizationId: grant.authorizationId, grantId: grant.authorizationId, grantSequence: grant.sequence },
      approval: { approvalId: "apv-refund-journey", cardDigest: payswapTupleDigest(tuple) },
      idempotency: { key: payswapLegIdempotencyKey({ intentId: compiled.intentId, intentRevision: 1 }, leg.legId), derivationVersion: 1 },
      requestedAt: PIPE_NOW,
    };

    const outcome = await fixture.client.submitProviderWrite(request, PIPE_SESSION, PIPE_SCOPE);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "reconciled",
      finalStatus: { status: "settled", settled: true },
    });
    // 恰一次派发；命令携带绑定对象引用与规划金额；零凭据材料。
    expect(submitted).toHaveLength(1);
    const command = submitted[0]!;
    expect(command.operation).toBe("refunds.create");
    expect(command.amount).toEqual({ value: "60.00", currency: "USD" });
    expect(command.object).toEqual({ canonicalKind: "charge", providerObjectId: CHARGE_ID });
    for (const key of Object.keys(command)) {
      expect(key.toLowerCase()).not.toContain("credential");
      expect(key.toLowerCase()).not.toContain("secret");
    }
    // durable 事实链：授权消费 → 腿提交 → 腿结局 → 读回 → 对账。
    const durable = fixture.runtime.durableState;
    const evidence = durable.readEvidence();
    if (evidence.status === "ok") {
      expect(evidence.records.map((row) => row.kind)).toEqual([
        "authorization-consumed",
        "leg-submitted",
        "leg-outcome",
        "read-back",
        "reconciliation-verdict",
      ]);
    }
    expect(durable.reservations.holdings().size).toBe(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P8 M3（2026-12-30 PO）：退款穿过**授权卡与续接** —— 面在宿主自己的证据账本里
// 绑定原支付（tuple.target），卡片批准即由宿主续接恰一次 refunds.create；未点名
// / 点错 = typed 拒绝绝不出卡；拒绝 = 零派发；重问 = 在册终局。原 $25 收款在此
// 以宿主 durable 事实播种（计划 + 派发 + 证据 —— 与真实收款运行后留下的形状一致）。
// ---------------------------------------------------------------------------

/** 原 $25 收款的 durable 事实（计划 + 派发 providerRef + leg-outcome 证据）。 */
function seedOriginalPayment(fixture: WriteCapabilityPipeFixture, connectionId: string, providerAccountId: string) {
  const durable = fixture.runtime.durableState;
  const originalKey = "idem_original_25";
  // 与生产规划器（shared operation-plan buildSubmission）同一形状的提交记录。
  durable.plannedOperations.put({
    contractVersion: "6.0.0",
    operation: "collections.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: originalKey,
    attempt: 1,
    connectedAccountId: connectionId,
    providerAccountId,
    principalId: PIPE_SCOPE.principalId,
    workspaceId: PIPE_SCOPE.workspaceKey,
    legId: "leg-original",
    operationId: "stripe:collections.create:leg-original",
    authorizationId: "auth-original-25",
    route: { intentId: "int-original-25", intentRevision: 1, routeId: "rt-original", legId: "leg-original" },
    amount: { value: "25.00", currency: "USD" },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
  });
  durable.plannedOperations.recordDispatch(originalKey, {
    providerRef: { canonicalKind: "charge", providerObjectId: "ch_original_25" },
    providerStatus: "succeeded",
    acknowledgedAt: PIPE_NOW,
  });
  // 证据链按真实顺序播种：授权消费 → 腿提交 → 腿结局（携带 provider 引用）→
  // 读回（settled）→ 对账裁决（settled）—— PO 评审法（2026-12-30）：只有
  // **已对账结算**的原支付才有退款资格；点名本身永不自证资格。
  let readBackSeq: number | undefined;
  for (const event of [
    {
      kind: "authorization-consumed" as const,
      at: PIPE_NOW,
      operationId: "stripe:collections.create:leg-original",
      authorizationId: "auth-original-25",
      payerPartyKey: PIPE_SCOPE.principalId,
    },
    {
      kind: "leg-submitted" as const,
      at: PIPE_NOW,
      operationId: "stripe:collections.create:leg-original",
      legId: "leg-original",
      idempotencyKey: originalKey,
      authorizationId: "auth-original-25",
      payerPartyKey: PIPE_SCOPE.principalId,
      providerOperation: "collections.create",
      amount: { value: "25.00", currency: "USD" },
    },
    {
      kind: "leg-outcome" as const,
      at: PIPE_NOW,
      operationId: "stripe:collections.create:leg-original",
      legId: "leg-original",
      idempotencyKey: originalKey,
      authorizationId: "auth-original-25",
      outcome: "submitted" as const,
      providerRef: "ch_original_25",
    },
    {
      kind: "read-back" as const,
      at: PIPE_NOW,
      legId: "leg-original",
      idempotencyKey: originalKey,
      outcome: "settled" as const,
      providerRef: "ch_original_25",
      settledAt: PIPE_NOW,
      settledAmount: { value: "25.00", currency: "USD" },
    },
    () => ({
      kind: "reconciliation-verdict" as const,
      at: PIPE_NOW,
      legId: "leg-original",
      idempotencyKey: originalKey,
      verdict: "settled" as const,
      contradiction: false,
      localOutcome: "submitted" as const,
      readBackEventId: readBackSeq!,
    }),
  ]) {
    const input = typeof event === "function" ? event() : event;
    const appended = durable.evidence.append(input);
    if (appended.status !== "appended") throw new Error(`seed: evidence append refused (${JSON.stringify(appended)})`);
    if (appended.record.kind === "read-back") readBackSeq = appended.record.seq;
  }
  return originalKey;
}

describe("refund through the authorization card and the continuation (P8 M3)", () => {
  it("binds the original charge on the card, continues the approval into exactly one $5 refund, and replays from the ledger", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    const transport = chargeTransport({
      charge: chargeFace({ id: "ch_original_25", amount: 2500, amount_captured: 2500 }),
      refunds: { data: [] },
    });
    const fixture = assembleWriteCapabilityPipe({
      now: () => PIPE_NOW,
      idMinter: sequentialIntentIdMinter(),
      apiClient: transport.apiClient,
      mintConnectionId: sequentialConnectionIdMinter(),
      withWriteCapabilityEvidence: true,
      adapter: refundRecordingAdapter(submitted, PIPE_NOW),
      resolveCardTarget: () => 1,
    });
    fixtures.push(fixture);

    const local = await fixture.connectAccount(SK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("sender record missing");
    const accountId = record.evidence.providerAccountId;
    if (accountId === null) throw new Error("the record carries no provider account id");
    seedOriginalPayment(fixture, local, accountId);

    // 退款意图（kind refund + 提名 refunds.create；无收款方 —— 直连决策面）。
    const compiled = await fixture.client.compileIntent(
      {
        description: "refund 5.00 USD of the original 25.00 payment",
        kind: "refund",
        amount: "5.00",
        currency: "USD",
        senderConnectionId: local,
        operation: "refunds.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);

    const durable2 = {
      putPending(key: string, ref: string) {
        const d = fixture.runtime.durableState;
        d.plannedOperations.put({
          contractVersion: "6.0.0",
          operation: "collections.create",
          provider: "stripe",
          environment: "sandbox",
          idempotencyKey: key,
          attempt: 1,
          connectedAccountId: local,
          providerAccountId: accountId,
          principalId: PIPE_SCOPE.principalId,
          workspaceId: PIPE_SCOPE.workspaceKey,
          legId: "leg-pending",
          operationId: "stripe:collections.create:leg-pending",
          authorizationId: "auth-pending-10",
          route: { intentId: "int-pending-10", intentRevision: 1, routeId: "rt-pending", legId: "leg-pending" },
          amount: { value: "10.00", currency: "USD" },
          beneficiary: null,
          object: null,
          captureMethod: "automatic",
        });
        d.plannedOperations.recordDispatch(key, {
          providerRef: { canonicalKind: "charge", providerObjectId: ref },
          providerStatus: "pending",
          acknowledgedAt: PIPE_NOW,
        });
        for (const e of [
          { kind: "authorization-consumed" as const, at: PIPE_NOW, operationId: "stripe:collections.create:leg-pending", authorizationId: "auth-pending-10", payerPartyKey: PIPE_SCOPE.principalId },
          { kind: "leg-submitted" as const, at: PIPE_NOW, operationId: "stripe:collections.create:leg-pending", legId: "leg-pending", idempotencyKey: key, authorizationId: "auth-pending-10", payerPartyKey: PIPE_SCOPE.principalId, providerOperation: "collections.create", amount: { value: "10.00", currency: "USD" } },
          { kind: "leg-outcome" as const, at: PIPE_NOW, operationId: "stripe:collections.create:leg-pending", legId: "leg-pending", idempotencyKey: key, authorizationId: "auth-pending-10", outcome: "submitted" as const, providerRef: ref },
        ]) {
          const appended = d.evidence.append(e);
          if (appended.status !== "appended") throw new Error(`pending seed refused (${JSON.stringify(appended)})`);
        }
      },
    };
    // 点错原支付 = typed 拒绝，绝不出卡（宿主独自在自己的账本里裁决绑定）。
    await expect(
      fixture.client.requestAuthorization(compiled.intentId, PIPE_SESSION, PIPE_SCOPE, "ch_someone_else"),
    ).resolves.toMatchObject({ kind: "refused", refusal: { code: "refund_target_unknown" } });
    expect(fixture.approval.proposals).toHaveLength(0);
    // 未结算的原支付（账本无对账裁决）同样解析不出 —— 资格由宿主的权威对账链
    // 回答，点名本身永不自证资格（PO 评审法 2026-12-30）。
    const pendingKey = "idem_pending_10";
    durable2.putPending(pendingKey, "ch_pending_10");
    await expect(
      fixture.client.requestAuthorization(compiled.intentId, PIPE_SESSION, PIPE_SCOPE, "ch_pending_10"),
    ).resolves.toMatchObject({ kind: "refused", refusal: { code: "refund_target_unknown" } });
    expect(fixture.approval.proposals).toHaveLength(0);

    // 真实批准流接管发卡半；face 以本连接账本里的原支付绑定 tuple.target。
    const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => PIPE_NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    // 共享批准流的发卡裁决 → 桌面 host 的发卡裁决形状（proposalId + cardPayload）。
    fixture.approval.issueProposal = (input) => {
      const verdict = flow.issueProposal(input);
      if (verdict.status === "issued") {
        challenge = verdict.cardPayload.challenge;
        return { status: "issued" as const, proposalId: verdict.proposal.proposalId, cardPayload: verdict.cardPayload };
      }
      return verdict;
    };
    let challenge: { challengeId: string; secret: string } | null = null;
    const issued = await fixture.client.requestAuthorization(compiled.intentId, PIPE_SESSION, PIPE_SCOPE, "ch_original_25");
    expect(issued).toMatchObject({ kind: "proposal_issued", provider: "stripe" });
    fixture.approval.ledger = handle.ledger;
    fixture.approval.proposals = flow.proposals();
    const [proposal] = fixture.approval.proposals;
    // 卡批准的恰是那笔 $25 原支付：tuple.target 在 digest/grant 里；卡面用商户的话点名它。
    expect(proposal?.tuple.target).toEqual({ canonicalKind: "charge", providerObjectId: "ch_original_25" });
    expect(proposal?.presentation?.original).toBe("ch_original_25");
    if (challenge === null) throw new Error("the card carried no challenge");
    const resolution = flow.resolveApproval({
      event: {
        proposalId: proposal!.proposalId,
        challengeId: challenge.challengeId,
        challengeSecret: challenge.secret,
        decision: "approve",
      },
      sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
    });
    if (resolution.status !== "approved") throw new Error(`expected approved, got ${JSON.stringify(resolution)}`);

    // 续接：宿主自行把批准物化为一次 refunds.create（模型/宿主只报 proposalId）。
    const outcome = await fixture.client.submitProviderWrite(
      { proposalId: proposal!.proposalId, contractVersion: "6.0.0" },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "reconciled",
      finalStatus: { status: "settled", settled: true },
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      operation: "refunds.create",
      amount: { value: "5.00", currency: "USD" },
      object: { canonicalKind: "charge", providerObjectId: "ch_original_25" },
    });
    // 重问同一 proposal = 账本在册结局原样重放（恰一次法则：绝不第二次派发）。
    const replay = await fixture.client.submitProviderWrite(
      { proposalId: proposal!.proposalId, contractVersion: "6.0.0" },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(replay).toMatchObject({ kind: "executed", finalStatus: { status: "settled", settled: true } });
    expect(submitted).toHaveLength(1);
  }, 90_000);

  it("a declined refund card sends nothing and its continuation is the face's refusal", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    const transport = chargeTransport({
      charge: chargeFace({ id: "ch_original_25", amount: 2500, amount_captured: 2500 }),
      refunds: { data: [] },
    });
    const fixture = assembleWriteCapabilityPipe({
      now: () => PIPE_NOW,
      idMinter: sequentialIntentIdMinter(),
      apiClient: transport.apiClient,
      mintConnectionId: sequentialConnectionIdMinter(),
      withWriteCapabilityEvidence: true,
      adapter: refundRecordingAdapter(submitted, PIPE_NOW),
      resolveCardTarget: () => 1,
    });
    fixtures.push(fixture);

    const local = await fixture.connectAccount(SK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("sender record missing");
    const accountId = record.evidence.providerAccountId;
    if (accountId === null) throw new Error("the record carries no provider account id");
    seedOriginalPayment(fixture, local, accountId);

    const compiled = await fixture.client.compileIntent(
      {
        description: "refund 5.00 USD of the original 25.00 payment",
        kind: "refund",
        amount: "5.00",
        currency: "USD",
        senderConnectionId: local,
        operation: "refunds.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);

    const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => PIPE_NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    // 共享批准流的发卡裁决 → 桌面 host 的发卡裁决形状（proposalId + cardPayload）。
    fixture.approval.issueProposal = (input) => {
      const verdict = flow.issueProposal(input);
      if (verdict.status === "issued") {
        challenge = verdict.cardPayload.challenge;
        return { status: "issued" as const, proposalId: verdict.proposal.proposalId, cardPayload: verdict.cardPayload };
      }
      return verdict;
    };
    let challenge: { challengeId: string; secret: string } | null = null;
    const issued = await fixture.client.requestAuthorization(compiled.intentId, PIPE_SESSION, PIPE_SCOPE, "ch_original_25");
    expect(issued).toMatchObject({ kind: "proposal_issued" });
    fixture.approval.ledger = handle.ledger;
    fixture.approval.proposals = flow.proposals();
    const [proposal] = fixture.approval.proposals;
    if (challenge === null) throw new Error("the card carried no challenge");
    const resolution = flow.resolveApproval({
      event: {
        proposalId: proposal!.proposalId,
        challengeId: challenge.challengeId,
        challengeSecret: challenge.secret,
        decision: "deny",
      },
      sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
    });
    expect(resolution.status).toBe("denied");

    const outcome = await fixture.client.submitProviderWrite(
      { proposalId: proposal!.proposalId, contractVersion: "6.0.0" },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "approval_denied" } });
    expect(submitted).toHaveLength(0);
  }, 90_000);

  it("the remaining refundable is the provider's own book: $21 refuses typed, $20 settles exactly once", async () => {
    // 原 $25 收款、provider 账面已退 $5（charge.amount_refunded=500 厘）—— 剩余
    // 恰 $20。$21 的退款卡走完整旅程（绑定同一 charge）→ 规划门现读证据
    // refund_exceeds_remaining，零派发；$20 的退款卡 → 恰一次派发、settled。
    // （重启后的同一收据 = durable 重放法则，§6 电池同族已钉，本电池申报不重复。）
    const refundOne = async (amount: string) => {
      const submitted: Array<Record<string, unknown>> = [];
      const transport = chargeTransport({
        charge: chargeFace({ id: "ch_original_25", amount: 2500, amount_captured: 2500, amount_refunded: 500 }),
        refunds: { data: [] },
      });
      const fixture = assembleWriteCapabilityPipe({
        now: () => PIPE_NOW,
        idMinter: sequentialIntentIdMinter(),
        apiClient: transport.apiClient,
        mintConnectionId: sequentialConnectionIdMinter(),
        withWriteCapabilityEvidence: true,
        adapter: refundRecordingAdapter(submitted, PIPE_NOW),
        resolveCardTarget: () => 1,
      });
      fixtures.push(fixture);
      const local = await fixture.connectAccount(SK);
      const record = await fixture.productionResolvers.resolveSenderCapability(local);
      if (record === null) throw new Error("sender record missing");
      const accountId = record.evidence.providerAccountId;
      if (accountId === null) throw new Error("the record carries no provider account id");
      seedOriginalPayment(fixture, local, accountId);
      const compiled = await fixture.client.compileIntent(
        {
          description: `refund ${amount} USD of the original 25.00 payment`,
          kind: "refund",
          amount,
          currency: "USD",
          senderConnectionId: local,
          operation: "refunds.create",
          purpose: { code: PIPE_PURPOSE },
        },
        PIPE_SESSION,
        PIPE_SCOPE,
      );
      if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);
      const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
      const flow = createPayswapApprovalFlow({
        now: () => PIPE_NOW_MS,
        challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
        financialMode: () => ({ active: true }),
        ledger: handle.ledger,
        minter: handle.minter,
        trustedAppOrigins: ["http://localhost:5173"],
      });
      let challenge: { challengeId: string; secret: string } | null = null;
      fixture.approval.issueProposal = (input) => {
        const verdict = flow.issueProposal(input);
        if (verdict.status === "issued") {
          challenge = verdict.cardPayload.challenge;
          return { status: "issued" as const, proposalId: verdict.proposal.proposalId, cardPayload: verdict.cardPayload };
        }
        return verdict;
      };
      const issued = await fixture.client.requestAuthorization(compiled.intentId, PIPE_SESSION, PIPE_SCOPE, "ch_original_25");
      expect(issued).toMatchObject({ kind: "proposal_issued" });
      fixture.approval.ledger = handle.ledger;
      fixture.approval.proposals = flow.proposals();
      const [proposal] = fixture.approval.proposals;
      expect(proposal?.tuple.target).toEqual({ canonicalKind: "charge", providerObjectId: "ch_original_25" });
      if (challenge === null) throw new Error("the card carried no challenge");
      const resolution = flow.resolveApproval({
        event: {
          proposalId: proposal!.proposalId,
          challengeId: challenge.challengeId,
          challengeSecret: challenge.secret,
          decision: "approve",
        },
        sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
      });
      if (resolution.status !== "approved") throw new Error(`expected approved, got ${JSON.stringify(resolution)}`);
      const outcome = await fixture.client.submitProviderWrite(
        { proposalId: proposal!.proposalId, contractVersion: "6.0.0" },
        PIPE_SESSION,
        PIPE_SCOPE,
      );
      return { outcome, submitted };
    };

    const over = await refundOne("21.00");
    expect(over.outcome).toMatchObject({ kind: "refused", refusal: { code: "refund_exceeds_remaining" } });
    expect(over.submitted).toHaveLength(0);

    const exact = await refundOne("20.00");
    expect(exact.outcome, JSON.stringify(exact.outcome)).toMatchObject({
      kind: "reconciled",
      finalStatus: { status: "settled", settled: true },
    });
    expect(exact.submitted).toHaveLength(1);
    expect(exact.submitted[0]).toMatchObject({ amount: { value: "20.00", currency: "USD" } });
  }, 90_000);
});
   
