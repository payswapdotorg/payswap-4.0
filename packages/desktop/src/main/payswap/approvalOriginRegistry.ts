import type { PayswapRequestAuthorizationContext } from "./authorizationRequestFace.js";

interface ApprovalOrigin {
  readonly webContentsId: number;
  readonly isCurrent: () => boolean;
}

function scopeKey(scope: PayswapRequestAuthorizationContext): string {
  return JSON.stringify([scope.principalId, scope.workspaceKey, scope.sessionId]);
}

/** Main-process only. Bind after trusted session admission and dispose on detachment. */
export function createPayswapApprovalOriginRegistry() {
  const origins = new Map<string, Set<ApprovalOrigin>>();

  return {
    bind(scope: PayswapRequestAuthorizationContext, origin: ApprovalOrigin): () => void {
      const key = scopeKey(scope);
      const registrations = origins.get(key) ?? new Set<ApprovalOrigin>();
      const registration = { ...origin };
      registrations.add(registration);
      origins.set(key, registrations);
      return () => {
        registrations.delete(registration);
        if (registrations.size === 0 && origins.get(key) === registrations) origins.delete(key);
      };
    },
    resolve(scope: PayswapRequestAuthorizationContext): number | null {
      const windows = new Set<number>();
      for (const origin of origins.get(scopeKey(scope)) ?? []) {
        if (origin.isCurrent()) windows.add(origin.webContentsId);
      }
      return windows.size === 1 ? (windows.values().next().value ?? null) : null;
    },
  };
}
