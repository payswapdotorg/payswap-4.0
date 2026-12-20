/** main 创建的窗口通道是请求的来源；请求参数永远不能指定目标窗口。 */
interface Scope {
  readonly workspaceKey: string;
  readonly sessionId: string;
}

export interface PayswapWindowChannel {
  resolve(scope: Scope): number | null;
  issued(scope: Scope, key: string, proposalId: string): void;
  owns(scope: Scope, key: string): boolean;
}

interface PaymentWindow {
  readonly id: number;
  readonly sessionId: string | null;
  readonly workspaces: ReadonlySet<string>;
}

interface Owner extends Scope {
  readonly channel: PayswapWindowChannel;
  readonly proposalId: string;
}

export function createPaymentWindows(
  windows: () => readonly PaymentWindow[],
  allowed: (workspaceKey: string) => boolean,
  principal: string,
  invalidate?: (proposalId: string) => void,
) {
  const channels = new Map<number, PayswapWindowChannel>();
  // 保留已失效键的墓碑。窗口关闭后不能被当成“重启后无绑定”而改投别处。
  const issued = new Map<string, Owner | null>();

  function invalidateStale() {
    for (const [key, owner] of issued) {
      if (owner && owner.channel.resolve(owner) === null) {
        issued.set(key, null);
        invalidate?.(owner.proposalId);
      }
    }
  }

  function detach(id: number) {
    channels.delete(id);
    invalidateStale();
  }

  function attach(id: number): PayswapWindowChannel {
    detach(id);
    const channel: PayswapWindowChannel = {
      resolve(scope) {
        if (channels.get(id) !== channel || !scope.sessionId || !scope.workspaceKey ||
            !allowed(scope.workspaceKey)) return null;
        const win = windows().find((candidate) => candidate.id === id);
        return win?.sessionId === scope.sessionId && win.workspaces.has(scope.workspaceKey) ? id : null;
      },
      issued(scope, key, proposalId) {
        if (channel.resolve(scope) !== id) {
          invalidate?.(proposalId);
          return;
        }
        issued.set(key, { sessionId: scope.sessionId, workspaceKey: scope.workspaceKey, proposalId, channel });
      },
      owns(scope, key) {
        const owner = issued.get(key);
        return owner?.channel === channel && owner.workspaceKey === scope.workspaceKey &&
          owner.sessionId === scope.sessionId && channel.resolve(scope) === id;
      },
    };
    channels.set(id, channel);
    return channel;
  }

  function target(key: string, plan: { principalId: string; workspaceId?: string }): number | null {
    const workspace = plan.workspaceId;
    if (!workspace || plan.principalId !== principal || !allowed(workspace)) return null;
    if (issued.has(key)) {
      const owner = issued.get(key);
      return owner && owner.workspaceKey === workspace ? owner.channel.resolve(owner) : null;
    }
    // 重启后没有内存卡。持久记录只允许恢复到唯一的本地主体工作区。
    const candidates = windows().filter((w) => channels.has(w.id) && w.workspaces.has(workspace));
    return candidates.length === 1 ? candidates[0]!.id : null;
  }

  return { attach, detach, target, invalidateStale };
}
