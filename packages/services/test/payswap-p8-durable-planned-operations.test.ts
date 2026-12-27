import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
import { createPaystackWriteAdapter } from "../src/payswap/providers/paystack/writeOperations.js";
import { createStripeWriteAdapter } from "../src/payswap/providers/stripe/writeOperations.js";

const NOW = "2026-12-08T12:00:00.000Z";

function plan(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "6.0.0",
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

  /**
   * 2026-12-27 更正（facts paystack-write.md §6 trap 20）：Paystack transfer 的
   * reference 在规划时铸出、随规划入册（put = **首发送前**的持久化点）、重启后逐字
   * 复用 —— 绝不在恢复时另铸新值（新 reference = provider 视为**新**转账 → 双贷）。
   */
  it("a Paystack transfer reference persisted with the plan before the first send is the one used after the store reopens", () => {
    const { store, path } = freshDb();
    const plans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: store as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"],
      now: () => NOW,
    });
    const reference = "psw-01234567-0123-4123-8123-0123456789ab";
    const transfer = plan({
      provider: "paystack",
      connectedAccountId: "conn_paystack_1",
      providerAccountId: "PS_integration_placeholder",
      operationId: "paystack:transfers.create:leg_1",
      providerReference: reference,
    });
    plans.put(transfer);

    // 重启：同一 DB 文件、全新 store 实例 —— 入册的 reference 原样回来。
    const reopened = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    const reopenedPlans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: reopened as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"],
      now: () => NOW,
    });
    expect(reopenedPlans.lookup(transfer.idempotencyKey)?.providerReference).toBe(reference);
    reopened.close();
  });

  it("re-dispatches a reopened Paystack transfer with exactly the reference persisted before the first send", async () => {
    // 端到端 restart 证明（handoff §6）：入册（首发送前）→ 重启 → 腿端口经重开的
    // 存储把**同一个** reference 交给 Paystack 适配层 → 上网请求体逐字携带它。
    const { store, path } = freshDb();
    const plans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: store as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"],
      now: () => NOW,
    });
    const reference = "psw-01234567-0123-4123-8123-0123456789ab";
    const transfer = plan({
      provider: "paystack",
      connectedAccountId: "conn_paystack_1",
      providerAccountId: "PS_integration_placeholder",
      operationId: "paystack:transfers.create:leg_1",
      providerReference: reference,
    });
    plans.put(transfer);

    const reopened = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    const reopenedPlans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: reopened as unknown as Parameters<typeof createPayswapDurablePlannedOperationStoreAdapter>[0]["faces"],
      now: () => NOW,
    });
    const captured: string[] = [];
    const paystack = createPaystackWriteAdapter({
      apiClient: {
        async request(_input: string | URL, init?: { method?: string; body?: string }) {
          const body = JSON.parse(init?.body ?? "{}") as { reference?: string };
          if (init?.method === "POST") captured.push(body.reference ?? "");
          return new Response(
            JSON.stringify({
              status: true,
              message: "Transfer created",
              data: { transfer_code: "TRF_1", status: "pending" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      } as never,
      resolveCredential: async () => ["sk", "test", "fixture", "0".repeat(24)].join("_"),
    });
    const port = createPayswapProviderLegPort({ adapter: paystack, plans: reopenedPlans });
    const outcome = await port.submitLeg({
      legId: transfer.legId,
      idempotencyKey: transfer.idempotencyKey,
      payerPrincipalId: transfer.principalId,
      payeeRef: transfer.beneficiary?.beneficiaryId ?? "",
      providerOperation: transfer.operation,
      amount: transfer.amount ?? { value: "0", currency: "USD" },
      authorizationId: transfer.authorizationId,
      operationId: transfer.operationId,
    });
    expect(outcome).toMatchObject({ kind: "submitted" });
    expect(captured).toEqual([reference]);
    reopened.close();
  });

  it("a transfer reference recorded for one attempt is never reused by another attempt or replaced on re-declare", () => {
    const { store } = freshDb();
    const first = "psw-01234567-0123-4123-8123-0123456789ab";
    // 首见入册。
    expect(
      store.declarePlannedOperation({
        submission: plan({ providerReference: first }),
        fingerprint: "fp-ref-first",
        declaredAt: NOW,
      }),
    ).toEqual({ status: "declared" });
    // 同键、另铸新 reference 的重声明 = 重放拒绝（首见 reference 不被顶掉）。
    expect(
      store.declarePlannedOperation({
        submission: plan({ providerReference: "psw-ffffffff-ffff-4fff-8fff-ffffffffffff" }),
        fingerprint: "fp-ref-fresh",
        declaredAt: NOW,
      }),
    ).toEqual({ status: "refused", code: "plan_replayed" });
    expect(store.lookupPlannedOperation(plan().idempotencyKey)?.submission.providerReference).toBe(first);

    // 另一笔尝试（另一幂等键）铸自己的 reference —— 永不复用第一笔的。
    const secondReference = "psw-ffffffff-ffff-4fff-8fff-ffffffffffff";
    const secondKey = plan({
      idempotencyKey: "idem_other_0123456789abcdef01234567",
      legId: "leg_2",
      providerReference: secondReference,
    });
    expect(
      store.declarePlannedOperation({
        submission: secondKey,
        fingerprint: "fp-ref-second",
        declaredAt: NOW,
      }),
    ).toEqual({ status: "declared" });
    expect(store.lookupPlannedOperation(secondKey.idempotencyKey)?.submission.providerReference).toBe(secondReference);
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

/**
 * P8 Windows TL handoff 2026-12-21 §2A —— **崩溃窗口电池**（真实 Stripe adapter +
 * 模拟 transport + 一次性数据库）。
 *
 * 复现 review 的三个受控故障并在真实装配（durable 规划存储 + 腿端口 + 读回桥）里
 * 验证要求的不变量：已收悉的授权尝试在**可选的动作存储/窗口通知之前**被 durable
 * 绑定到原规划；重启后读回桥按派发事实以 authenticated GET 取回**同一个**
 * Session；全程恰一次 create。单独包住通知的 try/catch 不算修复 —— durable 绑定
 * 必须先于投递。
 */
describe("P8 §2A crash window — the acknowledged Checkout Session survives action/notification/process faults", () => {
  const CS_KEY = "idem_0123456789abcdef0123456789abcdef";

  function checkoutPlan(): PayswapProviderSubmission {
    return plan({
      operation: "collections.create",
      operationId: "stripe:collections.create:leg_1",
      captureMethod: "automatic",
      amount: { value: "25.00", currency: "USD" },
      beneficiary: null,
      providerAccountId: "acct_TestMerchant",
    });
  }

  function checkoutLeg() {
    return {
      legId: "leg_1",
      idempotencyKey: CS_KEY,
      payerPrincipalId: "prn_alpha",
      payeeRef: "acct_TestMerchant",
      providerOperation: "collections.create",
      amount: { value: "25.00", currency: "USD" },
      authorizationId: "auth_1",
      operationId: "stripe:collections.create:leg_1",
    };
  }

  /** 模拟 Stripe transport：恰一次成功的 create；其后全部是 Session GET（open）。 */
  function checkoutTransport() {
    const captured: Array<{ readonly url: string; readonly method: string }> = [];
    const openSession = {
      id: "cs_test_1", object: "checkout.session", mode: "payment", livemode: false,
      metadata: {
        operation_id: "stripe:collections.create:leg_1",
        authorization_id: "auth_1", leg_id: "leg_1", idempotency_key: CS_KEY,
      },
      status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      payment_intent: null, expires_at: 1893456000, currency: "usd", amount_total: 2500,
    };
    const client = {
      async request(input: string | URL, init?: unknown): Promise<Response> {
        const method = ((init ?? {}) as { method?: string }).method ?? "GET";
        captured.push({ url: String(input), method });
        return new Response(JSON.stringify(openSession), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };
    return { client, captured, openSession };
  }

  function stripeAdapter(
    client: unknown,
    options: { readonly sinkThrows?: string },
  ) {
    const adapter = createStripeWriteAdapter({
      apiClient: client as never,
      resolveCredential: async () => ["sk", "test", "fixture", "0".repeat(24)].join("_"),
      timeoutMs: 1000,
      collectionSuccessUrl: "https://return.example.test/complete",
      resolveAccount: (idempotencyKey: string) => ({
        connectedAccountId: "conn_stripe_1",
        providerAccountId: "acct_TestMerchant",
        environment: "sandbox" as const,
        ...(idempotencyKey === CS_KEY
          ? {
              checkout: {
                approvedAmount: checkoutPlan().amount,
                idempotency_key: CS_KEY,
                operation_id: "stripe:collections.create:leg_1",
                leg_id: "leg_1",
                authorization_id: "auth_1",
              },
            }
          : {}),
      }),
      ...(options.sinkThrows === undefined
        ? {}
        : {
            customerActionSink: () => {
              throw new Error(options.sinkThrows);
            },
          }),
    });
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter);
    return { adapter, registry };
  }

  function legPortFor(
    adapter: ReturnType<typeof createStripeWriteAdapter>,
    plans: ReturnType<typeof createPayswapDurablePlannedOperationStoreAdapter>,
    deliverCustomerAction?: () => void,
  ) {
    return createPayswapProviderLegPort({
      adapter,
      plans,
      ...(deliverCustomerAction === undefined ? {} : { deliverCustomerAction: deliverCustomerAction as never }),
    });
  }

  function reopenedStores(path: string) {
    const reopened = trackStore(createPayswapDurableStateStore({ databasePath: path }));
    const reopenedPlans = createPayswapDurablePlannedOperationStoreAdapter({
      faces: reopened,
      now: () => NOW,
    });
    return { reopened, reopenedPlans };
  }

  it("fault: the action insert fails — the outcome stays submitted, the dispatch record commits, and a restart retrieves the same open Session by authenticated GET (one create in total)", async () => {
    const { store, path } = freshDb();
    const plans = createPayswapDurablePlannedOperationStoreAdapter({ faces: store, now: () => NOW });
    const { client, captured } = checkoutTransport();
    // 生产故障形状：adapter 依赖里的 sink 投递半在插入瞬间抛错（durable DB 故障）。
    const { adapter, registry } = stripeAdapter(client, { sinkThrows: "checkout action insert failed" });
    const legPort = legPortFor(adapter, plans, () => {
      throw new Error("checkout action insert failed");
    });
    plans.put(checkoutPlan());
    const legOutcome = await legPort.submitLeg(checkoutLeg());
    // 已收悉结局不被动作故障放大（unknown 会锁死读回并诱发第二次 create）。
    expect(legOutcome).toEqual({ kind: "submitted", providerRef: "cs_test_1" });
    expect(captured.filter((row) => row.method === "POST")).toHaveLength(1);
    expect(plans.dispatch(CS_KEY)).toMatchObject({
      providerRef: { canonicalKind: "collection", providerObjectId: "cs_test_1" },
    });

    // 重启：全新 store 实例 + 读回桥 —— 同一 Session、authenticated GET（带账户头）。
    const { reopened, reopenedPlans } = reopenedStores(path);
    const bridge = createPayswapProviderReadBackPort({
      adapters: registry,
      plans: reopenedPlans,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: CS_KEY });
    expect(outcome).toMatchObject({ kind: "pending", note: "open:unpaid" });
    const gets = captured.filter((row) => row.method === "GET");
    expect(gets).toHaveLength(1);
    expect(gets[0]!.url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_test_1?expand[0]=payment_intent");
    // 全程恰一次 create —— 恢复只读回，绝不重投。
    expect(captured.filter((row) => row.method === "POST")).toHaveLength(1);
    reopened.close();
  });

  it("recovers one acknowledged Session after the writer exits before delivery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-crash-"));
    dirs.push(dir);
    const path = join(dir, "state.sqlite");
    // 在真实派发事务提交后的第一个投递回调直接终止独立进程，不运行 close 或清理逻辑。
    // 子进程只使用合成应答，不读取商户凭据，父进程第一次打开该文件时只能 GET 原会话。
    const root = new URL("../src/payswap/", import.meta.url);
    const writer = `
      import { createPayswapDurableStateStore } from "${new URL("durableState.ts", root).href}";
      import { createPayswapDurablePlannedOperationStoreAdapter } from "${new URL("durableStatePlannedOperations.ts", root).href}";
      import { createPayswapProviderLegPort } from "${new URL("execution/p8ProviderLegPort.ts", root).href}";
      import { createStripeWriteAdapter } from "${new URL("providers/stripe/writeOperations.ts", root).href}";
      const [path, plan, leg, response] = JSON.parse(process.argv[1]);
      const store = createPayswapDurableStateStore({databasePath: path});
      const plans = createPayswapDurablePlannedOperationStoreAdapter({faces: store, now: () => new Date().toISOString()});
      plans.put(plan);
      let creates = 0;
      const adapter = createStripeWriteAdapter({
        apiClient: {request: async (_, init) => {
          if (init.method !== "POST" || ++creates !== 1) process.exit(71);
          return Response.json(response);
        }},
        collectionSuccessUrl: "https://return.example.test/complete",
        resolveCredential: async () => ["sk", "test", "fixture", "0".repeat(24)].join("_"),
      });
      const port = createPayswapProviderLegPort({plans, adapter,
        deliverCustomerAction: () => process.exit(creates === 1 ? 73 : 72)});
      await port.submitLeg(leg);
      process.exit(74);
    `;
    const { client, captured, openSession } = checkoutTransport();
    const args = JSON.stringify([path, checkoutPlan(), checkoutLeg(), openSession]);
    const code = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", writer, args],
      { timeout: 25_000 }).then(() => 0, (error: NodeJS.ErrnoException & { stderr?: string }) => {
        if (Number(error.code) !== 73) throw new Error(error.stderr || error.message);
        return Number(error.code);
      });
    expect(code).toBe(73);
    const { reopenedPlans } = reopenedStores(path);
    const { registry } = stripeAdapter(client, {});
    const bridge = createPayswapProviderReadBackPort({
      adapters: registry, plans: reopenedPlans, evidence: createPayswapExecutionEvidenceLedger(),
    });
    expect(await bridge.readBackLeg({ idempotencyKey: CS_KEY })).toMatchObject({ kind: "pending" });
    expect(captured).toEqual([{ method: "GET",
      url: "https://api.stripe.com/v1/checkout/sessions/cs_test_1?expand[0]=payment_intent" }]);
  }, 30_000);
});
