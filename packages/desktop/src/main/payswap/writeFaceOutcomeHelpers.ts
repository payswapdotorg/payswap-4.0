/**
 * PaySwap P8 wave J continuation —— 写面结局投影辅助（自 writeExecutionFace.ts
 * 抽出的单一职责模块：批准裁决 / 读回事件读取 / finalStatus 派生 / 历史腿投影）。
 * 仅被写面消费 —— 无 IO 之外的依赖，永不倒依赖写面（架构无环）。
 */

import type {
  PayswapApprovalVerdict,
  PayswapOperationRequest,
  PayswapProposalRecord,
  PayswapProviderSubmitOutcome,
  PayswapReadBackOutcome,
  PayswapWriteLegProjection,
} from "@zcode/shared/payswap";
import { comparePayswapAmount, derivePayswapFinalStatus } from "@zcode/shared/payswap";
import type {
  PayswapDurableStateProduction,
  PayswapExecutedLegRecord,
} from "@zcode/services/node";

export function approvalVerdictFromProposals(input: {
  readonly proposals: readonly PayswapProposalRecord[];
  readonly request: PayswapOperationRequest;
  readonly nowMs: number;
}): PayswapApprovalVerdict {
  let sawDenied = false;
  let sawExpired = false;
  for (const proposal of input.proposals) {
    const tuple = proposal.tuple;
    const intentMatches =
      tuple.intent !== undefined &&
      tuple.intent.intentId === input.request.intent.intentId &&
      tuple.intent.intentRevision === input.request.intent.intentRevision &&
      tuple.intent.factsDigest === input.request.intent.factsDigest;
    if (!intentMatches) continue;
    const tupleLeg = tuple.route.legs.find(
      (candidate) => candidate.legId === input.request.intent.legId,
    );
    if (tupleLeg === undefined || tupleLeg.idempotencyKey !== input.request.idempotency.key) continue;
    if (tuple.principal !== input.request.principal.principalId) continue;
    const money = input.request.subject.money;
    if (
      money !== undefined &&
      (tupleLeg.currency !== money.currency ||
        comparePayswapAmount(tupleLeg.amount, money.value) !== 0)
    ) {
      continue;
    }
    if (proposal.status === "approved") {
      return { kind: "approved" };
    }
    if (proposal.status === "denied") sawDenied = true;
    if (proposal.expiresAt <= input.nowMs) sawExpired = true;
  }
  if (sawDenied) return { kind: "denied" };
  if (sawExpired) return { kind: "expired" };
  return { kind: "missing" };
}

/** 该幂等键的最新 read-back 事件（对账裁决的 provider 证据面）。 */
export function latestReadBackEvents(
  durableState: PayswapDurableStateProduction,
  idempotencyKey: string,
): ReadonlyArray<Extract<ReturnType<PayswapDurableStateProduction["evidence"]["records"]>[number], { kind: "read-back" }>> {
  const byKey = new Map<
    string,
    Extract<ReturnType<PayswapDurableStateProduction["evidence"]["records"]>[number], { kind: "read-back" }>
  >();
  for (const record of durableState.evidence.records()) {
    if (record.kind === "read-back" && record.idempotencyKey === idempotencyKey) {
      byKey.set(record.legId, record);
    }
  }
  return [...byKey.values()];
}

/**
 * executed verdict（全部腿 submitted）+ 对账腿裁决 → finalStatus 视图
 * （derivePayswapFinalStatus 的判定次序原样：contradiction > settled > pending >
 * indeterminate > 提交侧）。
 */
function resultKindOf(
  submission: { readonly operation: string; readonly object: { readonly canonicalKind: string } | null },
): "collection" | "charge" | "refund" | "transfer" | "payout" {
  switch (submission.operation) {
    case "collections.create":
      return "collection";
    case "collections.confirm":
    case "collections.capture":
      return (submission.object?.canonicalKind ?? "collection") as "collection" | "charge";
    case "refunds.create":
      return "refund";
    case "transfers.create":
      return "transfer";
    default:
      return "payout";
  }
}

