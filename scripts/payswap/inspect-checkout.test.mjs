import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { inspectCheckout } from "./inspect-checkout.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const key = "sensitive-key";
const id = "cs_test_sensitive";
const link = { legId: "leg-sensitive", idempotencyKey: key };
const identity = { ...link, authorizationId: "auth-sensitive", operationId: "op-sensitive" };
const amount = { value: "25.00", currency: "USD" };
const session = {
  id, object: "checkout.session", mode: "payment", livemode: false, currency: "usd", amount_total: 2500,
  metadata: { leg_id: link.legId, idempotency_key: key, authorization_id: identity.authorizationId, operation_id: identity.operationId },
};

function fixture({ file = ":memory:", edit = () => {} } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE payswap_evidence(seq, payload, row_digest);
    CREATE TABLE payswap_planned_operations(idempotency_key, plan_json, plan_digest);
    CREATE TABLE payswap_operation_dispatch(idempotency_key, provider_kind, provider_object_id);
    CREATE TABLE payswap_customer_actions(idempotency_key, action_json);
  `);
  let prev = "";
  const entries = [
    { ...identity, kind: "leg-submitted", providerOperation: "collections.create", amount },
    { ...identity, kind: "leg-outcome", outcome: "submitted", providerRef: id },
    { kind: "read-back", outcome: "pending" },
    { kind: "reconciliation-verdict", verdict: "open-pending", readBackEventId: 3, contradiction: false },
    { kind: "read-back", outcome: "settled", settledAt: "2026-12-20T18:22:00Z", providerRef: id, settledAmount: amount },
    { kind: "reconciliation-verdict", verdict: "settled", readBackEventId: 5, contradiction: false },
  ];
  const submission = { ...identity, amount, provider: "stripe", environment: "sandbox",
    providerAccountId: "acct_Merchant123", connectedAccountId: "sensitive-connection",
    principalId: "sensitive-owner", workspaceId: "sensitive-workspace",
    operation: "collections.create", captureMethod: "automatic" };
  const action = { kind: "provider_checkout", operationRef: { ...link, operationId: identity.operationId }, provider: "stripe", environment: "sandbox",
    origin: "provider_response", destination: { scheme: "https", host: "checkout.stripe.com" },
    url: "https://checkout.stripe.com/c/pay/" + id, instruction: "open_and_authorize" };
  for (const entry of entries) {
    if (entry.kind === "reconciliation-verdict") entry.localOutcome = "submitted";
  }
  edit(entries, submission, action);
  entries.forEach((event, i) => {
    const payload = JSON.stringify({ ...link, ...event, seq: i + 1 });
    prev = hash(prev + "\n" + payload);
    db.prepare("INSERT INTO payswap_evidence VALUES(?,?,?)").run(i + 1, payload, prev);
  });
  const plan = JSON.stringify(submission);
  db.prepare("INSERT INTO payswap_planned_operations VALUES(?,?,?)").run(key, plan, hash(plan));
  db.prepare("INSERT INTO payswap_operation_dispatch VALUES(?,?,?)").run(key, "collection", id);
  db.prepare("INSERT INTO payswap_customer_actions VALUES(?,?)").run(key, JSON.stringify(action));
  return db;
}

test("compares only the selected Session, with no writes or identifiers in the result", () => {
  const db = fixture();
  db.exec("PRAGMA query_only=ON");
  const report = inspectCheckout(db, 1, [session, { ...session, metadata: {} }, { ...session, id: "pi_other" },
    { ...session, metadata: { ...session.metadata, authorization_id: "other" } }]);
  assert.equal(report.localChainMatches, true);
  assert.deepEqual(report.snapshots.map((row) => row.matches), [true, false, false, false]);
  assert.equal(report.snapshots[1].fields.leg_id, "missing");
  assert.equal(report.snapshots[3].fields.authorization_id, "mismatch");
  assert.doesNotMatch(JSON.stringify(report), /sensitive|pi_other/);
  assert.deepEqual(inspectCheckout(db, 1, []).snapshots, []);
  assert.throws(() => inspectCheckout(db, 2, []));
  db.close();
});

test("rejects contradictory dispatch, altered plans, extra actions and broken evidence", () => {
  for (const sql of [
    "UPDATE payswap_operation_dispatch SET provider_object_id = 'pi_other'",
    "UPDATE payswap_planned_operations SET plan_json = '{}'",
    "INSERT INTO payswap_customer_actions SELECT * FROM payswap_customer_actions",
    "UPDATE payswap_evidence SET payload = '{}' WHERE seq = 3",
  ]) {
    const db = fixture();
    db.exec(sql);
    assert.throws(() => inspectCheckout(db, 1, [session]));
    db.close();
  }
});

const paid = {
  accountId: "acct_Merchant123",
  session: { ...session, status: "complete", payment_status: "paid", payment_intent: "pi_Test123" },
  paymentIntent: { object: "payment_intent", id: "pi_Test123", currency: "usd", amount_received: 2500,
    livemode: false, status: "succeeded", latest_charge: "ch_Test123" },
  charge: { object: "charge", id: "ch_Test123", currency: "usd", amount: 2500, amount_captured: 2500,
    livemode: false, status: "succeeded", payment_intent: "pi_Test123", captured: true, paid: true },
};

// 直接验证命令行退出码、脱敏输出和 SQLite 原字节。测试只使用本地合成记录。
function runPaid({ proof = paid, edit, sql, raw } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "private-checkout-"));
  try {
    const file = join(dir, "sensitive.sqlite");
    const evidence = join(dir, "sensitive.json");
    const db = fixture({ file, edit });
    if (sql) db.exec(sql);
    db.close();
    const before = readFileSync(file);
    writeFileSync(evidence, raw ?? JSON.stringify(proof));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./inspect-checkout.mjs", import.meta.url)),
      "--paid", file, evidence], { encoding: "utf8" });
    assert.equal(result.error, undefined);
    assert.deepEqual(readFileSync(file), before);
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive|cs_test_|pi_Test|ch_Test|acct_|checkout\.stripe|private-checkout-/);
    return { code: result.status, output: result.stdout, error: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a good final snapshot cannot hide a conflicting pending reference or local verdict", () => {
  for (const edit of [
    (events) => { events[2].providerRef = "cs_test_other"; },
    (events) => { events[3].localOutcome = "failed"; },
    (events) => { events[5].localOutcome = "unknown"; },
  ]) {
    const db = fixture({ edit });
    assert.throws(() => inspectCheckout(db, 1, [session]), /verdict_chain_unverified/);
    db.close();
  }
});

test("paid comparison rejects incomplete or inconsistent provider facts without disclosing private data", () => {
  for (const [part, patch] of [
    ["session", { payment_status: "unpaid" }], ["session", { status: "open" }],
    ["session", { metadata: { ...session.metadata, leg_id: "other" } }], ["session", { amount_total: 2400 }],
    ["session", { livemode: true }], ["session", { id: "cs_test_wrong" }],
    ["paymentIntent", { object: "charge" }], ["paymentIntent", { id: "pi_Other" }],
    ["paymentIntent", { amount_received: 2400 }], ["paymentIntent", { latest_charge: null }],
    ["paymentIntent", { livemode: undefined }], ["paymentIntent", { status: "processing" }],
    ["charge", { amount_captured: 2400 }], ["charge", { payment_intent: "pi_Other" }],
    ["charge", { id: "ch_Other" }], ["charge", { captured: false }], ["charge", { paid: false }],
    ["charge", { currency: "eur" }], ["charge", { livemode: true }],
  ]) {
    const proof = { ...paid, [part]: { ...paid[part], ...patch } };
    assert.equal(runPaid({ proof }).code, 2, part + " " + Object.keys(patch)[0]);
  }
  assert.equal(runPaid({ proof: { ...paid, accountId: "acct_Other" } }).code, 2);
  assert.equal(runPaid({ proof: { ...paid, charge: null } }).code, 2);
  assert.equal(runPaid({ raw: '{"sensitive":' }).code, 1);
});

test("paid comparison refuses ambiguous dispatch, scope loss, contradictory or orphaned reads", () => {
  for (const edit of [
    (events) => { events[2].providerRef = "cs_test_foreign"; },
    (events) => { events[3].localOutcome = "failed"; },
    (events) => { events[3].contradiction = true; },
    (events) => { events[5].readBackEventId = 3; },
    (events) => { events[4].settledAmount = { ...amount, value: "24.00" }; },
    (events) => { events.push({ ...events[2] }); },
    (events) => { events.push({ ...events[4] }, { ...events[5], readBackEventId: 7 }); },
    (events) => { events.push({ ...events[2] }, { ...events[3], readBackEventId: 7 }); },
    (events) => { events.pop(); },
    (events) => { events.unshift({ ...events[0] }); },
    (events) => { events.splice(1, 0, { ...events[1] }); },
    (_, plan) => { delete plan.workspaceId; },
    (_, plan) => { delete plan.principalId; },
    (_, plan, action) => { action.url = "https://checkout.stripe.com/c/pay/cs_test_other"; },
    (_, plan, action) => { action.url = "https://checkout.stripe.com/c/pay/%63s_live_other"; },
    (_, plan, action) => { action.url = "https://checkout.stripe.com/c/pay/cs_test_other?session=" + id; },
    (_, plan, action) => { action.url = "https://untrusted.invalid/"; },
  ]) {
    const refusal = runPaid({ edit });
    assert.equal(refusal.code, 1);
    assert.match(refusal.error, /verdict_chain_unverified|ambiguous_submission|ambiguous_outcome|wrong_action|owner_scope_missing/);
  }
  const sql = "INSERT INTO payswap_operation_dispatch SELECT 'another-key', provider_kind, provider_object_id FROM payswap_operation_dispatch";
  const multiple = runPaid({ sql });
  assert.equal(multiple.code, 1);
  assert.match(multiple.error, /ambiguous_dispatch/);
});

test("paid comparison finds the Session after unrelated rows and accepts repeated pending reads", () => {
  const edit = (events) => {
    events.splice(4, 0, { ...events[2] }, { ...events[3], readBackEventId: 5 });
    events.unshift({ kind: "leg-outcome", idempotencyKey: "other", legId: "other" });
    events[4].readBackEventId = 4;
    events[6].readBackEventId = 6;
    events[8].readBackEventId = 8;
  };
  const result = runPaid({ edit });
  assert.equal(result.code, 0, result.error);
  assert.deepEqual(JSON.parse(result.output), {
    localChainMatches: true, providerObjectsMatch: true, pendingReads: 2, settledReads: 1, localDispatches: 1,
  });
  assert.equal(runPaid().code, 0);
  const db = fixture({ edit });
  assert.throws(() => inspectCheckout(db, 2, [session]), /verdict_chain_unverified/);
  db.close();
});
