/**
 * PaySwap P8 wave J continuation **J-FIX-3**（TL handoff 2026-12-13 §4）—— 操作类
 * 权威模型：资格引擎与写能力门在**全部操作类**上读同一条权威证据（I23/I24 跨类
 * 延续）。PR #184 显式保留的残差（beneficiary-less `collections.create` 无法同时
 * 过两门）在此修正。
 *
 * 权威主体按操作类（需求表 `kind`/`requiresBeneficiary` —— 单一事实来源）：
 * | 操作类 | 权威 |
 * |---|---|
 * | initiation（collections.create，入账收款） | 接收商户账户自身的已验证身份（读回 providerAccountId）—— 入账落的是本连接账户，不存在出款收款方 |
 * | authorization / capture / reversal（确认/请款/退款） | 绑定的 provider 支付对象 + 生命周期/可退余额（J-FIX-2 的交易绑定证据，另 PR）；recipientKind 主体同 initiation |
 * | outbound（transfers/payouts） | 已核验的受益人目的地（既有受益人路径逐字不变） |
 *
 * 被测法则（handoff 必备测试清单的 shared 半；对象绑定类臂随 J-FIX-2）：
 * 1. beneficiary-less 合法收款：两门同过（资格引擎 eligible + 写门 permitted）——
 *    权威 = 记录自身的已验证账户身份；无人工受益人记录。
 * 2. 身份未验证（providerAccountId null —— Paystack 式身份缺口）的收款 → 写门
 *    fail-closed `capability_destination_unknown`（绝不假装已验证）。
 * 3. 错商户账户（记录与请求账户不符）→ `capability_record_mismatch`（既有法则钉住）。
 * 4. 无已核验收款方的 transfer → `beneficiary_missing`（既有法则钉住）。
 * 5. 目的地不合资格的 payout → `beneficiary_not_payout_eligible`（既有法则钉住）。
 * 6. 伪装：transfers.create 携 new_collection 主体 → 请求 schema 拒绝（subject
 *    类别必须匹配需求表 —— 单一事实来源）。
 * 7. beneficiary-less 操作上的 destination 限制 → `capability_destination_unknown`
 *    （入账收款不存在目的地主体 —— 即使身份已验证也 fail-closed）。
 * 8. 跨类双门一致：同一记录 + 同一编译器产出的腿查询，资格引擎 eligible ⇔ 写门
 *    permitted，对 initiation / reversal / outbound 三类逐一成立。
 */

import { describe, expect, it } from "vitest";
import {
  evaluatePayswapOperationCapability,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  payswapLegIdempotencyKey,
  payswapOperationRequestSchema,
  type PayswapCapabilityGateInput,
  type PayswapCapabilityRestriction,
} from "@zcode/shared/payswap";
import {
  compilePayswapIntent,
  evaluatePayswapEligibility,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityOperation,
  type PayswapCapabilityRecord,
  type PayswapOperationRequest,
} from "@zcode/services/node";

const NOW = "2026-12-13T12:00:00.000Z";
const INTENT_ID = "01926f1a-7c3b-7e21-8a9b-4c1d2e3f4a5b";
const PURPOSE = "business_payment";
const RECIPIENT_KIND = "verified-recipient";
const ACCOUNT_ID = "acct_1MerchantIdentity";

/** GAP-1 推导同款的三维结构化 restriction（currency/purpose/recipientKind）。 */
const LEG_RESTRICTIONS: readonly PayswapCapabilityRestriction[] = [
  { kind: "currency", allow: ["USD"] },
  { kind: "purpose", allow: [PURPOSE] },
  { kind: "recipientKind", allow: [RECIPIENT_KIND] },
];

function recordWith(
  operation: string,
  restrictions: readonly PayswapCapabilityRestriction[],
  options: { providerAccountId?: string | null; connectionId?: string } = {},
): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId: options.connectionId ?? "conn-1",
    schemaVersion: 1,
    revision: 3,
    declaredAt: NOW,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: options.providerAccountId === undefined ? ACCOUNT_ID : options.providerAccountId,
      hasCapabilityEvidence: true,
    },
    operations: [{ operation, status: "enabled", restrictions: [...restrictions] } satisfies PayswapCapabilityOperation],
  });
}

/** collect 意图显式提名目标写操作 —— 腿查询取自真实编译器（不手抄；依赖形状 =
 * 负面电池同款实证形状）。 */
function compileLeg(operation: string, currency = "USD") {
  const outcome = compilePayswapIntent({
    draft: {
      description: `collect 100.00 ${currency}`,
      kind: "collect",
      amount: "100.00",
      currency,
      senderConnectionId: "conn-1",
      recipientId: "rcpt-1",
      purpose: { code: PURPOSE },
      operation,
    },
    intentId: INTENT_ID,
    principalId: "principal-1",
    senderCapabilityRecord: recordWith(operation, LEG_RESTRICTIONS),
    recipientEvidence: {
      kind: "verified-recipient" as const,
      recipientId: "rcpt-1",
      identity: { evidenceRef: "evd-rcpt-1", source: "verified-recipient-registry", verifiedAt: NOW },
      acceptances: [{ rail: { class: "psp_internal" as const }, currency }],
      freshnessBoundMs: 3_600_000,
    },
    now: NOW,
  });
  if (outcome.kind !== "intent") throw new Error(`expected a compiled intent, got ${JSON.stringify(outcome)}`);
  return outcome.eligibilityQuery;
}

const VERIFIED_BENEFICIARY = {
  beneficiaryId: "rcpt-1",
  revision: 1,
  verified: true,
  payoutEligible: true,
  destinationKind: "connect_account",
  providerDestinationId: "acct_dest_9",
};

