import type { ApiClient } from "@zcode/shared";
import { createStripeWriteCustodianApiClient } from "../src/main/payswap/stripeWriteCustodianTransport.js";
import { CUSTODIAN_SECRET_MARKER, createStripeWriteAdapter } from "@zcode/services/node";
import { expect, it } from "vitest";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  createPayswapGrantLedger,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
} from "@zcode/shared/payswap";
import {
  PIPE_NOW,
  PIPE_NOW_MS,
  PIPE_PURPOSE,
  PIPE_SCOPE,
  PIPE_SESSION,
  assembleWriteCapabilityPipe,
  sequentialConnectionIdMinter,
  sequentialIntentIdMinter,
} from "./helpers/payswapWriteCapabilityPipe.js";

const accountId = "acct_1J2RefundEvidence";
const amount = { value: "25.00", currency: "USD" };
const session = (tag: string) => "cs_test_payment" + tag;
const key = (tag: string) => tag.repeat(64);
const metadata = (tag: string) => ({
  idempotency_key: key(tag),
  operation_id: "op" + tag,
  leg_id: "leg" + tag,
  authorization_id: "auth" + tag,
});

async function scenario() {
  const requests: string[] = [];
  let issuedCount = 0;
  const state = {
    merchant: accountId,
    refunded: 0,
    prior: "",
    pageTwo: false,
    linked: true,
    metadataMatches: true,
  };
  const writes: URLSearchParams[] = [];
  const refund = {
    object: "refund",
    id: "re_firstRefund",
    charge: "ch_a",
    status: "succeeded",
    amount: 500,
    currency: "usd",
    livemode: false,
    created: 1700000000,
  };
  const apiClient: ApiClient = {
    async request(input, init) {
      const url = new URL(String(input));
      const path = url.pathname;
      requests.push((init?.method ?? "GET") + " " + path + url.search);
      if (init?.method === "POST" && path === "/v1/refunds") {
        const fields = new URLSearchParams(String(init.body));
        writes.push(fields);
        const headers = new Headers(init.headers);
        expect(headers.get("Stripe-Account")).toBe(accountId);
        expect(headers.get("Idempotency-Key")).toBe(
          fields.get("metadata[payswap_idempotency_key]"),
        );
        state.prior = "succeeded";
        state.refunded += 500;
        return Response.json(refund);
      }
      if (path === "/v1/refunds/re_firstRefund") return Response.json(refund);
      if (init?.method && init.method !== "GET") throw new Error("Unexpected write");
      if (path === "/v1/account")
        return Response.json({
          id: state.merchant,
          object: "account",
          charges_enabled: true,
          default_currency: "usd",
          capabilities: { card_payments: "active", transfers: "active" },
          country: "US",
          created: 1700000000,
          payouts_enabled: false,
          type: "standard",
        });
      const tag = path.slice(-1);
      if (path === "/v1/checkout/sessions/" + session(tag))
        return Response.json({
          object: "checkout.session",
          id: session(tag),
          status: "complete",
          payment_status: "paid",
          amount_total: 2500,
          currency: "usd",
          mode: "payment",
          livemode: false,
          payment_intent: "pi_" + tag,
          metadata: metadata(state.metadataMatches ? tag : "x"),
        });
      if (path === "/v1/payment_intents/pi_" + tag)
        return Response.json({
          object: "payment_intent",
          id: "pi_" + tag,
          latest_charge: "ch_" + tag,
          status: "succeeded",
          currency: "usd",
          amount_received: 2500,
          livemode: false,
        });
      if (path === "/v1/charges/ch_" + tag)
        return Response.json({
          object: "charge",
          id: "ch_" + tag,
          payment_intent: state.linked ? "pi_" + tag : "pi_wrong",
          amount_captured: 2500,
          amount_refunded: state.refunded,
          amount: 2500,
          paid: true,
          captured: true,
          currency: "usd",
          status: "succeeded",
          livemode: false,
        });
      if (path === "/v1/refunds" && state.pageTwo && !url.searchParams.get("starting_after")) {
        return Response.json({
          object: "list",
          has_more: true,
          data: [
            {
              id: "re_first",
              object: "refund",
              status: "failed",
              amount: 100,
              currency: "usd",
              charge: url.searchParams.get("charge"),
            },
          ],
        });
      }
      if (path === "/v1/refunds")
        return Response.json({
          object: "list",
          has_more: false,
          data: state.prior
            ? [
                {
                  id: refund.id,
                  object: "refund",
                  status: state.prior,
                  amount: state.refunded,
                  currency: "usd",
                  charge: url.searchParams.get("charge"),
                },
              ]
            : [],
        });
      return Response.json({ object: "list", has_more: false, data: [] });
    },
  };
  const credential = "sk_test_" + "b2c3d4e5".repeat(6);
  // 模拟边界止于 Windows 服务，走真实的托管写入与读回转换。
  const managed = createStripeWriteCustodianApiClient({
    bridge: {
      async get(path, slot, host) {
        expect(slot).toBe("fixture-slot");
        expect(host).toBe("api.stripe.com");
        const response = await apiClient.request("https://api.stripe.com" + path, {
          method: "GET",
        });
        return { status: response.status, body: await response.text() };
      },
      async stripePost(input) {
        expect(input.path).toBe("/v1/refunds");
        expect(input.slot).toBe("fixture-slot");
        const response = await apiClient.request("https://api.stripe.com" + input.path, {
          method: "POST",
          headers: {
            "Stripe-Account": input.account ?? "",
            "Idempotency-Key": input.idempotencyKey,
          },
          body: input.body,
        });
        return { status: response.status, body: await response.text() };
      },
    },
  });
  const fixture = assembleWriteCapabilityPipe({
    now: () => PIPE_NOW,
    mintConnectionId: sequentialConnectionIdMinter(),
    idMinter: sequentialIntentIdMinter(),
    withWriteCapabilityEvidence: true,
    apiClient,
    resolveCardTarget: () => 1,
    adapter: createStripeWriteAdapter({
      apiClient: managed,
      resolveCredential: async () => "sk_test_" + CUSTODIAN_SECRET_MARKER + ":fixture-slot",
      resolveAccount: (id) => fixture.runtime.durableState.plannedOperations.lookup(id),
    }),
  });
  const connection = await fixture.connectAccount(credential);
  requests.length = 0;
  function seed(tag: string, workspaceId = PIPE_SCOPE.workspaceKey) {
    const durable = fixture.runtime.durableState;
    const {
      operation_id: operationId,
      leg_id: legId,
      authorization_id: authorizationId,
    } = metadata(tag);
    const idempotencyKey = key(tag);
    const providerRef = session(tag);
    const at = PIPE_NOW;
    const payerPartyKey = PIPE_SCOPE.principalId;
    durable.plannedOperations.put({
      contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      idempotencyKey,
      attempt: 1,
      connectedAccountId: connection,
      providerAccountId: accountId,
      principalId: payerPartyKey,
      workspaceId,
      legId,
      operationId,
      authorizationId,
      amount,
      beneficiary: null,
      object: null,
      route: { intentId: "intent" + tag, intentRevision: 1, routeId: "route" + tag, legId },
      captureMethod: "automatic",
    });
    durable.plannedOperations.recordDispatch(idempotencyKey, {
      providerRef: { canonicalKind: "collection", providerObjectId: providerRef },
      providerStatus: "open",
      acknowledgedAt: at,
    });
    const { append } = durable.evidence;
    expect(
      append({ kind: "authorization-consumed", at, operationId, authorizationId, payerPartyKey })
        .status,
    ).toBe("appended");
    expect(
      append({
        kind: "leg-submitted",
        at,
        operationId,
        authorizationId,
        payerPartyKey,
        legId,
        idempotencyKey,
        providerOperation: "collections.create",
        amount,
      }).status,
    ).toBe("appended");
    expect(
      append({
        kind: "leg-outcome",
        at,
        operationId,
        authorizationId,
        legId,
        idempotencyKey,
        outcome: "submitted",
        providerRef,
      }).status,
    ).toBe("appended");
    const read = append({
      kind: "read-back",
      at,
      legId,
      idempotencyKey,
      providerRef,
      outcome: "settled",
      settledAt: at,
      settledAmount: amount,
    });
    if (read.status !== "appended") throw new Error("Fixture read failed");
    expect(
      append({
        kind: "reconciliation-verdict",
        at,
        legId,
        idempotencyKey,
        verdict: "settled",
        contradiction: false,
        localOutcome: "submitted",
        readBackEventId: read.record.seq,
      }).status,
    ).toBe("appended");
  }
  seed("a");
  const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
  const flow = createPayswapApprovalFlow({
    now: () => PIPE_NOW_MS,
    challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
    financialMode: () => ({ active: true }),
    ledger: handle.ledger,
    minter: handle.minter,
    trustedAppOrigins: ["http://localhost:5173"],
  });
  fixture.approval.ledger = handle.ledger;
  let challenge: { challengeId: string; secret: string } | undefined;
  fixture.approval.issueProposal = (input) => {
    const result = flow.issueProposal(input);
    if (result.status !== "issued") return result;
    issuedCount++;
    challenge = result.cardPayload.challenge;
    return {
      status: "issued",
      proposalId: result.proposal.proposalId,
      cardPayload: result.cardPayload,
    };
  };
  async function ask(value = "5.00") {
    const compiled = await fixture.client.compileIntent(
      {
        description: "Return USD " + value + " of the original checkout",
        kind: "refund",
        amount: value,
        currency: "USD",
        senderConnectionId: connection,
        operation: "refunds.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    if (compiled.kind !== "compiled") throw new Error("Expected compiled intent");
    const auth = await fixture.client.requestAuthorization(
      compiled.intentId,
      PIPE_SESSION,
      PIPE_SCOPE,
      session("a"),
    );
    return { auth, intentId: compiled.intentId };
  }
  async function decide(decision: "approve" | "deny") {
    const { auth, intentId } = await ask();
    if (auth.kind !== "proposal_issued" || !challenge) throw new Error(JSON.stringify(auth));
    fixture.approval.proposals = flow.proposals();
    const proposal = fixture.approval.proposals.find((p) => p.proposalId === auth.proposalId);
    expect(proposal?.tuple.target).toEqual({ canonicalKind: "charge", providerObjectId: "ch_a" });
    expect(proposal?.presentation?.original).toBe(session("a"));
    expect(proposal?.tuple.amount).toEqual({ value: "5.00", currency: "USD" });
    const result = flow.resolveApproval({
      event: {
        proposalId: auth.proposalId,
        challengeId: challenge.challengeId,
        challengeSecret: challenge.secret,
        decision,
      },
      sender: {
        kind: "desktop_frame",
        webContentsId: 1,
        isMainFrame: true,
        frameUrl: "http://localhost:5173/index.html",
      },
    });
    expect(result.status).toBe(decision === "approve" ? "approved" : "denied");
    const submit = () =>
      fixture.client.submitProviderWrite(
        { proposalId: auth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        PIPE_SESSION,
        PIPE_SCOPE,
      );
    return { submit, intentId };
  }
  return {
    fixture,
    ask,
    decide,
    writes,
    requests,
    state,
    cards: () => issuedCount,
    capacity: async () => {
      const plan = fixture.runtime.durableState.plannedOperations.lookup(key("a"));
      if (!plan) throw new Error("Original plan missing");
      return (await fixture.runtime.getRuntime()).stripeRefundCapacity?.({
        plan,
        session: session("a"),
      });
    },
  };
}

it("refunds the verified charge behind the USD 25 Session once and reopens its USD 5 receipt", async () => {
  const s = await scenario();
  let current = s.fixture;
  try {
    expect(await (await s.decide("deny")).submit()).toMatchObject({ kind: "refused" });
    expect(s.writes).toHaveLength(0);
    const approved = await s.decide("approve");
    const first = await approved.submit();
    expect(first, JSON.stringify(first)).toMatchObject({
      kind: "reconciled",
      finalStatus: { status: "settled" },
    });
    expect(s.requests).toContain("GET /v1/refunds/re_firstRefund");
    expect(s.writes[0]?.get("charge")).toBe("ch_a");
    expect(s.writes[0]?.get("amount")).toBe("500");
    expect([...s.writes[0]!.keys()].sort()).toEqual([
      "amount",
      "charge",
      "metadata[payswap_authorization_id]",
      "metadata[payswap_idempotency_key]",
      "metadata[payswap_intent_id]",
      "metadata[payswap_leg_id]",
      "metadata[payswap_operation_id]",
    ]);
    expect(await approved.submit()).toMatchObject({ kind: "executed" });
    expect(await s.capacity()).toMatchObject({
      charge: "ch_a",
      refundable: "20.00",
      pending: false,
    });
    expect((await s.ask("21.00")).auth.kind).toBe("refused");
    current = s.fixture.reopen();
    const receipt = await current.client.getExecutionStatus(
      { intentId: approved.intentId },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(receipt, JSON.stringify(receipt)).toMatchObject({
      kind: "execution_status",
      items: [{ paymentReference: "re_firstRefund", status: "settled" }],
    });
    expect(s.writes).toHaveLength(1);
  } finally {
    await current.dispose();
  }
}, 60_000);

it("refuses broken checkout evidence, pending refunds and mismatched totals before approval", async () => {
  const s = await scenario();
  try {
    s.state.merchant = "acct_otherMerchant";
    expect((await s.ask()).auth.kind).toBe("refused");
    s.state.merchant = accountId;
    s.state.linked = false;
    expect((await s.ask()).auth.kind).toBe("refused");
    s.state.linked = true;
    s.state.metadataMatches = false;
    expect((await s.ask()).auth.kind).toBe("refused");
    s.state.metadataMatches = true;
    s.state.refunded = 500;
    expect((await s.ask()).auth.kind).toBe("refused");
    s.state.prior = "pending";
    s.state.pageTwo = true;
    expect((await s.ask()).auth.kind).toBe("refused");
    expect(s.requests.some((x) => x.includes("starting_after=re_first"))).toBe(true);
    expect(s.cards()).toBe(0);
    expect(s.writes).toHaveLength(0);
  } finally {
    await s.fixture.dispose();
  }
}, 60_000);

it("stops before POST if another refund reduced the balance after approval", async () => {
  const s = await scenario();
  try {
    const approved = await s.decide("approve");
    s.state.refunded = 2200;
    s.state.prior = "succeeded";
    expect(await approved.submit()).toMatchObject({
      kind: "refused",
      refusal: { code: "refund_exceeds_remaining" },
    });
    expect(s.writes).toHaveLength(0);
  } finally {
    await s.fixture.dispose();
  }
}, 60_000);
