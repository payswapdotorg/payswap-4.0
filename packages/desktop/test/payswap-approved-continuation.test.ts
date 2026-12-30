/**
 * Desktop CONTRACT, "Approval continues the request": one execution per approved proposal.
 * The host's own continuation and any agent's `submit_provider_write` for the same proposal
 * share one promise and one outcome; a declined card sends nothing; what became of the card
 * is said where the card was, in the merchant's terms, with "simulated" said when it is.
 */
import { describe, expect, it } from "vitest";
import type {
  PayswapDesktopApprovalHost,
  PayswapDesktopCardEvent,
  PayswapProposalRecord,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import { createApprovedProposalContinuation } from "../src/main/payswap/approvedContinuation.js";
import { withPayswapCardPush } from "../src/main/payswap/cardPush.js";
import { payswapCardSettlementOf } from "../src/main/payswap/cardSettlement.js";
import { payswapProviderLabel, presentPayswapCard } from "../src/main/payswap/cardPresentation.js";

const SESSION = "task-that-asked";
const ISSUING = { sessionId: SESSION, principalId: "local", workspaceKey: "workspace-a" };
const OTHER = { sessionId: "another-task", principalId: "local", workspaceKey: "workspace-b" };

function proposal(status: PayswapProposalRecord["status"], withSession = true): PayswapProposalRecord {
  return {
    proposalId: "p1", tupleDigest: "d", workspaceId: "workspace-a", issuingPrincipal: "local",
    issuedAt: 1, expiresAt: Date.now() + 3_600_000, status, challengeId: "c", targetKind: "card_instance",
    targetWebContentsId: 1, ...(withSession ? { targetSessionId: SESSION } : {}),
    tuple: {} as PayswapProposalRecord["tuple"],
  };
}

const executed: PayswapWriteOutcomeWire = {
  kind: "reconciled",
  legs: [{ legId: "leg", idempotencyKey: "key", authorizationId: "auth", payerPrincipalId: "local", outcome: "submitted", providerRef: "col_1" }],
  reconciledLegs: [],
  finalStatus: { status: "pending_at_provider", settled: false, retry: "same_key_after_readback", requiresOperator: false, userMessage: "The provider reports the operation as still pending. It is not settled yet." },
};
const awaiting: PayswapWriteOutcomeWire = { kind: "approval_required", message: "still awaiting the customer's decision" };

function harness(record: PayswapProposalRecord, answer = executed, waitMs = 60) {
  let current = record;
  const runs: Array<{ request: unknown; scope: unknown }> = [];
  const settlements: unknown[] = [];
  const continuation = createApprovedProposalContinuation({
    proposals: () => [current],
    run: async (request, scope) => {
      runs.push({ request, scope });
      return current.status === "approved" ? answer : awaiting;
    },
    settled: (settlement) => settlements.push(settlement),
    waitMs,
    pause: async () => {},
  });
  const decide = (status: PayswapProposalRecord["status"]) => { current = { ...current, status }; };
  return { continuation, runs, settlements, decide };
}

describe("approval continues the request — one execution per approved proposal", () => {
  it("review: another task cannot submit under the issuing task's scope", async () => {
    const h = harness(proposal("approved"));
    const result = await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, OTHER);
    expect(result.kind).toBe("refused");
    expect(h.runs).toHaveLength(0);
  });

  it("review: an unrelated task cannot join the approval's in-flight result", async () => {
    const h = harness(proposal("approved"));
    const clicked = h.continuation.approved("p1");
    const result = await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" },
      { ...ISSUING, sessionId: "other" });
    expect(result.kind).toBe("refused");
    expect(await clicked).toEqual(executed);
    expect(h.runs).toHaveLength(1);
  });

  it("the host continues an approved card in the task that asked, exactly once, and says what became of it", async () => {
    const h = harness(proposal("approved"));
    const first = await h.continuation.approved("p1");
    const second = await h.continuation.approved("p1");
    expect(first).toEqual(executed);
    expect(second).toEqual(executed);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]!.scope).toEqual(ISSUING);
    expect(h.runs[0]!.request).toEqual({ proposalId: "p1", contractVersion: "6.0.0" });
    expect(h.settlements).toEqual([expect.objectContaining({ proposalId: "p1", outcome: "submitted", paymentReference: "col_1" })]);
  });

  it("an agent's submit that arrives after the host finished is answered by the face from the ledger, never by a second write", async () => {
    const h = harness(proposal("approved"));
    await h.continuation.approved("p1");
    const later = await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, ISSUING);
    expect(later).toEqual(executed);
    // The face was asked again — it replays the recorded outcome; the request is unchanged.
    expect(h.runs).toHaveLength(2);
    expect(h.runs[1]!.request).toEqual(h.runs[0]!.request);
    expect(h.settlements).toHaveLength(1);
  });

  it("an agent's submit for an undecided card waits for the decision and then joins the one execution", async () => {
    const h = harness(proposal("pending"));
    const waiting = h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, ISSUING);
    await Promise.resolve();
    expect(h.runs).toHaveLength(0);
    h.decide("approved");
    const [agentOutcome, hostOutcome] = await Promise.all([waiting, h.continuation.approved("p1")]);
    expect(agentOutcome).toEqual(executed);
    expect(hostOutcome).toEqual(executed);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]!.scope).toEqual(ISSUING);
  });

  it("a card nobody decides is left to the face's own answer; nothing is executed or announced", async () => {
    const h = harness(proposal("pending"));
    const outcome = await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, ISSUING);
    expect(outcome).toEqual(awaiting);
    expect(h.runs).toHaveLength(1);
    expect(h.settlements).toEqual([]);
    expect(await h.continuation.approved("p1")).toBeNull();
  });

  it("a declined card is announced and sends nothing; a submit for it is the face's own refusal", async () => {
    const h = harness(proposal("denied"));
    h.continuation.denied("p1");
    expect(h.settlements).toEqual([{ proposalId: "p1", outcome: "denied", message: "Declined. Nothing was sent to the provider." }]);
    expect(await h.continuation.approved("p1")).toBeNull();
    await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, ISSUING);
    expect(h.runs).toHaveLength(1);
  });

  it("a proposal issued before its record carried the task is continued only by the agent's own call", async () => {
    const h = harness(proposal("approved", false));
    expect(await h.continuation.approved("p1")).toBeNull();
    expect(h.runs).toHaveLength(0);
    const outcome = await h.continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, OTHER);
    expect(outcome).toEqual(executed);
    expect(h.runs[0]!.scope).toEqual(OTHER);
  });

  it("an interrupted approval is reported as uncertain and neither host nor agent replays it", async () => {
    let calls = 0;
    const notices: unknown[] = [];
    const continuation = createApprovedProposalContinuation({
      proposals: () => [proposal("approved")],
      run: async () => { calls++; throw new Error("reply interrupted"); },
      settled: event => notices.push(event),
    });
    await continuation.approved("p1");
    await continuation.approved("p1");
    expect(await continuation.submit({ proposalId: "p1", contractVersion: "6.0.0" }, ISSUING))
      .toMatchObject({ kind: "refused", refusal: { code: "continuation_unknown" } });
    expect(calls).toBe(1);
    expect(notices).toEqual([expect.objectContaining({
      outcome: "unknown", message: expect.stringContaining("outcome unconfirmed"),
    })]);
    expect(notices).toEqual([expect.objectContaining({
      message: expect.stringContaining("Check the payment status before taking further action"),
    })]);
    expect(notices).toEqual([expect.not.objectContaining({
      message: expect.stringContaining("do not resubmit"),
    })]);
  });

  it("a request that is not a proposal continuation is the face's own, untouched", async () => {
    const h = harness(proposal("approved"));
    await h.continuation.submit({ contractVersion: "6.0.0", operation: "refunds.create" } as never, ISSUING);
    expect(h.runs).toHaveLength(1);
    expect(h.settlements).toEqual([]);
  });
});

