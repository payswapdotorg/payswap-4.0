import { describe, expect, it } from "vitest";
import {
  createPayswapInMemoryReservations,
  decidePayswapRecovery,
  fingerprintPayswapOperation,
  planPayswapWrite,
} from "@zcode/shared/payswap";
import { planningInput, disclosureDigestFor, requestWith } from "./payswap-operation-support.js";

describe("recovery — the crash window around dispatch", () => {
  it("submits when the key has no prior attempt", () => {
    expect(decidePayswapRecovery({ presentedFingerprint: "fp_a", prior: {} })).toEqual({
      action: "submit",
    });
  });

  it("replays a stored outcome for the same fingerprint and key", () => {
    expect(
      decidePayswapRecovery({
        presentedFingerprint: "fp_a",
        prior: { fingerprint: "fp_a", outcomeStatus: "settled" },
      }),
    ).toEqual({ action: "replay_stored_outcome", status: "settled" });
  });

  it("never resubmits when a fingerprint exists but no outcome was recorded", () => {
    // 这是 P8 review Finding 5 的正面：指纹在、结局不在 = provider 可能已经收到请求。
    const decision = decidePayswapRecovery({
      presentedFingerprint: "fp_a",
      prior: { fingerprint: "fp_a" },
    });
    expect(decision).toEqual({
      action: "read_back_before_submit",
      reason: "fingerprint_recorded_without_outcome",
    });
  });

  it("refuses a key reused with a different fingerprint", () => {
    const decision = decidePayswapRecovery({
      presentedFingerprint: "fp_b",
      prior: { fingerprint: "fp_a", outcomeStatus: "settled" },
    });
    expect(decision).toMatchObject({ action: "do_not_resubmit", code: "replay_detected" });
  });

  it("refuses while another attempt holds the reservation", () => {
    const decision = decidePayswapRecovery({
      presentedFingerprint: "fp_a",
      prior: { inFlight: true },
    });
    expect(decision).toMatchObject({ action: "do_not_resubmit", code: "operation_in_flight" });
  });

  it("orders in-flight above fingerprint comparison (a concurrent attempt is not a replay)", () => {
    const decision = decidePayswapRecovery({
      presentedFingerprint: "fp_b",
      prior: { inFlight: true, fingerprint: "fp_a" },
    });
    expect(decision).toMatchObject({ code: "operation_in_flight" });
  });
});

describe("recovery — reservation port", () => {
  it("grants exactly one reservation per key", () => {
    const reservations = createPayswapInMemoryReservations({ ttlMs: 60_000 });
    expect(reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 1_000 })).toEqual({
      status: "claimed",
    });
    // 第二个并发请求：同一 key 必须被挡。
    expect(reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 1_001 })).toEqual({
      status: "held",
      since: 1_000,
    });
  });

  it("allows re-claiming after release", () => {
    const reservations = createPayswapInMemoryReservations({ ttlMs: 60_000 });
    reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 1_000 });
    reservations.release("k1");
    expect(reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 2_000 })).toEqual({
      status: "claimed",
    });
  });

  it("reclaims a stale reservation after the ttl (crash recovery)", () => {
    const reservations = createPayswapInMemoryReservations({ ttlMs: 1_000 });
    reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 1_000 });
    expect(reservations.claim({ idempotencyKey: "k1", fingerprint: "fp", at: 2_500 })).toEqual({
      status: "reclaimed_stale",
      previousSince: 1_000,
    });
    expect(reservations.holdings().get("k1")).toBe(2_500);
  });

  it("keeps different keys independent", () => {
    const reservations = createPayswapInMemoryReservations({ ttlMs: 60_000 });
    reservations.claim({ idempotencyKey: "k1", fingerprint: "fp1", at: 1_000 });
    expect(reservations.claim({ idempotencyKey: "k2", fingerprint: "fp2", at: 1_000 })).toEqual({
      status: "claimed",
    });
  });
});

describe("recovery — operation fingerprint", () => {
  it("is stable for the same money-relevant facts", async () => {
    const planned = planPayswapWrite(planningInput());
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    const first = await fingerprintPayswapOperation({ request: planningInput().request, submission: planned.submission });
    const second = await fingerprintPayswapOperation({ request: planningInput().request, submission: planned.submission });
    expect(first).toBe(second);
  });

  it("changes when the amount changes", async () => {
    const changedRequest = requestWith((request) => ({
      ...request,
      subject: { ...request.subject, money: { value: "51.00", currency: "USD" } } as typeof request.subject,
      // 新金额必须带新审批 digest，否则先被审批门拒（那正是另一条法则）。
      approval: { approvalId: "apv_1", cardDigest: disclosureDigestFor("51.00", "USD", "1.50") },
    }));
    const base = planPayswapWrite(planningInput());
    const changed = planPayswapWrite(planningInput({ request: changedRequest }));
    expect(base.kind).toBe("planned");
    expect(changed.kind).toBe("planned");
    if (base.kind !== "planned" || changed.kind !== "planned") return;
    const a = await fingerprintPayswapOperation({ request: planningInput().request, submission: base.submission });
    const b = await fingerprintPayswapOperation({ request: changedRequest, submission: changed.submission });
    expect(a).not.toBe(b);
  });

  it("is not sensitive to object key order (JCS canonicalization)", async () => {
    const planned = planPayswapWrite(planningInput());
    if (planned.kind !== "planned") return;
    const request = planningInput().request;
    const reordered = {
      ...request,
      // 同一份事实、不同的键序 —— 指纹必须相同，否则会伪造 replay_detected。
      subject: { beneficiary: request.subject.kind === "outbound" ? request.subject.beneficiary : undefined, kind: request.subject.kind, money: request.subject.money },
    } as typeof request;
    const a = await fingerprintPayswapOperation({ request, submission: planned.submission });
    const b = await fingerprintPayswapOperation({ request: reordered, submission: planned.submission });
    expect(a).toBe(b);
  });
});
