/**
 * New Task, Stripe test refunds. A preview has no authorization and cannot submit.
 * Use only the caller's verified receipt chain. Never guess between equal payments.
 */
import { createHash } from "node:crypto";
import type { PayswapAccountRuntime, PayswapDurableStateProduction } from "@zcode/services/node";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  type PayswapIntentCompileParams,
  type PayswapRefundReview,
} from "@zcode/shared/payswap";
import { recordedPayswapOutcomes } from "./recordedOutcome.js";

type Scope = { principalId: string; workspaceKey: string };
type Review = PayswapRefundReview["review"];
type Reason = Extract<Review, { result: "unavailable" }>["reason"];

const answer = (review: Review): PayswapRefundReview => ({
  kind: "refund_review",
  provider: "stripe",
  environment: "sandbox",
  currency: "USD",
  submitted: false,
  canSubmit: false,
  review,
});
const stop = (reason: Reason) => answer({ result: "unavailable", reason });

function cents(amount: string | undefined): bigint | null {
  if (typeof amount !== "string" || !/^(0|[1-9][0-9]{0,12})(\.[0-9]{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}

function usd(value: bigint): string {
  return String(value / 100n) + "." + String(value % 100n).padStart(2, "0");
}

function findReceipts(
  durable: PayswapDurableStateProduction,
  scope: Scope,
  connectionId: string,
  selector: string | undefined,
) {
  const rows = durable.evidence.records();
  const outcomes = recordedPayswapOutcomes(rows);
  const submissions = new Map<string, Extract<(typeof rows)[number], { kind: "leg-outcome" }>>();
  for (const row of rows) {
    if (row.kind === "leg-outcome") submissions.set(row.idempotencyKey, row);
  }
  const matches = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "leg-submitted" || row.providerOperation !== "collections.create") continue;
    const key = row.idempotencyKey;
    const ref = "receipt_" + createHash("sha256")
      .update(JSON.stringify([scope.principalId, scope.workspaceKey, connectionId, key]))
      .digest("hex").slice(0, 32);
    if (selector !== undefined && ref !== selector) continue;
    const plan = durable.plannedOperations.lookup(key);
    if (!plan || plan.idempotencyKey !== key || plan.workspaceId !== scope.workspaceKey ||
        plan.principalId !== scope.principalId || plan.connectedAccountId !== connectionId ||
        plan.provider !== "stripe" || plan.environment !== "sandbox" ||
        plan.operation !== "collections.create" || plan.captureMethod !== "automatic" ||
        !plan.amount || plan.amount.currency !== "USD" || row.amount.currency !== "USD" ||
        plan.operationId !== row.operationId || plan.legId !== row.legId ||
        plan.authorizationId !== row.authorizationId) continue;
    const outcome = outcomes.get(key);
    const paid = outcome?.observation;
    const original = cents(plan.amount.value);
    if (outcome?.status !== "settled" || !paid?.settledAt || !Number.isFinite(Date.parse(paid.settledAt)) ||
        paid.legId !== row.legId || paid.settledAmount?.currency !== "USD" ||
        original === null || original <= 0n || cents(row.amount.value) !== original ||
        cents(paid.settledAmount.value) !== original) continue;
    const dispatch = durable.plannedOperations.dispatch(key);
    const session = dispatch?.providerRef.providerObjectId;
    if (!session || dispatch?.providerRef.canonicalKind !== "collection" ||
        !/^cs_test_[A-Za-z0-9_]+$/.test(session)) continue;
    const submitted = submissions.get(key);
    if (submitted?.outcome !== "submitted" || submitted.providerRef !== session ||
        submitted.legId !== row.legId || submitted.operationId !== plan.operationId ||
        submitted.authorizationId !== plan.authorizationId) continue;
    if (seen.has(session)) throw new Error("Ambiguous receipt history");
    seen.add(session);
    matches.push({
      receipt: { reference: ref, original: usd(original), settledAt: new Date(paid.settledAt).toISOString() },
      plan,
      session,
    });
    if (matches.length > 10) break;
  }
  return matches;
}

export async function reviewStripeRefund(
  draft: PayswapIntentCompileParams,
  scope: Scope,
  durable: PayswapDurableStateProduction,
  getRuntime: () => Promise<PayswapAccountRuntime>,
): Promise<PayswapRefundReview> {
  if (scope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID || !scope.workspaceKey ||
      !draft.senderConnectionId) return stop("account_unavailable");
  if (draft.recipientId !== undefined || draft.recipient !== undefined) return stop("original_method_only");
  if (draft.kind !== "refund" || draft.operation !== "refunds.create" || draft.currency !== "USD" ||
      draft.rail !== undefined || draft.deadline !== undefined || draft.maxTotalCost !== undefined ||
      draft.fxToleranceBps !== undefined || draft.minimumReliability !== undefined) {
    return stop("unsupported_request");
  }
  const requested = cents(draft.amount);
  if (requested === null || requested <= 0n) return stop("amount_required");
  const connectionId = draft.senderConnectionId;
  try {
    const account = await getRuntime();
    const connected = (await account.accountOverviewReader()).some(row =>
      row.connectionId === connectionId && row.providerId === "stripe" &&
      row.mode === "test" && row.status === "connected");
    if (!connected || !account.stripeRefundCapacity) return stop("account_unavailable");
    const matches = findReceipts(durable, scope, connectionId, draft.reference);
    const target = matches[0];
    if (!target) return stop("receipt_unavailable");
    if (matches.length > 10) return stop("too_many_matches");
    if (matches.length > 1) return answer({
      result: "select_receipt", receipts: matches.map(item => item.receipt),
    });
    const capacity = await account.stripeRefundCapacity({ plan: target.plan, session: target.session });
    if (!capacity) return stop("evidence_unavailable");
    const lock = "payswap:refund-scope:" + connectionId + ":" + capacity.charge;
    if (capacity.pending || durable.reservations.holdings().has(lock)) return stop("refund_in_flight");
    // Recheck the original evidence after the provider reads. A contradiction or
    // competing receipt arriving during the lookup must not produce a stale quote.
    const current = findReceipts(durable, scope, connectionId, draft.reference);
    if (current.length !== 1 || current[0]?.session !== target.session ||
        current[0]?.receipt.reference !== target.receipt.reference) return stop("receipt_unavailable");
    const refundable = cents(capacity.refundable);
    const original = cents(target.receipt.original);
    if (refundable === null || original === null || refundable > original) return stop("evidence_unavailable");
    return answer({
      result: "preview", receipt: target.receipt, requested: usd(requested),
      refundable: usd(refundable), withinLimit: requested <= refundable,
      remainingAfter: requested <= refundable ? usd(refundable - requested) : null,
      destination: "original_payment_method", approvalRequired: true,
    });
  } catch {
    return stop("evidence_unavailable");
  }
}
