// TEST KIT ONLY. No network, live credentials, merchant database or grant access.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { randomUUID } = require("node:crypto");
const validProfile = /^PaySwap-Only-Test-[a-zA-Z0-9]{14}$/;
const service = "Example Pay";
const testRows = new Map([
  ["AC-42", { reference: "AC-42", status: "settled", amountMinor: "50000", currency: "GHS", settledAt: "2026-12-27T10:15:00.000Z" }],
  ["AC-43", { reference: "AC-43", status: "pending", amountMinor: "18000", currency: "GHS" }],
]);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function database(base, create, use) {
  check(typeof base === "string" && path.isAbsolute(base) && /^[AB]$/.test(path.basename(base)) &&
    validProfile.test(path.basename(path.dirname(base))), "An isolated test profile is required");
  const dir = path.join(base, "ExamplePay-Test-Only");
  const file = path.join(dir, "example-pay.sqlite");
  check(create || fs.existsSync(file), "Start the isolated test app on this profile first");
  for (const name of [path.dirname(base), base, dir, file]) {
    if (fs.existsSync(name)) check(!fs.lstatSync(name).isSymbolicLink(), "Refusing a linked profile");
  }
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    if (create) {
      db.exec("CREATE TABLE IF NOT EXISTS example_meta (id INTEGER PRIMARY KEY CHECK(id=1), profile TEXT NOT NULL, " +
        "reads INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, recoveries INTEGER NOT NULL DEFAULT 0, " +
        "settlements INTEGER NOT NULL DEFAULT 0, drop_next INTEGER NOT NULL DEFAULT 0);" +
        "CREATE TABLE IF NOT EXISTS example_collections (reference TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, " +
        "connection TEXT NOT NULL, amount TEXT NOT NULL, expires TEXT NOT NULL, settled TEXT) STRICT;");
      db.prepare("INSERT OR IGNORE INTO example_meta(id,profile) VALUES(1,?)").run(path.basename(base));
    }
    check(db.prepare("SELECT profile FROM example_meta WHERE id=1").get()?.profile === path.basename(base),
      "Wrong example ledger profile");
    const result = use(db);
    db.exec("COMMIT");
    return result;
  } finally {
    // Closing rolls back an incomplete transaction. No in-memory state is authoritative.
    db.close();
  }
}

function receipt(row) {
  return { reference: row.reference, amountMinor: row.amount, currency: "GHS",
    status: row.settled ? "settled" : "pending", ...(row.settled ? { settledAt: row.settled } : {}) };
}

function identity({adapter, account}) {
  check(adapter?.simulated === true && adapter.service === service && account?.mode === "test" &&
    typeof account.connectionId === "string" && account.connectionId.length > 0, "Only a simulated test account is supported");
  return JSON.stringify([adapter.providerId, account.connectionId]);
}

function createDurableExamplePay(base) {
  database(base, true, () => null);
  const query = fn => database(base, false, fn);
  // Simulate an outage for the lost reply until this provider is reopened.
  const unavailable = new Set();
  return {
    transport: {
      service, profile: "payment-lookup-v1", simulated: true,
      async read(request) {
        const connection = identity(request);
        const reference = request.inputs.paymentReference;
        return query(db => {
          db.exec("UPDATE example_meta SET reads=reads+1");
          const row = db.prepare("SELECT * FROM example_collections WHERE connection=? AND reference=?").get(connection, reference);
          if (row) return receipt(row);
          return { ...(testRows.get(reference) || { reference, status: "no-record" }) };
        });
      },
    },
    writeTransport: {
      service, profile: "hosted-collection-v1", simulated: true,
      async write(request) {
        const connection = identity(request);
        const { amountMinor, currency } = request.inputs;
        const key = request.idempotencyKey;
        check(typeof key === "string" && key.length > 0 && key.length <= 256, "Missing request key");
        check(currency === "GHS" && typeof amountMinor === "string" && /^[1-9][0-9]{0,4}$/.test(amountMinor) &&
          Number(amountMinor) <= 50000, "Invalid test payment");
        const outcome = query(db => {
          const previous = db.prepare("SELECT * FROM example_collections WHERE request_key=?").get(key);
          let row = previous;
          if (previous) {
            check(previous.connection === connection && previous.amount === amountMinor, "Conflicting request");
          } else {
            const reference = "col_" + randomUUID().replaceAll("-", "");
            const expires = new Date(Date.now() + 86400000).toISOString();
            db.prepare("INSERT INTO example_collections(reference,request_key,connection,amount,expires) VALUES(?,?,?,?,?)")
              .run(reference, key, connection, amountMinor, expires);
            row = db.prepare("SELECT * FROM example_collections WHERE reference=?").get(reference);
          }
          const lost = !previous && db.prepare("SELECT drop_next FROM example_meta").get().drop_next === 1;
          db.prepare("UPDATE example_meta SET writes=writes+1, drop_next=CASE WHEN ? THEN 0 ELSE drop_next END").run(lost ? 1 : 0);
          return { lost, fields: { reference: row.reference, status: row.settled ? "settled" : "pending",
            checkoutActionUrl: "https://checkout.example.test/" + row.reference, expiresAt: row.expires } };
        });
        // AC-45 fails after COMMIT. Restarting must not lose the charge or create another.
        if (outcome.lost) {
          unavailable.add(key);
          throw new Error("Simulated reply lost after acceptance");
        }
        return { kind: "created", fields: outcome.fields };
      },
      async recoverReference(request) {
        if (unavailable.has(request.idempotencyKey)) return null;
        const connection = identity(request);
        return query(db => {
          db.exec("UPDATE example_meta SET recoveries=recoveries+1");
          return db.prepare("SELECT reference FROM example_collections WHERE connection=? AND request_key=?")
            .get(connection, request.idempotencyKey)?.reference ?? null;
        });
      },
    },
  };
}

function payerCommand(base, args) {
  return database(base, false, db => {
    if (args.length === 1 && args[0] === "list") {
      const counts = db.prepare("SELECT reads,writes,recoveries,settlements,drop_next FROM example_meta").get();
      const payments = db.prepare("SELECT reference,amount,settled,expires FROM example_collections ORDER BY rowid DESC").all()
        .map(row => ({ ...receipt(row), expiresAt: row.expires }));
      return { counts, payments };
    }
    if (args.length === 1 && args[0] === "drop-next") {
      db.exec("UPDATE example_meta SET drop_next=1");
      return { dropNextNewReply: true };
    }
    const [op, reference, amount] = args;
    check(args.length === 3 && op === "pay" && /^col_[0-9a-f]{32}$/.test(reference) &&
      /^(0|[1-9][0-9]{0,2})\.[0-9]{2}$/.test(amount), "Use pay <exact reference> <GHS amount, e.g. 300.00>");
    const row = db.prepare("SELECT * FROM example_collections WHERE reference=?").get(reference);
    check(row && Number(row.amount) === Number(amount.replace(".", "")), "Unknown test reference or incorrect amount");
    if (!row.settled) {
      check(Date.now() < Date.parse(row.expires), "Test checkout expired");
      row.settled = new Date().toISOString();
      db.prepare("UPDATE example_collections SET settled=? WHERE reference=? AND settled IS NULL").run(row.settled, reference);
      db.exec("UPDATE example_meta SET settlements=settlements+1");
    }
    return receipt(row);
  });
}

module.exports = { createDurableExamplePay, payerCommand, validProfile };
