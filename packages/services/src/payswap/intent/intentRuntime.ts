/**
 * PaySwap P5 wave A2 —— intent 运行时（services 侧；desktop main 装配，D3）。
 *
 * compile_intent / check_intent_eligibility 的生产编排半：host 作用域解析 →
 * 证据解析 → compilePayswapIntent → intentRegistry.declare → no-secrets wire
 * 投影；check = scope 复核 → check 时刻最新能力记录 → eligibility 引擎。
 * 拒绝/澄清语义是编译器的（七枚闭集）—— 本模块只映射臂，永不复制裁决。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **principal 永远 host 解析**（D4）：resolvePrincipal(sessionId) 是唯一
 *    principalId 来源；模型陈述永不是 principal。compile 侧解析不出 = 宿主
 *    装配错误 → 抛出（桥映射 reader_error）；check 侧解析不出 / 未知 intentId /
 *    跨 scope 同答 intent_unknown（absence is not disclosure —— 不区分
 *    「不存在」「不在本 scope」「会话不可解析」，不泄露存在性）。
 * 2. **scope 法则**：scope = (principalId, workspaceKey) 由 host 从已解析会话
 *    解析；compile 产物按 intentId 索引 scope；跨 scope 访问 = 意图未知。
 *    注册表进程本地、immutable、无账本语义（P7 才有 persistence —— P4 法则
 *    不变；desktop main 单写者 —— D3，broker 进程不持有注册表状态）。
 * 3. **no-secrets 投影**（shared CONTRACT「P5 wave A」）：wire 面只答
 *    PayswapIntentCompiledSummary + 派生 eligibilityQuery；principalId、
 *    sender capabilityRevision、registry revision 永不上 wire；purpose 只投影
 *    闭集 code（freeText 不出宿主）；rail 投影 = class[:detail]（blockchain
 *    保留 canonical detail，非 blockchain 无 detail 时恰为 class）。
 * 4. **compile → declare 一次完成**：编译产物先过 registry.declare（immutable、
 *    re-declaration 拒绝、stale createdAt 拒绝 —— intentRegistry.ts 法则全文），
 *    declare 成功才入 scope 索引。重复 intentId（host 铸造缺陷）= 注册表抛出
 *    —— 装配错误，不吞、不降级。
 * 5. **check 时刻新鲜证据**：check 用 resolveSenderCapability 对 query 的
 *    connectionId 现取最新能力记录（不是编译时刻快照），再过 eligibility 引擎
 *    的新鲜度法则（stalenessMs 注入；缺省 24h 引擎法则）。record 缺席 =
 *    引擎的 eligibility_evidence_unavailable（业务答，不是 intent_unknown）。
 * 6. **IO 全注入**：now / idMinter / 三 resolvers 全部注入；本模块无时钟、
 *    无随机、无凭据、无 IO —— 确定性可测。registry 可注入（缺省
 *    createPayswapIntentRegistry()）。
 */

