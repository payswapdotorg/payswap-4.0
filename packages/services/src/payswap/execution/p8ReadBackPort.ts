/**
 * PaySwap P8 §2A —— P7 读回端口的**生产实现**：经 P8 adapter 读回 provider 权威状态。
 *
 * 法则（normative）：
 * - **P7 的 saga 仍是对账唯一入口**：本模块只实现 host 拥有的
 *   `PayswapExecutionReadBackPort`，供 `reconcilePayswapExecution` 调用 —— 不另建
 *   执行器、不写 provider、不判结算（结算判定在对账侧，P8 §2B 金额法则）。
 * - **身份与引用全部来自 host 侧 durable 事实**：provider/账户/对象引用取自
 *   （1）规划存储（approved plan + 派发收悉的完整 providerRef）与（2）证据账本
 *   （leg-outcome 的 ObjectId）。两者都缺席 → typed unknown，**绝不猜、绝不查无关
 *   账户**（§2A 要求 7）。
 * - **提交收悉 ≠ 结算**：本端口不读提交结果；adapter 的 readBack 是唯一权威面
 *   （§2A 要求 8 —— HTTP 200/201 永远不是结算证据）。
 * - **adapter 抛出 = unknown 证据**：绝不伪装 failed/settled（对账侧同款纪律）。
 * - **账户定位**：adapter 经自己的 `resolveAccount(idempotencyKey)` 依赖定位连接账户
 *   —— host 装配把该函数接到 durable 规划存储（plan.connectedAccountId /
 *   providerAccountId / environment）；装配缺席 = adapter 返回 unknown（fail-closed）。
 */

import type {
  PayswapOperationId,
  PayswapProviderAdapterRegistry,
  PayswapProviderObjectRef,
} from "@zcode/shared/payswap";
import type { PayswapReadBackOutcome as PayswapProviderReadBackOutcome } from "@zcode/shared/payswap";
import type { PayswapPlannedOperationStore } from "./p8ProviderLegPort.js";
import type { PayswapExecutionEvidenceLedger } from "./evidenceLedger.js";
import type { PayswapExecutionReadBackPort, PayswapReadBackOutcome } from "./readBack.js";

export const PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX = "p8_readback:" as const;

export interface PayswapProviderReadBackPortDeps {
  readonly adapters: PayswapProviderAdapterRegistry;
  readonly plans: PayswapPlannedOperationStore;
  /** durable 证据账本 —— 派发引用的兜底事实源（崩溃窗口后仍可定位对象）。 */
  readonly evidence: PayswapExecutionEvidenceLedger;
}

/**
 * 创建 P7 读回端口的 P8 生产实现。
 *
 * 读回定位顺序：
 * 1. 规划存储的派发事实（完整 providerRef —— canonicalKind + ObjectId，腿端口在
 *    submit 收悉后登记）；
 * 2. 证据账本兜底：leg-outcome 的 ObjectId + 操作结果对象的 canonical 类别推导
 *    （confirm/capture 读回的是同一 collection 对象 = plan.object；create/refund/
 *    transfer/payout 的结果类别由操作闭集确定 —— host 侧确定性推导，不是猜测）；
 * 3. 两者皆缺席：不带引用读回 —— adapter 自行决定（Stripe 等没有按幂等键反查的
 *    provider 会如实返回 unknown；绝不猜）。
 */
