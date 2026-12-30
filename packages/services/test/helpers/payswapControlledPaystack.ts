/**
 * Controlled simulated Paystack sandbox provider for the P8.4 adapter-creator journey.
 *
 * Test support only: zero network, zero credentials, zero real money. Models the documented
 * Paystack Transactions + Refunds state machine (docs/payswap/provider-facts/paystack-write.md):
 * - `hosted-collection-v1` (`collections.create`): initializes a hosted checkout transaction
 *   with a lowercase `[a-z0-9-]` reference in `pending` (unpaid/abandoned) state; idempotent
 *   by idempotency key (duplicate reference never creates a second checkout).
 * - `completeCheckout(reference)`: models the customer paying on Paystack's hosted checkout.
 * - `payment-lookup-v1` (`payment_objects.read`): models Paystack `GET /transaction/verify/{ref}`
 *   and `GET /refund/{id}` — authoritative read-back for both transactions and refunds.
 * - `payment-refund-v1` (`refunds.create`): refunds up to the remaining refundable balance of
 *   a verified settled transaction, updating the provider's own books.
 */

import { payswapFromMinorUnits, type PayswapResolvedTransaction } from "@zcode/shared/payswap";
import type {
  PayswapInstalledServiceAccounts,
  PayswapProfileReadTransport,
  PayswapProfileWriteTransport,
} from "../../src/payswap/index.js";

export interface ControlledPaystackTransaction {
  readonly reference: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly checkoutActionUrl: string;
  paid: boolean;
  settledAt: string | null;
  refundedMinor: bigint;
}

export interface ControlledPaystackRefund {
  readonly refundId: string;
  readonly transactionReference: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly settledAt: string;
}

