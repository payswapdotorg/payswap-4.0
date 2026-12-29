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
 */

import {
  parsePayswapProviderId,
  type PayswapCustomerNextAction,
  type PayswapOperationId,
  type PayswapProviderAdapter,
  type PayswapProviderAdapterRegistry,
} from "@zcode/shared/payswap";
import {
  askPayswapInstalledWritePermission,
  createPayswapProviderLegPort,
  createPayswapReleaseRunningReader,
  registerPayswapInstalledWriteAdapters,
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
): PayswapProviderAdapterRegistry {
  const registry = builtIns();
  if (deps.installedWrites === undefined) return registry;
  registerPayswapInstalledWriteAdapters(registry, deps.installedWrites, {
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
  request: { readonly provider: string; readonly operation: string },
  connectionId: string,
): Promise<{ readonly code: string; readonly message: string } | null> {
  if (deps.installedWrites === undefined || parsePayswapProviderId(request.provider)?.kind === "core") {
    return null;
  }
  const permission = await askPayswapInstalledWritePermission(
    deps.installedWrites,
    request.provider,
    request.operation as PayswapOperationId,
    connectionId,
  );
  return permission.kind === "refused" ? { code: permission.code, message: permission.message } : null;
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
