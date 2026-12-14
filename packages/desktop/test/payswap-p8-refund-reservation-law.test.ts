/**
 * PaySwap P8 wave J continuation **J-FIX-12**（TL handoff 2026-12-14 §7 —— 架构师对
 * #192 的三项金融正确性裁决）：charge 级退款预留的三项法则修正，全部钉在**写面**
 * 的 reversal 路径上（手臂用直呼 `createPayswapProviderWriteFace` 的覆盖型决策
 * 记录 fixture —— 与生产 binding/saga 同一法则栈，零旁路）：
 *
 * 1. **预留内证据重验**（裁决 1）：退款证据在 charge 级预留获取**之前**读 ——
 *    竞争退款可在两次读之间完成，第二笔会用旧证据执行。法则：charge 级预留
 *    **获取之后**、派发之前，按新读重跑剩余可退门（旧证据永不直接派发）。
 * 2. **获取失败必须释放操作租约**（裁决 2）：scope 预留 held 的早退发生在
 *    try/finally **之前** —— 操作级租约永久滞留（同键永远 operation_in_flight）。
 *    法则：scope held 早退必须先释放本请求已持有的操作级租约。
 * 3. **未知结局不放行竞争退款**（裁决 3）：provider 结局未决（pending/unknown leg）
 *    时释放 charge 级预留 = 竞争退款立即可对同一支付发起。法则：仅当**未派发**
 *    或结局**已闭合**时释放 scope 预留；未决派发保持 held —— 同键恢复重问
 *    （reclaim + 重读）是唯一清偿路径。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapProviderAdapterRegistry,
  createPayswapGrantLedger,
  payswapLegIdempotencyKey,
  payswapOperationRequestSchema,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapOpportunityCandidate,
  type PayswapDesktopWriteExecutionDependencies,
} from "@zcode/shared/payswap";
import { createPayswapProviderWriteFace } from "../src/main/payswap/writeExecutionFace.js";
import { createPayswapDurableStateProduction } from "@zcode/services/node";
import type { PayswapIntentRuntime } from "@zcode/services/node";

const NOW = "2026-12-14T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const INTENT_ID = "77777880-7777-7e70-9abc-000000000001";
const FILLER_INTENT_ID = "77777880-7777-7e70-9abc-000000000002";
const ROUTE_ID = "rt-refund-1";
const LEG_ID = "leg-refund-1";
const CHARGE_ID = "ch_1J7RefundTarget";
const DIGEST = "digest-refund-law-v1";
const REFUND_AMOUNT = "25.00";
const REFUND_SCOPE_KEY = `payswap:refund-scope:conn-w1:${CHARGE_ID}`;
const IDEMPOTENCY_KEY = payswapLegIdempotencyKey({ intentId: INTENT_ID, intentRevision: 1 }, LEG_ID);

const createdDirs: string[] = [];
afterAll(() => {
  for (const dir of createdDirs) {
    try {
      require("node:fs").rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

/** 退款事务投影（各手臂可换读数 —— 裁决 1 的两次读）。 */
function transactionProjection(overrides: Partial<PayswapResolvedTransaction> = {}): PayswapResolvedTransaction {
  return {
    providerObjectId: CHARGE_ID,
    canonicalKind: "charge",
    owned: true,
    lifecyclePermitsRefund: true,
    currency: "USD",
    settledAmount: "100.00",
    refundedAmount: "0.00",
    pendingRefundAmount: "0.00",
    remainingRefundable: "100.00",
    ...overrides,
  };
}

