/**
 * PaySwap P8 wave J continuation —— 写面辅助切片（自 writeExecutionFace.ts
 * 抽出的单一职责模块：批准裁决 / 读回事件读取 / finalStatus 派生 / 历史腿投影 /
 * 仅被写面消费 —— 无 IO 之外的依赖，永不倒依赖写面（架构无环）。
 */

import type {
  PayswapApprovalVerdict,
  PayswapFinalStatus,
  PayswapFinalStatusView,
  PayswapResolvedBeneficiary,
  PayswapResolvedTransaction,
  PayswapWriteHostContext,
  PayswapOperationRequest,
  PayswapProposalRecord,
  PayswapProviderSubmitOutcome,
  PayswapOpportunityCandidate,
  PayswapReadBackOutcome,
  PayswapWriteLegProjection,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import {
  comparePayswapAmount,
  derivePayswapFinalStatus,
  payswapFinalStatusViewOf,
} from "@zcode/shared/payswap";
import { resolveTransactionForReversal } from "./transactionBinding.js";
import type { PayswapCapabilityRecord } from "@zcode/services/node";
import {
  payswapRouteEvaluationSchema,
  type PayswapDurableStateProduction,
  type PayswapExecutionSagaVerdict,
  type PayswapRouteVerdict,  type PayswapExecutedLegRecord,
} from "@zcode/services/node";

export function approvalVerdictFromProposals(input: {
  readonly proposals: readonly PayswapProposalRecord[];
  readonly request: PayswapOperationRequest;
  readonly nowMs: number;
}): PayswapApprovalVerdict {
  let sawDenied = false;
  let sawExpired = false;
  for (const proposal of input.proposals) {
    const tuple = proposal.tuple;
    const intentMatches =
      tuple.intent !== undefined &&
      tuple.intent.intentId === input.request.intent.intentId &&
      tuple.intent.intentRevision === input.request.intent.intentRevision &&
      tuple.intent.factsDigest === input.request.intent.factsDigest;
    if (!intentMatches) continue;
    const tupleLeg = tuple.route.legs.find(
      (candidate) => candidate.legId === input.request.intent.legId,
    );
    if (tupleLeg === undefined || tupleLeg.idempotencyKey !== input.request.idempotency.key) continue;
    if (tuple.principal !== input.request.principal.principalId) continue;
    const money = input.request.subject.money;
    if (
      money !== undefined &&
      (tupleLeg.currency !== money.currency ||
        comparePayswapAmount(tupleLeg.amount, money.value) !== 0)
    ) {
      continue;
    }
    if (proposal.status === "approved") {
      return { kind: "approved" };
    }
    if (proposal.status === "denied") sawDenied = true;
    if (proposal.expiresAt <= input.nowMs) sawExpired = true;
  }
  if (sawDenied) return { kind: "denied" };
  if (sawExpired) return { kind: "expired" };
  return { kind: "missing" };
}

/** 该幂等键的最新 read-back 事件（对账裁决的 provider 证据面）。 */
export function latestReadBackEvents(
  durableState: PayswapDurableStateProduction,
  idempotencyKey: string,
): ReadonlyArray<Extract<ReturnType<PayswapDurableStateProduction["evidence"]["records"]>[number], { kind: "read-back" }>> {
  const byKey = new Map<
    string,
    Extract<ReturnType<PayswapDurableStateProduction["evidence"]["records"]>[number], { kind: "read-back" }>
  >();
  for (const record of durableState.evidence.records()) {
    if (record.kind === "read-back" && record.idempotencyKey === idempotencyKey) {
      byKey.set(record.legId, record);
    }
  }
  return [...byKey.values()];
}

/**
 * executed verdict（全部腿 submitted）+ 对账腿裁决 → finalStatus 视图
 * （derivePayswapFinalStatus 的判定次序原样：contradiction > settled > pending >
 * indeterminate > 提交侧）。
 */
function resultKindOf(
  submission: { readonly operation: string; readonly object: { readonly canonicalKind: string } | null },
): "collection" | "charge" | "refund" | "transfer" | "payout" {
  switch (submission.operation) {
    case "collections.create":
      return "collection";
    case "collections.confirm":
    case "collections.capture":
      return (submission.object?.canonicalKind ?? "collection") as "collection" | "charge";
    case "refunds.create":
      return "refund";
    case "transfers.create":
      return "transfer";
    default:
      return "payout";
  }
}

/**
 * executed verdict（全部腿 submitted）+ 对账腿裁决 → finalStatus 视图
 * （derivePayswapFinalStatus 的判定次序原样：contradiction > settled > pending >
 * indeterminate > 提交侧）。
 */
interface ExecutedFinalStatusInput {
  readonly legs: readonly PayswapExecutedLegRecord[];
  readonly reconciledLegs: ReadonlyArray<{ readonly verdict: string; readonly contradiction: boolean }>;
  readonly readBackEvents: ReadonlyArray<{ readonly outcome: string; readonly settledAmount?: { readonly value: string; readonly currency: string }; readonly settledAt?: string; readonly providerRef?: string }>;
  readonly submission: { readonly operation: string; readonly object: { readonly canonicalKind: string } | null };
  readonly nowIso: string;
  /** The plan's provider is a simulated adapter: its confirmation moves no real money. */
  readonly simulated?: boolean;
}

/**
 * A simulated adapter's outcome says so (ui CONTRACT, "Simulated is said"): the status is
 * the provider's answer, the money is not real — never "funds moved" without that word.
 */
export function deriveExecutedFinalStatus(input: ExecutedFinalStatusInput): PayswapFinalStatusView {
  const view = deriveExecutedFinalStatusBase(input);
  if (!input.simulated) return view;
  return {
    ...view,
    userMessage: `Simulated — no real money moved. ${view.userMessage.replace(/confirms the funds moved\./, "confirms the payment.")}`,
  };
}

function deriveExecutedFinalStatusBase(input: ExecutedFinalStatusInput) {
  const submittedOutcome = (leg: PayswapExecutedLegRecord): PayswapProviderSubmitOutcome => ({
    kind: "submitted",
    providerRef: {
      canonicalKind: resultKindOf(input.submission),
      providerObjectId: leg.providerRef ?? leg.idempotencyKey,
    },
    providerStatus: "submitted",
    acknowledgedAt: input.nowIso,
  });
  const firstLeg = input.legs[0];
  const contradiction = input.reconciledLegs.some((candidate) => candidate.contradiction);
  if (contradiction) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      contradiction: true,
    });
  }
  if (input.reconciledLegs.length === 0) {
    // 无本键对账腿（对账面尚未覆盖 —— 例如读回桥诚实 unknown 后未追加裁决）：
    // 按提交侧如实呈现（provider 承认 ≠ 结算）。
    return firstLeg === undefined
      ? derivePayswapFinalStatus({ submission: { kind: "unknown" } })
      : derivePayswapFinalStatus({ submission: submittedOutcome(firstLeg) });
  }
  const settledReadBack = (): PayswapReadBackOutcome | undefined => {
    const settled = input.readBackEvents.find((event) => event.outcome === "settled");
    if (settled === undefined || settled.settledAmount === undefined || settled.settledAt === undefined) {
      return undefined;
    }
    const firstLeg = input.legs[0];
    return {
      kind: "settled",
      providerRef: {
        canonicalKind: resultKindOf(input.submission),
        providerObjectId: settled.providerRef ?? firstLeg?.providerRef ?? "provider-record",
      },
      providerStatus: "settled",
      settledAt: settled.settledAt,
      settledAmount: settled.settledAmount,
    };
  };
  if (
    input.reconciledLegs.every((candidate) => candidate.verdict === "settled") &&
    settledReadBack() !== undefined
  ) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      verdict: "settled",
      readBack: settledReadBack(),
    });
  }
  if (input.reconciledLegs.every((candidate) => candidate.verdict === "failed")) {
    return derivePayswapFinalStatus({
      submission: { kind: "failed", code: firstLeg?.reason ?? "reconciliation_failed" },
      verdict: "failed",
    });
  }
  if (input.reconciledLegs.some((candidate) => candidate.verdict === "open-pending")) {
    return derivePayswapFinalStatus({
      submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
      verdict: "open-pending",
    });
  }
  return derivePayswapFinalStatus({
    submission: firstLeg === undefined ? { kind: "unknown" } : submittedOutcome(firstLeg),
    verdict: "indeterminate",
  });
}

