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
 */

import type { PayswapProviderSubmitOutcome, PayswapReadBackOutcome } from "./operation-outcome.js";
import type {
  PayswapProviderObjectRef,
  PayswapProviderSubmission,
} from "./operation-contract.js";
import type { PayswapOperationId, PayswapPspProvider } from "./operation-ids.js";

export interface PayswapProviderReadBackRef {
  /** 与提交时**同一**幂等键 —— 读回按幂等身份定位，而不是按可变的状态串。 */
  readonly idempotencyKey: string;
  /** 提交已返回对象引用时同时给出，adapter 可优先按对象 id 直读。 */
  readonly providerRef?: PayswapProviderObjectRef;
}

export interface PayswapProviderAdapter {
  readonly provider: PayswapPspProvider;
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

export interface PayswapProviderAdapterRegistry {
  register(adapter: PayswapProviderAdapter): void;
  resolve(provider: PayswapPspProvider): PayswapProviderAdapter | null;
  /** 派发前的能力询问：provider 声明了 + adapter 实现了，才算可执行。 */
  supports(provider: PayswapPspProvider, operation: PayswapOperationId): boolean;
}

export class PayswapAdapterRegistrationError extends Error {
  readonly code = "adapter_registration_refused";
  constructor(message: string) {
    super(message);
    this.name = "PayswapAdapterRegistrationError";
  }
}

/**
 * 注册表：一个 provider 一个 adapter，重复注册被拒绝（防止两个写者）。
 * `supportedOperations` 在注册时**复制并冻结** —— 调用方事后修改自己的数组
 * （或把它当可变容器用）不得扩大 adapter 的权限面（P8 review Finding 5 附项）。
 */
export function createPayswapProviderAdapterRegistry(): PayswapProviderAdapterRegistry {
  const adapters = new Map<PayswapPspProvider, readonly PayswapOperationId[]>();
  const sources = new Map<PayswapPspProvider, PayswapProviderAdapter>();
  return {
    register(adapter) {
      if (sources.has(adapter.provider)) {
        throw new PayswapAdapterRegistrationError(
          `an adapter for provider ${adapter.provider} is already registered (single-writer law)`,
        );
      }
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
      // 快照：之后对原数组的 push/splice 不会影响已注册的权限面。
      sources.set(adapter.provider, { ...adapter, supportedOperations: Object.freeze([...unique]) });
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
