import assert from "node:assert/strict";
import test from "node:test";
import {
  isPaymentRequest, isPaymentContinuation, isPayswapGatewayTool,
  safePaymentReply, projectPaymentHistory, requireFinancialAccess,
} from "../../packages/shared/src/payswap/payment-conversation.ts";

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
