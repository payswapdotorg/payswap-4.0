/**
 * PaySwap P6 wave O/O2 —— 机会组装半（settlement 路由裁决 + 五态分类 + WP-C
 * 经济学/度量 + 全抵消零转移安排；从 opportunityEngine.ts 抽出以严守
 * architecture-policy maxFileLines ≤ 800）。
 *
 * 法则（与引擎头注同源）：
 * - 结算腿复用 P5 `evaluatePayswapRoutes`（逐腿 eligibility、增量成本分立、FX
 *   证据、币种一致性）—— 不立第二金融权威；
 * - proposed offer 覆盖结算腿 → 显式 `participant_acceptance_required` 条件 +
 *   `awaiting_acceptance`；条件机会的未满足条件永不进 `feasible`；
 * - 恒 `executable: false`（P6 只发现与评估，不执行）；
 * - 全部 exact 十进制（零浮点）。
 */

import { createHash } from "node:crypto";
import type {
  PayswapFulfillmentProofLine,
  PayswapObligationRef,
  PayswapOpportunityCandidate,
  PayswapOpportunityCondition,
  PayswapOpportunityEconomics,
  PayswapOpportunityInfeasibilityCode,
  PayswapOpportunityKind,
  PayswapOpportunityPartyOutcome,
  PayswapOpportunityState,
  PayswapRouteCandidate,
  PayswapRouteLeg,
  PayswapRouteParticipantOffer,
  PayswapVerifiedRecipientEvidence,
} from "@zcode/shared/payswap";
import {
  evaluatePayswapRoutes,
  type PayswapRouteFxConversionEvidence,
  type PayswapRouteVerdict,
} from "../route/routeEvaluation.js";
import {
  addExactDecimal,
  buildOpportunityMetrics,
  compareExactDecimal,
  subtractExactDecimal,
} from "./opportunityRanking.js";
import type { PayswapObligationInput, PayswapOpportunityDiscoveryInput } from "./opportunityContracts.js";

export function deriveDeterministicId(kind: string, tuple: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([kind, ...tuple])).digest("hex");
}

export function obligationRefOf(input: PayswapObligationInput): PayswapObligationRef {
  const { intent } = input;
  return {
    intentId: intent.intentId,
    intentRevision: intent.revision,
    payerPartyKey: intent.sender.principalId,
    beneficiaryPartyKey: intent.recipient.recipientId,
    amount: intent.amount,
    purpose: intent.purpose.code,
    factsDigest: deriveDeterministicId("obligation-facts", [
      intent.intentId,
      String(intent.revision),
      intent.sender.principalId,
      intent.recipient.recipientId,
      intent.amount.value,
      intent.amount.currency,
      intent.purpose.code,
    ]),
  };
}

export function recipientAcceptsRail(
  evidence: PayswapVerifiedRecipientEvidence,
  railClass: string,
): boolean {
  return evidence.acceptances.some((a) => a.rail.class === railClass);
}

export function minEvidenceFreshnessMs(
  inputs: readonly PayswapObligationInput[],
  nowIso: string,
): number | null {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) return null;
  let minRemaining: number | null = null;
  for (const item of inputs) {
    if (item.recipientEvidence !== null) {
      const verifiedMs = Date.parse(item.recipientEvidence.identity.verifiedAt);
      if (!Number.isNaN(verifiedMs)) {
        const remaining = verifiedMs + item.recipientEvidence.freshnessBoundMs - nowMs;
        minRemaining = minRemaining === null ? remaining : Math.min(minRemaining, remaining);
      }
    }
  }
  return minRemaining;
}

function aggregateEstimates(inputs: readonly PayswapObligationInput[]): {
  readonly estimatedCompletionMs: number | null;
  readonly reliabilityBps: number | null;
} {
  let maxMs: number | null = null;
  let minRel: number | null = null;
  for (const item of inputs) {
    if (item.estimatedCompletionMs !== undefined) {
      maxMs = maxMs === null ? item.estimatedCompletionMs : Math.max(maxMs, item.estimatedCompletionMs);
    }
    if (item.reliabilityBps !== undefined) {
      minRel = minRel === null ? item.reliabilityBps : Math.min(minRel, item.reliabilityBps);
    }
  }
  return { estimatedCompletionMs: maxMs, reliabilityBps: minRel };
}

