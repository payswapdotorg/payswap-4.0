import type { PayswapFinalStatus } from "@zcode/shared/payswap";

/** 同一份已验链的证据快照。读回是观察值，只有引用该次观察的持久裁决能给出终局。 */
export interface PayswapOutcomeEvent {
  readonly kind: string;
  readonly seq?: number;
  readonly legId?: string;
  readonly idempotencyKey?: string;
  readonly readBackEventId?: number;
  readonly contradiction?: boolean;
  readonly verdict?: string;
  readonly outcome?: string;
  readonly providerRef?: string;
  readonly settledAt?: string;
  readonly settledAmount?: { readonly value: string; readonly currency: string };
}

export interface PayswapRecordedOutcome {
  readonly status: Extract<PayswapFinalStatus,
    "pending_at_provider" | "settled" | "failed_not_settled" | "unknown_do_not_resubmit" | "contradiction_needs_operator">;
  readonly observation?: PayswapOutcomeEvent;
  readonly verdict?: string;
  readonly closed: boolean;
}

/** 按原事件序号和操作身份关联，绝不把无裁决的最新读回当成成功。
 * 冲突只能交给操作员；后到的普通成功、重试或重启都无权清除它。 */
export function recordedPayswapOutcomes(records: readonly PayswapOutcomeEvent[]) {
  const observations = new Map<number, PayswapOutcomeEvent>();
  const results = new Map<string, PayswapRecordedOutcome>();
  for (const event of records) {
    const key = event.idempotencyKey;
    if (!key) continue;
    if (event.kind === "read-back" && event.seq !== undefined) {
      observations.set(event.seq, event);
    }
    const previous = results.get(key);
    if (previous?.status === "contradiction_needs_operator") continue;
    if (event.kind === "read-back" && !previous?.closed) {
      results.set(key, { status: "unknown_do_not_resubmit", closed: false });
    }
    if (event.kind !== "reconciliation-verdict") continue;
    const read = event.readBackEventId === undefined ? undefined : observations.get(event.readBackEventId);
    const observation = read?.idempotencyKey === key && read.legId === event.legId ? read : undefined;
    const verdict = event.verdict;
    if (event.contradiction || verdict === "no-provider-record") {
      results.set(key, { status: "contradiction_needs_operator", closed: true, verdict, observation });
      continue;
    }
    if (previous?.closed) continue;
    if (verdict === "settled" && event.contradiction === false &&
        observation?.outcome === "settled" && observation.settledAmount && observation.settledAt) {
      results.set(key, { status: "settled", closed: true, verdict, observation });
    } else if (verdict === "failed" && observation?.outcome === "failed") {
      results.set(key, { status: "failed_not_settled", closed: true, verdict, observation });
    } else if (verdict === "open-pending" && observation?.outcome === "pending") {
      results.set(key, { status: "pending_at_provider", closed: false, verdict, observation });
    } else {
      results.set(key, { status: "unknown_do_not_resubmit", closed: false, verdict, observation });
    }
  }
  return results;
}