describe("operation-class authority — the two gates read one authority model (J-FIX-3)", () => {
  it("arm 1: a beneficiary-less legitimate collection passes BOTH gates on the record's verified merchant identity", () => {
    const record = recordWith("collections.create", LEG_RESTRICTIONS);
    const query = compileLeg("collections.create");
    const engine = evaluatePayswapEligibility({ query, record, now: NOW });
    expect(engine, "eligibility engine (constraint/restriction match)").toMatchObject({ kind: "answer", eligible: true });
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "collections.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "100.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: false,
      beneficiary: null,
    });
    expect(gate, "write gate (inbound authority = the record's own verified merchant identity)").toEqual({
      kind: "permitted",
    });
  });

  it("arm 2: an identity-unverified record (providerAccountId null) fails closed for inbound collections", () => {
    const record = recordWith("collections.create", LEG_RESTRICTIONS, { providerAccountId: null });
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "collections.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "100.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: false,
      beneficiary: null,
    });
    expect(gate).toMatchObject({
      kind: "refused",
      code: "capability_destination_unknown",
      restrictionKind: "recipientKind",
    });
  });

  it("arm 3: a collection against the wrong merchant account is refused (record ownership law)", () => {
    const record = recordWith("collections.create", LEG_RESTRICTIONS, { connectionId: "conn-other" });
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "collections.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "100.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: false,
      beneficiary: null,
    });
    expect(gate).toMatchObject({ kind: "refused", code: "capability_record_mismatch" });
  });

  it("arm 4: a transfer without a verified recipient is refused (outbound law unchanged)", () => {
    const record = recordWith("transfers.create", LEG_RESTRICTIONS);
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "transfers.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "60.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: true,
      beneficiary: null,
    });
    expect(gate).toMatchObject({ kind: "refused", code: "beneficiary_missing" });
  });

  it("arm 5: a payout to a destination that is not payout-eligible is refused (outbound law unchanged)", () => {
    const record = recordWith("payouts.create", LEG_RESTRICTIONS);
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "payouts.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "60.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: true,
      beneficiary: { ...VERIFIED_BENEFICIARY, payoutEligible: false },
    });
    expect(gate).toMatchObject({ kind: "refused", code: "beneficiary_not_payout_eligible" });
  });

  it("arm 6: disguising a transfer as a collection dies at the request schema (subject kind must match the requirements table)", () => {
    const intent = {
      intentId: INTENT_ID,
      intentRevision: 1,
      routeId: "rt-x",
      legId: "leg-x",
      factsDigest: "d".repeat(64),
    };
    const subject = {
      kind: "new_collection" as const,
      money: { value: "60.00", currency: "USD" },
    };
    const attempt: PayswapOperationRequest = {
      contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
      operation: "transfers.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: "p", workspaceId: "ws" },
      account: { connectionId: "conn-1", providerAccountId: ACCOUNT_ID, capabilityRevision: 3 },
      subject,
      fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
      intent,
      authorization: { authorizationId: "a", grantId: "a", grantSequence: 1 },
      approval: { approvalId: "apv", cardDigest: "d".repeat(64) },
      idempotency: { key: payswapLegIdempotencyKey({ intentId: INTENT_ID, intentRevision: 1 }, "leg-x"), derivationVersion: 1 },
      requestedAt: NOW,
    };
    const parsed = payswapOperationRequestSchema.safeParse(attempt);
    expect(parsed.success, "transfers.create demands an outbound subject — the disguise is unrepresentable").toBe(false);
  });

  it("arm 7: a destination restriction on a beneficiary-less operation fails closed even with verified identity", () => {
    const restrictions: readonly PayswapCapabilityRestriction[] = [
      ...LEG_RESTRICTIONS,
      { kind: "destination", allow: ["acct_dest_9"] },
    ];
    const record = recordWith("collections.create", restrictions);
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "collections.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "100.00", currency: "USD" },
      purpose: PURPOSE,
      beneficiaryRequired: false,
      beneficiary: null,
    });
    expect(gate).toMatchObject({
      kind: "refused",
      code: "capability_destination_unknown",
      restrictionKind: "destination",
    });
  });

  it("arm 8: cross-class gate agreement — engine eligible ⇔ gate permitted on one record per operation class", () => {
    const classes: ReadonlyArray<{ operation: string; beneficiaryRequired: boolean; money?: { value: string; currency: string } }> = [
      { operation: "collections.create", beneficiaryRequired: false, money: { value: "100.00", currency: "USD" } },
      // 部分退款（带金额 —— 无金额退款的可退余额证据是 J-FIX-2 的交易绑定面）。
      { operation: "refunds.create", beneficiaryRequired: false, money: { value: "20.00", currency: "USD" } },
      { operation: "transfers.create", beneficiaryRequired: true, money: { value: "60.00", currency: "USD" } },
    ];
    for (const { operation, beneficiaryRequired, money } of classes) {
      const record = recordWith(operation, LEG_RESTRICTIONS);
      const query = compileLeg(operation);
      const engine = evaluatePayswapEligibility({ query, record, now: NOW });
      expect(engine, `${operation}: engine`).toMatchObject({ kind: "answer", eligible: true });
      const gate = evaluatePayswapOperationCapability({
        environment: "sandbox",
        operation: operation as PayswapCapabilityGateInput["operation"],
        record,
        expectedConnectionId: "conn-1",
        expectedProviderId: "stripe",
        expectedRevision: record.revision,
        ...(money ? { money } : {}),
        purpose: PURPOSE,
        beneficiaryRequired,
        beneficiary: beneficiaryRequired ? VERIFIED_BENEFICIARY : null,
      });
      expect(gate, `${operation}: gate`).toEqual({ kind: "permitted" });
    }
  });
});
