import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

function fixture() {
  const db = new DatabaseSync(":memory:");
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
  entries.forEach((event, i) => {
    const payload = JSON.stringify({ ...event, ...link, seq: i + 1 });
    prev = hash(prev + "\n" + payload);
    db.prepare("INSERT INTO payswap_evidence VALUES(?,?,?)").run(i + 1, payload, prev);
  });
  const plan = JSON.stringify({ ...identity, amount, provider: "stripe", environment: "sandbox",
    operation: "collections.create", captureMethod: "automatic" });
  db.prepare("INSERT INTO payswap_planned_operations VALUES(?,?,?)").run(key, plan, hash(plan));
  db.prepare("INSERT INTO payswap_operation_dispatch VALUES(?,?,?)").run(key, "collection", id);
  db.prepare("INSERT INTO payswap_customer_actions VALUES(?,?)").run(key, JSON.stringify({
    kind: "provider_checkout", operationRef: identity, provider: "stripe", environment: "sandbox",
  }));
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