/** 证据账本中该键的历史腿结局 → wire 腿投影（重放臂的诚实投影面）。 */
export function priorLegProjections(
  durableState: PayswapDurableStateProduction,
  idempotencyKey: string,
  payerPrincipalId: string,
): PayswapWriteLegProjection[] {
  const projections: PayswapWriteLegProjection[] = [];
  for (const record of durableState.evidence.records()) {
    if (record.kind === "leg-outcome" && record.idempotencyKey === idempotencyKey) {
      projections.push({
        legId: record.legId,
        idempotencyKey: record.idempotencyKey,
        authorizationId: record.authorizationId,
        payerPrincipalId,
        outcome: record.outcome,
        ...(record.providerRef !== undefined ? { providerRef: record.providerRef } : {}),
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        ...(record.note !== undefined ? { note: record.note } : {}),
      });
    }
  }
  return projections;
}


/** P7 saga 腿记录 → wire 腿投影（no-secrets 字段面逐字对应）。 */
export function projectLeg(leg: PayswapExecutedLegRecord): PayswapWriteLegProjection {
  return {
    legId: leg.legId,
    idempotencyKey: leg.idempotencyKey,
    authorizationId: leg.authorizationId,
    payerPrincipalId: leg.payerPrincipalId,
    outcome: leg.outcome,
    ...(leg.providerRef !== undefined ? { providerRef: leg.providerRef } : {}),
    ...(leg.reason !== undefined ? { reason: leg.reason } : {}),
    ...(leg.note !== undefined ? { note: leg.note } : {}),
  };
}

