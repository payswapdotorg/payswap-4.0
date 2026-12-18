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
  PayswapAuthorizationTuple,
  PayswapFinalStatus,
  PayswapGrantLedger,
  PayswapGrantRecord,
  PayswapOperationRequest,
  PayswapOpportunityCandidate,
  PayswapProviderAdapterRegistry,
  PayswapProposalContinuationRequest,
  PayswapProposalRecord,
  PayswapResolvedBeneficiary,
  PayswapResolvedTransaction,
  PayswapSubmitProviderWriteParams,
  PayswapWriteLegProjection,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PSP_PROVIDERS,
  PAYSWAP_WRITE_OPERATIONS,

  decidePayswapRecovery,

  evaluatePayswapOperationCapability,
  isPayswapProposalContinuationRequest,
  payswapFinalStatusViewOf,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  planPayswapWrite,
} from "@zcode/shared/payswap";
import type { PayswapOperationId, PayswapPspProvider } from "@zcode/shared/payswap";
import { resolveTransactionForReversal } from "./transactionBinding.js";
import {
  approvalVerdictFromProposals,
  deriveExecutedFinalStatus,
  latestReadBackEvents,
  priorLegProjections,
} from "./writeFaceOutcomeHelpers.js";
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
  request: PayswapSubmitProviderWriteParams,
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

// ---------------------------------------------------------------------------
// J-MVP-1（First Windows MVP · 提案引用续接）—— New Task 的 agent 在人批准卡片后
// 只拿得到 proposalId；grant/authorizationId/tuple digest 属于 host 内存事实，任何
// 工具应答都不携带。续接 = agent 只交 proposalId，host 自己把已批准 proposal 展开
// 成全量请求 —— 展开后走同一条绑定/规划/恢复/saga 链，每一步对权威复核。聊天侧
// 没有任何权威输入；猜测的 proposalId 在第一步就 typed 拒绝（unknown 不泄露存在性
// 以外的任何信息）。法则依据 = Windows 支付旅程 §3「受信 host 续接已批准提案」。
// ---------------------------------------------------------------------------

/** 续接解析的阶段一产物（发现/绑定/规划所需全部权威事实 —— 无请求可自供字段）。 */
interface PayswapResolvedProposalContinuation {
  readonly tuple: PayswapAuthorizationTuple;
  readonly grant: PayswapGrantRecord;
  readonly proposal: PayswapProposalRecord;
}

type PayswapProposalContinuationResolution =
  | { readonly kind: "resolved"; readonly continuation: PayswapResolvedProposalContinuation }
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  | { readonly kind: "approval_required"; readonly message: string };

/**
 * 阶段一（发现之前）：proposalId → 在册 proposal → 其铸造的 grant → 权威 tuple。
 * - 未知 proposalId = typed `continuation_proposal_unknown`（永不猜测、永不部分展开）。
 * - pending = `approval_required` 结局（人的决定还没发生 —— 永不执行）；
 *   denied / invalidated = typed `approval_denied`；已过期 = `approval_expired`。
 * - approved 必须能在账本找到同一 tupleDigest + 同一 principal 的 grant（单一铸造
 *   路径的产物）—— 找不到 = `continuation_grant_missing`（诚实拒绝，绝不借用他人
 *   授权）。grant 过期同样答 `approval_expired`。
 * - 本 MVP 的续接只受理 direct 决策路径（授权面只对 direct 路径发卡），tuple 必带
 *   intent 绑定；缺席 = `continuation_intent_missing`。
 */
