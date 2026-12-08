import { describe, expect, it } from "vitest";
import {
  baseRequest,
  beneficiary,
  capabilityRecord,
  createHarness,
  grant,
  PRINCIPAL,
  requestWith,
  ACCOUNT,
} from "./payswap-operation-support.js";

describe("authority — the single write path", () => {
  it("submits once, reads back with the same key, and reports settlement from provider evidence", async () => {
    const harness = createHarness();
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });

    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status.status).toBe("settled");
    expect(result.status.settled).toBe(true);
    expect(result.verdict).toBe("settled");
    expect(harness.submissions).toHaveLength(1);
    expect(harness.readBacks).toBe(1);

    // 证据链：指纹 → 结果 → 读回 → 裁决，全部入册且 append-only 递增。
    const kinds = harness.evidence.all().map((record) => record.kind);
    expect(kinds).toEqual([
      "operation-fingerprint",
      "operation-outcome",
      "read-back",
      "reconciliation-verdict",
    ]);
    expect([...result.evidenceSeqs]).toEqual([1, 2, 3, 4]);
  });

  it("carries the grant-bound identity into the dispatch command", async () => {
    const harness = createHarness();
    await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    const command = harness.submissions[0]!;
    expect(command.idempotencyKey).toBe(baseRequest().idempotency.key);
    expect(command.authorizationId).toBe("auth_1");
    expect(command.legId).toBe("leg_1");
    expect(command.connectedAccountId).toBe("conn_stripe_1");
    expect(command.attempt).toBe(1);
    expect(command.route.routeId).toBe("rt_1");
  });
});