/**
 * executed verdict（全部腿 submitted）+ 对账腿裁决 → finalStatus 视图
 * （derivePayswapFinalStatus 的判定次序原样：contradiction > settled > pending >
 * indeterminate > 提交侧）。
 */
export function deriveExecutedFinalStatus(input: {
  readonly legs: readonly PayswapExecutedLegRecord[];
  readonly reconciledLegs: ReadonlyArray<{ readonly verdict: string; readonly contradiction: boolean }>;
  readonly readBackEvents: ReadonlyArray<{ readonly outcome: string; readonly settledAmount?: { readonly value: string; readonly currency: string }; readonly settledAt?: string; readonly providerRef?: string }>;
  readonly submission: { readonly operation: string; readonly object: { readonly canonicalKind: string } | null };
  readonly nowIso: string;
}) {
  const submittedOutcome = (leg: PayswapExecutedLegRecord): PayswapProviderSubmitOutcome => ({
    kind: "submitted",
    providerRef: {
      canonicalKind: resultKindOf(input.submission),
      providerObjectId: leg.providerRef ?? leg.idempotencyKey,
    },
    providerStatus: "submitted",
    acknowledgedAt: input.nowIso,
  });
  const firstLeg = input.legs[0];
  const contradiction = input.reconciledLegs.some((candidate) => candidate.contradiction);
  if (contradiction) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      contradiction: true,
    });
  }
  if (input.reconciledLegs.length === 0) {
    // 无本键对账腿（对账面尚未覆盖 —— 例如读回桥诚实 unknown 后未追加裁决）：
    // 按提交侧如实呈现（provider 承认 ≠ 结算）。
    return firstLeg === undefined
      ? derivePayswapFinalStatus({ submission: { kind: "unknown" } })
      : derivePayswapFinalStatus({ submission: submittedOutcome(firstLeg) });
  }
  const settledReadBack = (): PayswapReadBackOutcome | undefined => {
    const settled = input.readBackEvents.find((event) => event.outcome === "settled");
    if (settled === undefined || settled.settledAmount === undefined || settled.settledAt === undefined) {
      return undefined;
    }
    const firstLeg = input.legs[0];
    return {
      kind: "settled",
      providerRef: {
        canonicalKind: resultKindOf(input.submission),
        providerObjectId: settled.providerRef ?? firstLeg?.providerRef ?? "provider-record",
      },
      providerStatus: "settled",
      settledAt: settled.settledAt,
      settledAmount: settled.settledAmount,
    };
  };
  if (
    input.reconciledLegs.every((candidate) => candidate.verdict === "settled") &&
    settledReadBack() !== undefined
  ) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      verdict: "settled",
      readBack: settledReadBack(),
    });
  }
  if (input.reconciledLegs.every((candidate) => candidate.verdict === "failed")) {
    return derivePayswapFinalStatus({
      submission: { kind: "failed", code: firstLeg?.reason ?? "reconciliation_failed" },
      verdict: "failed",
    });
  }
  if (input.reconciledLegs.some((candidate) => candidate.verdict === "open-pending")) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      verdict: "open-pending",
    });
  }
  return derivePayswapFinalStatus({
    submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
    verdict: "indeterminate",
  });
}

/** 证据账本中该键的历史腿结局 → wire 腿投影（重放臂的诚实投影面）。 */
export function priorLegProjections(
  durableState: PayswapDurableStateProduction,
  idempotencyKey: string,
  payerPrincipalId: string,
): PayswapWriteLegProjection[] {
  const projections: PayswapWriteLegProjection[] = [];
  for (const record of durableState.evidence.records()) {
    if (record.kind === "leg-outcome" && record.idempotencyKey === idempotencyKey) {
      projections.push({
        legId: record.legId,
        idempotencyKey: record.idempotencyKey,
        authorizationId: record.authorizationId,
        payerPrincipalId,
        outcome: record.outcome,
        ...(record.providerRef !== undefined ? { providerRef: record.providerRef } : {}),
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        ...(record.note !== undefined ? { note: record.note } : {}),
      });
    }
  }
  return projections;
}
