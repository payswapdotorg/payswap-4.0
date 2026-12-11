/**
 * PaySwap P8 handoff §2D —— P8 请求引用 → 权威 P7 决策记录的 **host 侧绑定解析**。
 *
 * 背景：P7 的 `executeRoute` 需要 `attemptedIntent` + `decisionRecord.settlementRoute`；
 * P8 请求只携带 `{intentId, intentRevision, routeId, legId, factsDigest}` 等引用。
 * 决策记录的权威来源是 host 自己重导的机会/发现管线（opportunity engine —— 由 durable
 * 意图投影 + 收款方/能力/资格证据重算）；**模型提供的决策记录永不作为权威**（本模块
 * 只做绑定验证，不做发现 —— 发现调用方必须用既有权威管线产出 candidate）。
 *
 * 法则（normative）：
 * - **引用对权威逐项复核**：route/leg/intent/revision/digest/provider/operation/payer/
 *   payee/金额/币种/能力修订/授权 tuple/幂等键全部与权威记录比对 —— 任一失配 = typed
 *   拒绝，saga 零触达（§2D 要求 3-6）。
 * - **陈旧即拒绝**：请求断言的 intentRevision/factsDigest 不是权威当前值（或决策
 *   记录的证据快照不含该修订）= `binding_intent_stale` / `binding_route_stale`。
 * - **歧义即拒绝**：route/leg 解析不恰一 = `binding_route_mismatch` /
 *   `binding_leg_missing` / `binding_leg_ambiguous`（§2D 要求 6 —— 绝不猜一条腿）。
 * - **grant tuple 恰一**：green grant 的 authorizationId、幂等键与 tuple 腿必须与
 *   请求一致 —— P8 计划必须派生自同一授权事实（§2D 要求 4）。
 * - **纯决策**：无 IO、无时钟（now 由 caller 供）、无随机；本模块不消费授权
 *   （消费在 saga 的 authorizeOperation —— 恰好一次原子面不变）。
 */

import {
  comparePayswapAmount,
  type PayswapGrantRecord,
  type PayswapMoney,
  type PayswapOperationId,
  type PayswapPspProvider,
} from "@zcode/shared/payswap";
import type { PayswapOpportunityCandidate } from "@zcode/shared/payswap";
import type { PayswapRouteLeg } from "@zcode/shared/payswap";
import {
  findGreenPayswapExecutionGrant,
  type PayswapExecutionAttemptInput,
  type PayswapExecutionEvidenceInput,
} from "../authorization/executionAuthority.js";
import type { PayswapRouteVerdict } from "../route/routeEvaluation.js";

export const PAYSWAP_EXECUTION_BINDING_REFUSAL_CODES = [
  "binding_decision_missing",
  "binding_intent_missing",
  "binding_intent_stale",
  "binding_route_mismatch",
  "binding_route_stale",
  "binding_leg_missing",
  "binding_leg_ambiguous",
  "binding_payer_mismatch",
  "binding_payer_unsupported",
  "binding_provider_mismatch",
  "binding_operation_mismatch",
  "binding_amount_mismatch",
  "binding_beneficiary_mismatch",
  "binding_beneficiary_missing",
  "binding_capability_stale",
  "binding_grant_missing",
  "binding_grant_mismatch",
  "binding_idempotency_mismatch",
] as const;
export type PayswapExecutionBindingRefusalCode = (typeof PAYSWAP_EXECUTION_BINDING_REFUSAL_CODES)[number];

/** P8 请求里与绑定相关的引用与事实（host 在请求边界提取 —— 模型无法夹带权威）。 */
export interface PayswapExecutionBindingRefs {
  readonly intentId: string;
  readonly intentRevision: number;
  readonly routeId: string;
  readonly legId: string;
  readonly factsDigest: string;
  readonly provider: PayswapPspProvider;
  readonly operation: PayswapOperationId;
  readonly principalId: string;
  /** 请求主体的金额（collections.confirm / 全额退款 = null —— 绑定侧不比较）。 */
  readonly subjectMoney: PayswapMoney | null;
  /** 收款方引用（outbound 操作；其余操作 = null）。 */
  readonly beneficiaryId: string | null;
  readonly authorizationId: string;
  readonly capabilityRevision: number;
  readonly idempotencyKey: string;
}

export type PayswapExecutionBindingVerdict =
  | {
      readonly kind: "bound";
      readonly leg: PayswapRouteLeg;
      readonly grant: PayswapGrantRecord;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapExecutionBindingRefusalCode;
      readonly detail?: Readonly<Record<string, unknown>>;
    };

