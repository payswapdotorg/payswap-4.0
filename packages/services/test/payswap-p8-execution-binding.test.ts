/**
 * PaySwap P8 handoff §2D —— P8 请求引用 → 权威 P7 决策记录绑定的法则证明。
 *
 * 被测法则（全部经真实权威管线驱动 —— 发现/路由/装配/minter 全是生产实现）：
 * 1. **引用对权威逐项复核**：intent/revision/digest/route/leg/provider/operation/
 *    payer/payee/金额/能力修订/grant tuple/幂等键任一失配 = typed 拒绝。
 * 2. **陈旧即拒绝**：非当前 revision/digest、证据快照不含该修订 = stale。
 * 3. **歧义即拒绝**：route/leg 解析不恰一 = typed 拒绝（绝不猜一条腿）。
 * 4. **grant tuple 恰一**：green grant + authorizationId + 幂等键必须同源。
 * 5. **装配**：绑定通过后 saga 输入的 attemptedIntent 来自权威记录。
 */

import { describe, expect, it } from "vitest";
import {
  assemblePayswapIntentGrantMint,
  discoverPayswapOpportunities,
  evaluatePayswapRoutes,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
  type PayswapRouteVerdict,
} from "@zcode/services/node";
import {
  createPayswapGrantLedger,
  type PayswapGrantRecord,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";
import {
  buildPayswapExecutionAttemptInput,
  verifyPayswapDecisionBinding,
  type PayswapExecutionBindingRefs,
} from "../src/payswap/execution/p8ExecutionBinding.js";

const NOW = "2026-12-08T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p8d2";

function eligibleAnswer(): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: true,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [],
  };
}

function senderRecord(connectionId: string) {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p8d", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendIntent(parts: { intentId: string; principalId: string; recipientId: string; value: string }) {
  return {
    schemaVersion: 1,
    revision: 1,
    intentId: parts.intentId,
    createdAt: NOW,
    principalId: parts.principalId,
    kind: "send" as const,
    amount: { value: parts.value, currency: "USD" },
    purpose: { code: "family_support" },
    sender: {
      principalId: parts.principalId,
      connectionId: `${parts.principalId}:conn-1`,
      providerId: "stripe",
      capabilityRevision: 1,
    },
    recipient: {
      kind: "verified-recipient-ref" as const,
      recipientId: parts.recipientId,
      evidenceRef: `ev-${parts.recipientId}`,
      verifiedAt: NOW,
    },
    operation: "collections.read",
    rail: { class: "card" as const },
    privacy: "standard" as const,
  };
}

function obligation(intent: ReturnType<typeof sendIntent>, baselineCost: string) {
  return {
    intent,
    senderRecord: senderRecord(intent.sender.connectionId),
    recipientEvidence: recipientEvidence(intent.recipient.recipientId),
    baseline: { routeId: `direct:${intent.intentId}`, totalIncrementalCost: baselineCost },
  };
}

/** 三方有向环（50/40/30 → 两条 residual 腿）。 */
function cycleTrio() {
  return [
    obligation(sendIntent({ intentId: "p8d-a", principalId: "p-1", recipientId: "p-2", value: "50.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p8d-b", principalId: "p-2", recipientId: "p-3", value: "40.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p8d-c", principalId: "p-3", recipientId: "p-1", value: "30.00" }), "5.00"),
  ];
}

interface AuthorityFixture {
  readonly candidate: PayswapOpportunityCandidate;
  readonly verdict: PayswapRouteVerdict;
  readonly grantRecords: readonly PayswapGrantRecord[];
}

