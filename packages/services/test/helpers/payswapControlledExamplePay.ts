/**
 * The controlled non-financial provider for the P8.3 conformance proofs: "Example Pay".
 *
 * Test support only. It is an in-memory ledger with no network, no real account and no
 * money, and it records every request that reaches it, so a battery can prove that a
 * refusal reached no provider. The distributable build registers no synthetic transport;
 * payswap-p8-installed-read.test.ts pins that an installed simulated release then finds
 * nothing to run on.
 *
 * It serves the catalogue's two profiles: `payment-lookup-v1` over the bookings below,
 * and `hosted-collection-v1`, which creates a collection that the same lookup then reads.
 */

import type {
  PayswapProfileReadRequest,
  PayswapProfileReadTransport,
} from "../../src/payswap/installedAdapterReader.js";
import type {
  PayswapProfileWriteRequest,
  PayswapProfileWriteTransport,
} from "../../src/payswap/installedWriteAdapter.js";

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

/** A collection this provider created through `hosted-collection-v1`. */
export interface PayswapControlledCollection extends PayswapControlledPayment {
  readonly checkoutActionUrl: string;
  readonly expiresAt?: string;
}

export const PAYSWAP_CONTROLLED_CHECKOUT_EXPIRY = "2027-01-15T12:30:00.000Z";

export interface PayswapControlledExamplePay {
  readonly transport: PayswapProfileReadTransport;
  /** The hosted-collection write leg. */
  readonly writeTransport: PayswapProfileWriteTransport;
  /** Every read that reached the provider, in order. */
  readonly calls: readonly PayswapProfileReadRequest[];
  /** Every write that reached the provider, in order. */
  readonly writeCalls: readonly PayswapProfileWriteRequest[];
  /** Every collection the provider created, by reference. */
  readonly collections: ReadonlyMap<string, PayswapControlledCollection>;
  /** The next read fails as an outage would. */
  failNext(): void;
  /** The next successful read also carries these fields, as a careless provider might. */
  leakNext(fields: Readonly<Record<string, unknown>>): void;
  /** The next write fails as an outage would: the provider's answer never arrives. */
  failNextWrite(): void;
  /** The next write is refused and creates nothing. */
  refuseNextWrite(code: string): void;
  /** The next created collection's answer carries these fields instead, as a careless provider might. */
  answerNextWrite(fields: Readonly<Record<string, unknown>>): void;
  /** A created collection settles, as the provider's word that a lookup then reports. */
  settle(reference: string, settledAt: string): void;
  /** A created collection fails, as the provider's word that a lookup then reports. */
  fail(reference: string): void;
}

export function createPayswapControlledExamplePay(
  payments: readonly PayswapControlledPayment[] = PAYSWAP_CONTROLLED_EXAMPLE_PAY_LEDGER,
  /** What the provider created before a restart, in the order it created it. Reading its ledger never replays a write. */
  restored: readonly { readonly key: string; readonly collection: PayswapControlledCollection }[] = [],
): PayswapControlledExamplePay {
  const calls: PayswapProfileReadRequest[] = [];
  const writeCalls: PayswapProfileWriteRequest[] = [];
  const records = new Map<string, PayswapControlledPayment>(
    payments.map((payment) => [payment.reference, payment] as const),
  );
  const collections = new Map<string, PayswapControlledCollection>();
  const byKey = new Map<string, string>();
  let outage = false;
  let leak: Readonly<Record<string, unknown>> | null = null;
  let writeOutage = false;
  let writeRefusal: string | null = null;
  let writeAnswer: Readonly<Record<string, unknown>> | null = null;
  let created = 0;
  for (const { key, collection } of restored) {
    if (collection.reference !== "col_controlled_" + ++created || byKey.has(key)) {
      throw new Error("the controlled provider's journal is not in the order it was written");
    }
    collections.set(collection.reference, collection);
    records.set(collection.reference, collection);
    byKey.set(key, collection.reference);
  }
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
        if (paymentReference === undefined) throw new Error("a lookup needs a reference");
        const payment = records.get(paymentReference);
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
    writeTransport: {
      service: PAYSWAP_CONTROLLED_EXAMPLE_PAY_SERVICE,
      profile: "hosted-collection-v1",
      simulated: true,
      async write(request) {
        writeCalls.push(request);
        if (writeOutage) {
          writeOutage = false;
          throw new Error("controlled write outage");
        }
        if (writeRefusal !== null) {
          const code = writeRefusal;
          writeRefusal = null;
          return { kind: "refused", code, providerStatus: "refused" };
        }
        // As a provider honours an idempotency key: the same key names the same collection.
        const existing = byKey.get(request.idempotencyKey);
        const reference = existing ?? `col_controlled_${++created}`;
        if (existing === undefined) {
          const collection: PayswapControlledCollection = {
            reference,
            status: "pending",
            amountMinor: request.inputs.amountMinor ?? "",
            currency: request.inputs.currency ?? "",
            checkoutActionUrl: `https://checkout.example.test/${reference}`,
            expiresAt: PAYSWAP_CONTROLLED_CHECKOUT_EXPIRY,
          };
          collections.set(reference, collection);
          byKey.set(request.idempotencyKey, reference);
          records.set(reference, collection);
        }
        const collection = collections.get(reference)!;
        const answer: Record<string, unknown> = {
          reference,
          status: collection.status,
          checkoutActionUrl: collection.checkoutActionUrl,
          ...(collection.expiresAt === undefined ? {} : { expiresAt: collection.expiresAt }),
        };
        if (writeAnswer !== null) {
          Object.assign(answer, writeAnswer);
          writeAnswer = null;
        }
        return { kind: "created", fields: answer };
      },
    },
    get calls() {
      return calls;
    },
    get writeCalls() {
      return writeCalls;
    },
    get collections() {
      return collections;
    },
    failNext() {
      outage = true;
    },
    leakNext(fields) {
      leak = fields;
    },
    failNextWrite() {
      writeOutage = true;
    },
    refuseNextWrite(code) {
      writeRefusal = code;
    },
    answerNextWrite(fields) {
      writeAnswer = fields;
    },
    settle(reference, settledAt) {
      const collection = collections.get(reference);
      if (collection === undefined) return;
      const settled = { ...collection, status: "settled" as const, settledAt };
      collections.set(reference, settled);
      records.set(reference, settled);
    },
    fail(reference) {
      const collection = collections.get(reference);
      if (collection === undefined) return;
      const failed = { ...collection, status: "failed" as const };
      collections.set(reference, failed);
      records.set(reference, failed);
    },
  };
}
