/**
 * 测试支撑：合法请求工厂 + host 事实 + 全注入的规划面组件（无执行器）。
 *
 * 纪律：fixture 本身必须过 `payswapOperationRequestSchema` —— 否则测的是
 * 一个非法对象，结论无意义。
 */

import { createHash } from "node:crypto";
import {
  createPayswapProviderAdapterRegistry,
  payswapOperationRequestSchema,
  type PayswapCapabilityRecordView,
  type PayswapIdempotencyDerivationInput,
  type PayswapOperationId,
  type PayswapOperationRequest,
  type PayswapProviderAdapter,
  type PayswapProviderAdapterRegistry,
  type PayswapProviderId,
  type PayswapProviderSubmission,
  type PayswapResolvedBeneficiary,
  type PayswapWriteHostContext,
  type PayswapWritePlanningInput,
} from "@zcode/shared/payswap";

export const PRINCIPAL = { principalId: "prn_alpha", workspaceId: "ws_main" } as const;
export const ACCOUNT = {
  connectionId: "conn_stripe_1",
  providerAccountId: "acct_1Sandbox",
  capabilityRevision: 3,
} as const;

/** host 的披露摘要（金额 + 币种 + 费用）—— 审批卡片与重算必须用同一个函数。 */
export function disclosureDigestFor(amount: string, currency: string, fee = "0"): string {
  return createHash("sha256").update(`disclosure:${amount}:${currency}:${fee}`).digest("hex");
}

/**
 * P7-A 派生法则的测试替身：拿**精确的** grant tuple 算 key。
 * 生产实现只存在于 host；测试关心的不是哈希，而是「换一个事实就换一个 key」。
 */
export function deriveIdempotencyKeyFor(input: PayswapIdempotencyDerivationInput): string {
  return createHash("sha256")
    .update(
      [
        input.derivationVersion,
        input.provider,
        input.operation,
        input.intent.intentId,
        input.intent.intentRevision,
        input.intent.routeId,
        input.intent.legId,
        input.intent.factsDigest,
        input.grantId,
        input.grantSequence,
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 40);
}

/** 幂等键派生元组的基座（provider 可被 paystack 侧用例覆写后重算键）。 */
export const BASE_TUPLE: PayswapIdempotencyDerivationInput = {
  provider: "stripe",
  operation: "transfers.create",
  intent: {
    intentId: "int_1",
    intentRevision: 1,
    routeId: "rt_1",
    legId: "leg_1",
    factsDigest: "facts_abc",
  },
  grantId: "grant_1",
  grantSequence: 7,
  derivationVersion: 1,
};

const CONTRACT_IDEMPOTENCY_KEY = deriveIdempotencyKeyFor(BASE_TUPLE);

/** 合法请求（outbound transfer，amount 50.00 USD，fee 1.50 USD）。 */
export function baseRequest(): PayswapOperationRequest {
  return payswapOperationRequestSchema.parse({
    contractVersion: "6.0.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    principal: PRINCIPAL,
    account: ACCOUNT,
    subject: {
      kind: "outbound",
      money: { value: "50.00", currency: "USD" },
      beneficiary: { beneficiaryId: "ben_1", revision: 2 },
    },
    fees: {
      basis: "provider-quoted",
      amount: { value: "1.50", currency: "USD" },
      disclosedAt: "2026-12-08T09:00:00Z",
    },
    intent: BASE_TUPLE.intent,
    authorization: { authorizationId: "auth_1", grantId: "grant_1", grantSequence: 7 },
    approval: { approvalId: "apv_1", cardDigest: disclosureDigestFor("50.00", "USD", "1.50") },
    idempotency: { key: CONTRACT_IDEMPOTENCY_KEY, derivationVersion: 1 },
    requestedAt: "2026-12-08T09:00:01Z",
  });
}

export function requestWith(
  patch: (current: PayswapOperationRequest) => PayswapOperationRequest,
): PayswapOperationRequest {
  return patch(baseRequest());
}

export function capabilityRecord(
  overrides: Partial<PayswapCapabilityRecordView> = {},
): PayswapCapabilityRecordView {
  return {
    providerId: "stripe",
    connectionId: "conn_stripe_1",
    revision: 3,
    operations: [
      { operation: "transfers.create", status: "enabled", restrictions: [] },
      { operation: "collections.create", status: "enabled", restrictions: [] },
      { operation: "payouts.create", status: "enabled", restrictions: [] },
      { operation: "refunds.create", status: "enabled", restrictions: [] },
      { operation: "collections.confirm", status: "enabled", restrictions: [] },
      { operation: "collections.capture", status: "enabled", restrictions: [] },
    ],
    ...overrides,
  };
}

export function beneficiary(overrides: Partial<PayswapResolvedBeneficiary> = {}): PayswapResolvedBeneficiary {
  return {
    beneficiaryId: "ben_1",
    revision: 2,
    verified: true,
    payoutEligible: true,
    destinationKind: "connect_account",
    providerDestinationId: "acct_connected_9",
    country: "US",
    ...overrides,
  };
}

/** host 事实：环境、账户国、能力记录、收款方、费用、审批、attempt 全在这里。 */
export function hostContext(overrides: Partial<PayswapWriteHostContext> = {}): PayswapWriteHostContext {
  return {
    principal: PRINCIPAL,
    account: ACCOUNT,
    environment: "sandbox",
    accountCountry: "US",
    capability: capabilityRecord(),
    beneficiary: beneficiary(),
    fee: { value: "1.50", currency: "USD" },
    approval: { kind: "approved" },
    attempt: 1,
    ...overrides,
  };
}

export interface AdapterOptions {
  /** A built-in id. A namespaced id also needs its release ref on the adapter. */
  readonly provider?: "stripe" | "paypal" | "paystack";
  readonly supported?: readonly PayswapOperationId[];
  readonly submissions?: PayswapProviderSubmission[];
}

export function adapterRegistry(options: AdapterOptions = {}): PayswapProviderAdapterRegistry {
  const adapter: PayswapProviderAdapter = {
    provider: options.provider ?? "stripe",
    supportedOperations: options.supported ?? ["transfers.create", "collections.create"],
    async submit(command) {
      options.submissions?.push(command);
      return {
        kind: "submitted",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
        providerStatus: "pending",
        acknowledgedAt: "2026-12-08T09:00:02Z",
      };
    },
    async readBack() {
      return {
        kind: "settled",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
        providerStatus: "paid",
        settledAt: "2026-12-08T09:00:05Z",
        settledAmount: { value: "50.00", currency: "USD" },
      };
    },
  };
  const registry = createPayswapProviderAdapterRegistry();
  registry.register(adapter);
  return registry;
}

export function planningInput(
  overrides: Partial<PayswapWritePlanningInput> = {},
): PayswapWritePlanningInput {
  return {
    request: baseRequest(),
    host: hostContext(),
    deriveIdempotencyKey: deriveIdempotencyKeyFor,
    computeDisclosureDigest: ({ request, fee }) => {
      const money = request.subject.money;
      if (money === undefined) return disclosureDigestFor("0", "USD", fee?.value ?? "0");
      return disclosureDigestFor(money.value, money.currency, fee?.value ?? "0");
    },
    adapters: adapterRegistry(),
    ...overrides,
  };
}
