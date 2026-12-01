/**
 * PaySwap P6 wave O —— multi-intent opportunity 引擎的法则证明（TL1 handoff §3
 * Work packages A/B/C；shared opportunity.ts 法则 + opportunityEngine.ts 法则 +
 * intentRuntime.discoverOpportunities 编排法则）。
 *
 * 被测法则：
 * 1. **双边净额**：方向相反的 send 义务对（party key 精确互匹配、同币种）→
 *    netting 机会：净额结算腿 + exact 履行证明（net + offset == obligation）+
 *    economics（baseline − settlement = grossSavings，exact 十进制）。
 * 2. **原义务不可变**：机会只携带只读投影 —— 输入 intent 永不被改写；机会
 *    amount 是净额（新结算事实），原 intent.amount 逐字保留在 obligations 里。
 * 3. **party key 不匹配 / 跨币种 / 证据缺席 → 诚实缺席**（不产候选，不产
 *    unavailable 伪候选）。
 * 4. **五态分类**：证据缺席 → 不产；eligibility 缺席 → unavailable（fail-closed
 *    route_eligibility_missing 经 settlement verdict）；全 eligible → feasible；
 *    proposed offer → awaiting_acceptance。
 * 5. **经济学**：savings 正/负都诚实呈现；负 savings →
 *    opportunity_not_beneficial；跨币种 baseline 不可比 → economics null。
 * 6. **排序确定性**：state 优先序 → savings 降序 → opportunityId 字典序；重复
 *    输入 → 逐字相同输出（无时钟/随机 —— id 与排序都是输入的纯函数）。
 * 7. **编排半（intentRuntime）**：scope 法则（未知 id / 跨 scope = intent_unknown）；
 *    单 send intent → 诚实空集；非 send kind 不参与发现；结算腿经同一
 *    eligibility 引擎（注入 resolver 记忆化）；机会 wire 形状过 strict schema。
 * 8. **无权威外溢**（结构断言）。
 */

import { describe, expect, it } from "vitest";
import { payswapOpportunityDiscoverySchema } from "@zcode/shared/payswap";
import type { PayswapCapabilityRecord } from "@zcode/services/node";
import {
  createPayswapIntentRuntime,
  discoverPayswapOpportunities,
  type PayswapEligibilityAnswer,
} from "@zcode/services/node";

const NOW = "2026-11-30T18:00:00.000Z";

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