function resolveProposalContinuation(input: {
  readonly request: PayswapProposalContinuationRequest;
  readonly proposals: readonly PayswapProposalRecord[];
  readonly grantLedger: PayswapGrantLedger;
  readonly nowMs: number;
}): PayswapProposalContinuationResolution {
  const proposal = input.proposals.find((row) => row.proposalId === input.request.proposalId);
  if (proposal === undefined) {
    return {
      kind: "refused",
      code: "continuation_proposal_unknown",
      message:
        "no proposal with the referenced identifier exists in this host session; " +
        "request authorization again and submit only the proposal it returns",
    };
  }
  if (proposal.status === "pending") {
    if (proposal.expiresAt <= input.nowMs) {
      return {
        kind: "refused",
        code: "approval_expired",
        message: "the referenced proposal has expired without a decision; request authorization again",
      };
    }
    return {
      kind: "approval_required",
      message:
        "the referenced proposal is still awaiting the customer's decision on the authorization card; " +
        "submit again only after it has been approved",
    };
  }
  if (proposal.status === "denied" || proposal.status === "invalidated") {
    return {
      kind: "refused",
      code: "approval_denied",
      message: "the referenced proposal was denied or invalidated; request authorization again",
    };
  }
  const grant = input.grantLedger
    .records()
    .filter(
      (row) =>
        row.tupleDigest === proposal.tupleDigest && row.principal === proposal.issuingPrincipal,
    )
    .at(-1);
  if (grant === undefined) {
    return {
      kind: "refused",
      code: "continuation_grant_missing",
      message:
        "the referenced proposal was approved but no grant was minted for it in this host session; " +
        "request authorization again",
    };
  }
  if (input.nowMs >= grant.expiresAt) {
    return {
      kind: "refused",
      code: "approval_expired",
      message: "the grant behind the referenced proposal has expired; request authorization again",
    };
  }
  if (proposal.tuple.intent === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal carries no intent binding and cannot be continued",
    };
  }
  return { kind: "resolved", continuation: { tuple: proposal.tuple, grant, proposal } };
}

/**
 * 阶段二（绑定/连接事实之后）：把续接的权威事实物化为全量请求 —— 与绑定裁决、
 * 规划门、saga 消费的形状逐字段同源（tuple/decision leg/grant），无一字段来自聊天侧。
 * 本 MVP 受理 `collections.create`（automatic 捕获 —— 托管 checkout 路径，J-FIX-13/16/17
 * 的唯一 New Task 收款面）；其余操作 = typed `continuation_operation_unsupported`
 * （诚实拒绝，绝不从 tuple 反推它没携带的事实，如退款目标对象）。
 */
function buildContinuationRequest(input: {
  readonly continuation: PayswapResolvedProposalContinuation;
  readonly routeId: string;
  readonly legProviderOperation: string;
  readonly legCapabilityRevision: number;
  readonly legProviderId: string;
  readonly environment: "sandbox" | "live";
  readonly requestedAt: string;
}): { readonly kind: "ok"; readonly request: PayswapOperationRequest } | {
  readonly kind: "refused";
  readonly code: string;
  readonly message: string;
} {
  const { continuation } = input;
  if (input.legProviderOperation !== "collections.create") {
    return {
      kind: "refused",
      code: "continuation_operation_unsupported",
      message: `proposal continuation is provisioned for collections.create only (got '${input.legProviderOperation}')`,
    };
  }
  const tupleLeg = continuation.tuple.route.legs[0];
  if (tupleLeg === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's authorization tuple carries no route leg",
    };
  }
  if (continuation.tuple.intent === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's authorization tuple carries no intent binding",
    };
  }
  const provider = (PAYSWAP_PSP_PROVIDERS as readonly string[]).includes(tupleLeg.provider)
    ? (tupleLeg.provider as PayswapPspProvider)
    : null;
  if (provider === null) {
    return {
      kind: "refused",
      code: "continuation_provider_unknown",
      message: "the referenced proposal's provider is not a registered PSP",
    };
  }
  const request: PayswapOperationRequest = {
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    operation: "collections.create",
    provider,
    environment: input.environment,
    principal: {
      principalId: continuation.grant.principal,
      workspaceId: continuation.grant.workspaceId,
    },
    account: {
      connectionId: continuation.tuple.source.connectionId,
      providerAccountId: continuation.tuple.source.accountId,
      capabilityRevision: input.legCapabilityRevision,
    },
    subject: {
      kind: "new_collection",
      money: continuation.tuple.amount,
      captureMethod: "automatic",
    },
    fees: {
      basis: "none",
      amount: { value: "0.00", currency: continuation.tuple.amount.currency },
      disclosedAt: input.requestedAt,
    },
    intent: {
      intentId: continuation.tuple.intent.intentId,
      intentRevision: continuation.tuple.intent.intentRevision,
      routeId: input.routeId,
      legId: tupleLeg.legId,
      factsDigest: continuation.tuple.intent.factsDigest,
    },
    authorization: {
      authorizationId: continuation.grant.authorizationId,
      grantId: continuation.grant.authorizationId,
      grantSequence: continuation.grant.sequence,
    },
    approval: {
      approvalId: continuation.proposal.proposalId,
      cardDigest: payswapTupleDigest(continuation.grant.tuple),
    },
    idempotency: { key: tupleLeg.idempotencyKey, derivationVersion: 1 },
    requestedAt: input.requestedAt,
  };
  // 防御性同一性检查（构造面自检 —— 绑定/规划门仍会逐项复核）：
  // tuple 腿的 provider 必须与决策腿一致（授权面同源装配）。
  if (request.provider !== input.legProviderId) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's provider does not match the authoritative decision leg",
    };
  }
  return { kind: "ok", request };
}

