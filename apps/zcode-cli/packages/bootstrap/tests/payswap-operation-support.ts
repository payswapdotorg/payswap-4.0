/**
 * 测试支撑：合法请求工厂 + 全注入的 authority 组件（fake ports）。
 *
 * 纪律：fixture 本身必须过 `payswapOperationRequestSchema` —— 否则测的是
 * 一个非法对象，结论无意义。
 */

import { createHash } from "node:crypto";
import {
  createPayswapOperationAuthority,
  createPayswapProviderAdapterRegistry,
  payswapOperationRequestSchema,
  type PayswapApprovalVerdict,
  type PayswapCapabilityRecordView,
  type PayswapEvidencePort,
  type PayswapEvidenceRecord,
  type PayswapGrantRecordView,
  type PayswapOperationAuthority,
  type PayswapOperationId,
  type PayswapOperationRequest,
  type PayswapProviderAdapter,
  type PayswapProviderSubmission,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome,
  type PayswapResolvedBeneficiary,
} from "@zcode/shared/payswap";

export const PRINCIPAL = { principalId: "prn_alpha", workspaceId: "ws_main" } as const;
export const ACCOUNT = {
  connectionId: "conn_stripe_1",
  providerAccountId: "acct_1Sandbox",
  capabilityRevision: 3,
} as const;

export function disclosureDigestFor(amount: string, currency: string): string {
  return createHash("sha256").update(`disclosure:${amount}:${currency}`).digest("hex");
}

const CONTRACT_IDEMPOTENCY_KEY = "idem_0123456789abcdef0123456789abcdef";

/** 合法请求（outbound transfer，amount 5000 USD）。 */
export function baseRequest(): PayswapOperationRequest {
  const parsed = payswapOperationRequestSchema.parse({
    contractVersion: "2.0.0",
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
    intent: {
      intentId: "int_1",
      intentRevision: 1,
      routeId: "rt_1",
      legId: "leg_1",
      factsDigest: "facts_abc",
    },
    authorization: { authorizationId: "auth_1", grantId: "grant_1", grantSequence: 7 },
    approval: { approvalId: "apv_1", cardDigest: disclosureDigestFor("50.00", "USD") },
    idempotency: { key: CONTRACT_IDEMPOTENCY_KEY, derivationVersion: 1 },
    requestedAt: "2026-12-08T09:00:01Z",
  });
  return parsed;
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

export function grant(overrides: Partial<PayswapGrantRecordView> = {}): PayswapGrantRecordView {
  return {
    grantId: "grant_1",
    sequence: 7,
    principalId: "prn_alpha",
    workspaceId: "ws_main",
    expiresAt: Date.parse("2026-12-08T10:00:00Z"),
    tuple: { intentId: "int_1", intentRevision: 1, factsDigest: "facts_abc" },
    ...overrides,
  };
}

export interface HarnessOptions {
  readonly capability?: PayswapCapabilityRecordView | null;
  readonly grants?: readonly PayswapGrantRecordView[];
  readonly resolvedBeneficiary?: PayswapResolvedBeneficiary | null;
  readonly approval?: PayswapApprovalVerdict;
  readonly supported?: readonly PayswapOperationId[];
  readonly submit?: (command: PayswapProviderSubmission) => Promise<PayswapProviderSubmitOutcome>;
  readonly readBack?: () => Promise<PayswapReadBackOutcome>;
  readonly rejectEvidence?: boolean;
  /** 允许前 n 次追加成功，之后全部拒绝 —— 用于「提交后取证失败」行。 */
  readonly rejectEvidenceAfter?: number;
}

export interface Harness {
  readonly authority: PayswapOperationAuthority;
  readonly evidence: PayswapEvidencePort & { readonly all: () => readonly (PayswapEvidenceRecord & { seq: number })[] };
  readonly submissions: PayswapProviderSubmission[];
  readonly readBacks: number;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const records: (PayswapEvidenceRecord & { seq: number })[] = [];
  const submissions: PayswapProviderSubmission[] = [];
  const state = { readBacks: 0 };

  const evidence: Harness["evidence"] = {
    append(record) {
      const shouldReject =
        options.rejectEvidence === true ||
        (options.rejectEvidenceAfter !== undefined && records.length >= options.rejectEvidenceAfter);
      if (shouldReject) {
        return { status: "rejected", reason: "ledger-unavailable" };
      }
      const seq = records.length + 1;
      records.push({ ...record, seq });
      return { status: "appended", seq } as const;
    },
    records() {
      return records;
    },
    all() {
      return records;
    },
  };

  const adapter: PayswapProviderAdapter = {
    provider: "stripe",
    supportedOperations: options.supported ?? ["transfers.create", "collections.create"],
    async submit(command) {
      submissions.push(command);
      if (options.submit !== undefined) return options.submit(command);
      return {
        kind: "submitted",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_1" },
        providerStatus: "pending",
        acknowledgedAt: "2026-12-08T09:00:02Z",
      };
    },
    async readBack() {
      state.readBacks += 1;
      if (options.readBack !== undefined) return options.readBack();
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

  const authority = createPayswapOperationAuthority({
    grantLedger: { records: () => options.grants ?? [grant()] },
    capability: { read: () => (options.capability === undefined ? capabilityRecord() : options.capability) },
    recipients: {
      current: () => (options.resolvedBeneficiary === undefined ? beneficiary() : options.resolvedBeneficiary),
    },
    approvals: { verify: () => options.approval ?? { kind: "approved" } },
    adapters: registry,
    evidence,
    now: () => "2026-12-08T09:00:00Z",
    computeDisclosureDigest: ({ request }) => {
      const amount =
        request.subject.kind === "read_scope" ? "0" : (request.subject.money?.value ?? "0");
      const currency =
        request.subject.kind === "read_scope" ? "USD" : (request.subject.money?.currency ?? "USD");
      return disclosureDigestFor(amount, currency);
    },
  });

  return {
    authority,
    evidence,
    submissions,
    get readBacks() {
      return state.readBacks;
    },
  };
}