/**
 * 把 P8 请求引用绑定到权威决策记录与 grant tuple。
 * `decisionRecord` 必须是 host 权威管线（opportunity/discovery）重导的当前 candidate。
 *
 * 缺陷修复（§6 首次端到端走通时暴露）—— 重问（`plannedAlready`）：恰一次法则要求
 * 「重问重放在册结局、零 provider 触达」，而首次执行已原子消费 grant，green 不可能
 * 再成立；绑定若坚持 green，恢复决策永不可达，重问恒被 `binding_grant_missing` 拒绝。
 * `plannedAlready` 是 host 事实（该幂等键已在 durable 规划表登记）—— 为 true 时 grant
 * 步接受**同一授权记录**（非 green 亦可；仍须属于本 payer 与本次意图，下方 tuple 检查
 * 原样），绑定的用途只剩「为恢复决策复算同一指纹」。安全性：恢复法则在规划在册状态
 * 下永不答 submit（replay / read-back / 不重提交）；P7 authorizeOperation 的原子消费
 * 仍是唯一执行后盾。
 */
export function verifyPayswapDecisionBinding(input: {
  readonly decisionRecord: PayswapOpportunityCandidate;
  readonly refs: PayswapExecutionBindingRefs;
  readonly grantRecords: readonly PayswapGrantRecord[];
  readonly nowMs: number;
  /** 该幂等键已在 durable 规划表登记（重问）—— 见上：grant 不要求 green。 */
  readonly plannedAlready?: boolean;
}): PayswapExecutionBindingVerdict {
  const { decisionRecord, refs, grantRecords, nowMs } = input;

  // ---- 1) 决策记录必须携带结算路由（full-offset 机会不进入执行权威）----
  if (decisionRecord.settlementMode !== "route_legs" || decisionRecord.settlementRoute === null) {
    return refused("binding_decision_missing", {
      note: "the authoritative decision record presents no settlement route",
    });
  }
  const route = decisionRecord.settlementRoute;

  // ---- 2) intent 覆盖 + digest（陈旧 = 拒绝）----
  const obligation = decisionRecord.obligations.find(
    (o) => o.intentId === refs.intentId && o.intentRevision === refs.intentRevision,
  );
  if (obligation === undefined) {
    return refused("binding_intent_missing", {
      intentId: refs.intentId,
      intentRevision: refs.intentRevision,
      note: "the authoritative decision record does not cover the attempted intent identity",
    });
  }
  if (obligation.factsDigest !== refs.factsDigest) {
    return refused("binding_intent_stale", {
      intentId: refs.intentId,
      intentRevision: refs.intentRevision,
      note: "the presented facts digest does not match the authoritative obligation",
    });
  }
  if (!decisionRecord.evidenceSnapshot.intentRevisions.some((r) => r.intentId === refs.intentId && r.revision === refs.intentRevision)) {
    return refused("binding_route_stale", {
      intentId: refs.intentId,
      intentRevision: refs.intentRevision,
      note: "the decision evidence snapshot does not include the attempted intent revision",
    });
  }

  // ---- 3) route 恰一 ----
  if (route.routeId !== refs.routeId || route.intentId !== refs.intentId) {
    return refused("binding_route_mismatch", {
      routeId: refs.routeId,
      authoritativeRouteId: route.routeId,
    });
  }

  // ---- 4) leg 恰一（绝不猜一条腿）----
  const legs = route.legs.filter((leg) => leg.legId === refs.legId);
  if (legs.length === 0) {
    return refused("binding_leg_missing", { routeId: refs.routeId, legId: refs.legId });
  }
  if (legs.length > 1) {
    return refused("binding_leg_ambiguous", { routeId: refs.routeId, legId: refs.legId });
  }
  const leg = legs[0]!;

  // ---- 5) payer：provider 写的 payer 必须是连接账户（participant 腿是补偿桥）----
  if (leg.payer.kind !== "connected-account") {
    return refused("binding_payer_unsupported", { legId: refs.legId, kind: leg.payer.kind });
  }
  if (leg.payer.principalId !== refs.principalId) {
    return refused("binding_payer_mismatch", {
      authoritative: leg.payer.principalId,
      presented: refs.principalId,
    });
  }
  if (leg.payer.providerId !== refs.provider) {
    return refused("binding_provider_mismatch", {
      authoritative: leg.payer.providerId,
      presented: refs.provider,
    });
  }
  if (leg.payer.capabilityRevision !== refs.capabilityRevision) {
    return refused("binding_capability_stale", {
      authoritative: leg.payer.capabilityRevision,
      presented: refs.capabilityRevision,
    });
  }

  // ---- 6) operation 与金额（双方都携带时才比较 —— 无金额操作交读回对账）----
  if (leg.providerOperation !== refs.operation) {
    return refused("binding_operation_mismatch", {
      authoritative: leg.providerOperation,
      presented: refs.operation,
    });
  }
  if (refs.subjectMoney !== null) {
    if (leg.amount.currency !== refs.subjectMoney.currency) {
      return refused("binding_amount_mismatch", {
        kind: "currency",
        authoritative: leg.amount.currency,
        presented: refs.subjectMoney.currency,
      });
    }
    if (comparePayswapAmount(leg.amount.value, refs.subjectMoney.value) !== 0) {
      return refused("binding_amount_mismatch", {
        kind: "value",
        authoritative: leg.amount.value,
        presented: refs.subjectMoney.value,
      });
    }
  }

  // ---- 7) 收款方：需求表要求收款方的操作必须有已核验 payee 且与请求一致 ----
  if (refs.beneficiaryId === null) {
    // confirm/refund 等无收款方操作：leg payee 语义由 route facts 承载，绑定面不比较。
  } else {
    if (leg.payee.kind !== "verified-recipient") {
      return refused("binding_beneficiary_mismatch", {
        legId: refs.legId,
        kind: leg.payee.kind,
      });
    }
    if (leg.payee.recipientId !== refs.beneficiaryId) {
      return refused("binding_beneficiary_mismatch", {
        authoritative: leg.payee.recipientId,
        presented: refs.beneficiaryId,
      });
    }
  }

  // ---- 8) grant tuple 恰一：green + authorizationId + 幂等键同源 ----
  const payerPrincipalId = leg.payer.principalId;
  const search = findGreenPayswapExecutionGrant({
    records: grantRecords,
    payer: payerPrincipalId,
    obligation: {
      intentId: refs.intentId,
      intentRevision: refs.intentRevision,
      factsDigest: refs.factsDigest,
    },
    nowMs,
  });
  // 重问（plannedAlready）：非 green 的同一授权记录亦可绑 —— 归属（本 payer + 本次
  // 意图）与下方 tuple 检查原样；不拿别人的授权充数。
  const stored = input.plannedAlready === true
    ? grantRecords.find(
        (record) =>
          record.authorizationId === refs.authorizationId &&
          record.principal === payerPrincipalId &&
          record.tuple.intent !== undefined &&
          record.tuple.intent.intentId === refs.intentId &&
          record.tuple.intent.intentRevision === refs.intentRevision,
      )
    : undefined;
  const grant = search.kind === "green" ? search.record : stored;
  if (grant === undefined) {
    return refused("binding_grant_missing", {
      intentId: refs.intentId,
      payerPartyKey: leg.payer.principalId,
      reason: search.kind === "refused" ? search.reason : "no_grant",
    });
  }
  if (grant.authorizationId !== refs.authorizationId) {
    return refused("binding_grant_mismatch", {
      authoritative: grant.authorizationId,
      presented: refs.authorizationId,
    });
  }
  const tupleLeg = grant.tuple.route.legs.find((candidate) => candidate.legId === refs.legId);
  if (tupleLeg === undefined) {
    return refused("binding_grant_mismatch", {
      note: "the grant tuple does not cover the presented leg",
      legId: refs.legId,
    });
  }
  if (tupleLeg.provider !== refs.provider) {
    return refused("binding_provider_mismatch", {
      kind: "tuple",
      authoritative: tupleLeg.provider,
      presented: refs.provider,
    });
  }
  if (tupleLeg.idempotencyKey !== refs.idempotencyKey) {
    return refused("binding_idempotency_mismatch", {
      note: "the presented idempotency key is not the tuple leg's key",
    });
  }
  if (refs.subjectMoney !== null) {
    // tuple 腿的 amount 是十进制字符串、currency 独立成域。
    if (tupleLeg.currency !== refs.subjectMoney.currency || comparePayswapAmount(tupleLeg.amount, refs.subjectMoney.value) !== 0) {
      return refused("binding_amount_mismatch", {
        kind: "tuple",
        authoritative: `${tupleLeg.amount} ${tupleLeg.currency}`,
        presented: `${refs.subjectMoney.value} ${refs.subjectMoney.currency}`,
      });
    }
  }

  return { kind: "bound", leg, grant };
}

