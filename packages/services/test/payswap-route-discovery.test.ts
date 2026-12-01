/**
 * PaySwap P5 wave D1 —— route discovery composer 的法则证明（shared CONTRACT
 * 「P5 route discovery composer」+ handoff §3/§6）。
 *
 * 被测法则：
 * 1. direct baseline 先行：sender enabled + 接收方 rail 覆盖 → direct 候选，
 *    恰一腿零依赖、amount/purpose 不可变、routeId/legId 形状与连接键唯一。
 * 2. sender rail 缺失 / 操作不可用 / 接收方 rail 不覆盖 → 无 direct 候选（诚实空）。
 * 3. composed 枚举：rail-bridge 参与方在场 → 按 (senderRail, recipientRail)
 *    字典序配对 mint 两腿候选；legId 前缀唯一；无 offer（D2 提案面）。
 * 4. typed 拒绝：sender 记录缺席 → route_sender_evidence_unavailable；接收方
 *    缺席/acceptances 空 → route_recipient_unverified。
 * 5. 确定性枚举序：direct 先、participantId 字典序。
 * 6. 无权威外溢（结构断言）。
 */

import { describe, expect, it } from "vitest";
import type { PayswapCapabilityRecord } from "@zcode/services/node";
import {
  discoverPayswapRoutes,
  type PayswapParticipantCapabilityEvidenceInput,
  type PayswapVerifiedRecipientEvidenceInput,
} from "@zcode/services/node";

const NOW = "2026-11-30T18:00:00.000Z";

const INTENT = {
  schemaVersion: 1,
  revision: 1,
  intentId: "0192b1e0-7c3a-7def-9abc-0123456789ab",
  createdAt: "2026-11-30T17:00:00.000Z",
  principalId: "principal-a2",
  kind: "send" as const,
  amount: { value: "100.00", currency: "USD" },
  purpose: { code: "family_support" },
  sender: {
    principalId: "principal-a2",
    connectionId: "stripe:conn-1",
    providerId: "stripe",
    capabilityRevision: 1,
  },
  recipient: {
    kind: "verified-recipient-ref" as const,
    recipientId: "party-1",
    evidenceRef: "ev-rec-1",
    verifiedAt: "2026-11-30T16:00:00.000Z",
  },
  operation: "collections.read",
  rail: { class: "card" as const },
  privacy: "standard" as const,
};

function senderRecord(operationStatus: "enabled" | "pending" | "unavailable" = "enabled"): PayswapCapabilityRecord {
  return {
    providerId: "stripe",
    connectionId: "stripe:conn-1",
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_1", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: operationStatus, restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(acceptances: Array<{ rail: { class: string }; currency?: string }> = [{ rail: { class: "card" } }]) {
  return {
    kind: "verified-recipient" as const,
    recipientId: "party-1",
    identity: { evidenceRef: "ev-1", source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances,
    freshnessBoundMs: 3_600_000,
  } satisfies PayswapVerifiedRecipientEvidenceInput;
}

function bridgeParticipant(participantId = "part-bridge", role = "rail_bridge") {
  return {
    kind: "participant-capability" as const,
    participantId,
    financialRole: role as "rail_bridge",
    verifiedCapability: { evidenceRef: "ev-cap-1", source: "participant-account-evidence" as const, verifiedAt: NOW },
    authority: { scope: "route-legs" },
    availability: { status: "available" as const, evidenceRef: "ev-avail-1", observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  } satisfies PayswapParticipantCapabilityEvidenceInput;
}

describe("payswap route discovery composer (P5 wave D1) — the direct baseline law", () => {
  it("sender enabled + recipient rail covered → exactly one direct candidate first, immutable facts, route-scoped leg ids", () => {
    const out = discoverPayswapRoutes({
      intent: INTENT,
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence(),
      participants: [],
      now: NOW,
    });
    expect(out.candidates).toHaveLength(1);
    const direct = out.candidates[0];
    expect(direct.kind).toBe("direct");
    expect(direct.routeId).toMatch(/^direct:[0-9a-f]{64}$/);
    expect(direct.legs).toHaveLength(1);
    expect(direct.legs[0].legId).toBe(direct.routeId + ":leg-1");
    expect(direct.legs[0].dependsOn).toEqual([]);
    // 原意图不可变：金额/币种/目的逐字
    expect(direct.legs[0].amount).toEqual(INTENT.amount);
    expect(direct.routeFacts.amount).toEqual(INTENT.amount);
    expect(direct.routeFacts.purpose).toEqual(INTENT.purpose);
    expect(direct.legs[0].eligibilityQuery.operation).toBe(INTENT.operation);
    expect(out.offers).toEqual([]);
  });

  it("sender operation pending → no direct candidate (honest empty enumeration)", () => {
    const out = discoverPayswapRoutes({
      intent: INTENT,
      senderRecord: senderRecord("pending"),
      recipientEvidence: recipientEvidence(),
      participants: [],
      now: NOW,
    });
    expect(out.candidates.filter((c) => c.kind === "direct")).toHaveLength(0);
  });

  it("recipient rail not covered → no direct candidate (mobile-money sender, card-only recipient, no participants)", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([{ rail: { class: "card" }, currency: "USD" }]),
      participants: [],
      now: NOW,
    });
    expect(out.candidates).toHaveLength(0);
  });
});

