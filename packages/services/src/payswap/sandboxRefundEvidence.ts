import {
  payswapFromMinorUnits, payswapToMinorUnits, type PayswapResolvedTransaction,
} from "@zcode/shared/payswap";

export type RefundEntry = {
  id: string;
  currency: string;
  amountMinor: string;
  state: "complete" | "held" | "failed";
};

// Only complete, transaction-scoped provider history may create spendable capacity.
// The caller verifies ownership before passing any entries to this function.
export function sandboxRefundEvidence(
  target: Pick<PayswapResolvedTransaction, "providerObjectId" | "canonicalKind">,
  currency: string, amountMinor: string, refunds: readonly RefundEntry[],
): PayswapResolvedTransaction | null {
  if (!/^[1-9][0-9]{0,29}$/.test(amountMinor)) return null;
  const gross = BigInt(amountMinor);
  let refunded = 0n;
  let pending = 0n;
  const seen = new Set<string>();
  for (const row of refunds) {
    if (!row.id || seen.has(row.id) || row.currency !== currency || !/^[1-9][0-9]{0,29}$/.test(row.amountMinor)) return null;
    seen.add(row.id);
    if (row.state === "complete") refunded += BigInt(row.amountMinor);
    if (row.state === "held") pending += BigInt(row.amountMinor);
  }
  const remaining = gross - refunded - pending;
  if (remaining < 0n) return null;
  const format = (amount: bigint) => payswapFromMinorUnits(String(amount), currency);
  const total = format(gross), returned = format(refunded), held = format(pending), available = format(remaining);
  if (!total.ok || !returned.ok || !held.ok || !available.ok) return null;
  return {
    providerObjectId: target.providerObjectId, canonicalKind: target.canonicalKind,
    owned: true, lifecyclePermitsRefund: remaining > 0n, currency,
    settledAmount: total.value, refundedAmount: returned.value, pendingRefundAmount: held.value,
    remainingRefundable: available.value,
  };
}

export function withinSandboxBalance(
  evidence: PayswapResolvedTransaction | null, currency: string, requested: string,
): boolean {
  if (!evidence?.lifecyclePermitsRefund || evidence.currency !== currency ||
      !evidence.remainingRefundable || !/^[1-9][0-9]{0,29}$/.test(requested)) return false;
  const minor = payswapToMinorUnits({ value: evidence.remainingRefundable, currency });
  return minor.ok && BigInt(requested) <= BigInt(minor.value);
}
