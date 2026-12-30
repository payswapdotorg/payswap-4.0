/**
 * ui CONTRACT, "The card names what is approved" and "The card sits in the conversation
 * flow": the rows a card shows in the merchant's terms, and the application-level store
 * that keeps cards and their outcomes across remounts.
 */
import { describe, expect, it } from "vitest";
import { payswapAuthorizationCardPayloadSchema } from "@zcode/shared/payswap-approval-card";
import { payswapCardHeadline, payswapCardRows } from "../src/payswap/authorizationCardPresentation.js";
import { cardVisibleInTask, hasDraftPaymentSurface, payswapCardStore } from "../src/payswap/payswapCardStore.js";

const MESSAGES: Record<string, string> = {
  "payswap.card.amount": "Amount",
  "payswap.card.provider": "Provider",
  "payswap.card.account": "Account",
  "payswap.card.booking": "Booking",
  "payswap.card.purpose": "Purpose",
  "payswap.card.maxFee": "Maximum fee",
  "payswap.card.environment": "Environment",
  "payswap.card.environment.simulated": "Simulated — no real money moves",
  "payswap.card.request": "Request {currency} {value}",
  "payswap.card.expires": "Approval expires",
  "payswap.card.original": "Original payment",
  "payswap.card.capture": "Capture {currency} {value}",
  "payswap.card.refund": "Refund {currency} {value}",
  "payswap.purpose.business_payment": "Business payment",
};
const text = (key: string, values?: Record<string, string | number>) =>
  (MESSAGES[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? ""));

function payload(proposalId: string, presentation?: Record<string, string>) {
  return payswapAuthorizationCardPayloadSchema.parse({
    kind: "payswap-authorization",
    proposalId,
    summary: "Authorize 300.00 GHS to local-principal-123 (business_payment)",
    authorization: {
      source: { connectionId: "conn-internal-9f", accountId: "acct-internal-77" },
      recipient: { recipientId: "local-principal-123", evidenceRef: "provider-read-back" },
      amount: { value: "300.00", currency: "GHS" },
      purpose: "business_payment",
      route: { legs: [{ legId: "leg", provider: "example-labs.example-pay", recipientId: "local-principal-123", amount: "300.00", currency: "GHS", idempotencyKey: "key" }] },
      fees: { maxTotalFees: "0.00" },
      expiresAt: Date.now() + 60_000,
    },
    ...(presentation ? { presentation } : {}),
    challenge: { challengeId: "c1", secret: "s" },
    options: [{ optionId: "approve", label: "Approve" }, { optionId: "deny", label: "Deny" }],
  });
}

describe("the card names what is approved, in the merchant's terms", () => {
  const parsed = payload("p1", { provider: "Example Pay", account: "My Guest House", booking: "AC-44", purpose: "business_payment", environment: "simulated" });
  if (!parsed.presentation) throw new Error("Expected merchant-facing card fields");
  const card = { ...parsed, presentation: parsed.presentation };
  it("reads: request, amount, provider, account, booking, purpose, maximum fee, environment, expiry", () => {
    expect(payswapCardHeadline(card, text)).toBe("Request GHS 300.00");
    expect(payswapCardRows(card, text).map((row) => [row.label, row.value])).toEqual([
      ["Amount", "300.00 GHS"],
      ["Provider", "Example Pay"],
      ["Account", "My Guest House"],
      ["Booking", "AC-44"],
      ["Purpose", "Business payment"],
      ["Maximum fee", "GHS 0.00"],
      ["Environment", "Simulated — no real money moves"],
      ["Approval expires", new Date(card.authorization.expiresAt).toLocaleString()],
    ]);
  });
  it("says when the approval expires, in both paths", () => {
    const rows = payswapCardRows(card, text);
    const expiry = rows.find((row) => row.testId === "payswap-card-expiry");
    expect(expiry?.label).toBe("Approval expires");
    expect(expiry?.value).toBe(new Date(card.authorization.expiresAt).toLocaleString());
  });
  it("a refund card says Refund, names the payment it returns, and never says Request", () => {
    const base = payload("p10", {
      provider: "Stripe", account: "Main", purpose: "business_payment", environment: "test",
      original: "ch_original_25",
    });
    const refund = {
      ...base,
      authorization: { ...base.authorization, amount: { value: "5.00", currency: "USD" } },
    };
    if (!refund.presentation) throw new Error("expected merchant-facing card fields");
    expect(payswapCardHeadline(refund, text)).toBe("Refund USD 5.00");
    const rows = payswapCardRows(refund, text);
    expect(rows.find((row) => row.testId === "payswap-card-original")?.value).toBe("ch_original_25");
    expect(payswapCardHeadline(refund, text)).not.toContain("Request");
  });
  it("never shows an internal identifier: neither the recipient's principal nor the account's id", () => {
    const shown = payswapCardRows(card, text).map((row) => row.value).join("\n");
    expect(shown).not.toMatch(/local-principal-123|conn-internal|acct-internal/);
    expect(payswapCardHeadline(card, text)).not.toMatch(/local-principal-123/);
  });
  it("a card without a booking omits that row; an unknown purpose is shown by its code", () => {
    const rows = payswapCardRows({ ...payload("p2"), presentation: { provider: "Stripe", account: "Main", purpose: "new_code", environment: "live" } }, text);
    expect(rows.some((row) => row.label === "Booking")).toBe(false);
    expect(rows.find((row) => row.label === "Purpose")?.value).toBe("new_code");
  });
  it("a card issued before the law keeps its host summary", () => {
    expect(payswapCardHeadline(payload("p3"), text)).toBe("Authorize 300.00 GHS to local-principal-123 (business_payment)");
  });
});

