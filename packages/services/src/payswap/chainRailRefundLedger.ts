/**
 * PaySwap P8 — Durable return-transfer ledger for blockchain rails.
 *
 * Blockchains have no native refund objects. Refundable capacity is reconstructed from
 * settled inbound collections minus recorded outbound return transfers ("complete" + "held"),
 * persisted atomically to disk so remaining balances and replay protection survive restarts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  normalizePayswapEvmAddress,
  type PayswapResolvedTransaction,
} from "@zcode/shared/payswap";
import { sandboxRefundEvidence, type RefundEntry } from "./sandboxRefundEvidence.js";

export interface PayswapChainRecordedCollection {
  readonly paymentReference: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly asset: string;
  readonly payerAddress: string;
  readonly accountingCurrency: string;
  readonly grossAmountMinor: string;
  readonly grossTokenBaseUnits: string;
  readonly txHash: string;
  readonly settledAt: string;
}

export interface PayswapChainRecordedReturn {
  readonly returnId: string;
  readonly idempotencyKey: string;
  readonly originalPaymentReference: string;
  readonly destinationAddress: string;
  readonly accountingCurrency: string;
  readonly amountMinor: string;
  readonly tokenBaseUnits: string;
  readonly txHash?: string;
  readonly state: "complete" | "held" | "failed";
  readonly recordedAt: string;
  readonly finalizedAt?: string;
}

interface LedgerSnapshot {
  schemaVersion: 1;
  collections: Record<string, PayswapChainRecordedCollection>;
  returns: PayswapChainRecordedReturn[];
}

export type PayswapChainReturnReserveRefusalCode =
  | "collection_not_found"
  | "duplicate_idempotency_key"
  | "currency_mismatch"
  | "invalid_amount"
  | "invalid_destination"
  | "destination_override_forbidden"
  | "over_refund_refused";

export type PayswapChainReturnReserveResult =
  | { readonly kind: "reserved"; readonly entry: PayswapChainRecordedReturn; readonly remainingAfterMinor: string }
  | { readonly kind: "refused"; readonly code: PayswapChainReturnReserveRefusalCode; readonly message: string };

export interface PayswapChainReturnLedger {
  recordSettledCollection(collection: PayswapChainRecordedCollection): void;
  getCollection(paymentReference: string): PayswapChainRecordedCollection | null;
  listReturns(paymentReference: string): readonly PayswapChainRecordedReturn[];
  getRefundEvidence(paymentReference: string): PayswapResolvedTransaction | null;
  reserveReturnTransfer(input: {
    readonly returnId: string;
    readonly idempotencyKey: string;
    readonly originalPaymentReference: string;
    readonly destinationAddress: string;
    readonly accountingCurrency: string;
    readonly amountMinor: string;
    readonly tokenBaseUnits: string;
    readonly allowDestinationOverride: boolean;
    readonly recordedAt: string;
  }): PayswapChainReturnReserveResult;
  finalizeReturnTransfer(input: {
    readonly returnId: string;
    readonly state: "complete" | "failed";
    readonly txHash?: string;
    readonly finalizedAt?: string;
  }): PayswapChainRecordedReturn | null;
  reload(): void;
}

function emptySnapshot(): LedgerSnapshot {
  return { schemaVersion: 1, collections: {}, returns: [] };
}

export function createPayswapChainReturnLedger(options?: {
  readonly filePath?: string;
}): PayswapChainReturnLedger {
  const filePath = options?.filePath;
  let snapshot: LedgerSnapshot = emptySnapshot();

  function load(): void {
    if (!filePath || !existsSync(filePath)) {
      snapshot = emptySnapshot();
      return;
    }
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<LedgerSnapshot>;
    if (raw.schemaVersion !== 1 || typeof raw.collections !== "object" || !Array.isArray(raw.returns)) {
      throw new Error("corrupt chain return ledger snapshot");
    }
    snapshot = {
      schemaVersion: 1,
      collections: { ...(raw.collections as Record<string, PayswapChainRecordedCollection>) },
      returns: [...raw.returns],
    };
  }

  function persist(): void {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  }

  load();

  function getRefundEvidence(paymentReference: string): PayswapResolvedTransaction | null {
    const col = snapshot.collections[paymentReference];
    if (!col) return null;
    const entries: RefundEntry[] = snapshot.returns
      .filter((r) => r.originalPaymentReference === paymentReference)
      .map((r) => ({
        id: r.returnId,
        currency: r.accountingCurrency,
        amountMinor: r.amountMinor,
        state: r.state,
      }));
    return sandboxRefundEvidence(
      { providerObjectId: col.paymentReference, canonicalKind: "charge" },
      col.accountingCurrency,
      col.grossAmountMinor,
      entries,
    );
  }

  return {
    recordSettledCollection(collection) {
      const normalizedPayer = normalizePayswapEvmAddress(collection.payerAddress);
      if (normalizedPayer === null) {
        throw new Error("invalid payerAddress for settled collection");
      }
      snapshot.collections[collection.paymentReference] = Object.freeze({
        ...collection,
        payerAddress: normalizedPayer,
      });
      persist();
    },

    getCollection(paymentReference) {
      return snapshot.collections[paymentReference] ?? null;
    },

    listReturns(paymentReference) {
      return Object.freeze(
        snapshot.returns.filter((r) => r.originalPaymentReference === paymentReference),
      );
    },

    getRefundEvidence,

    reserveReturnTransfer(input) {
      const col = snapshot.collections[input.originalPaymentReference];
      if (!col) {
        return {
          kind: "refused",
          code: "collection_not_found",
          message: `no settled collection found for ${input.originalPaymentReference}`,
        };
      }
      if (snapshot.returns.some((r) => r.idempotencyKey === input.idempotencyKey || r.returnId === input.returnId)) {
        return {
          kind: "refused",
          code: "duplicate_idempotency_key",
          message: "return transfer idempotencyKey or returnId was already used",
        };
      }
      if (input.accountingCurrency !== col.accountingCurrency) {
        return {
          kind: "refused",
          code: "currency_mismatch",
          message: `return currency ${input.accountingCurrency} does not match collection currency ${col.accountingCurrency}`,
        };
      }
      if (!/^[1-9][0-9]{0,29}$/.test(input.amountMinor) || !/^[1-9][0-9]{0,29}$/.test(input.tokenBaseUnits)) {
        return { kind: "refused", code: "invalid_amount", message: "amountMinor and tokenBaseUnits must be positive integers" };
      }
      const destAddr = normalizePayswapEvmAddress(input.destinationAddress);
      if (destAddr === null) {
        return { kind: "refused", code: "invalid_destination", message: "destinationAddress must be a valid EVM address" };
      }
      if (!input.allowDestinationOverride && destAddr !== col.payerAddress) {
        return {
          kind: "refused",
          code: "destination_override_forbidden",
          message: "return transfer destination must equal the original payer address",
        };
      }

      const evidence = getRefundEvidence(input.originalPaymentReference);
      if (evidence === null || !evidence.remainingRefundable) {
        return { kind: "refused", code: "over_refund_refused", message: "could not determine remaining refundable balance" };
      }
      // Compute remaining minor directly from recorded gross minus complete & held.
      let used = 0n;
      for (const r of snapshot.returns) {
        if (r.originalPaymentReference === input.originalPaymentReference && (r.state === "complete" || r.state === "held")) {
          used += BigInt(r.amountMinor);
        }
      }
      const remaining = BigInt(col.grossAmountMinor) - used;
      const requested = BigInt(input.amountMinor);
      if (requested > remaining) {
        return {
          kind: "refused",
          code: "over_refund_refused",
          message: `requested return ${input.amountMinor} exceeds remaining refundable balance ${remaining.toString()}`,
        };
      }

      const entry: PayswapChainRecordedReturn = Object.freeze({
        returnId: input.returnId,
        idempotencyKey: input.idempotencyKey,
        originalPaymentReference: input.originalPaymentReference,
        destinationAddress: destAddr,
        accountingCurrency: input.accountingCurrency,
        amountMinor: input.amountMinor,
        tokenBaseUnits: input.tokenBaseUnits,
        state: "held",
        recordedAt: input.recordedAt,
      });
      snapshot.returns.push(entry);
      persist();
      return {
        kind: "reserved",
        entry,
        remainingAfterMinor: (remaining - requested).toString(),
      };
    },

    finalizeReturnTransfer(input) {
      const idx = snapshot.returns.findIndex((r) => r.returnId === input.returnId);
      if (idx === -1) return null;
      const existing = snapshot.returns[idx];
      if (!existing) return null;
      const updated: PayswapChainRecordedReturn = Object.freeze({
        ...existing,
        state: input.state,
        ...(input.txHash ? { txHash: input.txHash } : {}),
        ...(input.finalizedAt ? { finalizedAt: input.finalizedAt } : {}),
      });
      snapshot.returns[idx] = updated;
      persist();
      return updated;
    },

    reload() {
      load();
    },
  };
}
