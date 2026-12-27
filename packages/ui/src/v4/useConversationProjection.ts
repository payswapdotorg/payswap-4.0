import { useMemo, useSyncExternalStore } from "react";
import { projectPaymentHistory } from "@zcode/shared/payswap-customer-action-desktop";
import { usePaymentHistorySession } from "@/payswap/paymentHistoryAccess.js";
import type { ConversationStoreState } from "@/v4/conversationProjectionStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";

const CLOSED_STATE: ConversationStoreState = {
  status: "closed",
  snapshot: null,
  subscriptionId: null,
  lastError: null,
  optimisticCommands: [],
  loadingOlder: false,
  sessionPlans: [],
  planDirectoryRevision: 0,
  plansLoading: false,
  turnNavigatorDirectoryRevision: 0,
};

/** 订阅 per-session projection store（useSyncExternalStore，row 级 selector 在组件内再做）。 */
export function useConversationProjection(lease: SessionLease | null): ConversationStoreState {
  const store = lease?.store ?? null;
  const activeSession = usePaymentHistorySession();
  const state = useSyncExternalStore(
    (listener) => store?.subscribe(listener) ?? (() => {}),
    () => store?.getState() ?? CLOSED_STATE,
    () => CLOSED_STATE,
  );
  const rows = state.snapshot?.rows.window;
  const active = !!activeSession && activeSession === state.snapshot?.sessionId;
  const visible = useMemo(() => {
    if (!rows) return rows;
    const next = projectPaymentHistory(rows, active);
    return rows.length === next.length && next.every((row, i) => row === rows[i]) ? rows : next;
  }, [active, rows]);
  return useMemo(() => {
    const snapshot = state.snapshot;
    if (!snapshot || !visible || visible === snapshot.rows.window) return state;
    return { ...state, snapshot: { ...snapshot, rows: { ...snapshot.rows, window: visible } } };
  }, [state, visible]);
}
