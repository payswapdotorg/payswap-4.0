/**
 * PaySwap P8 — 崩溃/并发恢复法则（**不执行、不派发**）。
 *
 * 法则（normative）：
 * - **有指纹无结局 ≠ 可以重投**（P8 review Finding 5）：指纹先于派发入账（这是
 *   P7-D2 的锚点）。因此「指纹在、结局不在」只有两种解释 —— 派发之前崩溃，或派发
 *   之后、结局入账之前崩溃。后者意味着 provider **可能已经收到请求**。此时唯一
 *   允许的动作是先按同一身份读回（`read_back_before_submit`），绝不重新提交。
 * - **同键异指纹 = 拒绝**：同一 idempotency key 拿来跑不同的操作（金额/收款方/路线
 *   变了）不是重试，是重放攻击或装配错误。
 * - **同键同指纹 = 回放已入册结局**：不再触达 provider。
 * - **并发必须互斥**：两个并发请求持同一 key 时，只有一个能拿到租约；另一个
 *   `operation_in_flight`。进程内 Map 是原子的；跨进程宿主必须把
 *   `PayswapOperationReservationPort` 实现在持久账本上（TTL 由 host 定）。
 * - 纯决策：无 IO、无时钟（时刻由调用方给）。
 */

import { payswapCanonicalDigest } from "./protocols/canonical-digest.js";
import type { PayswapFinalStatus } from "./operation-outcome.js";
import type { PayswapOperationRequest, PayswapProviderSubmission } from "./operation-contract.js";

export const PAYSWAP_RECOVERY_ACTIONS = [
  "submit",
  "read_back_before_submit",
  "replay_stored_outcome",
  "do_not_resubmit",
] as const;
export type PayswapRecoveryAction = (typeof PAYSWAP_RECOVERY_ACTIONS)[number];

export const PAYSWAP_RECOVERY_REFUSAL_CODES = ["replay_detected", "operation_in_flight"] as const;
export type PayswapRecoveryRefusalCode = (typeof PAYSWAP_RECOVERY_REFUSAL_CODES)[number];

/**
 * 账本里关于「同一 idempotency key 的既往尝试」的事实投影。
 * `outcomeStatus` 是已入册的终局（读回之后才有），不是提交侧的猜测。
 */
export interface PayswapPriorAttemptFacts {
  readonly fingerprint?: string;
  readonly outcomeStatus?: PayswapFinalStatus;
  readonly inFlight?: boolean;
}

export type PayswapRecoveryDecision =
  | { readonly action: "submit" }
  | {
      readonly action: "read_back_before_submit";
      readonly reason: "fingerprint_recorded_without_outcome";
    }
  | { readonly action: "replay_stored_outcome"; readonly status: PayswapFinalStatus }
  | {
      readonly action: "do_not_resubmit";
      readonly code: PayswapRecoveryRefusalCode;
      readonly note?: string;
    };

/**
 * 判定次序是法则，不是偏好：并发 > 不同指纹 > 已入册结局 > 有指纹无结局 > 首次提交。
 */
export function decidePayswapRecovery(input: {
  readonly presentedFingerprint: string;
  readonly prior: PayswapPriorAttemptFacts;
}): PayswapRecoveryDecision {
  const { prior, presentedFingerprint } = input;

  if (prior.inFlight === true) {
    return {
      action: "do_not_resubmit",
      code: "operation_in_flight",
      note: "another attempt holds the reservation for this idempotency key",
    };
  }

  if (prior.fingerprint !== undefined && prior.fingerprint !== presentedFingerprint) {
    return {
      action: "do_not_resubmit",
      code: "replay_detected",
      note: "the same idempotency key was presented with a different operation fingerprint",
    };
  }

  if (prior.fingerprint !== undefined && prior.outcomeStatus !== undefined) {
    return { action: "replay_stored_outcome", status: prior.outcomeStatus };
  }

  if (prior.fingerprint !== undefined) {
    // 关键行：指纹在、结局不在。绝不能走 submit —— provider 可能已经收到原请求。
    return { action: "read_back_before_submit", reason: "fingerprint_recorded_without_outcome" };
  }

  return { action: "submit" };
}

/** 租约端口：跨进程宿主必须把实现落在持久账本上（不是内存 Map）。 */
export interface PayswapOperationReservationPort {
  claim(input: {
    readonly idempotencyKey: string;
    readonly fingerprint: string;
    readonly at: number;
  }):
    | { readonly status: "claimed" }
    | { readonly status: "held"; readonly since: number }
    | { readonly status: "reclaimed_stale"; readonly previousSince: number };
  release(idempotencyKey: string): void;
  /** 已持租约的 key → 持有起点（诊断/测试用）。 */
  holdings(): ReadonlyMap<string, number>;
}

export class PayswapReservationConflict extends Error {
  readonly code = "operation_in_flight";
  constructor(idempotencyKey: string, since: number) {
    super(`idempotency key ${idempotencyKey} is already reserved since ${new Date(since).toISOString()}`);
    this.name = "PayswapReservationConflict";
  }
}

/**
 * 进程内参考实现。`ttlMs` 后的租约视为陈旧（崩溃恢复），可被同一 key 重新占用。
 * 单线程 JS 里 Map 操作是原子的 —— 这正是并发测试要钉住的行为；跨进程场景请换
 * 持久实现，不要把这个类当作分布式锁。
 */
export function createPayswapInMemoryReservations(options: {
  readonly ttlMs: number;
}): PayswapOperationReservationPort {
  const held = new Map<string, number>();
  return {
    claim({ idempotencyKey, at }) {
      const since = held.get(idempotencyKey);
      if (since !== undefined) {
        if (at - since < options.ttlMs) return { status: "held", since };
        held.set(idempotencyKey, at);
        return { status: "reclaimed_stale", previousSince: since };
      }
      held.set(idempotencyKey, at);
      return { status: "claimed" };
    },
    release(idempotencyKey) {
      held.delete(idempotencyKey);
    },
    holdings() {
      return new Map(held);
    },
  };
}

/**
 * 操作指纹：覆盖所有改变资金含义的事实。序列化复用 P3 的 JCS 摘要 —— 不另写
 * canonicalizer（两份实现漂移即违约）。
 */
export async function fingerprintPayswapOperation(input: {
  readonly request: PayswapOperationRequest;
  readonly submission: PayswapProviderSubmission;
}): Promise<string> {
  const { request, submission } = input;
  return payswapCanonicalDigest({
    contractVersion: request.contractVersion,
    provider: request.provider,
    environment: submission.environment,
    operation: request.operation,
    principalId: submission.principalId,
    connectedAccountId: submission.connectedAccountId,
    providerAccountId: submission.providerAccountId,
    subject: request.subject,
    intent: request.intent,
    authorization: {
      grantId: request.authorization.grantId,
      grantSequence: request.authorization.grantSequence,
    },
    idempotencyKey: request.idempotency.key,
  });
}
