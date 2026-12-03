/**
 * PaySwap wave V4 —— 生产机会经济学接线的法则证明（TL2 交接评审 finding B；
 * shared CONTRACT「P6 wave V4」）。
 *
 * 被测法则：
 * 1. **route face 真实补偿（RED 核心）**：intent 运行时按候选 routeId 从宿主
 *    offer 注册表现取 participant offer 注入 evaluator —— discover_routes 的
 *    evaluation 携带真实 proposed compensation（compensationTotal 逐字反映注册
 *    表条款）与 commitmentsOutstanding（proposed 覆盖 → awaiting 语义）。
 * 2. **reader 调用契约（RED）**：resolveParticipantOffers 恰被以本次发现的真实
 *    候选 routeId 咨询（不多、不少 —— 宿主按 routeId 键控，evaluator 归属守卫
 *    由此保持完整）。
 * 3. **生产 offer 注册表 → 引擎排序（handoff finding B 的 PROVE）**：经 wave F
 *    注册表 declare 的真实 offer 驱动 discoverPayswapOpportunities —— 排序以
 *    实际供给的补偿条款裁决（更便宜补偿的净额机会排前），每机会
 *    economics.participantCompensationTotal 逐字反映注册表条款，proposed 覆盖
 *    → awaiting_participant_consent + participant_acceptance_required（V9 细分）。
 * 4. **诚实零**：无 offer → compensationTotal "0.00"、state feasible、无参与方
 *    条件（零是诚实事实，不是占位）。
 * 5. **跨币种诚实缺席**：FX 证据不改 builder 边界 —— 跨币种对手对仍诚实缺席。
 *
 * 装配：全部依赖注入（固定时钟、固定 id 序列、闭包 resolver + 可编程 offer
 * 注册表读取半）；无 IO。typed seam 注记：resolveParticipantOffers 在 GREEN
 * 提升为依赖契约字段；RED 经双重断言注入（只量行为差，不制造类型噪音）。
 */

import { describe, expect, it } from "vitest";
import {
  createPayswapIntentRuntime,
  createPayswapOfferRegistry,
  discoverPayswapOpportunities,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityRecord,
} from "@zcode/services/node";

const NOW = "2026-12-02T09:00:00.000Z";
const SCOPE = { principalId: "principal-v4", workspaceKey: "ws-v4" };

type RuntimeDependencies = Parameters<typeof createPayswapIntentRuntime>[0];

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_v4", hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
        ],
      },
    ],
  });
}

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "psp_internal" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft(recipientId: string, amount: string) {
  return {
    description: `wire ${amount} USD to ${recipientId}`,
    kind: "send" as const,
    amount,
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId,
    purpose: { code: "family_support" },
  };
}

function runtimeDependencies(): RuntimeDependencies {
  return {
    now: () => NOW,
    idMinter: (() => {
      const ids = [
        "0192b1e0-7c3a-7def-9abc-0123456789ad",
        "0192b1e0-7c3a-7def-9abc-0123456789ae",
        "0192b1e0-7c3a-7def-9abc-0123456789af",
        "0192b1e0-7c3a-7def-9abc-0123456789b0",
      ];
      let next = 0;
      return () => ids[next++]!;
    })(),
    resolvePrincipal: (sessionId: string) => (sessionId === "sess-v4" ? SCOPE : null),
    resolveSenderCapability: (senderConnectionId: string) => capabilityRecord(senderConnectionId),
    resolveRecipientEvidence: (recipientId: string) => recipientEvidence(recipientId),
  };
}

/** GREEN 把该 reader 提升为依赖契约字段；RED 阶段经双重断言注入。 */
function withOfferReader(
  deps: RuntimeDependencies,
  reader: (routeId: string) => readonly OfferShape[],
): RuntimeDependencies {
  return { ...deps, resolveParticipantOffers: reader } as unknown as RuntimeDependencies;
}