describe("cards and outcomes live at application level", () => {
  it("a card is shown as sent, removed when main dismisses it, and its outcome stays until dismissed", () => {
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: payload("a1") });
    expect([...payswapCardStore.state.cards.keys()]).toEqual(["a1"]);
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "a1" });
    expect(payswapCardStore.state.cards.size).toBe(0);
    payswapCardStore.apply({ kind: "payswap-card-settled", settlement: { proposalId: "a1", outcome: "submitted", message: "Sent.", paymentReference: "col_1", simulated: true } });
    expect(payswapCardStore.state.settlements.get("a1")).toMatchObject({ outcome: "submitted", paymentReference: "col_1" });
    payswapCardStore.dismiss("a1");
    expect(payswapCardStore.state.settlements.size).toBe(0);
  });
  it("a malformed push changes nothing; a new card for a proposal replaces its old outcome", () => {
    const before = payswapCardStore.state;
    // @ts-expect-error Simulate a malformed payload crossing the IPC boundary.
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: { kind: "payswap-authorization", proposalId: "x" } });
    // @ts-expect-error Reject an unrecognized outcome at runtime too.
    payswapCardStore.apply({ kind: "payswap-card-settled", settlement: { proposalId: "x", outcome: "made-up", message: "m" } });
    expect(payswapCardStore.state).toBe(before);
    payswapCardStore.apply({ kind: "payswap-card-settled", settlement: { proposalId: "a2", outcome: "denied", message: "Declined." } });
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: payload("a2") });
    expect(payswapCardStore.state.settlements.has("a2")).toBe(false);
    expect(payswapCardStore.state.cards.has("a2")).toBe(true);
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "a2" });
  });
  it("the approval and its receipt stay in the same task across composer changes", () => {
    payswapCardStore.apply({ kind: "payswap-card-issued", taskSessionId: "booking", payload: payload("task-card") });
    const card = payswapCardStore.state.cards.get("task-card")!;
    expect(cardVisibleInTask(card, "booking")).toBe(true);
    expect(cardVisibleInTask(card, null)).toBe(false);
    expect(cardVisibleInTask(card, "other")).toBe(false);
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "task-card" });
    payswapCardStore.apply({ kind: "payswap-card-settled", taskSessionId: "booking",
      settlement: { proposalId: "task-card", outcome: "submitted", message: "Sent.", paymentReference: "col_1" } });
    const receipt = payswapCardStore.state.settlements.get("task-card")!;
    expect(cardVisibleInTask(receipt, "booking")).toBe(true);
    expect(cardVisibleInTask(receipt, "other")).toBe(false);
    expect(cardVisibleInTask(receipt, null)).toBe(false);
    payswapCardStore.dismiss("task-card");
  });

  it("switching the Financial workspace off clears every card and outcome at once", () => {
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: payload("off-1") });
    payswapCardStore.apply({
      kind: "payswap-card-settled",
      settlement: { proposalId: "off-2", outcome: "submitted", message: "Sent." },
    });
    payswapCardStore.apply({ kind: "payswap-cards-cleared", reason: "financial-mode-inactive" });
    expect(payswapCardStore.state.cards.size).toBe(0);
    expect(payswapCardStore.state.settlements.size).toBe(0);
  });

  it("a task-bound decision leaves unrelated drafts alone and an unscoped notice yields the greeting until dismissed", () => {
    payswapCardStore.apply({ kind: "payswap-card-issued", taskSessionId: "a", payload: payload("active") });
    expect(hasDraftPaymentSurface()).toBe(false);
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: payload("draft") });
    expect(hasDraftPaymentSurface()).toBe(true);
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "draft" });
    payswapCardStore.apply({ kind: "payswap-card-settled", settlement: { proposalId: "draft", outcome: "unknown", message: "Check status." } });
    expect(hasDraftPaymentSurface()).toBe(true);
    payswapCardStore.dismiss("draft");
    expect(hasDraftPaymentSurface()).toBe(false);
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "active" });
  });

  it("subscribers are told on every change", () => {
    let changes = 0;
    const unsubscribe = payswapCardStore.subscribe(() => { changes += 1; });
    payswapCardStore.apply({ kind: "payswap-card-issued", payload: payload("a3") });
    payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: "a3" });
    unsubscribe();
    expect(changes).toBe(2);
  });

  it("renders Capture headline and Original payment row for a capture card (P8.4)", () => {
    const card = payload("prop-capture", {
      provider: "Paypal",
      account: "PayPal Sandbox Store",
      original: "5O190127PP0001",
      action: "capture",
      purpose: "business_payment",
      environment: "simulated",
    });
    expect(payswapCardHeadline(card, text)).toBe("Capture GHS 300.00");
    const rows = payswapCardRows(
      card as Parameters<typeof payswapCardRows>[0],
      text,
    );
    expect(rows.find((r) => r.testId === "payswap-card-original")?.value).toBe("5O190127PP0001");
  });
});
