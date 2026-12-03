/**
 * PaySwap wave V7 —— 跨主体机会发现接缝的法则证明（TL2 交接评审 finding D /
 * P7 首个集成测试；shared CONTRACT「P6 wave V7」）。
 *
 * 被测法则：
 * 1. **结构边界（guard）**：无聚合接缝时，同 workspace 不同主体的两个已声明 send
 *    intent → 诚实空集（desktop 单主体 scope 法则 —— P6 记录边界原样成立）。
 * 2. **跨主体发现（RED 核心）**：宿主聚合读取半供给其他主体在其自身 scope 已声明的
 *    send intent（注册表 latest + scope 证明）→ 真实的跨主体 bilateral netting 机会
 *    （两主体 partyOutcomes、原义务逐字保留、exact 经济学、executable: false）。
 * 3. **聚合过滤（RED）**：同主体条目（注册表拥有）被忽略 —— 不重复计义务、机会数
 *    不变、consideredIntentIds 无重复。
 * 4. **法则 2 不削弱（guard）**：跨 scope 的 intentId 解析恒 intent_unknown。
 *
 * 全部经生产 intent 运行时（createPayswapIntentRuntime）驱动：两个独立会话各自
 * compile（独立认证主体、分别提交 intent），共享注入注册表（宿主自有存储的生产
 * 形态），无真实资金、无授权。
 */

import { describe, expect, it } from "vitest";
import type {
  PayswapParticipantCapabilityEvidence,
  PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";
import {
  createPayswapIntentRegistry,
  createPayswapIntentRuntime,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityRecord,
  type PayswapIntentRegistry,
} from "@zcode/services/node";

const NOW = "2026-12-02T14:00:00.000Z";
const SCOPE_A = { principalId: "principal-a", workspaceKey: "ws-v7" };
const SCOPE_B = { principalId: "principal-b", workspaceKey: "ws-v7" };

type RuntimeDependencies = Parameters<typeof createPayswapIntentRuntime>[0];

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_v7", hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        // eligibility 法则 4：query 携带约束的每个维度都须有记录内结构化 restriction
        // （缺席 = eligibility_constraint_unevidenced，不乐观默认）—— directLegFor
        // 的结算查询恒携带 currency/purpose/recipientKind 三维。
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
          { kind: "recipientKind", allow: ["verified-recipient"] },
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
        "0192b1e0-7c3a-7def-9abc-0123456789d1",
        "0192b1e0-7c3a-7def-9abc-0123456789d2",
        "0192b1e0-7c3a-7def-9abc-0123456789d3",
        "0192b1e0-7c3a-7def-9abc-0123456789d4",
        "0192b1e0-7c3a-7def-9abc-0123456789d5",
        "0192b1e0-7c3a-7def-9abc-0123456789d6",
      ];
      let next = 0;
      return () => ids[next++]!;
    })(),
    resolvePrincipal: (sessionId: string) =>
      sessionId === "sess-a" ? SCOPE_A : sessionId === "sess-b" ? SCOPE_B : null,
    resolveSenderCapability: (senderConnectionId: string) => capabilityRecord(senderConnectionId),
    resolveRecipientEvidence: (recipientId: string) => recipientEvidence(recipientId),
  };
}

/** wave V7 聚合读取半的条目形态（GREEN 起为依赖契约字段 —— 不再需要双重断言）。 */
type CounterpartyEntry = {
  intent: NonNullable<ReturnType<PayswapIntentRegistry["latest"]>>;
  scope: { principalId: string; workspaceKey: string };
};

function withCounterpartyReader(
  deps: RuntimeDependencies,
  reader: () => readonly CounterpartyEntry[],
): RuntimeDependencies {
  return { ...deps, resolveCounterpartyIntents: reader };
}

