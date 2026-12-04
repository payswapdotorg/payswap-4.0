/**
 * PaySwap P7 wave B —— 单一 host 侧执行权威与执行资格门（fail-closed）。
 * （formal handoff §7 stage 7「No component other than the host-owned execution
 * authority may attempt execution」；shared CONTRACT「P7 wave B」；P7 kickoff P7-B。）
 *
 * 法则（normative）：
 * - **单一权威**：本工厂返回的对象只暴露 evaluateExecution —— 无 execute/authorize
 *   面；机会/排序/比较器面永不获得执行或授权能力（结构无外溢）。判定纯确定性：
 *   无 IO、无凭据、无时钟（now 注入）。
 * - **固定序前置链**（fail-closed，只报首个失守阶段 —— 阶段非蕴含）：evidence →
 *   decision → consent → grants → legs；typed 拒绝码闭集见
 *   PAYSWAP_EXECUTION_REFUSAL_CODES。
 * - **各阶段自行复导绿**：永不信任 candidate.state（发现侧摘要）；executable:false
 *   字面量锁是发现侧纪律 —— gate 不解锁任何执行能力（verdict 闭集无 executed 形态）。
 * - **grants 阶段为非消费前置**：只读 ledger.records() 推导 no_grant /
 *   grant_expired / grant_consumed / tuple_deviation —— 消费仅在执行边界的 P1.7
 *   authorizeOperation（P7-C saga）；gate 永不燃烧授权。
 * - **完整绿链 → typed execution_not_provisioned**：P7 无 provider-write 端口；
 *   live gate 由 operator 单独控制（§10）。
 * - 证据新鲜度复用 V12 法则 payswapPartyEvidenceFreshness（不可解析 = stale，
 *   fail-closed）。attempt 携带 workspaceId 时 grant 匹配按 workspace 过滤
 *   （P7-E server journey 交付权威侧上下文）。
 */