export function createPayswapControlledPaystack(options?: {
  readonly service?: string;
  readonly accountId?: string;
  readonly now?: () => string;
  readonly maxAmountMinor?: string;
}) {
  const service = options?.service ?? "Paystack Sandbox";
  const accountId = options?.accountId ?? "paystack_merchant_gh_1";
  const now = options?.now ?? (() => "2026-12-30T13:00:00.000Z");
  const maxAmountMinor = options?.maxAmountMinor ?? "500000";

  const transactions = new Map<string, ControlledPaystackTransaction>();
  const refunds = new Map<string, ControlledPaystackRefund>();
  const byCreateKey = new Map<string, string>();
  const byRefundKey = new Map<string, string>();

  let txSeq = 0;
  let refundSeq = 0;
  const counts = { reads: 0, creates: 0, refunds: 0 };

  const accounts: PayswapInstalledServiceAccounts = {
    service,
    simulated: true,
    verify: async () => ({
      kind: "verified",
      providerAccountId: accountId,
      currencies: ["GHS"],
      country: "GH",
      maxAmountMinor,
    }),
  };

  const readTransport: PayswapProfileReadTransport = {
    service,
    profile: "payment-lookup-v1",
    simulated: true,
    read: async ({ inputs }) => {
      counts.reads += 1;
      const ref = inputs.paymentReference ?? "";
      const tx = transactions.get(ref);
      if (tx) {
        return {
          reference: tx.reference,
          status: tx.paid ? "settled" : "pending",
          amountMinor: tx.amountMinor,
          currency: tx.currency,
          ...(tx.settledAt ? { settledAt: tx.settledAt } : {}),
        };
      }
      const refund = refunds.get(ref);
      if (refund) {
        return {
          reference: refund.refundId,
          status: "settled",
          amountMinor: refund.amountMinor,
          currency: refund.currency,
          settledAt: refund.settledAt,
        };
      }
      return { reference: ref, status: "no-record" };
    },
  };

  const createTransport: PayswapProfileWriteTransport = {
    service,
    profile: "hosted-collection-v1",
    simulated: true,
    write: async ({ inputs, idempotencyKey }) => {
      const existingRef = byCreateKey.get(idempotencyKey);
      if (existingRef) {
        const existing = transactions.get(existingRef)!;
        return {
          kind: "created",
          fields: {
            reference: existing.reference,
            status: existing.paid ? "settled" : "pending",
            checkoutActionUrl: existing.checkoutActionUrl,
          },
        };
      }
      counts.creates += 1;
      const reference = `psw-gh-${String(++txSeq).padStart(6, "0")}`;
      const tx: ControlledPaystackTransaction = {
        reference,
        amountMinor: inputs.amountMinor!,
        currency: inputs.currency!,
        checkoutActionUrl: `https://checkout.paystack.com/acc${String(txSeq).padStart(6, "0")}`,
        paid: false,
        settledAt: null,
        refundedMinor: 0n,
      };
      transactions.set(reference, tx);
      byCreateKey.set(idempotencyKey, reference);
      return {
        kind: "created",
        fields: {
          reference: tx.reference,
          status: "pending",
          checkoutActionUrl: tx.checkoutActionUrl,
        },
      };
    },
  };

  const refundTransport: PayswapProfileWriteTransport = {
    service,
    profile: "payment-refund-v1",
    simulated: true,
    write: async ({ inputs, idempotencyKey }) => {
      const replayRefundId = byRefundKey.get(idempotencyKey);
      if (replayRefundId) {
        const existing = refunds.get(replayRefundId)!;
        return {
          kind: "created",
          fields: {
            reference: existing.refundId,
            status: "settled",
            amountMinor: existing.amountMinor,
            currency: existing.currency,
            settledAt: existing.settledAt,
          },
        };
      }
      const tx = transactions.get(inputs.paymentReference ?? "");
      if (!tx || !tx.paid) {
        return {
          kind: "refused",
          code: "TRANSACTION_NOT_SETTLED",
          message: "Paystack transaction has not been verified as paid",
        };
      }
      const requested = BigInt(inputs.amountMinor!);
      const remaining = BigInt(tx.amountMinor) - tx.refundedMinor;
      if (requested > remaining) {
        return {
          kind: "refused",
          code: "REFUND_EXCEEDS_REMAINING",
          message: "Requested refund exceeds remaining refundable amount",
        };
      }
      counts.refunds += 1;
      tx.refundedMinor += requested;
      const refundId = `rf-ps-${String(++refundSeq).padStart(6, "0")}`;
      const refund: ControlledPaystackRefund = {
        refundId,
        transactionReference: tx.reference,
        amountMinor: inputs.amountMinor!,
        currency: inputs.currency!,
        settledAt: now(),
      };
      refunds.set(refundId, refund);
      byRefundKey.set(idempotencyKey, refundId);
      return {
        kind: "created",
        fields: {
          reference: refund.refundId,
          status: "settled",
          amountMinor: refund.amountMinor,
          currency: refund.currency,
          settledAt: refund.settledAt,
        },
      };
    },
  };

  function completeCheckout(reference: string): void {
    const tx = transactions.get(reference);
    if (!tx) throw new Error(`controlled Paystack: unknown transaction '${reference}'`);
    tx.paid = true;
    tx.settledAt = now();
  }

  function resolveTransaction(input: {
    readonly providerObjectId: string;
  }): PayswapResolvedTransaction | null {
    const tx = transactions.get(input.providerObjectId);
    if (!tx) return null;
    const totalMinor = BigInt(tx.amountMinor);
    const remainingMinor = totalMinor - tx.refundedMinor;
    const settled = payswapFromMinorUnits(tx.amountMinor, tx.currency);
    const refunded = payswapFromMinorUnits(tx.refundedMinor.toString(), tx.currency);
    const remaining = payswapFromMinorUnits(
      (remainingMinor > 0n ? remainingMinor : 0n).toString(),
      tx.currency,
    );
    return {
      canonicalKind: "collection",
      providerObjectId: tx.reference,
      owned: true,
      lifecyclePermitsRefund: tx.paid,
      currency: tx.currency,
      ...(settled.ok ? { settledAmount: settled.value } : {}),
      ...(refunded.ok ? { refundedAmount: refunded.value } : {}),
      pendingRefundAmount: "0.00",
      ...(remaining.ok ? { remainingRefundable: remaining.value } : {}),
    };
  }

  return {
    service,
    accountId,
    accounts,
    readTransport,
    writeTransports: [createTransport, refundTransport] as const,
    completeCheckout,
    resolveTransaction,
    getTransaction: (reference: string) => transactions.get(reference) ?? null,
    getRefund: (refundId: string) => refunds.get(refundId) ?? null,
    counts: () => ({ ...counts }),
  };
}
