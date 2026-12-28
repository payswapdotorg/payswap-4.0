import { describe, expect, it, vi } from "vitest";
import type {
  PayswapExtensionReleaseRef,
  PayswapProviderAdapter,
  PayswapProviderId,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
} from "@zcode/shared/payswap";
import type { PayswapExecutionLegSubmission } from "../src/payswap/execution/executionPort.js";
import {
  createPayswapPlannedOperationStore,
  createPayswapProviderLegPort,
} from "../src/payswap/execution/p8ProviderLegPort.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";

function plan(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "6.0.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: "conn_stripe_1",
    providerAccountId: "acct_1Sandbox",
    principalId: "prn_alpha",
    legId: "leg_1",
    operationId: "stripe:transfers.create:leg_1",
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: { value: "50.00", currency: "USD" },
    beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "acct_connected_9" },
    object: null,
    captureMethod: null,
    ...overrides,
  };
}

function leg(overrides: Partial<PayswapExecutionLegSubmission> = {}): PayswapExecutionLegSubmission {
  return {
    legId: "leg_1",
    idempotencyKey: KEY,
    payerPrincipalId: "prn_alpha",
    payeeRef: "ben_1",
    providerOperation: "transfers.create",
    amount: { value: "50.00", currency: "USD" },
    authorizationId: "auth_1",
    operationId: "stripe:transfers.create:leg_1",
    ...overrides,
  };
}

function adapter(
  outcome: PayswapProviderSubmitOutcome | (() => Promise<PayswapProviderSubmitOutcome>),
): PayswapProviderAdapter & { calls: PayswapProviderSubmission[] } {
  const calls: PayswapProviderSubmission[] = [];
  return {
    calls,
    provider: "stripe",
    supportedOperations: ["transfers.create"],
    async submit(command) {
      calls.push(command);
      return typeof outcome === "function" ? outcome() : outcome;
    },
    async readBack() {
      return { kind: "no-record" };
    },
  };
}

function portWith(
  adapterImpl: PayswapProviderAdapter & { calls: PayswapProviderSubmission[] },
  stored: PayswapProviderSubmission | null = plan(),
  options: {
    readonly deliverCustomerAction?: (action: unknown) => void | Promise<void>;
    readonly isReleaseRunning?: (release: PayswapExtensionReleaseRef, consentBarrier: number) => boolean;
  } = {},
) {
  const plans = createPayswapPlannedOperationStore();
  if (stored !== null) plans.put(stored);
  return {
    port: createPayswapProviderLegPort({
      adapter: adapterImpl,
      plans,
      ...(options.deliverCustomerAction === undefined
        ? {}
        : { deliverCustomerAction: options.deliverCustomerAction as never }),
      ...(options.isReleaseRunning === undefined ? {} : { isReleaseRunning: options.isReleaseRunning }),
    }),
    plans,
  };
}

const SUBMITTED: PayswapProviderSubmitOutcome = {
  kind: "submitted",
  providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
  providerStatus: "pending",
  acknowledgedAt: "2026-12-08T09:00:02Z",
};

