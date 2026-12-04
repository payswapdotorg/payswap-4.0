/**
 * PaySwap P7 wave B —— 单一 host 侧执行权威与执行资格门（fail-closed）的法则证明
 * （formal handoff §7 stage 7；shared CONTRACT「P7 wave B」；kickoff plan P7-B）。
 *
 * 被测法则：
 * 1. **固定序前置链**：evidence → decision → consent → grants → legs；typed 拒绝
 *    码闭集 execution_evidence_missing / _decision_missing / _consent_outstanding /
 *    _grant_missing（携带 P1.7 reason）／_leg_ineligible；只报首个失守阶段
 *    （阶段非蕴含：前一阶段失守绝不暗示后一阶段已裁决）。
 * 2. **各阶段自行复导绿**：永不信任 candidate.state（发现侧摘要）；state 陈旧
 *    而事实全绿 → 照常走完链条。
 * 3. **grants 阶段为非消费前置**：只读 ledger.records() 推导
 *    no_grant / grant_expired / grant_consumed / tuple_deviation —— 消费仅在执行
 *    边界的 P1.7 authorizeOperation（P7-C）；gate 永不燃烧授权。
 * 4. **完整绿链 → typed execution_not_provisioned**：P7 无 provider-write 端口；
 *    live gate 由 operator 单独控制（§10）。
 * 5. **结构无外溢**：权威对象只暴露 evaluateExecution（无 execute/authorize 面）；
 *    机会面 executable:false 锁不被 gate 解锁。
 *
 * 全部经公开面驱动：发现（discoverPayswapOpportunities）→ 路由裁决
 * （evaluatePayswapRoutes）→ 授权铸造（assemblePayswapIntentGrantMint + 配对
 * minter → ledger）→ 执行权威（createPayswapExecutionAuthority）。
 */