function authorityFixture(): AuthorityFixture {
  const discovery = discoverPayswapOpportunities({
    obligations: cycleTrio(),
    offers: [],
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
  });
  expect(discovery.kind).toBe("discovered");
  if (discovery.kind !== "discovered") throw new Error("discovery refused");
  const candidate = discovery.opportunities.find((o) => o.kind === "cycle_clearing");
  if (candidate === undefined) throw new Error("no cycle_clearing candidate");
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const evaluation = evaluatePayswapRoutes({
    candidates: [route],
    offers: [],
    eligibilityAnswers: route.legs.map((leg) => ({ legId: leg.legId, answer: eligibleAnswer() })),
    now: NOW,
  });
  const verdict = evaluation.verdicts.find((v) => v.routeId === route.routeId);
  if (verdict === undefined || !verdict.feasible) throw new Error("route not feasible");

  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const grantRecords: PayswapGrantRecord[] = [];
  for (const payer of ["p-1", "p-2", "p-3"]) {
    const payerLegs = route.legs.filter(
      (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === payer,
    );
    if (payerLegs.length === 0) continue;
    const payerObligation = candidate.obligations.find((o) => o.payerPartyKey === payer);
    if (payerObligation === undefined) throw new Error(`no obligation for ${payer}`);
    const partyRow = candidate.partyOutcomes.find((p) => p.partyKey === payer);
    if (partyRow === undefined) throw new Error(`no party outcome for ${payer}`);
    const firstLeg = payerLegs[0]!;
    const payeeRecipientId =
      firstLeg.payee.kind === "verified-recipient" ? firstLeg.payee.recipientId : `unknown-${payer}`;
    const assembled = assemblePayswapIntentGrantMint({
      intentBinding: {
        intentId: payerObligation.intentId,
        intentRevision: payerObligation.intentRevision,
        factsDigest: payerObligation.factsDigest,
      },
      principal: payer,
      source: { connectionId: `${payer}:conn-1`, accountId: `${payer}:acct-1` },
      recipient: { recipientId: payeeRecipientId, evidenceRef: `ev-${payeeRecipientId}` },
      amount: { value: partyRow.netSettlementOutflow.value, currency: partyRow.netSettlementOutflow.currency },
      purpose: "family_support",
      legs: payerLegs.map((leg) => ({
        legId: leg.legId,
        provider: "stripe",
        recipientId: leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : `unknown-${payer}`,
        amount: leg.amount.value,
        currency: leg.amount.currency,
      })),
      fees: { maxTotalFees: "1.00" },
      workspaceId: WORKSPACE,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 3_600_000,
    });
    if (assembled.kind !== "assembled") throw new Error(`assembly refused for ${payer}: ${assembled.code}`);
    grantRecords.push(handle.ledger.appendApprovedGrant(handle.minter.mintApprovedGrant(assembled.mint)));
  }
  if (grantRecords.length === 0) throw new Error("no grants minted");
  return { candidate, verdict, grantRecords };
}

/** 从权威记录本身导出「正确」的引用集（adversarial 用例在此基础上逐字段改坏）。 */
function refsFromAuthority(fixture: AuthorityFixture): PayswapExecutionBindingRefs {
  const route = fixture.candidate.settlementRoute!;
  const leg = route.legs[0]!;
  const obligationRef = fixture.candidate.obligations.find(
    (o) => o.intentId === route.intentId && o.intentRevision === leg.payer.kind,
  );
  void obligationRef;
  const payerObligation = fixture.candidate.obligations.find(
    (o) => o.intentId === route.intentId,
  );
  if (payerObligation === undefined) throw new Error("no obligation for the route intent");
  const grant = fixture.grantRecords.find((record) => record.tuple.route.legs.some((l) => l.legId === leg.legId));
  if (grant === undefined) throw new Error("no grant for the first leg");
  const tupleLeg = grant.tuple.route.legs.find((l) => l.legId === leg.legId)!;
  return {
    intentId: route.intentId,
    intentRevision: payerObligation.intentRevision,
    routeId: route.routeId,
    legId: leg.legId,
    factsDigest: payerObligation.factsDigest,
    provider: leg.payer.kind === "connected-account" ? leg.payer.providerId : "stripe",
    operation: leg.providerOperation as PayswapExecutionBindingRefs["operation"],
    principalId: leg.payer.kind === "connected-account" ? leg.payer.principalId : "",
    subjectMoney: { value: leg.amount.value, currency: leg.amount.currency },
    beneficiaryId: leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : null,
    authorizationId: grant.authorizationId,
    capabilityRevision: leg.payer.kind === "connected-account" ? leg.payer.capabilityRevision : 1,
    idempotencyKey: tupleLeg.idempotencyKey,
  };
}

describe("P8 §2D — P8 request references bind to the authoritative decision record", () => {
  it("binds the happy path and exposes the exact leg and grant", () => {
    const fixture = authorityFixture();
    const refs = refsFromAuthority(fixture);
    const verdict = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs,
      grantRecords: fixture.grantRecords,
      nowMs: NOW_MS,
    });
    expect(verdict.kind).toBe("bound");
    if (verdict.kind !== "bound") return;
    expect(verdict.leg.legId).toBe(refs.legId);
    expect(verdict.grant.authorizationId).toBe(refs.authorizationId);
  });

  it("binds a consumed grant only when the idempotency key is already planned (§6 exactly-once re-ask)", () => {
    // 缺陷修复回归钉（§6 首次端到端走通时暴露）：重问时首次执行已原子消费 grant，
    // green 不可能再成立 —— 绑定若坚持 green，恢复决策（重放在册结局）永不可达，
    // 重问恒被 binding_grant_missing 拒绝。plannedAlready 是 host 事实（该幂等键已在
    // durable 规划表登记）；恢复法则在规划在册状态下永不答 submit。
    const fixture = authorityFixture();
    const refs = refsFromAuthority(fixture);
    const consumed = fixture.grantRecords.map((record) =>
      record.authorizationId === refs.authorizationId
        ? { ...record, consumedAt: NOW_MS + 1 }
        : record,
    );
    // 未声明 plannedAlready：已消费 grant 仍然拒绝（既有法则原样）。
    const strict = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs,
      grantRecords: consumed,
      nowMs: NOW_MS,
    });
    expect(strict.kind).toBe("refused");
    if (strict.kind === "refused") expect(strict.code).toBe("binding_grant_missing");

    // 声明 plannedAlready：同一授权记录可绑（用途 = 为恢复决策复算同一指纹）。
    const bound = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs,
      grantRecords: consumed,
      nowMs: NOW_MS,
      plannedAlready: true,
    });
    expect(bound.kind).toBe("bound");
    if (bound.kind !== "bound") return;
    expect(bound.leg.legId).toBe(refs.legId);
    expect(bound.grant.authorizationId).toBe(refs.authorizationId);
    expect(bound.grant.consumedAt).toBe(NOW_MS + 1);
  });

  it("still refuses a re-ask whose grant record is absent or belongs to another authorization", () => {
    // plannedAlready 不放宽归属：账本里没有该授权记录（无从复算指纹）或引用了别的
    // authorizationId（不拿别人的授权充数）—— 都 typed 拒绝；tuple 检查原样。
    const fixture = authorityFixture();
    const refs = refsFromAuthority(fixture);
    const absent = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs,
      grantRecords: fixture.grantRecords.filter(
        (record) => record.authorizationId !== refs.authorizationId,
      ),
      nowMs: NOW_MS,
      plannedAlready: true,
    });
    expect(absent.kind).toBe("refused");
    if (absent.kind === "refused") expect(absent.code).toBe("binding_grant_missing");

    const foreign = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs: { ...refs, authorizationId: "auth-of-another-grant" },
      grantRecords: fixture.grantRecords.map((record) => ({ ...record, consumedAt: NOW_MS + 1 })),
      nowMs: NOW_MS,
      plannedAlready: true,
    });
    expect(foreign.kind).toBe("refused");
    if (foreign.kind === "refused") expect(foreign.code).toBe("binding_grant_missing");
  });

  it("rejects a stale intent revision and a foreign facts digest", () => {
    const fixture = authorityFixture();
    const base = refsFromAuthority(fixture);
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, intentRevision: base.intentRevision + 1 },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_intent_missing" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, factsDigest: "digest-of-another-revision" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_intent_stale" });
  });

  it("rejects a foreign route and an unknown/ambiguous leg", () => {
    const fixture = authorityFixture();
    const base = refsFromAuthority(fixture);
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, routeId: "netting:other-route" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_route_mismatch" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, legId: "does-not-exist" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_leg_missing" });
  });

  it("rejects a mismatched payer, provider, capability revision and operation", () => {
    const fixture = authorityFixture();
    const base = refsFromAuthority(fixture);
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, principalId: "p-3" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_payer_mismatch" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, provider: "paypal" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_provider_mismatch" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, capabilityRevision: base.capabilityRevision + 1 },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_capability_stale" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, operation: "transfers.create" as PayswapExecutionBindingRefs["operation"] },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_operation_mismatch" });
  });

  it("rejects a changed amount/currency and a foreign beneficiary", () => {
    const fixture = authorityFixture();
    const base = refsFromAuthority(fixture);
    if (base.subjectMoney === null) throw new Error("fixture leg carries no amount");
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, subjectMoney: { value: "31.00", currency: base.subjectMoney.currency } },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_amount_mismatch" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, subjectMoney: { value: base.subjectMoney.value, currency: "CAD" } },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_amount_mismatch" });
    if (base.beneficiaryId !== null) {
      expect(
        verifyPayswapDecisionBinding({
          decisionRecord: fixture.candidate,
          refs: { ...base, beneficiaryId: "recipient-elsewhere" },
          grantRecords: fixture.grantRecords,
          nowMs: NOW_MS,
        }),
      ).toMatchObject({ kind: "refused", code: "binding_beneficiary_mismatch" });
    }
  });

  it("rejects a foreign grant identity and a non-tuple idempotency key", () => {
    const fixture = authorityFixture();
    const base = refsFromAuthority(fixture);
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, authorizationId: "auth-from-another-tuple" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_grant_mismatch" });
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: { ...base, idempotencyKey: "idem_recomputed_elsewhere_0000000000000" },
        grantRecords: fixture.grantRecords,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_idempotency_mismatch" });
    // 无任何 grant（消费后重放）= binding_grant_missing。
    expect(
      verifyPayswapDecisionBinding({
        decisionRecord: fixture.candidate,
        refs: base,
        grantRecords: [],
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ kind: "refused", code: "binding_grant_missing" });
  });

  it("assembles the saga input from the authoritative record (attemptedIntent is never caller-supplied)", () => {
    const fixture = authorityFixture();
    const refs = refsFromAuthority(fixture);
    const bound = verifyPayswapDecisionBinding({
      decisionRecord: fixture.candidate,
      refs,
      grantRecords: fixture.grantRecords,
      nowMs: NOW_MS,
    });
    expect(bound.kind).toBe("bound");
    if (bound.kind !== "bound") return;
    const sagaInput = buildPayswapExecutionAttemptInput({
      decisionRecord: fixture.candidate,
      refs,
      now: NOW,
      evidence: [{ evidenceRef: "ev-binding", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
      workspaceId: WORKSPACE,
      operationId: "op-p8d-binding",
    });
    expect(sagaInput.attemptedIntent).toEqual({ intentId: refs.intentId, intentRevision: refs.intentRevision });
    expect(sagaInput.decisionRecord.settlementRoute?.routeId).toBe(refs.routeId);
    expect(sagaInput.operationId).toBe("op-p8d-binding");
  });
});