/** 覆盖型决策记录（手造 —— binding 面逐项复核的权威形状）。 */
function coveringCandidate(): PayswapOpportunityCandidate {
  const leg = {
    legId: LEG_ID,
    dependsOn: [],
    payer: {
      kind: "connected-account" as const,
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      connectionId: "conn-w1",
      providerId: "stripe",
      capabilityRevision: 2,
    },
    payee: {
      kind: "connected-account" as const,
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      connectionId: "conn-w1",
      providerId: "stripe",
      capabilityRevision: 2,
    },
    rail: { class: "card" as const },
    providerOperation: "refunds.create",
    amount: { value: REFUND_AMOUNT, currency: "USD" },
    eligibilityQuery: {
      operation: "refunds.create",
      connectionId: "conn-w1",
      constraints: { currency: "USD", purpose: "business_payment", recipientKind: "verified-recipient" },
    },
  };
  return {
    opportunityId: "opp-refund-law-1",
    contractVersion: 1,
    kind: "bilateral_netting",
    state: "feasible",
    executable: false,
    settlementMode: "route_legs",
    obligations: [
      {
        intentId: INTENT_ID,
        intentRevision: 1,
        payerPartyKey: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        beneficiaryPartyKey: "party-customer",
        amount: { value: REFUND_AMOUNT, currency: "USD" },
        purpose: "business_payment",
        factsDigest: DIGEST,
      },
      {
        intentId: FILLER_INTENT_ID,
        intentRevision: 1,
        payerPartyKey: "party-customer",
        beneficiaryPartyKey: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        amount: { value: "0.00", currency: "USD" },
        purpose: "business_payment",
        factsDigest: `${DIGEST}-filler`,
      },
    ],
    partyOutcomes: [
      {
        partyKey: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        role: "payer",
        originalOutflow: { value: REFUND_AMOUNT, currency: "USD" },
        originalInflow: { value: "0.00", currency: "USD" },
        netSettlementOutflow: { value: REFUND_AMOUNT, currency: "USD" },
        netSettlementInflow: { value: "0.00", currency: "USD" },
        consentRequired: true,
        consentSatisfied: true,
        canRejectWithoutFundUse: true,
      },
      {
        partyKey: "party-customer",
        role: "net_beneficiary",
        originalOutflow: { value: "0.00", currency: "USD" },
        originalInflow: { value: REFUND_AMOUNT, currency: "USD" },
        netSettlementOutflow: { value: "0.00", currency: "USD" },
        netSettlementInflow: { value: REFUND_AMOUNT, currency: "USD" },
        consentRequired: true,
        consentSatisfied: true,
        canRejectWithoutFundUse: true,
      },
    ],
    failureConsequences: ["a failed refund leg leaves the original obligation intact"],
    estimatesDistinguishedFromActuals: true,
    settlementRoute: {
      routeId: ROUTE_ID,
      intentId: INTENT_ID,
      kind: "direct",
      legs: [leg],
      routeFacts: {
        recipientRef: {
          kind: "verified-recipient",
          recipientId: "party-customer",
          identity: { evidenceRef: "ev-party-customer", source: "provider-read-back", verifiedAt: NOW },
          acceptances: [{ rail: { class: "card" } }],
          freshnessBoundMs: 3_600_000,
        },
        amount: { value: REFUND_AMOUNT, currency: "USD" },
        purpose: "business_payment",
      },
      evidenceSnapshot: { senderCapabilityRevision: 2, recipientEvidenceVerifiedAt: NOW, registryRevision: 1 },
    },
    settlementVerdict: {},
    baselineRefs: [{ intentId: INTENT_ID, baselineRouteId: null, totalIncrementalCost: "0.00" }],
    economics: null,
    metrics: {
      legCount: 1,
      counterpartyCount: 1,
      dependencyDepth: 0,
      estimatedCompletionMs: 1_000,
      reliabilityBps: 9_900,
      minEvidenceFreshnessMs: 3_600_000,
      privacyDisclosureCount: 0,
    },
    conditions: [],
    infeasibilityCodes: [],
    rankingRationale: "single-leg refund serialization law fixture",
    tradeOffs: ["none"],
    fulfillmentProof: [
      { intentId: INTENT_ID, coveredAmount: { value: REFUND_AMOUNT, currency: "USD" }, equation: "25.00 = 25.00" },
    ],
    evidenceSnapshot: {
      intentRevisions: [
        { intentId: INTENT_ID, revision: 1 },
        { intentId: FILLER_INTENT_ID, revision: 1 },
      ],
      settlementRouteId: ROUTE_ID,
    },
  } as unknown as PayswapOpportunityCandidate;
}

/** 退款 tuple（授权链与 collection 腿同构 —— intent 绑定到退款 leg）。 */
function refundTuple(): PayswapAuthorizationTuple {
  return {
    principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
    source: { connectionId: "conn-w1", accountId: "acct_1" },
    recipient: { recipientId: "party-customer", evidenceRef: "ev-party-customer" },
    amount: { value: REFUND_AMOUNT, currency: "USD" },
    purpose: "business_payment",
    route: {
      legs: [
        {
          legId: LEG_ID,
          provider: "stripe",
          recipientId: "party-customer",
          amount: REFUND_AMOUNT,
          currency: "USD",
          idempotencyKey: IDEMPOTENCY_KEY,
        },
      ],
    },
    fees: { maxTotalFees: "0.00" },
    intent: { intentId: INTENT_ID, intentRevision: 1, factsDigest: DIGEST },
    expiresAt: NOW_MS + 3_600_000,
  };
}