export function createPayswapProviderReadBackPort(
  deps: PayswapProviderReadBackPortDeps,
): PayswapExecutionReadBackPort {
  return {
    async readBackLeg(params: { readonly idempotencyKey: string }): Promise<PayswapReadBackOutcome> {
      const key = params.idempotencyKey;

      // ---- 1) 规划缺席 = 无法建立身份（fail-closed unknown，零 provider 调用）----
      const plan = deps.plans.lookup(key);
      if (plan === null) {
        return {
          kind: "unknown",
          note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}plan_missing_for_leg`,
        };
      }

      // ---- 2) adapter 缺席 = 无权威读回面 ----
      const adapter = deps.adapters.resolve(plan.provider);
      if (adapter === null) {
        return {
          kind: "unknown",
          note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}adapter_missing:${plan.provider}`,
        };
      }

      // ---- 3) 对象引用解析（durable 规划存储 → 证据账本兜底）----
      const providerRef = resolveProviderObjectRef(deps, plan.operation, key);
      if (plan.provider === "stripe" && plan.operation === "collections.create" &&
          plan.captureMethod === "automatic") {
        const session = providerRef?.providerObjectId;
        // Both stores can be present. Never let one silently replace the
        // Session named by the other, even with another valid cs_ identifier.
        if (providerRef?.canonicalKind !== "collection" || !session || !/^cs_[A-Za-z0-9_]+$/.test(session) ||
            deps.evidence.records().some((row) => row.kind === "leg-outcome" &&
              row.idempotencyKey === key && row.outcome === "submitted" &&
              row.providerRef !== undefined && row.providerRef !== session)) {
          return { kind: "unknown", note: PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX + "checkout_reference_conflict" };
        }
      }

      // ---- 4) 权威读回（adapter 抛出 = unknown 证据）----
      // 随规划入册的 providerReference（2026-12-27 更正 —— Paystack transfer reference
      // 不可由幂等键重算）一并交给 adapter：读回定位用提交时实际发送的值；缺席 =
      // 存量规划，adapter 沿用派生值（legacy lookup）。
      let raw: PayswapProviderReadBackOutcome;
      try {
        raw = await adapter.readBack({
          idempotencyKey: key,
          ...(providerRef === null ? {} : { providerRef }),
          ...(plan.providerReference === undefined ? {} : { providerReference: plan.providerReference }),
        });
      } catch (error) {
        return {
          kind: "unknown",
          note: `${PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX}adapter-threw:${
            error instanceof Error ? error.message : "unknown"
          }`,
        };
      }

      // ---- 5) 共享读回结局 → P7 读回结局（settled 携带实际结算金额，P8 §2B）----
      return mapToExecutionOutcome(raw);
    },
  };
}

/**
 * 对象引用解析。派发事实（完整引用）优先；否则从证据账本的 ObjectId 推导
 * canonical 类别。推导不可能（confirm/capture 无 plan.object、未知操作）= null，
 * 交由 adapter 在无引用面如实回答。
 */
function resolveProviderObjectRef(
  deps: PayswapProviderReadBackPortDeps,
  operation: PayswapOperationId,
  idempotencyKey: string,
): PayswapProviderObjectRef | null {
  const dispatch = deps.plans.dispatch(idempotencyKey);
  if (dispatch !== null) {
    return dispatch.providerRef;
  }
  const objectId = latestDispatchedObjectId(deps.evidence, idempotencyKey);
  if (objectId === null) return null;
  const canonicalKind = resultObjectKind(operation, deps.plans.lookup(idempotencyKey));
  if (canonicalKind === null) return null;
  return { canonicalKind, providerObjectId: objectId };
}

/** 证据账本中该幂等键最近一条带 ObjectId 的 leg-outcome（提交收悉事实）。 */
function latestDispatchedObjectId(
  evidence: PayswapExecutionEvidenceLedger,
  idempotencyKey: string,
): string | null {
  let latest: string | null = null;
  for (const record of evidence.records()) {
    if (
      record.kind === "leg-outcome" &&
      record.idempotencyKey === idempotencyKey &&
      record.outcome === "submitted" &&
      record.providerRef !== undefined
    ) {
      latest = record.providerRef;
    }
  }
  return latest;
}

/**
 * 操作 → 其**结果对象**的 canonical 类别（host 侧确定性推导；provider 无关的闭集）：
 * - confirm/capture 读回目标就是该 collection 对象本身 —— canonicalKind 取
 *   `plan.object`（规划缺对象 = 不可推导）；
 * - 其余操作的结果类别由操作闭集唯一确定。
 */
function resultObjectKind(
  operation: PayswapOperationId,
  plan: { readonly object: PayswapProviderObjectRef | null } | null,
): PayswapProviderObjectRef["canonicalKind"] | null {
  switch (operation) {
    case "collections.create":
      return "collection";
    case "collections.confirm":
    case "collections.capture":
      return plan?.object?.canonicalKind ?? null;
    case "refunds.create":
      return "refund";
    case "transfers.create":
      return "transfer";
    case "payouts.create":
      return "payout";
    default:
      // 读操作不经本桥（既有读路径）；未知写操作 = 不可推导。
      return null;
  }
}

/** 共享读回结局（P8）→ P7 读回结局：字段面同构，providerRef 收敛为 ObjectId 字符串。 */
function mapToExecutionOutcome(raw: PayswapProviderReadBackOutcome): PayswapReadBackOutcome {
  switch (raw.kind) {
    case "settled":
      return {
        kind: "settled",
        providerRef: raw.providerRef.providerObjectId,
        settledAt: raw.settledAt,
        settledAmount: { value: raw.settledAmount.value, currency: raw.settledAmount.currency },
      };
    case "failed":
      return { kind: "failed", reason: raw.reason };
    case "no-record":
      return { kind: "no-record" };
    case "pending":
      return { kind: "pending", note: raw.providerStatus };
    case "unknown":
      return raw.note === undefined ? { kind: "unknown" } : { kind: "unknown", note: raw.note };
  }
}