export function refusal(code: string, message: string, stage?: string): PayswapWriteOutcomeWire {
  return { kind: "refused", refusal: { code, ...(stage !== undefined ? { stage } : {}), message } };
}

/** 重放/恢复臂的诚实结局：已入册终局 + 在册历史腿投影（永不触 provider）。 */
export function replayOutcome(
  status: PayswapFinalStatus,
  payerPrincipalId: string,
  durableState: PayswapDurableStateProduction,
  idempotencyKey: string,
): PayswapWriteOutcomeWire {
  return {
    kind: "executed",
    legs: priorLegProjections(durableState, idempotencyKey, payerPrincipalId),
    finalStatus: payswapFinalStatusViewOf(status),
  };
}

/** 决策记录自带的结算路由裁决 → P7 执行权威 stage 5 的输入（「逐腿重导绿」）。
 *
 * 缺省修复（P8 §6 首次真实走通 host 链时暴露）：写宿主链从不给执行权威携带裁决，
 * 权威恒答 `execution_leg_ineligible / verdict_missing` —— P7 无 provider-write 通路，
 * 此前只有手工构造裁决的电池能满足该 stage。裁决的权威来源 = 决策记录自身的
 * `settlementVerdict`：它与记录**同批**由 P5 `evaluatePayswapRoutes` 导出（逐腿真实
 * eligibility 答案），故与记录自洽 —— 绝不另造裁决、绝不用候选 state 代替。
 * wire 面是松类型记录（shared `z.record(z.string(), z.unknown())`）—— 以 evaluator 自己
 * 的 zod 形状收窄；形状不合法或 routeId 与记录的结算路由不符 = 不带裁决进入引擎
 * （引擎自答 typed `execution_leg_ineligible / verdict_missing` —— fail-closed，永不以
 * 残缺或异路由的裁决放行）。纯函数：无 IO、无时钟。
 */
export function narrowPayswapSettlementVerdict(
  decisionRecord: PayswapOpportunityCandidate,
): PayswapRouteVerdict | undefined {
  const route = decisionRecord.settlementRoute;
  if (route === null) return undefined;
  const parsed = payswapRouteEvaluationSchema.shape.verdicts.element.safeParse(
    decisionRecord.settlementVerdict,
  );
  return parsed.success && parsed.data.routeId === route.routeId ? parsed.data : undefined;
}

/** saga halted 裁决 → wire halted 结局（未知腿 = 未闭合；全腿已决 = 闭合由调用方定）。
 * J-MVP-11（maxFileLines 切片）：投影面自 writeExecutionFace.ts 抽出 —— 字段面逐字不变。 */
export function haltedVerdictOutcome(
  verdict: Extract<PayswapExecutionSagaVerdict, { kind: "halted" }>,
): PayswapWriteOutcomeWire {
  return {
    kind: "halted",
    legs: [...verdict.completed, ...verdict.failed, ...verdict.unknown].map(projectLeg),
    notAttempted: [...verdict.notAttempted],
    ...(verdict.grantRefusal !== undefined
      ? {
          grantRefusal: {
            payerPartyKey: verdict.grantRefusal.payerPartyKey,
            reason: verdict.grantRefusal.reason,
          },
        }
      : {}),
    ...(verdict.evidenceFailure !== undefined
      ? {
          evidenceFailure: {
            stage: verdict.evidenceFailure.stage,
            code: verdict.evidenceFailure.code,
            operationId: verdict.evidenceFailure.operationId,
            ...(verdict.evidenceFailure.legId !== undefined
              ? { legId: verdict.evidenceFailure.legId }
              : {}),
            authorizationId: verdict.evidenceFailure.authorizationId,
            payerPartyKey: verdict.evidenceFailure.payerPartyKey,
          },
        }
      : {}),
  };
}

