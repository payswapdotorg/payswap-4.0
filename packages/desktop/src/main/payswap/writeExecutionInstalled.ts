/**
 * PaySwap P8.3 — the installed-release half of the desktop write face（切片；法则全文住
 * services CONTRACT「A write through an installed release — The registration loop, and the
 * permission before planning」与 desktop-payswap CONTRACT「Installed adapters in the account
 * runtime — The write half of the same path」）。
 *
 * 写面（writeExecutionFace.ts）只在本切片取三样东西：
 *
 * 1. **resolveWriteAdapters** —— 写面每次构建注册表（规划 / 派发 / 读回前）都经此：先取
 *    宿主的内置注册表，再在其上跑注册环 `registerPayswapInstalledWriteAdapters`：记录此刻
 *    报告 active 的每个 release 各得一个写 adapter，答 none / not-running 的不注册。两次构建
 *    之间被暂停、更新、撤销或移除的 release 不出现在第二次 —— 与下一次读同理。读回的账户
 *    由宿主绑定到自己的规划表（与内置 adapter 同一绑定）。未装配写路径 = 原注册表原样返回。
 * 2. **installedWriteRefusal** —— 命名空间 provider 在规划门之前先问账户许可
 *    （`askPayswapInstalledWritePermission`：release 现行且服务该 write、账户已连接且 test、
 *    许可了该 write 与其 lookup —— 与 submit 同一段代码）。任一否 = typed 结局，零 provider
 *    触达、零规划入册；许可不是授权，通过者仍过规划门 / grant / 批准。内置 provider 不问。
 * 3. **createWriteLegPort** —— 腿端口恒携 `createPayswapReleaseRunningReader`（durable
 *    release 记录的「此刻仍在运行」宿主答案，每次现问）。未装配 = 拒绝派发（fail-closed）；
 *    内置三家永不被问。§2A 顺序法则不变：派发事实先入册，动作投递在其后。
 * 4. **installedApprovalRefusal** —— 批准点名它被审阅时的 release 与安装（shared CONTRACT
 *    「The approval names both, before the card is shown」）。绑定验证一过、任何装配之前，
 *    对命名空间 payer 的 grant tuple 现问记录（全量请求与 proposal 续接两条路同一段代码）：
 *    tuple 不点名 release = `approval_not_bound`；release 不再运行 = `release_not_running`；
 *    四个字段与记录不同（更新后）= `approval_stale`；同样的字节、不同的 barrier（移除后重装）
 *    = 同样 `approval_stale`。任一 = typed 结局，零规划入册、零 provider 触达。内置三家
 *    永不被问；其 Stripe 批准核对原样。
 */

import {
  parsePayswapProviderId,
  type PayswapAuthorizationTuple,
  type PayswapCustomerNextAction,
  type PayswapOperationId,
  type PayswapProviderAdapter,
  type PayswapProviderAdapterRegistry,
} from "@zcode/shared/payswap";
import {
  askPayswapInstalledWritePermission,
  createPayswapProviderLegPort,
  createPayswapProviderReadBackPort,
  createPayswapReleaseRunningReader,
  registerPayswapInstalledWriteAdapters,
  type PayswapAccountRuntime,
  type PayswapDurableStateProduction,
  type PayswapInstalledWritePath,
} from "@zcode/services/node";

/** What the slice needs of the write face: the installed write path, when the runtime has one, and the durable state. */
export interface PayswapInstalledWriteFaceDependencies {
  readonly installedWrites?: PayswapInstalledWritePath;
  readonly durableState: () => PayswapDurableStateProduction;
}

/**
 * The registry with the running installed releases' adapters beside the built-ins, asked again
 * on every build: at planning, at dispatch and before a read back.
 */
export function resolveWriteAdapters(
  deps: PayswapInstalledWriteFaceDependencies,
  builtIns: () => PayswapProviderAdapterRegistry,
  captureApproval?: { key: string; amount: { value: string; currency: string } },
): PayswapProviderAdapterRegistry {
  const registry = builtIns();
  if (deps.installedWrites === undefined) return registry;
  registerPayswapInstalledWriteAdapters(registry, deps.installedWrites, {
    ...(captureApproval ? { captureApproval } : {}),
    resolvePlan: key => deps.durableState().plannedOperations.lookup(key),
    recordRecovered: (key, providerRef, providerStatus, acknowledgedAt) => {
      const state = deps.durableState();
      const submitted = state.evidence.records().some(row => row.kind === "leg-submitted" &&
        row.idempotencyKey === key && row.providerOperation === "collections.create");
      if (!submitted) return false;
      state.plannedOperations.recordDispatch(key, { providerRef, providerStatus, acknowledgedAt });
      const stored = state.plannedOperations.dispatch(key)?.providerRef;
      return stored?.providerObjectId === providerRef.providerObjectId && stored.canonicalKind === providerRef.canonicalKind;
    },
    resolveAccount: (idempotencyKey) => {
      const plan = deps.durableState().plannedOperations.lookup(idempotencyKey);
      return plan === null ? null : { connectionId: plan.connectedAccountId };
    },
  });
  return registry;
}

