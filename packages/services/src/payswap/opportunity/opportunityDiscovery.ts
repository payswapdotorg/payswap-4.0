/**
 * PaySwap P6 wave O/O2 —— 机会发现半（四类 builder：双边净额、三方环、参与方
 * 辅助、条件机会；从 opportunityEngine.ts 抽出以严守 architecture-policy
 * maxFileLines ≤ 800）。
 *
 * 法则（与引擎头注同源）：party key 精确互匹配；原义务不可变；id = 完整身份
 * 元组 SHA-256；跨币种对手对诚实缺席（FX 证据法则 fail-closed）。
 */

import type {
  PayswapFulfillmentProofLine,
  PayswapObligationRef,
  PayswapOpportunityCandidate,
  PayswapRouteCandidate,
  PayswapRouteLeg,
} from "@zcode/shared/payswap";
import {
  addExactDecimal,
  compareExactDecimal,
  multiplyExactDecimal,
  splitExactDecimal,
  subtractExactDecimal,
} from "./opportunityRanking.js";
import {
  assembleRouteOpportunity,
  assembleZeroTransferOpportunity,
  deriveDeterministicId,
  directLegFor,
  obligationRefOf,
  recipientAcceptsRail,
} from "./opportunityAssembly.js";
import type { PayswapObligationInput, PayswapOpportunityDiscoveryInput } from "./opportunityContracts.js";

