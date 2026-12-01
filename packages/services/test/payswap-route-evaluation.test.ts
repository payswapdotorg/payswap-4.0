/**
 * PaySwap P5 wave C1 —— 确定性 route evaluator 的法则证明（shared CONTRACT
 * 「P5 确定性 route evaluator」+ handoff §6 的裁决/排序/成本法则）。
 *
 * 被测法则：
 * 1. 完整性裁决：依赖环 / 悬挂依赖 / direct 形状 / 原意图不可变 / 货币一致 /
 *    offer 悬挂引用 —— 每候选独立 blocker（typed 码），不整体拒绝。
 * 2. eligibility 集成：每腿必须有引擎回答（缺席 → route_eligibility_missing）；
 *    refused/ineligible → 腿 blocker（引擎 refusal code 进 note）。
 * 3. 承诺态 = 事实字段（commitmentsOutstanding），不是 blocker。
 * 4. 成本法则：exact minor-unit 求和（legs + feeCeilings + compensation）。
 * 5. 排序法则：feasible 先 → total 升序 → 腿数升序 → routeId 字典序；
 *    direct 标 baseline。
 * 6. 空候选 = 空 verdicts（诚实空）。
 * 7. 无权威外溢（结构断言）。
 */

import { describe, expect, it } from "vitest";
import type { PayswapEligibilityAnswer } from "@zcode/services/node";
import {
  evaluatePayswapRoutes,
  payswapRouteEvaluationSchema,
  type PayswapRouteCandidate,
  type PayswapRouteParticipantOffer,
} from "@zcode/services/node";

const NOW = "2026-11-30T18:00:00.000Z";

const recipientRef = {
  kind: "verified-recipient" as const,
  recipientId: "r-1",
  identity: { evidenceRef: "ev-1", source: "provider-read-back", verifiedAt: "2026-11-30T00:00:00.000Z" },
  acceptances: [{ rail: { class: "card" as const } }],
  freshnessBoundMs: 86_400_000,
};

const payer = {
  kind: "connected-account" as const,
  principalId: "p-1",
  connectionId: "c-1",
  providerId: "stripe",
  capabilityRevision: 1,
};

const MONEY = { value: "100.00", currency: "USD" };

function leg(overrides: Record<string, unknown> = {}): PayswapRouteCandidate["legs"][number] {
  return {
    legId: "leg-1",
    dependsOn: [],
    payer,
    payee: recipientRef,
    rail: { class: "card" as const },
    providerOperation: "collections.read",
    amount: MONEY,
    eligibilityQuery: { operation: "collections.read", connectionId: "c-1", constraints: {} },
    ...overrides,
  } as PayswapRouteCandidate["legs"][number];
}

function directCandidate(overrides: Record<string, unknown> = {}): PayswapRouteCandidate {
  return {
    routeId: "route-direct",
    intentId: "intent-1",
    kind: "direct",
    legs: [leg()],
    routeFacts: { recipientRef, amount: MONEY, purpose: { code: "supplier_payment" } },
    evidenceSnapshot: {
      senderCapabilityRevision: 1,
      recipientEvidenceVerifiedAt: "2026-11-30T00:00:00.000Z",
      registryRevision: 1,
    },
    ...overrides,
  } as PayswapRouteCandidate;
}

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

function ineligibleAnswer(note: string): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: false,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [{ kind: "other", note }],
  };
}

function refusedAnswer(code: string): PayswapEligibilityAnswer {
  return { kind: "refused", refused: { code, message: "engine refusal " + code } };
}

function answersFor(route: PayswapRouteCandidate, perLeg?: (legId: string) => PayswapEligibilityAnswer) {
  return route.legs.map((l) => ({ legId: l.legId, answer: perLeg ? perLeg(l.legId) : eligibleAnswer() }));
}

