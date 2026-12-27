/**
 * PaySwap P6 wave O/O2 —— 机会组装半（settlement 路由裁决 + 五态分类 + WP-C
 * 经济学/度量 + 全抵消零转移安排；从 opportunityEngine.ts 抽出以严守
 * architecture-policy maxFileLines ≤ 800）。
 *
 * 法则（与引擎头注同源）：
 * - 结算腿复用 P5 `evaluatePayswapRoutes`（逐腿 eligibility、增量成本分立、FX
 *   证据、币种一致性）—— 不立第二金融权威；
 * - proposed offer 覆盖结算腿 → 显式 `participant_acceptance_required` 条件 +
 *   `awaiting_participant_consent`（V9 细分：offer 缺席 / 拒绝 / stale 分立）；条件机会的未满足条件永不进 `feasible`；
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
import type { PayswapFinancialIntent } from "../intent/intentCompiler.js";

export function deriveDeterministicId(kind: string, tuple: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([kind, ...tuple])).digest("hex");
}

/** P8 wave F：意图 factsDigest 单一派生（obligationRefOf 与旅程 durable 半共用 —— 永不漂移）。 */
export function intentFactsDigestOf(intent: PayswapFinancialIntent): string {
  // 无对手方的 collect（J-FIX-3 同源，contract 5.2.0）：recipient 分量以空串
  // 入元组 —— 稳定且诚实（元组本就含唯一 intentId；重启重放读同一 intent JSON
  // → 同一 digest）。
  const recipientId = intent.recipient?.recipientId ?? "";
  return deriveDeterministicId("obligation-facts", [
    intent.intentId,
    String(intent.revision),
    intent.sender.principalId,
    recipientId,
    intent.amount.value,
    intent.amount.currency,
    intent.purpose.code,
  ]);
}

