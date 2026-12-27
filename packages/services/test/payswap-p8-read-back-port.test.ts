import { describe, expect, it } from "vitest";
import {
  createPayswapProviderAdapterRegistry,
  type PayswapProviderAdapter,
  type PayswapProviderReadBackRef,
  type PayswapProviderSubmission,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome as PayswapAdapterReadBackOutcome,
} from "@zcode/shared/payswap";
import {
  createPayswapExecutionEvidenceLedger,
  type PayswapEvidenceAppendInput,
} from "../src/payswap/execution/evidenceLedger.js";
import {
  createPayswapPlannedOperationStore,
  createPayswapProviderLegPort,
} from "../src/payswap/execution/p8ProviderLegPort.js";
import {
  createPayswapProviderReadBackPort,
  PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX,
} from "../src/payswap/execution/p8ReadBackPort.js";
import {
  reconcilePayswapExecution,
  type PayswapExecutionReadBackPort,
  type PayswapReadBackOutcome,
} from "../src/payswap/execution/readBack.js";

const KEY = "idem_0123456789abcdef0123456789abcdef";
const NOW = "2026-12-08T12:00:00.000Z";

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
    beneficiary: null,
    object: null,
    captureMethod: null,
    ...overrides,
  };
}

/** 读回探针 adapter：记录 readBack 入参，返回脚本化的读回结局。 */
function probeAdapter(outcome: PayswapAdapterReadBackOutcome): {
  readonly adapter: PayswapProviderAdapter;
  readonly readBackCalls: PayswapProviderReadBackRef[];
} {
  const readBackCalls: PayswapProviderReadBackRef[] = [];
  const adapter: PayswapProviderAdapter = {
    provider: "stripe",
    supportedOperations: ["transfers.create", "refunds.create", "collections.confirm"],
    async submit(): Promise<PayswapProviderSubmitOutcome> {
      throw new Error("submit must not be called by the read-back bridge");
    },
    async readBack(ref: PayswapProviderReadBackRef): Promise<PayswapAdapterReadBackOutcome> {
      readBackCalls.push(ref);
      return outcome;
    },
  };
  return { adapter, readBackCalls };
}

function registryWith(adapter: PayswapProviderAdapter) {
  const registry = createPayswapProviderAdapterRegistry();
  registry.register(adapter);
  return registry;
}

/** 桥读回只读不写：直接把证据事件推入账本（构造授权链由测试 helper 承担）。 */
function seedSubmittedEvidence(
  ledger: ReturnType<typeof createPayswapExecutionEvidenceLedger>,
  overrides: Partial<Extract<PayswapEvidenceAppendInput, { kind: "leg-outcome" }>> = {},
): void {
  ledger.append({
    kind: "authorization-consumed",
    at: NOW,
    operationId: "stripe:transfers.create:leg_1",
    authorizationId: "auth_1",
    payerPartyKey: "prn_alpha",
  });
  ledger.append({
    kind: "leg-submitted",
    at: NOW,
    operationId: "stripe:transfers.create:leg_1",
    legId: "leg_1",
    idempotencyKey: KEY,
    authorizationId: "auth_1",
    payerPartyKey: "prn_alpha",
    providerOperation: "transfers.create",
    amount: { value: "50.00", currency: "USD" },
  });
  ledger.append({
    kind: "leg-outcome",
    at: NOW,
    operationId: "stripe:transfers.create:leg_1",
    legId: "leg_1",
    idempotencyKey: KEY,
    authorizationId: "auth_1",
    outcome: "submitted",
    providerRef: "tr_123",
    ...overrides,
  });
}

