/**
 * PaySwap P8 §6（handoff TL 设计）—— New Task 写管线的桌面 host 链（`submitProviderWrite`）。
 *
 * 组合纪律（TL 设计 4）：本模块**不实现**任何执行/规划/绑定/恢复法则 —— 它按序组合
 * TL-owned 的 services/shared 法则模块（全部经公开入口导入）：机会/发现管线（intent
 * 运行时的 discoverOpportunities —— reader 们用的同一条权威管线）→
 * verifyPayswapDecisionBinding（绑定）→ planPayswapWrite（规划）→
 * decidePayswapRecovery（恢复；指纹空间 = durable 规划表自身的 planDigestOf —— §2C
 * 「指纹复核归恢复决策层」，与 payswap_planned_operations.fingerprint 同一空间，绝不
 * 另立第二指纹空间）→ 租约 claim → plannedOperations.put →
 * durableState.createExecutionSaga（P7 协调执行引擎 —— 唯一执行路径）→
 * durableState.reconcileExecution（权威读回对账）→ 五臂 typed 结局
 * （derivePayswapFinalStatus 映射）。
 *
 * 法则（normative）：
 * - **服务端永不接受第二个写面**：本 face 是 desktop main 的唯一写面；桥的请求 op 闭集
 *   恰一个写 op、服务端 options 恰一个写方法 —— 1:1（shared account-reader-bridge.ts）。
 * - **审批前置**：host 的批准裁决来自既有批准流（proposal records）—— 无已批准
 *   proposal 覆盖该精确规划操作 = typed `approval_required` 结局，**永不执行**。
 * - **审批臂次序**：引用权威优先 —— 不绑定权威记录的请求 = typed 绑定拒绝；仅当引用
 *   逐项绑定而只差授权事实（binding_grant_missing）时，「无已批准 proposal」答
 *   `approval_required`（grant 只由已批准 proposal 铸造，否则该臂永被绑定拒绝遮蔽）。
 * - **恰一次重问**：幂等键已在 durable 规划表登记 = 重问 —— 绑定接受已消费的同一授权
 *   记录（恢复法则在规划在册状态下永不答 submit），attempt 取在册规划的值（指纹不随
 *   重问漂移），结局由恢复决策重放在册结局、零 provider 触达。
 * - **unknown ≠ failed**：腿投影三态原样；恢复的 read_back_before_submit 臂先读回、
 *   绝不盲目重提交。
 * - **零凭据/零 raw provider 面**：凭据解析住装配注入的 adapter（resolveCredential），
 *   wire 永不携带凭据、URL、principal workspace 之外的内部标识。
 * - **principal 永远 host 解析**：resolvedScope 的属主比对（accountRuntimeWiring 法则 8
 *   同款）先于一切 store/凭据触达；非属主 = 抛出 → 桥 reader_error → dispatch
 *   internal_error。
 */

import type {
  PayswapApprovalVerdict,
  PayswapFinalStatus,
  PayswapGrantLedger,
  PayswapOperationRequest,
  PayswapOpportunityCandidate,
  PayswapProviderAdapterRegistry,
  PayswapProviderSubmitOutcome,
  PayswapProposalRecord,
  PayswapReadBackOutcome,
  PayswapResolvedBeneficiary,
  PayswapResolvedTransaction,
  PayswapWriteLegProjection,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  comparePayswapAmount,
  decidePayswapRecovery,
  derivePayswapFinalStatus,
  payswapFinalStatusViewOf,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  planPayswapWrite,
} from "@zcode/shared/payswap";
import { resolveTransactionForReversal } from "./transactionBinding.js";
import {
  createPayswapExecutionAuthority,
  createPayswapProviderLegPort,
  createPayswapProviderReadBackPort,
  planDigestOf,
  payswapRouteEvaluationSchema,
  verifyPayswapDecisionBinding,
  buildPayswapExecutionAttemptInput,
  type PayswapCapabilityRecord,
  type PayswapDurableStateProduction,
  type PayswapExecutedLegRecord,
  type PayswapExecutionBindingRefs,
  type PayswapExecutionEvidenceInput,
  type PayswapIntentRuntime,
  type PayswapRouteVerdict,
} from "@zcode/services/node";