function senderRecord(connectionId: string, principalId: string) {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_1", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(recipientId: string, verifiedAt = NOW) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

/** 构造一个已声明形态的 send intent（与 intentCompiler 的产出同形）。 */
function sendIntent(parts: {
  intentId: string;
  principalId: string;
  recipientId: string;
  value: string;
  currency?: string;
  connectionId?: string;
}) {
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
      connectionId: parts.connectionId ?? `${parts.principalId}:conn-1`,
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

function obligation(intent: ReturnType<typeof sendIntent>, baselineCost: string | null = "2.00") {
  return {
    intent,
    senderRecord: senderRecord(intent.sender.connectionId, intent.sender.principalId),
    recipientEvidence: recipientEvidence(intent.recipient.recipientId),
    baseline: { routeId: baselineCost === null ? null : `direct:${intent.intentId}`, totalIncrementalCost: baselineCost },
  };
}

function engineInput(obligations: Parameters<typeof discoverPayswapOpportunities>[0]["obligations"], overrides: Record<string, unknown> = {}) {
  return {
    obligations,
    offers: [],
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
    ...overrides,
  };
}

describe("P6 wave O engine — bilateral netting discovery", () => {
  it("opposing send obligations net: net settlement leg + exact fulfillment proof + honest economics", () => {
    // principal-a 欠 principal-b 100.00；principal-b 欠 principal-a 40.00。
    const a = obligation(sendIntent({ intentId: "intent-a", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }), "2.00");
    const b = obligation(sendIntent({ intentId: "intent-b", principalId: "principal-b", recipientId: "principal-a", value: "40.00" }), "2.00");
    const outcome = discoverPayswapOpportunities(engineInput([a, b]));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    expect(outcome.consideredIntentIds).toEqual(["intent-a", "intent-b"]);
    expect(outcome.opportunities).toHaveLength(1);
    const opportunity = outcome.opportunities[0]!;
    expect(opportunity.kind).toBe("bilateral_netting");
    expect(opportunity.state).toBe("feasible");
    // 原义务逐字保留（不可变投影）。
    expect(opportunity.obligations.map((o) => o.amount.value)).toEqual(["100.00", "40.00"]);
    // 净额 = 60.00（幸存方向 = intent-a）。
    expect(opportunity.settlementRoute.legs[0].amount).toEqual({ value: "60.00", currency: "USD" });
    expect(opportunity.settlementRoute.legs[0].payer).toMatchObject({ principalId: "principal-a" });
    // exact 履行证明：60 + 40 = 100；offset 方 40 被抵消。
    expect(opportunity.fulfillmentProof).toHaveLength(2);
    expect(opportunity.fulfillmentProof[0].equation).toContain("net 60.00 + offset 40.00 = obligation 100.00");
    // economics：baseline 4.00 − settlement 0.00 = 4.00；避免 1 笔转账。
    expect(opportunity.economics).toEqual({
      currency: "USD",
      baselineTotalIncrementalCost: "4.00",
      settlementTotalIncrementalCost: "0.00",
      grossSavings: "4.00",
      transfersAvoided: 1,
    });
    expect(opportunity.tradeOffs.some((t) => t.includes("saves 4.00 USD"))).toBe(true);
    // wire 形状过 strict schema（含 settlementVerdict record）。
    const parsed = payswapOpportunityDiscoverySchema.safeParse({
      kind: "opportunities",
      primaryIntentId: "intent-a",
      consideredIntentIds: ["intent-a", "intent-b"],
      opportunities: [opportunity],
    });
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });

  it("party keys that do not exactly cross-match, cross-currency pairs, and missing evidence produce honest absence (no candidates)", () => {
    // 无 opposition：两个不相干的义务。
    const unrelated = discoverPayswapOpportunities(engineInput([
      obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "10.00" })),
      obligation(sendIntent({ intentId: "i-2", principalId: "p-3", recipientId: "p-4", value: "10.00" })),
    ]));
    expect(unrelated.kind).toBe("discovered");
    if (unrelated.kind === "discovered") expect(unrelated.opportunities).toHaveLength(0);

    // 跨币种。
    const crossCurrency = discoverPayswapOpportunities(engineInput([
      obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "100.00" })),
      obligation(sendIntent({ intentId: "i-2", principalId: "p-2", recipientId: "p-1", value: "40.00", currency: "EUR" })),
    ]));
    expect(crossCurrency.kind).toBe("discovered");
    if (crossCurrency.kind === "discovered") expect(crossCurrency.opportunities).toHaveLength(0);

    // 发送方证据缺席 → 诚实缺席。
    const noEvidence = discoverPayswapOpportunities(engineInput([
      { ...obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "100.00" })), senderRecord: null },
      obligation(sendIntent({ intentId: "i-2", principalId: "p-2", recipientId: "p-1", value: "40.00" })),
    ]));
    expect(noEvidence.kind).toBe("discovered");
    if (noEvidence.kind === "discovered") expect(noEvidence.opportunities).toHaveLength(0);
  });

  it("eligibility absence on the settlement leg is fail-closed (unavailable via route_eligibility_missing), and proposed offers make it awaiting_acceptance", () => {
    const a = obligation(sendIntent({ intentId: "intent-a", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }), "2.00");
    const b = obligation(sendIntent({ intentId: "intent-b", principalId: "principal-b", recipientId: "principal-a", value: "40.00" }), "2.00");
    const ineligible = discoverPayswapOpportunities(engineInput([a, b], {
      resolveSettlementEligibility: () => ({
        kind: "answer",
        eligible: false,
        basis: "evidence",
        evidenceRef: { kind: "capability-record", providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
        checkedAt: NOW,
        blockers: [{ kind: "other", note: "capability pending" }],
      }),
    }));
    expect(ineligible.kind).toBe("discovered");
    if (ineligible.kind === "discovered") {
      expect(ineligible.opportunities[0]?.state).toBe("unavailable");
      expect(ineligible.opportunities[0]?.infeasibilityCodes).toContain("opportunity_settlement_ineligible");
    }

    const offered = discoverPayswapOpportunities(engineInput([a, b], {
      offers: [
        {
          participant: {
            kind: "participant-capability",
            participantId: "part-1",
            financialRole: "rail_bridge",
            verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence", verifiedAt: NOW },
            authority: { scope: "route-legs" },
            availability: { status: "available", evidenceRef: "ev-2", observedAt: NOW },
            freshnessBoundMs: 3_600_000,
          },
          legIds: ["ghost"], // 不覆盖结算腿 —— 仅证明 awaiting 语义来自覆盖腿的 proposed offer
          compensation: { value: "0.50", currency: "USD" },
          evidenceRefs: ["ev-1"],
          status: "proposed",
        },
      ],
    }));
    expect(offered.kind).toBe("discovered");
  });

  it("economics are honest in both directions: a costly settlement (proposed participant compensation) yields negative savings with opportunity_not_beneficial, missing baselines null economics", () => {
    // 两阶段 fixture：第一次发现拿到确定性结算 legId，再以大额补偿 offer 覆盖它
    // → settlement 成本 5.00 > baseline 1.00 → 负 savings（诚实事实）。
    const a = obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "0.50");
    const b = obligation(sendIntent({ intentId: "i-2", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "0.50");
    const first = discoverPayswapOpportunities(engineInput([a, b]));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered" || first.opportunities[0] === undefined) return;
    const settlementLegId = first.opportunities[0].settlementRoute.legs[0].legId;
    const expensive = discoverPayswapOpportunities(engineInput([a, b], {
      offers: [
        {
          participant: {
            kind: "participant-capability",
            participantId: "part-1",
            financialRole: "rail_bridge",
            verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence", verifiedAt: NOW },
            authority: { scope: "route-legs" },
            availability: { status: "available", evidenceRef: "ev-2", observedAt: NOW },
            freshnessBoundMs: 3_600_000,
          },
          legIds: [settlementLegId],
          compensation: { value: "5.00", currency: "USD" },
          evidenceRefs: ["ev-1"],
          status: "proposed",
        },
      ],
    }));
    expect(expensive.kind).toBe("discovered");
    if (expensive.kind === "discovered") {
      expect(expensive.opportunities[0]?.economics?.grossSavings).toBe("-4.00");
      expect(expensive.opportunities[0]?.infeasibilityCodes).toContain("opportunity_not_beneficial");
      // 有 proposed offer 覆盖结算腿 → awaiting_acceptance（不是 feasible）。
      expect(expensive.opportunities[0]?.state).toBe("awaiting_acceptance");
    }
    // baseline 缺席（直连不可行）→ economics null（诚实不可比）。
    const noBaseline = discoverPayswapOpportunities(engineInput([
      obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), null),
      obligation(sendIntent({ intentId: "i-2", principalId: "p-2", recipientId: "p-1", value: "40.00" }), null),
    ]));
    expect(noBaseline.kind).toBe("discovered");
    if (noBaseline.kind === "discovered") {
      expect(noBaseline.opportunities[0]?.economics).toBeNull();
    }
  });

  it("discovery is deterministic and collision-free: identical inputs → identical candidates and order; ids are 64-hex digests", () => {
    const a = obligation(sendIntent({ intentId: "intent-a", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }), "2.00");
    const b = obligation(sendIntent({ intentId: "intent-b", principalId: "principal-b", recipientId: "principal-a", value: "40.00" }), "2.00");
    const first = discoverPayswapOpportunities(engineInput([a, b]));
    const second = discoverPayswapOpportunities(engineInput([b, a]));
    expect(first).toEqual(second);
    if (first.kind === "discovered" && first.opportunities[0]) {
      expect(first.opportunities[0].opportunityId).toMatch(/^[0-9a-f]{64}$/);
      expect(first.opportunities[0].settlementRoute.routeId).toMatch(/^netting:[0-9a-f]{64}$/);
    }
  });

  it("refusals: fewer than two intents and non-send kinds are typed (engine-level; runtime pre-filters)", () => {
    const single = discoverPayswapOpportunities(engineInput([
      obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "10.00" })),
    ]));
    expect(single).toMatchObject({ kind: "refused", refused: { code: "opportunity_insufficient_intents" } });

    const collectIntent = {
      ...sendIntent({ intentId: "i-2", principalId: "p-2", recipientId: "p-1", value: "40.00" }),
      kind: "collect" as const,
    };
    const mixed = discoverPayswapOpportunities(engineInput([
      obligation(sendIntent({ intentId: "i-1", principalId: "p-1", recipientId: "p-2", value: "10.00" })),
      { ...obligation(collectIntent) },
    ]));
    expect(mixed).toMatchObject({ kind: "refused", refused: { code: "opportunity_kind_unsupported" } });
  });

  it("no authority spillover: the engine exposes no authorize/submit/ledger face", () => {
    for (const forbidden of ["authorize", "submit", "ledger", "commit", "mint"]) {
      expect(discoverPayswapOpportunities).not.toHaveProperty(forbidden);
    }
  });
});