/**
 * The account's permission for a namespaced provider's write, asked before anything is planned:
 * the typed refusal when it is not permitted, null when it is — and never asked of a built-in
 * provider or without an installed write path. Nothing is sent either way.
 */
export async function installedWriteRefusal(
  deps: PayswapInstalledWriteFaceDependencies,
  request: { readonly provider: string; readonly operation: string; readonly subject?: unknown },
  connectionId: string,
  authorizedAmount?: { readonly value: string; readonly currency: string },
): Promise<{ readonly code: string; readonly message: string } | null> {
  if (deps.installedWrites === undefined || parsePayswapProviderId(request.provider)?.kind === "core") {
    return null;
  }
  // The amount is passed when the request carries one, so the limit is asked here too.
  const subject = request.subject as { kind?: string; money?: { value: string; currency: string } } | undefined;
  const money = request.operation === "collections.confirm" ? authorizedAmount : subject?.money;
  const permission = await askPayswapInstalledWritePermission(
    deps.installedWrites,
    request.provider,
    request.operation as PayswapOperationId,
    connectionId,
    money,
  );
  return permission.kind === "refused" ? { code: permission.code, message: permission.message } : null;
}

/**
 * Whether the grant's approval still names the release and the installation the record
 * holds now — for a namespaced payer, on either write route. Null when it does, and for a
 * built-in provider or a host with no installed path (whose planning gate refuses the
 * write as it always did). Nothing is assembled, planned or sent on a refusal.
 */
export function installedApprovalRefusal(
  deps: PayswapInstalledWriteFaceDependencies,
  tuple: PayswapAuthorizationTuple,
  providerId: string,
): { readonly code: string; readonly message: string } | null {
  if (deps.installedWrites === undefined || parsePayswapProviderId(providerId)?.kind !== "extension") {
    return null;
  }
  const bound = tuple.release;
  if (bound === undefined) {
    return {
      code: "approval_not_bound",
      message: `the approved proposal names no release for '${providerId}'; request authorization again`,
    };
  }
  if (bound.providerId !== providerId) {
    return {
      code: "approval_not_bound",
      message: `the approved proposal names the release of '${bound.providerId}', not '${providerId}'`,
    };
  }
  const current = deps.installedWrites.installedReleases.resolve(providerId);
  if (current.kind !== "active") {
    return {
      code: "release_not_running",
      message: `'${providerId}' is not running (${current.state.kind}); the approval given for it cannot run`,
    };
  }
  const running = current.release.ref;
  if (
    running.definitionDigest !== bound.definitionDigest ||
    running.version !== bound.version ||
    running.policyRevision !== bound.policyRevision
  ) {
    return {
      code: "approval_stale",
      message: `'${providerId}' was updated after this approval was given; request authorization again`,
    };
  }
  if (current.consentBarrier !== (tuple.consentBarrier ?? 0)) {
    return {
      code: "approval_stale",
      message: `'${providerId}' was removed and installed again after this approval was given; request authorization again`,
    };
  }
  return null;
}

/**
 * The leg port over one adapter, carrying the running reader. A host that assembled no answer
 * has refused; this one always assembles it, and the built-in providers are never asked.
 */
export function createWriteLegPort(
  deps: PayswapInstalledWriteFaceDependencies,
  adapter: PayswapProviderAdapter,
  deliverCustomerAction: ((action: PayswapCustomerNextAction) => void | Promise<void>) | undefined,
) {
  return createPayswapProviderLegPort({
    adapter,
    plans: deps.durableState().plannedOperations,
    isReleaseRunning: createPayswapReleaseRunningReader(deps.durableState().installedReleases),
    // §2A：派发事实先入册（腿端口法则），动作投递在其后 —— 投递故障不追改结局。
    ...(deliverCustomerAction === undefined ? {} : { deliverCustomerAction }),
  });
}

/** Startup and explicit refresh must see the same active adapters as dispatch. No submission. */
export async function reconcileDesktopPayments(
  desktop: {
    readonly durableState: PayswapDurableStateProduction;
    getRuntime(): Promise<Pick<PayswapAccountRuntime, "installedAdapterWrites">>;
  },
  builtIns: () => PayswapProviderAdapterRegistry,
  onlyKey?: string,
  now = new Date().toISOString(),
) {
  const durable = desktop.durableState;
  const { installedAdapterWrites } = await desktop.getRuntime();
  const adapters = resolveWriteAdapters({
    durableState: () => durable,
    ...(installedAdapterWrites ? { installedWrites: installedAdapterWrites } : {}),
  }, builtIns);
  return durable.reconcileExecution({
    readBack: createPayswapProviderReadBackPort({
      adapters, plans: durable.plannedOperations, evidence: durable.evidence,
    }),
    now,
    ...(onlyKey === undefined ? {} : { onlyKey }),
  });
}