describe("P7 leg port — one execution path, verified handoff", () => {
  it("submits the planned command and reports the provider reference", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    // adapter 收到的是**规划**（带收款方目的地与 canonical 对象），不是腿提交。
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      operation: "transfers.create",
      beneficiary: { providerDestinationId: "acct_connected_9" },
      amount: { value: "50.00", currency: "USD" },
    });
  });

  it("refuses when no approved plan is registered for the key", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake, null);
    const outcome = await port.submitLeg(leg());
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("p8_bridge:plan_missing_for_leg");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses when the route leg is not the leg that was planned", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg({ legId: "leg_other" }));
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("plan_leg_mismatch");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses when the route points at a different operation for the same key", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg({ providerOperation: "payouts.create" }));
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("plan_leg_mismatch");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses when the route amount differs from the approved amount", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg({ amount: { value: "500.00", currency: "USD" } }));
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("plan_amount_mismatch");
    expect(fake.calls).toHaveLength(0);
  });

  it("treats 50.0 and 50.00 as the same approved amount", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg({ amount: { value: "50.0", currency: "USD" } }));
    expect(outcome.kind).toBe("submitted");
  });

  it("refuses a currency mismatch", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg({ amount: { value: "50.00", currency: "EUR" } }));
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("plan_amount_mismatch");
  });

  it("does not compare amounts for operations that carry none", async () => {
    // confirm / 全额退款：规划没有金额，路由腿的金额只是期待值 —— 不参与提交。
    const fake = adapter({
      kind: "submitted",
      providerRef: { canonicalKind: "charge", providerObjectId: "pi_1" },
      providerStatus: "succeeded",
      acknowledgedAt: "2026-12-08T09:00:02Z",
    });
    const { port } = portWith(
      fake,
      plan({
        operation: "collections.confirm",
        operationId: "stripe:collections.confirm:leg_1",
        amount: null,
        beneficiary: null,
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
      }),
    );
    const outcome = await port.submitLeg(
      leg({
        providerOperation: "collections.confirm",
        operationId: "stripe:collections.confirm:leg_1",
        amount: { value: "50.00", currency: "USD" },
      }),
    );
    expect(outcome).toEqual({ kind: "submitted", providerRef: "pi_1" });
    expect(fake.calls).toHaveLength(1);
  });

  it("maps a provider decline to a typed failure, not a settlement", async () => {
    const fake = adapter({ kind: "declined", code: "card_declined", providerStatus: "card_declined" });
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({ kind: "failed", reason: "provider_declined:card_declined" });
  });

  it("treats a throwing adapter as unknown, never failed", async () => {
    const fake = adapter(async () => {
      throw new Error("socket hang up");
    });
    const { port } = portWith(fake);
    const outcome = await port.submitLeg(leg());
    expect(outcome).toMatchObject({ kind: "unknown", note: "socket hang up" });
  });
});

/**
 * P8 Windows TL handoff 2026-12-21 §2A —— 派发收悉（durable 绑定）**先于**可选的
 * 动作投递/通知。缺陷根因：adapter 在 submit 内先写动作 sink 再返回结局，腿端口
 * 之后才登记派发事实 —— sink 故障（插入失败 / 通知抛错 / 进程死亡）把已收悉的
 * provider 引用一起丢掉（结局降级 unknown → 读回无引用 → 收款 Session 永远无法
 * 定位，还可能诱发重放）。法则：派发事实入册 → 动作投递（故障不影响已入册事实，
 * 也绝不改写结局为 unknown）；读回可再提取动作（§2B 恢复半）。
 */
describe("P8 §2A — dispatch record commits before customer-action delivery", () => {
  it("delivers the acknowledged customer action only after the dispatch record commits", async () => {
    const delivered: unknown[] = [];
    const dispatchAtDelivery: Array<unknown> = [];
    const fake = adapter({
      ...SUBMITTED,
      customerAction: {
        kind: "provider_checkout",
        origin: "provider_response",
        provider: "stripe",
        environment: "sandbox",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        destination: { scheme: "https", host: "checkout.stripe.com" },
        operationRef: { idempotencyKey: KEY, operationId: "stripe:transfers.create:leg_1", legId: "leg_1" },
        actionId: "123e4567-e89b-42d3-a456-426614174000",
        instruction: "open_and_authorize",
        createdAt: "2026-12-08T09:00:02Z",
      },
    } as PayswapProviderSubmitOutcome);
    const { port, plans } = portWith(fake, plan(), {
      deliverCustomerAction: (action) => {
        // 投递时派发事实必须**已在册**（durable 绑定先于可选投递 —— 顺序法则）。
        dispatchAtDelivery.push(plans.dispatch(KEY));
        delivered.push(action);
      },
    });
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    expect(delivered).toHaveLength(1);
    expect(dispatchAtDelivery[0]).toMatchObject({ providerRef: { providerObjectId: "tr_1" } });
  });

  it("a throwing sink never degrades the acknowledged outcome — the dispatch record stays and the delivery fault is contained", async () => {
    const fake = adapter({
      ...SUBMITTED,
      customerAction: {
        kind: "provider_checkout",
        origin: "provider_response",
        provider: "stripe",
        environment: "sandbox",
        url: "https://checkout.stripe.com/c/pay/cs_1",
        destination: { scheme: "https", host: "checkout.stripe.com" },
        operationRef: { idempotencyKey: KEY, operationId: "stripe:transfers.create:leg_1", legId: "leg_1" },
        actionId: "123e4567-e89b-42d3-a456-426614174000",
        instruction: "open_and_authorize",
        createdAt: "2026-12-08T09:00:02Z",
      },
    } as PayswapProviderSubmitOutcome);
    const { port, plans } = portWith(fake, plan(), {
      deliverCustomerAction: () => {
        throw new Error("checkout action insert failed");
      },
    });
    const outcome = await port.submitLeg(leg());
    // 结局保持 submitted（provider 已收悉 —— unknown 会锁死读回并诱发重放）。
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    // 派发事实已入册：重启后读回桥据此定位同一对象（authenticated GET）。
    expect(plans.dispatch(KEY)).toMatchObject({ providerRef: { providerObjectId: "tr_1" } });
  });

  it("an outcome without an attached customer action never invokes the delivery half", async () => {
    let called = 0;
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake, plan(), {
      deliverCustomerAction: () => { called += 1; },
    });
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    expect(called).toBe(0);
  });
});

