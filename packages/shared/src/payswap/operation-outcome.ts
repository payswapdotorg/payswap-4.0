/**
 * PaySwap P8 — 类型化结局状态与「诚实最终状态」推导。
 *
 * 法则（normative）：
 * - **provider 承认 ≠ 结算**：`submitted` 只表示 provider 接了请求并给出对象引用；
 *   只有权威读回（read-back）判定 settled 且无 contradiction 时，才允许对外呈现
 *   「已结算」。
 * - **unknown ≠ failed**：提交结果不明时既不能报失败也不能报成功；必须保持
 *   `unknown_do_not_resubmit`，先读回再决定（§6）。
 * - **重试纪律**：重试**必须**复用同一 idempotency key；attempt 递增不改变 key。
 *   `assertPayswapRetryPreservesKey` 是这条法则的可执行断言。
 * - **contradiction 上升**：本地主张与 provider 证据矛盾时不得自行择一，交 operator。
 * - 本模块是纯函数：无 IO、无时钟、无随机。
 */

import type { PayswapProviderObjectRef } from "./operation-contract.js";
import type { PayswapCustomerNextAction } from "./customer-next-action.js";
import type { PayswapMoney } from "./parties.js";

/** provider 提交的四种结局（declined 与 failed 分开：前者是 provider 拒绝，后者是本侧失败）。 */
export const PAYSWAP_PROVIDER_SUBMIT_OUTCOMES = ["submitted", "declined", "failed", "unknown"] as const;
export type PayswapProviderSubmitOutcomeKind = (typeof PAYSWAP_PROVIDER_SUBMIT_OUTCOMES)[number];

export type PayswapProviderSubmitOutcome =
  | {
      readonly kind: "submitted";
      readonly providerRef: PayswapProviderObjectRef;
      /** provider 自己的状态字符串，原样保留用于展示与对账，不参与判定。 */
      readonly providerStatus: string;
      readonly acknowledgedAt: string;
      /**
       * P8 Windows TL handoff 2026-12-21 §2A —— 已 validate 的客户动作**附着在已
       * 收悉结局上**（不再由 adapter 在 submit 内直投 sink）。腿端口先把派发事实
       * 入册（durable 绑定），随后才投递本动作 —— 动作存储/通知的任何故障都不
       * 能改写已收悉结局，也不能丢掉 provider 引用（读回半可再提取）。
       */
      readonly customerAction?: PayswapCustomerNextAction;
    }
  | {
      readonly kind: "declined";
      /** provider 侧拒绝码或标准化码（如 card_declined / INSTRUMENT_DECLINED）。 */
      readonly code: string;
      readonly providerStatus: string;
      readonly message?: string;
    }
  | {
      readonly kind: "failed";
      /** 本侧失败码（网络前失败、参数被拒、装配错误）。 */
      readonly code: string;
      readonly message?: string;
    }
  | {
      readonly kind: "unknown";
      /** 已提交但结果不明（超时、连接中断、5xx）。**绝不可**当作失败。 */
      readonly note?: string;
    };

/** 权威读回结局 —— 与 P7 `PayswapReadBackOutcome` 同构（不另立一套）。 */
export const PAYSWAP_READ_BACK_OUTCOMES = ["settled", "failed", "no-record", "pending", "unknown"] as const;
export type PayswapReadBackOutcome =
  | {
      readonly kind: "settled";
      readonly providerRef: PayswapProviderObjectRef;
      readonly providerStatus: string;
      readonly settledAt: string;
      readonly settledAmount: PayswapMoney;
    }
  | { readonly kind: "failed"; readonly reason: string; readonly providerStatus?: string }
  | { readonly kind: "no-record" }
  | { readonly kind: "pending"; readonly providerStatus: string; readonly note?: string }
  | { readonly kind: "unknown"; readonly note?: string };

/** 对账裁决 —— 与 P7 `PayswapReconciliationVerdict` 同一闭集。 */
export const PAYSWAP_RECONCILIATION_VERDICTS = [
  "settled",
  "failed",
  "no-provider-record",
  "open-pending",
  "indeterminate",
] as const;
export type PayswapReconciliationVerdict = (typeof PAYSWAP_RECONCILIATION_VERDICTS)[number];

