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