describe("payswap route evaluator (P5 wave C1) — integrity adjudication", () => {
  it("a well-formed direct route with all legs eligible is feasible, baseline-marked, zero blockers, exact cost", () => {
    const route = directCandidate();
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: answersFor(route),
      now: NOW,
    });
    expect(evaluation.verdicts).toHaveLength(1);
    const v = evaluation.verdicts[0];
    expect(v).toMatchObject({
      routeId: "route-direct",
      baseline: true,
      feasible: true,
      commitmentsOutstanding: false,
      cost: {
        principalAmount: "100.00",
        grossLegVolume: "100.00",
        legsTotal: "100.00",
        feeCeilingTotal: "0.00",
        compensationTotal: "0.00",
        fxCostTotal: "0.00",
        totalIncrementalCost: "0.00",
        currency: "USD",
      },
    });
    expect(v.blockers).toEqual([]);
    expect(payswapRouteEvaluationSchema.safeParse(evaluation).success).toBe(true);
  });

  it("dependency cycle → route_dependency_cycle blocker; dangling dependency → route_dependency_dangling", () => {
    const cyclic = directCandidate({
      routeId: "route-cycle",
      legs: [
        leg({ legId: "a", dependsOn: ["b"] }),
        leg({ legId: "b", dependsOn: ["a"] }),
      ],
    });
    const dangling = directCandidate({
      routeId: "route-dangling",
      legs: [leg({ legId: "a", dependsOn: ["ghost"] })],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [cyclic, dangling],
      offers: [],
      eligibilityAnswers: [
        ...answersFor(cyclic),
        ...answersFor(dangling),
      ],
      now: NOW,
    });
    const byId = Object.fromEntries(evaluation.verdicts.map((v) => [v.routeId, v]));
    expect(byId["route-cycle"].feasible).toBe(false);
    expect(byId["route-cycle"].blockers.map((b) => b.code)).toContain("route_dependency_cycle");
    expect(byId["route-dangling"].feasible).toBe(false);
    expect(byId["route-dangling"].blockers.map((b) => b.code)).toContain("route_dependency_dangling");
  });

  it("direct shape law: kind=direct with zero or multiple legs → route_shape_invalid", () => {
    const empty = directCandidate({ routeId: "route-empty", legs: [] });
    const multi = directCandidate({
      routeId: "route-multi",
      legs: [leg({ legId: "a" }), leg({ legId: "b", amount: MONEY })],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [empty, multi],
      offers: [],
      eligibilityAnswers: [...answersFor(multi)],
      now: NOW,
    });
    const byId = Object.fromEntries(evaluation.verdicts.map((v) => [v.routeId, v]));
    expect(byId["route-empty"].blockers.map((b) => b.code)).toContain("route_shape_invalid");
    expect(byId["route-multi"].blockers.map((b) => b.code)).toContain("route_shape_invalid");
  });

  it("original intent is immutable: a direct leg whose amount differs from routeFacts → route_mutates_original; currency mismatch → route_currency_mismatch", () => {
    const mutated = directCandidate({
      routeId: "route-mutated",
      legs: [leg({ amount: { value: "500.00", currency: "USD" } })],
    });
    const crossCurrency = directCandidate({
      routeId: "route-fx",
      legs: [leg({ amount: { value: "100.00", currency: "EUR" } })],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [mutated, crossCurrency],
      offers: [],
      eligibilityAnswers: [...answersFor(mutated), ...answersFor(crossCurrency)],
      now: NOW,
    });
    const byId = Object.fromEntries(evaluation.verdicts.map((v) => [v.routeId, v]));
    expect(byId["route-mutated"].blockers.map((b) => b.code)).toContain("route_mutates_original");
    expect(byId["route-fx"].blockers.map((b) => b.code)).toContain("route_currency_mismatch");
  });

  it("offer referencing an unknown leg → route_offer_unknown_leg", () => {
    const route = directCandidate({ routeId: "route-offer" });
    const badOffer: PayswapRouteParticipantOffer = {
      participant: {
        kind: "participant-capability",
        participantId: "part-1",
        financialRole: "rail_bridge",
        verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence", verifiedAt: "2026-11-30T00:00:00.000Z" },
        authority: { scope: "route-legs" },
        availability: { status: "available", evidenceRef: "ev-2", observedAt: "2026-11-30T00:00:00.000Z" },
        freshnessBoundMs: 3_600_000,
      },
      legIds: ["ghost-leg"],
      compensation: { value: "1.00", currency: "USD" },
      evidenceRefs: ["ev-1"],
      status: "proposed",
    };
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [badOffer],
      eligibilityAnswers: answersFor(route),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.blockers.map((b) => b.code)).toContain("route_offer_unknown_leg");
  });
});

