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
 * - **核对先于提交**：legId / operationId / authorizationId / operation / 幂等键 /
 *   provider / payer / 收款方 / 路由绑定 不一致即拒绝 —— 路由与已批准的规划不是
 *   同一条腿，是最危险的那类错配（P8 §2E 防御纵深：不替代 P7 grant/tuple 检查）。
 * - **金额必须一致**：已批准的命令带金额时，路由腿的金额与币种必须与之相等
 *   （十进制比较）。不一致即拒绝；不允许「以路由为准」或「以规划为准」自行择一。
 * - **命令不带金额是合法的**：`collections.confirm` 与全额退款本就没有自己的金额 ——
 *   此时不比较，读回后再以实际结算额对账（P8 §2B）。
 * - **release 绑定（P8.3）**：命名空间 provider 的规划带它批准时所依的 release
 *   （`PayswapExtensionReleaseRef`）；adapter 必须编译自同一 release（provider、version、
 *   definition digest、policy revision 四者全等），且该 release 在派发时刻仍是正在运行的
 *   那一个（问 `isReleaseRunning`；宿主未装配 = 拒绝）。内置 provider 的规划不得带
 *   release。更新、暂停、撤销、移除发生在批准之后、派发之前 —— 规划随之作废，零
 *   provider 调用。它是**派发前**的拒绝（`failed`），绝不是 `unknown`：什么都没有送出。
 * - **安装身份（P8.3）**：release 的四个字段标识字节，不标识安装。同一字节包移除后再装
 *   是另一次安装：adapter 装配时所依的安装屏障（`consentBarrier`）与规划批准时所依的必须
 *   相等（`installation_changed`），且记录现行的屏障与它相等 —— 作为 `isReleaseRunning` 的
 *   第二参数一并询问。账户重新授权不是支付批准：旧规划作废，零 provider 调用。暂停与恢复
 *   不动屏障，已批准的规划照常派发。
 * - **派发事实入册**：submit 返回 provider 对象引用时，腿端口把**完整**引用
 *   （canonicalKind + providerObjectId）登记进规划存储 —— P8 读回桥据此定位对象；
 *   崩溃窗口由证据账本兜底（ObjectId 在册）。
 * - **派发先于动作投递**（handoff 2026-12-21 §2A）：可选的客户动作投递只在派发
 *   事实入册之后发生；投递故障被容器接住，绝不降级已收悉结局（unknown 会锁死
 *   读回并诱发第二次资金效果），也绝不丢派发事实。
 * - **adapter 抛出 = unknown**：抛异常前请求可能已送达 provider；绝不当作可重试的
 *   `failed`（那会诱发第二次资金效果）。
 * - 登记表是**进程内参考实现**；生产实现是 durable 规划存储（durableState 专表，
 *   按 idempotencyKey 索引 + 载荷摘要防篡改）。重启后腿端口仍能取回规划与派发引用，
 *   读回先于任何重提交（P8 §2C）。
 */

import {
  PAYSWAP_OPERATION_REQUIREMENTS,
  comparePayswapAmount,
  parsePayswapExtensionReleaseRef,
  parsePayswapProviderId,
  toPayswapExecutionLegOutcome,
  type PayswapExtensionReleaseRef,
  type PayswapOperationId,
  type PayswapProviderAdapter,
  type PayswapProviderObjectRef,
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
  "plan_provider_mismatch",
  "plan_payer_mismatch",
  "plan_destination_mismatch",
  "plan_binding_mismatch",
  "plan_release_missing",
  "plan_release_mismatch",
  "installation_changed",
  "release_not_running",
] as const;
export type PayswapLegBridgeFailureCode = (typeof PAYSWAP_LEG_BRIDGE_FAILURE_CODES)[number];

/** 派发事实：provider 收悉的完整对象引用（读回定位的最小充分事实）。 */
export interface PayswapDispatchOutcomeRecord {
  readonly providerRef: PayswapProviderObjectRef;
  readonly providerStatus: string;
  readonly acknowledgedAt: string;
}

/** 已批准规划的登记表：按 idempotencyKey 索引（一个 key 一条规划）。 */
export interface PayswapPlannedOperationStore {
  put(submission: PayswapProviderSubmission): void;
  lookup(idempotencyKey: string): PayswapProviderSubmission | null;
  /** 派发收悉 provider 对象引用后入账（P8 §2A/§2C —— 读回定位用；进程内参考实现）。 */
  recordDispatch(idempotencyKey: string, outcome: PayswapDispatchOutcomeRecord): void;
  /** 最近一次派发的对象引用（未派发/未收悉 = null）。 */
  dispatch(idempotencyKey: string): PayswapDispatchOutcomeRecord | null;
  /** 终局已入册后调用；未登记即无操作。 */
  forget(idempotencyKey: string): void;
  size(): number;
}

