import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { PayswapCustomerNextAction } from "@zcode/shared/payswap";
import {
  createPayswapDurableStateStore,
  type PayswapDurableStateStore,
} from "../src/payswap/durableState.js";
import {
  migratePayswapDurableStateSchema,
  PAYSWAP_DURABLE_STATE_MIGRATIONS,
} from "../src/payswap/durableStateSchema.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";
const CREATED_AT = "2026-12-27T08:34:28.000Z";

function action(actionId: string): PayswapCustomerNextAction {
  return {
    kind: "provider_checkout",
    origin: "provider_response",
    provider: "stripe",
    environment: "sandbox",
    url: "https://checkout.stripe.com/c/pay/cs_test_abcdefghijk#fid",
    destination: { scheme: "https", host: "checkout.stripe.com" },
    operationRef: { idempotencyKey: KEY, operationId: "stripe:collections.create:leg_1", legId: "leg_1" },
    actionId,
    instruction: "open_and_authorize",
    createdAt: CREATED_AT,
  };
}

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];
function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "payswap-origin-"));
  dirs.push(dir);
  return join(dir, "payswap-state.sqlite");
}
function open(path: string): PayswapDurableStateStore {
  const store = createPayswapDurableStateStore({ databasePath: path });
  stores.push(store);
  return store;
}
afterEach(() => {
  // Windows 文件锁：先关全部连接再删目录（WAL/SHM 句柄不释放则 rmSync EPERM）。
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("customer action — the task that issued the request is stored beside the action", () => {
  it("stores the issuing task beside a closed action record and returns it after reopening", () => {
    const path = freshDb();
    const store = open(path);
    const stored = action("123e4567-e89b-42d3-a456-426614174000");
    expect(store.putCustomerAction({ action: stored, createdAt: CREATED_AT, issuingSessionId: "sess_9" }))
      .toEqual({ status: "recorded", actionId: stored.actionId });
    const [row] = store.listCustomerActions(KEY);
    expect(row?.issuingSessionId).toBe("sess_9");
    // The closed record itself is unchanged: the task lives beside it, never inside it.
    expect(row?.action).toEqual(stored);
    expect(store.lookupCustomerAction(stored.actionId)?.issuingSessionId).toBe("sess_9");
    store.close();
    const reopened = open(path);
    expect(reopened.listCustomerActions(KEY).map((r) => [r.actionId, r.issuingSessionId]))
      .toEqual([[stored.actionId, "sess_9"]]);
    // Only the task id is stored; no conversation content.
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      expect(raw.prepare("SELECT * FROM payswap_customer_action_origins").all())
        .toEqual([{ idempotency_key: KEY, action_id: stored.actionId, session_id: "sess_9", created_at: CREATED_AT }]);
    } finally {
      raw.close();
    }
  });

  it("an action stored without a known issuing task reads back as none", () => {
    const store = open(freshDb());
    const stored = action("123e4567-e89b-42d3-a456-426614174000");
    expect(store.putCustomerAction({ action: stored, createdAt: CREATED_AT }))
      .toEqual({ status: "recorded", actionId: stored.actionId });
    expect(store.listCustomerActions(KEY).map((r) => r.issuingSessionId)).toEqual([null]);
    expect(store.lookupCustomerAction(stored.actionId)?.issuingSessionId).toBeNull();
  });

  it("refuses an issuing task that is not a non-empty string and stores nothing", () => {
    const store = open(freshDb());
    const stored = action("123e4567-e89b-42d3-a456-426614174000");
    for (const bad of ["", 42, { id: "sess_9" }, "x".repeat(300)]) {
      expect(store.putCustomerAction({ action: stored, createdAt: CREATED_AT, issuingSessionId: bad }))
        .toEqual({ status: "refused", code: "customer_action_input_invalid" });
    }
    expect(store.listCustomerActions(KEY)).toEqual([]);
  });

  it("a database last migrated at 0007 upgrades in place: its rows stay and read back as none", () => {
    const path = freshDb();
    const legacy = action("123e4567-e89b-42d3-a456-426614174000");
    const old = new DatabaseSync(path);
    try {
      migratePayswapDurableStateSchema(old, PAYSWAP_DURABLE_STATE_MIGRATIONS.slice(0, 7));
      // Written the way a build before this change wrote it.
      old.prepare(
        "INSERT INTO payswap_customer_actions (idempotency_key, action_id, action_json, created_at)"
          + " VALUES (?, ?, ?, ?)",
      ).run(KEY, legacy.actionId, JSON.stringify(legacy), CREATED_AT);
    } finally {
      old.close();
    }
    const store = open(path);
    const [row] = store.listCustomerActions(KEY);
    expect(row?.action).toEqual(legacy);
    expect(row?.issuingSessionId).toBeNull();
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'payswap_customer%'")
        .all().map((r) => r.name).sort();
      expect(tables).toEqual(["payswap_customer_action_origins", "payswap_customer_actions"]);
      // The action table itself is exactly as 0007 created it.
      expect(raw.prepare("PRAGMA table_info(payswap_customer_actions)").all().map((r) => r.name))
        .toEqual(["idempotency_key", "action_id", "action_json", "created_at"]);
    } finally {
      raw.close();
    }
  });
});
