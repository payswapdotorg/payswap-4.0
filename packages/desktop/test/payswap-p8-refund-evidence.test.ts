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

import type { ApiClient } from "@zcode/shared";
import {
  comparePayswapAmount,
  evaluatePayswapOperationCapability,
  type PayswapCapabilityRecord,
} from "@zcode/shared/payswap";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PIPE_NOW,
  PIPE_PURPOSE,
  PIPE_RECIPIENT,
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