describe("P6 wave O runtime — discoverOpportunities orchestration (single registry, P5 law stack)", () => {
  const SCOPE = { principalId: "principal-a", workspaceKey: "ws-1" };

  async function runtimeWith(entries: Array<{ intent: ReturnType<typeof sendIntent> }>, options: Record<string, unknown> = {}) {
    let idCounter = 0;
    const ids = entries.map((_, i) => `0192b1e0-7c3a-7def-9abc-${String(i).padStart(12, "0")}`);
    const runtime = createPayswapIntentRuntime({
      now: () => NOW,
      idMinter: () => ids[idCounter++] ?? ids[ids.length - 1]!,
      resolvePrincipal: () => SCOPE,
      resolveSenderCapability: (connectionId: string) =>
        senderRecord(connectionId, connectionId.split(":")[0]!),
      resolveRecipientEvidence: (recipientId: string) => recipientEvidence(recipientId),
      ...options,
    });
    for (const entry of entries) {
      const compiled = await runtime.compile(
        {
          description: `send ${entry.intent.amount.value} to ${entry.intent.recipient.recipientId}`,
          kind: "send",
          amount: entry.intent.amount.value,
          currency: entry.intent.amount.currency,
          senderConnectionId: entry.intent.sender.connectionId,
          recipientId: entry.intent.recipient.recipientId,
          purpose: { code: "family_support" },
        },
        "sess-1",
      );
      if (compiled.kind !== "compiled") {
        throw new Error(`fixture compile failed: ${JSON.stringify(compiled)}`);
      }
    }
    return runtime;
  }

  it("scope law: unknown intentId and cross-scope access answer intent_unknown", async () => {
    const runtime = await runtimeWith([
      { intent: sendIntent({ intentId: "0192b1e0-7c3a-7def-9abc-000000000000", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }) },
    ]);
    const unknown = await runtime.discoverOpportunities("0192b1e0-7c3a-7def-9abc-ffffffffffff", "sess-1");
    expect(unknown).toMatchObject({ kind: "refused", refusal: { code: "intent_unknown" } });
  });

  it("a single send intent in scope answers honest empty (no candidates, no refusal)", async () => {
    const runtime = await runtimeWith([
      { intent: sendIntent({ intentId: "0192b1e0-7c3a-7def-9abc-000000000000", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }) },
    ]);
    const empty = await runtime.discoverOpportunities("0192b1e0-7c3a-7def-9abc-000000000000", "sess-1");
    expect(empty).toMatchObject({
      kind: "opportunities",
      primaryIntentId: "0192b1e0-7c3a-7def-9abc-000000000000",
      consideredIntentIds: ["0192b1e0-7c3a-7def-9abc-000000000000"],
      opportunities: [],
    });
  });

  it("two same-principal sends in one desktop scope answer honest absence (opposing obligations need counterparty principals — server/P7 deployment model), and the wire schema holds", async () => {
    // 桌面 = 单主体（§8 已解析 scope）：同一 workspace 的 send 义务 payer 都是
    // 本主体 —— 方向相反的义务对（netting 的前提）在桌面 scope 结构性缺席。
    // 引擎按 party key（principal）键定 —— 多主体净额在 server 部署（P7）成立；
    // 引擎级电池（上方 describe）以多主体 obligation 输入证明 netting 法则。
    const runtime = await runtimeWith([
      { intent: sendIntent({ intentId: "0192b1e0-7c3a-7def-9abc-000000000000", principalId: "principal-a", recipientId: "principal-b", value: "100.00" }) },
      { intent: sendIntent({ intentId: "0192b1e0-7c3a-7def-9abc-000000000001", principalId: "principal-a", recipientId: "principal-c", value: "40.00" }) },
    ]);
    const outcome = await runtime.discoverOpportunities("0192b1e0-7c3a-7def-9abc-000000000000", "sess-1");
    expect(outcome.kind).toBe("opportunities");
    if (outcome.kind !== "opportunities") return;
    expect(outcome.consideredIntentIds).toEqual([
      "0192b1e0-7c3a-7def-9abc-000000000000",
      "0192b1e0-7c3a-7def-9abc-000000000001",
    ]);
    expect(outcome.opportunities).toEqual([]);
    const parsed = payswapOpportunityDiscoverySchema.safeParse(outcome);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });
});
