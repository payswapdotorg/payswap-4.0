/** main 创建的窗口通道是请求的来源；请求参数永远不能指定目标窗口。 */
interface Scope {
  readonly workspaceKey: string;
  readonly sessionId: string;
}

export interface PayswapWindowChannel {
  refresh(): void;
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
  /** The window that issued the request. It outlives the channel, which stops resolving on navigation. */
  readonly windowId: number;
  readonly proposalId: string;
}

export function createPaymentWindows(
  windows: () => readonly PaymentWindow[],
  allowed: (workspaceKey: string) => boolean,
  principal: string,
  invalidate?: (proposalId: string) => void,
  refresh?: () => void,
) {
  const channels = new Map<number, PayswapWindowChannel>();
  // 保留已失效键的墓碑。窗口关闭后不能被当成“重启后无绑定”而改投别处。
  // 墓碑记住请求来自哪个任务，供 home() 把等待付款的横幅还给那个任务。
  const issued = new Map<string, Owner | null>();
  const origin = new Map<string, { windowId: number; sessionId: string; workspaceKey: string }>();

  function invalidateStale() {
    for (const [key, owner] of issued) {
      if (owner && owner.channel.resolve(owner) === null) {
        origin.set(key, { windowId: owner.windowId, sessionId: owner.sessionId, workspaceKey: owner.workspaceKey });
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
      refresh() {
        // 渲染器重载或关闭时，推送失败不能改变已经在册的支付裁决。
        try { refresh?.(); } catch { /* 下次挂载按账本重建 */ }
      },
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
        issued.set(key, { sessionId: scope.sessionId, workspaceKey: scope.workspaceKey, proposalId, channel, windowId: id });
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

  // 已提交、等待付款的请求只用于显示横幅：商家复制链接和查询付款的入口。它不授权任何
  // 操作，所以随发起它的任务走 —— 商家离开任务会撤销批准并留下墓碑，但回到那个任务时
  // 必须再次看到自己的请求。批准本身不恢复；请求也不会改投另一个任务或另一扇窗口。
  function home(
    key: string,
    plan: { principalId: string; workspaceId?: string },
    issuedIn: string | null = null,
  ): number | null {
    // After a restart nothing is remembered: the task stored with the request decides instead.
    if (!issued.has(key)) return issuedIn === null ? null : stored(plan, issuedIn);
    const workspace = plan.workspaceId;
    const owner = issued.get(key);
    if (owner) {
      return workspace === owner.workspaceKey && plan.principalId === principal && allowed(workspace)
        ? owner.channel.resolve(owner) : null;
    }
    const from = origin.get(key);
    if (!from || workspace !== from.workspaceKey || plan.principalId !== principal || !allowed(workspace)) return null;
    // Only the window that issued the request, back on the task it was issued in.
    const win = windows().find((w) => w.id === from.windowId);
    return win && channels.has(win.id) && win.sessionId === from.sessionId &&
      win.workspaces.has(from.workspaceKey) ? win.id : null;
  }

  // The task that issued a request, for as long as this run remembers it. The host stores it with
  // the request when the action arrives; after a restart it comes from that record instead.
  function sessionOf(key: string): string | null {
    const owner = issued.get(key);
    return owner ? owner.sessionId : origin.get(key)?.sessionId ?? null;
  }

  // 无来源的旧请求不猜测任务。独立历史记录只接受唯一窗口内的唯一已授权工作区。
  function historyWorkspace(id: number): string | null {
    const open = windows().filter((win) => channels.has(win.id));
    const win = open.find((w) => w.id === id);
    if (!win || win.workspaces.size !== 1) return null;
    const [workspace] = win.workspaces;
    if (!workspace || !allowed(workspace) || open.some((w) => w.id !== id && w.workspaces.has(workspace))) return null;
    return workspace;
  }

  function earlier(
    key: string,
    plan: { principalId: string; workspaceId?: string },
    issuedIn: string | null,
  ): number | null {
    if (issuedIn !== null || issued.has(key)) return null;
    const id = target(key, plan);
    return id !== null && historyWorkspace(id) === plan.workspaceId ? id : null;
  }

  // 已知来源只恢复到唯一匹配的任务。
  function stored(
    plan: { principalId: string; workspaceId?: string },
    issuedIn: string,
  ): number | null {
    const workspace = plan.workspaceId;
    if (!workspace || plan.principalId !== principal || !allowed(workspace)) return null;
    const matches = windows().filter((w) => channels.has(w.id) && w.workspaces.has(workspace) && w.sessionId === issuedIn);
    return matches.length === 1 ? matches[0]!.id : null;
  }

  // 真实桌面刷新时复用 host 进程及其端口。撤销旧文档权限，在新会话同步前禁止发卡。
  function bind(contents: {
    readonly id: number;
    once(event: "destroyed", listener: () => void): unknown;
    on(event: "did-start-navigation", listener: (details: {
      isMainFrame: boolean; isSameDocument: boolean;
    }) => void): unknown;
  }, clearSession: () => void) {
    const id = contents.id;
    const channel = attach(id);
    contents.once("destroyed", () => {
      if (channels.get(id) !== channel) return;
      clearSession();
      detach(id);
    });
    contents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument || channels.get(id) !== channel) return;
      clearSession();
      invalidateStale();
    });
    return channel;
  }

  return { attach, bind, detach, target, home, earlier, historyWorkspace, sessionOf, invalidateStale };
}

/**
 * The task stored with a request's newest action, or null when none was recorded. A request made
 * before tasks were recorded belongs only in the separate history view.
 */
export function storedIssuingTask(
  actions: readonly { readonly issuingSessionId: string | null }[],
): string | null {
  return actions.at(-1)?.issuingSessionId ?? null;
}
