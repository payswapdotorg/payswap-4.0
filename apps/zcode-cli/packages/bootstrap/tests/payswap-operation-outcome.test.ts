import { describe, expect, it } from "vitest";
import {
  assertPayswapRetryPreservesKey,
  derivePayswapFinalStatus,
  nextPayswapAttempt,
  PayswapRetryLawViolation,
  payswapFinalStatusViewOf,
  toPayswapExecutionLegOutcome,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome,
} from "@zcode/shared/payswap";

const acknowledged: PayswapProviderSubmitOutcome = {
  kind: "submitted",
  providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
  providerStatus: "pending",
  acknowledgedAt: "2026-12-08T09:00:02Z",
};

const settledReadBack: PayswapReadBackOutcome = {
  kind: "settled",
  providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
  providerStatus: "paid",
  settledAt: "2026-12-08T09:00:05Z",
  settledAmount: { value: "50.00", currency: "USD" },
};

describe("final status — provider acknowledgement is not settlement", () => {
  it("never reports settlement for a bare acknowledgement", () => {
    const view = derivePayswapFinalStatus({ submission: acknowledged });
    expect(view.status).toBe("provider_acknowledged_not_settled");
    expect(view.settled).toBe(false);
  });

  it("does not report settlement when a settled verdict arrives without read-back evidence", () => {
    const view = derivePayswapFinalStatus({ submission: acknowledged, verdict: "settled" });
    expect(view.settled).toBe(false);
    expect(view.status).toBe("submitted_awaiting_readback");
  });

  it("reports settlement only with a settled verdict and settled read-back", () => {
    const view = derivePayswapFinalStatus({
      submission: acknowledged,
      readBack: settledReadBack,
      verdict: "settled",
    });
    expect(view.status).toBe("settled");
    expect(view.settled).toBe(true);
    expect(view.retry).toBe("none");
  });

  it("reports the settled read-back but still not settlement when reconciliation has not run", () => {
    const view = derivePayswapFinalStatus({ submission: acknowledged, readBack: settledReadBack });
    expect(view.settled).toBe(false);
    expect(view.status).toBe("submitted_awaiting_readback");
  });
});

describe("final status — unknown is neither failed nor settled", () => {
  it("turns an unknown submission into do-not-resubmit", () => {
    const view = derivePayswapFinalStatus({
      submission: { kind: "unknown", note: "socket hang up" },
    });
    expect(view.status).toBe("unknown_do_not_resubmit");
    expect(view.settled).toBe(false);
    expect(view.retry).toBe("same_key_after_readback");
    expect(view.userMessage).toContain("Do not resubmit");
  });

  it("turns an indeterminate verdict with an unknown submission into do-not-resubmit", () => {
    const view = derivePayswapFinalStatus({
      submission: { kind: "unknown" },
      readBack: { kind: "unknown" },
      verdict: "indeterminate",
    });
    expect(view.status).toBe("unknown_do_not_resubmit");
  });

  it("keeps a submission awaiting read-back when the verdict is indeterminate but submission succeeded", () => {
    const view = derivePayswapFinalStatus({
      submission: acknowledged,
      readBack: { kind: "unknown" },
      verdict: "indeterminate",
    });
    expect(view.status).toBe("submitted_awaiting_readback");
  });

  it("reports a provider-declined operation as declined, not failed", () => {
    const view = derivePayswapFinalStatus({
      submission: { kind: "declined", code: "card_declined", providerStatus: "requires_payment_method" },
    });
    expect(view.status).toBe("declined");
    expect(view.settled).toBe(false);
    expect(view.retry).toBe("new_key_after_reapproval");
  });

  it("reports pending as pending, never as settled", () => {
    const view = derivePayswapFinalStatus({
      submission: acknowledged,
      readBack: { kind: "pending", providerStatus: "processing" },
      verdict: "open-pending",
    });
    expect(view.status).toBe("pending_at_provider");
    expect(view.settled).toBe(false);
  });
});

describe("final status — contradiction rises to the operator", () => {
  it("refuses to call a settled read-back settlement when the local submission claimed failure", () => {
    const view = derivePayswapFinalStatus({
      submission: { kind: "failed", code: "transport_reset" },
      readBack: settledReadBack,
      verdict: "settled",
    });
    expect(view.status).toBe("contradiction_needs_operator");
    expect(view.settled).toBe(false);
  });

  it("refuses to call a settled read-back settlement when the provider had declined", () => {
    const view = derivePayswapFinalStatus({
      submission: { kind: "declined", code: "card_declined", providerStatus: "requires_payment_method" },
      readBack: settledReadBack,
      verdict: "settled",
    });
    expect(view.status).toBe("contradiction_needs_operator");
  });
  it("escalates a contradiction regardless of the verdict", () => {
    const view = derivePayswapFinalStatus({
      submission: acknowledged,
      readBack: { kind: "no-record" },
      verdict: "settled",
      contradiction: true,
    });
    expect(view.status).toBe("contradiction_needs_operator");
    expect(view.requiresOperator).toBe(true);
    expect(view.settled).toBe(false);
    expect(view.retry).toBe("none");
  });

  it("treats a no-provider-record verdict without the flag as an operator matter too", () => {
    const view = derivePayswapFinalStatus({
      submission: acknowledged,
      readBack: { kind: "no-record" },
      verdict: "no-provider-record",
    });
    expect(view.status).toBe("contradiction_needs_operator");
  });
});

describe("retry discipline — same key, higher attempt", () => {
  it("keeps the idempotency key stable across attempts", () => {
    const first = { idempotencyKey: "idem_key_aaaaaaaaaaaaaaaa", attempt: 1 };
    const second = nextPayswapAttempt(first);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.attempt).toBe(2);
    expect(() => assertPayswapRetryPreservesKey(first)(second)).not.toThrow();
  });

  it("refuses a retry that mints a new key", () => {
    const first = { idempotencyKey: "idem_key_aaaaaaaaaaaaaaaa", attempt: 1 };
    const rogue = { idempotencyKey: "idem_key_bbbbbbbbbbbbbbbb", attempt: 2 };
    expect(() => assertPayswapRetryPreservesKey(first)(rogue)).toThrow(PayswapRetryLawViolation);
  });

  it("refuses a retry that does not advance the attempt", () => {
    const first = { idempotencyKey: "idem_key_aaaaaaaaaaaaaaaa", attempt: 1 };
    expect(() => assertPayswapRetryPreservesKey(first)({ ...first })).toThrow(/must increase/);
  });
});

describe("mapping onto the P7 execution port", () => {
  it("maps a submitted outcome to the P7 submitted shape", () => {
    expect(toPayswapExecutionLegOutcome(acknowledged)).toEqual({
      kind: "submitted",
      providerRef: "tr_1",
    });
  });

  it("maps a decline to a typed failed reason instead of inventing a new P7 state", () => {
    const mapped = toPayswapExecutionLegOutcome({
      kind: "declined",
      code: "card_declined",
      providerStatus: "requires_payment_method",
    });
    expect(mapped).toEqual({ kind: "failed", reason: "provider_declined:card_declined" });
  });

  it("maps an unknown outcome without a note to the bare P7 unknown shape", () => {
    expect(toPayswapExecutionLegOutcome({ kind: "unknown" })).toEqual({ kind: "unknown" });
  });
});

describe("status views", () => {
  it("returns the same frozen view for a replay of a stored status", () => {
    const view = payswapFinalStatusViewOf("settled");
    expect(view.settled).toBe(true);
    expect(payswapFinalStatusViewOf("unknown_do_not_resubmit").settled).toBe(false);
  });
});
