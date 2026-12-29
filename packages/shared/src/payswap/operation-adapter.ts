/**
 * PaySwap P8 — provider adapter 端口：三个 provider worker 唯一要实现的面。
 *
 * 法则（normative）：
 * - **一个 adapter 只做映射**：契约操作 → provider HTTP。它不选账户、不核收款方、
 *   不判能力、不审批、不去重、不重试、不判结算。这些全在 host 侧的 authority。
 * - **submit 不为 provider 结局抛异常**：declined / failed / unknown 都是**返回值**。
 *   抛异常只代表本侧程序错误；authority 把抛出的异常一律按 `unknown` 处理
 *   （绝不按 failed —— 抛异常前请求可能已经送达 provider）。
 * - **adapter 自报 supportedOperations**：未声明的操作在派发前被拒
 *   （`adapter_operation_not_supported`），provider worker 无法扩大自己的权限面。
 * - **readBack 是权威面**：只有它的 `settled` 能关闭一条腿；adapter 不得在
 *   submit 的返回值里声称结算。
 * - **adapter 实现的是 P7 的腿端口**（P8 review Finding 2）：在本进程里它就是
 *   `PayswapExecutionLegPort.submitLeg` 的 provider 实现 —— 执行由 P7 的
 *   `PayswapExecutionSaga` 驱动，授权消费由 `PayswapGrantLedger.authorizeOperation`
 *   完成。本模块不另建执行器；`planPayswapWrite` 只把请求变成提交命令。
 * - **按 provider id 键控**（契约 6.0.0，provider-admission「Frozen identity law」）：
 *   注册表的键是 provider id —— 内置三家，或命名空间 id。跨两类每个 id 恰一个 adapter
 *   （单写者法则不变）。命名空间 adapter 必须携带它编译自的 release 绑定
 *   （`PayswapExtensionReleaseRef`，与 adapter 同 id）；内置 adapter 不得携带。注册表只判
 *   形状与一致性 —— 「是否真是已批准 release」的裁决在 release policy 面；解析不到的
 *   命名空间 id 永远是 `null`，绝不回落到内置 adapter。
 * - **安装身份（P8.3）**：命名空间 adapter 可携带它装配时所依的安装屏障（`consentBarrier`
 *   —— 该 provider 最近一次移除或撤销的 release-log 序号）。release 的四个字段标识的是字节，
 *   不是安装：同一字节包移除后再装是另一次安装。屏障只在发生过此类事件后携带，形状必须是
 *   正的安全整数；内置 adapter 不得携带。
 */

import type { PayswapProviderSubmitOutcome, PayswapReadBackOutcome } from "./operation-outcome.js";
import type {
  PayswapProviderObjectRef,
  PayswapProviderSubmission,
} from "./operation-contract.js";
import type { PayswapOperationId } from "./operation-ids.js";
import {
  parsePayswapExtensionReleaseRef,
  parsePayswapProviderId,
  type PayswapExtensionReleaseRef,
  type PayswapProviderId,
} from "./provider-identity.js";

export interface PayswapProviderReadBackRef {
  /** 与提交时**同一**幂等键 —— 读回按幂等身份定位，而不是按可变的状态串。 */
  readonly idempotencyKey: string;
  /** 提交已返回对象引用时同时给出，adapter 可优先按对象 id 直读。 */
  readonly providerRef?: PayswapProviderObjectRef;
}

export interface PayswapProviderAdapter {
  readonly provider: PayswapProviderId;
  /** 命名空间 adapter 必须携带（且与 `provider` 同 id）；内置 adapter 不得携带。 */
  readonly release?: PayswapExtensionReleaseRef;
  /**
   * P8.3 · The installation this adapter was assembled under: the installed release record's
   * `consentBarrier`, the release-log sequence of the latest removal or revocation of the
   * provider. The four fields of a release identify its bytes, not its installation: the same
   * bytes installed again are another installation, and a plan approved under one installation
   * may run under no other. Carried only once such an event has happened, and never by a
   * built-in adapter. The host supplies it; the planner copies it into the plan.
   */
  readonly consentBarrier?: number;
  /** 该 adapter 真实实现并通过一致性测试的操作（闭集来源）。 */
  readonly supportedOperations: readonly PayswapOperationId[];
  submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome>;
  readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome>;
}

export const PAYSWAP_ADAPTER_REFUSAL_CODES = [
  "adapter_missing",
  "adapter_operation_not_supported",
] as const;
export type PayswapAdapterRefusalCode = (typeof PAYSWAP_ADAPTER_REFUSAL_CODES)[number];