export function createPayswapPlannedOperationStore(): PayswapPlannedOperationStore {
  const plans = new Map<string, PayswapProviderSubmission>();
  const dispatched = new Map<string, PayswapDispatchOutcomeRecord>();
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
    recordDispatch(idempotencyKey, outcome) {
      // 幂等收悉：同一 key 的重复收悉（provider 去重回放）保留**首次**事实 ——
      // 覆盖会让读回定位漂移到第二次响应上。
      if (dispatched.has(idempotencyKey)) return;
      dispatched.set(idempotencyKey, outcome);
    },
    dispatch(idempotencyKey) {
      return dispatched.get(idempotencyKey) ?? null;
    },
    forget(idempotencyKey) {
      plans.delete(idempotencyKey);
      dispatched.delete(idempotencyKey);
    },
    size() {
      return plans.size;
    },
  };
}

export interface PayswapProviderLegPortDeps {
  readonly adapter: PayswapProviderAdapter;
  readonly plans: PayswapPlannedOperationStore;
  /**
   * P8 Windows TL handoff 2026-12-21 §2A —— 客户动作的**投递半**（可选；生产装配
   * 传 durable 动作表 put + 受信窗口刷新）。调用时序是法则：仅在派发事实入册
   * **之后**调用；投递故障（插入失败/通知抛错）被容器接住 —— 绝不追改已收悉结局，
   * 也绝不丢派发事实（读回恢复半可再提取动作）。
   */
  readonly deliverCustomerAction?: (
    action: import("@zcode/shared/payswap").PayswapCustomerNextAction,
  ) => void | Promise<void>;
  /**
   * P8.3 —— 已安装 release 的现状（可选；生产装配传 installed release store 的读取）。
   * 仅当 adapter 服务命名空间 provider 时被问：「这个 release（批准规划所依的那一个）
   * 此刻是否仍是正在运行的那一个，且在规划批准时所依的那一次安装上」。第二个参数是规划
   * 所携带的安装屏障（缺席 = 0）。未装配 = 拒绝派发（fail-closed）；内置三家永不被问。
   */
  readonly isReleaseRunning?: (release: PayswapExtensionReleaseRef, consentBarrier: number) => boolean;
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

      const mismatch = describeMismatch(deps, plan, leg);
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
      if (outcome.kind === "submitted") {
        // P8 §2A/§2C：派发收悉的完整对象引用入册（读回定位）；进程内/durable 存储
        // 各自保证崩溃语义（durable 实现落库，本参考实现随进程消失 → 证据兜底）。
        deps.plans.recordDispatch(leg.idempotencyKey, {
          providerRef: outcome.providerRef,
          providerStatus: outcome.providerStatus,
          acknowledgedAt: outcome.acknowledgedAt,
        });
        // §2A 顺序法则：durable 绑定已成立，才允许可选的动作投递。投递故障被容器
        // 接住 —— 动作未持久化 ≠ 提交未收悉；结局原样返回，读回半可再恢复动作。
        if (outcome.customerAction !== undefined && deps.deliverCustomerAction !== undefined) {
          try {
            await deps.deliverCustomerAction(outcome.customerAction);
          } catch {
            // 动作投递失败不入账本、不改写结局；重启投影/读回恢复可再提取。
          }
        }
      }
      return toPayswapExecutionLegOutcome(outcome);
    },
  };
}