/** Cases 1 & 3: bilateral netting (direct leg) + participant-assisted (composed two legs). */
export function buildBilateralAndAssisted(
  a: PayswapObligationInput,
  b: PayswapObligationInput,
  input: PayswapOpportunityDiscoveryInput,
): PayswapOpportunityCandidate[] {
  const oa = obligationRefOf(a);
  const ob = obligationRefOf(b);
  const opposing =
    oa.beneficiaryPartyKey === ob.payerPartyKey && ob.beneficiaryPartyKey === oa.payerPartyKey;
  if (!opposing) return [];
  if (
    a.senderRecord === null ||
    a.recipientEvidence === null ||
    b.senderRecord === null ||
    b.recipientEvidence === null
  ) {
    return [];
  }
  // 跨币种对手义务对：诚实缺席（FX 换算需显式证据法则 —— P5 evaluator fail-closed）。
  if (oa.amount.currency !== ob.amount.currency) return [];

  const cmp = compareExactDecimal(oa.amount.value, ob.amount.value);
  if (cmp === 0) {
    const reduced = addExactDecimal(oa.amount.value, ob.amount.value);
    return [
      assembleZeroTransferOpportunity({
        kind: "bilateral_netting",
        inputs: [a, b],
        resolveEligibility: input.resolveSettlementEligibility,
        now: input.now,
        principalReduced: reduced,
        fulfillmentProof: [
          {
            intentId: oa.intentId,
            coveredAmount: oa.amount,
            equation: `full offset ${oa.amount.value} against ${ob.intentId} = obligation ${oa.amount.value}`,
          },
          {
            intentId: ob.intentId,
            coveredAmount: ob.amount,
            equation: `full offset ${ob.amount.value} against ${oa.intentId} = obligation ${ob.amount.value}`,
          },
        ],
      }),
    ];
  }

  const survivorInput = cmp > 0 ? a : b;
  const survivor = cmp > 0 ? oa : ob;
  const offset = cmp > 0 ? ob : oa;
  const netValue = subtractExactDecimal(survivor.amount.value, offset.amount.value);
  if (splitExactDecimal(netValue)!.units <= 0n) return [];
  const reduced = addExactDecimal(offset.amount.value, offset.amount.value);

  const out: PayswapOpportunityCandidate[] = [];
  const senderRail = survivorInput.intent.rail?.class ?? "psp_internal";
  const directCovered = recipientAcceptsRail(survivorInput.recipientEvidence!, senderRail);

  // 1) Direct bilateral netting settlement leg
  if (directCovered) {
    const routeId = `netting:${deriveDeterministicId("netting-settlement", [
      oa.intentId,
      ob.intentId,
      netValue,
      survivor.amount.currency,
    ])}`;
    const leg = directLegFor(survivorInput, routeId, 1, netValue);
    const candidate: PayswapRouteCandidate = {
      routeId,
      intentId: survivor.intentId,
      kind: "direct",
      legs: [leg],
      routeFacts: {
        recipientRef: survivorInput.recipientEvidence!,
        amount: { value: netValue, currency: survivor.amount.currency },
        purpose: survivorInput.intent.purpose,
      },
      evidenceSnapshot: {
        senderCapabilityRevision: survivorInput.senderRecord!.revision,
        recipientEvidenceVerifiedAt: survivorInput.recipientEvidence!.identity.verifiedAt,
        registryRevision: survivorInput.senderRecord!.revision,
      },
    };
    out.push(
      assembleRouteOpportunity({
        kind: "bilateral_netting",
        inputs: [a, b],
        settlementRoute: candidate,
        offers: input.offers,
        fxConversions: input.fxConversions ?? [],
        resolveEligibility: input.resolveSettlementEligibility,
        now: input.now,
        principalReduced: reduced,
        transfersAfterSettlement: 1,
        fulfillmentProof: [
          {
            intentId: survivor.intentId,
            coveredAmount: survivor.amount,
            equation: `net ${netValue} + offset ${offset.amount.value} = obligation ${survivor.amount.value}`,
          },
          {
            intentId: offset.intentId,
            coveredAmount: offset.amount,
            equation: `cancelled by offset against ${survivor.intentId}`,
          },
        ],
      }),
    );
  }

  // 3) Participant-assisted: available rail_bridge bridges (senderRail -> each recipientRail)
  const bridges = [...(input.participants ?? [])]
    .filter((p) => p.financialRole === "rail_bridge" && p.availability.status === "available")
    .sort((x, y) => (x.participantId < y.participantId ? -1 : x.participantId > y.participantId ? 1 : 0));
  const recipientRails = [
    ...new Set(survivorInput.recipientEvidence!.acceptances.map((acc) => acc.rail.class)),
  ].sort();

  for (const participant of bridges) {
    for (const recipientRail of recipientRails) {
      if (recipientRail === senderRail) continue;
      const routeId = `assisted:${deriveDeterministicId("participant-assisted", [
        oa.intentId,
        ob.intentId,
        participant.participantId,
        senderRail,
        recipientRail,
        netValue,
        survivor.amount.currency,
      ])}`;
      const leg1: PayswapRouteLeg = {
        legId: `${routeId}:leg-1`,
        dependsOn: [],
        payer: {
          kind: "connected-account",
          principalId: survivor.payerPartyKey,
          connectionId: survivorInput.intent.sender.connectionId,
          providerId: survivorInput.intent.sender.providerId,
          capabilityRevision: survivorInput.intent.sender.capabilityRevision,
        },
        payee: participant,
        rail: { class: senderRail },
        providerOperation: survivorInput.intent.operation,
        amount: { value: netValue, currency: survivor.amount.currency },
        eligibilityQuery: {
          operation: survivorInput.intent.operation,
          connectionId: survivorInput.intent.sender.connectionId,
          constraints: {
            currency: survivor.amount.currency,
            purpose: survivor.purpose,
            recipientKind: "verified-recipient",
          },
        },
      };
      const leg2: PayswapRouteLeg = {
        legId: `${routeId}:leg-2`,
        dependsOn: [leg1.legId],
        payer: participant,
        payee: survivorInput.recipientEvidence!,
        rail: { class: recipientRail },
        providerOperation: survivorInput.intent.operation,
        amount: { value: netValue, currency: survivor.amount.currency },
        eligibilityQuery: {
          operation: survivorInput.intent.operation,
          connectionId: participant.verifiedCapability.connectionId ?? participant.participantId,
          constraints: {
            currency: survivor.amount.currency,
            purpose: survivor.purpose,
            recipientKind: "verified-recipient",
          },
        },
      };
      const candidate: PayswapRouteCandidate = {
        routeId,
        intentId: survivor.intentId,
        kind: "composed",
        legs: [leg1, leg2],
        routeFacts: {
          recipientRef: survivorInput.recipientEvidence!,
          amount: { value: netValue, currency: survivor.amount.currency },
          purpose: survivorInput.intent.purpose,
        },
        evidenceSnapshot: {
          senderCapabilityRevision: survivorInput.senderRecord!.revision,
          recipientEvidenceVerifiedAt: survivorInput.recipientEvidence!.identity.verifiedAt,
          registryRevision: survivorInput.senderRecord!.revision,
        },
      };
      out.push(
        assembleRouteOpportunity({
          kind: "participant_assisted",
          inputs: [a, b],
          settlementRoute: candidate,
          offers: input.offers,
          fxConversions: input.fxConversions ?? [],
          resolveEligibility: input.resolveSettlementEligibility,
          now: input.now,
          principalReduced: reduced,
          transfersAfterSettlement: 2,
          privacyDisclosureCount: 1,
          fulfillmentProof: [
            {
              intentId: survivor.intentId,
              coveredAmount: survivor.amount,
              equation: `participant-bridged net ${netValue} (${senderRail}->${recipientRail}) + offset ${offset.amount.value} = obligation ${survivor.amount.value}`,
            },
            {
              intentId: offset.intentId,
              coveredAmount: offset.amount,
              equation: `cancelled by offset against ${survivor.intentId}`,
            },
          ],
        }),
      );
    }
  }

  return out;
}