describe("payswap route discovery composer (P5 wave D1) — composed enumeration", () => {
  it("a rail-bridge participant bridges mobile-money sender to card recipient: one composed candidate, two legs, leg 2 depends on leg 1, no offers minted", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([{ rail: { class: "card" }, currency: "USD" }]),
      participants: [bridgeParticipant()],
      now: NOW,
    });
    expect(out.candidates).toHaveLength(1);
    const composed = out.candidates[0];
    expect(composed.kind).toBe("composed");
    expect(composed.routeId).toMatch(/^composed:[0-9a-f]{64}$/);
    expect(composed.legs).toHaveLength(2);
    expect(composed.legs[0].rail.class).toBe("mobile_money");
    expect(composed.legs[1].rail.class).toBe("card");
    expect(composed.legs[1].dependsOn).toEqual([composed.legs[0].legId]);
    // legId 连接键：routeId 前缀唯一
    expect(composed.legs[0].legId).toBe(composed.routeId + ":leg-1");
    expect(composed.legs[1].legId).toBe(composed.routeId + ":leg-2");
    // 两腿金额 = 原意图金额（不可变原点）
    expect(composed.legs[0].amount).toEqual(INTENT.amount);
    expect(composed.legs[1].amount).toEqual(INTENT.amount);
    // offer 是 D2 提案面 —— composer 不 mint
    expect(out.offers).toEqual([]);
  });

  it("enumeration is deterministic and collision-free: direct first, composed by participantId then rail-pair lexicographic with unique routeIds and legIds", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([
        { rail: { class: "card" }, currency: "USD" },
        { rail: { class: "bank" }, currency: "USD" },
      ]),
      participants: [bridgeParticipant("part-zeta"), bridgeParticipant("part-alpha")],
      now: NOW,
    });
    expect(out.kind).toBe("candidates");
    if (out.kind !== "candidates") return;
    const composed = out.candidates.filter((c) => c.kind === "composed");
    expect(composed).toHaveLength(4);
    // 枚举序：participantId 字典序（part-alpha < part-zeta），同参与者内 recipientRail 字典序（bank < card）
    const ordering = composed.map((c) => ({
      participantId: c.legs[1].payer.kind === "participant-capability" ? c.legs[1].payer.participantId : "",
      recipientRail: c.legs[1].rail.class,
    }));
    expect(ordering).toEqual([
      { participantId: "part-alpha", recipientRail: "bank" },
      { participantId: "part-alpha", recipientRail: "card" },
      { participantId: "part-zeta", recipientRail: "bank" },
      { participantId: "part-zeta", recipientRail: "card" },
    ]);
    // 所有 routeId 与 legId 必须全局唯一
    const routeIds = composed.map((c) => c.routeId);
    expect(new Set(routeIds).size).toBe(composed.length);
    const legIds = composed.flatMap((c) => c.legs.map((l) => l.legId));
    expect(new Set(legIds).size).toBe(legIds.length);
  });

  it("one participant + one intent + two recipient rails produces two distinct route IDs and distinct leg IDs", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([
        { rail: { class: "card" }, currency: "USD" },
        { rail: { class: "bank" }, currency: "USD" },
      ]),
      participants: [bridgeParticipant("part-bridge-1")],
      now: NOW,
    });
    expect(out.kind).toBe("candidates");
    if (out.kind !== "candidates") return;
    expect(out.candidates).toHaveLength(2);
    expect(out.candidates[0].routeId).not.toBe(out.candidates[1].routeId);
    const allLegIds = out.candidates.flatMap((c) => c.legs.map((l) => l.legId));
    expect(allLegIds).toHaveLength(4);
    expect(new Set(allLegIds).size).toBe(4);
  });

  it("every leg ID is globally unique across direct and composed candidates", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "card" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([
        { rail: { class: "card" }, currency: "USD" },
        { rail: { class: "bank" }, currency: "USD" },
        { rail: { class: "mobile_money" }, currency: "USD" },
      ]),
      participants: [bridgeParticipant("part-a"), bridgeParticipant("part-b")],
      now: NOW,
    });
    expect(out.kind).toBe("candidates");
    if (out.kind !== "candidates") return;
    // 1 direct (card) + 2 participants * 2 distinct recipient rails (bank, mobile_money) = 5 candidates
    expect(out.candidates).toHaveLength(5);
    const routeIds = out.candidates.map((c) => c.routeId);
    expect(new Set(routeIds).size).toBe(5);
    const allLegIds = out.candidates.flatMap((c) => c.legs.map((l) => l.legId));
    expect(allLegIds).toHaveLength(1 + 4 * 2);
    expect(new Set(allLegIds).size).toBe(allLegIds.length);
  });

  it("two participants sharing the same 8-character identifier prefix cannot collide", () => {
    const out = discoverPayswapRoutes({
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([{ rail: { class: "card" }, currency: "USD" }]),
      participants: [bridgeParticipant("part-1234-alpha"), bridgeParticipant("part-1234-beta")],
      now: NOW,
    });
    expect(out.kind).toBe("candidates");
    if (out.kind !== "candidates") return;
    expect(out.candidates).toHaveLength(2);
    expect(out.candidates[0].routeId).not.toBe(out.candidates[1].routeId);
    const legIds = out.candidates.flatMap((c) => c.legs.map((l) => l.legId));
    expect(new Set(legIds).size).toBe(4);
  });

  it("different intents sharing the same 8-character UUIDv7 prefix cannot collide", () => {
    const intentA = { ...INTENT, intentId: "0192b1e0-7c3a-7def-9abc-0123456789a1", rail: { class: "card" as const } };
    const intentB = { ...INTENT, intentId: "0192b1e0-7c3a-7def-9abc-0123456789a2", rail: { class: "card" as const } };
    const rec = recipientEvidence([
      { rail: { class: "card" }, currency: "USD" },
      { rail: { class: "bank" }, currency: "USD" },
    ]);
    const outA = discoverPayswapRoutes({
      intent: intentA,
      senderRecord: senderRecord(),
      recipientEvidence: rec,
      participants: [bridgeParticipant("part-1")],
      now: NOW,
    });
    const outB = discoverPayswapRoutes({
      intent: intentB,
      senderRecord: senderRecord(),
      recipientEvidence: rec,
      participants: [bridgeParticipant("part-1")],
      now: NOW,
    });
    expect(outA.kind).toBe("candidates");
    expect(outB.kind).toBe("candidates");
    if (outA.kind !== "candidates" || outB.kind !== "candidates") return;
    const allRouteIds = [...outA.candidates, ...outB.candidates].map((c) => c.routeId);
    expect(allRouteIds).toHaveLength(4);
    expect(new Set(allRouteIds).size).toBe(4);
    const allLegIds = [...outA.candidates, ...outB.candidates].flatMap((c) => c.legs.map((l) => l.legId));
    expect(new Set(allLegIds).size).toBe(allLegIds.length);
  });

  it("repeating the same input produces bit-for-bit identical identifiers and ordering (independent of now)", () => {
    const params = {
      intent: { ...INTENT, rail: { class: "mobile_money" as const } },
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([
        { rail: { class: "card" }, currency: "USD" },
        { rail: { class: "bank" }, currency: "USD" },
      ]),
      participants: [bridgeParticipant("part-zeta"), bridgeParticipant("part-alpha")],
    };
    const first = discoverPayswapRoutes({ ...params, now: NOW });
    const second = discoverPayswapRoutes({ ...params, now: "2026-12-01T00:00:00.000Z" });
    expect(first).toEqual(second);
  });
});