export function directLegFor(
  source: PayswapObligationInput,
  routeId: string,
  legIndex: number,
  amountValue: string,
): PayswapRouteLeg {
  const railClass = source.intent.rail?.class ?? "psp_internal";
  return {
    legId: `${routeId}:leg-${legIndex}`,
    dependsOn: [],
    payer: {
      kind: "connected-account",
      principalId: source.intent.sender.principalId,
      connectionId: source.intent.sender.connectionId,
      providerId: source.intent.sender.providerId,
      capabilityRevision: source.intent.sender.capabilityRevision,
    },
    payee: source.recipientEvidence!,
    rail: { class: railClass },
    providerOperation: source.intent.operation,
    amount: { value: amountValue, currency: source.intent.amount.currency },
    ...(source.feeCeiling !== undefined ? { feeCeiling: source.feeCeiling } : {}),
    eligibilityQuery: {
      operation: source.intent.operation,
      connectionId: source.intent.sender.connectionId,
      constraints: {
        currency: source.intent.amount.currency,
        purpose: source.intent.purpose.code,
        recipientKind: "verified-recipient",
      },
    },
  };
}

function buildPartyOutcomes(
  obligations: readonly PayswapObligationRef[],
  settlementRoute: PayswapRouteCandidate | null,
  currency: string,
): PayswapOpportunityPartyOutcome[] {
  const keys = [
    ...new Set(obligations.flatMap((o) => [o.payerPartyKey, o.beneficiaryPartyKey])),
  ].sort();
  return keys.map((partyKey) => {
    let originalOutflow = "0.00";
    let originalInflow = "0.00";
    for (const o of obligations) {
      if (o.payerPartyKey === partyKey) originalOutflow = addExactDecimal(originalOutflow, o.amount.value);
      if (o.beneficiaryPartyKey === partyKey) originalInflow = addExactDecimal(originalInflow, o.amount.value);
    }
    let netOutflow = "0.00";
    let netInflow = "0.00";
    for (const leg of settlementRoute?.legs ?? []) {
      if (leg.payer.kind === "connected-account" && leg.payer.principalId === partyKey) {
        netOutflow = addExactDecimal(netOutflow, leg.amount.value);
      }
      if (leg.payee.kind === "verified-recipient" && leg.payee.recipientId === partyKey) {
        netInflow = addExactDecimal(netInflow, leg.amount.value);
      }
    }
    const role: PayswapOpportunityPartyOutcome["role"] =
      compareExactDecimal(netOutflow, "0.00") > 0
        ? "net_payer"
        : compareExactDecimal(netInflow, "0.00") > 0
          ? "net_beneficiary"
          : compareExactDecimal(originalOutflow, "0.00") > 0
            ? "payer"
            : "beneficiary";
    return {
      partyKey,
      role,
      originalOutflow: { value: originalOutflow, currency },
      originalInflow: { value: originalInflow, currency },
      netSettlementOutflow: { value: netOutflow, currency },
      netSettlementInflow: { value: netInflow, currency },
      consentRequired: true,
      consentSatisfied: false,
      canRejectWithoutFundUse: true,
    };
  });
}

const DEFAULT_FAILURE_CONSEQUENCES = [
  "If any affected principal rejects this proposal, no account or funds are used and original intents remain unchanged.",
  "If any settlement leg fails during P7 coordinated execution, dependent legs halt without blind rollback and original obligations remain intact.",
] as const;