export function obligationRefOf(input: PayswapObligationInput): PayswapObligationRef {
  const { intent } = input;
  return {
    intentId: intent.intentId,
    intentRevision: intent.revision,
    payerPartyKey: intent.sender.principalId,
    beneficiaryPartyKey: intent.recipient?.recipientId ?? "",
    amount: intent.amount,
    purpose: intent.purpose.code,
    factsDigest: intentFactsDigestOf(intent),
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

/** wave V5：结算路由上的桥接参与方身份（leg payer/payee 的 participant-capability 引用）。 */
function participantIdsOnRoute(route: PayswapRouteCandidate | null): string[] {
  const ids: string[] = [];
  for (const leg of route?.legs ?? []) {
    if (leg.payer.kind === "participant-capability") ids.push(leg.payer.participantId);
    if (leg.payee.kind === "participant-capability") ids.push(leg.payee.participantId);
  }
  return [...new Set(ids)].sort();
}

/** wave V5：参与方同意裁决 —— 服务腿的参与方：其服务的每一条腿须有 attributed
 * accepted offer 覆盖；仅持有 offer 的参与方：全部 covering offers 均 accepted 方为
 * 同意。无任何 accepted 证据 = 未同意（行恒诚实 false；可用性豁免只在状态门处理）。 */
function participantConsentSatisfied(
  participantId: string,
  route: PayswapRouteCandidate | null,
  coveringOffers: readonly PayswapRouteParticipantOffer[],
): boolean {
  const mine = coveringOffers.filter((offer) => offer.participant.participantId === participantId);
  const servedLegs = (route?.legs ?? []).filter(
    (leg) =>
      (leg.payer.kind === "participant-capability" && leg.payer.participantId === participantId) ||
      (leg.payee.kind === "participant-capability" && leg.payee.participantId === participantId),
  );
  if (servedLegs.length === 0) {
    return mine.length > 0 && mine.every((offer) => offer.status === "accepted");
  }
  return servedLegs.every((leg) =>
    mine.some((offer) => offer.status === "accepted" && offer.legIds.includes(leg.legId)),
  );
}

function buildPartyOutcomes(
  obligations: readonly PayswapObligationRef[],
  settlementRoute: PayswapRouteCandidate | null,
  currency: string,
  coveringOffers: readonly PayswapRouteParticipantOffer[],
): PayswapOpportunityPartyOutcome[] {
  const obligationKeys = [
    ...new Set(obligations.flatMap((o) => [o.payerPartyKey, o.beneficiaryPartyKey])),
  ].sort();
  // wave V5：受影响桥接方（结算路由 participant-capability 腿 ∪ covering offers 的
  // participant）以 schema 既有 participant_bridge 角色进入投影 —— 不再不可见。
  const participantKeys = [
    ...new Set([
      ...participantIdsOnRoute(settlementRoute),
      ...coveringOffers.map((offer) => offer.participant.participantId),
    ]),
  ]
    .filter((key) => !obligationKeys.includes(key))
    .sort();
  const rows: PayswapOpportunityPartyOutcome[] = [];
  for (const partyKey of obligationKeys) {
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
    rows.push({
      partyKey,
      role,
      originalOutflow: { value: originalOutflow, currency },
      originalInflow: { value: originalInflow, currency },
      netSettlementOutflow: { value: netOutflow, currency },
      netSettlementInflow: { value: netInflow, currency },
      consentRequired: true,
      // wave V5：主体行不再恒假 —— 机会面上无归属于主体的未决同意（intent 声明即
      // 发现面委托；执行授权属 P7）。feasible ⇒ 全行 true（单向一致性法则）。
      consentSatisfied: true,
      canRejectWithoutFundUse: true,
    });
  }
  for (const participantId of participantKeys) {
    let netOutflow = "0.00";
    let netInflow = "0.00";
    for (const leg of settlementRoute?.legs ?? []) {
      if (leg.payer.kind === "participant-capability" && leg.payer.participantId === participantId) {
        netOutflow = addExactDecimal(netOutflow, leg.amount.value);
      }
      if (leg.payee.kind === "participant-capability" && leg.payee.participantId === participantId) {
        netInflow = addExactDecimal(netInflow, leg.amount.value);
      }
    }
    // wave V8（逐主体补偿投影）：covering offer 声明的补偿逐字原币投影（提案事实，
    // 不铸同意）；无 covering offer = 字段缺席（永不 0.00 占位）；跨币种并存 =
    // 缺席 + typed 条件（币种不可比永不混合求和 —— CONTRACT V8）。
    const participantCoveringOffers = coveringOffers.filter(
      (o) => o.participant.participantId === participantId && o.status !== "declined",
    );
    let projectedCompensation: { value: string; currency: string } | undefined;
    if (participantCoveringOffers.length > 0) {
      const compensationCurrencies = new Set(
        participantCoveringOffers.map((o) => o.compensation.currency),
      );
      if (compensationCurrencies.size === 1) {
        projectedCompensation = {
          value: participantCoveringOffers.reduce(
            (acc, o) => addExactDecimal(acc, o.compensation.value),
            "0.00",
          ),
          currency: participantCoveringOffers[0]!.compensation.currency,
        };
      }
    }
    rows.push({
      partyKey: participantId,
      role: "participant_bridge",
      originalOutflow: { value: "0.00", currency },
      originalInflow: { value: "0.00", currency },
      netSettlementOutflow: { value: netOutflow, currency },
      netSettlementInflow: { value: netInflow, currency },
      consentRequired: true,
      consentSatisfied: participantConsentSatisfied(participantId, settlementRoute, coveringOffers),
      canRejectWithoutFundUse: true,
      ...(projectedCompensation !== undefined ? { projectedCompensation } : {}),
    });
  }
  return rows;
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
  // wave T（T-B1）：过期裁决在发现面（now 注入；注册表无时钟法则不变）——
  // 已过期（或 expiresAt 不可解析 = fail-closed）的 covering offer 不进 evaluator、
  // 不再 covering、不再计同意/投影，typed participant_offer_expired 条件披露，
  // 状态落 expired_or_stale（下方阶梯 stale 最优先）。
  const candidateLegIds = new Set(settlementRoute.legs.map((leg) => leg.legId));
  const nowMs = Date.parse(params.now);
  const wouldCover = params.offers.filter((offer) =>
    offer.legIds.every((legId) => candidateLegIds.has(legId)),
  );
  const expiredCoveringOffers = wouldCover.filter((offer) => {
    if (offer.expiresAt === undefined) return false;
    const expiresMs = Date.parse(offer.expiresAt);
    return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
  });
  const expiredOfferSet = new Set(expiredCoveringOffers);
  const expiredParticipantIds = new Set(
    expiredCoveringOffers.map((offer) => offer.participant.participantId),
  );
  const routeOffers = wouldCover.filter((offer) => !expiredOfferSet.has(offer));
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

  // wave V8：同一参与方 covering offers 跨币种 → 逐主体补偿投影缺席 + typed 条件
  // （币种不可比永不混合求和；显式披露，不留沉默洞）。
  const offersByParticipant = new Map<string, PayswapRouteParticipantOffer[]>();
  for (const offer of coveringOffers) {
    if (offer.status === "declined") continue;
    const list = offersByParticipant.get(offer.participant.participantId);
    if (list === undefined) {
      offersByParticipant.set(offer.participant.participantId, [offer]);
    } else {
      list.push(offer);
    }
  }
  for (const [ambiguousParticipantId, participantOfferList] of offersByParticipant) {
    if (new Set(participantOfferList.map((o) => o.compensation.currency)).size > 1) {
      conditions.push({
        conditionId: `cond:comp-currency:${ambiguousParticipantId}:${settlementRoute.routeId}`,
        kind: "participant_compensation_currency_ambiguous",
        description: `Participant '${ambiguousParticipantId}' has covering offers in multiple currencies; the per-party compensation projection is withheld because the currencies are not comparable.`,
        satisfied: false,
        subjectRef: ambiguousParticipantId,
      });
    }
  }

  // wave V9（拒绝语义）：covering offer 被 decline → 参与方明确拒绝参与 —— typed 条件
  // 显式披露；提案永不 feasible（§4「A participant's refusal invalidates the affected
  // proposal」）。declined 的补偿投影随之撤销（V8 投影只认 proposed/accepted）。
  const declinedCoveringOffers = coveringOffers.filter((o) => o.status === "declined");
  for (const declinedOffer of declinedCoveringOffers) {
    conditions.push({
      conditionId: `cond:declined:${declinedOffer.participant.participantId}:${settlementRoute.routeId}`,
      kind: "participant_participation_declined",
      description: `Participant '${declinedOffer.participant.participantId}' declined participation (offer declined); the proposal cannot proceed without their consent.`,
      satisfied: false,
      subjectRef: declinedOffer.participant.participantId,
    });
  }

  // wave T（T-B1）：失效的 covering offer = 参与方承诺在时间上失效 —— typed 条件
  // 显式披露（§3 offer contract「Expiry and freshness」）；提案永不因失效 offer 可行，
  // 失效方的补偿投影随之撤销（expired ≠ proposed/accepted，投影缺席）。
  for (const expiredOffer of expiredCoveringOffers) {
    conditions.push({
      conditionId: `cond:expired:${expiredOffer.participant.participantId}:${settlementRoute.routeId}`,
      kind: "participant_offer_expired",
      description: `Participant '${expiredOffer.participant.participantId}' covering offer expired at '${expiredOffer.expiresAt ?? "unparseable"}' (now '${params.now}'); the commitment is no longer live.`,
      satisfied: false,
      subjectRef: expiredOffer.participant.participantId,
    });
  }

  // wave V5（同意语义）：无 proposed offer 的可用桥接方 = 从未表达同意 —— fail-closed
  // 逐参与方条件 + 状态门。unavailable 参与方由 wave O2 可用性条件治理，不重复门控。
  const participantAvailableOnRoute = (participantId: string): boolean => {
    for (const leg of settlementRoute.legs) {
      for (const ref of [leg.payer, leg.payee]) {
        if (ref.kind === "participant-capability" && ref.participantId === participantId) {
          if (ref.availability.status === "available") return true;
        }
      }
    }
    return false;
  };
  const bridgeConsentUnresolved = participantIdsOnRoute(settlementRoute).some(
    (participantId) =>
      participantAvailableOnRoute(participantId) &&
      !participantConsentSatisfied(participantId, settlementRoute, routeOffers),
  );
  if (bridgeConsentUnresolved) {
    for (const participantId of participantIdsOnRoute(settlementRoute)) {
      if (!participantAvailableOnRoute(participantId)) continue;
      if (participantConsentSatisfied(participantId, settlementRoute, routeOffers)) continue;
      const alreadyConditioned = conditions.some(
        (c) => c.kind === "participant_acceptance_required" && c.subjectRef === participantId,
      );
      if (expiredParticipantIds.has(participantId)) continue; // wave T：expired 条件已披露该参与方的失效事实（不重复 cond:consent）
      if (alreadyConditioned) continue; // V4 的 cond:accept 条件已表达该参与方的未决同意
      const servedLegIds = settlementRoute.legs
        .filter(
          (leg) =>
            (leg.payer.kind === "participant-capability" && leg.payer.participantId === participantId) ||
            (leg.payee.kind === "participant-capability" && leg.payee.participantId === participantId),
        )
        .map((leg) => leg.legId);
      conditions.push({
        conditionId: `cond:consent:${participantId}:${settlementRoute.routeId}`,
        kind: "participant_acceptance_required",
        description: `Participant '${participantId}' serves settlement legs [${servedLegIds.join(", ")}] and must explicitly consent to participation; no offer (hence no compensation terms) exists for their service`,
        satisfied: false,
        subjectRef: participantId,
      });
    }
  }

  const evidencePresent = params.inputs.every(
    (b) => b.senderRecord !== null && b.recipientEvidence !== null,
  );
  const infeasibility: PayswapOpportunityInfeasibilityCode[] = [];
  const hasUnsatisfiedCondition = conditions.some((c) => !c.satisfied);

  // wave V9（正式交接 §4 状态细分）：stale/expired > 拒绝参与 > offer 缺席 > 同意未决 >
  // 不可行(unavailable) > feasible。awaiting_acceptance 退役（V9 法则记录在案）。
  const staleEvidenceOutstanding = conditions.some(
    (c) => c.kind === "evidence_refresh_required" && !c.satisfied,
  );
  const staleVerdictDependency = verdict.blockers.some((b) => b.code === "route_fx_evidence_stale");
  // wave T（T-B1）：失效 covering offer 是 stale 类时间事实 —— 阶梯最优先。
  const expiredOfferOutstanding = expiredCoveringOffers.length > 0;
  const participantOfferMissing = participantIdsOnRoute(settlementRoute).some(
    (participantId) =>
      participantAvailableOnRoute(participantId) &&
      !routeOffers.some(
        (o) =>
          o.participant.participantId === participantId &&
          o.legIds.some((id) => settlementRoute.legs.some((l) => l.legId === id)),
      ),
  );
  let state: PayswapOpportunityState = evidencePresent
    ? "evidence_supported"
    : "mathematically_possible";
  if (evidencePresent) {
    if (staleVerdictDependency || staleEvidenceOutstanding || expiredOfferOutstanding) {
      state = "expired_or_stale";
      if (!verdict.feasible) {
        infeasibility.push("opportunity_settlement_ineligible");
      }
      if (hasUnsatisfiedCondition && !verdict.commitmentsOutstanding) {
        infeasibility.push("opportunity_conditions_unsatisfied");
      }
    } else if (declinedCoveringOffers.length > 0) {
      state = "awaiting_participant_consent";
      if (hasUnsatisfiedCondition && !verdict.commitmentsOutstanding) {
        infeasibility.push("opportunity_conditions_unsatisfied");
      }
    } else if (participantOfferMissing) {
      state = "awaiting_participant_offer";
      if (hasUnsatisfiedCondition && !verdict.commitmentsOutstanding) {
        infeasibility.push("opportunity_conditions_unsatisfied");
      }
    } else if (!verdict.feasible) {
      state = "unavailable";
      infeasibility.push("opportunity_settlement_ineligible");
    } else if (verdict.commitmentsOutstanding || hasUnsatisfiedCondition || bridgeConsentUnresolved) {
      state = "awaiting_participant_consent";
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
    partyOutcomes: buildPartyOutcomes(obligations, settlementRoute, verdict.cost.currency, routeOffers),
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
    partyOutcomes: buildPartyOutcomes(obligations, null, currency, []),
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
