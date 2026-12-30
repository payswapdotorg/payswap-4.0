/**
 * Deterministic combined-route comparison fixture from docs/payswap/p9/payment-routes.md.
 *
 * Test support only: zero network, zero credentials, zero real money. Models a Ghanaian
 * guesthouse requiring GHS 500.00 net across three candidate routes:
 * - Wallet A (Paystack MoMo): 500.00 principal + 5.00 fee ceiling = 505.00 payer cost (cheapest)
 * - Card B (Card rail):       500.00 principal + 10.00 fee ceiling = 510.00 payer cost (fallback)
 * - Offer C (Short offer):    494.00 principal (GHS 6 short -> rejected as route_mutates_original)
 */

import {
  evaluatePayswapRoutes,
  type PayswapEligibilityAnswer,
  type PayswapRouteCandidate,
  type PayswapRouteEvaluation,
} from "@zcode/services/node";
import { payswapToMinorUnits } from "@zcode/shared/payswap";

const NOW = "2026-12-30T14:00:00.000Z";
const VERIFIED_AT = "2026-12-30T00:00:00.000Z";
const PRINCIPAL_GHS_500 = { value: "500.00", currency: "GHS" } as const;

const GUESTHOUSE_RECIPIENT = {
  kind: "verified-recipient" as const,
  recipientId: "rec-accra-guesthouse",
  identity: {
    evidenceRef: "ev-guesthouse-gh",
    source: "provider-read-back",
    verifiedAt: VERIFIED_AT,
  },
  acceptances: [
    { rail: { class: "mobile_money" as const } },
    { rail: { class: "card" as const } },
  ],
  freshnessBoundMs: 86_400_000,
};

function makeDirectRoute(input: {
  readonly routeId: string;
  readonly legId: string;
  readonly providerId: string;
  readonly connectionId: string;
  readonly railClass: "mobile_money" | "card";
  readonly legAmount: string;
  readonly feeCeiling?: string;
}): PayswapRouteCandidate {
  const payer = {
    kind: "connected-account" as const,
    principalId: "principal-guesthouse",
    connectionId: input.connectionId,
    providerId: input.providerId,
    capabilityRevision: 1,
  };
  return {
    routeId: input.routeId,
    intentId: "intent-booking-ac-500",
    kind: "direct",
    legs: [
      {
        legId: input.legId,
        dependsOn: [],
        payer,
        payee: GUESTHOUSE_RECIPIENT,
        rail: { class: input.railClass },
        providerOperation: "collections.create",
        amount: { value: input.legAmount, currency: "GHS" },
        ...(input.feeCeiling !== undefined
          ? { feeCeiling: { value: input.feeCeiling, currency: "GHS" } }
          : {}),
        eligibilityQuery: {
          operation: "collections.create",
          connectionId: input.connectionId,
          constraints: {},
        },
      },
    ],
    routeFacts: {
      recipientRef: GUESTHOUSE_RECIPIENT,
      amount: PRINCIPAL_GHS_500,
      purpose: { code: "business_payment" },
    },
    evidenceSnapshot: {
      senderCapabilityRevision: 1,
      recipientEvidenceVerifiedAt: VERIFIED_AT,
      registryRevision: 1,
    },
  } as PayswapRouteCandidate;
}

function eligible(providerId: string, connectionId: string): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: true,
    basis: "evidence",
    evidenceRef: {
      kind: "capability-record",
      providerId,
      connectionId,
      revision: 1,
      declaredAt: NOW,
    },
    checkedAt: NOW,
    blockers: [],
  };
}

function unavailable(providerId: string, connectionId: string, note: string): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: false,
    basis: "evidence",
    evidenceRef: {
      kind: "capability-record",
      providerId,
      connectionId,
      revision: 1,
      declaredAt: NOW,
    },
    checkedAt: NOW,
    blockers: [{ kind: "other", note }],
  };
}

export interface GuesthouseComparisonResult {
  readonly evaluation: PayswapRouteEvaluation;
  readonly withinCeiling: readonly string[];
}

export function evaluateGuesthouseComparison(options?: {
  readonly walletAAvailable?: boolean;
  readonly cardBAvailable?: boolean;
  readonly maxPayerCostGhs?: string;
}): GuesthouseComparisonResult {
  const walletAAvailable = options?.walletAAvailable ?? true;
  const cardBAvailable = options?.cardBAvailable ?? true;

  const walletA = makeDirectRoute({
    routeId: "route-wallet-a",
    legId: "leg-wallet-a",
    providerId: "paystack-sandbox.paystack",
    connectionId: "conn-paystack-ghs",
    railClass: "mobile_money",
    legAmount: "500.00",
    feeCeiling: "5.00",
  });
  const cardB = makeDirectRoute({
    routeId: "route-card-b",
    legId: "leg-card-b",
    providerId: "stripe",
    connectionId: "conn-card-ghs",
    railClass: "card",
    legAmount: "500.00",
    feeCeiling: "10.00",
  });
  const offerC = makeDirectRoute({
    routeId: "route-offer-c",
    legId: "leg-offer-c",
    providerId: "offer-c-sandbox",
    connectionId: "conn-offer-c",
    railClass: "mobile_money",
    legAmount: "494.00",
    feeCeiling: "6.00",
  });

  const evaluation = evaluatePayswapRoutes({
    candidates: [walletA, cardB, offerC],
    offers: [],
    eligibilityAnswers: [
      {
        legId: "leg-wallet-a",
        answer: walletAAvailable
          ? eligible("paystack-sandbox.paystack", "conn-paystack-ghs")
          : unavailable("paystack-sandbox.paystack", "conn-paystack-ghs", "payer wallet unavailable"),
      },
      {
        legId: "leg-card-b",
        answer: cardBAvailable
          ? eligible("stripe", "conn-card-ghs")
          : unavailable("stripe", "conn-card-ghs", "card rail unavailable"),
      },
      {
        legId: "leg-offer-c",
        answer: eligible("offer-c-sandbox", "conn-offer-c"),
      },
    ],
    now: NOW,
  });

  const ceilingMinor = options?.maxPayerCostGhs
    ? payswapToMinorUnits({ value: options.maxPayerCostGhs, currency: "GHS" })
    : null;

  const withinCeiling = evaluation.verdicts
    .filter((v) => {
      if (!v.feasible) return false;
      if (!ceilingMinor || !ceilingMinor.ok) return true;
      const principal = payswapToMinorUnits({ value: v.cost.principalAmount, currency: "GHS" });
      const fee = payswapToMinorUnits({ value: v.cost.feeCeilingTotal, currency: "GHS" });
      if (!principal.ok || !fee.ok) return false;
      return BigInt(principal.value) + BigInt(fee.value) <= BigInt(ceilingMinor.value);
    })
    .map((v) => v.routeId);

  return { evaluation, withinCeiling };
}
