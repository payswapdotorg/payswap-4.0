/**
 * Controlled simulated PayPal sandbox provider for the P8.4 adapter-creator journey.
 *
 * Test support only: zero network, zero credentials, zero real money. Models the documented
 * PayPal Orders v2 + Refunds v2 state machine (docs/payswap/provider-facts/paypal-write.md):
 * - `hosted-collection-v1` (`collections.create`): creates an Order in `CREATED` (pending)
 *   state with a sandbox checkout approval URL; idempotent by idempotency key.
 * - `approveOrder(orderId)`: models the buyer approving the order in PayPal Checkout.
 * - `order-capture-v1` (`collections.confirm`): refuses `ORDER_NOT_APPROVED` until buyer
 *   approval; once approved, captures the order to `COMPLETED` (settled) with exact amount
 *   and timestamp; idempotent by idempotency key.
 * - `payment-refund-v1` (`refunds.create`): refunds up to the remaining refundable balance
 *   of a captured order, updating the provider's own books; idempotent by idempotency key.
 * - `payment-lookup-v1` (`payment_objects.read`): authoritative read-back for both orders
 *   and refunds.
 */

import { payswapFromMinorUnits, type PayswapResolvedTransaction } from "@zcode/shared/payswap";
import type {
  PayswapInstalledServiceAccounts,
  PayswapProfileReadTransport,
  PayswapProfileWriteTransport,
} from "../../src/payswap/index.js";

export interface ControlledPayPalOrder {
  readonly orderId: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly checkoutActionUrl: string;
  buyerApproved: boolean;
  captured: boolean;
  settledAt: string | null;
  refundedMinor: bigint;
}

export interface ControlledPayPalRefund {
  readonly refundId: string;
  readonly orderId: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly settledAt: string;
}

