import { createHash } from "node:crypto";
import {
  parsePayswapProviderId,
  payswapToMinorUnits,
  type PayswapOpportunityCandidate,
  type PayswapRouteCandidate,
} from "@zcode/shared/payswap";
import { evaluatePayswapEligibility } from "../eligibility/eligibilityEngine.js";
import {
  evaluatePayswapRoutes,
  type PayswapRouteLegEligibilityInput,
} from "../route/routeEvaluation.js";
import { buildPayswapDirectOperationCandidate } from "./directOperationDecision.js";
import type { PayswapFinancialIntent } from "./intentCompiler.js";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";

interface CollectionScope {
  readonly principalId: string;
  readonly workspaceKey: string;
}

interface ComparisonDependencies {
  readonly now: () => string;
  readonly stalenessMs?: number;
  readonly resolveCollectionQuotes?: CollectionQuoteSource;
  readonly resolveSenderCapability: (id: string) =>
    PayswapCapabilityRecord | null | Promise<PayswapCapabilityRecord | null>;
}

interface CollectionQuote {
  readonly quoteId: string;
  readonly providerId: string;
  readonly connectionId: string;
  readonly currency: string;
  readonly net: string;
  readonly fee: string;
  readonly expiresAt: string;
}

// Host-only input. The source must enumerate only connections belonging to this scope.
// It supplies prices for this intent, never eligibility, grants or a credential.
export type CollectionQuoteSource = (input: {
  readonly intent: PayswapFinancialIntent;
  readonly scope: CollectionScope;
}) => readonly CollectionQuote[] | Promise<readonly CollectionQuote[]>;

function minor(value: string, currency: string) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,14})(\.\d{1,6})?$/.test(value)) return null;
  const result = payswapToMinorUnits({ value, currency });
  return result.ok ? BigInt(result.value) : null;
}

export function compareSelfCollection(
  intent: PayswapFinancialIntent,
  deps: ComparisonDependencies,
) {
  return (
    deps.resolveCollectionQuotes !== undefined &&
    intent.kind === "collect" &&
    intent.operation === "collections.create" &&
    !intent.recipient
  );
}

export interface CollectionChoice {
  readonly routeId: string;
  readonly accountId: string;
  readonly expiresAt: number;
}

export async function collectionComparison(
  entry: {
    readonly scope: CollectionScope;
    readonly intent: PayswapFinancialIntent;
    selectedCollectionRoute?: CollectionChoice;
  },
  deps: ComparisonDependencies,
) {
  const { intent, scope } = entry;
  const source = await deps.resolveCollectionQuotes?.({ intent, scope: { ...scope } });
  if (
    !source?.length ||
    source.length > 16 ||
    intent.rail ||
    intent.minimumReliability !== undefined
  )
    return null;
  const quotes = source.map((quote) => ({ ...quote }));
  const currency = intent.amount.currency;
  const amount = minor(intent.amount.value, currency);
  if (amount === null || amount <= 0n) return null;
  const ids = new Set<string>();
  for (const q of quotes) {
    if (
      !q.quoteId?.trim() ||
      !q.connectionId?.trim() ||
      ids.has(q.quoteId) ||
      !parsePayswapProviderId(q.providerId) ||
      q.currency !== currency ||
      minor(q.net, currency) === null ||
      minor(q.fee, currency) === null
    )
      return null;
    ids.add(q.quoteId);
  }
  const records = new Map(
    await Promise.all(
      [...new Set(quotes.map((q) => q.connectionId))].map(
        async (id) => [id, await deps.resolveSenderCapability(id)] as const,
      ),
    ),
  );
  const now = deps.now();
  const time = Date.parse(now);
  if (!Number.isFinite(time) || (intent.deadline && !(Date.parse(intent.deadline) > time)))
    return null;
  const candidates: PayswapRouteCandidate[] = [];
  const eligibilityAnswers: PayswapRouteLegEligibilityInput[] = [];
  const decisions = new Map<
    string,
    { base: PayswapOpportunityCandidate; choice: CollectionChoice }
  >();
  for (const q of quotes) {
    const record = records.get(q.connectionId);
    if (
      !record ||
      record.connectionId !== q.connectionId ||
      q.providerId !== record.providerId ||
      !record.evidence.providerAccountId?.trim() ||
      !(Date.parse(q.expiresAt) > time)
    )
      continue;
    const sender = {
      ...intent.sender,
      providerId: q.providerId,
      connectionId: q.connectionId,
      capabilityRevision: record.revision,
    };
    const base = buildPayswapDirectOperationCandidate({
      intent: { ...intent, sender },
      senderRecord: record,
      ...(deps.stalenessMs === undefined ? {} : { stalenessMs: deps.stalenessMs }),
    });
    const route = base.settlementRoute!;
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          intent.intentId,
          intent.revision,
          q.quoteId,
          q.providerId,
          q.connectionId,
          record.evidence.providerAccountId,
          record.revision,
          q.net,
          currency,
          q.fee,
          q.expiresAt,
        ]),
      )
      .digest("hex");
    const routeId = "collection:" + hash;
    const leg = {
      ...route.legs[0]!,
      legId: "leg:" + hash,
      amount: { value: q.net, currency },
      feeCeiling: { value: q.fee, currency },
    };
    candidates.push({ ...route, routeId, legs: [leg] });
    eligibilityAnswers.push({
      legId: leg.legId,
      answer: evaluatePayswapEligibility({
        record,
        query: leg.eligibilityQuery,
        now,
        ...(deps.stalenessMs === undefined ? {} : { stalenessMs: deps.stalenessMs }),
      }),
    });
    if (
      q.connectionId === intent.sender.connectionId &&
      q.providerId === intent.sender.providerId &&
      record.revision === intent.sender.capabilityRevision &&
      parsePayswapProviderId(q.providerId)?.kind !== "core"
    ) {
      decisions.set(routeId, {
        base,
        choice: {
          routeId,
          accountId: record.evidence.providerAccountId,
          expiresAt: Math.min(
            Date.parse(q.expiresAt),
            intent.deadline ? Date.parse(intent.deadline) : Infinity,
          ),
        },
      });
    }
  }
  const evaluation = evaluatePayswapRoutes({ candidates, eligibilityAnswers, offers: [], now });
  const first = evaluation.verdicts[0];
  let decision: PayswapOpportunityCandidate | null = null;
  if (first?.feasible && !first.commitmentsOutstanding) {
    const route = candidates.find((c) => c.routeId === first.routeId)!;
    const winner = decisions.get(first.routeId);
    const cap = intent.maxTotalCost;
    const limit = cap && cap.currency === currency ? minor(cap.value, currency) : null;
    const fee = minor(first.cost.totalIncrementalCost, currency);
    // 一次意图只保留第一次选择。改价或换账户必须重新确认，不能换腿再扣一次。
    if (winner && fee !== null && (!cap || (limit !== null && amount + fee <= limit))) {
      entry.selectedCollectionRoute ??= winner.choice;
      if (entry.selectedCollectionRoute.routeId !== first.routeId)
        return { candidates, evaluation, decision: null };
      const { base } = winner;
      decision = {
        ...base,
        settlementRoute: route,
        settlementVerdict: { ...first },
        evidenceSnapshot: { ...base.evidenceSnapshot, settlementRouteId: route.routeId },
        rankingRationale: "Lowest eligible host estimate on the nominated connection",
      };
    }
  }
  return { candidates, evaluation, decision };
}