describe("what the card says became of it", () => {
  const settled: PayswapWriteOutcomeWire = {
    ...executed,
    finalStatus: { ...executed.finalStatus, status: "settled", settled: true, retry: "none", userMessage: "Settled: authoritative provider read-back confirms the funds moved." },
  };
  it("a simulated adapter's result always says so, whatever the status", () => {
    const record = { proposalId: "p1", presentation: { provider: "Example Pay", account: "My Guest House", purpose: "business_payment", environment: "simulated" as const } };
    expect(payswapCardSettlementOf(settled, record)).toEqual({
      proposalId: "p1", outcome: "settled", simulated: true, paymentReference: "col_1",
      message: "Settled: authoritative provider read-back confirms the funds moved. Simulated: no real money moved.",
    });
    expect(payswapCardSettlementOf({ kind: "refused", refusal: { code: "account_not_consented", message: "not permitted" } }, record).message)
      .toBe("not permitted Simulated: no real money moved.");
  });
  it("a live or test provider's result carries no such word", () => {
    expect(payswapCardSettlementOf(settled, { proposalId: "p1" })).not.toHaveProperty("simulated");
    expect(payswapCardSettlementOf(awaiting, { proposalId: "p1" })).toMatchObject({ outcome: "refused" });
    // A halt carries unclosed legs: uncertain, never "not sent" (live AC-80, 30 Dec — the
    // provider held the request while the reply was lost, and the card said otherwise).
    expect(payswapCardSettlementOf({ kind: "halted", legs: [], notAttempted: [] }, { proposalId: "p1" })).toMatchObject({ outcome: "unknown" });
  });
});

