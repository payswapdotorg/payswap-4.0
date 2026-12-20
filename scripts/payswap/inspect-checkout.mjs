// Read-only, offline comparison for the Windows USD 25.00 acceptance case.
// No HTTP, credentials, writes, ledger repair or imported settlement decision.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
function check(ok, code) {
  if (!ok) throw new Error(code);
}
function one(rows, code) {
  check(rows.length === 1, code);
  return rows[0];
}
function expectedAmount(amount) {
  return amount?.currency === "USD" && amount.value === "25.00";
}

export function inspectCheckout(db, seq, snapshots) {
  check(Number.isSafeInteger(seq) && seq > 0, "invalid_sequence");
  let previous = "";
  const ledger = db.prepare("SELECT seq, payload, row_digest FROM payswap_evidence ORDER BY seq").all()
    .map((row, index) => {
      previous = hash(previous + "\n" + row.payload);
      check(row.row_digest === previous && row.seq === index + 1, "evidence_chain_invalid");
      const record = JSON.parse(row.payload);
      check(record.seq === row.seq, "sequence_mismatch");
      return record;
    });
  const submitted = ledger[seq - 1];
  check(submitted?.kind === "leg-submitted" && submitted.providerOperation === "collections.create" &&
    expectedAmount(submitted.amount), "wrong_submission");
  const key = submitted.idempotencyKey;
  const rows = ledger.filter((item) => item.idempotencyKey === key);
  const events = (kind) => rows.filter((item) => item.kind === kind);
  one(events("leg-submitted"), "ambiguous_submission");
  const outcome = one(events("leg-outcome"), "ambiguous_outcome");
  const stored = one(db.prepare("SELECT plan_json, plan_digest FROM payswap_planned_operations WHERE idempotency_key=?")
    .all(key), "ambiguous_plan");
  check(hash(stored.plan_json) === stored.plan_digest, "plan_digest_mismatch");
  const plan = JSON.parse(stored.plan_json);
  check(plan.provider === "stripe" && plan.environment === "sandbox" && plan.operation === "collections.create" &&
    plan.captureMethod === "automatic" && expectedAmount(plan.amount), "wrong_plan");
  const dispatch = one(db.prepare("SELECT provider_kind, provider_object_id FROM payswap_operation_dispatch WHERE idempotency_key=?")
    .all(key), "ambiguous_dispatch");
  const id = dispatch.provider_object_id;
  check(dispatch.provider_kind === "collection" && /^cs_test_[A-Za-z0-9_]+$/.test(id) &&
    outcome.providerRef === id && outcome.outcome === "submitted" && outcome.seq > seq, "wrong_session");
  const action = JSON.parse(one(db.prepare("SELECT action_json FROM payswap_customer_actions WHERE idempotency_key=?")
    .all(key), "ambiguous_action").action_json);
  check(action.kind === "provider_checkout" && action.environment === "sandbox" && action.provider === "stripe" &&
    action.operationRef?.operationId === plan.operationId && action.operationRef?.legId === plan.legId &&
    action.operationRef?.idempotencyKey === key, "wrong_action");
  for (const field of ["operationId", "legId", "authorizationId", "idempotencyKey"]) {
    check(typeof plan[field] === "string" && plan[field].length > 0 && submitted[field] === plan[field] &&
      outcome[field] === plan[field], "plan_binding_mismatch");
  }
  const reads = events("read-back");
  const verdicts = events("reconciliation-verdict");
  check(reads.length === 2 && verdicts.length === 2 && rows.every((row) => row.legId === plan.legId) &&
    reads[0].outcome === "pending" && verdicts[0].verdict === "open-pending" &&
    reads[1].outcome === "settled" && reads[1].settledAt && reads[1].providerRef === id &&
    expectedAmount(reads[1].settledAmount) && verdicts[1].verdict === "settled" &&
    verdicts.every((v, i) => v.readBackEventId === reads[i].seq && v.contradiction === false &&
      v.seq > reads[i].seq && reads[i].seq > (i ? verdicts[0].seq : outcome.seq)), "verdict_chain_unverified");
  const expected = { idempotency_key: key, leg_id: plan.legId, authorization_id: plan.authorizationId,
    operation_id: plan.operationId };
  return {
    localChainMatches: true,
    sequences: rows.map((row) => row.seq),
    snapshots: snapshots.map((session) => {
      const sameSession = session?.object === "checkout.session" && session.id === id &&
        session.livemode === false && session.mode === "payment" &&
        session.amount_total === 2500 && session.currency === "usd";
      const fields = {};
      for (const [name, value] of Object.entries(expected)) {
        const actual = session?.metadata?.[name];
        fields[name] = actual === undefined ? "missing" : actual === value ? "match" : "mismatch";
      }
      const matches = sameSession && Object.values(fields).every((result) => result === "match");
      return { sameSession, fields, matches };
    }),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , databasePath, seq, ...files] = process.argv;
  let db;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    db.exec("BEGIN");
    const snapshots = files.map((file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    const report = inspectCheckout(db, Number(seq), snapshots);
    console.log(JSON.stringify(report, null, 2));
    if (!snapshots.length || report.snapshots.some((entry) => !entry.matches)) process.exitCode = 2;
  } catch (error) {
    // Never echo a database path, JSON parse snippet, provider ID or arbitrary exception.
    const code = error instanceof Error && /^[a-z_]{4,40}$/.test(error.message) ? error.message : "unreadable_input";
    console.error(JSON.stringify({ localChainMatches: false, code }));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
