import { createHash } from "node:crypto";
import type { PayswapDurableStateProduction } from "@zcode/services/node";
import type {
  PayswapConnectionStatusProjection,
  PayswapAuthorizationTuple,
  PayswapProviderSubmission,
  PayswapExecutionStatusParams,
  PayswapResolvedIntentScope,
} from "@zcode/shared/payswap";
import { recordedPayswapOutcomes } from "./recordedOutcome.js";

/** Bind to the active desktop identity, never the shared local operator string, task or model.
 * Do not read provider secrets. A switch while resolving identity gives no owner. */
export function createReceiptOwnerReader(
  loadIssuer: () => Promise<string | null>,
  loadUser: () => Promise<string>,
) {
  return async (): Promise<string | null> => {
    try {
      const issuer = (await loadIssuer())?.trim();
      if (!issuer) return null;
      const id = (await loadUser()).trim();
      if (!id || issuer !== (await loadIssuer())?.trim() || id !== (await loadUser()).trim()) return null;
      return createHash("sha256").update(JSON.stringify(["payswap-receipts-v1", issuer, id])).digest("hex");
    } catch {
      return null;
    }
  };
}

/** Copy only host-bound facts from the approved tuple. A sign-in change invalidates this card. */
export async function bindReceiptToPlan(
  plan: PayswapProviderSubmission,
  { receiptOwner, merchantReference }: PayswapAuthorizationTuple,
  readOwner?: () => Promise<string | null>,
): Promise<PayswapProviderSubmission | null> {
  if (receiptOwner && receiptOwner !== (await readOwner?.())) return null;
  if (!receiptOwner && !merchantReference) return plan;
  return {
    ...plan,
    ...(merchantReference ? { merchantReference } : {}),
    ...(receiptOwner ? { receiptOwner } : {}),
  };
}

export function receiptWorkspaceAllowed(
  durable: PayswapDurableStateProduction, principalId: string, workspaceId: string,
) {
  const gate = durable.store.resolveProtectedDataState({ workspaceId, principalId });
  return gate.status === "ok" && (gate.record.state === "opted-in" || gate.record.state === "never-opted-in");
}

export function recordedProviderReferences(
  records: ReturnType<PayswapDurableStateProduction["evidence"]["records"]>,
) {
  const references = new Map<string, string>();
  for (const record of records) {
    if ((record.kind === "leg-outcome" || record.kind === "read-back") && record.providerRef) {
      references.set(record.idempotencyKey, record.providerRef);
    }
  }
  return references;
}

interface HistoryAccess {
  currentOwner(): Promise<string | null>;
  financialActive(): boolean;
  accounts(): Promise<readonly PayswapConnectionStatusProjection[]>;
}

const limit = 64;

/** A history query never returns execution handles, grants, links, source tasks or other chats.
 * Execution IDs and unfiltered status retain the original task-only semantics. */
export async function readExecutionStatus(
  durable: PayswapDurableStateProduction,
  params: PayswapExecutionStatusParams,
  scope: PayswapResolvedIntentScope,
  access: HistoryAccess,
) {
  const empty = { kind: "execution_status" as const, items: [] };
  const { workspaceKey, principalId } = scope;
  const byId = params.intentId !== undefined || params.executionId !== undefined;
  const history = !byId && (params.merchantReference !== undefined || params.history !== undefined);
  if ((byId && params.history !== undefined) || (!history && params.offset !== undefined)) return empty;
  const owner = await access.currentOwner();
  const allowed = (workspaceId: string) => receiptWorkspaceAllowed(durable, principalId, workspaceId);
  const canShare = history && owner !== null && access.financialActive() && allowed(workspaceKey);
  if (params.history && !canShare) return empty;
  const accounts = new Map<string, PayswapConnectionStatusProjection>();
  if (canShare) {
    for (const account of await access.accounts()) {
      if (account.status === "connected") accounts.set(account.connectionId, account);
    }
    // Account listing crosses an async boundary. Recheck both identity and consent before projection.
    if ((await access.currentOwner()) !== owner || !access.financialActive() || !allowed(workspaceKey)) return empty;
  }
  const records = durable.evidence.records();
  const outcomes = recordedPayswapOutcomes(records);
  const references = recordedProviderReferences(records);

  const items: Array<Record<string, unknown>> = [];
  const response = { kind: "execution_status" as const, items };
  let skip = params.offset ?? 0;
  const submitted = records.filter(record => record.kind === "leg-submitted");
  if (history) submitted.reverse();
  for (const record of submitted) {
    const key = record.idempotencyKey;
    const plan = durable.plannedOperations.lookup(key);
    if (!plan?.workspaceId || plan.principalId !== principalId) continue;
    if (plan.receiptOwner !== undefined && plan.receiptOwner !== owner) continue;
    const local = plan.workspaceId === workspaceKey;
    const summary = history && (params.history !== undefined || !local || !!plan.receiptOwner);
    if (!local && !summary) continue;
    if (params.merchantReference !== undefined && params.merchantReference !== plan.merchantReference) continue;
    if (params.intentId !== undefined && params.intentId !== plan.route?.intentId) continue;
    if (params.executionId !== undefined && params.executionId !== record.operationId) continue;
    const verdict = outcomes.get(key);
    const status = verdict?.status ?? "submitted";
    const account = summary ? accounts.get(plan.connectedAccountId) : undefined;
    if (summary) {
      if (!canShare || !plan.receiptOwner || plan.operation !== "collections.create" || !plan.amount) continue;
      if (!account || account.providerId !== plan.provider ||
          (account.mode === "test" ? "sandbox" : "live") !== plan.environment || !allowed(plan.workspaceId)) continue;
      if (params.history === "outstanding" && (status === "settled" || status === "failed_not_settled")) continue;
    }
    // Even on a mixed page containing task-local legacy receipts, apply the offset only after ownership.
    if (skip > 0) { skip--; continue; }
    if (items.length === limit) {
      return history ? { ...response, nextOffset: (params.offset ?? 0) + limit } : response;
    }
    const paymentReference = references.get(key) ??
      (plan.release ? durable.plannedOperations.dispatch(key)?.providerRef.providerObjectId : null) ?? null;
    const common = {
      status, provider: plan.provider, paymentReference,
      ...(plan.merchantReference ? { merchantReference: plan.merchantReference } : {}),
    };
    if (summary && account) {
      const amount = status === "settled" ? verdict?.observation?.settledAmount : plan.amount;
      if (!amount) continue;
      items.push({
        kind: "receipt", ...common, account: account.displayName, connectionId: account.connectionId,
        mode: account.mode, amount: amount.value, currency: amount.currency,
        ...(status === "settled" ? { settledAt: verdict?.observation?.settledAt } : {}),
      });
    } else {
      items.push({
        ...common, idempotencyKey: key, operationId: record.operationId,
        legId: record.legId, intentId: plan.route?.intentId ?? null,
      });
    }
  }
  return response;
}
