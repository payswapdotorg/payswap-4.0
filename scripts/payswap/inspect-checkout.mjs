// Read-only, offline comparison for the Windows USD 25.00 acceptance case.
// No HTTP, credentials, writes, ledger repair or imported settlement decision.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
class InspectionError extends Error {}

function check(ok, code) {
  if (!ok) throw new InspectionError(code);
}
function one(rows, code) {
  check(rows.length === 1, code);
  return rows[0];
}
function expectedAmount(amount) {
  return amount?.currency === "USD" && amount.value === "25.00";
}

function inspectLocal(db, selection) {
  let previous = "";
  const ledger = db.prepare("SELECT seq, payload, row_digest FROM payswap_evidence ORDER BY seq").all()
    .map((row, index) => {
      previous = hash(previous + "\n" + row.payload);
      check(row.row_digest === previous && row.seq === index + 1, "evidence_chain_invalid");
      const record = JSON.parse(row.payload);
      check(record.seq === row.seq, "sequence_mismatch");
      return record;
    });
  // 新验收由独立 Session 锚定，不能复用历史序号或猜测最新一笔。
  const paid = selection.sessionId !== undefined;
  let submitted;
  if (paid) {
    const dispatches = db.prepare("SELECT idempotency_key FROM payswap_operation_dispatch WHERE provider_object_id=?")
      .all(selection.sessionId);
    check(dispatches.length > 0, "session_not_found");
    const selected = one(dispatches, "ambiguous_dispatch");
    submitted = one(ledger.filter((entry) => entry.kind === "leg-submitted" &&
      entry.idempotencyKey === selected.idempotency_key), "ambiguous_submission");
  } else {
    check(Number.isSafeInteger(selection.seq) && selection.seq > 0, "invalid_sequence");
    submitted = ledger[selection.seq - 1];
  }
  check(submitted?.kind === "leg-submitted" && submitted.providerOperation === "collections.create" &&
    expectedAmount(submitted.amount), "wrong_submission");
  const key = submitted.idempotencyKey;
  check(typeof key === "string" && key.length > 0, "wrong_submission");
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
    outcome.providerRef === id && outcome.outcome === "submitted" && outcome.seq > submitted.seq, "wrong_session");
  const action = JSON.parse(one(db.prepare("SELECT action_json FROM payswap_customer_actions WHERE idempotency_key=?")
    .all(key), "ambiguous_action").action_json);
  check(action.kind === "provider_checkout" && action.environment === "sandbox" && action.provider === "stripe" &&
    action.operationRef?.operationId === plan.operationId && action.operationRef?.legId === plan.legId &&
    action.operationRef?.idempotencyKey === key, "wrong_action");
  for (const field of ["operationId", "legId", "authorizationId", "idempotencyKey"]) {
    check(typeof plan[field] === "string" && plan[field].length > 0 && submitted[field] === plan[field] &&
      outcome[field] === plan[field], "plan_binding_mismatch");
  }
  if (paid) {
    check(["connectedAccountId", "principalId", "workspaceId", "providerAccountId"].every((field) =>
      typeof plan[field] === "string" && plan[field].trim().length > 0), "owner_scope_missing");
    let url;
    let path;
    try {
      url = new URL(action.url);
      path = decodeURIComponent(url.pathname);
    } catch {
      throw new InspectionError("wrong_action");
    }
    // 与桌面一致，允许表不能替代已派发 Session，查询参数也不能消除路径中的冲突。
    check(!path.split("/").some((part) => /^cs_(test|live)_/.test(part) && part !== id), "wrong_action");
    check(action.origin === "provider_response" && action.instruction === "open_and_authorize" &&
      url.protocol === "https:" && url.host === "checkout.stripe.com" && !url.username && !url.password &&
      action.destination?.scheme === "https" && action.destination.host === url.host, "wrong_action");
  }
  // 同键重查会生成多组 pending。每条必须有按序配对的裁决，最终成功不能覆盖先前矛盾。
  const pairs = (rows.length - 2) / 2;
  const valid = (ok) => check(ok, "verdict_chain_unverified");
  valid(rows[0] === submitted && rows[1] === outcome && Number.isInteger(pairs) &&
    (paid ? pairs >= 2 : pairs === 2) && rows.every((row) => row.legId === plan.legId));
  for (let i = 0; i < pairs; i++) {
    const read = rows[2 + 2 * i];
    const verdict = rows[3 + 2 * i];
    valid(read.kind === "read-back" && verdict.kind === "reconciliation-verdict" &&
      verdict.readBackEventId === read.seq && verdict.contradiction === false &&
      verdict.localOutcome === "submitted");
    if (i < pairs - 1) {
      valid(read.outcome === "pending" && verdict.verdict === "open-pending" &&
        (read.providerRef === undefined || read.providerRef === id) &&
        read.settledAmount === undefined && read.settledAt === undefined);
    } else {
      valid(read.outcome === "settled" && read.providerRef === id && expectedAmount(read.settledAmount) &&
        typeof read.settledAt === "string" && Number.isFinite(Date.parse(read.settledAt)) &&
        verdict.verdict === "settled");
    }
  }
  return { plan, id, rows, pendingReads: pairs - 1 };
}

