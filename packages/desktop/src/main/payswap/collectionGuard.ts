import { payswapToMinorUnits } from "@zcode/shared/payswap";
import type { PayswapDurableStateProduction } from "@zcode/services/node";
import type {
  PayswapAuthorizationTuple, PayswapProposalRecord, PayswapProviderSubmission,
} from "@zcode/shared/payswap";
import { receiptWorkspaceAllowed, recordedProviderReferences } from "./merchantHistory.js";
import { recordedPayswapOutcomes } from "./recordedOutcome.js";

export interface ExistingCollection {
  kind: "existing_collection";
  merchantReference: string;
  provider: string;
  mode: "test" | "live";
  amount: string;
  currency: string;
  status: "submitted" | "unknown_do_not_resubmit" | "pending_at_provider" | "settled" | "contradiction_needs_operator";
  paymentReference: string | null;
  settledAt?: string;
}

type Stop = { kind: "refused"; refusal: { code: string; message: string } };
function stop(code: string, message: string): Stop {
  return { kind: "refused", refusal: { code, message } };
}
const unavailable = () => stop("collection_check_unavailable",
  "Cannot verify this booking for the active merchant. Check sign-in and payment access before proceeding.");
const conflict = () => stop("collection_reference_conflict",
  "Review the existing requests for this booking with the merchant. Do not submit or invent a new reference.");
const busy = () => stop("collection_in_progress",
  "A request for this booking is already in progress. Check its status. Do not resubmit.");

interface Booking {
  owner: string;
  principal: string;
  provider: string;
  mode: "test" | "live";
  connectionId: string;
  accountId: string;
  reference: string;
  amount: { value: string; currency: string };
  workspace: string;
}

function sameMoney(original: Booking["amount"], requested: Booking["amount"]) {
  if (original.currency !== requested.currency) return false;
  if (original.value === requested.value) return true;
  const a = payswapToMinorUnits(original);
  const b = payswapToMinorUnits(requested);
  return a.ok && b.ok && a.value === b.value;
}

function lockKey(b: Booking) {
  return JSON.stringify([b.owner, b.principal, b.provider, b.mode, b.connectionId, b.accountId, b.reference]);
}

/** One guard per desktop runtime, shared by every task and bridge client. No chat or grant crosses tasks.
 * The evidence log is authoritative across restarts. The short in-process lock covers the interval
 * between the last check of that log and the saga recording leg-submitted for a different intent. */
export function createCollectionGuard(
  getState: () => PayswapDurableStateProduction,
  proposals: () => readonly PayswapProposalRecord[],
  financialActive: () => boolean,
) {
  const sending = new Set<string>();

  function check(b: Booking, ownKey?: string): Stop | ExistingCollection | null {
    const state = getState();
    const allowed = (workspace: string) => receiptWorkspaceAllowed(state, b.principal, workspace);
    if (!financialActive() || !allowed(b.workspace)) return unavailable();
    const records = state.evidence.records();
    const outcomes = recordedPayswapOutcomes(records);
    const seen = new Set<string>();
    let match: ExistingCollection | undefined;

    for (const row of records) {
      if (row.kind !== "leg-submitted") continue;
      const key = row.idempotencyKey;
      if (key === ownKey || seen.has(key)) continue;
      seen.add(key);
      const plan = state.plannedOperations.lookup(key);
      if (!plan || plan.operation !== "collections.create" || plan.receiptOwner !== b.owner ||
          plan.principalId !== b.principal || plan.merchantReference !== b.reference ||
          plan.provider !== b.provider || plan.connectedAccountId !== b.connectionId ||
          plan.providerAccountId !== b.accountId ||
          plan.environment !== (b.mode === "test" ? "sandbox" : "live")) continue;
      if (!plan.workspaceId || !allowed(plan.workspaceId)) return unavailable();
      const verdict = outcomes.get(key);
      if (verdict?.status === "failed_not_settled") continue;
      if (match || !plan.amount || !sameMoney(plan.amount, b.amount)) {
        return conflict();
      }
      const status = verdict?.status ?? "submitted";
      const amount = status === "settled" ? verdict?.observation?.settledAmount : plan.amount;
      if (!amount) return unavailable();
      match = {
        kind: "existing_collection", status, merchantReference: b.reference, provider: b.provider,
        mode: b.mode, amount: amount.value, currency: amount.currency,
        paymentReference: recordedProviderReferences(records).get(key) ??
          (plan.release ? state.plannedOperations.dispatch(key)?.providerRef.providerObjectId : null) ?? null,
        ...(status === "settled" ? { settledAt: verdict?.observation?.settledAt } : {}),
      };
    }
    if (match) return match;
    if (sending.has(lockKey(b))) return busy();
    if (ownKey !== undefined) return null;
    for (const card of proposals()) {
      if ((card.status !== "pending" && card.status !== "approved") || card.expiresAt <= Date.now()) continue;
      const t = card.tuple;
      const leg = t.route.legs[0];
      if (!leg || t.receiptOwner !== b.owner || t.principal !== b.principal || t.merchantReference !== b.reference ||
          leg.provider !== b.provider || t.source.connectionId !== b.connectionId ||
          t.source.accountId !== b.accountId || seen.has(leg.idempotencyKey)) continue;
      if (!allowed(card.workspaceId)) return unavailable();
      if (!sameMoney(t.amount, b.amount)) return conflict();
      return stop("collection_approval_pending", card.status === "pending"
        ? "An approval card for this booking is already open. Review it in the original task."
        : "Already approved for this booking. Check the original task for completion. Do not resubmit.");
    }
    return null;
  }

  return {
    /** Call synchronously immediately before issuing the card. */
    beforeCard(t: PayswapAuthorizationTuple, mode: Booking["mode"], workspace: string) {
      if (!t.merchantReference) return null;
      const provider = t.route.legs[0]?.provider;
      if (!t.receiptOwner || !provider) return unavailable();
      return check({
        owner: t.receiptOwner, principal: t.principal, reference: t.merchantReference, workspace,
        connectionId: t.source.connectionId, accountId: t.source.accountId, provider, mode, amount: t.amount,
      });
    },
    /** Existing operation replays and read-back stay with the normal recovery path. */
    reserve(plan: PayswapProviderSubmission): Stop | (() => void) | undefined {
      if (plan.operation !== "collections.create" || !plan.merchantReference) return;
      if (!plan.receiptOwner || !plan.amount || !plan.workspaceId) return unavailable();
      const booking: Booking = {
        owner: plan.receiptOwner, principal: plan.principalId, reference: plan.merchantReference,
        workspace: plan.workspaceId, provider: plan.provider, mode: plan.environment === "sandbox" ? "test" : "live",
        accountId: plan.providerAccountId, connectionId: plan.connectedAccountId, amount: plan.amount,
      };
      const result = check(booking, plan.idempotencyKey);
      if (result) return result.kind === "refused" ? result : busy();
      const key = lockKey(booking);
      sending.add(key);
      return () => { sending.delete(key); };
    },
  };
}

export type CollectionGuard = ReturnType<typeof createCollectionGuard>;