/** 对外最终状态（闭集）。这是用户唯一应看到的结算语义。 */
export const PAYSWAP_FINAL_STATUSES = [
  "provider_acknowledged_not_settled",
  "submitted_awaiting_readback",
  "pending_at_provider",
  "settled",
  "declined",
  "failed_not_settled",
  "unknown_do_not_resubmit",
  "contradiction_needs_operator",
] as const;
export type PayswapFinalStatus = (typeof PAYSWAP_FINAL_STATUSES)[number];

export const PAYSWAP_RETRY_MODES = [
  "none",
  "same_key_after_readback",
  "new_key_after_reapproval",
] as const;
export type PayswapRetryMode = (typeof PAYSWAP_RETRY_MODES)[number];

export interface PayswapFinalStatusView {
  readonly status: PayswapFinalStatus;
  /** 仅 `settled` 为 true —— 「provider 承认」永不置此位。 */
  readonly settled: boolean;
  readonly retry: PayswapRetryMode;
  readonly requiresOperator: boolean;
  readonly userMessage: string;
}

export interface PayswapFinalStatusInput {
  readonly submission: PayswapProviderSubmitOutcome;
  readonly readBack?: PayswapReadBackOutcome;
  readonly verdict?: PayswapReconciliationVerdict;
  readonly contradiction?: boolean;
}

const VIEWS: Readonly<Record<PayswapFinalStatus, PayswapFinalStatusView>> = {
  provider_acknowledged_not_settled: {
    status: "provider_acknowledged_not_settled",
    settled: false,
    retry: "same_key_after_readback",
    requiresOperator: false,
    userMessage: "Provider accepted the request; settlement is not yet confirmed by read-back.",
  },
  submitted_awaiting_readback: {
    status: "submitted_awaiting_readback",
    settled: false,
    retry: "same_key_after_readback",
    requiresOperator: false,
    userMessage: "Submitted; awaiting authoritative provider read-back.",
  },
  pending_at_provider: {
    status: "pending_at_provider",
    settled: false,
    retry: "same_key_after_readback",
    requiresOperator: false,
    userMessage: "The provider reports the operation as still pending. It is not settled yet.",
  },
  settled: {
    status: "settled",
    settled: true,
    retry: "none",
    requiresOperator: false,
    userMessage: "Settled: authoritative provider read-back confirms the funds moved.",
  },
  declined: {
    status: "declined",
    settled: false,
    retry: "new_key_after_reapproval",
    requiresOperator: false,
    userMessage: "The provider declined the operation. No funds moved for this attempt.",
  },
  failed_not_settled: {
    status: "failed_not_settled",
    settled: false,
    retry: "new_key_after_reapproval",
    requiresOperator: false,
    userMessage: "The operation failed before settlement. No funds moved.",
  },
  unknown_do_not_resubmit: {
    status: "unknown_do_not_resubmit",
    settled: false,
    retry: "same_key_after_readback",
    requiresOperator: false,
    userMessage:
      "Outcome is unknown. Do not resubmit. Read back with the same idempotency key to determine the outcome.",
  },
  contradiction_needs_operator: {
    status: "contradiction_needs_operator",
    settled: false,
    retry: "none",
    requiresOperator: true,
    userMessage:
      "Local evidence and provider evidence contradict each other. This needs operator review before any further action.",
  },
};

/**
 * 推导对外最终状态。优先级是硬编码的**判定次序**，不是偏好：
 * contradiction > settled > failed > pending > indeterminate > 提交侧结局。
 */