/** 宿主权威的连接事实（环境/能力记录 —— 永不从请求采纳）。 */
export interface PayswapWriteConnectionFacts {
  /** 连接模式 → 环境的权威派生（test → sandbox / live → live）。 */
  readonly mode: "test" | "live";
  readonly providerId: string;
  readonly status: "connected" | "expired" | "revoked";
  readonly capability: PayswapCapabilityRecord | null;
}

/**
 * 写宿主链的 host 注入面（全部 host 权威读取半 —— 本模块零解析逻辑）。
 * 缺任一依赖 = 写面不接线（桥的诚实 reader_error —— 配置事实，法则 4 同款）。
 */
export interface PayswapDesktopWriteExecutionDependencies {
  /** 缺省 = 真实时钟。 */
  readonly now?: () => string;
  /**
   * P7 grant ledger（批准流的唯一铸造路径的**同一实例**的读取口）—— authority/saga 的
   * 授权面与绑定裁决的 records() 读取半（单一账本 —— 永不新建第二实例）。
   */
  readonly grantLedger: () => PayswapGrantLedger;
  /** 批准流 proposal records（approval flow 读取半 —— 批准裁决的唯一权威）。 */
  readonly approvalProposals: () => readonly PayswapProposalRecord[];
  /** 写 adapter 注册表（Stripe 写 adapter 已注册；resolveCredential/resolveAccount 接线）。 */
  readonly resolveAdapterRegistry: () => PayswapProviderAdapterRegistry;
  /** 连接权威事实（账户服务连接记录 + 能力记录推导 —— host 环境派生的输入）。 */
  readonly resolveConnectionFacts: (
    connectionId: string,
  ) => Promise<PayswapWriteConnectionFacts | null> | PayswapWriteConnectionFacts | null;
  /**
   * recipient 解析（durable recipient registry 读取半 → PayswapResolvedBeneficiary）；
   * null = 无已验证修订（规划阶段 typed 拒绝 —— 绝不伪造证据）。
   */
  readonly resolveBeneficiary: (input: {
    readonly workspaceId: string;
    readonly recipientId: string;
    readonly revision: number;
  }) => Promise<PayswapResolvedBeneficiary | null> | PayswapResolvedBeneficiary | null;
  /** J-FIX-2 —— 交易绑定证据读取半（reversal 类必需；法则住 transactionBinding.ts）。 */
  readonly resolveTransaction?: (input: {
    readonly connectionId: string;
    readonly providerId: string;
    readonly mode: "test" | "live";
    readonly canonicalKind: "charge" | "collection";
    readonly providerObjectId: string;
  }) => Promise<PayswapResolvedTransaction | null>;
}

/** 桥 face 的请求上下文（agent host 解析的 scope —— 解析-not-声明）。 */
export interface PayswapWriteFaceContext {
  readonly sessionId: string;
  readonly principalId: string;
  readonly workspaceKey: string;
}

export type PayswapProviderWriteFace = (
  request: PayswapOperationRequest,
  context: PayswapWriteFaceContext,
) => Promise<PayswapWriteOutcomeWire>;

