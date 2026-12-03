/**
 * PaySwap wave V5 —— 机会面同意语义与桥接参与方投影的法则证明（TL2 交接评审
 * finding C；shared CONTRACT「P6 wave V5」）。
 *
 * 被测法则：
 * 1. **无 offer 的可用桥接方不得 feasible**：participant-assisted 机会的结算路由含
 *    桥接腿而注册表无任何 offer → state = awaiting_participant_offer（V9 细分：offer 缺席 ≠
 *    同意未决）+
 *    participant_acceptance_required（subjectRef = participantId）+
 *    opportunity_conditions_unsatisfied —— 参与方从未表达同意，机会不得呈现为可行。
 * 2. **accepted offer 释放 feasible**：覆盖桥接方全部服务腿的 accepted offer →
 *    bridge 行 consentSatisfied true、无 accept 条件、state feasible；「feasible ⇒
 *    每一行 consentSatisfied true」不变量成立。
 * 3. **proposed offer 把未决同意归因到桥接方**：bridge 行存在且 consentSatisfied
 *    false；净流只投影腿（补偿不是结算腿 —— 经 economics 呈现）；state
 *    awaiting_participant_consent。
 * 4. **主体行同意一致**：无参与方的 feasible netting → 每行 consentSatisfied true
 *    （恒假占位缺陷被纠正）；无参与方 → 无 participant_bridge 行。
 * 5. **全抵消零转移面**：等额互欠机会同样全行 consentSatisfied true。
 *
 * 全部经公开发现面（discoverPayswapOpportunities）驱动 —— 与生产同一入口；
 * 两阶段（先取引擎铸造的确定性 legId，再按需注入 offers）与 V4 电池同款。
 */

import { describe, expect, it } from "vitest";
import {
  discoverPayswapOpportunities,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
} from "@zcode/services/node";

const NOW = "2026-12-02T12:00:00.000Z";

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
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_v5", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(recipientId: string, railClass: "card" | "bank" | "psp_internal") {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: railClass } }],
    freshnessBoundMs: 3_600_000,
  };
}

/** 构造一个已声明形态的 send intent（与 intentCompiler 的产出同形）。 */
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