/** Case 2: 3-party directed cycle clearing (equal full-offset and unequal reduced-leg cycles). */
export function buildThreePartyCycle(
  cycle: readonly [PayswapObligationInput, PayswapObligationInput, PayswapObligationInput],
  input: PayswapOpportunityDiscoveryInput,
): PayswapOpportunityCandidate | null {
  const [a, b, c] = cycle;
  const refs: readonly PayswapObligationRef[] = [
    obligationRefOf(a),
    obligationRefOf(b),
    obligationRefOf(c),
  ];
  const currency = refs[0]!.amount.currency;
  if (refs[1]!.amount.currency !== currency || refs[2]!.amount.currency !== currency) return null;
  if (
    refs[0]!.beneficiaryPartyKey !== refs[1]!.payerPartyKey ||
    refs[1]!.beneficiaryPartyKey !== refs[2]!.payerPartyKey ||
    refs[2]!.beneficiaryPartyKey !== refs[0]!.payerPartyKey
  ) {
    return null;
  }
  if (new Set(refs.map((r) => r.payerPartyKey)).size !== 3) return null;
  if (cycle.some((x) => x.senderRecord === null || x.recipientEvidence === null)) return null;

  let minVal = refs[0]!.amount.value;
  if (compareExactDecimal(refs[1]!.amount.value, minVal) < 0) minVal = refs[1]!.amount.value;
  if (compareExactDecimal(refs[2]!.amount.value, minVal) < 0) minVal = refs[2]!.amount.value;
  const principalReduced = multiplyExactDecimal(minVal, "3");

  const residuals = cycle.map((item, idx) => ({
    item,
    ref: refs[idx]!,
    residual: subtractExactDecimal(refs[idx]!.amount.value, minVal),
  }));
  const positiveResiduals = residuals.filter((r) => splitExactDecimal(r.residual)!.units > 0n);

  const proofs: PayswapFulfillmentProofLine[] = residuals.map((r) => ({
    intentId: r.ref.intentId,
    coveredAmount: r.ref.amount,
    equation:
      splitExactDecimal(r.residual)!.units === 0n
        ? `cycle offset ${minVal} = obligation ${r.ref.amount.value}`
        : `residual ${r.residual} + cycle offset ${minVal} = obligation ${r.ref.amount.value}`,
  }));

  if (positiveResiduals.length === 0) {
    return assembleZeroTransferOpportunity({
      kind: "cycle_clearing",
      inputs: cycle,
      resolveEligibility: input.resolveSettlementEligibility,
      now: input.now,
      principalReduced,
      fulfillmentProof: proofs,
    });
  }

  const routeId = `cycle:${deriveDeterministicId("cycle-clearing", [
    ...refs.map((r) => r.intentId),
    minVal,
    currency,
  ])}`;
  const legs = positiveResiduals.map((r, idx) => directLegFor(r.item, routeId, idx + 1, r.residual));
  const primary = positiveResiduals[0]!;
  const candidate: PayswapRouteCandidate = {
    routeId,
    intentId: primary.ref.intentId,
    kind: "composed",
    legs,
    routeFacts: {
      recipientRef: primary.item.recipientEvidence!,
      amount: { value: primary.residual, currency },
      purpose: primary.item.intent.purpose,
    },
    evidenceSnapshot: {
      senderCapabilityRevision: primary.item.senderRecord!.revision,
      recipientEvidenceVerifiedAt: primary.item.recipientEvidence!.identity.verifiedAt,
      registryRevision: primary.item.senderRecord!.revision,
    },
  };

  return assembleRouteOpportunity({
    kind: "cycle_clearing",
    inputs: cycle,
    settlementRoute: candidate,
    offers: input.offers,
    fxConversions: input.fxConversions ?? [],
    resolveEligibility: input.resolveSettlementEligibility,
    now: input.now,
    principalReduced,
    transfersAfterSettlement: legs.length,
    fulfillmentProof: proofs,
  });
}