describe("payswap route discovery composer (P5 wave D1) — typed refusals", () => {
  it("sender record missing → route_sender_evidence_unavailable", () => {
    const out = discoverPayswapRoutes({
      intent: INTENT,
      senderRecord: null,
      recipientEvidence: recipientEvidence(),
      participants: [],
      now: NOW,
    });
    expect(out.kind).toBe("refused");
    if (out.kind === "refused") expect(out.refused.code).toBe("route_sender_evidence_unavailable");
  });

  it("recipient evidence missing or acceptances empty → route_recipient_unverified", () => {
    const noEvidence = discoverPayswapRoutes({
      intent: INTENT,
      senderRecord: senderRecord(),
      recipientEvidence: null,
      participants: [],
      now: NOW,
    });
    expect(noEvidence.kind).toBe("refused");
    if (noEvidence.kind === "refused") expect(noEvidence.refused.code).toBe("route_recipient_unverified");

    const emptyAcceptances = discoverPayswapRoutes({
      intent: INTENT,
      senderRecord: senderRecord(),
      recipientEvidence: recipientEvidence([]),
      participants: [],
      now: NOW,
    });
    expect(emptyAcceptances.kind).toBe("refused");
    if (emptyAcceptances.kind === "refused") expect(emptyAcceptances.refused.code).toBe("route_recipient_unverified");
  });

  it("no authority spillover: the composer exposes no evaluate/authorize/submit/ledger face", () => {
    for (const forbidden of ["evaluate", "authorize", "submit", "ledger", "mintGrant"]) {
      expect(discoverPayswapRoutes).not.toHaveProperty(forbidden);
    }
  });
});