/** 结算路由机会组装：P5 evaluator 裁决 → 五态 → WP-C 经济学/度量/条件。 */
export function assembleRouteOpportunity(params: {
  readonly kind: PayswapOpportunityKind;
  readonly inputs: readonly PayswapObligationInput[];
  readonly settlementRoute: PayswapRouteCandidate;
  readonly offers: readonly PayswapRouteParticipantOffer[];
  readonly fxConversions: readonly PayswapRouteFxConversionEvidence[];
  readonly resolveEligibility: PayswapOpportunityDiscoveryInput["resolveSettlementEligibility"];
  readonly now: string;
  readonly fulfillmentProof: readonly PayswapFulfillmentProofLine[];
  readonly principalReduced: string;
  readonly transfersAfterSettlement: number;
  readonly extraConditions?: readonly PayswapOpportunityCondition[];
  readonly privacyDisclosureCount?: number;
}): PayswapOpportunityCandidate {
  const { settlementRoute } = params;
  const obligations = params.inputs.map(obligationRefOf);
  const answersForSettlement = settlementRoute.legs.map((leg) => ({
    legId: leg.legId,
    answer: params.resolveEligibility(leg.eligibilityQuery),
  }));
  // wave V4（引擎层 offer 合法子集选择）：只把 legIds 全覆盖于本候选的 offers 进
  // evaluator —— 批内其他机会的 route 专属 offers 不污染本机会（归属裁决仍在
  // evaluator；route face 的悬挂腿拒绝法则对直接调用方照旧）。RED 电池实测暴露
  // 的批 offer 中毒缺陷由此修复。
  const candidateLegIds = new Set(settlementRoute.legs.map((leg) => leg.legId));
  const routeOffers = params.offers.filter((offer) =>
    offer.legIds.every((legId) => candidateLegIds.has(legId)),
  );
  const evaluation = evaluatePayswapRoutes({
    candidates: [settlementRoute],
    offers: routeOffers,
    eligibilityAnswers: answersForSettlement,
    fxConversions: params.fxConversions,
    now: params.now,
  });
  const verdict: PayswapRouteVerdict = evaluation.verdicts[0]!;

  const conditions: PayswapOpportunityCondition[] = [...(params.extraConditions ?? [])];
  const coveringOffers = routeOffers.filter((o) =>
    o.legIds.some((id) => settlementRoute.legs.some((l) => l.legId === id)),
  );
  let unacceptedCommitments = 0;
  for (const offer of coveringOffers) {
    if (offer.status === "proposed") {
      unacceptedCommitments += 1;
      conditions.push({
        conditionId: `cond:accept:${offer.participant.participantId}:${settlementRoute.routeId}`,
        kind: "participant_acceptance_required",
        description: `Participant '${offer.participant.participantId}' must explicitly accept proposed compensation ${offer.compensation.value} ${offer.compensation.currency}`,
        satisfied: false,
        subjectRef: offer.participant.participantId,
      });
    }
  }

  const evidencePresent = params.inputs.every(
    (b) => b.senderRecord !== null && b.recipientEvidence !== null,
  );
  const infeasibility: PayswapOpportunityInfeasibilityCode[] = [];
  const hasUnsatisfiedCondition = conditions.some((c) => !c.satisfied);

  let state: PayswapOpportunityState = evidencePresent
    ? "evidence_supported"
    : "mathematically_possible";
  if (evidencePresent) {
    if (!verdict.feasible) {
      state = "unavailable";
      infeasibility.push("opportunity_settlement_ineligible");
    } else if (verdict.commitmentsOutstanding || hasUnsatisfiedCondition) {
      state = "awaiting_acceptance";
      if (hasUnsatisfiedCondition && !verdict.commitmentsOutstanding) {
        infeasibility.push("opportunity_conditions_unsatisfied");
      }
    } else {
      state = "feasible";
    }
  }

  let economics: PayswapOpportunityEconomics | null = null;
  const baselineCosts = params.inputs.map((b) => b.baseline.totalIncrementalCost);
  const sameCurrency = params.inputs.every((b) => b.intent.amount.currency === verdict.cost.currency);
  if (evidencePresent && sameCurrency && baselineCosts.every((cost) => cost !== null)) {
    const baselineTotal = baselineCosts.reduce((acc, cost) => addExactDecimal(acc, cost as string), "0.00");
    const settlementTotal = verdict.cost.totalIncrementalCost;
    const grossSavings = subtractExactDecimal(baselineTotal, settlementTotal);
    economics = {
      currency: verdict.cost.currency,
      baselineTotalIncrementalCost: baselineTotal,
      settlementTotalIncrementalCost: settlementTotal,
      providerFeeTotal: verdict.cost.feeCeilingTotal,
      participantCompensationTotal: verdict.cost.compensationTotal,
      fxCostTotal: verdict.cost.fxCostTotal,
      principalReduced: params.principalReduced,
      grossSavings,
      transfersAvoided: Math.max(params.inputs.length - params.transfersAfterSettlement, 0),
    };
    if (compareExactDecimal(grossSavings, "0.00") < 0) {
      infeasibility.push("opportunity_not_beneficial");
    }
  }

  const est = aggregateEstimates(params.inputs);
  const metrics = buildOpportunityMetrics({
    route: settlementRoute,
    partyKeys: obligations.flatMap((o) => [o.payerPartyKey, o.beneficiaryPartyKey]),
    estimatedCompletionMs: est.estimatedCompletionMs,
    reliabilityBps: est.reliabilityBps,
    minEvidenceFreshnessMs: minEvidenceFreshnessMs(params.inputs, params.now),
    privacyDisclosureCount: params.privacyDisclosureCount ?? 0,
    unacceptedCommitmentCount: unacceptedCommitments,
  });

  const opportunityId = deriveDeterministicId("opportunity", [
    params.kind,
    settlementRoute.routeId,
    ...obligations.map((o) => o.intentId),
  ]);

  const tradeOffs: string[] = [];
  if (economics !== null) {
    tradeOffs.push(
      `saves ${economics.grossSavings} ${economics.currency} versus direct execution of ${params.inputs.length} intents`,
    );
    tradeOffs.push(`avoids ${economics.transfersAvoided} transfer(s)`);
  }
  if (verdict.commitmentsOutstanding) {
    tradeOffs.push("requires participant acceptance before it can be considered executable");
  }

  return {
    opportunityId,
    contractVersion: 1,
    kind: params.kind,
    state,
    executable: false,
    settlementMode: "route_legs",
    obligations,
    partyOutcomes: buildPartyOutcomes(obligations, settlementRoute, verdict.cost.currency),
    failureConsequences: [...DEFAULT_FAILURE_CONSEQUENCES],
    estimatesDistinguishedFromActuals: true,
    settlementRoute,
    settlementVerdict: verdict as unknown as Record<string, unknown>,
    baselineRefs: params.inputs.map((b) => ({
      intentId: b.intent.intentId,
      baselineRouteId: b.baseline.routeId,
      totalIncrementalCost: b.baseline.totalIncrementalCost,
    })),
    economics,
    metrics,
    conditions,
    infeasibilityCodes: infeasibility,
    rankingRationale: `${params.kind} (${state})`,
    tradeOffs,
    fulfillmentProof: [...params.fulfillmentProof],
    evidenceSnapshot: {
      intentRevisions: params.inputs.map((b) => ({
        intentId: b.intent.intentId,
        revision: b.intent.revision,
      })),
      settlementRouteId: settlementRoute.routeId,
    },
  };
}