describe("authority — no model-supplied authority survives", () => {
  it("refuses a principal the host did not resolve", async () => {
    const harness = createHarness();
    const result = await harness.authority.execute(
      requestWith((request) => ({
        ...request,
        principal: { principalId: "prn_attacker", workspaceId: PRINCIPAL.workspaceId },
      })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(result).toMatchObject({ kind: "refused", code: "principal_mismatch", stage: "identity" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a connected account the host did not resolve", async () => {
    const harness = createHarness();
    const result = await harness.authority.execute(
      requestWith((request) => ({
        ...request,
        account: { ...ACCOUNT, connectionId: "conn_someone_else" },
      })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(result).toMatchObject({ kind: "refused", code: "account_mismatch", stage: "identity" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses live money before touching the adapter", async () => {
    const harness = createHarness();
    const result = await harness.authority.execute(
      requestWith((request) => ({ ...request, environment: "live" })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(result).toMatchObject({ kind: "refused", code: "environment_live_gate_closed" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a changed amount because the approved disclosure digest no longer matches", async () => {
    const harness = createHarness();
    const result = await harness.authority.execute(
      requestWith((request) => ({
        ...request,
        subject: {
          ...request.subject,
          money: { value: "9000.00", currency: "USD" },
        } as typeof request.subject,
      })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(result).toMatchObject({ kind: "refused", code: "approval_digest_mismatch", stage: "approval" });
    expect(harness.submissions).toHaveLength(0);
  });
});

describe("authority — beneficiary authority comes from the registry", () => {
  it("refuses an unverified beneficiary", async () => {
    const harness = createHarness({ resolvedBeneficiary: beneficiary({ verified: false }) });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "beneficiary_unverified", stage: "beneficiary" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a beneficiary whose revision moved after the request was composed", async () => {
    const harness = createHarness({ resolvedBeneficiary: beneficiary({ revision: 3 }) });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "beneficiary_revision_stale" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a beneficiary the registry does not know", async () => {
    const harness = createHarness({ resolvedBeneficiary: null });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "beneficiary_missing" });
  });
});

describe("authority — grant validity is derived from the ledger", () => {
  it("refuses an expired grant", async () => {
    const harness = createHarness({ grants: [grant({ expiresAt: Date.parse("2026-12-08T08:00:00Z") })] });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "grant_expired", stage: "grant" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a consumed grant", async () => {
    const harness = createHarness({ grants: [grant({ consumedAt: "2026-12-08T08:59:00Z" })] });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "grant_consumed" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a grant minted for another principal", async () => {
    const harness = createHarness({ grants: [grant({ principalId: "prn_beta" })] });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "grant_missing" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses a grant bound to a different intent digest", async () => {
    const harness = createHarness({
      grants: [grant({ tuple: { intentId: "int_1", intentRevision: 1, factsDigest: "facts_moved" } })],
    });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "grant_missing" });
  });
});

describe("authority — dispatch refuses unregistered capability", () => {
  it("refuses a provider with no adapter", async () => {
    const harness = createHarness({
      capability: capabilityRecord({ providerId: "paypal", connectionId: ACCOUNT.connectionId }),
    });
    const result = await harness.authority.execute(
      requestWith((request) => ({ ...request, provider: "paypal" })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(result).toMatchObject({ kind: "refused", code: "adapter_missing", stage: "dispatch" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("refuses an operation the adapter does not implement", async () => {
    const harness = createHarness({ supported: ["collections.create"] });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({
      kind: "refused",
      code: "adapter_operation_not_supported",
      stage: "dispatch",
    });
    expect(harness.submissions).toHaveLength(0);
  });
});

describe("authority — unknown outcomes never resubmit", () => {
  it("treats a thrown adapter as unknown, not failed, and still reads back with the same key", async () => {
    const harness = createHarness({
      submit: async () => {
        throw new Error("socket hang up");
      },
      readBack: async () => ({ kind: "unknown", note: "no record yet" }),
    });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.submission.kind).toBe("unknown");
    expect(result.status.status).toBe("unknown_do_not_resubmit");
    expect(result.status.settled).toBe(false);
    expect(harness.readBacks).toBe(1);
    expect(harness.submissions).toHaveLength(1);
  });

  it("resolves a timed-out submission to settled when the authoritative read-back says settled", async () => {
    // unknown 提交 + 权威读回 settled = 已结算（读回才是证据，本地超时不是）。
    const harness = createHarness({ submit: async () => ({ kind: "unknown", note: "timeout" }) });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status.status).toBe("settled");
    expect(result.status.settled).toBe(true);
    expect(harness.submissions).toHaveLength(1);
  });

  it("replays the stored unknown status on a duplicate instead of submitting again", async () => {
    const harness = createHarness({
      submit: async () => ({ kind: "unknown", note: "timeout" }),
      readBack: async () => ({ kind: "unknown", note: "no record yet" }),
    });
    const first = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(first.kind).toBe("completed");

    const second = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(second.kind).toBe("duplicate");
    if (second.kind !== "duplicate") return;
    expect(second.status.status).toBe("unknown_do_not_resubmit");
    expect(harness.submissions).toHaveLength(1);
  });

  it("reports a declined submission as declined without asking for read-back", async () => {
    const harness = createHarness({
      submit: async () => ({
        kind: "declined",
        code: "card_declined",
        providerStatus: "requires_payment_method",
      }),
    });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status.status).toBe("declined");
    expect(result.readBack).toBeNull();
    expect(harness.readBacks).toBe(0);
  });
});

describe("authority — reconciliation", () => {
  it("escalates when the provider has no record of a submission we made", async () => {
    const harness = createHarness({ readBack: async () => ({ kind: "no-record" }) });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.contradiction).toBe(true);
    expect(result.status.status).toBe("contradiction_needs_operator");
    expect(result.status.requiresOperator).toBe(true);
  });

  it("reports a pending provider state as pending, not settled", async () => {
    const harness = createHarness({
      readBack: async () => ({ kind: "pending", providerStatus: "processing" }),
    });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status.status).toBe("pending_at_provider");
    expect(result.status.settled).toBe(false);
  });

  it("keeps a read-back failure closed as unknown", async () => {
    const harness = createHarness({
      readBack: async () => {
        throw new Error("read-back 503");
      },
    });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status.settled).toBe(false);
    expect(result.status.status).toBe("submitted_awaiting_readback");
  });
});

describe("authority — idempotency and replay", () => {
  it("returns the prior outcome as a duplicate for an identical re-submission", async () => {
    const harness = createHarness();
    await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    const second = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(second.kind).toBe("duplicate");
    expect(harness.submissions).toHaveLength(1);
    expect(harness.readBacks).toBe(1);
  });

  it("refuses the same idempotency key carrying a different operation fingerprint", async () => {
    const harness = createHarness();
    await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    const replayed = await harness.authority.execute(
      requestWith((request) => ({
        ...request,
        intent: { ...request.intent, routeId: "rt_other" },
      })),
      { principal: PRINCIPAL, account: ACCOUNT },
    );
    expect(replayed).toMatchObject({ kind: "refused", code: "replay_detected", stage: "replay" });
    expect(harness.submissions).toHaveLength(1);
  });
});

describe("authority — evidence discipline", () => {
  it("refuses to dispatch when the fingerprint cannot be persisted", async () => {
    const harness = createHarness({ rejectEvidence: true });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(result).toMatchObject({ kind: "refused", code: "evidence_append_refused", stage: "evidence" });
    expect(harness.submissions).toHaveLength(0);
  });

  it("must not claim a clean outcome when the outcome record cannot be persisted after dispatch", async () => {
    const harness = createHarness({ rejectEvidenceAfter: 1 });
    const result = await harness.authority.execute(baseRequest(), { principal: PRINCIPAL, account: ACCOUNT });
    expect(harness.submissions).toHaveLength(1);
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    // 钱可能已经动了；取证失败只能降级为 unknown，绝不改写为 failed/settled。
    expect(result.status.status).toBe("unknown_do_not_resubmit");
  });
});