import { describe, expect, it } from "vitest";
import {
  assemblePayswapIntentGrantMint,
  createPayswapExecutionAuthority,
  discoverPayswapOpportunities,
  evaluatePayswapRoutes,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
  type PayswapRouteVerdict,
} from "@zcode/services/node";
import {
  createPayswapGrantLedger,
  payswapTupleDigest,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";

const NOW = "2026-12-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p7b";

function eligibleAnswer(eligible = true): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible,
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
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p7b", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(recipientId: string, railClass: "card" | "bank" | "psp_internal" = "card") {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: railClass } }],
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

function obligation(
  intent: ReturnType<typeof sendIntent>,
  baselineCost: string,
  recipientRail: "card" | "bank" | "psp_internal" = "card",
) {
  return {
    intent,
    senderRecord: senderRecord(intent.sender.connectionId),
    recipientEvidence: recipientEvidence(intent.recipient.recipientId, recipientRail),
    baseline: { routeId: `direct:${intent.intentId}`, totalIncrementalCost: baselineCost },
  };
}

function bridgeParticipant(participantId: string) {
  return {
    kind: "participant-capability" as const,
    participantId,
    financialRole: "rail_bridge" as const,
    verifiedCapability: {
      evidenceRef: `ev-${participantId}`,
      source: "participant-account-evidence" as const,
      verifiedAt: NOW,
    },
    authority: { scope: "route-legs" as const },
    availability: { status: "available" as const, evidenceRef: `ev-${participantId}-avail`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

/** engineInput（与 V4/V5 电池同款 obligation 契约）。 */
function engineInput(
  obligations: Parameters<typeof discoverPayswapOpportunities>[0]["obligations"],
  overrides: Record<string, unknown> = {},
) {
  return {
    obligations,
    offers: [],
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
    ...overrides,
  };
}

/** 不等额对手对（survivor 100 / offset 40，净 60.00；双 card → 纯 netting）。 */
function nettingPair() {
  return [
    obligation(sendIntent({ intentId: "p7b-a", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p7b-b", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00"),
  ];
}

/** 需要桥接方的对手对（接收方只接受 psp_internal）→ 桥接行 consentSatisfied false。 */
function assistedPair() {
  return [
    obligation(sendIntent({ intentId: "p7b-a", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00", "psp_internal"),
    obligation(sendIntent({ intentId: "p7b-b", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00", "psp_internal"),
  ];
}

function discoverNettingCandidate(): PayswapOpportunityCandidate {
  const outcome = discoverPayswapOpportunities(engineInput(nettingPair()));
  expect(outcome.kind).toBe("discovered");
  if (outcome.kind !== "discovered") throw new Error("discovery refused");
  const candidate = outcome.opportunities.find((o) => o.kind === "bilateral_netting");
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no bilateral_netting candidate");
  return candidate;
}

function discoverAssistedCandidateWithoutOffer(): PayswapOpportunityCandidate {
  const outcome = discoverPayswapOpportunities(
    engineInput(assistedPair(), { participants: [bridgeParticipant("bridge-p7b")] }),
  );
  expect(outcome.kind).toBe("discovered");
  if (outcome.kind !== "discovered") throw new Error("discovery refused");
  const candidate = outcome.opportunities.find((o) => o.kind === "participant_assisted");
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no participant_assisted candidate");
  return candidate;
}

/** 与生产同一裁决面：对结算路由逐腿注入 eligible 答案。 */
function routeVerdictFor(candidate: PayswapOpportunityCandidate, legEligible = true): PayswapRouteVerdict {
  const route = candidate.settlementRoute;
  expect(route).not.toBeNull();
  if (route === null) throw new Error("no settlement route");
  const evaluation = evaluatePayswapRoutes({
    candidates: [route],
    offers: [],
    eligibilityAnswers: route.legs.map((leg) => ({ legId: leg.legId, answer: eligibleAnswer(legEligible) })),
    now: NOW,
  });
  const verdict = evaluation.verdicts.find((v) => v.routeId === route.routeId);
  expect(verdict).toBeDefined();
  if (verdict === undefined) throw new Error("no verdict for settlement route");
  return verdict;
}

/** 经 P7-A 装配面 + 配对 minter 铸造 payer 的净结算 grant（生产同一铸造路径）。 */
function appendGrant(
  ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"],
  minter: ReturnType<typeof createPayswapGrantLedger>["minter"],
  candidate: PayswapOpportunityCandidate,
  overrides: { factsDigest?: string; expiresAt?: number } = {},
): ReturnType<typeof ledger.appendApprovedGrant> {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const payerLegs = route.legs.filter(
    (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === "p-1",
  );
  expect(payerLegs.length).toBeGreaterThan(0);
  const payerObligation = candidate.obligations.find((o) => o.payerPartyKey === "p-1");
  expect(payerObligation).toBeDefined();
  if (payerObligation === undefined) throw new Error("no obligation for payer p-1");
  const partyRow = candidate.partyOutcomes.find((p) => p.partyKey === "p-1");
  expect(partyRow).toBeDefined();
  if (partyRow === undefined) throw new Error("no party outcome for p-1");
  const assembled = assemblePayswapIntentGrantMint({
    intentBinding: {
      intentId: payerObligation.intentId,
      intentRevision: payerObligation.intentRevision,
      factsDigest: overrides.factsDigest ?? payerObligation.factsDigest,
    },
    principal: "p-1",
    source: { connectionId: "p-1:conn-1", accountId: "p-1:acct-1" },
    recipient: { recipientId: "p-2", evidenceRef: "ev-p-2" },
    amount: { value: partyRow.netSettlementOutflow.value, currency: partyRow.netSettlementOutflow.currency },
    purpose: "family_support",
    legs: payerLegs.map((leg) => ({
      legId: leg.legId,
      provider: "stripe",
      recipientId: leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : "unknown-payee",
      amount: leg.amount.value,
      currency: leg.amount.currency,
    })),
    fees: { maxTotalFees: "1.00" },
    workspaceId: WORKSPACE,
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 3_600_000,
  });
  expect(assembled.kind).toBe("assembled");
  if (assembled.kind !== "assembled") throw new Error(`assembly refused: ${assembled.code}`);
  if (overrides.expiresAt !== undefined) {
    const tuple = { ...assembled.mint.tuple, expiresAt: overrides.expiresAt };
    return ledger.appendApprovedGrant(
      minter.mintApprovedGrant({
        tuple,
        tupleDigest: payswapTupleDigest(tuple),
        principal: "p-1",
        workspaceId: WORKSPACE,
        issuedAt: NOW_MS,
      }),
    );
  }
  return ledger.appendApprovedGrant(minter.mintApprovedGrant(assembled.mint));
}

/** 全绿基线输入（各 fault 行在其上做单一变异 —— 阶段非蕴含的可归因性）。 */
function greenAuthorityInput(candidate: PayswapOpportunityCandidate, verdict: PayswapRouteVerdict) {
  return {
    now: NOW,
    attemptedIntent: { intentId: "p7b-a", intentRevision: 1 },
    decisionRecord: candidate,
    evidence: [{ evidenceRef: "ev-p-2", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
    routeVerdict: verdict,
  };
}

describe("P7 wave B — the single host-owned execution authority and the execution-eligibility gate", () => {
  it("B1: a fully green chain answers typed execution_not_provisioned with all five stages passed", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toEqual({
      kind: "execution_not_provisioned",
      code: "execution_not_provisioned",
      stagesPassed: ["evidence", "decision", "consent", "grants", "legs"],
    });
  });

  it("B2: missing evidence refuses first (execution_evidence_missing) even with grants also absent — stage non-implication", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      ...greenAuthorityInput(candidate, verdict),
      evidence: [],
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_evidence_missing",
      stage: "evidence",
      detail: { disposition: "absent" },
    });
  });

  it("B3: stale evidence is fail-closed as execution_evidence_missing with disposition stale", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      ...greenAuthorityInput(candidate, verdict),
      evidence: [{ evidenceRef: "ev-p-2", verifiedAt: "2026-12-02T10:00:00.000Z", freshnessBoundMs: 3_600_000 }],
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_evidence_missing",
      stage: "evidence",
      detail: { disposition: "stale" },
    });
  });

  it("B4: an attempted intent revision the decision record does not cover refuses execution_decision_missing", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      ...greenAuthorityInput(candidate, verdict),
      attemptedIntent: { intentId: "p7b-a", intentRevision: 2 },
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_decision_missing",
      stage: "decision",
      detail: { intentId: "p7b-a", intentRevision: 2 },
    });
  });

  it("B5: a foreign intent is not covered by the decision record (execution_decision_missing)", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      ...greenAuthorityInput(candidate, verdict),
      attemptedIntent: { intentId: "p7b-unknown", intentRevision: 1 },
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_decision_missing",
      stage: "decision",
    });
  });

  it("B6: an outstanding participant consent refuses execution_consent_outstanding naming the party", () => {
    const candidate = discoverAssistedCandidateWithoutOffer();
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      now: NOW,
      attemptedIntent: { intentId: "p7b-a", intentRevision: 1 },
      decisionRecord: candidate,
      evidence: [{ evidenceRef: "ev-p-2", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
      routeVerdict: undefined,
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_consent_outstanding",
      stage: "consent",
      detail: { partyKey: "bridge-p7b" },
    });
  });

  it("B7: no grants in the ledger refuses execution_grant_missing carrying the P1.7 reason no_grant", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "no_grant", payerPartyKey: "p-1", intentId: "p7b-a" },
    });
  });

  it("B8: a consumed grant refuses execution_grant_missing with reason grant_consumed (consumption happened at the seam, not via the gate)", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const record = appendGrant(handle.ledger, handle.minter, candidate);
    const consume = handle.ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: record.tuple,
      invocationContext: "interactive_default",
      operationId: "op-p7b-consume",
    });
    expect(consume.status).toBe("authorized");
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "grant_consumed" },
    });
  });

  it("B9: an expired grant refuses execution_grant_missing with reason grant_expired", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate, { expiresAt: NOW_MS - 1 });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "grant_expired" },
    });
  });

  it("B10: a grant bound to a different facts snapshot refuses execution_grant_missing with reason tuple_deviation", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate, { factsDigest: "digest-wrong-p7b" });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "tuple_deviation" },
    });
  });

  it("B11: an ineligible settlement leg refuses execution_leg_ineligible naming the leg", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate, false);
    expect(verdict.legs.some((l) => l.eligibility !== "eligible")).toBe(true);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_leg_ineligible",
      stage: "legs",
    });
    if (outcome.kind !== "refused") return;
    const detail = outcome.detail as { legId?: string };
    expect(typeof detail.legId).toBe("string");
  });

  it("B12: a missing route verdict refuses execution_leg_ineligible (fail-closed absence)", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution({
      ...greenAuthorityInput(candidate, verdict),
      routeVerdict: undefined,
    });
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_leg_ineligible",
      stage: "legs",
    });
  });

  it("B13: the gate re-derives green per stage and never trusts the discovery state field", () => {
    const candidate = discoverNettingCandidate();
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const staleStateCandidate: PayswapOpportunityCandidate = {
      ...candidate,
      state: "awaiting_participant_consent",
    };
    const outcome = authority.evaluateExecution(greenAuthorityInput(staleStateCandidate, verdict));
    expect(outcome).toMatchObject({ kind: "execution_not_provisioned" });
  });

  it("B14: the discovery-side executable:false lock stands — the gate unlocks nothing and no executed kind exists", () => {
    const candidate = discoverNettingCandidate();
    expect(candidate.executable).toBe(false);
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrant(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const outcome = authority.evaluateExecution(greenAuthorityInput(candidate, verdict));
    expect(outcome.kind).toBe("execution_not_provisioned");
  });

  it("B15: structural no-spillover — the authority object exposes exactly the gate (no execute/authorize face)", () => {
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    expect(Object.keys(authority).sort()).toEqual(["evaluateExecution"]);
  });
});
