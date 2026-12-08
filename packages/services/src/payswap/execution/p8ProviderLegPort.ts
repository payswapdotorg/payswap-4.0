/**
 * PaySwap P8 — provider adapter 作为 **P7 腿端口**的实现（唯一执行路径的接缝）。
 *
 * 背景（P8 review Finding 2）：P8 不拥有执行器。P7 的 `PayswapExecutionSaga` 负责
 * 授权消费（`authorizeOperation`，原子）、保序提交与证据；它通过
 * `PayswapExecutionLegPort.submitLeg` 把腿交给 provider。因此 provider adapter 必须
 * 以腿端口的形态出现。
 *
 * 但两个提交契约的字段面不同：P7 的 `PayswapExecutionLegSubmission` 只有
 * `{legId, idempotencyKey, payerPrincipalId, payeeRef, providerOperation, amount,
 * authorizationId, operationId}`，而 P8 的派生命令还带着收款方目的地、canonical 对象
 * 引用与 captureMethod。**不能**从腿提交反推这些字段，也不能只拿腿提交去调用 provider
 * （那会丢失 adapter 真正需要的参数，只能猜）。
 *
 * 因此：规划结果在派发前按 idempotencyKey 登记，腿端口**取回**它并逐项核对，
 * 核对通过才提交。核对失败一律 `failed`，绝不「尽力用现有字段凑一个请求」。
 *
 * 法则（normative）：
 * - **核对先于提交**：legId / operationId / authorizationId / operation 不一致即拒绝 ——
 *   路由与已批准的规划不是同一条腿，是最危险的那类错配。
 * - **金额必须一致**：已批准的命令带金额时，路由腿的金额必须与之相等（十进制比较）。
 *   不一致即拒绝；不允许「以路由为准」或「以规划为准」自行择一。
 * - **命令不带金额是合法的**：`collections.confirm` 与全额退款本就没有自己的金额 ——
 *   此时不比较，读回后再以实际结算额对账。
 * - **adapter 抛出 = unknown**：抛异常前请求可能已送达 provider；绝不当作可重试的
 *   `failed`（那会诱发第二次资金效果）。
 * - 登记表是**进程内参考实现**；崩溃恢复要求宿主把它落在持久账本上（按
 *   idempotencyKey 索引），否则重启后腿端口将取不到规划并如实拒绝（fail closed）。
 */

import {
  comparePayswapAmount,
  toPayswapExecutionLegOutcome,
  type PayswapProviderAdapter,
  type PayswapProviderSubmission,
} from "@zcode/shared/payswap";
import type {
  PayswapExecutionLegOutcome,
  PayswapExecutionLegPort,
  PayswapExecutionLegSubmission,
} from "./executionPort.js";

export const PAYSWAP_LEG_BRIDGE_FAILURE_CODES = [
  "plan_missing_for_leg",
  "plan_leg_mismatch",
  "plan_amount_mismatch",
] as const;
export type PayswapLegBridgeFailureCode = (typeof PAYSWAP_LEG_BRIDGE_FAILURE_CODES)[number];

/** 已批准规划的登记表：按 idempotencyKey 索引（一个 key 一条规划）。 */
export interface PayswapPlannedOperationStore {
  put(submission: PayswapProviderSubmission): void;
  lookup(idempotencyKey: string): PayswapProviderSubmission | null;
  /** 终局已入册后调用；未登记即无操作。 */
  forget(idempotencyKey: string): void;
  size(): number;
}

export function createPayswapPlannedOperationStore(): PayswapPlannedOperationStore {
  const plans = new Map<string, PayswapProviderSubmission>();
  return {
    put(submission) {
      const existing = plans.get(submission.idempotencyKey);
      if (existing !== undefined) {
        // 同一 key 只允许一条规划：覆盖等于让后一个规划顶掉前一个已被批准的意图。
        throw new Error(
          `a plan for idempotency key ${submission.idempotencyKey} is already registered`,
        );
      }
      plans.set(submission.idempotencyKey, submission);
    },
    lookup(idempotencyKey) {
      return plans.get(idempotencyKey) ?? null;
    },
    forget(idempotencyKey) {
      plans.delete(idempotencyKey);
    },
    size() {
      return plans.size;
    },
  };
}

export interface PayswapProviderLegPortDeps {
  readonly adapter: PayswapProviderAdapter;
  readonly plans: PayswapPlannedOperationStore;
}

export function createPayswapProviderLegPort(
  deps: PayswapProviderLegPortDeps,
): PayswapExecutionLegPort {
  return {
    async submitLeg(leg: PayswapExecutionLegSubmission): Promise<PayswapExecutionLegOutcome> {
      const plan = deps.plans.lookup(leg.idempotencyKey);
      if (plan === null) {
        return failed("plan_missing_for_leg", `no approved plan registered for ${leg.legId}`);
      }

      const mismatch = describeMismatch(plan, leg);
      if (mismatch !== null) {
        return failed(mismatch.code, mismatch.detail);
      }

      let outcome: Awaited<ReturnType<PayswapProviderAdapter["submit"]>>;
      try {
        outcome = await deps.adapter.submit(plan);
      } catch (error) {
        // 提交前无法证明请求未送达 —— 只能是 unknown。
        return {
          kind: "unknown",
          note: error instanceof Error ? error.message : "adapter-threw",
        };
      }
      return toPayswapExecutionLegOutcome(outcome);
    },
  };
}

function describeMismatch(
  plan: PayswapProviderSubmission,
  leg: PayswapExecutionLegSubmission,
): { readonly code: PayswapLegBridgeFailureCode; readonly detail: string } | null {
  if (
    plan.legId !== leg.legId ||
    plan.operationId !== leg.operationId ||
    plan.authorizationId !== leg.authorizationId ||
    plan.operation !== leg.providerOperation
  ) {
    return {
      code: "plan_leg_mismatch",
      detail:
        `plan(${plan.legId}/${plan.operationId}/${plan.authorizationId}/${plan.operation}) ` +
        `does not match leg(${leg.legId}/${leg.operationId}/${leg.authorizationId}/${leg.providerOperation})`,
    };
  }

  if (plan.amount !== null) {
    if (plan.amount.currency !== leg.amount.currency) {
      return {
        code: "plan_amount_mismatch",
        detail: `currency plan=${plan.amount.currency} leg=${leg.amount.currency}`,
      };
    }
    if (comparePayswapAmount(plan.amount.value, leg.amount.value) !== 0) {
      return {
        code: "plan_amount_mismatch",
        detail: `amount plan=${plan.amount.value} leg=${leg.amount.value}`,
      };
    }
  }

  return null;
}

function failed(code: PayswapLegBridgeFailureCode, detail: string): PayswapExecutionLegOutcome {
  // P7 的 `failed` 只有一个 reason 字符串：把代码放在前缀，detail 随后 —— 证据里
  // 仍然看得出这是桥接拒绝，而不是 provider 拒绝（后者是 provider_declined:…）。
  return { kind: "failed", reason: `p8_bridge:${code}:${detail}` };
}