function describeMismatch(
  deps: PayswapProviderLegPortDeps,
  plan: PayswapProviderSubmission,
  leg: PayswapExecutionLegSubmission,
): { readonly code: PayswapLegBridgeFailureCode; readonly detail: string } | null {
  const { adapter } = deps;
  // ---- 身份/路由绑定（P8 §2E：路由与规划不是同一条腿 = 最危险错配）----
  if (
    plan.legId !== leg.legId ||
    plan.operationId !== leg.operationId ||
    plan.authorizationId !== leg.authorizationId ||
    plan.operation !== leg.providerOperation ||
    plan.idempotencyKey !== leg.idempotencyKey ||
    plan.route.legId !== leg.legId
  ) {
    return {
      code: "plan_leg_mismatch",
      detail:
        `plan(${plan.legId}/${plan.operationId}/${plan.authorizationId}/${plan.operation}/` +
        `key=${plan.idempotencyKey}/route-leg=${plan.route.legId}) ` +
        `does not match leg(${leg.legId}/${leg.operationId}/${leg.authorizationId}/` +
        `${leg.providerOperation}/key=${leg.idempotencyKey})`,
    };
  }

  // ---- provider 绑定：adapter 与规划必须同一 provider（宿主装配漂移在桥上断）----
  if (adapter.provider !== plan.provider) {
    return {
      code: "plan_provider_mismatch",
      detail: `adapter serves '${adapter.provider}' but the approved plan is for '${plan.provider}'`,
    };
  }

  // ---- release 绑定（P8.3）：一条已安装 release 上的写，批准时所依的 release 唯一 ----
  //      adapter 必须编译自它（四个字段全等），且它在派发时刻仍是正在运行的那一个。
  //      更新、暂停、撤销、移除都发生在批准之后 —— 规划随之作废，这里断在派发之前。
  const releaseMismatch = describeReleaseMismatch(deps, plan);
  if (releaseMismatch !== null) {
    return releaseMismatch;
  }

  // ---- payer 绑定：规划的 principal 就是 P7 的 payer principal ----
  if (plan.principalId !== leg.payerPrincipalId) {
    return {
      code: "plan_payer_mismatch",
      detail: `plan principal '${plan.principalId}' is not the leg payer '${leg.payerPrincipalId}'`,
    };
  }

  // ---- 收款方绑定（P8 §2E）：操作用已核验收款方时，规划收款方 = P7 payee 引用；
  //      操作按需求表必须有收款方而规划没有 = 规划不完整，拒绝 ----
  const requirement = PAYSWAP_OPERATION_REQUIREMENTS[plan.operation as PayswapOperationId];
  if (plan.beneficiary === null) {
    if (requirement.requiresBeneficiary) {
      return {
        code: "plan_destination_mismatch",
        detail: `${plan.operation} requires a verified beneficiary but the approved plan carries none`,
      };
    }
  } else if (plan.beneficiary.beneficiaryId !== leg.payeeRef) {
    return {
      code: "plan_destination_mismatch",
      detail:
        `plan beneficiary '${plan.beneficiary.beneficiaryId}' is not the leg payee '${leg.payeeRef}'`,
    };
  }

  // ---- 金额绑定：命令带金额时金额+币种都必须一致 ----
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

/**
 * release 绑定（P8.3）。返回 null = release 方面没有拒绝（内置三家，或四字段全等、同一次
 * 安装且仍在运行）。
 * - 内置 provider：规划不得带 release；带了 = 这条规划不是该 adapter 服务的那一类
 *   （`plan_release_mismatch`）。
 * - 命名空间 provider：规划必带 release（`plan_release_missing`）；adapter 必须携带同一
 *   release —— provider、version、definition digest、policy revision 四者全等，形状不合
 *   一律按不相等处理（`plan_release_mismatch`）；最后问宿主它此刻是否仍在运行 —— 未装配
 *   或答否都是 `release_not_running`（fail-closed）。
 */
function describeReleaseMismatch(
  deps: PayswapProviderLegPortDeps,
  plan: PayswapProviderSubmission,
): { readonly code: PayswapLegBridgeFailureCode; readonly detail: string } | null {
  const identity = parsePayswapProviderId(plan.provider);
  if (identity === null || identity.kind === "core") {
    return plan.release === undefined
      ? null
      : {
          code: "plan_release_mismatch",
          detail: `a plan for the built-in provider '${plan.provider}' must not carry a release`,
        };
  }
  const approved = parsePayswapExtensionReleaseRef(plan.release);
  if (approved === null) {
    return {
      code: plan.release === undefined ? "plan_release_missing" : "plan_release_mismatch",
      detail: `the approved plan for '${plan.provider}' carries ${
        plan.release === undefined ? "no release" : "a malformed release"
      }`,
    };
  }
  const compiled = parsePayswapExtensionReleaseRef(deps.adapter.release);
  if (
    compiled === null ||
    compiled.providerId !== approved.providerId ||
    compiled.version !== approved.version ||
    compiled.definitionDigest !== approved.definitionDigest ||
    compiled.policyRevision !== approved.policyRevision
  ) {
    return {
      code: "plan_release_mismatch",
      detail: `the adapter was compiled from ${describeRelease(compiled)} but the approved plan is for ${describeRelease(approved)}`,
    };
  }
  // ---- 安装身份：release 的四个字段标识字节，不标识安装。同一字节包移除后再装是另一次
  //      安装 —— adapter 装配时所依的屏障与规划批准时所依的屏障必须相等（缺席 = 此前从未
  //      移除/撤销 = 0）。不等即拒绝，零 provider 调用。
  const approvedInstallation = plan.consentBarrier ?? 0;
  const compiledInstallation = deps.adapter.consentBarrier ?? 0;
  if (approvedInstallation !== compiledInstallation) {
    return {
      code: "installation_changed",
      detail:
        `the plan was approved under installation ${approvedInstallation} of '${plan.provider}' ` +
        `but this adapter serves installation ${compiledInstallation}: ` +
        `identical bytes installed again are another installation and need a new approval`,
    };
  }
  if (deps.isReleaseRunning === undefined || !deps.isReleaseRunning(approved, approvedInstallation)) {
    return {
      code: "release_not_running",
      detail: `${describeRelease(approved)} is no longer the running release of '${plan.provider}'`,
    };
  }
  return null;
}

function describeRelease(release: PayswapExtensionReleaseRef | null): string {
  return release === null
    ? "no release"
    : `release ${release.providerId}@${release.version} (definition ${release.definitionDigest.slice(0, 12)}, policy revision ${release.policyRevision})`;
}

function failed(code: PayswapLegBridgeFailureCode, detail: string): PayswapExecutionLegOutcome {
  // P7 的 `failed` 只有一个 reason 字符串：把代码放在前缀，detail 随后 —— 证据里
  // 仍然看得出这是桥接拒绝，而不是 provider 拒绝（后者是 provider_declined:…）。
  return { kind: "failed", reason: `p8_bridge:${code}:${detail}` };
}