import {
  compilePayswapIntent,
  type PayswapFinancialIntent,
} from "./intentCompiler.js";
import {
  createPayswapIntentRegistry,
  type PayswapIntentRegistry,
} from "./intentRegistry.js";
import {
  evaluatePayswapEligibility,
  type PayswapEligibilityQuery,
} from "../eligibility/eligibilityEngine.js";
import { discoverPayswapRoutes } from "../route/routeDiscovery.js";
import { evaluatePayswapRoutes } from "../route/routeEvaluation.js";
import type { PayswapRouteFxConversionEvidence } from "../route/routeEvaluation.js";
import { discoverPayswapOpportunities } from "../opportunity/opportunityEngine.js";
import { buildPayswapDirectOperationCandidate } from "./directOperationDecision.js";
import { collectionComparison, compareSelfCollection, type CollectionChoice, type CollectionQuoteSource } from "./collectionComparison.js";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";
import {
  payswapIntentUnknown,
  PAYSWAP_PAYER_EMAIL_PROVIDER,
  isPayswapPayerEmail,
  type PayswapIntentCheckData,
  type PayswapIntentCompileData,
  type PayswapIntentCompileParams,
  type PayswapIntentCompiledSummary,
  type PayswapIntentUnknownData,
  type PayswapVerifiedRecipientEvidence,
  type PayswapParticipantCapabilityEvidence,
  type PayswapOpportunityDiscoveryWireData,
  type PayswapRouteCandidate,
  type PayswapRouteDiscoveryWireData,
  type PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";

/** host 从已解析会话解析出的作用域（§8 已解析事实 —— 永不来自模型输入）。 */
export interface PayswapIntentScopeResolution {
  readonly principalId: string;
  readonly workspaceKey: string;
}

export interface PayswapIntentRuntimeDependencies {
  readonly resolveCollectionQuotes?: CollectionQuoteSource;
  readonly requiresPayerEmail?: (id: string) => boolean;
  /** intent 注册表（缺省 = 进程内新建；测试可注入既存实例）。 */
  readonly registry?: PayswapIntentRegistry;
  /** 唯一时间源（ISO-8601 可解析字符串）。 */
  readonly now: () => string;
  /** host 分配的 UUIDv7 铸造器（编译器不产 id —— 无 host id 就不产 intent）。 */
  readonly idMinter: () => string;
  /** 记录新鲜度上界（缺省 = eligibility 引擎的 24h 法则）。 */
  readonly stalenessMs?: number;
  /**
   * P8 wave F（restart 存活机制，CONTRACT「P8 wave F」）—— 构造期播种：只由旅程
   * durable 半从持久投影供给，永不接受调用方注入。重复 intentId = 装配错误。
   */
  readonly seedEntries?: ReadonlyArray<{
    readonly intent: PayswapFinancialIntent;
    readonly query: PayswapEligibilityQuery;
    readonly scope: PayswapIntentScopeResolution;
  }>;
  /** 会话 → 作用域解析（§8 已解析 hint 的宿主半）。null = 会话不可解析。 */
  readonly resolvePrincipal: (sessionId: string) => PayswapIntentScopeResolution | null;
  /**
   * 最新能力记录（wave 1 注册表的读取半）。按发送方连接引用解析；null = 无证据
   * （typed 拒绝 / 引擎 evidence-unavailable，本模块不区分）。compile 传
   * draft.senderConnectionId；check 传 query.connectionId（D10 现取）。
   */
  readonly resolveSenderCapability: (senderConnectionId: string) => PayswapCapabilityRecord | null | Promise<PayswapCapabilityRecord | null>;
  /** verified-recipient 证据（wave 3 的读取半）；null = 缺席（typed 拒绝）。 */
  readonly resolveRecipientEvidence: (recipientId: string) => PayswapVerifiedRecipientEvidence | null;
  /**
   * rail-bridge 参与方证据（P4 wave 4 的读取半；返回当前 workspace 可见的全部
   * rail_bridge 参与方 —— composer 过滤 availability）。缺省 = 空数组（无参与方
   * 参与发现 —— honest enumeration）。
   */
  readonly resolveParticipants?: () => readonly PayswapParticipantCapabilityEvidence[];
  /**
   * wave V4（TL2 交接评审 finding B）—— 宿主 offer 注册表按 routeId 的读取半
   * （参与方显式声明的补偿唯一证据源；composer law 5 不变 —— 本模块永不 mint
   * offers）。discoverRoutes/baseline 按候选 routeId 现取注入 evaluator；缺席 =
   * 诚实空。
   */
  readonly resolveParticipantOffers?: (routeId: string) => readonly PayswapRouteParticipantOffer[];
  /** wave V4 —— FX 换算证据读取半；机会面输入原样透传（evaluator fail-closed 照旧）。 */
  readonly resolveFxConversions?: () => readonly PayswapRouteFxConversionEvidence[];
  /**
   * wave V7（TL2 交接评审 finding D / P7 首个集成测试）—— 跨主体已声明 send intent
   * 的宿主聚合读取半：返回其他主体在其自身 scope 内已声明（compile 产出、注册表持有）
   * 的 intent 及 scope 证明。发现是 authority-free 提议（executable: false 锁不变、
   * 无资金移动、无授权 —— per-party 授权/执行/账本归 P7 正题）；聚合不削弱法则 2
   * （跨 scope 的 intentId 解析恒 unknown）；缺席 = 单主体诚实空（desktop 生产面维持
   * P6 记录边界）。
   */
  readonly resolveCounterpartyIntents?: () => readonly {
    readonly intent: PayswapFinancialIntent;
    readonly scope: PayswapIntentScopeResolution;
  }[];
}

export interface PayswapIntentRuntime {
  collectionChoice?(intentId: string, scope: PayswapIntentScopeResolution): Readonly<CollectionChoice> | undefined;
  merchantReference?(intentId: string, scope: PayswapIntentScopeResolution): string | undefined;
  payerContactRef?(intentId: string, scope: PayswapIntentScopeResolution): string | undefined;
  /**
   * compile_intent 的编排半（host 解析 → 证据 → 编译 → declare → 投影）。P5 wave W：
   * `resolvedScope` 在场（跨桥的 host 解析结果）→ 直读为 principal 来源（wave F 法则
   * A）；缺席 → 既有 `resolvePrincipal(sessionId)` fallback（A2 注入双的规律）。
   */
  compile(draft: PayswapIntentCompileParams, sessionId: string, resolvedScope?: PayswapIntentScopeResolution): Promise<PayswapIntentCompileData>;
  /** check_intent_eligibility 的编排半（scope 复核 → 现取记录 → 引擎裁决）。同上 wave W。 */
  checkEligibility(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapIntentCheckData | PayswapIntentUnknownData>;
  /** discover_routes 的编排半（scope 复核 → 证据 → composer 枚举 → evaluator 裁决）。同上 wave W。 */
  discoverRoutes(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapRouteDiscoveryWireData>;
  /**
   * P6 wave O —— discover_opportunities 的编排半（scope 复核 → 同 scope 的已声明
   * send 意图集 → 逐 intent 的 P5 直连 baseline → 确定性机会引擎）。单注册表、
   * 无第二金融权威 —— 机会的结算腿由同一 eligibility/cost/ranking 法则栈裁决。
   */
  discoverOpportunities(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapOpportunityDiscoveryWireData>;
  /**
   * J-FIX-15（handoff 2026-12-15 §4 —— **A 类：直连 PSP 操作决策**）：单腿 direct
   * 决策 —— 编译好的 intent 在其发送方连接上直接建立可信可执行决策，不经机会
   * 发现（B/C 类语境不同，汇聚于同一 binding/grant/P7 权威栈）。P6 锁不变。
   */
  directOperationDecision(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapOpportunityDiscoveryWireData>;
}

/** no-secrets 投影（法则 3）：意图的 wire 摘要 —— 宿主内部标识永不外溢。 */
function projectIntentSummary(intent: PayswapFinancialIntent): PayswapIntentCompiledSummary {
  return {
    kind: intent.kind,
    amount: { value: intent.amount.value, currency: intent.amount.currency },
    purpose: intent.purpose.code,
    operation: intent.operation,
    recipientId: intent.recipient?.recipientId ?? null,
    sender: { providerId: intent.sender.providerId, connectionId: intent.sender.connectionId },
    ...(intent.rail !== undefined
      ? {
          rail:
            intent.rail.detail === undefined || intent.rail.detail.length === 0
              ? intent.rail.class
              : `${intent.rail.class}:${intent.rail.detail}`,
        }
      : {}),
    ...(intent.deadline !== undefined ? { deadline: intent.deadline } : {}),
    ...(intent.maxTotalCost !== undefined
      ? { maxTotalCost: { value: intent.maxTotalCost.value, currency: intent.maxTotalCost.currency } }
      : {}),
  };
}

export function createPayswapIntentRuntime(
  dependencies: PayswapIntentRuntimeDependencies,
): PayswapIntentRuntime {
  const registry = dependencies.registry ?? createPayswapIntentRegistry();
  const entries = new Map<
    string,
    {
      readonly intent: PayswapFinancialIntent;
      readonly merchantReference?: string;
      selectedCollectionRoute?: CollectionChoice;
      readonly payerContactRef?: string;
      readonly query: PayswapEligibilityQuery;
      readonly scope: PayswapIntentScopeResolution;
    }
  >();
  // P8 wave F：构造期播种 —— 重启后（新实例）由持久投影重建在途视图；编译半随后的
  // entries.set 原样（播种永不拦截编译，编译重复 id 由 registry 不可变法则拦截）。
  for (const seed of dependencies.seedEntries ?? []) {
    if (entries.has(seed.intent.intentId)) {
      throw new Error(`payswap intent runtime seed conflict: ${seed.intent.intentId}`);
    }
    entries.set(seed.intent.intentId, {
      intent: seed.intent,
      query: seed.query,
      scope: { principalId: seed.scope.principalId, workspaceKey: seed.scope.workspaceKey },
    });
  }

  async function compile(
    draft: PayswapIntentCompileParams,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapIntentCompileData> {
    // P5 wave W（wave F 法则 A）：跨桥的 host 解析结果在场 → 直读为 principal 来源；
    // 缺席 → 既有 resolvePrincipal(sessionId) fallback（A2 注入双的规律）。null =
    // 未解析 → intent_unknown（absence is not disclosure）。
    const scope = resolvedScope ?? dependencies.resolvePrincipal(sessionId);
    if (scope === null) {
      // wave F（2026-11-30）：生产 resolver 对未知会话合法返回 null（§8.1 oracle
      // readiness/记录缺失 → null）。这必须作为 typed absence 答案上 wire（
      // intent_unknown —— absence is not disclosure），而不是内部 throw：模型的
      // honest 答案是「意图不存在」，不是 reader_error。装配缺陷仍由 dispatch 的
      // seam 缺席检查兜底（intentRuntime 为 null → 桥 reader_error）。
      return payswapIntentUnknown();
    }
    const booking = draft.kind === "collect" && draft.operation === "collections.create"
      ? draft.reference?.trim() : undefined;
    if (booking !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(booking)) {
      return { kind: "clarification", requests: [{
        field: "reference",
        reason: "Confirm the merchant's reference. Use 1 to 64 letters or digits with optional dots and hyphens. Do not invent a replacement.",
      }] };
    }
    const payerContact = draft.kind === "collect" && draft.operation === "collections.create"
      ? draft.payerEmail?.trim() : undefined;
    if (payerContact !== undefined && !isPayswapPayerEmail(payerContact)) {
      return { kind: "clarification", requests: [{
        field: "payerEmail",
        reason: "Confirm a valid payer email address for this payment.",
      }] };
    }
    const senderCapabilityRecord = await dependencies.resolveSenderCapability(
      typeof draft.senderConnectionId === "string" ? draft.senderConnectionId : "",
    );
    const needsEmail = draft.kind === "collect" && draft.operation === "collections.create" &&
      (senderCapabilityRecord?.providerId === PAYSWAP_PAYER_EMAIL_PROVIDER ||
        (!!senderCapabilityRecord && dependencies.requiresPayerEmail?.(senderCapabilityRecord.providerId) === true));
    if (needsEmail && !payerContact) {
      return { kind: "clarification", requests: [{
        field: "payerEmail",
        reason: senderCapabilityRecord?.providerId === PAYSWAP_PAYER_EMAIL_PROVIDER
          ? "Ask for the payer's email for this Paystack checkout. Never invent an address."
          : "Ask the payer for an email for this checkout. Never invent an address.",
      }] };
    }
    const recipientEvidence = dependencies.resolveRecipientEvidence(
      typeof draft.recipientId === "string" ? draft.recipientId : "",
    );
    const outcome = compilePayswapIntent({
      draft,
      intentId: dependencies.idMinter(),
      principalId: scope.principalId,
      senderCapabilityRecord,
      recipientEvidence,
      now: dependencies.now(),
    });
    if (outcome.kind === "clarification") {
      return { kind: "clarification", requests: outcome.requests };
    }
    if (outcome.kind === "refused") {
      return { kind: "refused", refusal: outcome.refused };
    }
    // 法则 4：先 declare（immutable 法则全文 —— 重复 id / stale createdAt 抛出）
    // 再入 scope 索引；两步之间无 await，无部分状态可观察。
    const declared = registry.declare(outcome.intent);
    entries.set(declared.intentId, {
      intent: declared,
      ...(booking === undefined ? {} : { merchantReference: booking }),
      ...(needsEmail && payerContact ? { payerContactRef: payerContact } : {}),
      query: outcome.eligibilityQuery,
      scope: { principalId: scope.principalId, workspaceKey: scope.workspaceKey },
    });
    return {
      kind: "compiled",
      intentId: declared.intentId,
      summary: projectIntentSummary(declared),
      eligibilityQuery: outcome.eligibilityQuery,
    };
  }

  async function checkEligibility(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapIntentCheckData | PayswapIntentUnknownData> {
    const entry = entries.get(intentId);
    if (entry === undefined) {
      // 法则 1/2：未知 id = 意图未知（absence is not disclosure）。
      return payswapIntentUnknown();
    }
    // P5 wave W：跨桥的 host 解析结果在场 → 直读；缺席 → resolvePrincipal fallback。
    const scope = resolvedScope ?? dependencies.resolvePrincipal(sessionId);
    if (
      scope === null ||
      scope.principalId !== entry.scope.principalId ||
      scope.workspaceKey !== entry.scope.workspaceKey
    ) {
      // 法则 2：跨 scope / 会话不可解析 = 意图未知 —— 不区分，不泄露存在性。
      return payswapIntentUnknown();
    }
    // 法则 5：check 时刻现取最新记录（不是编译时刻快照）。
    const record = await dependencies.resolveSenderCapability(entry.query.connectionId);
    const answer = evaluatePayswapEligibility({
      query: entry.query,
      record,
      now: dependencies.now(),
      ...(dependencies.stalenessMs !== undefined ? { stalenessMs: dependencies.stalenessMs } : {}),
    });
    return { kind: "eligibility", answer };
  }

  async function discoverRoutes(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapRouteDiscoveryWireData> {
    const entry = entries.get(intentId);
    if (entry === undefined) {
      // 法则 1/2：未知 id = 意图未知（absence is not disclosure）。
      return payswapIntentUnknown();
    }
    // P5 wave W：跨桥的 host 解析结果在场 → 直读；缺席 → resolvePrincipal fallback。
    const scope = resolvedScope ?? dependencies.resolvePrincipal(sessionId);
    if (
      scope === null ||
      scope.principalId !== entry.scope.principalId ||
      scope.workspaceKey !== entry.scope.workspaceKey
    ) {
      // 法则 2：跨 scope / 会话不可解析 = 意图未知 —— 不区分，不泄露存在性。
      return payswapIntentUnknown();
    }
    // 现取最新证据（法则 5 同款）：sender 记录 + 接收方证据 + 参与方。
    // P5 wave W+（缺陷 5 的 discover 半）：单次 discovery 内按 connectionId
    // 记忆化 —— 一次发现 = 一个连贯的证据瞬时（evaluator 的 evidenceSnapshot
    // join 语义）；跨 dispatch 新鲜度不变（下次现取）。生产 resolver 的每次
    // 现取是验证读 + 顺序类别读（≤50s 最坏情形）—— 逐腿重复读同一连接既超
    // 预算又违背快照一致性。
    if (compareSelfCollection(entry.intent, dependencies)) {
      const comparison = await collectionComparison(entry, dependencies);
      return comparison ? { kind: "routes", candidates: comparison.candidates, evaluation: comparison.evaluation }
        : payswapIntentUnknown();
    }
    const recordCache = new Map<string, PayswapCapabilityRecord | null>();
    const recordFor = async (connectionId: string): Promise<PayswapCapabilityRecord | null> => {
      const cached = recordCache.get(connectionId);
      if (cached !== undefined || recordCache.has(connectionId)) {
        return cached ?? null;
      }
      const record = await dependencies.resolveSenderCapability(connectionId);
      recordCache.set(connectionId, record);
      return record;
    };
    const senderRecord = await recordFor(entry.query.connectionId);
    // 无对手方的 collect（J-FIX-3 同源）：无 recipient 可解析 —— 诚实 null。
    const recipientEvidence = entry.intent.recipient
      ? dependencies.resolveRecipientEvidence(entry.intent.recipient.recipientId)
      : null;
    const participants = dependencies.resolveParticipants?.() ?? [];
    const discovery = discoverPayswapRoutes({
      intent: entry.intent,
      senderRecord,
      recipientEvidence,
      participants,
      now: dependencies.now(),
    });
    if (discovery.kind === "refused") {
      return payswapIntentUnknown();
    }
    // 逐腿 eligibility 回答（同一契约治理执行）：sender 腿按 query.connectionId
    // 现取记录（单次 discovery 内记忆化 —— 同上）；participant 腿按其
    // connectionId（若证据携带）现取。
    const eligibilityAnswers = [];
    for (const candidate of discovery.candidates) {
      for (const leg of candidate.legs) {
        const record = await recordFor(leg.eligibilityQuery.connectionId);
        const answer = evaluatePayswapEligibility({
          query: leg.eligibilityQuery,
          record,
          now: dependencies.now(),
          ...(dependencies.stalenessMs !== undefined ? { stalenessMs: dependencies.stalenessMs } : {}),
        });
        eligibilityAnswers.push({ legId: leg.legId, answer });
      }
    }
    const participantOffers = discovery.candidates.flatMap((candidate) =>
      dependencies.resolveParticipantOffers?.(candidate.routeId) ?? [],
    );
    const evaluation = evaluatePayswapRoutes({
      candidates: discovery.candidates,
      offers: participantOffers,
      eligibilityAnswers,
      now: dependencies.now(),
    });
    return {
      kind: "routes",
      candidates: [...discovery.candidates],
      evaluation: { ...evaluation },
    };
  }

  async function discoverOpportunities(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapOpportunityDiscoveryWireData> {
    const entry = entries.get(intentId);
    if (entry === undefined) {
      return payswapIntentUnknown();
    }
    const scope = resolvedScope ?? dependencies.resolvePrincipal(sessionId);
    if (
      scope === null ||
      scope.principalId !== entry.scope.principalId ||
      scope.workspaceKey !== entry.scope.workspaceKey
    ) {
      // 法则 2：跨 scope / 会话不可解析 = 意图未知 —— 不区分，不泄露存在性。
      return payswapIntentUnknown();
    }
    // 同 scope 的全部已声明 intent（字典序；单注册表 —— 不建第二意图存储）。
    const scopeEntries = [...entries.values()]
      .filter(
        (candidate) =>
          candidate.scope.principalId === entry.scope.principalId &&
          candidate.scope.workspaceKey === entry.scope.workspaceKey,
      )
      .sort((a, b) => (a.intent.intentId < b.intent.intentId ? -1 : 1));
    // wave O 发现面只覆盖 opposing send 义务 —— 其余 kind 诚实不参与
    // （consideredIntentIds 仍列出全 scope 的 send 集）。
    const sendEntries = scopeEntries.filter((candidate) => candidate.intent.kind === "send");
    // wave V7（finding D / P7 首个集成测试）：宿主聚合读取半 —— 其他主体在其自身
    // scope 已声明的 send intent（注册表持有；scope 证明随行）。发现是 authority-free
    // 提议（executable: false 锁不变）；法则 2 不变 —— intentId 解析仍逐 scope 隔离
    // （上方 scope 复核照旧）。同主体条目由注册表拥有，接缝重复提供 = 忽略。跨主体
    // 条目按 intentId 去重（CONTRACT V7 聚合过滤法则；注册表全局唯一法则的投影 ——
    // 宿主枚举重复提供同一条目 = 忽略，keep-first 确定性，不产生重复机会）。
    const counterpartyEntries = (dependencies.resolveCounterpartyIntents?.() ?? [])
      .filter(
        (candidate) =>
          candidate.intent.kind === "send" &&
          candidate.scope.principalId !== scope.principalId,
      )
      .map((candidate) => ({
        intent: candidate.intent,
        query: {
          operation: candidate.intent.operation,
          connectionId: candidate.intent.sender.connectionId,
          constraints: {
            currency: candidate.intent.amount.currency,
            purpose: candidate.intent.purpose.code,
            recipientKind: "verified-recipient" as const,
          },
        },
        scope: candidate.scope,
      }))
      .filter(
        (entry, index, all) =>
          all.findIndex((other) => other.intent.intentId === entry.intent.intentId) === index,
      );
    const discoveryEntries = [...sendEntries, ...counterpartyEntries].sort((a, b) =>
      a.intent.intentId < b.intent.intentId ? -1 : a.intent.intentId > b.intent.intentId ? 1 : 0,
    );
    if (discoveryEntries.length < 2) {
      return {
        kind: "opportunities",
        primaryIntentId: intentId,
        consideredIntentIds: sendEntries.map((candidate) => candidate.intent.intentId),
        opportunities: [],
      };
    }

    // 单次发现的连贯证据瞬时（discoverRoutes 同款记忆化）。
    const recordCache = new Map<string, PayswapCapabilityRecord | null>();
    const recordFor = async (connectionId: string): Promise<PayswapCapabilityRecord | null> => {
      const cached = recordCache.get(connectionId);
      if (cached !== undefined || recordCache.has(connectionId)) {
        return cached ?? null;
      }
      const record = await dependencies.resolveSenderCapability(connectionId);
      recordCache.set(connectionId, record);
      return record;
    };
    const participants = dependencies.resolveParticipants?.() ?? [];

    // 逐 intent 的直连 baseline（P5 composer + evaluator —— 同一法则栈）。
    const obligations = [];
    const allOffers = [];
    for (const candidate of discoveryEntries) {
      const senderRecord = await recordFor(candidate.query.connectionId);
      // send 意图恒有对手方（编译器法则）；防御臂：无 recipient 时诚实 null。
      const recipientEvidence = candidate.intent.recipient
        ? dependencies.resolveRecipientEvidence(candidate.intent.recipient.recipientId)
        : null;
      const discovery = discoverPayswapRoutes({
        intent: candidate.intent,
        senderRecord,
        recipientEvidence,
        participants,
        now: dependencies.now(),
      });
      if (discovery.kind !== "candidates") {
        obligations.push({
          intent: candidate.intent,
          senderRecord,
          recipientEvidence,
          baseline: { routeId: null, totalIncrementalCost: null },
        });
        continue;
      }
      const eligibilityAnswers = [];
      for (const routeCandidate of discovery.candidates) {
        for (const leg of routeCandidate.legs) {
          const record = await recordFor(leg.eligibilityQuery.connectionId);
          const answer = evaluatePayswapEligibility({
            query: leg.eligibilityQuery,
            record,
            now: dependencies.now(),
            ...(dependencies.stalenessMs !== undefined
              ? { stalenessMs: dependencies.stalenessMs }
              : {}),
          });
          eligibilityAnswers.push({ legId: leg.legId, answer });
        }
      }
      const participantOffers = discovery.candidates.flatMap((candidate) =>
        dependencies.resolveParticipantOffers?.(candidate.routeId) ?? [],
      );
      const evaluation = evaluatePayswapRoutes({
        candidates: discovery.candidates,
        offers: participantOffers,
        eligibilityAnswers,
        now: dependencies.now(),
      });
      allOffers.push(...discovery.offers, ...participantOffers);
      // 直连 baseline = 该 intent 的 baseline 标注 verdict（直连执行基准）。
      const baselineVerdict =
        evaluation.verdicts.find((v) => v.baseline && v.feasible) ?? null;
      obligations.push({
        intent: candidate.intent,
        senderRecord,
        recipientEvidence,
        baseline: {
          routeId: baselineVerdict?.routeId ?? null,
          totalIncrementalCost: baselineVerdict?.cost.totalIncrementalCost ?? null,
        },
      });
    }

    const fxConversions = dependencies.resolveFxConversions?.() ?? [];
    const outcome = discoverPayswapOpportunities({
      obligations,
      offers: allOffers,
      fxConversions,
      participants,
      resolveSettlementEligibility: (query) => {
        // 同步签名下的现取不可能（resolver 是 async）—— 结算腿的 eligibility
        // 在构造前已由 baseline 循环按 connectionId 记忆化；此处直取缓存，
        // 缺席 = 引擎 fail-closed（route_eligibility_missing）。
        const cached = recordCache.get(query.connectionId);
        return evaluatePayswapEligibility({
          query,
          record: cached ?? null,
          now: dependencies.now(),
          ...(dependencies.stalenessMs !== undefined
            ? { stalenessMs: dependencies.stalenessMs }
            : {}),
        });
      },
      now: dependencies.now(),
    });
    if (outcome.kind === "refused") {
      // 引擎拒绝 = 类型错误（运行时已预过滤 kind/数量）—— 装配错误不吞。
      throw new Error(
        `Payswap opportunity discovery refused (${outcome.refused.code}): ${outcome.refused.message}`,
      );
    }
    return {
      kind: "opportunities",
      primaryIntentId: intentId,
      consideredIntentIds: [...outcome.consideredIntentIds],
      opportunities: [...outcome.opportunities],
    };
  }

  async function directOperationDecision(
    intentId: string,
    sessionId: string,
    resolvedScope?: PayswapIntentScopeResolution,
  ): Promise<PayswapOpportunityDiscoveryWireData> {
    const entry = entries.get(intentId);
    if (entry === undefined) {
      return payswapIntentUnknown();
    }
    const scope = resolvedScope ?? dependencies.resolvePrincipal(sessionId);
    if (
      scope === null ||
      scope.principalId !== entry.scope.principalId ||
      scope.workspaceKey !== entry.scope.workspaceKey
    ) {
      return payswapIntentUnknown();
    }
    if (compareSelfCollection(entry.intent, dependencies)) {
      const comparison = await collectionComparison(entry, dependencies);
      if (!comparison?.decision) return payswapIntentUnknown();
      return { kind: "opportunities", primaryIntentId: intentId, consideredIntentIds: [intentId],
        opportunities: [comparison.decision] };
    }
    const senderRecord = await dependencies.resolveSenderCapability(entry.query.connectionId);
    if (senderRecord === null) {
      return payswapIntentUnknown();
    }
    const candidate = buildPayswapDirectOperationCandidate({
      intent: entry.intent,
      senderRecord,
      ...(dependencies.stalenessMs !== undefined ? { stalenessMs: dependencies.stalenessMs } : {}),
    });
    return {
      kind: "opportunities",
      primaryIntentId: intentId,
      consideredIntentIds: [intentId],
      opportunities: [candidate],
    };
  }

  function merchantReference(intentId: string, scope: PayswapIntentScopeResolution) {
    const item = entries.get(intentId);
    return item && item.scope.principalId === scope.principalId && item.scope.workspaceKey === scope.workspaceKey
      ? item.merchantReference : undefined;
  }
  function payerContactRef(intentId: string, scope: PayswapIntentScopeResolution) {
    const item = entries.get(intentId);
    return item && item.scope.principalId === scope.principalId && item.scope.workspaceKey === scope.workspaceKey
      ? item.payerContactRef : undefined;
  }
  function collectionChoice(intentId: string, scope: PayswapIntentScopeResolution) {
    const item = entries.get(intentId);
    if (!item?.selectedCollectionRoute || item.scope.principalId !== scope.principalId ||
        item.scope.workspaceKey !== scope.workspaceKey) return undefined;
    return { ...item.selectedCollectionRoute };
  }
  return { compile, checkEligibility, discoverRoutes, discoverOpportunities, directOperationDecision,
    merchantReference, payerContactRef, collectionChoice };
}
