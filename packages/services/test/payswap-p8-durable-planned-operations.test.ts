import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPayswapProviderAdapterRegistry,
  type PayswapProviderAdapter,
  type PayswapProviderReadBackRef,
  type PayswapProviderSubmission,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome,
} from "@zcode/shared/payswap";
import {
  createPayswapDurableStateStore,
  type PayswapDurableStateStore,
} from "../src/payswap/durableState.js";
import {
  createPayswapDurablePlannedOperationStoreAdapter,
  PayswapPlannedOperationTamperedError,
} from "../src/payswap/durableStatePlannedOperations.js";
import {
  createPayswapPlannedOperationStore as _inMemoryUnused,
  createPayswapProviderLegPort,
} from "../src/payswap/execution/p8ProviderLegPort.js";
import { createPayswapProviderReadBackPort } from "../src/payswap/execution/p8ReadBackPort.js";
import { createPayswapExecutionEvidenceLedger } from "../src/payswap/execution/evidenceLedger.js";

const NOW = "2026-12-08T12:00:00.000Z";

function plan(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "5.2.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: "idem_0123456789abcdef0123456789abcdef",
    attempt: 1,
    connectedAccountId: "conn_stripe_1",
    providerAccountId: "acct_1Sandbox",
    principalId: "prn_alpha",
    workspaceId: "ws_alpha",
    legId: "leg_1",
    operationId: "stripe:transfers.create:leg_1",
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: { value: "50.00", currency: "USD" },
    beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "acct_dest_9" },
    object: null,
    captureMethod: null,
    ...overrides,
  };
}

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];
function freshDb(): { readonly store: PayswapDurableStateStore; readonly path: string } {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8c-"));
  dirs.push(dir);
  const path = join(dir, "payswap-state.sqlite");
  const store = createPayswapDurableStateStore({ databasePath: path });
  stores.push(store);
  return { store, path };
}
function trackStore(store: PayswapDurableStateStore): PayswapDurableStateStore {
  stores.push(store);
  return store;
}
afterEach(() => {
  // Windows 文件锁：先关全部连接再删目录（WAL/SHM 句柄不释放则 rmSync EPERM）。
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P8 §2C — durable planned operations survive restart", () => {
  it("a fresh store instance over the same DB file recovers the approved plan and dispatch reference", () => {
    const { store, path } = freshDb();
    const adapter = store as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"];
    const plans = createPayswapDurablePlannedOperationStoreAdapter({ faces: adapter, now: () => NOW });
    plans.put(plan());
    plans.recordDispatch(plan().idempotencyKey, {
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
      providerStatus: "succeeded",
      acknowledgedAt: NOW,
    });

    // 重启：同一 DB 文件、全新 store 实例（桌面崩溃/重启的生产路径）。
    const reopened = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    const reopenedPlans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: reopened as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"],
      now: () => NOW,
    });
    expect(reopenedPlans.lookup(plan().idempotencyKey)).toEqual(plan());
    expect(reopenedPlans.dispatch(plan().idempotencyKey)).toEqual({
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
      providerStatus: "succeeded",
      acknowledgedAt: NOW,
    });
    expect(reopenedPlans.size()).toBe(1);
    reopened.close();
  });

  it("same key + same fingerprint re-declare is idempotent; a different fingerprint is a typed replay refusal", () => {
    const { store } = freshDb();
    const verdict = store.declarePlannedOperation({
      submission: plan(),
      fingerprint: "fp-alpha",
      declaredAt: NOW,
    });
    expect(verdict).toEqual({ status: "declared" });
    expect(store.declarePlannedOperation({ submission: plan(), fingerprint: "fp-alpha", declaredAt: NOW })).toEqual({
      status: "declared",
    });
    expect(store.declarePlannedOperation({ submission: plan(), fingerprint: "fp-beta", declaredAt: NOW })).toEqual({
      status: "refused",
      code: "plan_replayed",
    });
  });

  it("closeout makes the key look unregistered and refuses a new plan for the same identity", () => {
    const { store } = freshDb();
    store.declarePlannedOperation({ submission: plan(), fingerprint: "fp", declaredAt: NOW });
    expect(store.closePlannedOperation({ idempotencyKey: plan().idempotencyKey, closedAt: NOW })).toEqual({
      status: "closed",
    });
    expect(store.lookupPlannedOperation(plan().idempotencyKey)).toBeNull();
    expect(store.countLivePlannedOperations()).toBe(0);
    expect(store.declarePlannedOperation({ submission: plan(), fingerprint: "fp", declaredAt: NOW })).toEqual({
      status: "refused",
      code: "plan_replayed",
    });
    // 关闭从未规划的键 = 无中生有 → typed 拒绝。
    expect(store.closePlannedOperation({ idempotencyKey: "idem_unknown_00000000000000000000000000", closedAt: NOW })).toEqual({
      status: "refused",
      code: "closeout_input_invalid",
    });
  });

  it("dispatch facts keep the first acknowledgement and refuse unknown keys", () => {
    const { store } = freshDb();
    store.declarePlannedOperation({ submission: plan(), fingerprint: "fp", declaredAt: NOW });
    store.recordPlannedDispatch({
      idempotencyKey: plan().idempotencyKey,
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_first" },
      providerStatus: "succeeded",
      acknowledgedAt: NOW,
    });
    // 同键重复收悉忽略（读回定位永不漂移到第二次响应）。
    store.recordPlannedDispatch({
      idempotencyKey: plan().idempotencyKey,
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_second" },
      providerStatus: "succeeded",
      acknowledgedAt: NOW,
    });
    expect(store.latestPlannedDispatch(plan().idempotencyKey)).toMatchObject({
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_first" },
    });
    expect(
      store.recordPlannedDispatch({
        idempotencyKey: "idem_unknown_00000000000000000000000000",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_x" },
        providerStatus: "succeeded",
        acknowledgedAt: NOW,
      }),
    ).toEqual({ status: "refused", code: "plan_unknown" });
  });

  it("out-of-band tampering of the stored plan fails digest verification (fail-closed, no replay)", () => {
    const { store, path } = freshDb();
    store.declarePlannedOperation({ submission: plan(), fingerprint: "fp", declaredAt: NOW });
    const raw = new DatabaseSync(path);
    raw.exec("BEGIN IMMEDIATE");
    raw
      .prepare("UPDATE payswap_planned_operations SET plan_json = ? WHERE idempotency_key = ?")
      .run(
        JSON.stringify({ ...plan(), amount: { value: "999.00", currency: "USD" } }),
        plan().idempotencyKey,
      );
    raw.exec("COMMIT");
    raw.close();
    expect(() => store.lookupPlannedOperation(plan().idempotencyKey)).toThrowError(
      PayswapPlannedOperationTamperedError,
    );
  });

  it("the reservation port is exclusive across two instances over the same DB and reclaims stale holds", () => {
    const { store, path } = freshDb();
    const t0 = 1_000_000;
    expect(store.claimOperationReservation({ idempotencyKey: "k1", fingerprint: "fp", at: t0 })).toEqual({
      status: "claimed",
    });
    expect(store.claimOperationReservation({ idempotencyKey: "k1", fingerprint: "fp", at: t0 + 1 })).toEqual({
      status: "held",
      since: t0,
    });
    // 并发互斥跨实例成立（同库文件、第二实例）。
    const second = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    expect(second.claimOperationReservation({ idempotencyKey: "k1", fingerprint: "fp", at: t0 + 2 })).toEqual({
      status: "held",
      since: t0,
    });
    // 陈旧租约 = 持有者崩溃 → 同键重新占用。
    expect(second.claimOperationReservation({ idempotencyKey: "k1", fingerprint: "fp", at: t0 + 11 * 60_000 })).toEqual({
      status: "reclaimed_stale",
      previousSince: t0,
    });
    expect(second.listOperationReservationHoldings().get("k1")).toBe(t0 + 11 * 60_000);
    // 释放后可再占用。
    second.releaseOperationReservation("k1");
    expect(second.claimOperationReservation({ idempotencyKey: "k1", fingerprint: "fp", at: t0 + 12 * 60_000 })).toEqual({
      status: "claimed",
    });
    expect(second.listOperationReservationHoldings().has("k1")).toBe(true);
    second.close();
  });
});