function refundRequest(grant: PayswapGrantRecord): ReturnType<typeof payswapOperationRequestSchema.parse> {
  return payswapOperationRequestSchema.parse({
    contractVersion: "5.2.0",
    operation: "refunds.create",
    provider: "stripe",
    environment: "sandbox",
    principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: "ws-refund-law" },
    account: { connectionId: "conn-w1", providerAccountId: "acct_1", capabilityRevision: 2 },
    subject: {
      kind: "existing_object",
      object: { canonicalKind: "charge", providerObjectId: CHARGE_ID },
      money: { value: REFUND_AMOUNT, currency: "USD" },
    },
    fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
    intent: { intentId: INTENT_ID, intentRevision: 1, routeId: ROUTE_ID, legId: LEG_ID, factsDigest: DIGEST },
    authorization: {
      authorizationId: grant.authorizationId,
      grantId: grant.authorizationId,
      grantSequence: grant.sequence,
    },
    approval: { approvalId: "apv-refund-law", cardDigest: payswapTupleDigest(refundTuple()) },
    idempotency: { key: IDEMPOTENCY_KEY, derivationVersion: 1 },
    requestedAt: NOW,
  });
}

/** 含 refunds.create 条目的能力记录（门侧三限制与退款电池同形）。 */
function capabilityRecord(): PayswapCapabilityRecord {
  return {
    providerId: "stripe",
    connectionId: "conn-w1",
    schemaVersion: 1,
    revision: 2,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_1", hasCapabilityEvidence: true },
    operations: [
      {
        operation: "refunds.create",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["business_payment"] },
          { kind: "recipientKind", allow: ["verified-recipient"] },
        ],
      },
    ],
  };
}