describe("the card's names come from the host", () => {
  it("a provider's identifier is made readable, never invented", () => {
    expect(payswapProviderLabel("example-labs.example-pay")).toBe("Example Pay");
    expect(payswapProviderLabel("example-labs.my_bank")).toBe("My Bank");
    expect(payswapProviderLabel("stripe")).toBe("Stripe");
    expect(payswapProviderLabel("---")).toBe("---");
  });
  it("the account is named by its connection record, the environment by how the release is reached", async () => {
    const accounts = [
      { connectionId: "c1", displayName: "My Guest House", providerId: "example-labs.example-pay", mode: "test" },
      { connectionId: "c2", displayName: "Other", providerId: "example-labs.example-pay", mode: "test" },
    ];
    await expect(presentPayswapCard({ connectionId: "c1", providerId: "example-labs.example-pay", mode: "test", purpose: "business_payment" },
      { accounts: async () => accounts as never, environmentOf: () => "simulated" }))
      .resolves.toEqual({ provider: "Example Pay", account: "My Guest House", purpose: "business_payment", environment: "simulated" });
    await expect(presentPayswapCard({ connectionId: "c9", providerId: "stripe", mode: "live", purpose: "tax" },
      { accounts: async () => accounts as never, environmentOf: () => "live" }))
      .resolves.toBeNull();
  });
});

describe("the decision reaches the host before the card leaves, and the outcome reaches the card surface", () => {
  function wrapped(status: "approved" | "denied" | "proposal_unknown") {
    const events: PayswapDesktopCardEvent[] = [];
    const decisions: Array<[string, string]> = [];
    const base = {
      trustedAppOrigins: () => new Set<string>(),
      issueProposal: () => ({ status: "issue_refused", reason: "financial_mode_inactive" as const }),
      handleApprovalResolution: () => ({ status }) as never,
      invalidateProposal() {},
      revokePendingProposals: () => [],
      proposals: () => [proposal("approved")],
      grants: () => [],
      grantLedger: () => ({}) as never,
      authorizeOperation: () => ({}) as never,
    } as unknown as PayswapDesktopApprovalHost;
    const host = withPayswapCardPush(base, {
      sendTo: (id, event) => { expect(id).toBe(1); events.push(event); },
      broadcast: (event) => {
        expect(event.kind).not.toBe("payswap-card-settled");
        events.push(event);
      },
      decided: (proposalId, decision) => decisions.push([proposalId, decision]),
    });
    return { host, events, decisions };
  }
  const payload = { proposalId: "p1", challengeId: "c", challengeSecret: "s", decision: "approve" };

  it("an approval tells the host first, then dismisses the card", () => {
    const w = wrapped("approved");
    w.host.handleApprovalResolution({ ipcEvent: {} as never, payload });
    expect(w.decisions).toEqual([["p1", "approve"]]);
    expect(w.events.map((event) => event.kind)).toEqual(["payswap-card-dismissed"]);
  });
  it("a decline tells the host too; an unknown proposal tells nobody anything", () => {
    const denied = wrapped("denied");
    denied.host.handleApprovalResolution({ ipcEvent: {} as never, payload: { ...payload, decision: "deny" } });
    expect(denied.decisions).toEqual([["p1", "deny"]]);
    const unknown = wrapped("proposal_unknown");
    unknown.host.handleApprovalResolution({ ipcEvent: {} as never, payload });
    expect(unknown.decisions).toEqual([]);
    expect(unknown.events).toEqual([]);
  });
  it("only the issuing window receives a settlement and an unknown target gets nothing", () => {
    const w = wrapped("approved");
    w.host.settle({ proposalId: "absent", outcome: "submitted", message: "Sent.", paymentReference: "col_2" });
    expect(w.events).toHaveLength(0);
    w.host.settle({ proposalId: "p1", outcome: "submitted", message: "Sent.", paymentReference: "col_1", simulated: true });
    expect(w.events).toEqual([{ kind: "payswap-card-settled", taskSessionId: SESSION,
      settlement: { proposalId: "p1", outcome: "submitted", message: "Sent.", paymentReference: "col_1", simulated: true } }]);
  });
  it("switching the Financial workspace off clears every card surface at once", () => {
    const w = wrapped("approved");
    w.host.hideAll("financial-mode-inactive");
    w.host.settle({ proposalId: "p1", outcome: "submitted", message: "Late", paymentReference: "col_late" });
    expect(w.events).toEqual([{ kind: "payswap-cards-cleared", reason: "financial-mode-inactive" }]);
  });
});