describe("P6 wave V7 — cross-principal opportunity discovery seam (finding D / P7 first integration)", () => {
  it("without the aggregation seam, two independently compiled same-workspace principals stay honestly empty (structural single-principal boundary)", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    const runtime = createPayswapIntentRuntime({ ...runtimeDependencies(), registry: sharedRegistry });
    // 独立认证主体、分别提交：principal-a 与 principal-b 各经自己的会话 compile。
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);

    const wire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
    expect(wire.opportunities).toEqual([]);
    expect(wire.consideredIntentIds).toEqual([compiledA.intentId]);
  });

  it("the host-owned aggregation seam yields a genuine cross-principal netting opportunity (verbatim obligations, both principals projected, executable false)", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    // 同一 runtime 实例（scope 索引按实例持有）；聚合读取半在生产形态下由宿主在
    // 创建时供给 —— 读取半闭包经 holder 引用 compile 之后的声明（registry.latest）。
    let counterpartyEntries: CounterpartyEntry[] = [];
    const runtime = createPayswapIntentRuntime(
      withCounterpartyReader({ ...runtimeDependencies(), registry: sharedRegistry }, () => counterpartyEntries),
    );
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    counterpartyEntries = [{ intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B }];

    const wire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);

    const netting = wire.opportunities.filter(
      (o) => o.kind === "bilateral_netting" && o.settlementMode === "route_legs",
    );
    expect(netting).toHaveLength(1);
    const opportunity = netting[0]!;

    // 原义务逐字保留（法则 1）：两主体的 send intent 金额原样进入 obligations。
    const byIntentId = Object.fromEntries(opportunity.obligations.map((o) => [o.intentId, o]));
    expect(byIntentId[compiledA.intentId]?.amount).toEqual({ value: "100.00", currency: "USD" });
    expect(byIntentId[compiledB.intentId]?.amount).toEqual({ value: "40.00", currency: "USD" });

    // 两个主体都获得 party 行（V5 同意语义一致 —— feasible ⇒ 全行 true）。
    expect(opportunity.partyOutcomes).toHaveLength(2);
    const outcomeByParty = Object.fromEntries(opportunity.partyOutcomes.map((p) => [p.partyKey, p]));
    expect(outcomeByParty["principal-a"]?.role).toBe("net_payer");
    expect(outcomeByParty["principal-b"]?.role).toBe("net_beneficiary");
    expect(outcomeByParty["principal-a"]?.netSettlementOutflow.value).toBe("60.00");
    expect(outcomeByParty["principal-b"]?.netSettlementInflow.value).toBe("60.00");
    expect(opportunity.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);

    expect(opportunity.executable).toBe(false);
    expect(opportunity.state).toBe("feasible");
    expect(opportunity.economics?.participantCompensationTotal).toBe("0.00");
    expect(opportunity.economics?.grossSavings).toBe("0.00");
    expect(wire.consideredIntentIds).toContain(compiledA.intentId);
    expect(wire.consideredIntentIds).toContain(compiledB.intentId);
  });

  it("same-principal seam entries are ignored (the registry owns same-scope intents) — no duplicated obligations", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    let counterpartyEntries: CounterpartyEntry[] = [];
    const runtime = createPayswapIntentRuntime(
      withCounterpartyReader({ ...runtimeDependencies(), registry: sharedRegistry }, () => counterpartyEntries),
    );
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    // 同主体条目（scope = 调用方）与真实跨主体条目并存：前者被忽略，后者参与发现。
    counterpartyEntries = [
      { intent: sharedRegistry.latest(compiledA.intentId)!, scope: SCOPE_A },
      { intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B },
    ];

    const wire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
    expect(wire.opportunities).toHaveLength(1);
    expect(wire.consideredIntentIds).toEqual([compiledA.intentId, compiledB.intentId]);
  });

  it("cross-scope intent resolution stays intent_unknown (law 2 is not weakened by the seam)", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    const runtime = createPayswapIntentRuntime({ ...runtimeDependencies(), registry: sharedRegistry });
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);

    const crossScopeRoutes = await runtime.discoverRoutes(compiledB.intentId, "sess-a");
    expect(crossScopeRoutes.kind).toBe("refused");
    expect(
      (crossScopeRoutes as unknown as { refusal?: { code?: string } }).refusal?.code,
    ).toBe("intent_unknown");
    const crossScopeOpportunities = await runtime.discoverOpportunities(compiledB.intentId, "sess-a");
    expect(crossScopeOpportunities.kind).toBe("refused");
    expect(
      (crossScopeOpportunities as unknown as { refusal?: { code?: string } }).refusal?.code,
    ).toBe("intent_unknown");
  });

  it("duplicate counterparty entries are ignored (one entry per intentId - a duplicated host enumeration must not mint duplicate opportunities)", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    let counterpartyEntries: CounterpartyEntry[] = [];
    const runtime = createPayswapIntentRuntime(
      withCounterpartyReader({ ...runtimeDependencies(), registry: sharedRegistry }, () => counterpartyEntries),
    );
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    const entry = { intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B };
    // 宿主枚举缺陷形态：同一跨主体条目重复提供 —— 聚合必须去重，不得产生重复机会。
    counterpartyEntries = [entry, { ...entry }];

    const wire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
    expect(wire.opportunities).toHaveLength(1);
    const netting = wire.opportunities.filter(
      (o) => o.kind === "bilateral_netting" && o.settlementMode === "route_legs",
    );
    expect(netting).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// wave V11 —— 跨主体 outstanding 投影接缝（正式交接 §3/§4/§6）：resolveParticipants
// + resolveParticipantOffers 注入后，服务端多主体旅程的 outstanding 阶梯在运行时面
// 逐级钉住 —— offer 缺席 → 提案在列 → 接受 → feasible；declined 拒绝参与（V9 法则）。
// ---------------------------------------------------------------------------

function participantEvidence(participantId: string): PayswapParticipantCapabilityEvidence {
  return {
    kind: "participant-capability",
    participantId,
    financialRole: "rail_bridge",
    verifiedCapability: {
      evidenceRef: `ev-part-${participantId}`,
      source: "provider-read-back",
      verifiedAt: NOW,
    },
    authority: { scope: "route-legs" },
    availability: { status: "available", evidenceRef: `ev-avail-${participantId}`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

function offerFor(
  participantId: string,
  legIds: readonly string[],
  compensation: string,
  status: "proposed" | "accepted" | "declined",
): PayswapRouteParticipantOffer {
  return {
    participant: participantEvidence(participantId),
    legIds: [...legIds],
    compensation: { value: compensation, currency: "USD" },
    evidenceRefs: [`ev-offer-${participantId}`],
    status,
    ...(status === "proposed" ? {} : { decidedAt: NOW }),
  };
}

/** wave V11 fixture：跨轨接收方证据（mobile_money，非 psp_internal）—— composer 的
 * 同轨直连跳过法则使桥参与方仅出现在 composed 路由腿上（跨轨才需要桥）。 */
function crossRailRecipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "mobile_money" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

describe("P6 wave V11 — cross-principal outstanding projections (formal handoff §3/§4/§6)", () => {
  it("with bridge participants resolved, the outstanding journey walks the ladder: no covering offer → awaiting_participant_offer; proposed → awaiting_participant_consent; accepted → feasible (projection visible, executable false throughout)", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    let counterpartyEntries: CounterpartyEntry[] = [];
    const offers: PayswapRouteParticipantOffer[] = [];
    // 注册表诚实模拟：offer 声明按 routeId 归属 —— 同一声明对象只对首次探取
    // 浮出一次（生产 read-half 按 routeId 过滤，同一对象不会重复进入引擎输入；
    // 两个 intent 的候选探取不得重复计数同一声明）。
    const surfacedOffers = new Set<PayswapRouteParticipantOffer>();
    const runtime = createPayswapIntentRuntime({
      ...runtimeDependencies(),
      registry: sharedRegistry,
      resolveRecipientEvidence: crossRailRecipientEvidence,
      resolveParticipants: () => [participantEvidence("bridge-v11")],
      resolveParticipantOffers: () =>
        offers.filter((o) => {
          if (surfacedOffers.has(o)) return false;
          surfacedOffers.add(o);
          return true;
        }),
      resolveCounterpartyIntents: () => counterpartyEntries,
    });
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    counterpartyEntries = [{ intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B }];

    const noOffer = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (noOffer.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(noOffer)}`);
    const nettingNoOffer = noOffer.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingNoOffer).toHaveLength(1);
    const base = nettingNoOffer[0]!;
    // 桥参与方已被 composer 归因到结算路由腿（resolveParticipants 注入）→
    // covering offer 缺席 = §6 offer-missing 阶梯态（V9 阶梯）。
    expect(base.state).toBe("awaiting_participant_offer");
    expect(base.executable).toBe(false);
    const route = base.settlementRoute;
    if (route === null) throw new Error("expected a settlement route");
    const legIds = route.legs.map((l) => l.legId);
    expect(legIds.length).toBeGreaterThan(0);

    offers.push(offerFor("bridge-v11", legIds, "1.50", "proposed"));
    const proposed = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (proposed.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(proposed)}`);
    const nettingProposed = proposed.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingProposed).toHaveLength(1);
    const proposedRow = nettingProposed[0]!;
    expect(proposedRow.state).toBe("awaiting_participant_consent");
    expect(proposedRow.executable).toBe(false);
    // V8 投影：提案事实（proposed 即投影）—— 桥参与方行携带 own-currency 投影。
    const proposedBridge = proposedRow.partyOutcomes.find((p) => p.partyKey === "bridge-v11");
    expect(proposedBridge?.role).toBe("participant_bridge");
    expect(proposedBridge?.projectedCompensation).toEqual({ value: "1.50", currency: "USD" });

    offers.length = 0;
    offers.push(offerFor("bridge-v11", legIds, "1.50", "accepted"));
    const accepted = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (accepted.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(accepted)}`);
    const nettingAccepted = accepted.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingAccepted).toHaveLength(1);
    const acceptedRow = nettingAccepted[0]!;
    expect(acceptedRow.state).toBe("feasible");
    expect(acceptedRow.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
    expect(acceptedRow.executable).toBe(false); // P6 字面量锁不变
    const acceptedBridge = acceptedRow.partyOutcomes.find((p) => p.partyKey === "bridge-v11");
    expect(acceptedBridge?.projectedCompensation).toEqual({ value: "1.50", currency: "USD" });
  });

  it("a declined covering offer invalidates the affected cross-principal proposal: typed participant_participation_declined condition, consent-outstanding state, withdrawn projection", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    let counterpartyEntries: CounterpartyEntry[] = [];
    const offers: PayswapRouteParticipantOffer[] = [];
    // 注册表诚实模拟（同上 —— 同一声明对象只浮出一次）。
    const surfacedOffers = new Set<PayswapRouteParticipantOffer>();
    const runtime = createPayswapIntentRuntime({
      ...runtimeDependencies(),
      registry: sharedRegistry,
      resolveRecipientEvidence: crossRailRecipientEvidence,
      resolveParticipants: () => [participantEvidence("bridge-v11-d")],
      resolveParticipantOffers: () =>
        offers.filter((o) => {
          if (surfacedOffers.has(o)) return false;
          surfacedOffers.add(o);
          return true;
        }),
      resolveCounterpartyIntents: () => counterpartyEntries,
    });
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    counterpartyEntries = [{ intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B }];

    const baseWire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (baseWire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(baseWire)}`);
    const nettingBase = baseWire.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingBase).toHaveLength(1);
    const route = nettingBase[0]!.settlementRoute;
    if (route === null) throw new Error("expected a settlement route");
    const legIds = route.legs.map((l) => l.legId);

    offers.push(offerFor("bridge-v11-d", legIds, "1.50", "declined"));
    const declined = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (declined.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(declined)}`);
    const nettingDeclined = declined.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingDeclined).toHaveLength(1);
    const declinedRow = nettingDeclined[0]!;
    // V9 拒绝语义：拒绝的 covering offer 使受影响提案失效 —— typed 条件在列、
    // 状态不落到 feasible、V8 投影撤销。
    expect(declinedRow.conditions.some((c) => c.kind === "participant_participation_declined")).toBe(true);
    expect(declinedRow.state).toBe("awaiting_participant_consent");
    expect(declinedRow.executable).toBe(false);
    expect(
      declinedRow.partyOutcomes.find((p) => p.partyKey === "bridge-v11-d")?.projectedCompensation,
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// wave T —— 正式交接 §3 mandatory production rows（round-A audit 第 4 节 T-B1/
// T-B5；shared CONTRACT「P6 wave T」）：expired offer 在生产发现面失效（typed 披露
// + stale 阶梯态 + 投影撤销）；两个等价机会的确定性排序（production face）。
// ---------------------------------------------------------------------------

function offerWithExpiry(
  participantId: string,
  legIds: readonly string[],
  compensation: string,
  status: "proposed" | "accepted" | "declined",
  expiresAt?: string,
): PayswapRouteParticipantOffer {
  return {
    ...offerFor(participantId, legIds, compensation, status),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

describe("P6 wave T — production expired-offer filter and deterministic tie (formal handoff §3)", () => {
  it("T-B1 an expired covering offer is filtered by production discovery: typed participant_offer_expired disclosure, expired_or_stale state, projection and consent withdrawn", async () => {
    const sharedRegistry = createPayswapIntentRegistry();
    let counterpartyEntries: CounterpartyEntry[] = [];
    const offers: PayswapRouteParticipantOffer[] = [];
    const surfacedOffers = new Set<PayswapRouteParticipantOffer>();
    const runtime = createPayswapIntentRuntime({
      ...runtimeDependencies(),
      registry: sharedRegistry,
      resolveRecipientEvidence: crossRailRecipientEvidence,
      resolveParticipants: () => [participantEvidence("bridge-t1")],
      resolveParticipantOffers: () =>
        offers.filter((o) => {
          if (surfacedOffers.has(o)) return false;
          surfacedOffers.add(o);
          return true;
        }),
      resolveCounterpartyIntents: () => counterpartyEntries,
    });
    const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
    if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
    const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
    if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
    counterpartyEntries = [{ intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B }];

    const baseWire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (baseWire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(baseWire)}`);
    const nettingBase = baseWire.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingBase).toHaveLength(1);
    const route = nettingBase[0]!.settlementRoute;
    if (route === null) throw new Error("expected a settlement route");
    const legIds = route.legs.map((l) => l.legId);

    // 已过期（NOW 之前）的 proposed covering offer —— 生产发现必须失效它。
    offers.push(offerWithExpiry("bridge-t1", legIds, "1.50", "proposed", "2026-12-01T00:00:00.000Z"));
    const expired = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (expired.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(expired)}`);
    const nettingExpired = expired.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingExpired).toHaveLength(1);
    const expiredRow = nettingExpired[0]!;
    // V9 阶梯 stale 最优先：失效的承诺是时间事实 —— expired_or_stale（不是
    // awaiting_participant_consent，也不得 feasible）。
    expect(expiredRow.state).toBe("expired_or_stale");
    expect(expiredRow.executable).toBe(false);
    // typed 披露（§3 offer contract「Expiry and freshness」—— 失效显式呈现）。
    const expiredCondition = expiredRow.conditions.find((c) => c.kind === "participant_offer_expired");
    expect(expiredCondition).toBeDefined();
    expect(expiredCondition?.satisfied).toBe(false);
    expect(expiredCondition?.subjectRef).toBe("bridge-t1");
    // V8 投影随失效撤销（失效 offer 不再是活的覆盖）；同意未决。
    expect(
      expiredRow.partyOutcomes.find((p) => p.partyKey === "bridge-t1")?.projectedCompensation,
    ).toBeUndefined();
    expect(expiredRow.partyOutcomes.find((p) => p.partyKey === "bridge-t1")?.consentSatisfied).toBe(false);

    // 未过期控制：同一 offer 形状（无 expiresAt）照旧 awaiting_participant_consent + 投影在列。
    offers.length = 0;
    surfacedOffers.clear();
    offers.push(offerFor("bridge-t1", legIds, "1.50", "proposed"));
    const live = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
    if (live.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(live)}`);
    const nettingLive = live.opportunities.filter(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(nettingLive).toHaveLength(1);
    expect(nettingLive[0]!.state).toBe("awaiting_participant_consent");
    expect(
      nettingLive[0]!.partyOutcomes.find((p) => p.partyKey === "bridge-t1")?.projectedCompensation,
    ).toEqual({ value: "1.50", currency: "USD" });
  });

  it("T-B5 two equivalent opportunities rank deterministically through the production face (order independent of participant enumeration order, stable across identical runtimes)", async () => {
    // 两个等价 rail_bridge（除 participantId 外逐字相同）→ 两个等价的
    // participant_assisted 机会 —— 排序键全部相同，tie 落 opportunityId 字典序；
    // 参与方枚举序（[t1,t2] vs [t2,t1]）不得影响产出。
    const build = async (participantOrder: readonly ["bridge-t1", "bridge-t2"] | readonly ["bridge-t2", "bridge-t1"]) => {
      const sharedRegistry = createPayswapIntentRegistry();
      let counterpartyEntries: CounterpartyEntry[] = [];
      const runtime = createPayswapIntentRuntime({
        ...runtimeDependencies(),
        registry: sharedRegistry,
        resolveRecipientEvidence: crossRailRecipientEvidence,
        resolveParticipants: () => participantOrder.map((id) => participantEvidence(id)),
        resolveCounterpartyIntents: () => counterpartyEntries,
      });
      const compiledA = await runtime.compile(sendDraft("principal-b", "100.00"), "sess-a");
      if (compiledA.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledA)}`);
      const compiledB = await runtime.compile(sendDraft("principal-a", "40.00"), "sess-b");
      if (compiledB.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiledB)}`);
      counterpartyEntries = [{ intent: sharedRegistry.latest(compiledB.intentId)!, scope: SCOPE_B }];
      const wire = await runtime.discoverOpportunities(compiledA.intentId, "sess-a");
      if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
      return wire;
    };

    const wireOne = await build(["bridge-t1", "bridge-t2"]);
    const wireTwo = await build(["bridge-t2", "bridge-t1"]);
    const assistedOne = wireOne.opportunities.filter((o) => o.kind === "participant_assisted");
    expect(assistedOne).toHaveLength(2);
    // 等价性：两个机会排序键全同（无 offers → 同一阶梯态；economics/metrics 同形）。
    expect(assistedOne.map((o) => o.state)).toEqual([
      "awaiting_participant_offer",
      "awaiting_participant_offer",
    ]);
    // 确定性 tie-break：输出按 opportunityId 升序（全序，无并列歧义）。
    const ids = assistedOne.map((o) => o.opportunityId);
    expect([...ids].sort()).toEqual(ids);
    // 参与方枚举序不影响产出（composer 对参与方排序；排序对候选集确定性），
    // 且跨实例同输入逐字同输出。
    expect(wireTwo).toEqual(wireOne);
  });
});