function bridgeParticipant(participantId: string, availability: "available" | "unavailable" = "available") {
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
    availability: { status: availability, evidenceRef: `ev-${participantId}-avail`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

function offerFor(
  participantId: string,
  legIds: string[],
  compensation: string,
  status: "proposed" | "accepted" | "declined" = "proposed",
) {
  return {
    participant: bridgeParticipant(participantId),
    legIds,
    compensation: { value: compensation, currency: "USD" },
    evidenceRefs: [`offer-evidence-${participantId}`],
    status,
  };
}

/** 引擎输入（与 V4/engine 电池同款 obligation 契约）。 */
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

/** 不等额对手对（survivor 100 / offset 40，净 60.00）；接收方只接受 psp_internal →
 * card 直连不覆盖 → participant-assisted 组合两腿（可用 rail_bridge 桥接方）。 */
function assistedPair() {
  return [
    obligation(sendIntent({ intentId: "cs-a", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00", "psp_internal"),
    obligation(sendIntent({ intentId: "cs-b", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00", "psp_internal"),
  ];
}

describe("P6 wave V5 — opportunity consent semantics (finding C)", () => {
  it("an available rail-bridge participant with no offer must gate feasibility: awaiting + consent condition + bridge row", () => {
    const outcome = discoverPayswapOpportunities(
      engineInput(assistedPair(), { participants: [bridgeParticipant("bridge-v5")] }),
    );
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const assisted = outcome.opportunities.find((o) => o.kind === "participant_assisted");
    expect(assisted).toBeDefined();
    if (assisted === undefined) return;

    // RED 核心：无 offer 的可用桥接方 = 从未表达同意 → 机会不得 feasible（fail-closed）。
    expect(assisted.state).toBe("awaiting_participant_offer");
    expect(
      assisted.conditions.some(
        (c) => c.kind === "participant_acceptance_required" && c.subjectRef === "bridge-v5" && c.satisfied === false,
      ),
    ).toBe(true);
    expect(assisted.infeasibilityCodes).toContain("opportunity_conditions_unsatisfied");

    // 桥接方获得 participant_bridge 行（schema 既有角色首次落地）：不在 obligations →
    // 原义务流 0.00；服务两腿（leg1 payee / leg2 payer，各 60.00）→ 进出对抵。
    const bridgeRow = assisted.partyOutcomes.find(
      (p) => p.role === "participant_bridge" && p.partyKey === "bridge-v5",
    );
    expect(bridgeRow).toBeDefined();
    if (bridgeRow === undefined) return;
    expect(bridgeRow.consentRequired).toBe(true);
    expect(bridgeRow.consentSatisfied).toBe(false);
    expect(bridgeRow.canRejectWithoutFundUse).toBe(true);
    expect(bridgeRow.originalOutflow).toEqual({ value: "0.00", currency: "USD" });
    expect(bridgeRow.originalInflow).toEqual({ value: "0.00", currency: "USD" });
    expect(bridgeRow.netSettlementOutflow.value).toBe("60.00");
    expect(bridgeRow.netSettlementInflow.value).toBe("60.00");

    // 主体行不再恒假：未决同意归属于桥接方，不在主体。
    for (const row of assisted.partyOutcomes) {
      if (row.partyKey === "bridge-v5") continue;
      expect(row.consentSatisfied).toBe(true);
    }
  });

  it("an accepted offer covering every served leg resolves participant consent: feasible + consented bridge row", () => {
    const first = discoverPayswapOpportunities(
      engineInput(assistedPair(), { participants: [bridgeParticipant("bridge-v5")] }),
    );
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const assisted = first.opportunities.find((o) => o.kind === "participant_assisted");
    expect(assisted).toBeDefined();
    if (assisted === undefined || assisted.settlementRoute === null) return;
    const legIds = assisted.settlementRoute.legs.map((leg) => leg.legId);

    const second = discoverPayswapOpportunities(
      engineInput(assistedPair(), {
        participants: [bridgeParticipant("bridge-v5")],
        offers: [offerFor("bridge-v5", legIds, "2.50", "accepted")],
      }),
    );
    expect(second.kind).toBe("discovered");
    if (second.kind !== "discovered") return;
    const accepted = second.opportunities.find((o) => o.kind === "participant_assisted");
    expect(accepted).toBeDefined();
    if (accepted === undefined) return;

    expect(accepted.state).toBe("feasible");
    expect(accepted.conditions.some((c) => c.kind === "participant_acceptance_required")).toBe(false);
    expect(accepted.economics?.participantCompensationTotal).toBe("2.50");

    // 不变量：feasible ⇒ 每一行 consentSatisfied true（含桥接行）。
    const bridgeRow = accepted.partyOutcomes.find(
      (p) => p.role === "participant_bridge" && p.partyKey === "bridge-v5",
    );
    expect(bridgeRow).toBeDefined();
    if (bridgeRow === undefined) return;
    expect(bridgeRow.consentSatisfied).toBe(true);
    expect(accepted.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
  });

  it("a proposed offer attributes unresolved consent to the bridge participant (net flows stay leg-true)", () => {
    const first = discoverPayswapOpportunities(
      engineInput(assistedPair(), { participants: [bridgeParticipant("bridge-v5")] }),
    );
    expect(first.kind).toBe("discovered");
    if (first.kind !== "discovered") return;
    const assisted = first.opportunities.find((o) => o.kind === "participant_assisted");
    expect(assisted).toBeDefined();
    if (assisted === undefined || assisted.settlementRoute === null) return;
    const legIds = assisted.settlementRoute.legs.map((leg) => leg.legId);

    const second = discoverPayswapOpportunities(
      engineInput(assistedPair(), {
        participants: [bridgeParticipant("bridge-v5")],
        offers: [offerFor("bridge-v5", legIds, "2.50", "proposed")],
      }),
    );
    expect(second.kind).toBe("discovered");
    if (second.kind !== "discovered") return;
    const proposed = second.opportunities.find((o) => o.kind === "participant_assisted");
    expect(proposed).toBeDefined();
    if (proposed === undefined) return;

    expect(proposed.state).toBe("awaiting_participant_consent");
    expect(
      proposed.conditions.some(
        (c) => c.kind === "participant_acceptance_required" && c.subjectRef === "bridge-v5",
      ),
    ).toBe(true);
    expect(proposed.economics?.participantCompensationTotal).toBe("2.50");

    // bridge 行存在且未决；净流只投影腿（60.00 进 / 60.00 出）—— 补偿不是结算腿，
    // 经 economics.participantCompensationTotal 呈现，不把 proposal 铸成结算事实。
    const bridgeRow = proposed.partyOutcomes.find(
      (p) => p.role === "participant_bridge" && p.partyKey === "bridge-v5",
    );
    expect(bridgeRow).toBeDefined();
    if (bridgeRow === undefined) return;
    expect(bridgeRow.consentSatisfied).toBe(false);
    expect(bridgeRow.netSettlementInflow.value).toBe("60.00");
    expect(bridgeRow.netSettlementOutflow.value).toBe("60.00");
  });

  it("obligation-party rows are consent-consistent on a feasible netting (no unresolved consent attributed)", () => {
    const pair = [
      obligation(sendIntent({ intentId: "cs-n1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
      obligation(sendIntent({ intentId: "cs-n2", principalId: "p-2", recipientId: "p-1", value: "40.00" }), "5.00"),
    ];
    const outcome = discoverPayswapOpportunities(engineInput(pair));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const netting = outcome.opportunities.find(
      (o) => o.kind === "bilateral_netting" && o.settlementMode === "route_legs",
    );
    expect(netting).toBeDefined();
    if (netting === undefined) return;

    expect(netting.state).toBe("feasible");
    // RED：恒假占位被纠正 —— feasible 机会的主体行不再自称同意未决。
    expect(netting.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
    // 无参与方 → 无 participant_bridge 行。
    expect(netting.partyOutcomes.some((p) => p.role === "participant_bridge")).toBe(false);
  });

  it("zero-transfer face: consent rows consistent (full offset needs no participant agreement)", () => {
    const pair = [
      obligation(sendIntent({ intentId: "cs-z1", principalId: "p-1", recipientId: "p-2", value: "100.00" }), "5.00"),
      obligation(sendIntent({ intentId: "cs-z2", principalId: "p-2", recipientId: "p-1", value: "100.00" }), "5.00"),
    ];
    const outcome = discoverPayswapOpportunities(engineInput(pair));
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const zero = outcome.opportunities.find(
      (o) => o.kind === "bilateral_netting" && o.settlementMode === "full_offset_zero_transfer",
    );
    expect(zero).toBeDefined();
    if (zero === undefined) return;

    expect(zero.state).toBe("feasible");
    expect(zero.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
    expect(zero.partyOutcomes).toHaveLength(2);
  });

  it("a bridge participant without any covering offer carries no projectedCompensation (typed absence — absence is not a free service)", () => {
    const outcome = discoverPayswapOpportunities(
      engineInput(assistedPair(), { participants: [bridgeParticipant("bridge-v8-absent")] }),
    );
    expect(outcome.kind).toBe("discovered");
    if (outcome.kind !== "discovered") return;
    const assisted = outcome.opportunities.find((o) => o.kind === "participant_assisted");
    expect(assisted).toBeDefined();
    if (assisted === undefined) return;
    const bridgeRow = assisted.partyOutcomes.find((p) => p.partyKey === "bridge-v8-absent");
    expect(bridgeRow).toBeDefined();
    if (bridgeRow === undefined) return;
    expect(bridgeRow.consentSatisfied).toBe(false);
    // typed absence：无 covering offer → 无补偿投影字段（永不 0.00 占位——§3 zero-default 禁令）。
    expect("projectedCompensation" in bridgeRow).toBe(false);
  });
});
