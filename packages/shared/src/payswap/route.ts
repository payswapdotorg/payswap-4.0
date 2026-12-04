/**
 * P5 wave B —— route contract schema（单意图路由候选的形状层；`packages/shared/src/payswap/route.ts`（新建）—— 纯 schema + 纯函数；无 IO、无凭据、无 provider 触达、无候选生成/裁决逻辑 —— 生成与裁决法则住 services 确定性 evaluator 切片；register 首优先级第二项「the route contract and the pure deterministic route evaluator」的 schema 半）：
 *
 * 纯 schema + 纯函数；无 IO、无凭据、无时钟、无随机（与兄弟文件同纪律）。
 */

import { z } from "zod";
import {
  payswapMoneySchema,
  payswapParticipantCapabilityEvidenceSchema,
  payswapPaymentRailRefSchema,
  payswapPurposeCodeSchema,
  payswapSenderAccountRefSchema,
  payswapVerifiedRecipientEvidenceSchema,
  payswapIsoDateTimeSchema,
} from "./parties.js";
import { payswapEligibilityQuerySchema } from "./eligibility-query.js";

export const payswapRouteKindCodes = ["direct", "composed", "conditional"] as const;
export type PayswapRouteKind = (typeof payswapRouteKindCodes)[number];

export const payswapRoutePartyRefSchema = z.discriminatedUnion("kind", [
  payswapVerifiedRecipientEvidenceSchema,
  payswapParticipantCapabilityEvidenceSchema,
  payswapSenderAccountRefSchema,
]);
export type PayswapRoutePartyRef = z.infer<typeof payswapRoutePartyRefSchema>;

export const payswapRouteLegSchema = z
  .object({
    legId: z.string().min(1),
    dependsOn: z.array(z.string().min(1)),
    payer: payswapRoutePartyRefSchema,
    payee: payswapRoutePartyRefSchema,
    rail: payswapPaymentRailRefSchema,
    providerOperation: z.string().min(1),
    amount: payswapMoneySchema,
    feeCeiling: payswapMoneySchema.optional(),
    eligibilityQuery: payswapEligibilityQuerySchema,
  })
  .strict();
export type PayswapRouteLeg = z.infer<typeof payswapRouteLegSchema>;

export const payswapRouteFactsSchema = z
  .object({
    recipientRef: payswapVerifiedRecipientEvidenceSchema,
    amount: payswapMoneySchema,
    purpose: payswapPurposeCodeSchema,
  })
  .strict();
export type PayswapRouteFacts = z.infer<typeof payswapRouteFactsSchema>;

export const payswapRouteParticipantOfferSchema = z
  .object({
    participant: payswapParticipantCapabilityEvidenceSchema,
    legIds: z.array(z.string().min(1)).min(1),
    compensation: payswapMoneySchema,
    evidenceRefs: z.array(z.string().min(1)).min(1),
    status: z.enum(["proposed", "accepted", "declined"]),
    decidedAt: payswapIsoDateTimeSchema.optional(),
    /** wave T (T-B1): explicit expiry instant (handoff sec.3 offer contract "Expiry and
     * freshness"); absent = no explicit expiry. Adjudicated at the discovery face with the
     * injected now (registry stays clock-less); expired or unparseable = fail-closed
     * (typed participant_offer_expired condition + expired_or_stale ladder state). */
    expiresAt: payswapIsoDateTimeSchema.optional(),
    /** wave T (T-B3): participant-declared service capacity ceiling (handoff sec.3
     * "Capacity or availability constraints"); absent = undeclared. The evaluator
     * adjudicates covering offers: covered-leg total above the ceiling, or covered legs
     * denominated in another currency, answer the typed
     * route_participant_capacity_insufficient blocker (never pretend full coverage). */
    capacityLimit: payswapMoneySchema.optional(),
  })
  .strict();
export type PayswapRouteParticipantOffer = z.infer<typeof payswapRouteParticipantOfferSchema>;

export const payswapRouteEvidenceSnapshotSchema = z
  .object({
    senderCapabilityRevision: z.number().int().positive(),
    recipientEvidenceVerifiedAt: payswapIsoDateTimeSchema,
    registryRevision: z.number().int().positive(),
  })
  .strict();
export type PayswapRouteEvidenceSnapshot = z.infer<typeof payswapRouteEvidenceSnapshotSchema>;

export const payswapRouteCandidateSchema = z
  .object({
    routeId: z.string().min(1),
    intentId: z.string().min(1),
    kind: z.enum(payswapRouteKindCodes),
    legs: z.array(payswapRouteLegSchema).min(1),
    routeFacts: payswapRouteFactsSchema,
    evidenceSnapshot: payswapRouteEvidenceSnapshotSchema,
    estimatedCompletionMs: z.number().int().positive().optional(),
  })
  .strict();
export type PayswapRouteCandidate = z.infer<typeof payswapRouteCandidateSchema>;

export const PAYSWAP_ROUTE_REFUSAL_CODES = [
  "route_intent_unknown",
  "route_sender_evidence_unavailable",
  "route_recipient_unverified",
  "route_dependency_cycle",
  "route_mutates_original",
] as const;
export type PayswapRouteRefusalCode = (typeof PAYSWAP_ROUTE_REFUSAL_CODES)[number];