describe("P8 §2A — P7 read-back bridge over P8 adapters", () => {
  it("returns typed unknown with zero adapter calls when no plan is registered", async () => {
    const { adapter, readBackCalls } = probeAdapter({ kind: "settled", providerRef: { canonicalKind: "transfer", providerObjectId: "tr_x" }, providerStatus: "succeeded", settledAt: NOW, settledAmount: { value: "50.00", currency: "USD" } });
    const evidence = createPayswapExecutionEvidenceLedger();
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans: createPayswapPlannedOperationStore(),
      evidence,
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(outcome).toEqual({
      kind: "unknown",
      note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}plan_missing_for_leg`,
    });
    // §2A 要求 7：身份无法解析 → unknown，绝不猜、绝不触达 provider。
    expect(readBackCalls).toHaveLength(0);
  });

  it("returns typed unknown when the adapter for the planned provider is absent", async () => {
    const { adapter, readBackCalls } = probeAdapter({ kind: "no-record" });
    const evidence = createPayswapExecutionEvidenceLedger();
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    // 注册表为空：装配漂移（adapter 未注册）在桥上如实暴露。
    const bridge = createPayswapProviderReadBackPort({
      adapters: createPayswapProviderAdapterRegistry(),
      plans,
      evidence,
    });
    void adapter;
    void readBackCalls;
    const outcome = await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(outcome).toEqual({
      kind: "unknown",
      note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}adapter_missing:stripe`,
    });
  });

  it("keeps an automatic Stripe collection unresolved if dispatch and submission disagree", async () => {
    const { adapter, readBackCalls } = probeAdapter({ kind: "unknown", note: "unexpected call" });
    for (const providerObjectId of ["pi_substitution", "cs_other"]) {
      const evidence = createPayswapExecutionEvidenceLedger();
      const plans = createPayswapPlannedOperationStore();
      plans.put(plan({ operation: "collections.create", captureMethod: "automatic" }));
      seedSubmittedEvidence(evidence, { providerRef: "cs_original" });
      plans.recordDispatch(KEY, {
        providerRef: { canonicalKind: "collection", providerObjectId }, providerStatus: "open", acknowledgedAt: NOW,
      });
      const bridge = createPayswapProviderReadBackPort({ adapters: registryWith(adapter), plans, evidence });
      expect(await bridge.readBackLeg({ idempotencyKey: KEY })).toMatchObject({
        kind: "unknown", note: "p8_readback:checkout_reference_conflict",
      });
      expect(readBackCalls).toHaveLength(0);
    }
  });

  it("reads back with the full dispatch ref recorded by the leg port", async () => {
    const { adapter, readBackCalls } = probeAdapter({
      kind: "settled",
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
      providerStatus: "succeeded",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "USD" },
    });
    const evidence = createPayswapExecutionEvidenceLedger();
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    // 通过真实腿端口登记派发事实（完整引用）。
    const legPort = createPayswapProviderLegPort({ adapter, plans });
    void legPort;
    plans.recordDispatch(KEY, {
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" },
      providerStatus: "succeeded",
      acknowledgedAt: NOW,
    });
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans,
      evidence,
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(readBackCalls).toEqual([
      { idempotencyKey: KEY, providerRef: { canonicalKind: "transfer", providerObjectId: "tr_123" } },
    ]);
    expect(outcome).toEqual({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "USD" },
    });
  });

  it("carries the plan's persisted transfer reference into the adapter read-back (2026-12-27 correction)", async () => {
    // Paystack transfer reference 自更正起不可由幂等键重算 —— 桥把随规划入册的
    // providerReference 交给 adapter 读回（提交时实际发送的那个值）。
    const { adapter, readBackCalls } = probeAdapter({ kind: "pending", providerStatus: "pending" });
    const evidence = createPayswapExecutionEvidenceLedger();
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan({ providerReference: "psw-01234567-0123-4123-8123-0123456789ab" }));
    plans.recordDispatch(KEY, {
      providerRef: { canonicalKind: "transfer", providerObjectId: "TRF_1" },
      providerStatus: "pending",
      acknowledgedAt: NOW,
    });
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans,
      evidence,
    });
    await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(readBackCalls).toEqual([
      {
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "transfer", providerObjectId: "TRF_1" },
        providerReference: "psw-01234567-0123-4123-8123-0123456789ab",
      },
    ]);
  });

  it("falls back to the evidence ObjectId + operation-family canonical kind when dispatch was not recorded", async () => {
    const { adapter, readBackCalls } = probeAdapter({ kind: "no-record" });
    const evidence = createPayswapExecutionEvidenceLedger();
    seedSubmittedEvidence(evidence);
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan({ operation: "refunds.create", operationId: "stripe:refunds.create:leg_1", amount: null }));
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans,
      evidence,
    });
    await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(readBackCalls).toEqual([
      { idempotencyKey: KEY, providerRef: { canonicalKind: "refund", providerObjectId: "tr_123" } },
    ]);
  });

  it("derives the confirm/capture read-back target from the plan's own object reference", async () => {
    const { adapter, readBackCalls } = probeAdapter({ kind: "pending", providerStatus: "requires_capture" });
    const evidence = createPayswapExecutionEvidenceLedger();
    seedSubmittedEvidence(evidence);
    const plans = createPayswapPlannedOperationStore();
    plans.put(
      plan({
        operation: "collections.confirm",
        operationId: "stripe:collections.confirm:leg_1",
        amount: null,
        object: { canonicalKind: "collection", providerObjectId: "pi_abc" },
      }),
    );
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans,
      evidence,
    });
    await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(readBackCalls).toEqual([
      { idempotencyKey: KEY, providerRef: { canonicalKind: "collection", providerObjectId: "tr_123" } },
    ]);
  });

  it("calls the adapter without a reference when neither dispatch nor evidence carries one (fail-closed)", async () => {
    const { adapter, readBackCalls } = probeAdapter({
      kind: "unknown",
      note: "no provider object reference and Stripe exposes no idempotency-key lookup",
    });
    const evidence = createPayswapExecutionEvidenceLedger();
    seedSubmittedEvidence(evidence, { providerRef: undefined });
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(adapter),
      plans,
      evidence,
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: KEY });
    // 不猜引用：无引用读回交由 adapter 如实回答（unknown）。
    expect(readBackCalls).toEqual([{ idempotencyKey: KEY }]);
    expect(outcome.kind).toBe("unknown");
  });

  it("maps an adapter throw to typed unknown evidence, never failed/settled", async () => {
    const readBackCalls: PayswapProviderReadBackRef[] = [];
    const throwing: PayswapProviderAdapter = {
      provider: "stripe",
      supportedOperations: ["transfers.create"],
      async submit(): Promise<PayswapProviderSubmitOutcome> {
        throw new Error("not used");
      },
      async readBack(): Promise<PayswapAdapterReadBackOutcome> {
        readBackCalls.push({ idempotencyKey: KEY });
        throw new Error("transport exploded");
      },
    };
    const evidence = createPayswapExecutionEvidenceLedger();
    const plans = createPayswapPlannedOperationStore();
    plans.put(plan());
    const bridge = createPayswapProviderReadBackPort({
      adapters: registryWith(throwing),
      plans,
      evidence,
    });
    const outcome = await bridge.readBackLeg({ idempotencyKey: KEY });
    expect(outcome).toEqual({
      kind: "unknown",
      note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}adapter-threw:transport exploded`,
    });
    void readBackCalls;
  });

  it("maps pending/no-record/failed/unknown provider outcomes onto the P7 vocabulary", async () => {
    const cases: ReadonlyArray<{
      readonly raw: PayswapAdapterReadBackOutcome;
      readonly expected: PayswapReadBackOutcome;
    }> = [
      { raw: { kind: "pending", providerStatus: "in_transit" }, expected: { kind: "pending", note: "in_transit" } },
      { raw: { kind: "no-record" }, expected: { kind: "no-record" } },
      { raw: { kind: "failed", reason: "provider_status:canceled", providerStatus: "canceled" }, expected: { kind: "failed", reason: "provider_status:canceled" } },
      { raw: { kind: "unknown", note: "read-back answered HTTP 503" }, expected: { kind: "unknown", note: "read-back answered HTTP 503" } },
    ];
    for (const { raw, expected } of cases) {
      const { adapter } = probeAdapter(raw);
      const evidence = createPayswapExecutionEvidenceLedger();
      const plans = createPayswapPlannedOperationStore();
      plans.put(plan());
      const bridge = createPayswapProviderReadBackPort({
        adapters: registryWith(adapter),
        plans,
        evidence,
      });
      expect(await bridge.readBackLeg({ idempotencyKey: KEY })).toEqual(expected);
    }
  });
});

describe("P8 §2B — reconciliation closes against amount-checked read-back", () => {
  interface ReconcileFixture {
    readonly evidence: ReturnType<typeof createPayswapExecutionEvidenceLedger>;
    readonly legs: Awaited<ReturnType<typeof reconcilePayswapExecution>>;
  }

  async function reconcileWith(outcome: PayswapReadBackOutcome): Promise<ReconcileFixture> {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedSubmittedEvidence(evidence);
    const port: PayswapExecutionReadBackPort = {
      readBackLeg: async () => outcome,
    };
    const legs = await reconcilePayswapExecution({ evidence, readBack: port, now: NOW });
    return { evidence, legs };
  }

  it("closes as settled without contradiction when the settled amount matches the route leg", async () => {
    const { legs } = await reconcileWith({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "USD" },
    });
    expect(legs.kind).toBe("reconciled");
    if (legs.kind !== "reconciled") return;
    expect(legs.legs).toHaveLength(1);
    expect(legs.legs[0]).toMatchObject({
      legId: "leg_1",
      verdict: "settled",
      contradiction: false,
      localOutcome: "submitted",
    });
  });

  it("never closes a settled claim without the actual settled amount (stays open, not settled)", async () => {
    const { legs } = await reconcileWith({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
    });
    expect(legs.kind).toBe("reconciled");
    if (legs.kind !== "reconciled") return;
    expect(legs.legs[0]).toMatchObject({
      verdict: "indeterminate",
      contradiction: false,
    });
  });

  it("flags a typed contradiction when the provider settled a different amount", async () => {
    const { legs } = await reconcileWith({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
      settledAmount: { value: "45.00", currency: "USD" },
    });
    if (legs.kind !== "reconciled") throw new Error("expected reconciled");
    expect(legs.legs[0]).toMatchObject({
      verdict: "settled",
      contradiction: true,
    });
  });

  it("flags a typed contradiction when the provider settled in a different currency", async () => {
    const { legs } = await reconcileWith({
      kind: "settled",
      providerRef: "tr_123",
      settledAt: NOW,
      settledAmount: { value: "50.00", currency: "CAD" },
    });
    if (legs.kind !== "reconciled") throw new Error("expected reconciled");
    expect(legs.legs[0]).toMatchObject({
      verdict: "settled",
      contradiction: true,
    });
  });

  it("keeps open-pending legs re-reconcilable and contradiction-free", async () => {
    const { legs } = await reconcileWith({ kind: "pending", note: "in_transit" });
    if (legs.kind !== "reconciled") throw new Error("expected reconciled");
    expect(legs.legs[0]).toMatchObject({ verdict: "open-pending", contradiction: false });
  });
});