/** Case 4: Conditional opportunity — only an UNAVAILABLE rail_bridge could bridge an uncovered net settlement. */
export function buildConditionalOpportunities(
  a: PayswapObligationInput,
  b: PayswapObligationInput,
  input: PayswapOpportunityDiscoveryInput,
): PayswapOpportunityCandidate[] {
  const oa = obligationRefOf(a);
  const ob = obligationRefOf(b);
  const opposing =
    oa.beneficiaryPartyKey === ob.payerPartyKey && ob.beneficiaryPartyKey === oa.payerPartyKey;
  if (!opposing) return [];
  if (
    a.senderRecord === null ||
    a.recipientEvidence === null ||
    b.senderRecord === null ||
    b.recipientEvidence === null
  ) {
    return [];
  }
  if (oa.amount.currency !== ob.amount.currency) return [];
  const cmp = compareExactDecimal(oa.amount.value, ob.amount.value);
  if (cmp === 0) return [];
  const survivorInput = cmp > 0 ? a : b;
  const survivor = cmp > 0 ? oa : ob;
  const offset = cmp > 0 ? ob : oa;
  const senderRail = survivorInput.intent.rail?.class ?? "psp_internal";
  if (recipientAcceptsRail(survivorInput.recipientEvidence!, senderRail)) return [];

  const unavailableBridges = [...(input.participants ?? [])]
    .filter((p) => p.financialRole === "rail_bridge" && p.availability.status !== "available")
    .sort((x, y) => (x.participantId < y.participantId ? -1 : x.participantId > y.participantId ? 1 : 0));
  if (unavailableBridges.length === 0) return [];

  const netValue = subtractExactDecimal(survivor.amount.value, offset.amount.value);
  const reduced = addExactDecimal(offset.amount.value, offset.amount.value);
  const targetRail = [
    ...new Set(survivorInput.recipientEvidence!.acceptances.map((x) => x.rail.class)),
  ].sort()[0];
  if (targetRail === undefined || targetRail === senderRail) return [];

  const out: PayswapOpportunityCandidate[] = [];
  for (const participant of unavailableBridges) {
    const routeId = `conditional:${deriveDeterministicId("conditional-bridge", [
      oa.intentId,
      ob.intentId,
      participant.participantId,
      senderRail,
      targetRail,
    ])}`;
    const leg1 = directLegFor(survivorInput, routeId, 1, netValue);
    const leg2: PayswapRouteLeg = {
      legId: `${routeId}:leg-2`,
      dependsOn: [leg1.legId],
      payer: participant,
      payee: survivorInput.recipientEvidence!,
      rail: { class: targetRail },
      providerOperation: survivorInput.intent.operation,
      amount: { value: netValue, currency: survivor.amount.currency },
      eligibilityQuery: {
        operation: survivorInput.intent.operation,
        connectionId: participant.verifiedCapability.connectionId ?? participant.participantId,
        constraints: {
          currency: survivor.amount.currency,
          purpose: survivor.purpose,
          recipientKind: "verified-recipient",
        },
      },
    };
    const candidate: PayswapRouteCandidate = {
      routeId,
      intentId: survivor.intentId,
      kind: "conditional",
      legs: [{ ...leg1, payee: participant }, leg2],
      routeFacts: {
        recipientRef: survivorInput.recipientEvidence!,
        amount: { value: netValue, currency: survivor.amount.currency },
        purpose: survivorInput.intent.purpose,
      },
      evidenceSnapshot: {
        senderCapabilityRevision: survivorInput.senderRecord!.revision,
        recipientEvidenceVerifiedAt: survivorInput.recipientEvidence!.identity.verifiedAt,
        registryRevision: survivorInput.senderRecord!.revision,
      },
    };
    out.push(
      assembleRouteOpportunity({
        kind: "conditional",
        inputs: [a, b],
        settlementRoute: candidate,
        offers: input.offers,
        fxConversions: input.fxConversions ?? [],
        resolveEligibility: input.resolveSettlementEligibility,
        now: input.now,
        principalReduced: reduced,
        transfersAfterSettlement: 2,
        privacyDisclosureCount: 1,
        extraConditions: [
          {
            conditionId: `cond:avail:${participant.participantId}`,
            kind: "evidence_refresh_required",
            description: `Participant '${participant.participantId}' availability is '${participant.availability.status}' and must become 'available' with fresh evidence before execution can be considered`,
            satisfied: false,
            subjectRef: participant.participantId,
          },
        ],
        fulfillmentProof: [
          {
            intentId: survivor.intentId,
            coveredAmount: survivor.amount,
            equation: `conditional net ${netValue} (${senderRail}->${targetRail}) + offset ${offset.amount.value} = obligation ${survivor.amount.value}`,
          },
          {
            intentId: offset.intentId,
            coveredAmount: offset.amount,
            equation: `cancelled by offset against ${survivor.intentId}`,
          },
        ],
      }),
    );
  }
  return out;
}
