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

type ForTask<T> = T & { readonly taskSessionId?: string };

export function cardVisibleInTask(item: { readonly taskSessionId?: string }, sessionId: string | null) {
  // Older card envelopes have no task binding. New Task drafts have a null session.
  return item.taskSessionId === undefined || (!!sessionId && sessionId === item.taskSessionId);
}

export interface PayswapCardState {
  readonly cards: ReadonlyMap<string, ForTask<PayswapAuthorizationCardPayload>>;
  readonly settlements: ReadonlyMap<string, ForTask<PayswapCardSettlement>>;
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
    if ("taskSessionId" in event && (typeof event.taskSessionId !== "string" || !event.taskSessionId.trim())) return;
    const target = "taskSessionId" in event ? { taskSessionId: event.taskSessionId } : {};
    if (event.kind === "payswap-card-issued") {
      const parsed = payswapAuthorizationCardPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return;
      const cards = new Map(state.cards);
      cards.set(parsed.data.proposalId, { ...parsed.data, ...target });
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
      settlements.set(parsed.data.proposalId, { ...parsed.data, ...target });
      commit({ cards: state.cards, settlements });
    } else if (event.kind === "payswap-cards-cleared") {
      // The Financial workspace was switched off: rendered protected surfaces leave the
      // screen at once (roadmap law). Nothing is kept — a later opt-in starts empty.
      if (state.cards.size === 0 && state.settlements.size === 0) return;
      commit(empty);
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

// 只有无任务的卡会出现在新任务页。其他任务的变化不能挤掉当前页的欢迎内容。
export function hasDraftPaymentSurface(): boolean {
  for (const item of state.cards.values()) if (cardVisibleInTask(item, null)) return true;
  for (const item of state.settlements.values()) if (cardVisibleInTask(item, null)) return true;
  return false;
}

export function useDraftPaymentSurface(): boolean {
  return useSyncExternalStore(payswapCardStore.subscribe, hasDraftPaymentSurface, () => false);
}
