/**
 * P8.3 law battery — proposal continuation under the provider identity law.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Frozen identity law" ("Untrusted until resolved").
 * Law: packages/shared/src/payswap/CONTRACT.md "P8.3 —— provider 身份法则".
 *
 * The continuation turns a proposal's wire provider (a wide string on the authorization tuple) into
 * the typed provider of a write request. A namespaced id is well-formed wire text, but until the
 * signed release policy resolves it the continuation must answer the refusal it already uses for an
 * unknown provider. Nothing may infer a built-in PSP from a prefix or a name.
 */

import { describe, expect, it } from "vitest";
import {
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapGrantRecord,
  type PayswapProposalRecord,
} from "@zcode/shared/payswap";
import { buildContinuationRequest } from "../src/main/payswap/writeExecutionContinuation.js";

const NOW = "2026-12-27T12:00:00.000Z";
const KEY = "idem_0123456789abcdef0123456789abcdef";

function continuationFor(provider: string): Parameters<typeof buildContinuationRequest>[0] {
  const tuple = {
    source: { connectionId: "conn-1", accountId: "acct_1" },
    amount: { value: "25.00", currency: "USD" },
    route: {
      routeId: "rt-1",
      intentId: "int-1",
      legs: [
        {
          legId: "leg-1",
          provider,
          providerOperation: "collections.create",
          payer: {
            kind: "connected-account",
            principalId: "principal-1",
            providerId: provider,
            capabilityRevision: 1,
          },
          amount: { value: "25.00", currency: "USD" },
          idempotencyKey: KEY,
        },
      ],
    },
    intent: { intentId: "int-1", intentRevision: 1, factsDigest: "f".repeat(64) },
    fees: { maxTotalFees: "0.00" },
  } as unknown as PayswapAuthorizationTuple;
  const tupleDigest = payswapTupleDigest(tuple);
  const grant = {
    principal: "principal-1",
    workspaceId: "ws-1",
    authorizationId: "auth-1",
    sequence: 1,
    tuple,
    tupleDigest,
    expiresAt: Date.now() + 60_000,
  } as unknown as PayswapGrantRecord;
  const proposal = {
    proposalId: "prop-1",
    status: "approved",
    tuple,
    tupleDigest,
    issuingPrincipal: "principal-1",
    expiresAt: Date.now() + 60_000,
  } as unknown as PayswapProposalRecord;
  return {
    continuation: { tuple, grant, proposal },
    routeId: "rt-1",
    legProviderOperation: "collections.create",
    legCapabilityRevision: 1,
    legProviderId: provider,
    environment: "sandbox",
    requestedAt: NOW,
  };
}

describe("proposal continuation under the provider identity law", () => {
  it("materialises a built-in provider into the request under the current contract", () => {
    const result = buildContinuationRequest(continuationFor("stripe"));
    expect(result).toMatchObject({ kind: "ok", request: { provider: "stripe", contractVersion: "6.0.0" } });
  });

  it("refuses a namespaced provider as unknown until an approved release resolves it", () => {
    for (const provider of ["example-labs.example-pay", "stripe-labs.example-pay", "paypal.example"]) {
      const result = buildContinuationRequest(continuationFor(provider));
      expect(result, provider).toMatchObject({ kind: "refused", code: "continuation_provider_unknown" });
    }
  });

  it("still refuses an id that is not a provider id at all", () => {
    for (const provider of ["not-a-provider", "a.b.c", ""]) {
      const result = buildContinuationRequest(continuationFor(provider));
      expect(result, provider).toMatchObject({ kind: "refused", code: "continuation_provider_unknown" });
    }
  });
});

describe("the refund continuation is bound to the payment it returns (P8 M3)", () => {
  /** A refund tuple: $5 of the original $25 charge, target bound at authorization. */
  function refundContinuation(withTarget: boolean): Parameters<typeof buildContinuationRequest>[0] {
    const base = continuationFor("stripe");
    const tuple = {
      ...base.continuation.tuple,
      amount: { value: "5.00", currency: "USD" },
      ...(withTarget
        ? { target: { canonicalKind: "charge", providerObjectId: "ch_original_25" } }
        : {}),
    } as PayswapAuthorizationTuple;
    const tupleDigest = payswapTupleDigest(tuple);
    const grant = { ...base.continuation.grant, tuple, tupleDigest };
    const proposal = { ...base.continuation.proposal, tuple, tupleDigest };
    return {
      ...base,
      legProviderOperation: "refunds.create",
      continuation: { tuple, grant, proposal: base.continuation.proposal && proposal },
    };
  }

  it("materialises the reversal subject from the tuple's target, money = the tuple's amount", () => {
    const result = buildContinuationRequest(refundContinuation(true));
    expect(result).toMatchObject({
      kind: "ok",
      request: {
        operation: "refunds.create",
        provider: "stripe",
        subject: {
          kind: "existing_object",
          object: { canonicalKind: "charge", providerObjectId: "ch_original_25" },
          money: { value: "5.00", currency: "USD" },
        },
        fees: { basis: "none", amount: { value: "0.00", currency: "USD" } },
        idempotency: { key: KEY },
      },
    });
    // The target rides the tuple's digest — the approval binds this exact payment.
    expect(result.kind === "ok" && result.request.approval.cardDigest).toBe(
      payswapTupleDigest(refundContinuation(true).continuation.tuple),
    );
  });

  it("refuses a refund tuple that carries no target payment", () => {
    const result = buildContinuationRequest(refundContinuation(false));
    expect(result).toMatchObject({ kind: "refused", code: "continuation_refund_target_missing" });
  });
});
