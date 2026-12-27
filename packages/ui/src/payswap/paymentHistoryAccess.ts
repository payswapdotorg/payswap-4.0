
import { useSyncExternalStore } from "react";

// 仅记录当前主框架刚刚获准展示的会话。绝不写入偏好或持久化会话。
let session: string | null = null;
const listeners = new Set<() => void>();
const read = () => session;
const closed = () => null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setPaymentHistorySession(value: unknown): void {
  const next = typeof value === "string" && value.length > 0 ? value : null;
  if (session === next) return;
  session = next;
  for (const notify of listeners) notify();
}

export function usePaymentHistorySession(): string | null {
  return useSyncExternalStore(subscribe, read, closed);
}
