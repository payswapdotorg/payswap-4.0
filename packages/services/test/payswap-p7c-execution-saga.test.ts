/**
 * PaySwap P7 wave C —— 协调执行引擎（saga，host 拥有的假 provider 端口）的法则证明
 * （formal handoff §7 stage 8；shared CONTRACT「P7 wave C」；kickoff plan P7-C）。
 *
 * 被测法则：
 * 1. **saga 先消费 P7-B 资格门**：gate refused → 原样透传（端口零触达、零消费）；
 *    execution_not_provisioned（链全绿）是唯一执行放行信号。
 * 2. **顺序法则**：拓扑（dependsOn）+ legId 确定性并列；依赖环 → typed 拒绝。
 * 3. **授权 law**：每 payer 在其首腿提交前才 authorizeOperation（懒惰、原子消费、
 *    恰好一次）—— 未尝试腿的 grant 永不提前燃烧；幂等键取自该 grant tuple 的
 *    route.legs（绝不重算）；提交携带 authorizationId —— 一用户的 grant 永不提交
 *    另一方的腿。
 * 4. **重试 = 同键**：端口按 idempotencyKey 去重 —— 同键重复提交可观察为同键、
 *    同一后果，绝非第二次资金效果；执行后再 run → gate 在 grants 阶段拒绝
 *    （grant_consumed）。
 * 5. **部分失败 halt**：失败/未知腿的传递依赖腿永不尝试；独立腿继续；已完成腿
 *    永不回滚（no blind rollback）；unknown ≠ failed（保持 unknown 待 P7-D
 *    read-back）；typed halt 报告 completed/failed/unknown/notAttempted
 *    （+ grantRefusal）。
 * 6. **无 grant 的 participant payer fail-closed**：halt 在其首腿前，义务 payer
 *    的腿照常执行（C13）。
 *
 * 全部经公开面驱动：发现（discoverPayswapOpportunities 三方环）→ 路由裁决
 * （evaluatePayswapRoutes）→ 授权铸造（assemblePayswapIntentGrantMint + 配对
 * minter → ledger）→ 资格门（createPayswapExecutionAuthority）→ saga
 * （createPayswapExecutionSaga + 内存假端口）。假端口 double 定义在本电池内。
 * executeRoute 是 Promise 面 —— 各行 await（GREEN 接口定型；断言与 RED 一致）。
 */

