import {
  isPayswapProposalContinuationRequest,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  type PayswapCardSettlement,
  type PayswapProposalRecord,
  type PayswapSubmitProviderWriteParams,
  type PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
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
    const flight = run()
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
    /**
     * An agent's write. A proposal continuation joins the execution in flight; once that is
     * done, the face answers again from the ledger — the truth as it stands now, never a
     * second provider write. Anything else is the face's own.
     */
    async submit(request: PayswapSubmitProviderWriteParams, scope: PayswapContinuationScope) {
      if (!isPayswapProposalContinuationRequest(request)) return deps.run(request, scope);
      const proposalId = request.proposalId;
      const running = inFlight.get(proposalId);
      if (running) return running;
      let current = record(proposalId);
      if (!current) return deps.run(request, scope);
      if (current.status === "pending") current = await waitForDecision(proposalId);
      // Undecided after the wait, or decided against: the face answers with its own typed reason.
      if (current?.status !== "approved") return deps.run(request, scope);
      const issuing = scopeOf(current) ?? scope;
      // Not `once`: the face answers from the ledger each time, which is never a second write.
      return start(proposalId, () => deps.run(request, issuing));
    },

    /** The merchant approved the card: continue the approved request where it was asked, and say what became of it once. */
    async approved(proposalId: string) {
      const current = record(proposalId);
      if (!current || current.status !== "approved") return null;
      if (!current.targetSessionId) return null;
      const outcome = await once(proposalId, () =>
        deps.run({ proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION }, scopeOf(current)!),
      );
      if (!announced.has(proposalId)) {
        announced.add(proposalId);
        deps.settled(payswapCardSettlementOf(outcome, current));
      }
      return outcome;
    },

    /** The merchant declined the card: nothing is sent, and the card says so. */
    denied(proposalId: string) {
      deps.settled(payswapCardDeniedSettlement(proposalId));
    },
  };
}

export type ApprovedProposalContinuation = ReturnType<typeof createApprovedProposalContinuation>;
