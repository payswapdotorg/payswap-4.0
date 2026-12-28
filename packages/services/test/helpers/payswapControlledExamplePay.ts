/**
 * The controlled non-financial provider for the P8.3 conformance proofs: "Example Pay".
 *
 * Test support only. It is an in-memory ledger with no network, no real account and no
 * money, and it records every request that reaches it, so a battery can prove that a
 * refusal reached no provider. The distributable build registers no synthetic transport;
 * payswap-p8-installed-read.test.ts pins that an installed simulated release then finds
 * nothing to run on.
 */

import type {
  PayswapProfileReadRequest,
  PayswapProfileReadTransport,
} from "../../src/payswap/installedAdapterReader.js";

export const PAYSWAP_CONTROLLED_EXAMPLE_PAY_SERVICE = "Example Pay";

export interface PayswapControlledPayment {
  readonly reference: string;
  readonly status: "settled" | "pending" | "failed";
  readonly amountMinor: string;
  readonly currency: string;
  /** Absent while a payment is pending: a truthful provider omits what it does not know. */
  readonly settledAt?: string;
}

/** Synthetic bookings. AC-42 is the booking the customer journey asks about. */
export const PAYSWAP_CONTROLLED_EXAMPLE_PAY_LEDGER: readonly PayswapControlledPayment[] = [
  {
    reference: "AC-42",
    status: "settled",
    amountMinor: "50000",
    currency: "GHS",
    settledAt: "2026-12-27T10:15:00.000Z",
  },
  { reference: "AC-43", status: "pending", amountMinor: "18000", currency: "GHS" },
];

export interface PayswapControlledExamplePay {
  readonly transport: PayswapProfileReadTransport;
  /** Every request that reached the provider, in order. */
  readonly calls: readonly PayswapProfileReadRequest[];
  /** The next request fails as an outage would. */
  failNext(): void;
  /** The next successful answer also carries these fields, as a careless provider might. */
  leakNext(fields: Readonly<Record<string, unknown>>): void;
}

export function createPayswapControlledExamplePay(
  payments: readonly PayswapControlledPayment[] = PAYSWAP_CONTROLLED_EXAMPLE_PAY_LEDGER,
): PayswapControlledExamplePay {
  const calls: PayswapProfileReadRequest[] = [];
  let outage = false;
  let leak: Readonly<Record<string, unknown>> | null = null;
  return {
    transport: {
      service: PAYSWAP_CONTROLLED_EXAMPLE_PAY_SERVICE,
      profile: "payment-lookup-v1",
      simulated: true,
      async read(request) {
        calls.push(request);
        if (outage) {
          outage = false;
          throw new Error("controlled outage");
        }
        const { paymentReference } = request.inputs;
        const payment = payments.find((candidate) => candidate.reference === paymentReference);
        const answer: Record<string, unknown> = payment
          ? { ...payment }
          : { reference: paymentReference, status: "no-record" };
        if (leak !== null) {
          Object.assign(answer, leak);
          leak = null;
        }
        return answer;
      },
    },
    get calls() {
      return calls;
    },
    failNext() {
      outage = true;
    },
    leakNext(fields) {
      leak = fields;
    },
  };
}