/** (c) 半 —— host 上下文物化（J-MVP-11 maxFileLines 切片）：请求定形后解析受益方、
 * 事务（reversal 类）与在册提交史，并把全部 host 权威物化为规划门的 host 输入。
 * 法则全文住 writeExecutionFace.ts 模块头与 (c)/(c0)/(d) 段注释 —— 本切片零裁决，
 * 只解析（裁决住绑定/规划门）。 */
export async function assemblePayswapWriteHostContext(input: {
  readonly payerPrincipalId: string;
  readonly payerConnectionId: string;
  readonly payerCapabilityRevision: number;
  readonly grantWorkspaceId: string;
  readonly grantProviderAccountId: string;
  readonly capability: PayswapCapabilityRecord | null;
  readonly connectionMode: "test" | "live";
  readonly environment: "sandbox" | "live";
  readonly request: PayswapOperationRequest;
  readonly legPurpose: string | undefined;
  readonly legCurrency?: string;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly storedPlanAttempt: number | undefined;
  readonly resolveBeneficiary: (input: {
    readonly workspaceId: string;
    readonly recipientId: string;
    readonly revision: number;
  }) => Promise<PayswapResolvedBeneficiary | null> | PayswapResolvedBeneficiary | null;
  readonly resolveTransaction?: (input: {
    readonly connectionId: string;
    readonly providerId: string;
    readonly mode: "test" | "live";
    readonly canonicalKind: "charge" | "collection";
    readonly providerObjectId: string;
  }) => Promise<PayswapResolvedTransaction | null>;
  readonly approvalProposals: () => readonly PayswapProposalRecord[];
  /** durable 证据记录读取半（leg-submitted 计数 —— attempt 派生的输入）。 */
  readonly evidenceRecords: () => ReadonlyArray<{ readonly kind: string; readonly idempotencyKey?: string }>;
}): Promise<{
  readonly hostContext: PayswapWriteHostContext;
  readonly transaction: PayswapResolvedTransaction | null;
}> {
  const beneficiary =
    input.request.subject.kind === "outbound"
      ? await input.resolveBeneficiary({
          workspaceId: input.grantWorkspaceId,
          recipientId: input.request.subject.beneficiary.beneficiaryId,
          revision: input.request.subject.beneficiary.revision,
        })
      : null;
  const priorSubmissionsCount = input
    .evidenceRecords()
    .filter(
      (record) =>
        record.kind === "leg-submitted" && record.idempotencyKey === input.request.idempotency.key,
    ).length;
  // J-FIX-2（TL handoff 2026-12-13 §4）：reversal 类（refunds.create）的事务级
  // 权威解析（抽取模块 transactionBinding.ts —— 只解析不裁决；门答三新码）。
  const transaction = await resolveTransactionForReversal({
    request: input.request,
    payerConnectionId: input.payerConnectionId,
    mode: input.connectionMode,
    resolveTransaction: input.resolveTransaction,
  });
  const hostContext: PayswapWriteHostContext = {
    principal: { principalId: input.payerPrincipalId, workspaceId: input.grantWorkspaceId },
    account: {
      connectionId: input.payerConnectionId,
      providerAccountId: input.grantProviderAccountId,
      capabilityRevision: input.payerCapabilityRevision,
    },
    environment: input.environment,
    capability: input.capability,
    // 目的码（契约 3.0.0 / I24）：权威意图的 purpose —— 取自绑定腿的资格查询（与
    // 资格引擎逐类裁决的同一批约束）。请求没有 purpose 字段；缺省修复（§6 首次端到端
    // 走通时暴露）：不供给则记录带 purpose 限制时能力门答 capability_purpose_unknown。
    ...(input.legPurpose === undefined ? {} : { purpose: input.legPurpose }),
    ...(input.legCurrency === undefined ? {} : { currency: input.legCurrency }),
    beneficiary,
    ...(transaction !== null ? { transaction } : {}),
    fee: null,
    approval: approvalVerdictFromProposals({
      proposals: input.approvalProposals(),
      request: input.request,
      nowMs: input.nowMs,
    }),
    // attempt（缺陷修复）：规划在册时取在册规划的 attempt —— 重问呈递的是同一操作
    // 身份，指纹（planDigestOf 覆盖全部提交字段）必须与在册一致；按证据行数递增会让
    // 合法重问的指纹漂移，被恢复法则误判为 replay_detected。
    attempt: input.storedPlanAttempt ?? priorSubmissionsCount + 1,
  };
  return { hostContext, transaction };
}