function compareSession({ plan, id }, session) {
  const key = plan.idempotencyKey;
  const expected = { idempotency_key: key, leg_id: plan.legId, authorization_id: plan.authorizationId,
    operation_id: plan.operationId };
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
}

export function inspectCheckout(db, seq, snapshots) {
  const local = inspectLocal(db, { seq });
  return {
    localChainMatches: true,
    sequences: local.rows.map((row) => row.seq),
    snapshots: snapshots.map((session) => compareSession(local, session)),
  };
}

// 此处仅离线对照本地证据和独立快照，绝不生成新的支付裁决或触发 provider 调用。
function inspectPaid(db, proof) {
  const { accountId, session, paymentIntent: intent, charge } = proof ?? {};
  const matches = (ok) => check(ok, "provider_evidence_mismatch");
  matches(typeof session?.id === "string" && /^cs_test_[A-Za-z0-9_]+$/.test(session.id));
  const local = inspectLocal(db, { sessionId: session.id });
  matches(accountId === local.plan.providerAccountId && compareSession(local, session).matches &&
    session.status === "complete" && session.payment_status === "paid");
  matches(typeof session.payment_intent === "string" && /^pi_[A-Za-z0-9]+$/.test(session.payment_intent) &&
    intent?.object === "payment_intent" && intent.id === session.payment_intent && intent.livemode === false &&
    intent.status === "succeeded" && intent.currency === "usd" && intent.amount_received === 2500 &&
    (intent.amount === undefined || intent.amount === 2500));
  matches(typeof intent.latest_charge === "string" && /^ch_[A-Za-z0-9]+$/.test(intent.latest_charge) &&
    charge?.object === "charge" && charge.id === intent.latest_charge && charge.payment_intent === intent.id &&
    charge.livemode === false && charge.currency === "usd" && charge.status === "succeeded" &&
    charge.paid === true && charge.captured === true && charge.amount === 2500 && charge.amount_captured === 2500);
  return {
    localChainMatches: true, providerObjectsMatch: true,
    pendingReads: local.pendingReads, settledReads: 1, localDispatches: 1,
  };
}

function readSnapshot(file) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const paid = process.argv[2] === "--paid";
  const [databasePath, value, ...files] = process.argv.slice(paid ? 3 : 2);
  let db;
  try {
    check(databasePath && value && (!paid || files.length === 0), "invalid_arguments");
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    db.exec("BEGIN");
    const report = paid
      ? inspectPaid(db, readSnapshot(value))
      : inspectCheckout(db, Number(value), files.map(readSnapshot));
    console.log(JSON.stringify(report, null, 2));
    if (!paid && (!files.length || report.snapshots.some((entry) => !entry.matches))) process.exitCode = 2;
  } catch (error) {
    // 仅输出内部固定错误码，不能回显 SQLite 的错误文本、快照片段或路径。
    const code = error instanceof InspectionError ? error.message : "unreadable_input";
    const mismatch = code === "provider_evidence_mismatch" || code === "session_not_found";
    console.error(JSON.stringify(mismatch ? { providerObjectsMatch: false, code } : { localChainMatches: false, code }));
    process.exitCode = mismatch ? 2 : 1;
  } finally {
    db?.close();
  }
}