/** 续接（或全量）请求的 intent 绑定投影 —— 发现/覆盖过滤的统一输入。 */
function intentBindingOf(
  request: PayswapSubmitProviderWriteParams,
  continuation: PayswapResolvedProposalContinuation | null,
): { intentId: string; intentRevision: number; legId: string } {
  if (continuation !== null) {
    const intent = continuation.tuple.intent;
    if (intent === undefined) {
      throw new Error("payswap provider write: continuation without an intent binding");
    }
    const leg = continuation.tuple.route.legs[0];
    if (leg === undefined) {
      throw new Error("payswap provider write: continuation without a route leg");
    }
    return { intentId: intent.intentId, intentRevision: intent.intentRevision, legId: leg.legId };
  }
  if (isPayswapProposalContinuationRequest(request)) {
    throw new Error("payswap provider write: continuation resolution missing");
  }
  return {
    intentId: request.intent.intentId,
    intentRevision: request.intent.intentRevision,
    legId: request.intent.legId,
  };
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

export function createPayswapProviderWriteFace(deps: {
  readonly writeExecution: PayswapDesktopWriteExecutionDependencies;
  readonly intentRuntime: PayswapIntentRuntime | null;
  readonly durableState: () => PayswapDurableStateProduction;
}): PayswapProviderWriteFace {
  const now = deps.writeExecution.now ?? (() => new Date().toISOString());

  return async function submitProviderWrite(incoming, context): Promise<PayswapWriteOutcomeWire> {
    // ---- scope 属主门（accountRuntimeWiring 法则 8 同款）：非属主在任何 store 触达之前抛出 ----
    if (context.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
      throw new Error(
        "payswap provider write: the resolved principal does not own the desktop connection store",
      );
    }
    const durableState = deps.durableState();
    const nowIso = now();
    const nowMs = Date.parse(nowIso);

    // ---- (a0) J-MVP-1 续接解析（阶段一 —— 发现之前；只认 host 在册事实）----
    const continuation = isPayswapProposalContinuationRequest(incoming)
      ? resolveProposalContinuation({
          request: incoming,
          proposals: deps.writeExecution.approvalProposals(),
          grantLedger: deps.writeExecution.grantLedger(),
          nowMs,
        })
      : null;
    if (continuation !== null && continuation.kind === "refused") {
      return refusal(continuation.code, continuation.message);
    }
    if (continuation !== null && continuation.kind === "approval_required") {
      return { kind: "approval_required", message: continuation.message };
    }
    const continuationResolved = continuation !== null && continuation.kind === "resolved"
      ? continuation.continuation
      : null;
    const intentBinding = intentBindingOf(incoming, continuationResolved);

    // ---- (a) 权威决策记录：既有机会/发现管线（reader 同一条）----
    if (deps.intentRuntime === null) {
      throw new Error(
        "payswap provider write: the intent runtime is not wired on this account runtime",
      );
    }
    const discovery = await deps.intentRuntime.discoverOpportunities(
      intentBinding.intentId,
      context.sessionId,
      { principalId: context.principalId, workspaceKey: context.workspaceKey },
    );
    if (discovery.kind === "refused") {
      return refusal(discovery.refusal.code, discovery.refusal.message);
    }
    // 恰一决策记录：obligations 覆盖该 intent 修订 + settlementRoute 携带该腿。
    const coveringFilter = (candidate: PayswapOpportunityCandidate): boolean =>
      candidate.settlementMode === "route_legs" &&
      candidate.settlementRoute !== null &&
      candidate.settlementRoute.legs.some((leg) => leg.legId === intentBinding.legId) &&
      candidate.obligations.some(
        (o) =>
          o.intentId === intentBinding.intentId &&
          o.intentRevision === intentBinding.intentRevision,
      );
    let covering = discovery.opportunities.filter(coveringFilter);
    if (covering.length === 0 && discovery.opportunities.length === 0) {
      // J-FIX-15（handoff 2026-12-15 §4 —— **A 类：直连 PSP 操作决策**）：机会发现
      // 只覆盖 send 意图且需要 ≥2 意图 —— 普通 PSP 操作（直连收款/退款等）不参与。
      // 空机会（诚实枚举的确定性信号 —— 不是 reader_error）→ 回退直连决策面：
      // 编译好的 intent 在其发送方连接上直接建立**同一机会候选形状**的可信决策
      //（同一 binding/grant/P7 权威栈；绝不第二执行系统、绝不制造第二义务）。
      const direct = await deps.intentRuntime.directOperationDecision(
        intentBinding.intentId,
        context.sessionId,
        { principalId: context.principalId, workspaceKey: context.workspaceKey },
      );
      if (direct.kind === "refused") {
        return refusal(direct.refusal.code, direct.refusal.message);
      }
      covering = direct.opportunities.filter(coveringFilter);
    }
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
    // J-MVP-1：续接路径的引用全部来自 host 在册事实（proposal tuple / 决策腿 /
    // grant）—— 绑定仍逐项复核（引用 ≠ 权威；不一致 = typed 绑定拒绝），但引用的
    // **来源**从请求字段换成权威 tuple。全量请求路径原样（引用来自请求 —— 复核
    // 面即权威裁决面）。
    const fullRequest: PayswapOperationRequest | null = isPayswapProposalContinuationRequest(incoming)
      ? null
      : incoming;
    const decisionLeg =
      route.legs.find((candidate) => candidate.legId === intentBinding.legId) ?? null;
    // J-MVP-1：续接路径的 provider 必须在 PSP 闭集内（tuple 的 wire provider 是宽
    // 字符串 —— 授权面只对已注册 PSP 发卡；闭集外 = typed 拒绝，绝不流入绑定面）。
    const continuationTupleLeg = continuationResolved?.tuple.route.legs[0] ?? null;
    const continuationProvider =
      continuationTupleLeg !== null &&
      (PAYSWAP_PSP_PROVIDERS as readonly string[]).includes(continuationTupleLeg.provider)
        ? (continuationTupleLeg.provider as PayswapPspProvider)
        : null;
    if (continuationResolved !== null && continuationProvider === null) {
      return refusal(
        "continuation_provider_unknown",
        "the referenced proposal's provider is not a registered PSP",
      );
    }
    const continuationOperation =
      decisionLeg !== null &&
      (PAYSWAP_WRITE_OPERATIONS as readonly string[]).includes(decisionLeg.providerOperation)
        ? (decisionLeg.providerOperation as PayswapOperationId)
        : null;
    if (continuationResolved !== null && continuationOperation === null) {
      return refusal(
        "continuation_operation_unsupported",
        "the authoritative decision leg's operation is not an executable write operation",
      );
    }
    const refs: PayswapExecutionBindingRefs = continuationResolved !== null
      ? {
          intentId: intentBinding.intentId,
          intentRevision: continuationResolved.tuple.intent?.intentRevision ?? 0,
          routeId: route.routeId,
          legId: intentBinding.legId,
          factsDigest: continuationResolved.tuple.intent?.factsDigest ?? "",
          provider: continuationProvider!,
          operation: continuationOperation!,
          principalId: continuationResolved.grant.principal,
          subjectMoney: continuationResolved.tuple.amount,
          beneficiaryId: null,
          authorizationId: continuationResolved.grant.authorizationId,
          capabilityRevision:
            decisionLeg !== null && decisionLeg.payer.kind === "connected-account"
              ? decisionLeg.payer.capabilityRevision
              : 0,
          idempotencyKey: continuationResolved.tuple.route.legs[0]?.idempotencyKey ?? "",
        }
      : {
          intentId: fullRequest!.intent.intentId,
          intentRevision: fullRequest!.intent.intentRevision,
          routeId: fullRequest!.intent.routeId,
          legId: fullRequest!.intent.legId,
          factsDigest: fullRequest!.intent.factsDigest,
          provider: fullRequest!.provider,
          operation: fullRequest!.operation,
          principalId: fullRequest!.principal.principalId,
          subjectMoney: fullRequest!.subject.money ?? null,
          beneficiaryId:
            fullRequest!.subject.kind === "outbound"
              ? fullRequest!.subject.beneficiary.beneficiaryId
              : null,
          authorizationId: fullRequest!.authorization.authorizationId,
          capabilityRevision: fullRequest!.account.capabilityRevision,
          idempotencyKey: fullRequest!.idempotency.key,
        };
    // 重问（§6 恰一次）：该幂等键已在 durable 规划表登记 —— 绑定不要求 green grant
    //（首次执行已原子消费）；绑定的用途 = 为恢复决策复算同一指纹。
    const storedPlan = durableState.plannedOperations.lookup(refs.idempotencyKey);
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
        // J-MVP-1：续接路径的 grant 在阶段一已证明在册 —— 该臂构造上不可达；
        // fail-closed 走「missing」= approval_required（诚实：不执行）。
        const approval = fullRequest === null
          ? ({ kind: "missing" } as const)
          : approvalVerdictFromProposals({
              proposals: deps.writeExecution.approvalProposals(),
              request: fullRequest,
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
    // ---- (c0) J-MVP-1 续接展开（阶段二）：权威事实物化为全量请求 ----
    // 连接环境（host 派生）就位后，把续接的 proposal tuple + 决策腿 + grant 物化成
    // 与全量请求同形的操作请求 —— 其后全部下游（受益方/事务/批准裁决/规划/租约/
    // saga/对账）消费同一形状，绑定/规划门仍逐项复核。非续接路径原样透传。
    let request: PayswapOperationRequest;
    if (continuationResolved !== null) {
      const expanded = buildContinuationRequest({
        continuation: continuationResolved,
        routeId: route.routeId,
        legProviderOperation: leg.providerOperation,
        legCapabilityRevision: leg.payer.capabilityRevision,
        legProviderId: leg.payer.providerId,
        environment,
        requestedAt: nowIso,
      });
      if (expanded.kind === "refused") {
        return refusal(expanded.code, expanded.message);
      }
      request = expanded.request;
    } else {
      request = fullRequest!;
    }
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
    // J-FIX-7（TL handoff 2026-12-14 §4）：**charge 级**退款预留 —— 两个不同幂等键
    // 的退款可以为同一笔已授权支付竞争同一份剩余可退额度；幂等互斥不足。reversal
    // 类派发前按「原支付 + 连接」的 scope 键串行化（同一 durable 预留设施 —— 绝不
    // 第二账本）：held = 同支付上的另一退款在飞 → typed 拒绝。终态（含恢复路径的
    // 每个出口）随幂等租约一起释放 —— 下一笔重读证据（外部退款经 amount_refunded
    // 下轮观察即见）。
    const refundScopeKey =
      request.operation === "refunds.create" && transaction !== null
        ? `payswap:refund-scope:${payer.connectionId}:${transaction.providerObjectId}`
        : null;
    // J-FIX-14（handoff 2026-12-15 §7）：**恢复重问不重取 scope 预留** —— 同一
    // 幂等键先前派发的未决效应已把 scope 持有为保护（J-FIX-12 裁决 3 的保留法则
    // + 新的指纹感知 claim 法则：同指纹恢复重问 reclaim）。恢复重问在此直接继承
    // 保护状态：未闭合 → 保持 held（竞争键封死）；闭合 → 释放（见 finally）。
    // 先前派发的判据 = durable 证据史（跨进程 —— 重启不减保护）。
    const priorDispatchedForThisKey = durableState.evidence
      .records()
      .some(
        (record) =>
          record.kind === "leg-submitted" && record.idempotencyKey === submission.idempotencyKey,
      );
    const refundScopeRecovery = refundScopeKey !== null && priorDispatchedForThisKey;
    if (refundScopeKey !== null && !refundScopeRecovery) {
      const scopeClaim = durableState.reservations.claim({
        idempotencyKey: refundScopeKey,
        fingerprint: presentedFingerprint,
        at: nowMs,
      });
      if (scopeClaim.status === "held") {
        // J-FIX-12（#192 裁决 2）：scope held 的早退发生在 try/finally 之前 ——
        // 不先释放本请求已持有的操作级租约 = 同键永久 operation_in_flight。
        // 先释放租约，再诚实拒绝（同键恢复重问可 reclaim，绝不滞留）。
        durableState.reservations.release(submission.idempotencyKey);
        return refusal(
          "transaction_refund_in_flight",
          "another refund against this same payment is currently in flight; re-ask after it settles or fails",
        );
      }
      // J-FIX-12（#192 裁决 1）：证据在预留**之前**读 —— 竞争退款可在两次读之间
      // 完成，第二笔会用旧证据执行。预留获取之后、派发之前，按**新读**重跑剩余
      // 可退门（旧证据永不直接派发；证据缺席 = typed 拒绝，双租约全释放）。
      const freshTransaction = await resolveTransactionForReversal({
        request,
        payerConnectionId: payer.connectionId,
        mode: connectionFacts.mode,
        resolveTransaction: deps.writeExecution.resolveTransaction,
      });
      // J-FIX-18（handoff §3）：**canonical charge 一致性** —— 锁定的 scope 键锚定
      // 第一次读的 charge；预留获取后的新读若解析到**另一** canonical charge（竞争
      // 关联/漂移），本操作的释放权不属于这个 scope —— 双租约全释放 + typed 拒绝
      //（只有 owning operation 能释放自己的 charge 预留 —— 漂移即绝不代他释放）。
      if (
        refundScopeKey !== null &&
        transaction !== null &&
        freshTransaction !== null &&
        freshTransaction.providerObjectId !== transaction.providerObjectId
      ) {
        durableState.reservations.release(submission.idempotencyKey);
        durableState.reservations.release(refundScopeKey);
        return refusal(
          "transaction_binding_invalid",
          "the refreshed canonical charge drifted from the locked charge inside the reservation; nothing was dispatched, this operation's own claim was released, and no other charge's reservation was touched",
        );
      }
      const reversalGate = evaluatePayswapOperationCapability({
        environment,
        operation: request.operation,
        record: connectionFacts.capability,
        expectedConnectionId: payer.connectionId,
        expectedProviderId: request.provider,
        expectedRevision: request.account.capabilityRevision,
        ...(request.subject.money !== undefined && request.subject.money !== null
          ? { money: request.subject.money }
          : {}),
        purpose: leg.eligibilityQuery.constraints.purpose ?? "business_payment",
        beneficiaryRequired: false,
        beneficiary: null,
        transactionRequired: true,
        transaction: freshTransaction,
      });
      if (freshTransaction === null || reversalGate.kind === "refused") {
        durableState.reservations.release(submission.idempotencyKey);
        durableState.reservations.release(refundScopeKey);
        if (freshTransaction === null) {
          return refusal(
            "transaction_binding_missing",
            "the refund target could not be re-resolved inside the charge-level reservation; nothing was dispatched",
          );
        }
        return refusal(
          reversalGate.kind === "refused" ? reversalGate.code : "transaction_binding_missing",
          "the refund gate failed revalidation inside the charge-level reservation (a competing refund may have settled between the two evidence reads); nothing was dispatched",
        );
      }
    }
    // J-FIX-12（#192 裁决 3）+ J-FIX-14 + J-FIX-18（handoff 2026-12-16 §3）：scope
    // 预留的释放法则 ——
    // - 本次恢复重问（继承保护）：闭合 → 释放；未闭合 → 保持 held。
    // - 首次尝试：闭合 → 释放；**未派发（durable 证据史无本键的 leg-submitted ——
    //   规划入册旗在 saga 之前置位，决非派发证明；引擎的 pre-dispatch typed 拒绝
    //   = 可证明零 provider 触达 → 必须释放自身预留，绝不滞留保护）** → 释放；
    //   派发后未决 → 保持 held。
    // 释放判据在 finally **现派** durable 证据史（派发与否由证据回答，绝不留给
    // 调用局部的旗）+ 本轮权威结局（outcomeClosed）。
    let outcomeClosed = false;
    try {
      if (recovery.action === "read_back_before_submit") {
        // 恢复法则：指纹在、结局不在 —— 先按同一身份读回，绝不重新提交。
        const outcome = await createPayswapProviderReadBackPort({
          adapters: deps.writeExecution.resolveAdapterRegistry(),
          plans: durableState.plannedOperations,
          evidence: durableState.evidence,
        }).readBackLeg({ idempotencyKey: submission.idempotencyKey });
        if (outcome.kind === "settled") {
          outcomeClosed = true;
          return replayOutcome("settled", payer.principalId, durableState, submission.idempotencyKey);
        }
        if (outcome.kind === "failed") {
          outcomeClosed = true;
          return replayOutcome(
            "failed_not_settled",
            leg.payer.principalId,
            durableState,
            submission.idempotencyKey,
          );
        }
        // pending / unknown / no-record → 提交侧不可证明未生效 —— 如实答 awaiting
        // read-back（绝不重提交；no-record 交对账重问 —— 永不据此重提交）。
        // 结局未决 → scope 预留保持 held（裁决 3）。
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
      // J-FIX-15（§4 直连路径）：direct 决策的 self-leg（payer = payee = 同一
      // connected-account）没有外部承诺 —— 权威证据 = **连接商户自身的已验证身份**
      //（J-FIX-3 同源：读回 providerAccountId；declaredAt + eligibility staleness
      // 上界 = 与资格引擎同一新鲜度法则）。无此证据 = 权威 stage 1 fail-closed。
      if (
        evidenceInputs.length === 0 &&
        connectionFacts.capability !== null &&
        route.legs.every(
          (routeLeg) =>
            routeLeg.payer.kind === "connected-account" &&
            routeLeg.payee.kind === "connected-account" &&
            routeLeg.payer.connectionId === routeLeg.payee.connectionId,
        ) &&
        route.legs.length > 0
      ) {
        evidenceInputs.push({
          evidenceRef: `provider-read-back:${connectionFacts.capability.evidence?.providerAccountId ?? "unknown"}`,
          verifiedAt: connectionFacts.capability.declaredAt,
          freshnessBoundMs: 24 * 60 * 60 * 1000,
        });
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
        // 派发后的引擎拒绝 = 腿状态未闭合 —— scope 预留保持 held（裁决 3）。
        return refusal(verdict.code, "the coordinated execution engine refused the attempt", verdict.stage);
      }
      if (verdict.kind === "halted") {
        // halted：只要存在 unknown 腿 = 未闭合 → scope 保持 held；全腿已决 = 闭合。
        if (verdict.unknown.length === 0) outcomeClosed = true;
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
        // 对账未跑成 = 结局未闭合 → scope 保持 held（裁决 3）。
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
        outcomeClosed = true;
        return { kind: "reconciled", legs, reconciledLegs: ownReconciledLegs, finalStatus };
      }
      // executed（对账未全闭合 / 有矛盾）= 未决 → scope 保持 held（裁决 3）。
      return { kind: "executed", legs, finalStatus };
    } finally {
      durableState.reservations.release(submission.idempotencyKey);
      // J-FIX-7 + J-FIX-12 + J-FIX-14：charge 级预留的释放法则 ——
      // - 恢复重问（先前派发的未决效应在保护中）：**只有本轮权威闭合才释放**；
      //   未闭合保持 held（局部 dispatch 旗绝不释放先前效应）。
      // - 首次尝试：闭合 → 释放；零派发（无网络触达，也无先前派发）→ 释放；
      //   派发后未决 → 保持 held。
      // 判据 = outcomeClosed（本轮权威结局）+ durable 史（priorDispatchedForThisKey
      // —— 跨进程），绝不用调用局部的 dispatch 旗释放先前派发的未决效应。
      if (refundScopeKey !== null) {
        if (refundScopeRecovery) {
          if (outcomeClosed) durableState.reservations.release(refundScopeKey);
        } else {
          // J-FIX-18：派发判据 = durable 证据史**现派**（本键的 leg-submitted 在场 =
          // provider 触达已发生；缺席 = pre-dispatch typed 拒绝/零触达 —— 释放自身
          // 预留，保护不泄漏、也不滞留）。本轮未闭合且已派发 = 保持 held。
          const dispatchedForThisKey = durableState.evidence
            .records()
            .some(
              (record) =>
                record.kind === "leg-submitted" && record.idempotencyKey === submission.idempotencyKey,
            );
          if (outcomeClosed || !dispatchedForThisKey) {
            durableState.reservations.release(refundScopeKey);
          }
        }
      }
    }
  };
}

/**
 * 批准裁决（TL 设计：批准流 proposal records —— 「exact planned operation」匹配）：
 * identity（intent 绑定 + 腿幂等键 + payer + 金额）逐项一致且 status = approved 的
 * proposal 在场 = approved；否则按最高诚实态回答 missing / denied / expired。
 */