import { describe, expect, it } from "vitest";
import {
  assemblePayswapIntentGrantMint,
  createPayswapExecutionAuthority,
  createPayswapExecutionEvidenceLedger,
  createPayswapExecutionSaga,
  discoverPayswapOpportunities,
  evaluatePayswapRoutes,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
  type PayswapExecutionEvidenceLedger,
  type PayswapExecutionLegOutcome,
  type PayswapExecutionLegPort,
  type PayswapExecutionLegSubmission,
  type PayswapRouteVerdict,
} from "@zcode/services/node";
import {
  createPayswapGrantLedger,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";

const NOW = "2026-12-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p7c";
const OPERATION_ID = "op-p7c-1";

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
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p7c", hasCapabilityEvidence: true },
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

/** 三方有向环（50/40/30，min 30 → 两条 residual 腿：p-1 20、p-2 10；p-3 全抵消）。 */
function cycleTrio() {
  return [
    obligation(sendIntent({ intentId: "p7c-a", principalId: "p-1", recipientId: "p-2", value: "50.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p7c-b", principalId: "p-2", recipientId: "p-3", value: "40.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p7c-c", principalId: "p-3", recipientId: "p-1", value: "30.00" }), "5.00"),
  ];
}

function discoverCycleCandidate(): PayswapOpportunityCandidate {
  const outcome = discoverPayswapOpportunities({
    obligations: cycleTrio(),
    offers: [],
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
  });
  expect(outcome.kind).toBe("discovered");
  if (outcome.kind !== "discovered") throw new Error("discovery refused");
  const candidate = outcome.opportunities.find((o) => o.kind === "cycle_clearing");
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no cycle_clearing candidate");
  expect(candidate.settlementMode).toBe("route_legs");
  expect(candidate.settlementRoute).not.toBeNull();
  expect(candidate.settlementRoute?.legs.length).toBe(2);
  return candidate;
}

function routeVerdictFor(candidate: PayswapOpportunityCandidate): PayswapRouteVerdict {
  const route = candidate.settlementRoute;
  expect(route).not.toBeNull();
  if (route === null) throw new Error("no settlement route");
  const evaluation = evaluatePayswapRoutes({
    candidates: [route],
    offers: [],
    eligibilityAnswers: route.legs.map((leg) => ({ legId: leg.legId, answer: eligibleAnswer() })),
    now: NOW,
  });
  const verdict = evaluation.verdicts.find((v) => v.routeId === route.routeId);
  expect(verdict).toBeDefined();
  if (verdict === undefined) throw new Error("no verdict for settlement route");
  expect(verdict.feasible).toBe(true);
  return verdict;
}

/** 经 P7-A 装配面 + 配对 minter 为每个 route payer 铸造其净结算 grant。 */
function appendGrantsForRoutePayers(
  ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"],
  minter: ReturnType<typeof createPayswapGrantLedger>["minter"],
  candidate: PayswapOpportunityCandidate,
): Map<string, ReturnType<typeof ledger.appendApprovedGrant>> {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const records = new Map<string, ReturnType<typeof ledger.appendApprovedGrant>>();
  for (const payerPrincipalId of ["p-1", "p-2", "p-3"]) {
    const payerLegs = route.legs.filter(
      (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === payerPrincipalId,
    );
    if (payerLegs.length === 0) continue;
    const payerObligation = candidate.obligations.find((o) => o.payerPartyKey === payerPrincipalId);
    expect(payerObligation).toBeDefined();
    if (payerObligation === undefined) throw new Error(`no obligation for payer ${payerPrincipalId}`);
    const partyRow = candidate.partyOutcomes.find((p) => p.partyKey === payerPrincipalId);
    expect(partyRow).toBeDefined();
    if (partyRow === undefined) throw new Error(`no party outcome for ${payerPrincipalId}`);
    const firstLeg = payerLegs[0]!;
    const payeeRecipientId =
      firstLeg.payee.kind === "verified-recipient" ? firstLeg.payee.recipientId : `unknown-${payerPrincipalId}`;
    const assembled = assemblePayswapIntentGrantMint({
      intentBinding: {
        intentId: payerObligation.intentId,
        intentRevision: payerObligation.intentRevision,
        factsDigest: payerObligation.factsDigest,
      },
      principal: payerPrincipalId,
      source: { connectionId: `${payerPrincipalId}:conn-1`, accountId: `${payerPrincipalId}:acct-1` },
      recipient: { recipientId: payeeRecipientId, evidenceRef: `ev-${payeeRecipientId}` },
      amount: { value: partyRow.netSettlementOutflow.value, currency: partyRow.netSettlementOutflow.currency },
      purpose: "family_support",
      legs: payerLegs.map((leg) => ({
        legId: leg.legId,
        provider: "stripe",
        recipientId: leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : `unknown-${payerPrincipalId}`,
        amount: leg.amount.value,
        currency: leg.amount.currency,
      })),
      fees: { maxTotalFees: "1.00" },
      workspaceId: WORKSPACE,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 3_600_000,
    });
    expect(assembled.kind).toBe("assembled");
    if (assembled.kind !== "assembled") throw new Error(`assembly refused for ${payerPrincipalId}: ${assembled.code}`);
    records.set(payerPrincipalId, ledger.appendApprovedGrant(minter.mintApprovedGrant(assembled.mint)));
  }
  return records;
}

/** 内存假端口（provider 侧按 idempotencyKey 去重 —— 同键同后果，无第二次资金效果）。 */
function createInMemoryExecutionLegPort(
  program?: (legId: string) => "submitted" | "failed" | "unknown",
): { readonly port: PayswapExecutionLegPort; readonly submissions: PayswapExecutionLegSubmission[] } {
  const submissions: PayswapExecutionLegSubmission[] = [];
  const outcomesByKey = new Map<string, PayswapExecutionLegOutcome>();
  const port: PayswapExecutionLegPort = {
    submitLeg: async (submission) => {
      const existing = outcomesByKey.get(submission.idempotencyKey);
      if (existing !== undefined) return existing;
      const kind = program?.(submission.legId) ?? "submitted";
      const outcome: PayswapExecutionLegOutcome =
        kind === "submitted"
          ? { kind: "submitted", providerRef: `prov-${submission.legId}` }
          : kind === "failed"
            ? { kind: "failed", reason: "provider-declined" }
            : { kind: "unknown", note: "provider-timeout" };
      outcomesByKey.set(submission.idempotencyKey, outcome);
      submissions.push({ ...submission });
      return outcome;
    },
  };
  return { port, submissions };
}

function sagaInput(candidate: PayswapOpportunityCandidate, verdict: PayswapRouteVerdict) {
  return {
    now: NOW,
    attemptedIntent: { intentId: "p7c-a", intentRevision: 1 },
    decisionRecord: candidate,
    evidence: [{ evidenceRef: "ev-p-2", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
    routeVerdict: verdict,
    operationId: OPERATION_ID,
  };
}

/** 拓扑变异：leg-2 依赖 leg-1（引擎产出的 direct 腿本是独立的 —— 仅 fixture 层变异）。 */
function withDependentSecondLeg(candidate: PayswapOpportunityCandidate): PayswapOpportunityCandidate {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const [leg1, leg2] = route.legs;
  if (leg1 === undefined || leg2 === undefined) throw new Error("expected two legs");
  return {
    ...candidate,
    settlementRoute: {
      ...route,
      legs: [leg1, { ...leg2, dependsOn: [leg1.legId] }],
    },
  };
}

function freshFixture(program?: (legId: string) => "submitted" | "failed" | "unknown") {
  const candidate = discoverCycleCandidate();
  const verdict = routeVerdictFor(candidate);
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const grantRecords = appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
  const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
  const { port, submissions } = createInMemoryExecutionLegPort(program);
  const evidence = createPayswapExecutionEvidenceLedger();
  const saga = createPayswapExecutionSaga({ authority, ledger: handle.ledger, port, evidence });
  return { candidate, verdict, handle, grantRecords, authority, port, submissions, evidence, saga };
}

type EvidenceFailureBehavior =
  | "ok"
  | "reject-authorization-consumed"
  | "reject-leg-submitted"
  | "reject-leg-outcome"
  | "throw-on-append"
  | "malformed-append";

/** P8-D2 控制面：指定 kind 的 append 拒绝/抛错/畸形返回，其余照常入账。 */
function createControlledEvidenceLedger(behavior: EvidenceFailureBehavior): PayswapExecutionEvidenceLedger {
  const inner = createPayswapExecutionEvidenceLedger();
  return {
    append: (input) => {
      if (behavior === "throw-on-append") throw new Error("evidence store unavailable");
      if (behavior === "malformed-append") return { status: "appended" } as never;
      if (behavior.startsWith("reject-") && behavior.slice("reject-".length) === input.kind) {
        return { status: "refused", code: "evidence_anchor_missing" };
      }
      return inner.append(input);
    },
    records: () => inner.records(),
  };
}

function freshFixtureWithEvidence(behavior: EvidenceFailureBehavior) {
  const candidate = discoverCycleCandidate();
  const verdict = routeVerdictFor(candidate);
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const grantRecords = appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
  const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
  const { port, submissions } = createInMemoryExecutionLegPort();
  const evidence = createControlledEvidenceLedger(behavior);
  const saga = createPayswapExecutionSaga({ authority, ledger: handle.ledger, port, evidence });
  return { candidate, verdict, handle, grantRecords, authority, port, submissions, evidence, saga };
}

/** saga 的确定性执行序 = legId 升序（与执行器排序法则同式）。 */
function orderedRouteLegs(candidate: PayswapOpportunityCandidate) {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  return [...route.legs].sort((a, b) => (a.legId < b.legId ? -1 : a.legId > b.legId ? 1 : 0));
}

function payerOfRouteLeg(leg: ReturnType<typeof orderedRouteLegs>[number]): string {
  if (leg.payer.kind === "connected-account") return leg.payer.principalId;
  if (leg.payer.kind === "participant-capability") return leg.payer.participantId;
  throw new Error("unexpected payer kind");
}

describe("P7 wave C — the coordinated execution saga over a host-owned fake provider port", () => {
  it("C1: a fully green chain executes ordered legs with tuple-carried keys and per-payer authorization", async () => {
    const fx = freshFixture();
    // 资格门本体在同一输入下保持 execution_not_provisioned（gate 闭集永无 executed 形态）。
    expect(fx.authority.evaluateExecution(sagaInput(fx.candidate, fx.verdict))).toMatchObject({
      kind: "execution_not_provisioned",
    });
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("executed");
    if (outcome.kind !== "executed") return;
    expect(outcome.legs.length).toBe(2);
    const submittedLegIds = fx.submissions.map((s) => s.legId);
    expect(submittedLegIds).toEqual([...submittedLegIds].sort());
    for (const record of outcome.legs) {
      const payerRecord = fx.grantRecords.get(record.payerPrincipalId);
      expect(payerRecord).toBeDefined();
      if (payerRecord === undefined) return;
      const tupleLeg = payerRecord.tuple.route.legs.find((l) => l.legId === record.legId);
      expect(tupleLeg).toBeDefined();
      expect(record.idempotencyKey).toBe(tupleLeg?.idempotencyKey);
      expect(record.authorizationId).toBe(payerRecord.authorizationId);
    }
  });

  it("C2: authorization is atomic and exactly-once per payer — grants consumed by the operation, zero ledger refusals", async () => {
    const fx = freshFixture();
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("executed");
    for (const [, record] of fx.grantRecords) {
      expect(record.consumedAt).toBeDefined();
      expect(record.consumedByOperationId).toBe(OPERATION_ID);
    }
    expect(fx.handle.ledger.refusalAudit().length).toBe(0);
  });

  it("C3: retry = same key — a second run is refused at the grants stage and the port sees no second financial effect", async () => {
    const fx = freshFixture();
    const first = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(first.kind).toBe("executed");
    const submissionsAfterFirst = fx.submissions.length;
    const second = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(second).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "grant_consumed" },
    });
    expect(fx.submissions.length).toBe(submissionsAfterFirst);
    // 端口侧去重：同键重复提交返回同一后果，提交记录不增。
    const leg1 = fx.submissions[0]!;
    const replay = await fx.port.submitLeg(leg1);
    expect(replay.kind).toBe("submitted");
    expect(fx.submissions.length).toBe(submissionsAfterFirst);
  });

  it("C4: a failed leg halts its transitive dependents — they are never attempted and their grants are never burned", async () => {
    const candidate = withDependentSecondLeg(discoverCycleCandidate());
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const grantRecords = appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const { port, submissions } = createInMemoryExecutionLegPort((legId) => (legId.endsWith(":leg-1") ? "failed" : "submitted"));
    const saga = createPayswapExecutionSaga({
      authority,
      ledger: handle.ledger,
      port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(candidate, verdict));
    expect(outcome).toMatchObject({ kind: "halted" });
    if (outcome.kind !== "halted") return;
    expect(outcome.failed.map((l) => l.legId)).toEqual([verdict.legs[0]!.legId]);
    expect(outcome.notAttempted).toEqual([verdict.legs[1]!.legId]);
    expect(outcome.completed).toEqual([]);
    // p-1 的 grant 被其失败尝试消费；p-2 的 grant 未被触碰（未尝试）。
    const p1 = grantRecords.get("p-1")!;
    const p2 = grantRecords.get("p-2")!;
    expect(p1.consumedAt).toBeDefined();
    expect(p2.consumedAt).toBeUndefined();
    expect(submissions.length).toBe(1);
  });

  it("C5: an unknown leg halts like a failure, stays unknown (never retried), and bars dependents", async () => {
    const candidate = withDependentSecondLeg(discoverCycleCandidate());
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const grantRecords = appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const { port, submissions } = createInMemoryExecutionLegPort((legId) => (legId.endsWith(":leg-1") ? "unknown" : "submitted"));
    const saga = createPayswapExecutionSaga({
      authority,
      ledger: handle.ledger,
      port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(candidate, verdict));
    expect(outcome).toMatchObject({ kind: "halted" });
    if (outcome.kind !== "halted") return;
    expect(outcome.unknown.map((l) => l.legId)).toEqual([verdict.legs[0]!.legId]);
    expect(outcome.notAttempted).toEqual([verdict.legs[1]!.legId]);
    expect(submissions.filter((s) => s.legId === verdict.legs[0]!.legId).length).toBe(1);
    expect(grantRecords.get("p-2")!.consumedAt).toBeUndefined();
  });

  it("C6: independent legs continue after a failure — no blind rollback of completed legs", async () => {
    const fx = freshFixture((legId) => (legId.endsWith(":leg-1") ? "failed" : "submitted"));
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({ kind: "halted" });
    if (outcome.kind !== "halted") return;
    expect(outcome.failed.map((l) => l.legId)).toEqual([fx.verdict.legs[0]!.legId]);
    expect(outcome.completed.map((l) => l.legId)).toEqual([fx.verdict.legs[1]!.legId]);
    expect(outcome.notAttempted).toEqual([]);
    expect(fx.submissions.length).toBe(2);
  });

  it("C7: every submission carries its own payer's authorizationId — one user's grant never submits another party's leg", async () => {
    const fx = freshFixture();
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("executed");
    const p1 = fx.grantRecords.get("p-1")!;
    const p2 = fx.grantRecords.get("p-2")!;
    expect(p1.authorizationId).not.toBe(p2.authorizationId);
    for (const submission of fx.submissions) {
      const own = submission.payerPrincipalId === "p-1" ? p1 : p2;
      expect(submission.authorizationId).toBe(own.authorizationId);
    }
  });

  it("C8: a saga-time grant refusal halts before any submission — the port is never touched without authorization", async () => {
    const fx = freshFixture();
    const p2 = fx.grantRecords.get("p-2")!;
    const consume = fx.handle.ledger.authorizeOperation({
      authorizationId: p2.authorizationId,
      presentedTuple: p2.tuple,
      invocationContext: "interactive_default",
      operationId: "op-p7c-pre-consume",
    });
    expect(consume.status).toBe("authorized");
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_grant_missing",
      stage: "grants",
      detail: { reason: "grant_consumed" },
    });
    expect(fx.submissions.length).toBe(0);
  });

  it("C9: ordering is deterministic — the same fixture yields the same submission order", async () => {
    const first = freshFixture();
    const second = freshFixture();
    const firstOutcome = await first.saga.executeRoute(sagaInput(first.candidate, first.verdict));
    const secondOutcome = await second.saga.executeRoute(sagaInput(second.candidate, second.verdict));
    expect(firstOutcome.kind).toBe("executed");
    expect(secondOutcome.kind).toBe("executed");
    expect(first.submissions.map((s) => s.legId)).toEqual(second.submissions.map((s) => s.legId));
  });

  it("C11: the halt report is exactly the four buckets (grantRefusal only when a grant refused)", async () => {
    const fx = freshFixture((legId) => (legId.endsWith(":leg-1") ? "failed" : "submitted"));
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("halted");
    expect(Object.keys(outcome).sort()).toEqual(["completed", "failed", "kind", "notAttempted", "unknown"]);
  });

  it("C12: a dependency cycle in the settlement route is a typed refusal, never an execution attempt", async () => {
    const candidate = discoverCycleCandidate();
    const route = candidate.settlementRoute;
    if (route === null) throw new Error("no settlement route");
    const [leg1, leg2] = route.legs;
    if (leg1 === undefined || leg2 === undefined) throw new Error("expected two legs");
    const cyclic: PayswapOpportunityCandidate = {
      ...candidate,
      settlementRoute: {
        ...route,
        legs: [{ ...leg1, dependsOn: [leg2.legId] }, { ...leg2, dependsOn: [leg1.legId] }],
      },
    };
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrantsForRoutePayers(handle.ledger, handle.minter, cyclic);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const { port, submissions } = createInMemoryExecutionLegPort();
    const saga = createPayswapExecutionSaga({
      authority,
      ledger: handle.ledger,
      port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(cyclic, verdict));
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "execution_leg_ineligible",
      stage: "legs",
      detail: { note: "dependency_cycle" },
    });
    expect(submissions.length).toBe(0);
  });

  it("C13: a participant-kind payer is fail-closed without their own grant — halt before their leg, obligation legs still run", async () => {
    const candidate = discoverCycleCandidate();
    const route = candidate.settlementRoute;
    if (route === null) throw new Error("no settlement route");
    const [leg1, leg2] = route.legs;
    if (leg1 === undefined || leg2 === undefined) throw new Error("expected two legs");
    const participantPayerCandidate: PayswapOpportunityCandidate = {
      ...candidate,
      settlementRoute: { ...route, legs: [leg1, { ...leg2, payer: bridgeParticipant("bridge-p7c") }] },
    };
    const verdict = routeVerdictFor(candidate);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrantsForRoutePayers(handle.ledger, handle.minter, participantPayerCandidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const { port, submissions } = createInMemoryExecutionLegPort();
    const saga = createPayswapExecutionSaga({
      authority,
      ledger: handle.ledger,
      port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(participantPayerCandidate, verdict));
    expect(outcome).toMatchObject({ kind: "halted" });
    if (outcome.kind !== "halted") return;
    expect(outcome.grantRefusal).toMatchObject({ payerPartyKey: "bridge-p7c", reason: "no_grant" });
    expect(outcome.notAttempted).toEqual([leg2.legId]);
    expect(outcome.completed.map((l) => l.legId)).toEqual([leg1.legId]);
    expect(submissions.length).toBe(1);
  });
});

/**
 * P8 wave D2 —— 执行证据强制与恢复态（shared CONTRACT「P8 wave D2」）：
 * 构造必带账本；三处 append 结果逐次检查；提交前失败零 provider 触达；结局后
 * 失败保留 provider 事实但绝不 executed；证据缺口 = 全面停止 + recoveryRequired。
 */
describe("P8 wave D2 — execution evidence is mandatory and every append is load-bearing", () => {
  it("E1: construction without an evidence ledger is refused — no silent execution path", () => {
    const candidate = discoverCycleCandidate();
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
    const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
    const { port } = createInMemoryExecutionLegPort();
    expect(() => createPayswapExecutionSaga({ authority, ledger: handle.ledger, port } as never)).toThrow(
      /evidence/i,
    );
  });

  it("E2: an authorization-consumed append refusal after grant consumption halts before any provider touch — the grant stays consumed and recovery is required", async () => {
    const fx = freshFixtureWithEvidence("reject-authorization-consumed");
    const [firstLeg] = orderedRouteLegs(fx.candidate);
    if (firstLeg === undefined) throw new Error("expected ordered legs");
    const firstPayer = payerOfRouteLeg(firstLeg);
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "halted",
      completed: [],
      failed: [],
      unknown: [],
      evidenceFailure: {
        stage: "authorization-consumed",
        code: "evidence_anchor_missing",
        operationId: OPERATION_ID,
        payerPartyKey: firstPayer,
        recoveryRequired: true,
      },
    });
    if (outcome.kind !== "halted") return;
    expect(outcome.evidenceFailure?.authorizationId).toBe(fx.grantRecords.get(firstPayer)!.authorizationId);
    expect([...outcome.notAttempted].sort()).toEqual(orderedRouteLegs(fx.candidate).map((leg) => leg.legId));
    expect(fx.submissions.length).toBe(0);
    // 授权已原子消费 —— 证据失败不回滚 grant；恢复依 evidenceFailure 锚点。
    expect(fx.grantRecords.get(firstPayer)!.consumedAt).toBeDefined();
    const untouchedPayer = fx.grantRecords.keys().find((payer) => payer !== firstPayer);
    if (untouchedPayer !== undefined) {
      expect(fx.grantRecords.get(untouchedPayer)!.consumedAt).toBeUndefined();
    }
  });

  it("E3: a leg-submitted append refusal is caught before the provider call — zero submissions, consume-only ledger, recovery required", async () => {
    const fx = freshFixtureWithEvidence("reject-leg-submitted");
    const [firstLeg, secondLeg] = orderedRouteLegs(fx.candidate);
    if (firstLeg === undefined || secondLeg === undefined) throw new Error("expected two ordered legs");
    const firstPayer = payerOfRouteLeg(firstLeg);
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "halted",
      completed: [],
      failed: [],
      unknown: [],
      evidenceFailure: {
        stage: "leg-submitted",
        code: "evidence_anchor_missing",
        operationId: OPERATION_ID,
        legId: firstLeg.legId,
        payerPartyKey: firstPayer,
        recoveryRequired: true,
      },
    });
    if (outcome.kind !== "halted") return;
    expect([...outcome.notAttempted].sort()).toEqual([firstLeg.legId, secondLeg.legId].sort());
    expect(fx.submissions.length).toBe(0);
    expect(fx.grantRecords.get(firstPayer)!.consumedAt).toBeDefined();
    expect(fx.evidence.records().map((record) => record.kind)).toEqual(["authorization-consumed"]);
  });

  it("E4: a leg-outcome append refusal preserves the provider fact but halts immediately — never executed, no further legs", async () => {
    const fx = freshFixtureWithEvidence("reject-leg-outcome");
    const [firstLeg, secondLeg] = orderedRouteLegs(fx.candidate);
    if (firstLeg === undefined || secondLeg === undefined) throw new Error("expected two ordered legs");
    const firstPayer = payerOfRouteLeg(firstLeg);
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "halted",
      evidenceFailure: {
        stage: "leg-outcome",
        code: "evidence_anchor_missing",
        operationId: OPERATION_ID,
        legId: firstLeg.legId,
        payerPartyKey: firstPayer,
        recoveryRequired: true,
      },
    });
    if (outcome.kind !== "halted") return;
    // provider 已返回 submitted —— 事实进 completed，但证据缺口禁止 executed。
    expect(outcome.completed.map((leg) => leg.legId)).toEqual([firstLeg.legId]);
    expect(outcome.failed).toEqual([]);
    expect(outcome.unknown).toEqual([]);
    expect(outcome.notAttempted).toEqual([secondLeg.legId]);
    expect(fx.submissions.map((submission) => submission.legId)).toEqual([firstLeg.legId]);
    expect(fx.evidence.records().map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
    ]);
  });

  it("E5: a throwing evidence append is a typed evidence failure, not an unhandled crash", async () => {
    const fx = freshFixtureWithEvidence("throw-on-append");
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "halted",
      evidenceFailure: {
        stage: "authorization-consumed",
        code: "evidence_append_failed",
        operationId: OPERATION_ID,
        recoveryRequired: true,
      },
    });
    expect(fx.submissions.length).toBe(0);
  });

  it("E6: a malformed append result (claimed appended without a record) is refused fail-closed", async () => {
    const fx = freshFixtureWithEvidence("malformed-append");
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome).toMatchObject({
      kind: "halted",
      evidenceFailure: {
        stage: "authorization-consumed",
        code: "evidence_append_failed",
        operationId: OPERATION_ID,
        recoveryRequired: true,
      },
    });
    expect(fx.submissions.length).toBe(0);
  });

  it("E7: a green run stays executed and the ledger carries the complete consume < submit < outcome chain", async () => {
    const fx = freshFixtureWithEvidence("ok");
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("executed");
    expect(outcome).not.toHaveProperty("evidenceFailure");
    const kinds = fx.evidence.records().map((record) => record.kind);
    expect(kinds.filter((kind) => kind === "authorization-consumed").length).toBe(2);
    expect(kinds.filter((kind) => kind === "leg-submitted").length).toBe(2);
    expect(kinds.filter((kind) => kind === "leg-outcome").length).toBe(2);
  });
});