describe("P8 §2C — leg port and read-back bridge over the durable store", () => {
  it("dispatch records flow through the leg port and a restarted store still answers read-back with the full ref", async () => {
    const { store, path } = freshDb();
    const plans = createPayswapDurablePlannedOperationStoreAdapter({ faces: store, now: () => NOW });

    const readBackOutcomes: PayswapReadBackOutcome[] = [];
    const readBackCalls: PayswapProviderReadBackRef[] = [];
    const adapter: PayswapProviderAdapter = {
      provider: "stripe",
      supportedOperations: ["transfers.create"],
      async submit(): Promise<PayswapProviderSubmitOutcome> {
        return {
          kind: "submitted",
          providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
          providerStatus: "succeeded",
          acknowledgedAt: NOW,
        };
      },
      async readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome> {
        readBackCalls.push(ref);
        return readBackOutcomes.shift() ?? { kind: "no-record" };
      },
    };
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter);
    const legPort = createPayswapProviderLegPort({ adapter, plans });

    plans.put(plan());
    const legOutcome = await legPort.submitLeg({
      legId: "leg_1",
      idempotencyKey: plan().idempotencyKey,
      payerPrincipalId: "prn_alpha",
      payeeRef: "ben_1",
      providerOperation: "transfers.create",
      amount: { value: "50.00", currency: "USD" },
      authorizationId: "auth_1",
      operationId: "stripe:transfers.create:leg_1",
    });
    expect(legOutcome).toEqual({ kind: "submitted", providerRef: "tr_123" });

    // 重启：全新 store 实例 + 读回桥 —— 完整 providerRef 仍在。
    const reopened = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    const reopenedPlans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: reopened,
      now: () => NOW,
    });
    const bridge = createPayswapProviderReadBackPort({
      adapters: registry,
      plans: reopenedPlans,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    readBackOutcomes.push({
      kind: "settled",
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
      providerStatus: "succeeded",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "USD" },
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: plan().idempotencyKey });
    expect(readBackCalls).toEqual([
      { idempotencyKey: plan().idempotencyKey, providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" } },
    ]);
    expect(outcome).toEqual({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "USD" },
    });
    reopened.close();
  });

  it("the adapter's put refusal (replayed plan) surfaces as the store's typed throw", () => {
    const { store } = freshDb();
    const plans = createPayswapDurablePlannedOperationStoreAdapter({ faces: store, now: () => NOW });
    plans.put(plan());
    // 同键不同载荷（金额变了）= 重放 → throw（与内存参考实现的异常面一致）。
    expect(() => plans.put(plan({ amount: { value: "51.00", currency: "USD" } }))).toThrowError(
      /p8_planned_operation:plan_replayed/,
    );
    void _inMemoryUnused;
  });
});
