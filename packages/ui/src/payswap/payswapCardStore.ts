/**
 * PaySwap cards, held at application level (ui CONTRACT, "The card sits in the conversation
 * flow"). The main process pushes cards and their outcomes as typed data; this store keeps
 * them for the life of the window so that a card issued in one task is still there when the
 * merchant comes back to it, whatever remounts in between. Nothing here decides anything:
 * a malformed push is dropped (fail-closed, as the card component always did), and the
 * authority over a card's state stays in main.
 */

import { useSyncExternalStore } from "react";
import {
  payswapAuthorizationCardPayloadSchema,
  payswapCardSettlementSchema,
  type PayswapAuthorizationCardPayload,
  type PayswapCardSettlement,
} from "@zcode/shared/payswap-approval-card";
import type { PayswapDesktopCardEvent } from "@zcode/shared/payswap";

export interface PayswapCardState {
  readonly cards: ReadonlyMap<string, PayswapAuthorizationCardPayload>;
  readonly settlements: ReadonlyMap<string, PayswapCardSettlement>;
}

const empty: PayswapCardState = { cards: new Map(), settlements: new Map() };
let state = empty;
const listeners = new Set<() => void>();

function commit(next: PayswapCardState) {
  state = next;
  for (const listener of listeners) listener();
}

export const payswapCardStore = {
  get state(): PayswapCardState {
    return state;
  },
  /** One event from main. Cards are shown as sent; outcomes replace the card they belong to. */
  apply(event: PayswapDesktopCardEvent) {
    if (!event || typeof event !== "object") return;
    if (event.kind === "payswap-card-issued") {
      const parsed = payswapAuthorizationCardPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return;
      const cards = new Map(state.cards);
      cards.set(parsed.data.proposalId, parsed.data);
      const settlements = new Map(state.settlements);
      settlements.delete(parsed.data.proposalId);
      commit({ cards, settlements });
    } else if (event.kind === "payswap-card-dismissed") {
      if (!state.cards.has(event.proposalId)) return;
      const cards = new Map(state.cards);
      cards.delete(event.proposalId);
      commit({ cards, settlements: state.settlements });
    } else if (event.kind === "payswap-card-settled") {
      const parsed = payswapCardSettlementSchema.safeParse(event.settlement);
      if (!parsed.success) return;
      const settlements = new Map(state.settlements);
      settlements.set(parsed.data.proposalId, { ...parsed.data });
      commit({ cards: state.cards, settlements });
    }
  },
  dismiss(proposalId: string) {
    if (!state.settlements.has(proposalId)) return;
    const settlements = new Map(state.settlements);
    settlements.delete(proposalId);
    commit({ cards: state.cards, settlements });
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** The cards and outcomes now, re-rendered on every change. */
export function usePayswapCards(): PayswapCardState {
  return useSyncExternalStore(payswapCardStore.subscribe, () => payswapCardStore.state, () => payswapCardStore.state);
}
