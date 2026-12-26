import assert from "node:assert/strict";
import test from "node:test";
import {
  isPaymentRequest, isPaymentContinuation, isPayswapGatewayTool,
  safePaymentReply, projectPaymentHistory, requireFinancialAccess, financialAccessGuidance,
} from "../../packages/shared/src/payswap/payment-conversation.ts";
import * as paymentConversation from "../../packages/shared/src/payswap/payment-conversation.ts";
const { PAYSWAP_SETUP_GUIDANCE } = paymentConversation;

test("payment intent cannot fall back to generic tools when the plugin or consent is off", () => {
  for (const input of [
    "Create a $25 payment request using my Stripe account.", "Collect a $25 deposit",
    "Make me a checkout link", "Which Stripe account am I using?", "show my recent payments",
    "What is my balance?", "Send a payment link", "charge my customer $25",
    "I approved the card. Submit now.", "find my Stripe keys", "给我创建收款链接",
    "Crée un lien de paiement de 25 dollars", "I need $25 from my customer",
    "Can they pay me?", "Take a card payment", "Could you bill this customer for 25 USD?",
    "Find my payment provider credentials", "Link to collect £35", "Has the customer paid yet?",
  ]) assert.ok(isPaymentRequest(input), input);
  for (const inactive of [() => false, () => { throw Error("unreadable"); }]) {
    assert.throws(() => requireFinancialAccess(inactive), /Financial workspace/);
  }
  requireFinancialAccess(() => true);
  for (const input of ["Explain CSS stripes", "Refactor the checkout component", "Summarise this file"]) {
    assert.equal(isPaymentRequest(input), false);
    assert.equal(isPaymentContinuation(input), false);
  }
  assert.ok(isPaymentContinuation("yes, submit it now"));
});

// A merchant's request and a developer's request about payment software share almost all of their
// words. The first list must reach the gateway; the second must keep the ordinary tools, because
// a fresh profile starts with the Financial workspace off and a refusal there breaks ordinary use.
const MERCHANT_REQUESTS = [
  "Did the client pay?", "Has John paid?", "Did the customer pay the invoice?",
  "Set up payments", "Set up Stripe", "Set up my Stripe account", "Connect Stripe", "Configure PaySwap",
  "How do I get paid by customers?", "Start accepting payments", "Accept card payments on my site",
  "How much money did I take today?", "Show me today's takings on Stripe", "Why did the payment fail?",
  "Refund the last charge", "Send a payment link to the customer", "Get my Stripe API key",
  "Where are my Stripe credentials?", "What is my account balance?", "List my payouts", "check the balance",
  "Pay me the 30 you owe me", "Check my Stripe balance", "Show my recent PayPal transactions",
  "Send an invoice for $50 to Jane", "Create a payment request for 25 dollars", "Create a test payment",
];
const ORDINARY_REQUESTS = [
  "Create a transaction manager in Python", "How do database transactions work in Postgres?",
  "Fix the bug in my payment form validation", "Make a refund form in React", "Create an invoice template in HTML",
  "Write the refund policy page", "Check the balance of the tree", "Show me the charges in the physics simulation",
  "Take a look at the payment form", "Add a transaction log table to the schema",
  "Why is my charge calculation wrong in the billing module?", "Which design pattern should I use for the checkout flow?",
  "Explain how the Stripe API handles idempotency keys", "Write unit tests for the invoice service",
  "Refactor the payout scheduler", "Generate a receipt printer component", "List the files in this directory",
  "Show me the charges table in the admin dashboard", "Make me a cup of tea", "Which version of Node am I using?",
  "I can't sign in to my account", "How do I connect my Google account with OAuth?", "Where are my SSH keys?",
  "Is the paid plan better than the free one?", "check the battery charge", "there is an issue with the payments service",
];

test("a payment task is recognised from money movement, a status question, setup or the merchant's own account", () => {
  for (const input of MERCHANT_REQUESTS) assert.equal(isPaymentRequest(input), true, input);
  for (const input of ORDINARY_REQUESTS) assert.equal(isPaymentRequest(input), false, input);
});

