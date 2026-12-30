import type { PayswapAccountRuntime, PayswapDurableStateProduction } from "@zcode/services/node";
import { payswapToMinorUnits, type PayswapMoney, type PayswapProviderSubmission } from "@zcode/shared/payswap";
import { recordedPayswapOutcomes } from "./recordedOutcome.js";

export interface PaymentTargetInput {
  readonly connectionId: string;
  readonly providerId: string;
  readonly providerAccountId: string;
  readonly providerReference: string;
  readonly principalId: string;
  readonly owner?: string | null;
  readonly amount: PayswapMoney;
}

type State = PayswapDurableStateProduction;

function sameAmount(a: PayswapMoney | null | undefined, b: PayswapMoney): boolean {
  if (!a || a.currency !== b.currency) return false;
  const left = payswapToMinorUnits(a);
  const right = payswapToMinorUnits(b);
  return left.ok && right.ok && left.value === right.value;
}

// 只信同一商户的原收款计划、派发引用及对应的对账裁决。退款的结算不能证明收款。
function payment(state: State, input: PaymentTargetInput) {
  const rows = state.evidence.records();
  const outcomes = recordedPayswapOutcomes(rows);
  const keys = new Set<string>();
  for (const row of rows) {
    if ((row.kind === "leg-outcome" || row.kind === "read-back") &&
        row.providerRef === input.providerReference && row.idempotencyKey) {
      keys.add(row.idempotencyKey);
    }
  }
  let original: { plan: PayswapProviderSubmission; kind: "charge" | "collection"; pending: boolean } | undefined;
  let captured: PayswapMoney | undefined;
  for (const key of keys) {
    const plan = state.plannedOperations.lookup(key);
    if (!plan || plan.connectedAccountId !== input.connectionId || plan.provider !== input.providerId ||
        plan.providerAccountId !== input.providerAccountId || plan.principalId !== input.principalId ||
        (plan.receiptOwner && plan.receiptOwner !== input.owner) || plan.environment !== "sandbox") continue;
    const ref = state.plannedOperations.dispatch(key)?.providerRef;
    const outcome = outcomes.get(key);
    const observed = outcome?.observation;
    if ((observed?.providerRef && observed.providerRef !== input.providerReference) ||
        !ref || ref.providerObjectId !== input.providerReference ||
        !outcome || outcome.observation?.legId !== plan.legId) return null;
    if (plan.operation === "collections.create") {
      if (original || !plan.amount || plan.amount.currency !== input.amount.currency ||
          (ref.canonicalKind !== "charge" && ref.canonicalKind !== "collection")) return null;
      const pending = outcome.status === "pending_at_provider";
      if (!pending && (outcome.status !== "settled" ||
          !sameAmount(outcome.observation.settledAmount, plan.amount))) return null;
      original = { plan, kind: ref.canonicalKind, pending };
    } else if (plan.operation === "collections.confirm" && outcome.status !== "failed_not_settled") {
      if (captured || outcome.status !== "settled" || !outcome.observation.settledAmount ||
          ref.canonicalKind !== "collection" || plan.object?.canonicalKind !== "collection" ||
          plan.object.providerObjectId !== input.providerReference) return null;
      captured = outcome.observation.settledAmount;
    } else if (plan.operation !== "collections.confirm") return null;
  }
  if (!original || (captured && !sameAmount(original.plan.amount, captured))) return null;
  return { ...original, pending: original.pending && !captured };
}

export function createPayswapRefundTargetResolver(
  getState: () => State,
  capacity?: PayswapAccountRuntime["stripeRefundCapacity"],
) {
  return async (input: PaymentTargetInput) => {
    const receipt = payment(getState(), input);
    if (!receipt || receipt.pending) return null;
    const providerObjectId = input.providerReference;
    if (receipt.plan.provider === "stripe" && receipt.kind === "collection") {
      // 收据指向 Checkout Session。只允许当前账户读回的真实 Charge 进入授权。
      try {
        const verified = await capacity?.({ plan: receipt.plan, session: providerObjectId });
        if (!verified || verified.pending) return null;
        const request = payswapToMinorUnits(input.amount);
        const available = payswapToMinorUnits({ ...input.amount, value: verified.refundable });
        if (!request.ok || !available.ok || BigInt(request.value) > BigInt(available.value)) return null;
        return { canonicalKind: "charge" as const, providerObjectId: verified.charge };
      } catch {
        return null;
      }
    }
    return { canonicalKind: receipt.kind, providerObjectId };
  };
}

export function pendingCapture(state: State, input: PaymentTargetInput) {
  const receipt = payment(state, input);
  if (!receipt?.pending || receipt.kind !== "collection" || !sameAmount(receipt.plan.amount, input.amount)) return null;
  return { canonicalKind: "collection" as const, providerObjectId: input.providerReference };
}

export function createPayswapCaptureTargetResolver(getState: () => State) {
  return async (input: PaymentTargetInput) => pendingCapture(getState(), input);
}
