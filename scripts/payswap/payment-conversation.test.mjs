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
    "Crée un lien de paiement de 25 dollars",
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
    "pay here: example.invalid/pay", "https://", "mailto:someone@example.invalid",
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