function refused(
  code: PayswapExecutionBindingRefusalCode,
  detail?: Readonly<Record<string, unknown>>,
): PayswapExecutionBindingVerdict {
  return { kind: "refused", code, ...(detail === undefined ? {} : { detail }) };
}

/** saga 输入装配（绑定通过后 —— attemptedIntent 永远来自权威记录，不是请求）。 */
export function buildPayswapExecutionAttemptInput(input: {
  readonly decisionRecord: PayswapOpportunityCandidate;
  readonly refs: PayswapExecutionBindingRefs;
  readonly now: string;
  readonly evidence: ReadonlyArray<PayswapExecutionEvidenceInput>;
  readonly workspaceId?: string;
  readonly operationId: string;
  /**
   * 结算路由裁决（P7 执行权威 stage 5「逐腿重导绿」的输入）。缺省修复（P8 §6 首次
   * 真实走通 host 链时暴露）：此前装配面从不携带裁决，权威恒答
   * `execution_leg_ineligible / verdict_missing` —— P7 无 provider-write 通路，只有
   * 手工构造裁决的电池能满足该 stage。裁决必须来自调用方的权威派生（决策记录自带的
   * settlementVerdict = 与记录同批的 P5 evaluator 输出），本函数只透传、绝不自造。
   */
  readonly routeVerdict?: PayswapRouteVerdict;
}): PayswapExecutionAttemptInput & { readonly operationId: string } {
  return {
    now: input.now,
    attemptedIntent: { intentId: input.refs.intentId, intentRevision: input.refs.intentRevision },
    decisionRecord: input.decisionRecord,
    evidence: input.evidence,
    ...(input.routeVerdict === undefined ? {} : { routeVerdict: input.routeVerdict }),
    ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    operationId: input.operationId,
  };
}