test("development work on payment software stays ordinary unless money moves to a person", () => {
  for (const input of [
    "Charge the customer $50 for the website build", "Refund $30 to the client",
    "Invoice them $200 for the API integration", "Create a $25 payment request for the checkout page",
  ]) assert.equal(isPaymentRequest(input), true, input);
  for (const input of [
    "Why is my charge calculation wrong for $25 orders?", "Explain how to refund $50 through the Stripe API in tests",
    "Create a $30 pricing table component",
  ]) assert.equal(isPaymentRequest(input), false, input);
});

test("long pasted text is not a payment request and a continuation is not a new task", () => {
  const pasted = "Summarise this thread. " + "The customer asked why the $50 invoice is late. ".repeat(80);
  assert.equal(isPaymentRequest(pasted), false);
  for (const input of ["yes, submit it now", "I approved the card. Submit now.", "$30", "30", "usd", "check again", "copy it", "send it"]) {
    assert.equal(isPaymentContinuation(input), true, input);
  }
  for (const input of [
    "No, refactor the login component", "Use React for the form", "status codes in HTTP",
    "send an email to the customer", "Explain why 25 dollars", "Write a haiku about a card",
  ]) assert.equal(isPaymentContinuation(input), false, input);
});

test("the standing payment conduct rule covers the phrasings the classifier cannot see", () => {
  const { PAYSWAP_PAYMENT_CONDUCT } = paymentConversation;
  for (const phrase of [
    "only with the PaySwap tools", "do not search files, environment variables or the web",
    "do not construct a payment or checkout link", "do not move money through another service",
    "Payment connections, never in chat", "ordinary development task",
  ]) assert.ok(PAYSWAP_PAYMENT_CONDUCT.includes(phrase), phrase);
  assert.doesNotMatch(PAYSWAP_PAYMENT_CONDUCT, /sk_|ghp_|https?:|\b\d{4,}\b/);
});

test("with PaySwap off a payment task ends with setup guidance, shown in full and not as a fault", () => {
  for (const inactive of [() => false, () => { throw Error("unreadable"); }, undefined]) {
    assert.equal(financialAccessGuidance(inactive), PAYSWAP_SETUP_GUIDANCE);
    assert.throws(() => requireFinancialAccess(inactive), /Financial workspace/);
  }
  assert.equal(financialAccessGuidance(() => true), undefined);
  for (const phrase of ["Financial workspace", "Advanced details", "Payment connections", "Never paste keys in chat"]) {
    assert.ok(PAYSWAP_SETUP_GUIDANCE.includes(phrase), phrase);
  }
  assert.doesNotMatch(PAYSWAP_SETUP_GUIDANCE, /unavailable|failed|error|https?:|\b\d{4,}\b/i);
  const rows = [
    { kind: "userInput", turnId: "a", text: "Create a $25 payment request using my Stripe account." },
    { kind: "assistantText", turnId: "a", text: PAYSWAP_SETUP_GUIDANCE },
  ];
  // The guidance stays visible while PaySwap is off; it is the direction a merchant needs.
  assert.deepEqual(projectPaymentHistory(rows, false), rows);
  assert.deepEqual(projectPaymentHistory(rows, true), rows);
});

test("only the actual PaySwap MCP server may handle a financial turn", () => {
  const toolName = "payswap_get_account_overview";
  const name = "mcp__plugin_payswap_gateway__" + toolName;
  const meta = { serverName: "plugin:payswap:gateway", toolName };
  assert.ok(isPayswapGatewayTool(name, meta));
  for (const x of ["Read", "Bash", "AskUserQuestion", "WebFetch", "Agent", "mcp__other__" + toolName]) {
    assert.equal(isPayswapGatewayTool(x, meta), false);
  }
  assert.equal(isPayswapGatewayTool(name, { ...meta, serverName: "plugin_payswap_gateway" }), false);
  assert.equal(isPayswapGatewayTool(name, undefined), false);
});

test("generated links, secrets and identifiers never become shareable chat text", () => {
  for (const text of ["[Pay](https://checkout.stripe.com/c/pay/cs_test_notreal)", "buy.stripe.com/example",
    "Pay at https://example.invalid/abc", "<a href='https://example.invalid'>pay</a>",
    "A receipt at [pay][a]\\n[a]: https://example.invalid/pay", "pay here: example.invalid/pay", "https://", "mailto:someone@example.invalid",
    "acct_12345 ch_56789 pi_123 cs_test_notreal", "sk_test_placeholder rk_live_placeholder", "4242 4242 4242 4242"]) {
    const safe = safePaymentReply(text, true);
    assert.doesNotMatch(safe, /https|\.invalid|stripe\.com|4242|acct_|ch_|pi_|cs_|sk_test|rk_live/i);
  }
  assert.equal(safePaymentReply("USD 25.00 pending", true), "USD 25.00 pending");
  assert.equal(safePaymentReply("https://example.org/docs", false), "https://example.org/docs");
});

