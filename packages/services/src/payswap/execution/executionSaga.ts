/**
 * PaySwap P7 wave C —— 协调执行引擎（saga，host 拥有的假 provider 端口）。
 * （formal handoff §7 stage 8「Execution runs only through the coordinated engine,
 * per-leg authorized」；shared CONTRACT「P7 wave C」；P7 kickoff P7-C。）
 *
 * 法则（normative）：
 * 1. **saga 先消费 P7-B 资格门**：executeRoute 先调用 authority.evaluateExecution ——
 *    refused 原样透传（端口零触达、零消费）；execution_not_provisioned（链全绿）是
 *    唯一执行放行信号（gate 闭集永无 executed 形态 —— 执行面只存在于注入端口的
 *    saga）。
 * 2. **顺序**：拓扑（dependsOn）+ legId 确定性并列；依赖环 → typed 拒绝
 *    （execution_leg_ineligible / note dependency_cycle，零提交）。
 * 3. **授权 law**：每 payer 在其首腿提交前才 authorizeOperation（懒惰、原子消费、
 *    恰好一次，operationId 入账）—— 未尝试腿的 grant 永不提前燃烧；幂等键取自该
 *    grant tuple 的 route.legs（绝不重算）；提交携带 authorizationId —— 一用户的
 *    grant 永不提交另一方的腿。
 * 4. **重试 = 同键**：provider 按 idempotencyKey 去重 —— 同键重复提交可观察为同键、
 *    同一后果，绝非第二次资金效果。
 * 5. **部分失败 halt**：失败/未知腿的传递依赖腿永不尝试；独立腿继续；已完成腿永不
 *    回滚（no blind rollback）；unknown ≠ failed —— 保持 unknown 待 P7-D read-back
 *    （端口异常同 unknown，绝不视为可重试失败）；typed halt 报告 completed / failed /
 *    unknown / notAttempted（+ grantRefusal）。
 * 6. **无义务/无 grant 的 payer fail-closed**：participant（补偿桥接）payer 必须持
 *    自己的 grant（覆盖其腿集）；缺席 → 该 payer 首腿前 halt（grantRefusal），端口
 *    零触达 —— 补偿腿授权的正向交付随 participant-grant 签发法则（P7-E）。
 */

import {
  type PayswapGrantLedger,
  type PayswapGrantRecord,
  type PayswapGrantRefusalReason,
} from "@zcode/shared/payswap";
import {
  findGreenPayswapExecutionGrant,
  type PayswapExecutionAttemptInput,
  type PayswapExecutionAuthority,
  type PayswapExecutionRefusalCode,
  type PayswapExecutionRefusalDetail,
  type PayswapExecutionStage,
} from "../authorization/executionAuthority.js";
import type {
  PayswapExecutionLegPort,
  PayswapExecutionLegSubmission,
} from "./executionPort.js";
import type { PayswapExecutionEvidenceLedger } from "./evidenceLedger.js";

export interface PayswapExecutedLegRecord {
  readonly legId: string;
  readonly payerPrincipalId: string;
  readonly idempotencyKey: string;
  readonly authorizationId: string;
  readonly outcome: "submitted" | "failed" | "unknown";
  readonly providerRef?: string;
  readonly reason?: string;
  readonly note?: string;
}

export type PayswapExecutionSagaVerdict =
  | {
      readonly kind: "refused";
      readonly code: PayswapExecutionRefusalCode;
      readonly stage: PayswapExecutionStage;
      readonly detail?: PayswapExecutionRefusalDetail;
    }
  | {
      readonly kind: "halted";
      readonly completed: readonly PayswapExecutedLegRecord[];
      readonly failed: readonly PayswapExecutedLegRecord[];
      readonly unknown: readonly PayswapExecutedLegRecord[];
      readonly notAttempted: readonly string[];
      readonly grantRefusal?: {
        readonly payerPartyKey: string;
        readonly reason: PayswapGrantRefusalReason;
      };
    }
  | { readonly kind: "executed"; readonly legs: readonly PayswapExecutedLegRecord[] };

export interface PayswapExecutionSaga {
  readonly executeRoute: (
    input: PayswapExecutionAttemptInput & { readonly operationId: string },
  ) => Promise<PayswapExecutionSagaVerdict>;
}

