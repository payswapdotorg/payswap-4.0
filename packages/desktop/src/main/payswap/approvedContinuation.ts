import {
  isPayswapProposalContinuationRequest,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  type PayswapCardSettlement,
  type PayswapProposalRecord,
  type PayswapSubmitProviderWriteParams,
  type PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import type { PayswapWindowChannel } from "./paymentWindows.js";
import { payswapCardDeniedSettlement, payswapCardSettlementOf } from "./cardSettlement.js";

/** The scope every write face call runs under (writeExecutionFace's context). */
export interface PayswapContinuationScope {
  readonly sessionId: string;
  readonly principalId: string;
  readonly workspaceKey: string;
}

type Run = (
  request: PayswapSubmitProviderWriteParams,
  scope: PayswapContinuationScope,
  owner?: PayswapWindowChannel,
) => Promise<PayswapWriteOutcomeWire>;

/** How long an agent's submit waits for a card nobody has decided yet. */
const DECISION_WAIT_MS = 120_000;

/**
 * Approval continues the request (desktop CONTRACT, "Approval continues the request").
 *
 * One execution per approved proposal. The host's own continuation — started when the
 * merchant approves — and any `submit_provider_write` the agent sends for the same
 * proposal share one promise and therefore one outcome while the request is in flight,
 * whether the agent's call arrived while the card was undecided or after approval. The
 * host's continuation runs once per runtime; a later agent call is answered by the face
 * from the ledger, the truth as it stands now. The evidence log underneath stays the
 * authority across restarts in every case.
 *
 * The scope is the task that asked for the card: the intent was compiled there, and only
 * there can the write face find it. A proposal issued before its record carried the
 * session is continued only by the agent's own call.
 *
 * How long an agent's call waits for a decision is bounded, and must stay inside the
 * plugin's MCP tool timeout (its manifest sets 150 s) and the bridge's write budget.
 */
export function createApprovedProposalContinuation(deps: {
  readonly proposals: () => readonly PayswapProposalRecord[];
  readonly run: Run;
  /** What became of the card, pushed where the card was. */
  readonly settled: (settlement: PayswapCardSettlement) => void;
  readonly waitMs?: number;
  readonly pause?: () => Promise<void>;
}) {
  let disposed = false;
  const owners = new Map<string, PayswapWindowChannel>();
  const unavailable = (): PayswapWriteOutcomeWire => ({
    kind: "refused", refusal: { code: "card_target_unresolved", message: "Return to the task that requested approval." },
  });

  function owns(row: PayswapProposalRecord, task: PayswapContinuationScope, channel?: PayswapWindowChannel) {
    if (disposed || task.principalId !== row.issuingPrincipal || task.workspaceKey !== row.workspaceId ||
        (row.targetSessionId && task.sessionId !== row.targetSessionId)) return false;
    const issued = owners.get(row.proposalId);
    if (!issued) return !channel || !row.targetSessionId;
    const key = row.tuple.route.legs[0]?.idempotencyKey;
    return issued === channel && !!key && issued.resolve(task) === row.targetWebContentsId && issued.owns(task, key);
  }

  const inFlight = new Map<string, Promise<PayswapWriteOutcomeWire>>();
  const finished = new Map<string, PayswapWriteOutcomeWire>();
  const announced = new Set<string>();
  const waitMs = deps.waitMs ?? DECISION_WAIT_MS;
  const pause = deps.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 300)));

  const record = (proposalId: string) =>
    deps.proposals().find((row) => row.proposalId === proposalId);

  /** Joins the execution in flight for this proposal, or starts one. Never reads the finished cache. */
  function start(proposalId: string, run: () => Promise<PayswapWriteOutcomeWire>) {
    const running = inFlight.get(proposalId);
    if (running) return running;
    const flight = Promise.resolve().then(run)
      .catch((): PayswapWriteOutcomeWire => ({
        kind: "refused", refusal: {
          code: "continuation_unknown",
          message: "Approved — outcome unconfirmed. Check the payment status before taking further action.",
        },
      }))
      .then((outcome) => {
        finished.set(proposalId, outcome);
        return outcome;
      })
      .finally(() => {
        inFlight.delete(proposalId);
      });
    inFlight.set(proposalId, flight);
    return flight;
  }

  /** The host's continuation: once per runtime and proposal. */
  function once(proposalId: string, run: () => Promise<PayswapWriteOutcomeWire>) {
    const done = finished.get(proposalId);
    return done ? Promise.resolve(done) : start(proposalId, run);
  }

  async function waitForDecision(proposalId: string): Promise<PayswapProposalRecord | undefined> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const current = record(proposalId);
      if (!current || current.status !== "pending" || current.expiresAt <= Date.now()) return current;
      if (Date.now() >= deadline) return current;
      await pause();
    }
  }

  function scopeOf(current: PayswapProposalRecord): PayswapContinuationScope | null {
    return current.targetSessionId
      ? { sessionId: current.targetSessionId, principalId: current.issuingPrincipal, workspaceKey: current.workspaceId }
      : null;
  }

  return {
    bindWindow(proposalId: string, owner: PayswapWindowChannel) {
      if (!owners.has(proposalId)) owners.set(proposalId, owner);
    },
    dispose() { disposed = true; owners.clear(); },
    /** Join an active write. Later submissions can read the ledger through the write face
     * unless a host exception left it uncertain whether the request was recorded. */
    async submit(request: PayswapSubmitProviderWriteParams, scope: PayswapContinuationScope, owner?: PayswapWindowChannel) {
      if (!isPayswapProposalContinuationRequest(request)) return deps.run(request, scope, owner);
      const proposalId = request.proposalId;
      let current = record(proposalId);
      if (!current?.targetSessionId) return deps.run(request, scope, owner);
      // Check the caller before revealing a pending decision or sharing a result.
      if (!owns(current, scope, owner)) return unavailable();
      if (current.status === "pending") current = await waitForDecision(proposalId);
      if (!current || !owns(current, scope, owner)) return unavailable();
      if (current.status !== "approved") return deps.run(request, scope, owner);
      const previous = finished.get(proposalId);
      if (previous?.kind === "refused" && previous.refusal.code === "continuation_unknown") return previous;
      const result = await start(proposalId, () => deps.run(request, scope, owner));
      return owns(current, scope, owner) ? result : unavailable();
    },

    async approved(proposalId: string) {
      const current = record(proposalId);
      if (!current || current.status !== "approved") return null;
      const scope = scopeOf(current);
      const owner = owners.get(proposalId);
      if (!scope || !owns(current, scope, owner)) return null;
      const outcome = await once(proposalId, () =>
        deps.run({ proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION }, scope, owner),
      );
      if (!announced.has(proposalId) && owns(current, scope, owner)) {
        announced.add(proposalId);
        deps.settled(payswapCardSettlementOf(outcome, current));
      }
      return outcome;
    },

    /** The merchant declined the card: nothing is sent, and the card says so. */
    denied(proposalId: string) {
      const row = record(proposalId);
      if (row?.status !== "denied") return;
      const scope = scopeOf(row);
      if (scope && !owns(row, scope, owners.get(proposalId))) return;
      deps.settled(payswapCardDeniedSettlement(proposalId));
    },
  };
}

export type ApprovedProposalContinuation = ReturnType<typeof createApprovedProposalContinuation>;