describe("payswap route evaluator (P5 wave C1) — eligibility integration", () => {
  it("a leg without an eligibility answer → route_eligibility_missing (fail-closed, never silently feasible)", () => {
    const route = directCandidate();
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: [],
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.feasible).toBe(false);
    expect(v.blockers.map((b) => b.code)).toContain("route_eligibility_missing");
    expect(v.legs[0]).toMatchObject({ legId: "leg-1", eligibility: "missing" });
  });

  it("refused and ineligible answers become leg blockers carrying the engine code/message", () => {
    const route = directCandidate({ routeId: "route-mixed" });
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: [answersFor(route)[0]].map((x) => ({ ...x, answer: refusedAnswer("eligibility_constraint_unevidenced") })),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.feasible).toBe(false);
    expect(v.legs[0]).toMatchObject({ legId: "leg-1", eligibility: "refused" });
    expect(v.legs[0]?.blockerNote).toContain("eligibility_constraint_unevidenced");
  });
});

describe("payswap route evaluator (P5 wave C1) — commitments, cost and ranking", () => {
  it("an offered leg marks commitmentsOutstanding=true as a FACT (not a blocker) and counts its compensation into cost", () => {
    const route = directCandidate({ routeId: "route-offered" });
    const offer: PayswapRouteParticipantOffer = {
      participant: {
        kind: "participant-capability",
        participantId: "part-1",
        financialRole: "rail_bridge",
        verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence", verifiedAt: "2026-11-30T00:00:00.000Z" },
        authority: { scope: "route-legs" },
        availability: { status: "available", evidenceRef: "ev-2", observedAt: "2026-11-30T00:00:00.000Z" },
        freshnessBoundMs: 3_600_000,
      },
      legIds: ["leg-1"],
      compensation: { value: "2.50", currency: "USD" },
      evidenceRefs: ["ev-1"],
      status: "proposed",
    };
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [offer],
      eligibilityAnswers: answersFor(route),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.commitmentsOutstanding).toBe(true);
    expect(v.feasible).toBe(true);
    expect(v.blockers).toEqual([]);
    expect(v.cost.compensationTotal).toBe("2.50");
    expect(v.cost.legsTotal).toBe("100.00");
  });

  it("ranking: feasible before infeasible, then exact total ascending, then leg count, then routeId — deterministic; direct is baseline-marked even when infeasible", () => {
    // legId 连接键法则：一次调用内 legId 跨候选全局唯一（composer 以 routeId 为前缀铸造）。
    const feasibleExpensive = directCandidate({
      routeId: "route-b",
      legs: [leg({ legId: "b:leg-1", amount: MONEY, feeCeiling: { value: "9.00", currency: "USD" } })],
    });
    const feasibleCheap = directCandidate({
      routeId: "route-c",
      legs: [leg({ legId: "c:leg-1", amount: MONEY, feeCeiling: { value: "1.00", currency: "USD" } })],
    });
    const infeasibleDirect = directCandidate({
      routeId: "route-a",
      legs: [leg({ legId: "a:leg-1" })],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [feasibleExpensive, feasibleCheap, infeasibleDirect],
      offers: [],
      eligibilityAnswers: [
        ...answersFor(feasibleExpensive),
        ...answersFor(feasibleCheap),
        { legId: "a:leg-1", answer: ineligibleAnswer("capability pending") },
      ],
      now: NOW,
    });
    expect(evaluation.verdicts.map((v) => v.routeId)).toEqual(["route-c", "route-b", "route-a"]);
    expect(evaluation.verdicts.find((v) => v.routeId === "route-a")?.baseline).toBe(true);
    expect(evaluation.baselineRouteId).toBe("route-b");
  });

  it("empty candidates → empty verdicts, no baseline (honest empty, not an error)", () => {
    const evaluation = evaluatePayswapRoutes({ candidates: [], offers: [], eligibilityAnswers: [], now: NOW });
    expect(evaluation.verdicts).toEqual([]);
    expect(evaluation.baselineRouteId).toBeNull();
    expect(payswapRouteEvaluationSchema.safeParse(evaluation).success).toBe(true);
  });

  it("no authority spillover: the evaluator exposes no route/authorize/submit/ledger face", () => {
    for (const forbidden of ["discover", "authorize", "submit", "ledger", "commit", "mint"]) {
      expect(evaluatePayswapRoutes).not.toHaveProperty(forbidden);
    }
  });
});

