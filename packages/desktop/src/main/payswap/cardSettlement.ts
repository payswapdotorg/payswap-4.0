import type {
  PayswapCardSettlement,
  PayswapProposalRecord,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";

/**
 * What a decided card becomes on the card surface (desktop CONTRACT, "Approval continues the
 * request"). Pure: the write face's typed answer becomes one outcome class, one sentence and
 * the provider's reference when one is known. Nothing here reads a provider or a grant.
 *
 * - `submitted` / `settled` / `unknown` / `failed` come from the face's final status;
 * - `refused` carries the face's refusal message, and says whether anything was sent;
 * - `denied` is the merchant's own decision and carries no outcome.
 * A simulated adapter's result always says so: no real money moved, whatever the status.
 */
export function payswapCardSettlementOf(
  outcome: PayswapWriteOutcomeWire,
  record: Pick<PayswapProposalRecord, "proposalId" | "presentation">,
): PayswapCardSettlement {
  const simulated = record.presentation?.environment === "simulated";
  const base = { proposalId: record.proposalId, ...(simulated ? { simulated: true } : {}) };
  const suffix = simulated ? " Simulated: no real money moved." : "";
  switch (outcome.kind) {
    case "executed":
    case "reconciled": {
      const status = outcome.finalStatus.status;
      const reference = outcome.legs[0]?.providerRef ?? null;
      const kind =
        status === "settled" ? "settled"
        : status === "unknown_do_not_resubmit" || status === "contradiction_needs_operator" ? "unknown"
        : status === "failed_not_settled" || status === "declined" ? "failed"
        : "submitted";
      return {
        ...base,
        outcome: kind,
        message: outcome.finalStatus.userMessage + suffix,
        ...(reference ? { paymentReference: reference } : { paymentReference: null }),
      };
    }
    case "refused":
      return { ...base, outcome: outcome.refusal.code === "continuation_unknown" ? "unknown" : "refused",
        message: outcome.refusal.message + suffix };
    case "approval_required":
      return { ...base, outcome: "refused", message: outcome.message + suffix };
    case "halted":
      // A halt carries unclosed legs — the request may or may not have reached the
      // provider, so the card says uncertain, never "not sent" (the product owner's
      // wording, 30 Dec: what happened is unknown, so say what to do next). The
      // ledger stays the authority; asking for status (or read-back) settles it.
      return {
        ...base,
        outcome: "unknown",
        message: outcome.note
          ? outcome.note + " Check the payment status before taking further action." + suffix
          : "Approved — outcome unconfirmed. Check the payment status before taking further action." + suffix,
      };
  }
}

/** The sentence a declined card leaves behind: the merchant's decision, nothing sent. */
export function payswapCardDeniedSettlement(proposalId: string): PayswapCardSettlement {
  return { proposalId, outcome: "denied", message: "Declined. Nothing was sent to the provider." };
}