export function createPayswapControlledPayPal(options?: {
  readonly service?: string;
  readonly accountId?: string;
  readonly now?: () => string;
  readonly maxAmountMinor?: string;
}) {
  const service = options?.service ?? "PayPal Sandbox";
  const accountId = options?.accountId ?? "paypal_merchant_sandbox_1";
  const now = options?.now ?? (() => "2026-12-30T12:00:00.000Z");
  const maxAmountMinor = options?.maxAmountMinor ?? "100000";

  const orders = new Map<string, ControlledPayPalOrder>();
  const refunds = new Map<string, ControlledPayPalRefund>();
  const byCreateKey = new Map<string, string>();
  const byCaptureKey = new Map<string, string>();
  const byRefundKey = new Map<string, string>();

  let orderSeq = 0;
  let refundSeq = 0;
  const counts = { reads: 0, creates: 0, captures: 0, refunds: 0 };

  const accounts: PayswapInstalledServiceAccounts = {
    service,
    simulated: true,
    verify: async () => ({
      kind: "verified",
      providerAccountId: accountId,
      currencies: ["USD"],
      country: "US",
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
      const order = orders.get(ref);
      if (order) {
        return {
          reference: order.orderId,
          status: order.captured ? "settled" : "pending",
          amountMinor: order.amountMinor,
          currency: order.currency,
          ...(order.settledAt ? { settledAt: order.settledAt } : {}),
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
      const existingId = byCreateKey.get(idempotencyKey);
      if (existingId) {
        const existing = orders.get(existingId)!;
        return {
          kind: "created",
          fields: {
            reference: existing.orderId,
            status: existing.captured ? "settled" : "pending",
            checkoutActionUrl: existing.checkoutActionUrl,
          },
        };
      }
      counts.creates += 1;
      const orderId = `5O190127PP${String(++orderSeq).padStart(4, "0")}`;
      const order: ControlledPayPalOrder = {
        orderId,
        amountMinor: inputs.amountMinor!,
        currency: inputs.currency!,
        checkoutActionUrl: `https://www.sandbox.paypal.com/checkoutnow?token=${orderId}`,
        buyerApproved: false,
        captured: false,
        settledAt: null,
        refundedMinor: 0n,
      };
      orders.set(orderId, order);
      byCreateKey.set(idempotencyKey, orderId);
      return {
        kind: "created",
        fields: {
          reference: order.orderId,
          status: "pending",
          checkoutActionUrl: order.checkoutActionUrl,
        },
      };
    },
  };

  const captureTransport: PayswapProfileWriteTransport = {
    service,
    profile: "order-capture-v1",
    simulated: true,
    write: async ({ inputs, idempotencyKey }) => {
      const replayOrderId = byCaptureKey.get(idempotencyKey);
      if (replayOrderId) {
        const existing = orders.get(replayOrderId)!;
        return {
          kind: "created",
          fields: {
            reference: existing.orderId,
            status: "settled",
            amountMinor: existing.amountMinor,
            currency: existing.currency,
            settledAt: existing.settledAt!,
          },
        };
      }
      const order = orders.get(inputs.paymentReference ?? "");
      if (!order) {
        return { kind: "refused", code: "ORDER_NOT_FOUND", message: "PayPal order does not exist" };
      }
      if (!order.buyerApproved) {
        return {
          kind: "refused",
          code: "ORDER_NOT_APPROVED",
          message: "Buyer has not approved this PayPal order yet; complete checkout approval before capture",
        };
      }
      if (order.captured) {
        return { kind: "refused", code: "ORDER_ALREADY_CAPTURED", message: "PayPal order was already captured" };
      }
      counts.captures += 1;
      order.captured = true;
      order.settledAt = now();
      byCaptureKey.set(idempotencyKey, order.orderId);
      return {
        kind: "created",
        fields: {
          reference: order.orderId,
          status: "settled",
          amountMinor: order.amountMinor,
          currency: order.currency,
          settledAt: order.settledAt,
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
      const order = orders.get(inputs.paymentReference ?? "");
      if (!order || !order.captured) {
        return { kind: "refused", code: "CAPTURE_NOT_FOUND", message: "No captured PayPal payment found for this reference" };
      }
      const requested = BigInt(inputs.amountMinor!);
      const remaining = BigInt(order.amountMinor) - order.refundedMinor;
      if (requested > remaining) {
        return { kind: "refused", code: "REFUND_EXCEEDS_REMAINING", message: "Requested refund exceeds remaining refundable amount" };
      }
      counts.refunds += 1;
      order.refundedMinor += requested;
      const refundId = `1JU08902PP${String(++refundSeq).padStart(4, "0")}`;
      const refund: ControlledPayPalRefund = {
        refundId,
        orderId: order.orderId,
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

  function approveOrder(orderId: string): void {
    const order = orders.get(orderId);
    if (!order) throw new Error(`controlled PayPal: unknown order '${orderId}'`);
    order.buyerApproved = true;
  }

  function resolveTransaction(input: {
    readonly providerObjectId: string;
  }): PayswapResolvedTransaction | null {
    const order = orders.get(input.providerObjectId);
    if (!order) return null;
    const totalMinor = BigInt(order.amountMinor);
    const remainingMinor = totalMinor - order.refundedMinor;
    const settled = payswapFromMinorUnits(order.amountMinor, order.currency);
    const refunded = payswapFromMinorUnits(order.refundedMinor.toString(), order.currency);
    const remaining = payswapFromMinorUnits(
      (remainingMinor > 0n ? remainingMinor : 0n).toString(),
      order.currency,
    );
    return {
      canonicalKind: "collection",
      providerObjectId: order.orderId,
      owned: true,
      lifecyclePermitsRefund: order.captured,
      currency: order.currency,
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
    writeTransports: [createTransport, captureTransport, refundTransport] as const,
    approveOrder,
    resolveTransaction,
    getOrder: (orderId: string) => orders.get(orderId) ?? null,
    getRefund: (refundId: string) => refunds.get(refundId) ?? null,
    counts: () => ({ ...counts }),
  };
}