describe("planned operation store", () => {
  it("holds one plan per idempotency key and refuses to overwrite it", () => {
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    expect(() => plans.put(plan({ attempt: 2 }))).toThrow(/already registered/);
    expect(plans.size()).toBe(1);
  });

  it("forgets a plan after a terminal outcome", () => {
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    plans.forget(KEY);
    expect(plans.lookup(KEY)).toBeNull();
    expect(plans.size()).toBe(0);
  });

  it("keeps different keys independent", () => {
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    plans.put(plan({ idempotencyKey: "idem_other", legId: "leg_2" }));
    expect(plans.size()).toBe(2);
  });
});
describe("P8 §2E — adversarial leg-bridge matching refuses with zero provider calls", () => {
  const arms: ReadonlyArray<{
    readonly name: string;
    readonly stored: Partial<PayswapProviderSubmission>;
    readonly presented: Partial<PayswapExecutionLegSubmission>;
    readonly code: string;
  }> = [
    { name: "wrong payer principal", stored: {}, presented: { payerPrincipalId: "prn_other" }, code: "plan_payer_mismatch" },
    { name: "wrong payee (verified recipient)", stored: {}, presented: { payeeRef: "ben_elsewhere" }, code: "plan_destination_mismatch" },
    { name: "wrong operation", stored: {}, presented: { providerOperation: "collections.confirm" }, code: "plan_leg_mismatch" },
    { name: "wrong route leg binding", stored: { route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_other" } }, presented: {}, code: "plan_leg_mismatch" },
    { name: "changed amount", stored: {}, presented: { amount: { value: "49.99", currency: "USD" } }, code: "plan_amount_mismatch" },
    { name: "changed currency", stored: {}, presented: { amount: { value: "50.00", currency: "CAD" } }, code: "plan_amount_mismatch" },
    { name: "foreign idempotency key", stored: {}, presented: { idempotencyKey: "idem_forged_0000000000000000000000" }, code: "plan_missing_for_leg" },
  ];

  for (const arm of arms) {
    it("refuses " + arm.name + " — typed bridge refusal, zero adapter calls", async () => {
      const fake = adapter(SUBMITTED);
      const { port } = portWith(fake, plan(arm.stored));
      const outcome = await port.submitLeg(leg(arm.presented));
      expect(outcome).toEqual({
        kind: "failed",
        reason: expect.stringContaining("p8_bridge:" + arm.code + ":"),
      });
      // 零 provider 调用：错配在任何网络触达之前断（§2E “prove zero provider calls”）。
      expect(fake.calls).toHaveLength(0);
    });
  }

  it("refuses a beneficiary-less plan for a recipient-requiring operation", async () => {
    const fake = adapter(SUBMITTED);
    const { port } = portWith(fake, plan({ beneficiary: null }));
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:plan_destination_mismatch:"),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses when the assembled adapter serves a different provider than the plan", async () => {
    const fake = adapter(SUBMITTED);
    const wrongProvider = { ...fake, provider: "paypal" as const };
    const { port } = portWith(wrongProvider, plan());
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:plan_provider_mismatch:"),
    });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("P8.3 — a write through an installed release is bound to the release it was approved under", () => {
  const PROVIDER = "example-labs.example-pay" as PayswapProviderId;
  const RELEASE: PayswapExtensionReleaseRef = {
    providerId: PROVIDER,
    version: "1.0.0",
    definitionDigest: "a".repeat(64),
    policyRevision: 1,
  };
  const OPERATION = "collections.create";
  const OPERATION_ID = PROVIDER + ":" + OPERATION + ":leg_1";
  const AMOUNT = { value: "25.00", currency: "USD" };

  function installedAdapter(
    outcome: PayswapProviderSubmitOutcome,
    overrides: Partial<PayswapProviderAdapter> = {},
  ): PayswapProviderAdapter & { calls: PayswapProviderSubmission[] } {
    const fake = adapter(outcome);
    return {
      ...fake,
      provider: PROVIDER,
      release: RELEASE,
      supportedOperations: [OPERATION],
      ...overrides,
    };
  }

  function installedPlan(overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
    return plan({
      operation: OPERATION,
      provider: PROVIDER,
      operationId: OPERATION_ID,
      release: RELEASE,
      amount: AMOUNT,
      beneficiary: null,
      ...overrides,
    });
  }

  function installedLeg(overrides: Partial<PayswapExecutionLegSubmission> = {}): PayswapExecutionLegSubmission {
    return leg({ providerOperation: OPERATION, operationId: OPERATION_ID, amount: AMOUNT, ...overrides });
  }

  function runningStore() {
    const asked: PayswapExtensionReleaseRef[] = [];
    const isReleaseRunning = (release: PayswapExtensionReleaseRef): boolean => {
      asked.push(release);
      return true;
    };
    return { asked, isReleaseRunning };
  }

  it("asks the host about the installation too: the plan's barrier is handed over with its release", async () => {
    const fake = installedAdapter(SUBMITTED, { consentBarrier: 7 });
    const asked: [PayswapExtensionReleaseRef, number][] = [];
    const { port } = portWith(fake, installedPlan({ consentBarrier: 7 }), {
      isReleaseRunning: (release, consentBarrier) => {
        asked.push([release, consentBarrier]);
        return true;
      },
    });
    expect(await port.submitLeg(installedLeg())).toEqual({ kind: "submitted", providerRef: "tr_1" });
    expect(asked).toEqual([[RELEASE, 7]]);
    expect(fake.calls[0]).toMatchObject({ release: RELEASE, consentBarrier: 7 });
  });

  it("refuses a plan approved under another installation, whichever side is newer, before the host or the adapter is asked", async () => {
    // The adapter assembled after the removal and reinstall; the plan was approved before it.
    const after = installedAdapter(SUBMITTED, { consentBarrier: 7 });
    const store = runningStore();
    const { port } = portWith(after, installedPlan(), { isReleaseRunning: store.isReleaseRunning });
    expect(await port.submitLeg(installedLeg())).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:installation_changed:"),
    });
    expect(after.calls).toHaveLength(0);
    expect(store.asked).toHaveLength(0);

    // The adapter assembled before the removal; the plan was approved after the reinstall.
    const before = installedAdapter(SUBMITTED);
    const { port: earlier } = portWith(before, installedPlan({ consentBarrier: 7 }), {
      isReleaseRunning: store.isReleaseRunning,
    });
    expect(await earlier.submitLeg(installedLeg())).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:installation_changed:"),
    });
    expect(before.calls).toHaveLength(0);
    expect(store.asked).toHaveLength(0);
  });

  it("refuses when the host says the installation the plan was approved under is gone, though the release is the same", async () => {
    const fake = installedAdapter(SUBMITTED);
    const { port } = portWith(fake, installedPlan(), { isReleaseRunning: () => false });
    expect(await port.submitLeg(installedLeg())).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:release_not_running:"),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("dispatches when the plan carries the release the adapter was compiled from and it is still running", async () => {
    const fake = installedAdapter(SUBMITTED);
    const store = runningStore();
    const { port } = portWith(fake, installedPlan(), { isReleaseRunning: store.isReleaseRunning });
    const outcome = await port.submitLeg(installedLeg());
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    // The adapter is handed the approved plan, release and all.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ provider: PROVIDER, operation: OPERATION, release: RELEASE });
    // The store is asked about the approved release, exactly.
    expect(store.asked).toEqual([RELEASE]);
  });

  it("refuses a plan that carries no release for an installed adapter — nothing is sent", async () => {
    const fake = installedAdapter(SUBMITTED);
    const { release: _omitted, ...withoutRelease } = installedPlan();
    const store = runningStore();
    const { port } = portWith(fake, withoutRelease, { isReleaseRunning: store.isReleaseRunning });
    const outcome = await port.submitLeg(installedLeg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:plan_release_missing:"),
    });
    expect(fake.calls).toHaveLength(0);
    expect(store.asked).toHaveLength(0);
  });

  it.each([
    ["a later version", { version: "1.1.0" }],
    ["another definition", { definitionDigest: "b".repeat(64) }],
    ["another policy revision", { policyRevision: 2 }],
  ])("refuses a plan approved under %s than the adapter was compiled from", async (_name, change) => {
    const fake = installedAdapter(SUBMITTED);
    const store = runningStore();
    const { port } = portWith(fake, installedPlan({ release: { ...RELEASE, ...change } }), {
      isReleaseRunning: store.isReleaseRunning,
    });
    const outcome = await port.submitLeg(installedLeg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:plan_release_mismatch:"),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses an adapter that carries no release for an installed provider", async () => {
    const fake = installedAdapter(SUBMITTED);
    const { release: _omitted, ...withoutRelease } = fake;
    const { port } = portWith(withoutRelease, installedPlan(), { isReleaseRunning: () => true });
    const outcome = await port.submitLeg(installedLeg());
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind !== "failed") return;
    expect(outcome.reason).toContain("p8_bridge:plan_release_mismatch:");
    expect(fake.calls).toHaveLength(0);
  });

  for (const state of ["paused", "updated", "revoked", "removed"]) {
    it("refuses when the approved release has been " + state + " by the time of dispatch — nothing is sent", async () => {
      const fake = installedAdapter(SUBMITTED);
      // The store is asked, and answers for the release as it is now.
      const isReleaseRunning = vi.fn(() => false);
      const { port } = portWith(fake, installedPlan(), { isReleaseRunning });
      const outcome = await port.submitLeg(installedLeg());
      expect(outcome).toEqual({
        kind: "failed",
        reason: expect.stringContaining("p8_bridge:release_not_running:"),
      });
      expect(fake.calls).toHaveLength(0);
      expect(isReleaseRunning).toHaveBeenCalledTimes(1);
    });
  }

  it("refuses when the host assembled no release state for an installed adapter", async () => {
    const fake = installedAdapter(SUBMITTED);
    const { port } = portWith(fake, installedPlan());
    const outcome = await port.submitLeg(installedLeg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:release_not_running:"),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses a plan for a built-in provider that carries a release", async () => {
    const fake = adapter(SUBMITTED);
    const store = runningStore();
    const { port } = portWith(fake, plan({ release: { ...RELEASE, providerId: "stripe" } }), {
      isReleaseRunning: store.isReleaseRunning,
    });
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:plan_release_mismatch:"),
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("never asks about a release for the built-ins", async () => {
    const fake = adapter(SUBMITTED);
    const store = runningStore();
    const { port } = portWith(fake, plan(), { isReleaseRunning: store.isReleaseRunning });
    const outcome = await port.submitLeg(leg());
    expect(outcome).toEqual({ kind: "submitted", providerRef: "tr_1" });
    expect(fake.calls).toHaveLength(1);
    expect(store.asked).toHaveLength(0);
  });
});
