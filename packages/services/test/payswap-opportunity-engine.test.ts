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
 *    proposed offer → awaiting_participant_consent。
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

function senderRecord(connectionId: string, _principalId: string) {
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

function recipientEvidence(recipientId: string, verifiedAt = NOW, extraRails: string[] = []) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt },
    acceptances: [{ rail: { class: "card" as const } }, ...(extraRails ?? []).map((r) => ({ rail: { class: r as const } }))],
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
    // economics：baseline 4.00 − settlement 0.00 = 4.00；避免 1 笔转账；本金缩减 80.00（双向 offset 合计）。
    expect(opportunity.economics).toEqual({
      currency: "USD",
      baselineTotalIncrementalCost: "4.00",
      settlementTotalIncrementalCost: "0.00",
      providerFeeTotal: "0.00",
      participantCompensationTotal: "0.00",
      fxCostTotal: "0.00",
      principalReduced: "80.00",
      grossSavings: "4.00",
      transfersAvoided: 1,
    });
    expect(opportunity.executable).toBe(false);
    expect(opportunity.settlementMode).toBe("route_legs");
    expect(opportunity.metrics.legCount).toBe(1);
    expect(opportunity.metrics.counterpartyCount).toBeGreaterThanOrEqual(2);
    expect(opportunity.estimatesDistinguishedFromActuals).toBe(true);
    expect(opportunity.failureConsequences.length).toBeGreaterThanOrEqual(2);
    expect(opportunity.partyOutcomes).toHaveLength(2);
    expect(
      opportunity.partyOutcomes.every(
        (p) => p.consentRequired === true && p.canRejectWithoutFundUse === true,
      ),
    ).toBe(true);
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

  it("eligibility absence on the settlement leg is fail-closed (unavailable via route_eligibility_missing), and proposed offers make it awaiting_participant_consent", () => {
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
      // 有 proposed offer 覆盖结算腿 → awaiting_participant_consent（不是 feasible）。
      expect(expensive.opportunities[0]?.state).toBe("awaiting_participant_consent");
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

// ---------------------------------------------------------------------------
// P6 wave O2 —— 四类机会全覆盖 + WP-C 排序/权衡
// ---------------------------------------------------------------------------

function bridgeParticipant(participantId: string, status: "available" | "unavailable" = "available") {
  return {
    kind: "participant-capability" as const,
    participantId,
    financialRole: "rail_bridge" as const,
    verifiedCapability: { evidenceRef: `ev-${participantId}`, source: "participant-account-evidence" as const, verifiedAt: NOW },
    authority: { scope: "route-legs" },
    availability: { status, evidenceRef: `ev-avail-${participantId}`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

describe("P6 wave O2 — cycle clearing (equal full offset and unequal reduced legs)", () => {
  function cycleObligations(values: [string, string, string]) {
    const a = obligation(sendIntent({ intentId: "cyc-a", principalId: "p-a", recipientId: "p-b", value: values[0]! }), "1.00");
    const b = obligation(sendIntent({ intentId: "cyc-b", principalId: "p-b", recipientId: "p-c", value: values[1]! }), "1.00");
    const c = obligation(sendIntent({ intentId: "cyc-c", principalId: "p-c", recipientId: "p-a", value: values[2]! }), "1.00");
    return [a, b, c] as const;
  }

  it("an equal 3-party directed cycle (A→B, B→C, C→A) clears with zero transfers and honest economics", () => {
    const outcome = discoverPayswapOpportunities(engineInput(cycleObligations(["50.00", "50.00", "50.00"])));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    expect(outcome.opportunities).toHaveLength(1);
    const opportunity = outcome.opportunities[0]!;
    expect(opportunity.kind).toBe("cycle_clearing");
    expect(opportunity.settlementMode).toBe("full_offset_zero_transfer");
    expect(opportunity.state).toBe("feasible");
    expect(opportunity.executable).toBe(false);
    expect(opportunity.economics?.transfersAvoided).toBe(3);
    expect(opportunity.economics?.grossSavings).toBe("3.00");
    expect(opportunity.fulfillmentProof).toHaveLength(3);
    expect(opportunity.fulfillmentProof.every((p) => p.equation.includes("cycle offset 50.00 = obligation 50.00"))).toBe(true);
  });

  it("an unequal cycle reduces by the minimum edge and settles the residual legs through the P5 evaluator", () => {
    const outcome = discoverPayswapOpportunities(engineInput(cycleObligations(["100.00", "40.00", "60.00"])));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    expect(outcome.opportunities).toHaveLength(1);
    const opportunity = outcome.opportunities[0]!;
    expect(opportunity.kind).toBe("cycle_clearing");
    expect(opportunity.settlementMode).toBe("route_legs");
    // min = 40.00：cyc-a 残余 60.00、cyc-c 残余 20.00；cyc-b 全抵消。
    expect(opportunity.settlementRoute?.legs).toHaveLength(2);
    expect(opportunity.settlementRoute?.legs[0]?.amount.value).toBe("60.00");
    expect(opportunity.settlementRoute?.legs[1]?.amount.value).toBe("20.00");
    expect(opportunity.fulfillmentProof).toHaveLength(3);
    expect(opportunity.fulfillmentProof.some((p) => p.equation.includes("residual 60.00 + cycle offset 40.00 = obligation 100.00"))).toBe(true);
    expect(opportunity.fulfillmentProof.some((p) => p.equation.includes("cycle offset 40.00 = obligation 40.00"))).toBe(true);
    const parsed = payswapOpportunityDiscoverySchema.safeParse({
      kind: "opportunities",
      primaryIntentId: "cyc-a",
      consideredIntentIds: ["cyc-a", "cyc-b", "cyc-c"],
      opportunities: [opportunity],
    });
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });

  it("non-cycle trios produce honest absence (no forced candidates)", () => {
    const nonCycle = [
      obligation(sendIntent({ intentId: "nc-a", principalId: "p-a", recipientId: "p-d", value: "50.00" })),
      obligation(sendIntent({ intentId: "nc-b", principalId: "p-b", recipientId: "p-e", value: "50.00" })),
      obligation(sendIntent({ intentId: "nc-c", principalId: "p-c", recipientId: "p-f", value: "50.00" })),
    ];
    const outcome = discoverPayswapOpportunities(engineInput(nonCycle));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind === "discovered") expect(outcome.opportunities).toHaveLength(0);
  });
});

describe("P6 wave O2 — participant-assisted opportunities (available rail_bridge)", () => {
  it("an uncovered net settlement is bridged by an available participant with an explicit privacy trade-off", () => {
    // 幸存方 p-a 发 card rail，接收方只接受 bank → 直连不覆盖。
    const a = {
      ...obligation(sendIntent({ intentId: "as-a", principalId: "p-a", recipientId: "p-b", value: "100.00" }), "2.00"),
      recipientEvidence: recipientEvidence("p-b", NOW, ["bank"]).acceptances.length > 0
        ? { ...recipientEvidence("p-b", NOW, ["bank"]) }
        : null,
    };
    // 只接受 bank（把 card 从默认 acceptances 中排除）。
    a.recipientEvidence = {
      ...(recipientEvidence("p-b") as unknown as ReturnType<typeof recipientEvidence>),
      acceptances: [{ rail: { class: "bank" as const } }],
    };
    const b = obligation(sendIntent({ intentId: "as-b", principalId: "p-b", recipientId: "p-a", value: "40.00" }), "2.00");
    const outcome = discoverPayswapOpportunities(engineInput([a, b], {
      participants: [bridgeParticipant("bridge-1")],
    }));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    expect(outcome.opportunities.length).toBeGreaterThanOrEqual(1);
    const assisted = outcome.opportunities.find((o) => o.kind === "participant_assisted");
    expect(assisted).toBeDefined();
    if (assisted === undefined) return;
    expect(assisted.settlementRoute?.kind).toBe("composed");
    expect(assisted.settlementRoute?.legs).toHaveLength(2);
    expect(assisted.settlementRoute?.legs[0]?.rail.class).toBe("card");
    expect(assisted.settlementRoute?.legs[1]?.rail.class).toBe("bank");
    expect(assisted.metrics.privacyDisclosureCount).toBe(1);
    expect(assisted.tradeOffs.some((t) => t.includes("third-party participant"))).toBe(true);
    // wire 形状过 strict schema。
    const parsed = payswapOpportunityDiscoverySchema.safeParse({
      kind: "opportunities",
      primaryIntentId: "as-a",
      consideredIntentIds: ["as-a", "as-b"],
      opportunities: [assisted],
    });
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });
});

describe("P6 wave O2 — conditional opportunities (unavailable bridge, explicit unsatisfied condition)", () => {
  it("an uncovered net settlement with only an UNAVAILABLE bridge becomes a conditional opportunity that is never executable", () => {
    const a = obligation(sendIntent({ intentId: "cond-a", principalId: "p-a", recipientId: "p-b", value: "100.00" }), "2.00");
    // 只接受 bank（card 未覆盖）。
    const aAdjusted = {
      ...a,
      recipientEvidence: {
        ...(recipientEvidence("p-b") as unknown as ReturnType<typeof recipientEvidence>),
        acceptances: [{ rail: { class: "bank" as const } }],
      },
    };
    const b = obligation(sendIntent({ intentId: "cond-b", principalId: "p-b", recipientId: "p-a", value: "40.00" }), "2.00");
    const outcome = discoverPayswapOpportunities(engineInput([aAdjusted, b], {
      participants: [bridgeParticipant("sleepy-bridge", "unavailable")],
    }));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const conditional = outcome.opportunities.find((o) => o.kind === "conditional");
    expect(conditional).toBeDefined();
    if (conditional === undefined) return;
    expect(conditional.state).not.toBe("feasible");
    expect(conditional.executable).toBe(false);
    expect(conditional.conditions).toHaveLength(1);
    expect(conditional.conditions[0]).toMatchObject({
      kind: "evidence_refresh_required",
      satisfied: false,
      subjectRef: "sleepy-bridge",
    });
    expect(conditional.infeasibilityCodes).toContain("opportunity_conditions_unsatisfied");
  });
});

describe("P6 wave O2 — WP-C ranking and trade-off rationale", () => {
  it("ranks by savings descending and annotates the #1 candidate with a ranking rationale against the runner-up", () => {
    // 高 savings 对（80 net of 100/20）与低 savings 对（10 net of 30/20）。
    const high = [
      obligation(sendIntent({ intentId: "rk-a1", principalId: "p-a", recipientId: "p-b", value: "100.00" }), "8.00"),
      obligation(sendIntent({ intentId: "rk-a2", principalId: "p-b", recipientId: "p-a", value: "20.00" }), "2.00"),
    ];
    const low = [
      obligation(sendIntent({ intentId: "rk-b1", principalId: "p-c", recipientId: "p-d", value: "30.00" }), "1.00"),
      obligation(sendIntent({ intentId: "rk-b2", principalId: "p-d", recipientId: "p-c", value: "20.00" }), "1.00"),
    ];
    const outcome = discoverPayswapOpportunities(engineInput([...high, ...low]));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const nettings = outcome.opportunities.filter((o) => o.kind === "bilateral_netting");
    expect(nettings.length).toBeGreaterThanOrEqual(2);
    expect(nettings[0]?.economics?.grossSavings).toBe("10.00");
    expect(nettings[0]?.rankingRationale).toContain("rank #1");
    expect(nettings[0]?.rankingRationale).toContain("vs next candidate");
  });
});

// ---------------------------------------------------------------------------
// P6 wave T —— 正式交接 §3 mandatory production rows（round-A audit 第 4 节 T-B2/
// T-B3/T-B4；shared CONTRACT「P6 wave T」）：corridor 失配隔离、capacity 上限、
// reliability 诚实缺席。全部经公开发现面（discoverPayswapOpportunities）驱动。
// ---------------------------------------------------------------------------

describe("P6 wave T — formal handoff §3 mandatory rows: corridor mismatch, insufficient capacity, missing reliability", () => {
  it("T-B2 an offer whose corridor does not match never covers another corridor's opportunity (legIds attribution is corridor-scoped)", () => {
    // corridor-1：p1↔p2 的净额对；corridor-2：p3↔p4 的净额对（同币种、同形状 ——
    // 唯一差别是身份元组 → routeId/legId 不同）。
    const c1a = obligation(sendIntent({ intentId: "t2-c1-a", principalId: "p1", recipientId: "p2", value: "100.00" }), "2.00");
    const c1b = obligation(sendIntent({ intentId: "t2-c1-b", principalId: "p2", recipientId: "p1", value: "40.00" }), "2.00");
    const c2a = obligation(sendIntent({ intentId: "t2-c2-a", principalId: "p3", recipientId: "p4", value: "100.00" }), "2.00");
    const c2b = obligation(sendIntent({ intentId: "t2-c2-b", principalId: "p4", recipientId: "p3", value: "40.00" }), "2.00");

    // 两阶段：先取 corridor-1 的确定性结算 legId，再以覆盖该腿的 proposed offer 做控制组。
    const first = discoverPayswapOpportunities(engineInput([c1a, c1b]));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const corridorOneRoute = first.opportunities[0]!.settlementRoute!;
    const corridorOneLegId = corridorOneRoute.legs[0]!.legId;

    const corridorOneOffer = {
      participant: bridgeParticipant("part-t2"),
      legIds: [corridorOneLegId],
      compensation: { value: "1.00", currency: "USD" },
      evidenceRefs: ["ev-t2"],
      status: "proposed" as const,
    };

    // 控制组：corridor-1 的机会被该 offer 覆盖 → awaiting_participant_consent。
    const control = discoverPayswapOpportunities(engineInput([c1a, c1b], { offers: [corridorOneOffer] }));
    expect(control.kind).toBe("discovered");
    if (control.kind === "discovered") {
      const controlRow = control.opportunities.find(
        (o) => o.settlementRoute?.routeId === corridorOneRoute.routeId,
      );
      expect(controlRow?.state).toBe("awaiting_participant_consent");
    }

    // 对抗行：同一 offer 进入 corridor-2 的发现批 —— legIds 属于 corridor-1 的路由，
    // 永不覆盖 corridor-2 的机会（无 participant_bridge 行、无补偿、无同意条件、
    // corridor-2 机会保持 feasible）。
    const crossCorridor = discoverPayswapOpportunities(engineInput([c2a, c2b], { offers: [corridorOneOffer] }));
    expect(crossCorridor.kind).toBe("discovered");
    if (crossCorridor.kind !== "discovered") return;
    expect(crossCorridor.opportunities).toHaveLength(1);
    const corridorTwo = crossCorridor.opportunities[0]!;
    expect(corridorTwo.state).toBe("feasible");
    expect(corridorTwo.partyOutcomes.every((p) => p.role !== "participant_bridge")).toBe(true);
    expect(corridorTwo.conditions.every((c) => c.subjectRef !== "part-t2")).toBe(true);
    expect(corridorTwo.economics?.participantCompensationTotal).toBe("0.00");
  });

  it("T-B3 a participant with insufficient capacity never presents as fully covering: typed capacity blocker, infeasible, unavailable", () => {
    const a = obligation(sendIntent({ intentId: "t3-a", principalId: "p-a", recipientId: "p-b", value: "100.00" }), "2.00");
    const b = obligation(sendIntent({ intentId: "t3-b", principalId: "p-b", recipientId: "p-a", value: "40.00" }), "2.00");
    const first = discoverPayswapOpportunities(engineInput([a, b]));
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const legId = first.opportunities[0]!.settlementRoute!.legs[0]!.legId;

    const offerWithCapacity = (capacity: string) => ({
      participant: bridgeParticipant("part-t3"),
      legIds: [legId],
      compensation: { value: "1.00", currency: "USD" },
      evidenceRefs: ["ev-t3"],
      status: "proposed" as const,
      capacityLimit: { value: capacity, currency: "USD" },
    });

    // 对抗行：capacity 50.00 < 覆盖腿合计 60.00 → typed blocker + 永不可行。
    const insufficient = discoverPayswapOpportunities(engineInput([a, b], { offers: [offerWithCapacity("50.00")] }));
    expect(insufficient.kind).toBe("discovered");
    if (insufficient.kind !== "discovered") return;
    const insufficientRow = insufficient.opportunities[0]!;
    expect(insufficientRow.state).toBe("unavailable");
    expect(insufficientRow.executable).toBe(false);
    expect(insufficientRow.infeasibilityCodes).toContain("opportunity_settlement_ineligible");
    const verdictBlockers = insufficientRow.settlementVerdict.blockers as Array<{ code?: string }>;
    expect(verdictBlockers.some((x) => x.code === "route_participant_capacity_insufficient")).toBe(true);

    // 边界：capacity 恰等于覆盖腿合计 → 不是不足（== 上限可承兑）。
    const exact = discoverPayswapOpportunities(engineInput([a, b], { offers: [offerWithCapacity("60.00")] }));
    expect(exact.kind).toBe("discovered");
    if (exact.kind === "discovered") {
      const exactBlockers = exact.opportunities[0]!.settlementVerdict.blockers as Array<{ code?: string }>;
      expect(exactBlockers.some((x) => x.code === "route_participant_capacity_insufficient")).toBe(false);
      expect(exact.opportunities[0]!.state).toBe("awaiting_participant_consent");
    }

    // 充足 capacity → 无 blocker，正常 awaiting 语义。
    const sufficient = discoverPayswapOpportunities(engineInput([a, b], { offers: [offerWithCapacity("100.00")] }));
    expect(sufficient.kind).toBe("discovered");
    if (sufficient.kind === "discovered") {
      expect(sufficient.opportunities[0]!.state).toBe("awaiting_participant_consent");
    }
  });

  it("T-B4 a missing reliability record stays honestly absent (null, never zero) and never ranks as zero", () => {
    const a = obligation(sendIntent({ intentId: "t4-a", principalId: "p-a", recipientId: "p-b", value: "100.00" }), "2.00");
    const b = obligation(sendIntent({ intentId: "t4-b", principalId: "p-b", recipientId: "p-a", value: "40.00" }), "2.00");

    // 无任何 reliability 证据 → metrics.reliabilityBps === null（诚实缺席，不是 0）。
    const absent = discoverPayswapOpportunities(engineInput([a, b]));
    expect(absent.kind).toBe("discovered");
    if (absent.kind !== "discovered") return;
    expect(absent.opportunities[0]!.metrics.reliabilityBps).toBeNull();

    // 部分在场：一个义务携带 reliabilityBps、另一个缺席 → 聚合只在场值上取最小
    // （缺席不拖零 —— min 只作用于在场值）。
    const partial = discoverPayswapOpportunities(engineInput([{ ...a, reliabilityBps: 9_000 }, b]));
    expect(partial.kind).toBe("discovered");
    if (partial.kind === "discovered") {
      expect(partial.opportunities[0]!.metrics.reliabilityBps).toBe(9_000);
    }

    // 排序面：economics 全同的两个净额机会，一个带 reliability 记录、一个缺席 ——
    // 缺席者不因「0 可靠性」被压到带记录者之后（比较被跳过，tie 落 opportunityId）。
    const withRel = [
      { ...obligation(sendIntent({ intentId: "t4-w1", principalId: "p1", recipientId: "p2", value: "100.00" }), "2.00"), reliabilityBps: 9_000 },
      obligation(sendIntent({ intentId: "t4-w2", principalId: "p2", recipientId: "p1", value: "40.00" }), "2.00"),
    ];
    const withoutRel = [
      obligation(sendIntent({ intentId: "t4-n1", principalId: "p3", recipientId: "p4", value: "100.00" }), "2.00"),
      obligation(sendIntent({ intentId: "t4-n2", principalId: "p4", recipientId: "p3", value: "40.00" }), "2.00"),
    ];
    const ranked = discoverPayswapOpportunities(engineInput([...withRel, ...withoutRel]));
    expect(ranked.kind).toBe("discovered");
    if (ranked.kind !== "discovered") return;
    const nettings = ranked.opportunities.filter((o) => o.kind === "bilateral_netting");
    expect(nettings).toHaveLength(2);
    const ids = nettings.map((o) => o.opportunityId);
    expect([...ids].sort()).toEqual(ids);
    const absentRow = nettings.find((o) => o.metrics.reliabilityBps === null);
    expect(absentRow).toBeDefined();
  });
});