/** P7 saga 腿记录 → wire 腿投影（no-secrets 字段面逐字对应）。 */
function projectLeg(leg: PayswapExecutedLegRecord): PayswapWriteLegProjection {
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

function refusal(code: string, message: string, stage?: string): PayswapWriteOutcomeWire {
  return { kind: "refused", refusal: { code, ...(stage !== undefined ? { stage } : {}), message } };
}

/** 重放/恢复臂的诚实结局：已入册终局 + 在册历史腿投影（永不触 provider）。 */
function replayOutcome(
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

/** 操作 → 其**结果对象**的 canonical 类别（execution/p8ReadBackPort.ts 法则的本地镜像
 * —— 该闭集推导是 host 侧确定性函数；镜像注释指回单一事实源，改动必须同步）。 */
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
 * 决策记录自带的结算路由裁决 → P7 执行权威 stage 5 的输入（「逐腿重导绿」）。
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

export function createPayswapProviderWriteFace(deps: {
  readonly writeExecution: PayswapDesktopWriteExecutionDependencies;
  readonly intentRuntime: PayswapIntentRuntime | null;
  readonly durableState: () => PayswapDurableStateProduction;
}): PayswapProviderWriteFace {
  const now = deps.writeExecution.now ?? (() => new Date().toISOString());

  return async function submitProviderWrite(request, context): Promise<PayswapWriteOutcomeWire> {
    // ---- scope 属主门（accountRuntimeWiring 法则 8 同款）：非属主在任何 store 触达之前抛出 ----
    if (context.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
      throw new Error(
        "payswap provider write: the resolved principal does not own the desktop connection store",
      );
    }
    const durableState = deps.durableState();
    const nowIso = now();
    const nowMs = Date.parse(nowIso);

    // ---- (a) 权威决策记录：既有机会/发现管线（reader 同一条）----
    if (deps.intentRuntime === null) {
      throw new Error(
        "payswap provider write: the intent runtime is not wired on this account runtime",
      );
    }
    const discovery = await deps.intentRuntime.discoverOpportunities(
      request.intent.intentId,
      context.sessionId,
      { principalId: context.principalId, workspaceKey: context.workspaceKey },
    );
    if (discovery.kind === "refused") {
      return refusal(discovery.refusal.code, discovery.refusal.message);
    }
    // 恰一决策记录：obligations 覆盖该 intent 修订 + settlementRoute 携带该腿。
    const covering = discovery.opportunities.filter(
      (candidate) =>
        candidate.settlementMode === "route_legs" &&
        candidate.settlementRoute !== null &&
        candidate.settlementRoute.legs.some((leg) => leg.legId === request.intent.legId) &&
        candidate.obligations.some(
          (o) =>
            o.intentId === request.intent.intentId &&
            o.intentRevision === request.intent.intentRevision,
        ),
    );
    if (covering.length === 0) {
      return refusal(
        "binding_decision_missing",
        "the authoritative opportunity pipeline derives no settlement route covering this leg",
      );
    }
    if (covering.length > 1) {
      return refusal(
        "binding_leg_ambiguous",
        "the authoritative opportunity pipeline derives more than one candidate covering this leg",
      );
    }
    const decisionRecord = covering[0]!;
    const route = decisionRecord.settlementRoute;
    if (route === null) {
      return refusal("binding_decision_missing", "the decision record presents no settlement route");
    }

    // ---- (b) 绑定验证（§2D —— 引用对权威逐项复核）----
    const refs: PayswapExecutionBindingRefs = {
      intentId: request.intent.intentId,
      intentRevision: request.intent.intentRevision,
      routeId: request.intent.routeId,
      legId: request.intent.legId,
      factsDigest: request.intent.factsDigest,
      provider: request.provider,
      operation: request.operation,
      principalId: request.principal.principalId,
      subjectMoney: request.subject.money ?? null,
      beneficiaryId:
        request.subject.kind === "outbound" ? request.subject.beneficiary.beneficiaryId : null,
      authorizationId: request.authorization.authorizationId,
      capabilityRevision: request.account.capabilityRevision,
      idempotencyKey: request.idempotency.key,
    };
    // 重问（§6 恰一次）：该幂等键已在 durable 规划表登记 —— 绑定不要求 green grant
    //（首次执行已原子消费）；绑定的用途 = 为恢复决策复算同一指纹。
    const storedPlan = durableState.plannedOperations.lookup(request.idempotency.key);
    const binding = verifyPayswapDecisionBinding({
      decisionRecord,
      refs,
      grantRecords: deps.writeExecution.grantLedger().records(),
      nowMs,
      ...(storedPlan === null ? {} : { plannedAlready: true }),
    });
    if (binding.kind === "refused") {
      // 审批臂次序（缺陷修复，§6 首次端到端走通时暴露）：binding_grant_missing 且仅此码
      // = 引用已逐项绑定权威记录（绑定面的引用检查全过），只差可执行的授权事实 ——
      // grant 只由已批准 proposal 铸造，故此刻「无已批准 proposal」是 approval_required
      //（结局不是错误；永不执行；零 durable 触达）。其余绑定拒绝 = 引用本身不权威，
      // typed 拒绝优先 —— 陈旧引用不得被改述成「等待批准」。
      if (binding.code === "binding_grant_missing") {
        const approval = approvalVerdictFromProposals({
          proposals: deps.writeExecution.approvalProposals(),
          request,
          nowMs,
        });
        if (approval.kind === "missing") {
          return {
            kind: "approval_required",
            message:
              "No approved proposal covers this exact planned operation. The operation was not executed; request authorization first.",
          };
        }
        if (approval.kind === "denied") {
          return refusal(
            "approval_denied",
            "the proposal covering this exact planned operation was denied",
          );
        }
        if (approval.kind === "expired") {
          return refusal(
            "approval_expired",
            "the proposal covering this exact planned operation expired",
          );
        }
      }
      return refusal(
        binding.code,
        "the request references do not bind the authoritative decision record",
      );
    }
    const { leg, grant } = binding;
    if (leg.payer.kind !== "connected-account") {
      // 皮带扣（绑定面已拒 participant 腿 —— 结构收窄前再守一次）。
      return refusal("binding_payer_unsupported", "the authoritative leg payer is not a connected account");
    }
    const payer = leg.payer;

    // ---- (c) host 上下文（全部 host 权威 —— 环境由连接记录派生，请求无权选择）----
    const connectionFacts = await deps.writeExecution.resolveConnectionFacts(payer.connectionId);
    if (connectionFacts === null) {
      return refusal("account_mismatch", "the payer connection record is absent from the host store");
    }
    const environment = connectionFacts.mode === "test" ? ("sandbox" as const) : ("live" as const);
    const beneficiary =
      request.subject.kind === "outbound"
        ? await deps.writeExecution.resolveBeneficiary({
            workspaceId: grant.workspaceId,
            recipientId: request.subject.beneficiary.beneficiaryId,
            revision: request.subject.beneficiary.revision,
          })
        : null;
    const priorSubmissions = durableState.evidence
      .records()
      .filter(
        (record) =>
          record.kind === "leg-submitted" && record.idempotencyKey === request.idempotency.key,
      );
    // J-FIX-2（TL handoff 2026-12-13 §4）：reversal 类（refunds.create）的事务级
    // 权威解析（抽取模块 transactionBinding.ts —— 只解析不裁决；门答三新码）。
    const transaction = await resolveTransactionForReversal({
      request,
      payerConnectionId: payer.connectionId,
      mode: connectionFacts.mode,
      resolveTransaction: deps.writeExecution.resolveTransaction,
    });
    const hostContext = {
      principal: { principalId: payer.principalId, workspaceId: grant.workspaceId },
      account: {
        connectionId: payer.connectionId,
        providerAccountId: grant.tuple.source.accountId,
        capabilityRevision: payer.capabilityRevision,
      },
      environment,
      capability: connectionFacts.capability,
      // 目的码（契约 3.0.0 / I24）：权威意图的 purpose —— 取自绑定腿的资格查询（与
      // 资格引擎逐类裁决的同一批约束）。请求没有 purpose 字段；缺省修复（§6 首次端到端
      // 走通时暴露）：不供给则记录带 purpose 限制时能力门答 capability_purpose_unknown。
      ...(leg.eligibilityQuery.constraints.purpose === undefined
        ? {}
        : { purpose: leg.eligibilityQuery.constraints.purpose }),
      beneficiary,
      ...(transaction !== null ? { transaction } : {}),
      fee: null,
      approval: approvalVerdictFromProposals({
        proposals: deps.writeExecution.approvalProposals(),
        request,
        nowMs,
      }),
      // attempt（缺陷修复）：规划在册时取在册规划的 attempt —— 重问呈递的是同一操作
      // 身份，指纹（planDigestOf 覆盖全部提交字段）必须与在册一致；按证据行数递增会让
      // 合法重问的指纹漂移，被恢复法则误判为 replay_detected。
      attempt: storedPlan?.attempt ?? priorSubmissions.length + 1,
    };

    // ---- (d) 规划（纯函数 —— 全部门在此复核）----
    const plan = planPayswapWrite({
      request,
      host: hostContext,
      deriveIdempotencyKey: (input) =>
        payswapLegIdempotencyKey(
          { intentId: input.intent.intentId, intentRevision: input.intent.intentRevision },
          input.intent.legId,
        ),
      computeDisclosureDigest: () => payswapTupleDigest(grant.tuple),
      adapters: deps.writeExecution.resolveAdapterRegistry(),
    });
    if (plan.kind === "refused") {
      // 审批臂（TL 设计 4(k)）：无已批准 proposal = approval_required（永不执行）；
      // 否定性裁决（denied / expired / digest_mismatch）= typed refused。
      if (plan.code === "approval_missing") {
        return {
          kind: "approval_required",
          message:
            "No approved proposal covers this exact planned operation. The operation was not executed; request authorization first.",
        };
      }
      return refusal(plan.code, "the write operation was refused at the planning gate", plan.stage);
    }
    const submission = plan.submission;

    // ---- (e) 恢复决策（§2C 指纹空间 = durable 规划表自身的 planDigestOf）----
    const presentedFingerprint = planDigestOf(submission);
    const priorSubmission = durableState.plannedOperations.lookup(submission.idempotencyKey);
    const closingStatusByVerdict: Partial<Record<string, PayswapFinalStatus>> = {
      settled: "settled",
      failed: "failed_not_settled",
      "no-provider-record": "contradiction_needs_operator",
    };
    let storedOutcomeStatus: PayswapFinalStatus | undefined;
    for (const record of durableState.evidence.records()) {
      if (
        record.kind === "reconciliation-verdict" &&
        record.idempotencyKey === submission.idempotencyKey
      ) {
        const mapped = closingStatusByVerdict[record.verdict];
        if (mapped !== undefined) storedOutcomeStatus = mapped;
      }
    }
    const recovery = decidePayswapRecovery({
      presentedFingerprint,
      prior: {
        ...(priorSubmission === null ? {} : { fingerprint: planDigestOf(priorSubmission) }),
        ...(storedOutcomeStatus !== undefined ? { outcomeStatus: storedOutcomeStatus } : {}),
        inFlight: durableState.reservations.holdings().has(submission.idempotencyKey),
      },
    });
    if (recovery.action === "do_not_resubmit") {
      return refusal(
        recovery.code,
        recovery.note ?? "the operation identity is not available for resubmission",
      );
    }
    if (recovery.action === "replay_stored_outcome") {
      return replayOutcome(recovery.status, payer.principalId, durableState, submission.idempotencyKey);
    }

    // ---- (f) 租约 claim（跨进程互斥；held = operation_in_flight typed 拒绝）----
    const claim = durableState.reservations.claim({
      idempotencyKey: submission.idempotencyKey,
      fingerprint: presentedFingerprint,
      at: nowMs,
    });
    if (claim.status === "held") {
      return refusal(
        "operation_in_flight",
        "another attempt holds the reservation for this idempotency key",
      );
    }
    try {
      if (recovery.action === "read_back_before_submit") {
        // 恢复法则：指纹在、结局不在 —— 先按同一身份读回，绝不重新提交。
        const outcome = await createPayswapProviderReadBackPort({
          adapters: deps.writeExecution.resolveAdapterRegistry(),
          plans: durableState.plannedOperations,
          evidence: durableState.evidence,
        }).readBackLeg({ idempotencyKey: submission.idempotencyKey });
        if (outcome.kind === "settled") {
          return replayOutcome("settled", payer.principalId, durableState, submission.idempotencyKey);
        }
        if (outcome.kind === "failed") {
          return replayOutcome(
            "failed_not_settled",
            leg.payer.principalId,
            durableState,
            submission.idempotencyKey,
          );
        }
        // pending / unknown / no-record → 提交侧不可证明未生效 —— 如实答 awaiting
        // read-back（绝不重提交；no-record 交对账重问 —— 永不据此重提交）。
        return {
          kind: "executed",
          legs: priorLegProjections(durableState, submission.idempotencyKey, payer.principalId),
          finalStatus: payswapFinalStatusViewOf(
            outcome.kind === "pending" ? "pending_at_provider" : "unknown_do_not_resubmit",
          ),
        };
      }

      // ---- (g) 规划入册（durable —— 同键异指纹 = plan_replayed typed 拒绝）----
      durableState.plannedOperations.put(submission);

      // ---- (h)+(i) saga（P7 协调执行引擎 —— 唯一执行路径）----
      const adapter = deps.writeExecution.resolveAdapterRegistry().resolve(request.provider);
      if (adapter === null) {
        return refusal("adapter_missing", "no provider adapter is registered for this provider");
      }
      const evidenceInputs: PayswapExecutionEvidenceInput[] = [];
      for (const routeLeg of route.legs) {
        if (routeLeg.payee.kind === "verified-recipient") {
          evidenceInputs.push({
            evidenceRef: routeLeg.payee.identity.evidenceRef,
            ...(routeLeg.payee.identity.verifiedAt !== undefined
              ? { verifiedAt: routeLeg.payee.identity.verifiedAt }
              : {}),
            freshnessBoundMs: routeLeg.payee.freshnessBoundMs,
          });
        }
      }
      const authority = createPayswapExecutionAuthority({ ledger: deps.writeExecution.grantLedger() });
      const saga = durableState.createExecutionSaga({
        authority,
        ledger: deps.writeExecution.grantLedger(),
        port: createPayswapProviderLegPort({
          adapter,
          plans: durableState.plannedOperations,
        }),
      });
      // stage 5「逐腿重导绿」：裁决取决策记录自带的同批 settlementVerdict；收窄失败 =
      // 不带裁决 → 引擎自答 typed execution_leg_ineligible / verdict_missing（fail-closed）。
      const routeVerdict = narrowPayswapSettlementVerdict(decisionRecord);
      const verdict = await saga.executeRoute(
        buildPayswapExecutionAttemptInput({
          decisionRecord,
          refs,
          now: nowIso,
          evidence: evidenceInputs,
          ...(routeVerdict === undefined ? {} : { routeVerdict }),
          workspaceId: grant.workspaceId,
          operationId: submission.operationId,
        }),
      );

      // ---- (j) 权威读回对账（verdict 之后；纯读侧 + 追加）----
      const reconciled = await durableState.reconcileExecution({
        readBack: createPayswapProviderReadBackPort({
          adapters: deps.writeExecution.resolveAdapterRegistry(),
          plans: durableState.plannedOperations,
          evidence: durableState.evidence,
        }),
        now: now(),
      });

      if (verdict.kind === "refused") {
        return refusal(verdict.code, "the coordinated execution engine refused the attempt", verdict.stage);
      }
      if (verdict.kind === "halted") {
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

      // ---- (k) typed 结局：finalStatus 经 derivePayswapFinalStatus（工作区显示面）----
      if (reconciled.kind === "refused") {
        // 对账缺席/篡改 = 诚实 typed 拒绝（提交结局仍以在册证据为准 —— 绝不伪造结算，
        // 也绝不把对账基础设施失败说成资金失败；调用方读回重问，绝不重提交）。
        return refusal(
          reconciled.code,
          "the execution recorded its outcome, but the authoritative reconciliation could not run; do not resubmit",
        );
      }
      const ownReconciledLegs = reconciled.legs.filter(
        (candidate) => candidate.idempotencyKey === submission.idempotencyKey,
      );
      const finalStatus = deriveExecutedFinalStatus({
        legs: verdict.legs,
        reconciledLegs: ownReconciledLegs,
        readBackEvents: latestReadBackEvents(durableState, submission.idempotencyKey),
        submission,
        nowIso,
      });
      const legs = verdict.legs.map(projectLeg);
      const allClosed =
        ownReconciledLegs.length > 0 &&
        ownReconciledLegs.every(
          (candidate) =>
            candidate.verdict === "settled" ||
            candidate.verdict === "failed" ||
            candidate.verdict === "no-provider-record",
        );
      if (allClosed && !ownReconciledLegs.some((candidate) => candidate.contradiction)) {
        return { kind: "reconciled", legs, reconciledLegs: ownReconciledLegs, finalStatus };
      }
      return { kind: "executed", legs, finalStatus };
    } finally {
      durableState.reservations.release(submission.idempotencyKey);
    }
  };
}

/**
 * 批准裁决（TL 设计：批准流 proposal records —— 「exact planned operation」匹配）：
 * identity（intent 绑定 + 腿幂等键 + payer + 金额）逐项一致且 status = approved 的
 * proposal 在场 = approved；否则按最高诚实态回答 missing / denied / expired。
 */
function approvalVerdictFromProposals(input: {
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
function latestReadBackEvents(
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
function deriveExecutedFinalStatus(input: {
  readonly legs: readonly PayswapExecutedLegRecord[];
  readonly reconciledLegs: ReadonlyArray<{ readonly verdict: string; readonly contradiction: boolean }>;
  readonly readBackEvents: ReadonlyArray<{ readonly outcome: string; readonly settledAmount?: { readonly value: string; readonly currency: string }; readonly settledAt?: string; readonly providerRef?: string }>;
  readonly submission: { readonly operation: string; readonly object: { readonly canonicalKind: string } | null };
  readonly nowIso: string;
}) {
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
function priorLegProjections(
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