import {
  payswapPartyEvidenceFreshness,
  type PayswapGrantLedger,
  type PayswapGrantRecord,
  type PayswapGrantRefusalReason,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";
import type { PayswapRouteVerdict } from "../route/routeEvaluation.js";

export const PAYSWAP_EXECUTION_REFUSAL_CODES = [
  "execution_evidence_missing",
  "execution_decision_missing",
  "execution_consent_outstanding",
  "execution_grant_missing",
  "execution_leg_ineligible",
] as const;
export type PayswapExecutionRefusalCode = (typeof PAYSWAP_EXECUTION_REFUSAL_CODES)[number];

export type PayswapExecutionStage = "evidence" | "decision" | "consent" | "grants" | "legs";

export interface PayswapExecutionEvidenceInput {
  readonly evidenceRef: string;
  readonly verifiedAt?: string;
  readonly observedAt?: string;
  readonly freshnessBoundMs: number;
}

export interface PayswapExecutionAttemptInput {
  readonly now: string;
  readonly attemptedIntent: { readonly intentId: string; readonly intentRevision: number };
  readonly decisionRecord: PayswapOpportunityCandidate;
  readonly evidence: ReadonlyArray<PayswapExecutionEvidenceInput>;
  readonly routeVerdict?: PayswapRouteVerdict;
  /** host 侧解析的 workspace 身份（在场时 grant 匹配按 workspace 过滤）。 */
  readonly workspaceId?: string;
}

export type PayswapExecutionRefusalDetail =
  | { readonly disposition: "absent" | "stale"; readonly evidenceRef?: string }
  | { readonly intentId: string; readonly intentRevision: number; readonly note?: string }
  | { readonly partyKey: string }
  | {
      readonly intentId: string;
      readonly payerPartyKey: string;
      readonly reason: PayswapGrantRefusalReason;
    }
  | {
      readonly routeId?: string;
      readonly legId?: string;
      readonly eligibility?: string;
      readonly note?: string;
    };

export type PayswapExecutionVerdict =
  | {
      readonly kind: "refused";
      readonly code: PayswapExecutionRefusalCode;
      readonly stage: PayswapExecutionStage;
      readonly detail?: PayswapExecutionRefusalDetail;
    }
  | {
      readonly kind: "execution_not_provisioned";
      readonly code: "execution_not_provisioned";
      readonly stagesPassed: readonly PayswapExecutionStage[];
    };

export interface PayswapExecutionAuthority {
  /** 唯一执行尝试面 —— 全绿链仍回答 execution_not_provisioned（§10 端口纪律）。 */
  readonly evaluateExecution: (input: PayswapExecutionAttemptInput) => PayswapExecutionVerdict;
}

export function createPayswapExecutionAuthority(deps: {
  ledger: PayswapGrantLedger;
}): PayswapExecutionAuthority {
  return {
    evaluateExecution(input): PayswapExecutionVerdict {
      // ---- Stage 1: evidence（V12 新鲜度法则，fail-closed）----
      if (input.evidence.length === 0) {
        return refused("execution_evidence_missing", "evidence", { disposition: "absent" });
      }
      for (const entry of input.evidence) {
        if (payswapPartyEvidenceFreshness(entry, input.now) !== "fresh") {
          return refused("execution_evidence_missing", "evidence", {
            disposition: "stale",
            evidenceRef: entry.evidenceRef,
          });
        }
      }

      // ---- Stage 2: decision（attempted intent 被决策记录覆盖 + 存在结算路由）----
      const covers = input.decisionRecord.obligations.some(
        (obligation) =>
          obligation.intentId === input.attemptedIntent.intentId &&
          obligation.intentRevision === input.attemptedIntent.intentRevision,
      );
      if (!covers) {
        return refused("execution_decision_missing", "decision", {
          intentId: input.attemptedIntent.intentId,
          intentRevision: input.attemptedIntent.intentRevision,
          note: "the decision record does not cover the attempted intent identity",
        });
      }
      const route = input.decisionRecord.settlementRoute;
      if (input.decisionRecord.settlementMode !== "route_legs" || route === null) {
        return refused("execution_decision_missing", "decision", {
          intentId: input.attemptedIntent.intentId,
          intentRevision: input.attemptedIntent.intentRevision,
          note:
            "the decision record presents no settlement route (full-offset settlements do not enter the execution authority)",
        });
      }

      // ---- Stage 3: consent（逐 party 重导绿 —— V5/V9 语义，永不信任 state）----
      for (const party of input.decisionRecord.partyOutcomes) {
        if (!party.consentSatisfied) {
          return refused("execution_consent_outstanding", "consent", { partyKey: party.partyKey });
        }
      }

      // ---- Stage 4: grants（非消费前置：只读 records()，永不 authorize）----
      const nowMs = Date.parse(input.now);
      const payers = new Set<string>();
      for (const leg of route.legs) {
        if (leg.payer.kind === "connected-account") payers.add(leg.payer.principalId);
      }
      for (const payer of payers) {
        const obligation = input.decisionRecord.obligations.find((o) => o.payerPartyKey === payer);
        if (obligation === undefined) {
          // 无义务对应的 payer（如补偿桥接腿）fail-closed —— 补偿腿授权是 P7-C 行。
          return refused("execution_grant_missing", "grants", {
            intentId: input.attemptedIntent.intentId,
            payerPartyKey: payer,
            reason: "no_grant",
          });
        }
        const search = findGreenPayswapExecutionGrant({
          records: deps.ledger.records(),
          payer,
          obligation: {
            intentId: obligation.intentId,
            intentRevision: obligation.intentRevision,
            factsDigest: obligation.factsDigest,
          },
          nowMs,
          ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        });
        if (search.kind !== "green") {
          return refused("execution_grant_missing", "grants", {
            intentId: obligation.intentId,
            payerPartyKey: payer,
            reason: search.reason,
          });
        }
      }

      // ---- Stage 5: legs（逐腿重导绿 —— 先命名失守腿，再查整体 feasible）----
      const verdict = input.routeVerdict;
      if (verdict === undefined || verdict.routeId !== route.routeId) {
        return refused("execution_leg_ineligible", "legs", {
          routeId: route.routeId,
          note: "verdict_missing",
        });
      }
      for (const leg of verdict.legs) {
        if (leg.eligibility !== "eligible") {
          return refused("execution_leg_ineligible", "legs", {
            routeId: route.routeId,
            legId: leg.legId,
            eligibility: leg.eligibility,
          });
        }
      }
      if (!verdict.feasible) {
        return refused("execution_leg_ineligible", "legs", {
          routeId: route.routeId,
          note: "verdict_infeasible",
        });
      }

      // ---- 全绿：P7 无 provider-write 端口（§10；live gate 由 operator 单独控制）----
      return {
        kind: "execution_not_provisioned",
        code: "execution_not_provisioned",
        stagesPassed: ["evidence", "decision", "consent", "grants", "legs"],
      };
    },
  };
}

function refused(
  code: PayswapExecutionRefusalCode,
  stage: PayswapExecutionStage,
  detail: PayswapExecutionRefusalDetail,
): PayswapExecutionVerdict {
  return { kind: "refused", code, stage, detail };
}

/** P7-B/C 共享的 grant 匹配单一实现（gate 与 saga 永不漂移）：(principal, intentId,
 * intentRevision[, workspace]) 匹配 + 未消费 + 未过期 + factsDigest 一致 = green；
 * 否则给出确定性 P1.7 reason（no_grant / grant_expired / grant_consumed /
 * tuple_deviation）。 */
export type PayswapGreenGrantSearch =
  | { readonly kind: "green"; readonly record: PayswapGrantRecord }
  | { readonly kind: "refused"; readonly reason: PayswapGrantRefusalReason };

export function findGreenPayswapExecutionGrant(params: {
  records: ReadonlyArray<PayswapGrantRecord>;
  payer: string;
  obligation: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly factsDigest: string;
  };
  nowMs: number;
  workspaceId?: string;
}): PayswapGreenGrantSearch {
  const matching = params.records.filter(
    (record) =>
      record.principal === params.payer &&
      record.tuple.intent !== undefined &&
      record.tuple.intent.intentId === params.obligation.intentId &&
      record.tuple.intent.intentRevision === params.obligation.intentRevision &&
      (params.workspaceId === undefined || record.workspaceId === params.workspaceId),
  );
  if (matching.length === 0) return { kind: "refused", reason: "no_grant" };
  const green = matching.find(
    (record) =>
      record.consumedAt === undefined &&
      record.expiresAt > params.nowMs &&
      record.tuple.intent !== undefined &&
      record.tuple.intent.factsDigest === params.obligation.factsDigest,
  );
  if (green !== undefined) return { kind: "green", record: green };
  for (const record of matching) {
    const recordIntent = record.tuple.intent;
    if (record.consumedAt !== undefined) return { kind: "refused", reason: "grant_consumed" };
    if (record.expiresAt <= params.nowMs) return { kind: "refused", reason: "grant_expired" };
    if (recordIntent === undefined || recordIntent.factsDigest !== params.obligation.factsDigest) {
      return { kind: "refused", reason: "tuple_deviation" };
    }
  }
  return { kind: "refused", reason: "no_grant" };
}