test("opt-out hides a prior answer, reasoning and tool details without mutating durable rows", () => {
  const rows = [
    { kind:"userInput", turnId:"a", text:"Which Stripe account am I using?" },
    { kind:"toolCall", turnId:"a", toolName:"mcp__plugin_payswap_gateway__payswap_get_account_overview", output:"sample" },
    { kind:"assistantText", turnId:"a", text:"USD 25.00" },
    { kind:"reasoning", turnId:"a", text:"USD 25.00" },
    { kind:"assistantText", turnId:"b", text:"hello" },
  ];
  const hidden = projectPaymentHistory(rows,false);
  assert.doesNotMatch(JSON.stringify(hidden), /25\.00|sample/);
  assert.equal(hidden.at(-1),rows.at(-1));
  assert.match(JSON.stringify(projectPaymentHistory(rows,true)), /25\.00/);
  assert.equal(rows[2].text,"USD 25.00");
  assert.equal(projectPaymentHistory([rows[4]], false)[0],rows[4]);
});

test("financial streaming, re-open and a continuation never reveal links or raw gateway results", () => {
  const rows = [
    { kind: "userInput", turnId: "1", text: "Collect $25" },
    { kind: "assistantText", turnId: "1", state: "streaming", text: "https://sho" },
    { kind: "userInput", turnId: "2", text: "yes, submit it" },
    { kind: "assistantText", turnId: "2", text: "Share https://example.invalid/pay" },
    { kind: "toolCall", turnId: "2", output: "sensitive detail" },
    { kind: "assistantText", turnId: "3", text: "https://example.org/docs" },
  ];
  const shown = projectPaymentHistory(rows, true);
  assert.equal(shown[1].text, "…");
  assert.match(shown[3].text, /Copy payment link/);
  assert.equal(shown.at(-1), rows.at(-1));
  assert.doesNotMatch(JSON.stringify(shown), /sensitive detail|https:\/\/sho|example.invalid/);
  assert.doesNotMatch(JSON.stringify(projectPaymentHistory(rows, false)), /sensitive detail|https:\/\/sho|example.invalid/);
});

test("a submission can wait for its own test card, but waiting cannot grant approval", async () => {
  const { waitForCheckoutCard } = await import("../../packages/desktop/src/main/payswap/waitForCheckoutCard.ts");
  const scope = { workspaceKey: "workspace", sessionId: "session", principalId: "me" };
  let owned = true;
  const channel = { owns: (s, key) => owned && s === scope && key === "a" };
  const card = {
    proposalId: "first", workspaceId: "workspace", issuingPrincipal: "me",
    tuple: { checkout: { provider: "stripe", environment: "sandbox" }, route: { legs: [{ idempotencyKey: "a" }] } },
    status: "pending", expiresAt: Date.now() + 60000,
  };
  const proposals = () => [card, { ...card, proposalId: "second", status: "approved" }];
  let ticks = 0;
  const run = (next) => waitForCheckoutCard("first", scope, channel, proposals, async () => { ticks++; next(); });
  assert.equal(await run(() => {}), "pending");
  assert.equal(card.status, "pending");
  assert.ok(ticks > 0 && ticks <= 120);
  ticks = 0;
  assert.equal(await run(() => { card.status = "approved"; }), "recheck");
  assert.equal(ticks, 1);
  card.status = "pending";
  assert.equal(await run(() => { card.status = "denied"; }), "closed");
  card.status = "pending";
  assert.equal(await run(() => { owned = false; }), "closed");
  owned = true;
  assert.equal(await run(() => { card.expiresAt = 0; }), "closed");
  card.expiresAt = Date.now() + 60000;
  card.tuple.checkout.environment = "live";
  ticks = 0;
  assert.equal(await run(() => {}), "recheck");
  assert.equal(ticks, 0);
});
