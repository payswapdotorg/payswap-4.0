import { describe, expect, it } from "vitest";
import { PAYSWAP_OPERATION_CONTRACT_VERSION, type PayswapIntentCompileParams } from "@zcode/shared/payswap";
import {
  PIPE_NOW, PIPE_SCOPE, PIPE_SESSION, assembleWriteCapabilityPipe,
  sequentialConnectionIdMinter, sequentialIntentIdMinter,
} from "./helpers/payswapWriteCapabilityPipe.js";

const accountId = "acct_1J2RefundEvidence";
const amount = { value: "25.00", currency: "USD" };
const session = (tag: string) => "cs_test_payment" + tag;
const key = (tag: string) => tag.repeat(64);
const metadata = (tag: string) => ({
  idempotency_key: key(tag), operation_id: "op" + tag, leg_id: "leg" + tag, authorization_id: "auth" + tag,
});

async function scenario() {
  const requests: string[] = [];
  const state = { merchant: accountId, refunded: 0, prior: "", pageTwo: false, linked: true, metadataMatches: true };
  const fixture = assembleWriteCapabilityPipe({
    now: () => PIPE_NOW, mintConnectionId: sequentialConnectionIdMinter(),
    idMinter: sequentialIntentIdMinter(), withWriteCapabilityEvidence: true,
    apiClient: {
      async request(input, init) {
        const url = new URL(String(input));
        const path = url.pathname;
        requests.push((init?.method ?? "GET") + " " + path + url.search);
        if (init?.method && init.method !== "GET") throw new Error("Unexpected write");
        if (path === "/v1/account") return Response.json({
          id: state.merchant, object: "account", charges_enabled: true, default_currency: "usd",
          capabilities: { card_payments: "active", transfers: "active" },
          country: "US", created: 1700000000, payouts_enabled: false, type: "standard",
        });
        const tag = path.slice(-1);
        if (path === "/v1/checkout/sessions/" + session(tag)) return Response.json({
          object: "checkout.session", id: session(tag), status: "complete", payment_status: "paid",
          amount_total: 2500, currency: "usd", mode: "payment", livemode: false,
          payment_intent: "pi_" + tag, metadata: metadata(state.metadataMatches ? tag : "x"),
        });
        if (path === "/v1/payment_intents/pi_" + tag) return Response.json({
          object: "payment_intent", id: "pi_" + tag, latest_charge: "ch_" + tag,
          status: "succeeded", currency: "usd", amount_received: 2500, livemode: false,
        });
        if (path === "/v1/charges/ch_" + tag) return Response.json({
          object: "charge", id: "ch_" + tag, payment_intent: state.linked ? "pi_" + tag : "pi_wrong",
          amount_captured: 2500, amount_refunded: state.refunded, amount: 2500, paid: true,
          captured: true, currency: "usd", status: "succeeded", livemode: false,
        });
        if (path === "/v1/refunds" && state.pageTwo && !url.searchParams.get("starting_after")) {
          return Response.json({
            object: "list", has_more: true, data: [{
              id: "re_first", object: "refund", status: "failed", amount: 100, currency: "usd",
              charge: url.searchParams.get("charge"),
            }],
          });
        }
        if (path === "/v1/refunds") return Response.json({
          object: "list", has_more: false,
          data: state.prior ? [{
            id: "re_prior", object: "refund", status: state.prior, amount: state.refunded,
            currency: "usd", charge: url.searchParams.get("charge"),
          }] : [],
        });
        return Response.json({ object: "list", has_more: false, data: [] });
      },
    },
  });
  const connection = await fixture.connectAccount("sk_test_" + "b2c3d4e5".repeat(6));
  requests.length = 0;
  function seed(tag: string, workspaceId = PIPE_SCOPE.workspaceKey) {
    const durable = fixture.runtime.durableState;
    const { operation_id: operationId, leg_id: legId, authorization_id: authorizationId } = metadata(tag);
    const idempotencyKey = key(tag);
    const providerRef = session(tag);
    const at = PIPE_NOW;
    const payerPartyKey = PIPE_SCOPE.principalId;
    durable.plannedOperations.put({
      contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION, operation: "collections.create",
      provider: "stripe", environment: "sandbox", idempotencyKey, attempt: 1,
      connectedAccountId: connection, providerAccountId: accountId, principalId: payerPartyKey,
      workspaceId, legId, operationId, authorizationId, amount, beneficiary: null, object: null,
      route: { intentId: "intent" + tag, intentRevision: 1, routeId: "route" + tag, legId },
      captureMethod: "automatic",
    });
    durable.plannedOperations.recordDispatch(idempotencyKey, {
      providerRef: { canonicalKind: "collection", providerObjectId: providerRef },
      providerStatus: "open", acknowledgedAt: at,
    });
    const { append } = durable.evidence;
    expect(append({ kind: "authorization-consumed", at, operationId, authorizationId, payerPartyKey }).status)
      .toBe("appended");
    expect(append({ kind: "leg-submitted", at, operationId, authorizationId, payerPartyKey,
      legId, idempotencyKey, providerOperation: "collections.create", amount }).status).toBe("appended");
    expect(append({ kind: "leg-outcome", at, operationId, authorizationId, legId, idempotencyKey,
      outcome: "submitted", providerRef }).status).toBe("appended");
    const read = append({ kind: "read-back", at, legId, idempotencyKey, providerRef,
      outcome: "settled", settledAt: at, settledAmount: amount });
    if (read.status !== "appended") throw new Error("Fixture read failed");
    expect(append({ kind: "reconciliation-verdict", at, legId, idempotencyKey, verdict: "settled",
      contradiction: false, localOutcome: "submitted", readBackEventId: read.record.seq }).status)
      .toBe("appended");
  }
  async function ask(change: Partial<PayswapIntentCompileParams> = {}) {
    const answer = await fixture.client.compileIntent({
      description: "Refund five dollars of my Stripe payment", kind: "refund", operation: "refunds.create",
      senderConnectionId: connection, currency: "USD", amount: "5.00", ...change,
    }, PIPE_SESSION, PIPE_SCOPE);
    expect(answer).toMatchObject({ kind: "refund_review", submitted: false, canSubmit: false });
    expect(answer).not.toHaveProperty("intentId");
    expect(JSON.stringify(answer)).not.toMatch(/cs_test_|pi_|acct_|sk_test_|ch_[ab]"/);
    expect(fixture.submitted).toHaveLength(0);
    expect(requests.every(request => request.startsWith("GET "))).toBe(true);
    if (answer.kind !== "refund_review") throw new Error("Expected read-only preview");
    return answer.review;
  }
  function reserve() {
    return fixture.runtime.durableState.reservations.claim({
      idempotencyKey: "payswap:refund-scope:" + connection + ":ch_a",
      fingerprint: "another-refund", at: Date.parse(PIPE_NOW),
    }).status;
  }
  return { requests, state, seed, ask, reserve, dispose: () => fixture.dispose() };
}

describe("New Task Stripe partial refund review through the reader bridge", () => {
  it("shows the original method and exact remaining dollars without a write", async () => {
    const s = await scenario();
    try {
      s.seed("a");
      expect(await s.ask()).toMatchObject({
        result: "preview", receipt: { original: "25.00" }, requested: "5.00", refundable: "25.00",
        remainingAfter: "20.00", withinLimit: true, approvalRequired: true,
        destination: "original_payment_method",
      });
      expect(s.requests.filter(x => x.startsWith("GET /v1/charges/"))).toEqual(["GET /v1/charges/ch_a"]);
      expect(s.requests.some(x => x.startsWith("GET /v1/refunds?charge=ch_a&limit="))).toBe(true);
    } finally { await s.dispose(); }
  });

  it("never guesses the receipt, account or destination", async () => {
    const s = await scenario();
    try {
      s.seed("c", "another-workspace");
      expect(await s.ask()).toMatchObject({ reason: "receipt_unavailable" });
      s.seed("a");
      s.seed("b");
      expect(await s.ask({ recipientId: "someone" })).toMatchObject({ reason: "original_method_only" });
      expect(await s.ask({ amount: "0.001" })).toMatchObject({ reason: "amount_required" });
      expect(await s.ask({ reference: "ch_a" })).toMatchObject({ reason: "receipt_unavailable" });
      const pick = await s.ask();
      if (pick.result !== "select_receipt") throw new Error("Expected receipt choice");
      expect(pick.receipts).toHaveLength(2);
      expect(s.requests).toHaveLength(0);
      expect(await s.ask({ reference: pick.receipts[1]!.reference })).toMatchObject({ result: "preview" });
      expect(s.requests).toContain("GET /v1/charges/ch_b");
    } finally { await s.dispose(); }
  });

  it("stops on wrong account, changed metadata or a broken charge relationship", async () => {
    const s = await scenario();
    try {
      s.seed("a");
      s.state.merchant = "acct_wrong";
      expect(await s.ask()).toMatchObject({ reason: "evidence_unavailable" });
      s.state.merchant = accountId;
      s.state.metadataMatches = false;
      expect(await s.ask()).toMatchObject({ reason: "evidence_unavailable" });
      s.state.metadataMatches = true;
      s.state.linked = false;
      expect(await s.ask()).toMatchObject({ reason: "evidence_unavailable" });
    } finally { await s.dispose(); }
  });

  it("checks later pages, refuses a held charge and rejects a zero balance", async () => {
    const s = await scenario();
    try {
      s.seed("a");
      s.state.refunded = 2500;
      s.state.prior = "succeeded";
      s.state.pageTwo = true;
      expect(await s.ask()).toMatchObject({ result: "preview", refundable: "0.00", withinLimit: false });
      expect(s.requests.some(x => x.includes("starting_after=re_first"))).toBe(true);
      s.state.refunded = 500;
      expect(s.reserve()).toBe("claimed");
      expect(await s.ask()).toMatchObject({ reason: "refund_in_flight" });
    } finally { await s.dispose(); }
  });

  it("counts prior refunds once, refuses concurrent refunds and exposes no invented balance", async () => {
    const s = await scenario();
    try {
      s.seed("a");
      s.state.refunded = 500;
      expect(await s.ask()).toMatchObject({ reason: "evidence_unavailable" });
      s.state.prior = "succeeded";
      expect(await s.ask({ amount: "20.01" })).toMatchObject({
        result: "preview", refundable: "20.00", withinLimit: false, remainingAfter: null,
      });
      s.state.prior = "pending";
      expect(await s.ask()).toMatchObject({ reason: "refund_in_flight" });
    } finally { await s.dispose(); }
  });
});