export function derivePayswapFinalStatus(input: PayswapFinalStatusInput): PayswapFinalStatusView {
  if (input.contradiction === true) return VIEWS.contradiction_needs_operator;

  const verdict = input.verdict;
  if (verdict === "settled") {
    // 读回必须同时给出 settled 证据；只有裁决而没有读回证据 = 不得报结算。
    if (input.readBack?.kind === "settled") {
      // 本地主张「未动钱」而 provider 证据「已结算」= 矛盾，不得择一。
      if (input.submission.kind === "failed" || input.submission.kind === "declined") {
        return VIEWS.contradiction_needs_operator;
      }
      return VIEWS.settled;
    }
    return VIEWS.submitted_awaiting_readback;
  }
  if (verdict === "failed") return VIEWS.failed_not_settled;
  if (verdict === "open-pending") return VIEWS.pending_at_provider;
  if (verdict === "no-provider-record") {
    // 我们持有提交事实而 provider 无记录 —— 由对账侧置 contradiction；防御性兜底。
    return VIEWS.contradiction_needs_operator;
  }
  if (verdict === "indeterminate") {
    return input.submission.kind === "unknown"
      ? VIEWS.unknown_do_not_resubmit
      : VIEWS.submitted_awaiting_readback;
  }

  switch (input.submission.kind) {
    case "unknown":
      return VIEWS.unknown_do_not_resubmit;
    case "declined":
      return VIEWS.declined;
    case "failed":
      return VIEWS.failed_not_settled;
    case "submitted":
      // 有读回但未裁决：读回本身领先于对账时，按读回如实呈现，绝不升级为 settled。
      if (input.readBack?.kind === "settled") return VIEWS.submitted_awaiting_readback;
      if (input.readBack?.kind === "failed") return VIEWS.failed_not_settled;
      if (input.readBack?.kind === "pending") return VIEWS.pending_at_provider;
      return VIEWS.provider_acknowledged_not_settled;
  }
}

/** 按对外状态取视图（duplicate 回放已入册结局时使用）。 */
export function payswapFinalStatusViewOf(status: PayswapFinalStatus): PayswapFinalStatusView {
  return VIEWS[status];
}

export class PayswapRetryLawViolation extends Error {
  readonly code = "idempotency_key_changed_on_retry";
  constructor(previousKey: string, nextKey: string) {
    super(
      `retry must reuse the idempotency key derived from the grant tuple (previous=${previousKey}, next=${nextKey})`,
    );
    this.name = "PayswapRetryLawViolation";
  }
}

/**
 * 重试法则的可执行断言：同一个 operation identity 的重试**必须**复用同一 key。
 * 换 key 会让 provider 产生第二笔资金效果（Stripe/PayPal）或在 Paystack 上撞
 * reference 唯一性 —— 两种都是事故。
 */
export function assertPayswapRetryPreservesKey(previous: {
  readonly idempotencyKey: string;
  readonly attempt: number;
}): (next: { readonly idempotencyKey: string; readonly attempt: number }) => void {
  return (next) => {
    if (next.idempotencyKey !== previous.idempotencyKey) {
      throw new PayswapRetryLawViolation(previous.idempotencyKey, next.idempotencyKey);
    }
    if (next.attempt <= previous.attempt) {
      throw new Error(`retry attempt must increase (previous=${previous.attempt}, next=${next.attempt})`);
    }
  };
}

/**
 * 生成下一次尝试的幂等身份：key 逐字不变，attempt +1。
 * 这是唯一允许产生 attempt 增量的入口 —— 调用方无法自行拼一个新 key。
 */
export function nextPayswapAttempt(previous: {
  readonly idempotencyKey: string;
  readonly attempt: number;
}): { readonly idempotencyKey: string; readonly attempt: number } {
  return { idempotencyKey: previous.idempotencyKey, attempt: previous.attempt + 1 };
}

/**
 * 把契约结局映射回 P7 既有执行端口的三态（`PayswapExecutionLegOutcome`），
 * 使 P7-C saga 与 P8 adapter 共用一条语义：declined 在 P7 面上表现为
 * `failed{reason:"provider_declined:<code>"}`。
 */
export function toPayswapExecutionLegOutcome(outcome: PayswapProviderSubmitOutcome):
  | { readonly kind: "submitted"; readonly providerRef: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "unknown"; readonly note?: string } {
  switch (outcome.kind) {
    case "submitted":
      return { kind: "submitted", providerRef: outcome.providerRef.providerObjectId };
    case "declined":
      return { kind: "failed", reason: `provider_declined:${outcome.code}` };
    case "failed":
      return { kind: "failed", reason: outcome.code };
    case "unknown":
      return outcome.note === undefined ? { kind: "unknown" } : { kind: "unknown", note: outcome.note };
  }
}