export interface PayswapExecutionSagaDependencies {
  readonly authority: PayswapExecutionAuthority;
  readonly ledger: PayswapGrantLedger;
  readonly port: PayswapExecutionLegPort;
  /** 可选证据账本（P7 wave D）：在位时消费/提交/结局事实按序入账；
   * 缺席时行为与 P7-C 完全一致（B/C 电池全绿保护）。 */
  readonly evidence?: PayswapExecutionEvidenceLedger;
}

/**
 * participant（补偿桥接）payer 的 grant 匹配法则：principal === participantId +
 * 未消费 + 未过期 + tuple.route.legs 覆盖其全部腿（补偿腿授权无 obligation ——
 * 与义务 payer 的 intent 绑定匹配法则分立；正向交付随 P7-E 的 participant-grant
 * 签发法则）。
 */
function findGreenParticipantGrant(params: {
  records: ReadonlyArray<PayswapGrantRecord>;
  participantId: string;
  requiredLegIds: ReadonlyArray<string>;
  nowMs: number;
}): PayswapGrantRecord | undefined {
  return params.records.find(
    (record) =>
      record.principal === params.participantId &&
      record.consumedAt === undefined &&
      record.expiresAt > params.nowMs &&
      params.requiredLegIds.every((legId) =>
        record.tuple.route.legs.some((tupleLeg) => tupleLeg.legId === legId),
      ),
  );
}