function participantEvidence(participantId: string) {
  return {
    kind: "participant-capability" as const,
    participantId,
    financialRole: "rail_bridge" as const,
    verifiedCapability: { evidenceRef: `ev-${participantId}`, source: "participant-account-evidence" as const, verifiedAt: NOW },
    authority: { scope: "route-legs" as const },
    availability: { status: "available" as const, evidenceRef: `ev-${participantId}-avail`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

function offerFor(participantId: string, legIds: string[], compensation: string) {
  return {
    participant: participantEvidence(participantId),
    legIds,
    compensation: { value: compensation, currency: "USD" },
    evidenceRefs: [`offer-evidence-${participantId}`],
    status: "proposed" as const,
  };
}
type OfferShape = ReturnType<typeof offerFor>;

/** 引擎侧 fixtures（与 payswap-opportunity-engine.test.ts 同形 —— 同一 obligation 契约）。 */
function eligibleAnswer() {
  return {
    kind: "answer" as const,
    eligible: true,
    basis: "evidence" as const,
    evidenceRef: { kind: "capability-record" as const, providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [],
  };
}

function engineSenderRecord(connectionId: string) {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_v4", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function engineRecipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendIntent(parts: { intentId: string; principalId: string; recipientId: string; value: string; currency?: string }) {
  return {
    schemaVersion: 1,
    revision: 1,
    intentId: parts.intentId,
    createdAt: NOW,
    principalId: parts.principalId,
    kind: "send" as const,
    amount: { value: parts.value, currency: parts.currency ?? "USD" },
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
    senderRecord: engineSenderRecord(intent.sender.connectionId),
    recipientEvidence: engineRecipientEvidence(intent.recipient.recipientId),
    baseline: { routeId: `direct:${intent.intentId}`, totalIncrementalCost: baselineCost },
  };
}

function engineInput(
  obligations: ReturnType<typeof obligation>[],
  overrides: { offers?: OfferShape[]; fxConversions?: Array<Record<string, unknown>> } = {},
) {
  return {
    obligations,
    offers: overrides.offers ?? [],
    ...(overrides.fxConversions === undefined ? {} : { fxConversions: overrides.fxConversions }),
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
  } as unknown as Parameters<typeof discoverPayswapOpportunities>[0];
}

describe("wave V4 production offer economics — route face (intent runtime)", () => {
  it("discover_routes evaluation carries registry-declared compensation and commitment semantics (not defaulted to zero)", async () => {
    const offersByRouteId = new Map<string, readonly OfferShape[]>();
    const runtime = createPayswapIntentRuntime(
      withOfferReader(runtimeDependencies(), (routeId) => offersByRouteId.get(routeId) ?? []),
    );
    const compiled = await runtime.compile(sendDraft("party-1", "100.00"), "sess-v4", SCOPE);
    if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);
    const first = await runtime.discoverRoutes(compiled.intentId, "sess-v4", SCOPE);
    if (first.kind !== "routes") throw new Error(`expected routes, got ${JSON.stringify(first)}`);
    const routeId = (first.candidates[0] as { routeId: string }).routeId;
    expect(routeId.startsWith("direct:")).toBe(true);

    // 生产 offer 注册表（wave F）：declare → 宿主按 routeId 现取 latest。
    const registry = createPayswapOfferRegistry();
    const declared = registry.declare(offerFor("part-v4-1", [`${routeId}:leg-1`], "2.50"), routeId);
    offersByRouteId.set(routeId, [declared]);

    const second = await runtime.discoverRoutes(compiled.intentId, "sess-v4", SCOPE);
    if (second.kind !== "routes") throw new Error(`expected routes, got ${JSON.stringify(second)}`);
    const evaluation = second.evaluation as {
      verdicts: Array<{ feasible: boolean; commitmentsOutstanding: boolean; cost: { compensationTotal: string } }>;
    };
    expect(evaluation.verdicts.length).toBeGreaterThan(0);
    const verdict = evaluation.verdicts[0]!;
    expect(verdict.cost.compensationTotal).toBe("2.50");
    expect(verdict.commitmentsOutstanding).toBe(true);
  });

  it("the offer reader is consulted with exactly the discovered candidate routeIds (per-routeId host contract)", async () => {
    const consultedRouteIds: string[] = [];
    const runtime = createPayswapIntentRuntime(
      withOfferReader(runtimeDependencies(), (routeId) => {
        consultedRouteIds.push(routeId);
        return [];
      }),
    );
    const compiled = await runtime.compile(sendDraft("party-1", "100.00"), "sess-v4", SCOPE);
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    const discovery = await runtime.discoverRoutes(compiled.intentId, "sess-v4", SCOPE);
    if (discovery.kind !== "routes") throw new Error("expected routes");
    expect(discovery.candidates).toHaveLength(1);
    const routeId = (discovery.candidates[0] as { routeId: string }).routeId;
    expect(consultedRouteIds).toEqual([routeId]);
  });
});

describe("wave V4 production offer economics — engine ranking on registry-declared offers", () => {
  it("a real opportunity is ranked using actual supplied compensation terms (cheaper compensation nets more and ranks first)", () => {
    const pairA = [
      obligation(sendIntent({ intentId: "i-a1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
      obligation(sendIntent({ intentId: "i-a2", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00"),
    ];
    const pairB = [
      obligation(sendIntent({ intentId: "i-b1", principalId: "p-3", recipientId: "p-4", value: "200.00" }), "5.00"),
      obligation(sendIntent({ intentId: "i-b2", principalId: "p-4", recipientId: "p-3", value: "60.00" }), "5.00"),
    ];
    const first = discoverPayswapOpportunities(engineInput([...pairA, ...pairB]));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    expect(first.opportunities).toHaveLength(2);

    // 两阶段（与 payswap-opportunity-engine.test.ts 同款）：先取引擎铸造的确定性
    // 结算 legId，再以生产注册表 declare 真实 offer 并重跑发现。
    const nettingLegId = new Map<string, string>();
    for (const opportunity of first.opportunities) {
      const intentIds = opportunity.obligations.map((o) => o.intentId);
      nettingLegId.set(intentIds[0]!, opportunity.settlementRoute.legs[0]!.legId);
    }
    const registry = createPayswapOfferRegistry();
    const declaredA = registry.declare(offerFor("part-v4-1", [nettingLegId.get("i-a1")!], "2.50"), "route:i-a1");
    const declaredB = registry.declare(offerFor("part-v4-1", [nettingLegId.get("i-b1")!], "8.00"), "route:i-b1");

    const ranked = discoverPayswapOpportunities(engineInput([...pairA, ...pairB], { offers: [declaredA, declaredB] }));
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    expect(ranked.opportunities).toHaveLength(2);
    const [firstRanked, secondRanked] = ranked.opportunities;
    // 更便宜的补偿 → 更高的净节省 → 排序在前（实际条款裁决，不是默认零平局）。
    expect(firstRanked!.obligations.map((o) => o.intentId)).toContain("i-a1");
    expect(firstRanked!.economics?.participantCompensationTotal).toBe("2.50");
    expect(firstRanked!.economics?.grossSavings).toBe("7.50");
    expect(firstRanked!.state).toBe("awaiting_participant_consent");
    expect(
      firstRanked!.conditions.some((c) => c.kind === "participant_acceptance_required" && c.subjectRef === "part-v4-1"),
    ).toBe(true);
    expect(secondRanked!.obligations.map((o) => o.intentId)).toContain("i-b1");
    expect(secondRanked!.economics?.participantCompensationTotal).toBe("8.00");
    expect(secondRanked!.economics?.grossSavings).toBe("2.00");
    expect(secondRanked!.state).toBe("awaiting_participant_consent");
  });

  it("without offers the economics answer honest zero and feasible (zero is a fact, not a placeholder)", () => {
    const pair = [
      obligation(sendIntent({ intentId: "i-c1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
      obligation(sendIntent({ intentId: "i-c2", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00"),
    ];
    const outcome = discoverPayswapOpportunities(engineInput(pair));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const opportunity = outcome.opportunities[0]!;
    expect(opportunity.economics?.participantCompensationTotal).toBe("0.00");
    expect(opportunity.state).toBe("feasible");
    expect(opportunity.conditions.some((c) => c.kind === "participant_acceptance_required")).toBe(false);
  });

  it("cross-currency opposing obligations stay honestly absent (FX evidence does not move the builder boundary)", () => {
    const a = obligation(sendIntent({ intentId: "i-x1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00");
    const b = obligation(
      {
        ...sendIntent({ intentId: "i-x2", principalId: "p-2", recipientId: "p-1", value: "90.00" }),
        amount: { value: "90.00", currency: "EUR" },
      },
      "5.00",
    );
    const outcome = discoverPayswapOpportunities(
      engineInput([a, b], {
        fxConversions: [
          { evidenceRef: "fx-1", fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", observedAt: NOW, expiresAt: "2026-12-02T10:00:00.000Z" },
        ],
      }),
    );
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    expect(outcome.opportunities).toEqual([]);
  });
});

function offerForCurrency(participantId: string, legIds: string[], compensation: string, currency: string) {
  return {
    participant: participantEvidence(participantId),
    legIds,
    compensation: { value: compensation, currency },
    evidenceRefs: [`offer-evidence-${participantId}`],
    status: "proposed" as const,
  };
}

function nettingPair(intentAPrefix: string) {
  return [
    obligation(sendIntent({ intentId: `${intentAPrefix}a1`, principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
    obligation(sendIntent({ intentId: `${intentAPrefix}a2`, principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00"),
  ];
}

describe("wave V8 per-party compensation projection — own-currency facts on party rows", () => {

  it("each participant's declared compensation is projected verbatim on its own party row (own currency; proposal fact, not consent)", () => {
    const pair = nettingPair("i-v8");
    const first = discoverPayswapOpportunities(engineInput(pair));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const nettingLegId = first.opportunities[0]!.settlementRoute.legs[0]!.legId;

    const registry = createPayswapOfferRegistry();
    const declared = registry.declare(offerForCurrency("part-v8-1", [nettingLegId], "2.50", "USD"), "route:i-v8a1");
    const ranked = discoverPayswapOpportunities(engineInput(pair, { offers: [declared] }));
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    expect(ranked.opportunities).toHaveLength(1);
    const opportunity = ranked.opportunities[0]!;

    const participantRow = opportunity.partyOutcomes.find((p) => p.partyKey === "part-v8-1");
    expect(participantRow).toBeDefined();
    if (participantRow === undefined) return;
    // own-currency 逐字投影（§4「its proposed compensation」）—— proposed 也投影（提案事实）。
    expect(participantRow.projectedCompensation).toEqual({ value: "2.50", currency: "USD" });
    // 投影不铸同意：proposed → consentSatisfied 仍 false（V5 法则原样）。
    expect(participantRow.consentSatisfied).toBe(false);

    // 主体行永不携带补偿投影（补偿只属于参与方）。
    for (const row of opportunity.partyOutcomes) {
      if (row.partyKey === "part-v8-1") continue;
      expect("projectedCompensation" in row).toBe(false);
    }

    // route 级归一化总量照旧（engine 法则原样）：聚合与逐字投影并存，不互替。
    expect(opportunity.economics?.participantCompensationTotal).toBe("2.50");
  });

  it("a foreign-currency offer keeps its declared currency on the party row while the route-level total stays normalized (FX evidence required)", () => {
    const pair = nettingPair("i-v8f");
    const first = discoverPayswapOpportunities(engineInput(pair));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const nettingLegId = first.opportunities[0]!.settlementRoute.legs[0]!.legId;

    const registry = createPayswapOfferRegistry();
    const declared = registry.declare(offerForCurrency("part-v8-2", [nettingLegId], "2.30", "EUR"), "route:i-v8fa1");
    const ranked = discoverPayswapOpportunities(
      engineInput(pair, {
        offers: [declared],
        fxConversions: [
          { evidenceRef: "fx-v8-eur", fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", observedAt: NOW, expiresAt: "2026-12-02T10:00:00.000Z" },
        ],
      }),
    );
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    const opportunity = ranked.opportunities[0]!;
    const participantRow = opportunity.partyOutcomes.find((p) => p.partyKey === "part-v8-2");
    expect(participantRow).toBeDefined();
    if (participantRow === undefined) return;
    // own currency 逐字：行面保持 EUR 声明事实，绝不静默换成 USD（§3 不可比禁令）。
    expect(participantRow.projectedCompensation).toEqual({ value: "2.30", currency: "EUR" });
    // route 级聚合按显式未过期 FX 归一（engine 法则）：2.30 × 1.10 = 2.53 USD。
    expect(opportunity.economics?.participantCompensationTotal).toBe("2.53");
  });

  it("a participant whose covering offers span currencies keeps the projection withheld (typed absent + ambiguous-currency condition)", () => {
    const pair = nettingPair("i-v8m");
    const first = discoverPayswapOpportunities(engineInput(pair));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const nettingLegId = first.opportunities[0]!.settlementRoute.legs[0]!.legId;

    const usdOffer = offerForCurrency("part-v8-3", [nettingLegId], "1.00", "USD");
    const eurOffer = offerForCurrency("part-v8-3", [nettingLegId], "1.00", "EUR");
    const ranked = discoverPayswapOpportunities(
      engineInput(pair, {
        offers: [usdOffer, eurOffer],
        fxConversions: [
          { evidenceRef: "fx-v8-mixed", fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", observedAt: NOW, expiresAt: "2026-12-02T10:00:00.000Z" },
        ],
      }),
    );
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    const opportunity = ranked.opportunities[0]!;
    const participantRow = opportunity.partyOutcomes.find((p) => p.partyKey === "part-v8-3");
    expect(participantRow).toBeDefined();
    if (participantRow === undefined) return;
    // 不可比 → 投影缺席（永不混合求和——§3 禁令）。
    expect("projectedCompensation" in participantRow).toBe(false);
    // typed 条件：显式披露币种歧义（fail-closed 可见，不留沉默洞）。
    expect(
      opportunity.conditions.some(
        (c) => c.kind === "participant_compensation_currency_ambiguous" && c.subjectRef === "part-v8-3",
      ),
    ).toBe(true);
    // route 级聚合照旧由 engine 逐张归一（显式 FX）：1.00 + 1.10 = 2.10 USD。
    expect(opportunity.economics?.participantCompensationTotal).toBe("2.10");
  });
});

describe("wave V9 state distinctions — formal handoff §4 (offer/consent/stale separated)", () => {
  function exactMinor(s: string): bigint {
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)!;
    const frac = (m[3] ?? "").padEnd(2, "0").slice(0, 2);
    return BigInt((m[1] ?? "") + m[2] + frac);
  }

  it("an expired FX evidence dependency lands expired_or_stale (not unavailable)", () => {
    const pair = nettingPair("i-v9s");
    const first = discoverPayswapOpportunities(engineInput(pair));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const nettingLegId = first.opportunities[0]!.settlementRoute.legs[0]!.legId;

    const registry = createPayswapOfferRegistry();
    const declared = registry.declare(offerForCurrency("part-v9-1", [nettingLegId], "2.30", "EUR"), "route:i-v9sa1");
    const ranked = discoverPayswapOpportunities(
      engineInput(pair, {
        offers: [declared],
        fxConversions: [
          // observed 08:00，expired 08:30 < NOW 09:00 → route_fx_evidence_stale（时间事实）。
          { evidenceRef: "fx-v9-stale", fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", observedAt: "2026-12-02T08:00:00.000Z", expiresAt: "2026-12-02T08:30:00.000Z" },
        ],
      }),
    );
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    expect(ranked.opportunities).toHaveLength(1);
    const opportunity = ranked.opportunities[0]!;
    // §4：expired/stale 与 unavailable 分立 —— staleness 是时间事实，须落在专态上。
    expect(opportunity.state).toBe("expired_or_stale");
    expect(opportunity.state).not.toBe("unavailable");
    expect(opportunity.infeasibilityCodes).toContain("opportunity_settlement_ineligible");
  });

  it("a declined covering offer invalidates the proposal: consent-outstanding state + refused party row (T-C1)", () => {
    const pair = nettingPair("i-v9r");
    const first = discoverPayswapOpportunities(engineInput(pair));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const nettingLegId = first.opportunities[0]!.settlementRoute.legs[0]!.legId;

    const registry = createPayswapOfferRegistry();
    registry.declare(offerForCurrency("part-v9-2", [nettingLegId], "2.50", "USD"), "route:i-v9ra1");
    const declined = registry.decline("part-v9-2", "route:i-v9ra1", NOW);
    expect(declined.status).toBe("declined");

    const ranked = discoverPayswapOpportunities(engineInput(pair, { offers: [declined] }));
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    expect(ranked.opportunities).toHaveLength(1);
    const opportunity = ranked.opportunities[0]!;
    // §4 mandatory：参与方拒绝使提案失效 —— 永不 feasible；拒绝是同意面的否定回答。
    expect(opportunity.state).toBe("awaiting_participant_consent");
    expect(
      opportunity.conditions.some(
        (c) => c.kind === "participant_participation_declined" && c.subjectRef === "part-v9-2" && c.satisfied === false,
      ),
    ).toBe(true);
    const row = opportunity.partyOutcomes.find((p) => p.partyKey === "part-v9-2");
    expect(row).toBeDefined();
    if (row === undefined) return;
    expect(row.consentSatisfied).toBe(false);
    expect(row.canRejectWithoutFundUse).toBe(true);
    // 拒绝方的补偿投影随拒绝撤销（declined ≠ proposed/accepted，投影缺席）。
    expect("projectedCompensation" in row).toBe(false);
  });

  it("party outcomes reconcile: per-row net position equals original net position, zero-sum across parties (T-C3)", () => {
    const pair = nettingPair("i-v9c");
    const outcome = discoverPayswapOpportunities(engineInput(pair));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const opportunity = outcome.opportunities[0]!;
    expect(opportunity.partyOutcomes.length).toBeGreaterThanOrEqual(2);

    let originalNetSum = 0n;
    let settlementNetSum = 0n;
    for (const row of opportunity.partyOutcomes) {
      const originalNet = exactMinor(row.originalOutflow.value) - exactMinor(row.originalInflow.value);
      const settlementNet = exactMinor(row.netSettlementOutflow.value) - exactMinor(row.netSettlementInflow.value);
      // 逐行对账：净结算位置 == 原义务净位置（exact）。
      expect(originalNet).toBe(settlementNet);
      originalNetSum += originalNet;
      settlementNetSum += settlementNet;
    }
    // 资金守恒：全体行净额代数和 = 0。
    expect(originalNetSum).toBe(0n);
    expect(settlementNetSum).toBe(0n);
  });
});
