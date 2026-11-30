import {
  PAYSWAP_ROUTE_REFUSAL_CODES,
  payswapEligibilityQuerySchema,
  payswapRouteCandidateSchema,
  payswapRouteParticipantOfferSchema,
} from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";

const verifiedRecipient = {
  kind: "verified-recipient",
  recipientId: "r-1",
  identity: {
    evidenceRef: "ev-rec-1",
    source: "provider-read-back",
    verifiedAt: "2026-11-30T00:00:00.000Z",
  },
  acceptances: [{ rail: { class: "card" }, currency: "USD" }],
  freshnessBoundMs: 86400000,
};

const minimalCandidate = {
  routeId: "route-1",
  intentId: "intent-1",
  kind: "direct",
  legs: [
    {
      legId: "leg-1",
      dependsOn: [],
      payer: {
        kind: "connected-account",
        principalId: "p-1",
        connectionId: "c-1",
        providerId: "stripe",
        capabilityRevision: 1,
      },
      payee: verifiedRecipient,
      rail: { class: "card" },
      providerOperation: "collections.read",
      amount: { value: "100.00", currency: "USD" },
      eligibilityQuery: {
        operation: "collections.read",
        connectionId: "c-1",
        constraints: {},
      },
    },
  ],
  routeFacts: {
    recipientRef: verifiedRecipient,
    amount: { value: "100.00", currency: "USD" },
    purpose: { code: "supplier_payment" },
  },
  evidenceSnapshot: {
    senderCapabilityRevision: 1,
    recipientEvidenceVerifiedAt: "2026-11-30T00:00:00.000Z",
    registryRevision: 1,
  },
};

const participant = {
  kind: "participant-capability",
  participantId: "part-1",
  financialRole: "rail_bridge",
  verifiedCapability: {
    evidenceRef: "ev-cap-1",
    source: "participant-account-evidence",
    verifiedAt: "2026-11-30T00:00:00.000Z",
  },
  authority: { scope: "route-legs" },
  availability: {
    status: "available",
    evidenceRef: "ev-avail-1",
    observedAt: "2026-11-30T00:00:00.000Z",
  },
  freshnessBoundMs: 86400000,
};

const validOffer = {
  participant,
  legIds: ["leg-1"],
  compensation: { value: "2.50", currency: "USD" },
  evidenceRefs: ["ev-cap-1"],
  status: "proposed",
};

describe("P5 wave B — route contract schema", () => {
  it("accepts a minimal valid direct route candidate", () => {
    expect(payswapRouteCandidateSchema.parse(minimalCandidate)).toEqual(minimalCandidate);
  });

  it("rejects route kinds outside the closed taxonomy", () => {
    expect(payswapRouteCandidateSchema.safeParse({ ...minimalCandidate, kind: "other" }).success).toBe(false);
  });

  it("rejects unknown top-level candidate keys", () => {
    expect(
      payswapRouteCandidateSchema.safeParse({ ...minimalCandidate, unexpected: true }).success,
    ).toBe(false);
  });

  it("requires eligibilityQuery on every leg", () => {
    const [{ eligibilityQuery: _eligibilityQuery, ...incompleteLeg }] = minimalCandidate.legs;
    expect(
      payswapRouteCandidateSchema.safeParse({ ...minimalCandidate, legs: [incompleteLeg] }).success,
    ).toBe(false);
  });

  it("uses the strict eligibility query shape for each leg", () => {
    const eligibilityQuery = minimalCandidate.legs[0].eligibilityQuery;
    expect(payswapEligibilityQuerySchema.safeParse(eligibilityQuery).success).toBe(true);
    expect(
      payswapRouteCandidateSchema.safeParse({
        ...minimalCandidate,
        legs: [
          {
            ...minimalCandidate.legs[0],
            eligibilityQuery: {
              ...eligibilityQuery,
              constraints: { unsupportedConstraint: "value" },
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("accepts decimal Money values and rejects exponent notation or lowercase currency", () => {
    expect(payswapRouteCandidateSchema.safeParse(minimalCandidate).success).toBe(true);
    for (const invalidAmount of [
      { value: "10.5e3", currency: "USD" },
      { value: "10.5", currency: "usd" },
    ]) {
      expect(
        payswapRouteCandidateSchema.safeParse({
          ...minimalCandidate,
          legs: [{ ...minimalCandidate.legs[0], amount: invalidAmount }],
        }).success,
      ).toBe(false);
    }
  });

  it("requires recipientRef, amount, and purpose in routeFacts", () => {
    for (const missingField of ["recipientRef", "amount", "purpose"]) {
      const { [missingField]: _missing, ...routeFacts } = minimalCandidate.routeFacts;
      expect(payswapRouteCandidateSchema.safeParse({ ...minimalCandidate, routeFacts }).success).toBe(false);
    }
  });

  it("accepts a proposed participant offer; the D2 3-state closed set (proposed|accepted|declined) is lawful and other statuses are rejected", () => {
    expect(payswapRouteParticipantOfferSchema.parse(validOffer)).toEqual(validOffer);
    // wave D2 widened the closed set additively (spec commit a40dc2a5)
    for (const lawful of ["accepted", "declined"] as const) {
      expect(payswapRouteParticipantOfferSchema.safeParse({ ...validOffer, status: lawful }).success).toBe(true);
    }
    expect(payswapRouteParticipantOfferSchema.safeParse({ ...validOffer, status: "expired" }).success).toBe(false);
    expect(payswapRouteParticipantOfferSchema.safeParse({ ...validOffer, status: "pending" }).success).toBe(false);
  });

  it("rejects participant offers without evidence references", () => {
    expect(
      payswapRouteParticipantOfferSchema.safeParse({ ...validOffer, evidenceRefs: [] }).success,
    ).toBe(false);
  });

  it("keeps the typed route refusal codes closed", () => {
    expect(PAYSWAP_ROUTE_REFUSAL_CODES).toEqual([
      "route_intent_unknown",
      "route_sender_evidence_unavailable",
      "route_recipient_unverified",
      "route_dependency_cycle",
      "route_mutates_original",
    ]);
  });
});