export function createPayswapExecutionSaga(
  deps: PayswapExecutionSagaDependencies,
): PayswapExecutionSaga {
  return {
    async executeRoute(input): Promise<PayswapExecutionSagaVerdict> {
      const { operationId } = input;

      // ---- 1) P7-B 资格门先行：refused 原样透传（端口零触达、零消费）----
      const gateVerdict = deps.authority.evaluateExecution(input);
      if (gateVerdict.kind === "refused") {
        return {
          kind: "refused",
          code: gateVerdict.code,
          stage: gateVerdict.stage,
          ...(gateVerdict.detail !== undefined ? { detail: gateVerdict.detail } : {}),
        };
      }
      const route = input.decisionRecord.settlementRoute;
      if (route === null) {
        // gate 全绿保证非 null —— defensive fail-closed（闸后漂移）。
        return {
          kind: "refused",
          code: "execution_decision_missing",
          stage: "decision",
          detail: {
            intentId: input.attemptedIntent.intentId,
            intentRevision: input.attemptedIntent.intentRevision,
            note: "settlement route vanished between gate and saga",
          },
        };
      }

      // ---- 2) 拓扑计划（Kahn + legId 确定性并列；依赖环 → typed 拒绝）----
      const legs = [...route.legs].sort((a, b) =>
        a.legId < b.legId ? -1 : a.legId > b.legId ? 1 : 0,
      );
      const byId = new Map(legs.map((leg) => [leg.legId, leg] as const));
      const dependents = new Map<string, string[]>();
      const indegree = new Map<string, number>();
      for (const leg of legs) {
        const legDependencies = leg.dependsOn.filter((dep) => byId.has(dep));
        indegree.set(leg.legId, legDependencies.length);
        for (const dep of legDependencies) {
          dependents.set(dep, [...(dependents.get(dep) ?? []), leg.legId]);
        }
      }
      const order: string[] = [];
      const ready = new Set(
        legs.filter((leg) => (indegree.get(leg.legId) ?? 0) === 0).map((leg) => leg.legId),
      );
      while (ready.size > 0) {
        const next = [...ready].sort()[0]!;
        ready.delete(next);
        order.push(next);
        for (const dependent of dependents.get(next) ?? []) {
          const remaining = (indegree.get(dependent) ?? 1) - 1;
          indegree.set(dependent, remaining);
          if (remaining === 0) ready.add(dependent);
        }
      }
      if (order.length !== legs.length) {
        return {
          kind: "refused",
          code: "execution_leg_ineligible",
          stage: "legs",
          detail: { routeId: route.routeId, note: "dependency_cycle" },
        };
      }

      // ---- 3) 懒惰逐 payer 授权 + 保序提交 ----
      const nowMs = Date.parse(input.now);
      const completed: PayswapExecutedLegRecord[] = [];
      const failed: PayswapExecutedLegRecord[] = [];
      const unknown: PayswapExecutedLegRecord[] = [];
      const notAttempted: string[] = [];
      let grantRefusal: { payerPartyKey: string; reason: PayswapGrantRefusalReason } | undefined;
      const selectedGrants = new Map<string, PayswapGrantRecord>();
      const authorizedGrants = new Map<string, PayswapGrantRecord>();
      const authorizedAuthorizationIds = new Set<string>();
      const participantSearchDone = new Set<string>();
      const barred = new Set<string>();

      const barWithDependents = (failedLegId: string): void => {
        const stack = [...(dependents.get(failedLegId) ?? [])];
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (barred.has(current)) continue;
          barred.add(current);
          for (const deeper of dependents.get(current) ?? []) stack.push(deeper);
        }
      };

      const payerOf = (
        leg: (typeof legs)[number],
      ): { kind: "principal"; id: string } | { kind: "participant"; id: string } | null => {
        if (leg.payer.kind === "connected-account") {
          return { kind: "principal", id: leg.payer.principalId };
        }
        if (leg.payer.kind === "participant-capability") {
          return { kind: "participant", id: leg.payer.participantId };
        }
        return null;
      };

      const legsOfPayer = (kind: "principal" | "participant", id: string): string[] =>
        legs
          .filter((leg) => {
            const payer = payerOf(leg);
            return payer !== null && payer.kind === kind && payer.id === id;
          })
          .map((leg) => leg.legId);

      const failPayer = (
        kind: "principal" | "participant",
        id: string,
        reason: PayswapGrantRefusalReason,
        atLegId: string,
      ): void => {
        grantRefusal = { payerPartyKey: id, reason };
        for (const legId of legsOfPayer(kind, id)) {
          barred.add(legId);
          barWithDependents(legId);
        }
        barred.add(atLegId);
        barWithDependents(atLegId);
      };

      /** 每 payer 恰好一次 authorizeOperation（原子消费；拒绝即 halt 该 payer 的腿）。
       * 消费状态以 ledger 为准 —— authorizedAuthorizationIds 只避免对同一 grant 的
       * 重复 authorize 调用（重复本会被 ledger 拒绝为 grant_consumed）。 */
      const authorizeOnce = (payerKey: string, grant: PayswapGrantRecord): boolean => {
        if (authorizedAuthorizationIds.has(grant.authorizationId)) return true;
        const verdict = deps.ledger.authorizeOperation({
          authorizationId: grant.authorizationId,
          presentedTuple: grant.tuple,
          invocationContext: "interactive_default",
          operationId,
        });
        if (verdict.status !== "authorized") {
          grantRefusal = { payerPartyKey: payerKey, reason: verdict.reason };
          return false;
        }
        authorizedAuthorizationIds.add(grant.authorizationId);
        authorizedGrants.set(payerKey, grant);
        // P7-D 证据：消费事实入账（锚定根事件 —— 同 (operationId, authorizationId)）。
        deps.evidence?.append({
          kind: "authorization-consumed",
          at: input.now,
          operationId,
          authorizationId: grant.authorizationId,
          payerPartyKey: payerKey,
        });
        return true;
      };

      for (const legId of order) {
        const leg = byId.get(legId)!;
        if (barred.has(legId)) {
          notAttempted.push(legId);
          continue;
        }
        const payer = payerOf(leg);
        if (payer === null) {
          // 未知 payer 形态 → fail-closed（该腿及其依赖永不尝试）。
          failPayer("principal", `leg:${legId}`, "no_grant", legId);
          notAttempted.push(legId);
          continue;
        }

        if (payer.kind === "participant") {
          // 补偿桥接 payer：必须持自己的 grant（覆盖其腿集）；正向交付随 P7-E。
          if (!selectedGrants.has(payer.id) && !participantSearchDone.has(payer.id)) {
            participantSearchDone.add(payer.id);
            const participantGrant = findGreenParticipantGrant({
              records: deps.ledger.records(),
              participantId: payer.id,
              requiredLegIds: legsOfPayer("participant", payer.id),
              nowMs,
            });
            if (participantGrant !== undefined) {
              selectedGrants.set(payer.id, participantGrant);
            }
          }
          const participantGrant = selectedGrants.get(payer.id);
          if (participantGrant === undefined) {
            failPayer("participant", payer.id, "no_grant", legId);
            notAttempted.push(legId);
            continue;
          }
          if (!authorizeOnce(payer.id, participantGrant)) {
            notAttempted.push(legId);
            continue;
          }
        } else {
          if (!selectedGrants.has(payer.id)) {
            const obligation = input.decisionRecord.obligations.find(
              (o) => o.payerPartyKey === payer.id,
            );
            if (obligation === undefined) {
              failPayer("principal", payer.id, "no_grant", legId);
              notAttempted.push(legId);
              continue;
            }
            const search = findGreenPayswapExecutionGrant({
              records: deps.ledger.records(),
              payer: payer.id,
              obligation: {
                intentId: obligation.intentId,
                intentRevision: obligation.intentRevision,
                factsDigest: obligation.factsDigest,
              },
              nowMs,
              ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
            });
            if (search.kind !== "green") {
              failPayer("principal", payer.id, search.reason, legId);
              notAttempted.push(legId);
              continue;
            }
            selectedGrants.set(payer.id, search.record);
          }
          if (!authorizeOnce(payer.id, selectedGrants.get(payer.id)!)) {
            notAttempted.push(legId);
            continue;
          }
        }

        const authorizedGrant = authorizedGrants.get(payer.id)!;
        const tupleLeg = authorizedGrant.tuple.route.legs.find(
          (candidateLeg) => candidateLeg.legId === legId,
        );
        if (tupleLeg === undefined) {
          // 授权 tuple 不覆盖其腿 = 流程内漂移 → fail-closed（该 payer 余腿 + 依赖不试）。
          failPayer(payer.kind, payer.id, "tuple_deviation", legId);
          notAttempted.push(legId);
          continue;
        }
        const submission: PayswapExecutionLegSubmission = {
          legId,
          idempotencyKey: tupleLeg.idempotencyKey,
          payerPrincipalId: payer.id,
          payeeRef:
            leg.payee.kind === "verified-recipient"
              ? leg.payee.recipientId
              : leg.payee.kind === "participant-capability"
                ? leg.payee.participantId
                : "",
          providerOperation: leg.providerOperation,
          amount: { value: leg.amount.value, currency: leg.amount.currency },
          authorizationId: authorizedGrant.authorizationId,
          operationId,
        };
        // P7-D 证据：提交事实入账（await 之前 —— 提交 ≠ 结局是合法中间态）。
        deps.evidence?.append({
          kind: "leg-submitted",
          at: input.now,
          operationId,
          legId,
          idempotencyKey: submission.idempotencyKey,
          authorizationId: submission.authorizationId,
          payerPartyKey: payer.id,
          providerOperation: submission.providerOperation,
          amount: submission.amount,
        });
        let outcome: Awaited<ReturnType<PayswapExecutionLegPort["submitLeg"]>>;
        try {
          outcome = await deps.port.submitLeg(submission);
        } catch (error) {
          // 端口异常 = 未知后果（绝不视为可重试失败 —— unknown 待 P7-D read-back）。
          outcome = { kind: "unknown", note: error instanceof Error ? error.message : "port-threw" };
        }
        const record: PayswapExecutedLegRecord = {
          legId,
          payerPrincipalId: payer.id,
          idempotencyKey: submission.idempotencyKey,
          authorizationId: submission.authorizationId,
          outcome: outcome.kind,
          ...(outcome.kind === "submitted" ? { providerRef: outcome.providerRef } : {}),
          ...(outcome.kind === "failed" ? { reason: outcome.reason } : {}),
          ...(outcome.kind === "unknown" && outcome.note !== undefined ? { note: outcome.note } : {}),
        };
        // P7-D 证据：结局事实入账（结局词汇闭集无 settled —— providerRef 不是结算）。
        deps.evidence?.append({
          kind: "leg-outcome",
          at: input.now,
          operationId,
          legId,
          idempotencyKey: submission.idempotencyKey,
          authorizationId: submission.authorizationId,
          outcome: record.outcome,
          ...(record.providerRef !== undefined ? { providerRef: record.providerRef } : {}),
          ...(record.reason !== undefined ? { reason: record.reason } : {}),
          ...(record.note !== undefined ? { note: record.note } : {}),
        });
        if (outcome.kind === "submitted") {
          completed.push(record);
        } else if (outcome.kind === "failed") {
          failed.push(record);
          barWithDependents(legId);
        } else {
          unknown.push(record);
          barWithDependents(legId);
        }
      }

      // ---- 4) 判定：全绿 → executed；任何失败/未知/grant 拒绝 → halted ----
      if (failed.length === 0 && unknown.length === 0 && grantRefusal === undefined) {
        return { kind: "executed", legs: completed };
      }
      return {
        kind: "halted",
        completed,
        failed,
        unknown,
        notAttempted,
        ...(grantRefusal !== undefined ? { grantRefusal } : {}),
      };
    },
  };
}