describe("payswap route evaluator (P5 correctness) — incremental economic cost, no double-counting principal, and currency consistency", () => {
  const participantRef = {
    kind: "participant-capability" as const,
    participantId: "part-bridge",
    financialRole: "rail_bridge" as const,
    verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence" as const, verifiedAt: "2026-11-30T00:00:00.000Z" },
    authority: { scope: "route-legs" },
    availability: { status: "available" as const, evidenceRef: "ev-2", observedAt: "2026-11-30T00:00:00.000Z" },
    freshnessBoundMs: 3_600_000,
  };

  function composedCandidate(overrides: Record<string, unknown> = {}): PayswapRouteCandidate {
    return {
      routeId: "route-composed",
      intentId: "intent-1",
      kind: "composed",
      legs: [
        leg({
          legId: "route-composed:leg-1",
          payer,
          payee: participantRef,
          amount: MONEY,
          feeCeiling: { value: "0.25", currency: "USD" },
        }),
        leg({
          legId: "route-composed:leg-2",
          dependsOn: ["route-composed:leg-1"],
          payer: participantRef,
          payee: recipientRef,
          rail: { class: "bank" as const },
          amount: MONEY,
          feeCeiling: { value: "0.25", currency: "USD" },
        }),
      ],
      routeFacts: { recipientRef, amount: MONEY, purpose: { code: "supplier_payment" } },
      evidenceSnapshot: {
        senderCapabilityRevision: 1,
        recipientEvidenceVerifiedAt: "2026-11-30T00:00:00.000Z",
        registryRevision: 1,
      },
      ...overrides,
    } as PayswapRouteCandidate;
  }

  it("ranks by total incremental cost without double-counting principal: 100 USD composed (1.00 incremental cost, 200.00 gross volume) beats 100 USD direct (2.00 fees)", () => {
    const direct = directCandidate({
      routeId: "route-direct",
      legs: [leg({ legId: "route-direct:leg-1", amount: MONEY, feeCeiling: { value: "2.00", currency: "USD" } })],
    });
    const composed = composedCandidate();
    const offer: PayswapRouteParticipantOffer = {
      participant: participantRef,
      legIds: ["route-composed:leg-2"],
      compensation: { value: "0.50", currency: "USD" },
      evidenceRefs: ["ev-1"],
      status: "proposed",
    };

    const evaluation = evaluatePayswapRoutes({
      candidates: [direct, composed],
      offers: [offer],
      eligibilityAnswers: [...answersFor(direct), ...answersFor(composed)],
      now: NOW,
    });

    expect(evaluation.verdicts.map((v) => v.routeId)).toEqual(["route-composed", "route-direct"]);
    const [first, second] = evaluation.verdicts;
    expect(first.feasible).toBe(true);
    expect(first.cost).toEqual({
      principalAmount: "100.00",
      grossLegVolume: "200.00",
      legsTotal: "200.00",
      feeCeilingTotal: "0.50",
      compensationTotal: "0.50",
      fxCostTotal: "0.00",
      totalIncrementalCost: "1.00",
      currency: "USD",
    });
    expect(second.feasible).toBe(true);
    expect(second.commitmentsOutstanding).toBe(false);
    expect(second.cost).toEqual({
      principalAmount: "100.00",
      grossLegVolume: "100.00",
      legsTotal: "100.00",
      feeCeilingTotal: "2.00",
      compensationTotal: "0.00",
      fxCostTotal: "0.00",
      totalIncrementalCost: "2.00",
      currency: "USD",
    });
    expect(payswapRouteEvaluationSchema.safeParse(evaluation).success).toBe(true);
  });

  it("different fee currency without explicit FX evidence fails closed and never silently sums into USD cost", () => {
    const route = directCandidate({
      routeId: "route-eur-fee",
      legs: [leg({ legId: "eur-fee:leg-1", amount: MONEY, feeCeiling: { value: "5.00", currency: "EUR" } })],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: answersFor(route),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.feasible).toBe(false);
    expect(v.blockers.map((b) => b.code)).toContain("route_currency_mismatch");
    expect(v.cost.feeCeilingTotal).toBe("0.00");
    expect(v.cost.totalIncrementalCost).toBe("0.00");
  });

  it("different compensation currency without explicit FX evidence fails closed and never silently sums into USD cost", () => {
    const composed = composedCandidate();
    const foreignOffer: PayswapRouteParticipantOffer = {
      participant: participantRef,
      legIds: ["route-composed:leg-2"],
      compensation: { value: "5.00", currency: "GBP" },
      evidenceRefs: ["ev-1"],
      status: "proposed",
    };
    const evaluation = evaluatePayswapRoutes({
      candidates: [composed],
      offers: [foreignOffer],
      eligibilityAnswers: answersFor(composed),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.feasible).toBe(false);
    expect(v.blockers.map((b) => b.code)).toContain("route_currency_mismatch");
    expect(v.cost.compensationTotal).toBe("0.00");
  });

  it("explicit fresh FX evidence converts foreign fee/compensation with exact decimal math and tracks fxCostTotal; stale FX fails closed", () => {
    const route = directCandidate({
      routeId: "route-fx-fee",
      legs: [leg({ legId: "fx-fee:leg-1", amount: MONEY, feeCeiling: { value: "5.00", currency: "EUR" } })],
    });
    const freshEval = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: answersFor(route),
      fxConversions: [
        {
          evidenceRef: "fx-eur-usd-1",
          fromCurrency: "EUR",
          toCurrency: "USD",
          rate: "1.10",
          fxCost: { value: "0.25", currency: "USD" },
          observedAt: "2026-11-30T17:55:00.000Z",
          expiresAt: "2026-11-30T18:10:00.000Z",
        },
      ],
      now: NOW,
    });
    expect(freshEval.verdicts[0].feasible).toBe(true);
    expect(freshEval.verdicts[0].cost).toMatchObject({
      principalAmount: "100.00",
      feeCeilingTotal: "5.50",
      fxCostTotal: "0.25",
      totalIncrementalCost: "5.75",
      currency: "USD",
    });

    const staleEval = evaluatePayswapRoutes({
      candidates: [route],
      offers: [],
      eligibilityAnswers: answersFor(route),
      fxConversions: [
        {
          evidenceRef: "fx-eur-usd-stale",
          fromCurrency: "EUR",
          toCurrency: "USD",
          rate: "1.10",
          observedAt: "2026-11-30T17:00:00.000Z",
          expiresAt: "2026-11-30T17:59:59.000Z",
        },
      ],
      now: NOW,
    });
    expect(staleEval.verdicts[0].feasible).toBe(false);
    expect(staleEval.verdicts[0].blockers.map((b) => b.code)).toContain("route_fx_evidence_stale");
  });

  it("exact decimal arithmetic handles small sub-cent decimals and avoids IEEE-754 drift", () => {
    const composed = composedCandidate({
      routeId: "route-decimal",
      legs: [
        leg({
          legId: "route-decimal:leg-1",
          payer,
          payee: participantRef,
          amount: MONEY,
          feeCeiling: { value: "0.005", currency: "USD" },
        }),
        leg({
          legId: "route-decimal:leg-2",
          dependsOn: ["route-decimal:leg-1"],
          payer: participantRef,
          payee: recipientRef,
          rail: { class: "bank" as const },
          amount: MONEY,
          feeCeiling: { value: "0.010", currency: "USD" },
        }),
      ],
    });
    const offer: PayswapRouteParticipantOffer = {
      participant: participantRef,
      legIds: ["route-decimal:leg-2"],
      compensation: { value: "0.200", currency: "USD" },
      evidenceRefs: ["ev-1"],
      status: "proposed",
    };
    const evaluation = evaluatePayswapRoutes({
      candidates: [composed],
      offers: [offer],
      eligibilityAnswers: answersFor(composed),
      now: NOW,
    });
    const v = evaluation.verdicts[0];
    expect(v.feasible).toBe(true);
    // 0.005 + 0.010 must be exact "0.015" (never "1.005"), + 0.200 = "0.215"
    expect(v.cost.feeCeilingTotal).toBe("0.015");
    expect(v.cost.compensationTotal).toBe("0.200");
    expect(v.cost.totalIncrementalCost).toBe("0.215");
  });

  it("stable deterministic ranking when incremental costs are equal: fewer legs first, then routeId lexicographic", () => {
    const direct = directCandidate({
      routeId: "route-z-direct",
      legs: [leg({ legId: "route-z-direct:leg-1", amount: MONEY, feeCeiling: { value: "1.00", currency: "USD" } })],
    });
    const composedB = composedCandidate({
      routeId: "route-b-composed",
      legs: [
        leg({ legId: "route-b-composed:leg-1", payer, payee: participantRef, amount: MONEY, feeCeiling: { value: "0.50", currency: "USD" } }),
        leg({ legId: "route-b-composed:leg-2", dependsOn: ["route-b-composed:leg-1"], payer: participantRef, payee: recipientRef, rail: { class: "bank" as const }, amount: MONEY, feeCeiling: { value: "0.50", currency: "USD" } }),
      ],
    });
    const composedA = composedCandidate({
      routeId: "route-a-composed",
      legs: [
        leg({ legId: "route-a-composed:leg-1", payer, payee: participantRef, amount: MONEY, feeCeiling: { value: "0.50", currency: "USD" } }),
        leg({ legId: "route-a-composed:leg-2", dependsOn: ["route-a-composed:leg-1"], payer: participantRef, payee: recipientRef, rail: { class: "bank" as const }, amount: MONEY, feeCeiling: { value: "0.50", currency: "USD" } }),
      ],
    });
    const evaluation = evaluatePayswapRoutes({
      candidates: [composedB, composedA, direct],
      offers: [],
      eligibilityAnswers: [...answersFor(composedB), ...answersFor(composedA), ...answersFor(direct)],
      now: NOW,
    });
    // All have totalIncrementalCost === "1.00": direct (1 leg) wins over composed (2 legs), then route-a before route-b
    expect(evaluation.verdicts.map((v) => v.routeId)).toEqual([
      "route-z-direct",
      "route-a-composed",
      "route-b-composed",
    ]);
  });
});