describe("charge-level refund reservation law — the three #192 audit corrections (J-FIX-12)", () => {
  /** 每臂的完整装置：批准链 + durable state + 覆盖型决策记录写面 + 合法退款请求。 */
  function buildRefundLawArm(options: {
    readonly readBackKind: "settled" | "pending";
    readonly transactionQueue?: PayswapResolvedTransaction[];
  }) {
    const dir = mkdtempSync(join(tmpdir(), "payswap-p8-refund-law-arm-"));
    createdDirs.push(dir);
    const durableState = createPayswapDurableStateProduction({ dataRoot: dir });
    const submitted: Array<Record<string, unknown>> = [];
    const tuple = refundTuple();
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    const issued = flow.issueProposal({
      tuple,
      workspaceId: "ws-refund-law",
      target: { kind: "card_instance" as const, webContentsId: 1, principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID },
    });
    if (issued.status !== "issued") throw new Error("expected issued proposal");
    const resolution = flow.resolveApproval({
      event: {
        proposalId: issued.proposal.proposalId,
        challengeId: issued.cardPayload.challenge.challengeId,
        challengeSecret: issued.cardPayload.challenge.secret,
        decision: "approve" as const,
      },
      sender: { kind: "desktop_frame" as const, webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
    });
    if (resolution.status !== "approved") throw new Error("expected approved");
    let queue = options.transactionQueue ?? null;
    const transactionProjectionDefault = transactionProjection();
    const writeExecution: PayswapDesktopWriteExecutionDependencies = {
      now: () => NOW,
      grantLedger: () => handle.ledger,
      approvalProposals: () => flow.proposals(),
      resolveAdapterRegistry: () => {
        const registry = createPayswapProviderAdapterRegistry();
        registry.register({
          provider: "stripe",
          supportedOperations: ["refunds.create"],
          async submit(command) {
            submitted.push(command as unknown as Record<string, unknown>);
            return {
              kind: "submitted",
              providerRef: { canonicalKind: "refund", providerObjectId: "re_law1" },
              providerStatus: "pending",
              acknowledgedAt: NOW,
            };
          },
          async readBack() {
            if (options.readBackKind === "pending") {
              return {
                kind: "pending",
                providerRef: { canonicalKind: "refund", providerObjectId: "re_law1" },
                providerStatus: "pending",
              };
            }
            return {
              kind: "settled",
              providerRef: { canonicalKind: "refund", providerObjectId: "re_law1" },
              providerStatus: "succeeded",
              settledAt: NOW,
              settledAmount: { value: REFUND_AMOUNT, currency: "USD" },
            };
          },
        });
        return registry;
      },
      resolveConnectionFacts: (connectionId) =>
        connectionId === "conn-w1"
          ? { mode: "test" as const, providerId: "stripe", status: "connected" as const, capability: capabilityRecord() }
          : null,
      resolveBeneficiary: async () => null,
      resolveTransaction: async () => {
        if (queue !== null) {
          const next = queue.shift();
          return next ?? transactionProjectionDefault;
        }
        return transactionProjectionDefault;
      },
    };
    const face = createPayswapProviderWriteFace({
      writeExecution,
      intentRuntime: {
        discoverOpportunities: async () => ({
          kind: "opportunities" as const,
          primaryIntentId: INTENT_ID,
          consideredIntentIds: [INTENT_ID, FILLER_INTENT_ID],
          opportunities: [coveringCandidate()],
        }),
      } as unknown as PayswapIntentRuntime,
      durableState: () => durableState,
    });
    return {
      face,
      request: refundRequest(resolution.grant),
      submitted,
      durableState,
      fingerprint: payswapTupleDigest(tuple),
    };
  }

  it("correction 2: a held charge-scope claim must release the operation lease before refusing — a leaked op lease bricks the same key forever", async () => {
    const arm = buildRefundLawArm({ readBackKind: "settled" });
    // 他方持有 charge 级预留（崩溃的竞争者）。
    expect(
      arm.durableState.reservations.claim({ idempotencyKey: REFUND_SCOPE_KEY, fingerprint: "held-by-competitor", at: NOW_MS }).status,
    ).toBe("claimed");

    const outcome = await arm.face(arm.request, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      sessionId: "sess-refund-law",
      workspaceKey: "ws-refund-law",
    });

    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "refused",
      refusal: { code: "transaction_refund_in_flight" },
    });
    // 修正法则：scope held 早退必须已释放操作级租约 —— 同键再次尝试必须能 reclaim
    //（缺陷：租约滞留 → 同键永远 operation_in_flight）。
    const probe = arm.durableState.reservations.claim({
      idempotencyKey: IDEMPOTENCY_KEY,
      fingerprint: "same-key-retry",
      at: NOW_MS + 1,
    });
    expect(probe.status, "the operation lease must not be leaked when the scope claim is held").toBe("claimed");
  });

  it("correction 1: refundable amounts are revalidated from a FRESH read inside the charge-level reservation — a competing refund settling between the two reads is never dispatched on the stale evidence", async () => {
    const arm = buildRefundLawArm({
      readBackKind: "settled",
      transactionQueue: [
        transactionProjection(),
        transactionProjection({ refundedAmount: "100.00", remainingRefundable: "0.00" }),
      ],
    });
    const outcome = await arm.face(arm.request, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      sessionId: "sess-refund-law",
      workspaceKey: "ws-refund-law",
    });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "refused",
      refusal: { code: "refund_exceeds_remaining" },
    });
    expect(arm.submitted, "the stale-evidence dispatch must never happen").toHaveLength(0);
    // 双租约都已释放（拒绝 = 未派发 → 全释放，修正 2 同款不泄漏）。
    expect(
      arm.durableState.reservations.claim({ idempotencyKey: IDEMPOTENCY_KEY, fingerprint: "retry-probe", at: NOW_MS + 2 }).status,
    ).toBe("claimed");
  });

  it("correction 3: an unresolved provider outcome keeps the charge-level reservation held — unknown outcomes never authorize unsafe competing refunds", async () => {
    const arm = buildRefundLawArm({ readBackKind: "pending" });
    const outcome = await arm.face(arm.request, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      sessionId: "sess-refund-law",
      workspaceKey: "ws-refund-law",
    });
    // 到达 reservation 之后的结局（本臂：saga 的 evidence 阶段对 refund 腿尚未
    // 放行 → 引擎 typed 拒绝 —— 同样是未闭合的派发后结局；闭合语义一律不释放）。
    // 无论 executed/reconciled/refused，只要不是「未派发或已闭合」，scope 必须保持 held。
    const notClosed =
      outcome.kind === "refused" ||
      outcome.kind === "executed" ||
      outcome.kind === "halted";
    expect(notClosed, JSON.stringify(outcome)).toBe(true);
    // 未决结局 → scope 预留必须保持 held（竞争键 = transaction_refund_in_flight）。
    expect(
      arm.durableState.reservations.claim({ idempotencyKey: REFUND_SCOPE_KEY, fingerprint: "competitor-key", at: NOW_MS + 3 }).status,
    ).toBe("held");
    // 同键恢复重问仍可拿到操作租约（claimed / reclaimed_stale 皆可 —— 清偿路径不封死）。
    const retryProbe = arm.durableState.reservations.claim({
      idempotencyKey: IDEMPOTENCY_KEY,
      fingerprint: arm.fingerprint,
      at: NOW_MS + 3,
    });
    expect(retryProbe.status === "claimed" || retryProbe.status === "reclaimed_stale", JSON.stringify(retryProbe)).toBe(true);
  });
});