/**
 * An installation barrier as carried by an adapter and by a plan: absent before any removal
 * or revocation, and afterwards the positive release-log sequence of the latest one.
 */
export function isPayswapInstallationBarrier(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export interface PayswapProviderAdapterRegistry {
  register(adapter: PayswapProviderAdapter): void;
  resolve(provider: PayswapProviderId): PayswapProviderAdapter | null;
  /** 派发前的能力询问：provider 声明了 + adapter 实现了，才算可执行。 */
  supports(provider: PayswapProviderId, operation: PayswapOperationId): boolean;
}

export class PayswapAdapterRegistrationError extends Error {
  readonly code = "adapter_registration_refused";
  constructor(message: string) {
    super(message);
    this.name = "PayswapAdapterRegistrationError";
  }
}

/**
 * 注册表：一个 provider id 一个 adapter，重复注册被拒绝（防止两个写者）。
 * `supportedOperations` 在注册时**复制并冻结** —— 调用方事后修改自己的数组
 * （或把它当可变容器用）不得扩大 adapter 的权限面（P8 review Finding 5 附项）。
 */
export function createPayswapProviderAdapterRegistry(): PayswapProviderAdapterRegistry {
  const adapters = new Map<PayswapProviderId, readonly PayswapOperationId[]>();
  const sources = new Map<PayswapProviderId, PayswapProviderAdapter>();
  /** 身份法则：id 必须合规；命名空间 adapter 的 release 必须合规且同 id；内置不得带 release；安装屏障只能由命名空间 adapter 携带，且形状合规。 */
  const releaseOf = (adapter: PayswapProviderAdapter): PayswapExtensionReleaseRef | undefined => {
    const identity = parsePayswapProviderId(adapter.provider);
    if (identity === null) {
      throw new PayswapAdapterRegistrationError(
        "an adapter was offered under an id that is not a provider id",
      );
    }
    if (identity.kind === "core") {
      if (adapter.release !== undefined) {
        throw new PayswapAdapterRegistrationError(
          `a built-in adapter must not carry a release (${adapter.provider})`,
        );
      }
      if (adapter.consentBarrier !== undefined) {
        throw new PayswapAdapterRegistrationError(
          `a built-in adapter must not carry an installation barrier (${adapter.provider})`,
        );
      }
      return undefined;
    }
    if (adapter.release === undefined) {
      throw new PayswapAdapterRegistrationError(
        `an adapter for a namespaced provider must carry the release it was compiled from (${adapter.provider})`,
      );
    }
    const release = parsePayswapExtensionReleaseRef(adapter.release);
    if (release === null) {
      throw new PayswapAdapterRegistrationError(
        `an adapter for a namespaced provider carries a malformed release (${adapter.provider})`,
      );
    }
    if (release.providerId !== adapter.provider) {
      throw new PayswapAdapterRegistrationError(
        `an adapter carries a release bound to a different provider id (${adapter.provider})`,
      );
    }
    if (adapter.consentBarrier !== undefined && !isPayswapInstallationBarrier(adapter.consentBarrier)) {
      throw new PayswapAdapterRegistrationError(
        `an adapter for a namespaced provider carries a malformed installation barrier (${adapter.provider})`,
      );
    }
    return release;
  };
  return {
    register(adapter) {
      if (sources.has(adapter.provider)) {
        throw new PayswapAdapterRegistrationError(
          `an adapter for provider ${adapter.provider} is already registered (single-writer law)`,
        );
      }
      const release = releaseOf(adapter);
      if (adapter.supportedOperations.length === 0) {
        throw new PayswapAdapterRegistrationError(
          `adapter for ${adapter.provider} declares no supported operations`,
        );
      }
      const unique = new Set(adapter.supportedOperations);
      if (unique.size !== adapter.supportedOperations.length) {
        throw new PayswapAdapterRegistrationError(
          `adapter for ${adapter.provider} declares a duplicated operation`,
        );
      }
      // 快照：之后对原数组的 push/splice 不会影响已注册的权限面；release 取校验后的冻结副本。
      sources.set(
        adapter.provider,
        release === undefined
          ? { ...adapter, supportedOperations: Object.freeze([...unique]) }
          : { ...adapter, release, supportedOperations: Object.freeze([...unique]) },
      );
      adapters.set(adapter.provider, Object.freeze([...unique]));
    },
    resolve(provider) {
      return sources.get(provider) ?? null;
    },
    supports(provider, operation) {
      const declared = adapters.get(provider);
      return declared !== undefined && declared.includes(operation);
    },
  };
}