/** 全抵消零转移安排组装（等额互欠 / 等额三方环）——每条原义务独立过同一 eligibility。 */
export function assembleZeroTransferOpportunity(params: {
  readonly kind: "bilateral_netting" | "cycle_clearing";
  readonly inputs: readonly PayswapObligationInput[];
  readonly resolveEligibility: PayswapOpportunityDiscoveryInput["resolveSettlementEligibility"];
  readonly now: string;
  readonly fulfillmentProof: readonly PayswapFulfillmentProofLine[];
  readonly principalReduced: string;
}): PayswapOpportunityCandidate {
  const obligations = params.inputs.map(obligationRefOf);
  const currency = params.inputs[0]!.intent.amount.currency;
  const legChecks = params.inputs.map((item) => {
    const query: PayswapRouteLeg["eligibilityQuery"] = {
      operation: item.intent.operation,
      connectionId: item.intent.sender.connectionId,
      constraints: {
        currency: item.intent.amount.currency,
        purpose: item.intent.purpose.code,
        recipientKind: "verified-recipient",
      },
    };
    const answer = params.resolveEligibility(query);
    return { intentId: item.intent.intentId, answer };
  });
  const allEligible = legChecks.every((c) => c.answer.kind === "answer" && c.answer.eligible);
  const infeasibility: PayswapOpportunityInfeasibilityCode[] = allEligible
    ? []
    : ["opportunity_settlement_ineligible"];
  const state: PayswapOpportunityState = allEligible ? "feasible" : "unavailable";

  let economics: PayswapOpportunityEconomics | null = null;
  const baselineCosts = params.inputs.map((b) => b.baseline.totalIncrementalCost);
  if (baselineCosts.every((c) => c !== null)) {
    const baselineTotal = baselineCosts.reduce((acc, c) => addExactDecimal(acc, c as string), "0.00");
    economics = {
      currency,
      baselineTotalIncrementalCost: baselineTotal,
      settlementTotalIncrementalCost: "0.00",
      providerFeeTotal: "0.00",
      participantCompensationTotal: "0.00",
      fxCostTotal: "0.00",
      principalReduced: params.principalReduced,
      grossSavings: baselineTotal,
      transfersAvoided: params.inputs.length,
    };
  }

  const opportunityId = deriveDeterministicId("opportunity", [
    params.kind,
    "full-offset",
    ...obligations.map((o) => o.intentId),
  ]);
  const est = aggregateEstimates(params.inputs);
  const metrics = buildOpportunityMetrics({
    route: null,
    partyKeys: obligations.flatMap((o) => [o.payerPartyKey, o.beneficiaryPartyKey]),
    estimatedCompletionMs: est.estimatedCompletionMs,
    reliabilityBps: est.reliabilityBps,
    minEvidenceFreshnessMs: minEvidenceFreshnessMs(params.inputs, params.now),
    privacyDisclosureCount: 0,
    unacceptedCommitmentCount: 0,
  });

  return {
    opportunityId,
    contractVersion: 1,
    kind: params.kind,
    state,
    executable: false,
    settlementMode: "full_offset_zero_transfer",
    obligations,
    partyOutcomes: buildPartyOutcomes(obligations, null, currency),
    failureConsequences: [...DEFAULT_FAILURE_CONSEQUENCES],
    estimatesDistinguishedFromActuals: true,
    settlementRoute: null,
    settlementVerdict: {
      feasible: allEligible,
      mode: "full_offset_zero_transfer",
      obligationEligibility: legChecks.map((c) => ({
        intentId: c.intentId,
        eligible: c.answer.kind === "answer" && c.answer.eligible,
      })),
    },
    baselineRefs: params.inputs.map((b) => ({
      intentId: b.intent.intentId,
      baselineRouteId: b.baseline.routeId,
      totalIncrementalCost: b.baseline.totalIncrementalCost,
    })),
    economics,
    metrics,
    conditions: [],
    infeasibilityCodes: infeasibility,
    rankingRationale: `${params.kind} full offset (${state})`,
    tradeOffs:
      economics !== null
        ? [
            `saves ${economics.grossSavings} ${economics.currency} versus direct execution of ${params.inputs.length} intents`,
            `avoids ${economics.transfersAvoided} transfer(s) via full obligation offset`,
          ]
        : [`avoids ${params.inputs.length} transfer(s) via full obligation offset`],
    fulfillmentProof: [...params.fulfillmentProof],
    evidenceSnapshot: {
      intentRevisions: params.inputs.map((b) => ({
        intentId: b.intent.intentId,
        revision: b.intent.revision,
      })),
      settlementRouteId: null,
    },
  };
}
