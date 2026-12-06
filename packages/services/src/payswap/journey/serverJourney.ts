/**
 * PaySwap P7 wave E —— §6 服务端多主体旅程（host 拥有的服务端组合面）。
 * （formal handoff §6「two independently authenticated principals through a
 * host-owned server context; per-principal intent storage + provenance; host
 * aggregation supplies only permitted intents; genuine multi-party opportunity
 * with per-party outcomes and per-party outstanding offers/consents/
 * authorizations; independent per-principal grants; zero provider writes;
 * desktop-supplied principal IDs cannot impersonate」；shared CONTRACT「P7 wave E」；
 * P7 kickoff P7-E。）
 *
 * 法则（normative）：
 * - **组合面结构无外溢**：返回面恰 { declareIntent, discoverJointOpportunities,
 *   issueGrants } —— 无端口、无执行/授权面（零 provider 写；执行只属注入端口的
 *   P7-C saga；§10 原样）。
 * - **主体永远 host 解析**（D4 法则原样）：declareIntent 经
 *   resolvePrincipal(sessionId) —— 草稿永不供主体身份；provenance 索引只由
 *   declareIntent 供给（聚合永不携带任意外部数据）。
 * - **连接所有权（不可冒充）**：草稿的 senderConnectionId 必须属于会话解析主体的
 *   host 注册连接闭集 —— 否则 typed `journey_connection_not_owned`（不编译、不落库、
 *   零残留）；grant 的 source 恒取 route 腿 payer 引用里的连接身份（connected-account
 *   ref 自带 connectionId/providerId —— 永不借用另一主体的连接）。
 * - **聚合只供给被允许的 intent**：counterparty 读取半只枚举 provenance 索引内的
 *   registry 编译产物（scope 证明随行）—— V7 过滤法则（同主体忽略 / 非 send 忽略 /
 *   逐 intentId 去重）在 runtime 侧原样成立。
 * - **consent ≠ authorization（发行门）**：issueGrants 先过发行门 —— 非 feasible 或
 *   任一 party consentSatisfied false → typed `journey_consent_outstanding`、零铸造；
 *   两阶段装配（先全部装配纯命令，后统一铸造 —— 任一装配拒绝 = 零铸造）。
 * - **独立逐主体 grant**：每个 payer 的 grant 绑定其自己的意图（P7-A 装配面）、
 *   workspaceId = 服务端 workspace 身份（gate workspace 过滤的消费面）。
 * - **参与方 grant**（assemblePayswapParticipantGrantMint，grantAssembly 面）：
 *   无 intent 绑定（补偿 grant 永不是意图授权）、键由同一派生法则按路由作用域伪
 *   绑定派生；saga 经 findGreenParticipantGrant 懒惰授权（覆盖法则原样 —— 覆盖错腿
 *   fail-closed halt）。
 * - 阶梯与逐方投影原样透传（V8/V9/T-B1 法则不变）。纯确定性：无 IO、无凭据；
 *   now/idMinter 注入。
 */

import {
  createPayswapGrantLedger,
  type PayswapApprovedGrantMintInput,
  type PayswapOpportunityCandidate,
  type PayswapParticipantCapabilityEvidence,
  type PayswapRouteLeg,
  type PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";
import type { PayswapFinancialIntent } from "../intent/intentCompiler.js";
import {
  assemblePayswapIntentGrantMint,
  assemblePayswapParticipantGrantMint,
  type PayswapGrantAssemblyRefusalCode,
  type PayswapParticipantGrantAssemblyRefusalCode,
} from "../authorization/grantAssembly.js";
import { addExactDecimal } from "../opportunity/opportunityRanking.js";
import {
  createPayswapIntentRuntime,
  type PayswapIntentRuntime,
  type PayswapIntentScopeResolution,
} from "../intent/intentRuntime.js";
import { createPayswapIntentRegistry, type PayswapIntentRegistry } from "../intent/intentRegistry.js";
import { intentFactsDigestOf } from "../opportunity/opportunityAssembly.js";
import type { PayswapEligibilityQuery } from "../eligibility/eligibilityEngine.js";
import type { PayswapDurableIntentProjectionPort } from "../durableState.js";

type RuntimeDependencies = Parameters<typeof createPayswapIntentRuntime>[0];
type JourneyDraft = Parameters<PayswapIntentRuntime["compile"]>[0];
type OpportunityWire = Awaited<ReturnType<PayswapIntentRuntime["discoverOpportunities"]>>;
type GrantLedgerHandle = ReturnType<typeof createPayswapGrantLedger>;

export interface PayswapJourneyProvenance {
  readonly sessionId: string;
  readonly scope: PayswapIntentScopeResolution;
  readonly declaredAt: number;
}

export type PayswapJourneyDeclarationVerdict =
  | {
      readonly kind: "declared";
      readonly intentId: string;
      readonly principalId: string;
      readonly provenance: PayswapJourneyProvenance;
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "journey_session_unresolved"
        | "journey_connection_not_owned"
        | "journey_compile_refused"
        | "journey_intent_redeclared"
        | "journey_persistence_refused"
        | "journey_admission_unknown"
        | "journey_admission_already_bound";
    };

export interface PayswapJourneyGrantIssued {
  readonly principalId: string;
  readonly authorizationId: string;
  readonly legIds: readonly string[];
  readonly workspaceId: string;
}

export type PayswapJourneyIssuanceRefusalCode =
  | "journey_consent_outstanding"
  | "journey_settlement_route_missing"
  | "journey_obligation_missing"
  | "journey_payee_unresolved"
  | "journey_connection_not_owned"
  | PayswapGrantAssemblyRefusalCode
  | PayswapParticipantGrantAssemblyRefusalCode;

export type PayswapJourneyIssuanceVerdict =
  | { readonly kind: "issued"; readonly grants: readonly PayswapJourneyGrantIssued[] }
  | { readonly kind: "refused"; readonly code: PayswapJourneyIssuanceRefusalCode };

export interface PayswapMultiPrincipalJourney {
  /** 逐主体声明（compile 的旅程半）：连接所有权 → host 编译 → provenance 入索引。
   *  P8 wave F：可选第三参 lineage.admissionId —— 端口在场时与意图行/投盛行同事务
   *  绑定（admission_unknown / admission_already_bound fail-closed）。 */
  readonly declareIntent: (
    draft: JourneyDraft,
    sessionId: string,
    lineage?: { readonly admissionId?: string },
  ) => Promise<PayswapJourneyDeclarationVerdict>;
  /** 联合发现（discover_opportunities 的旅程半 —— 聚合读取半由 provenance 索引供给）。 */
  readonly discoverJointOpportunities: (intentId: string, sessionId: string) => Promise<OpportunityWire>;
  /** 发行门 + 独立逐主体/参与方 grant 铸造（consent ≠ authorization —— 零铸造拒绝）。 */
  readonly issueGrants: (input: {
    readonly opportunity: PayswapOpportunityCandidate;
    readonly now: string;
  }) => Promise<PayswapJourneyIssuanceVerdict>;
}

export interface PayswapMultiPrincipalJourneyDependencies {
  /** host 时钟（epoch ms）—— issuance 的 issuedAt 与 provenance 的 declaredAt。 */
  readonly now: () => number;
  /** 会话 → 作用域解析（host 半；null = 会话不可解析 —— D4 法则）。 */
  readonly resolvePrincipal: (sessionId: string) => PayswapIntentScopeResolution | null;
  /** 主体 → 其 host 注册的发送连接闭集（连接所有权法则的证据源）。 */
  readonly resolvePrincipalConnections: (principalId: string) => readonly string[];
  /** runtime 证据读取半透传（旅程不重建证据）。 */
  readonly resolveSenderCapability: NonNullable<RuntimeDependencies["resolveSenderCapability"]>;
  readonly resolveRecipientEvidence: NonNullable<RuntimeDependencies["resolveRecipientEvidence"]>;
  /** §6 阶梯注入（V8/V9/T-B1 法则 —— 原样透传 runtime）。 */
  readonly resolveParticipants?: () => readonly PayswapParticipantCapabilityEvidence[];
  readonly resolveParticipantOffers?: (routeId: string) => readonly PayswapRouteParticipantOffer[];
  /** 可选 id 铸造（缺省 = 旅程实例内确定性计数器）。 */
  readonly idMinter?: () => string;
  /** P1.7 配对铸造把手（铸造只经配对 minter → ledger —— §1.3 原样）。 */
  readonly grantHandle: GrantLedgerHandle;
  /** 服务端 workspace 身份（grant workspace 印记 —— gate workspace 过滤的消费面）。 */
  readonly workspaceId: string;
  /**
   * P8 wave F（Finding B，CONTRACT「P8 wave F」）—— 旅程 durable 半端口（结构子集
   * = store 的 { declareIntent, listIntentProjections }）。在场：声明即持久化（完整
   * 投影与意图行/绑定行同事务）、聚合与发行只读 durable 投盛行（declared[] 停用）、
   * 构造经 runtime seedEntries 播种（重启存活）。缺席：P7-E 进程内边界原样。
   */
  readonly durableIntents?: PayswapDurableIntentProjectionPort;
}

export function createPayswapMultiPrincipalJourney(
  dependencies: PayswapMultiPrincipalJourneyDependencies,
): PayswapMultiPrincipalJourney {
  const registry: PayswapIntentRegistry = createPayswapIntentRegistry();
  /** provenance 索引（legacy 无端口半）：只由 declareIntent 供给（聚合永不携带任意外部数据）。 */
  const declared: Array<{
    readonly intent: PayswapFinancialIntent;
    readonly scope: PayswapIntentScopeResolution;
    readonly sessionId: string;
    readonly declaredAt: number;
  }> = [];
  let mintedIds = 0;
  // host 分配的 UUIDv7（编译器不产 id —— intentCompiler 法则）：确定性计数器铸
  // UUIDv7 形状 id（同实例内唯一、逐字确定 —— 测试可复现）。
  const idMinter =
    dependencies.idMinter ??
    (() => `00000000-0000-7000-8000-${(mintedIds += 1).toString(16).padStart(12, "0")}`);
  // P8 wave F（Finding B）：durable 半 —— 单一持久权威。端口在场：构造期读取持久
  // 投影并播种 runtime（重启存活 —— 进程内数组死亡不再抹除合法对手方意图）；
  // 读取被拒 = 装配失败抛出（fail-closed，不带病构造）。
  const durableIntents = dependencies.durableIntents;
  const durableProjections = durableIntents?.listIntentProjections({
    workspaceId: dependencies.workspaceId,
  });
  if (durableProjections !== undefined && durableProjections.status !== "ok") {
    throw new Error(
      `payswap journey durable projection read refused: ${
        durableProjections.status === "refused" ? durableProjections.code : "unknown"
      }`,
    );
  }
  const seedEntries =
    durableProjections?.status === "ok"
      ? durableProjections.records.map((record) => {
          try {
            return {
              intent: JSON.parse(record.intentJson) as PayswapFinancialIntent,
              query: JSON.parse(record.queryJson) as PayswapEligibilityQuery,
              scope: JSON.parse(record.scopeJson) as PayswapIntentScopeResolution,
            };
          } catch {
            throw new Error("payswap journey durable projection read refused: projection_unreadable");
          }
        })
      : undefined;
  const runtime = createPayswapIntentRuntime({
    now: () => new Date(dependencies.now()).toISOString(),
    idMinter,
    resolvePrincipal: dependencies.resolvePrincipal,
    resolveSenderCapability: dependencies.resolveSenderCapability,
    resolveRecipientEvidence: dependencies.resolveRecipientEvidence,
    registry,
    ...(dependencies.resolveParticipants !== undefined
      ? { resolveParticipants: dependencies.resolveParticipants }
      : {}),
    ...(dependencies.resolveParticipantOffers !== undefined
      ? { resolveParticipantOffers: dependencies.resolveParticipantOffers }
      : {}),
    // 聚合读取半：只枚举 provenance 索引内的 registry 编译产物（V7 过滤法则在
    // runtime 侧原样成立 —— 同主体忽略 / 非 send 忽略 / 逐 intentId 去重）。
    // P8 wave F：端口在场 = 读取半换血 —— durable 投盛行（declared[] 停用，单一
    // 持久权威；读取被拒 = fail-closed 抛出 —— 诚实失败，非诚实空集）。
    resolveCounterpartyIntents:
      durableIntents === undefined
        ? () => declared.map((entry) => ({ intent: entry.intent, scope: entry.scope }))
        : () => {
            const read = durableIntents.listIntentProjections({ workspaceId: dependencies.workspaceId });
            if (read.status !== "ok") {
              throw new Error(`payswap journey durable projection read refused: ${read.code}`);
            }
            return read.records.map((record) => ({
              intent: JSON.parse(record.intentJson) as PayswapFinancialIntent,
              scope: JSON.parse(record.scopeJson) as PayswapIntentScopeResolution,
            }));
          },
    ...(seedEntries !== undefined ? { seedEntries } : {}),
  });

  /**
   * P8 wave F：发行义务查找 —— 端口在场 = durable 投盛行按 intentId（缺席 →
   * journey_obligation_missing：投影行缺席的意图永不参与发行 —— 派生面只认持久
   * 权威）；无端口 = legacy declared[]（进程生命周期边界原样）。
   */
  const projectionIntentById = (
    intentId: string,
  ): { readonly intent: PayswapFinancialIntent } | undefined => {
    if (durableIntents === undefined) {
      const entry = declared.find((candidate) => candidate.intent.intentId === intentId);
      return entry === undefined ? undefined : { intent: entry.intent };
    }
    const read = durableIntents.listIntentProjections({ workspaceId: dependencies.workspaceId });
    if (read.status !== "ok") {
      throw new Error(`payswap journey durable projection read refused: ${read.code}`);
    }
    const record = read.records.find((candidate) => candidate.intentId === intentId);
    if (record === undefined) return undefined;
    return { intent: JSON.parse(record.intentJson) as PayswapFinancialIntent };
  };

  const legProvider = (leg: PayswapRouteLeg): string => {
    if (leg.payer.kind === "connected-account") return leg.payer.providerId;
    if (leg.payer.kind === "participant-capability") return `participant:${leg.payer.participantId}`;
    return "";
  };
  const legRecipientId = (leg: PayswapRouteLeg): string =>
    leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : "";
  const sumLegs = (legs: readonly PayswapRouteLeg[]): string => {
    let total = "0.00";
    for (const leg of legs) total = addExactDecimal(total, leg.amount.value);
    return total;
  };

  return {
    declareIntent: async (
      draft,
      sessionId,
      lineage?,
    ): Promise<PayswapJourneyDeclarationVerdict> => {
      const scope = dependencies.resolvePrincipal(sessionId);
      if (scope === null) return { kind: "refused", code: "journey_session_unresolved" };
      // 连接所有权（不可冒充）：草稿的发送连接必须属于会话解析主体的 host 注册闭集。
      // （draft.senderConnectionId 在 draft 形状上是可选域 —— 缺席即不在闭集。）
      const owned = dependencies.resolvePrincipalConnections(scope.principalId);
      if (!owned.includes(typeof draft.senderConnectionId === "string" ? draft.senderConnectionId : "")) {
        return { kind: "refused", code: "journey_connection_not_owned" };
      }
      const compiled = await runtime.compile(draft, sessionId);
      if (compiled.kind !== "compiled") return { kind: "refused", code: "journey_compile_refused" };
      const intent = registry.latest(compiled.intentId);
      if (intent === null) return { kind: "refused", code: "journey_compile_refused" };
      const declaredAt = dependencies.now();
      // P8 wave F（Finding B）：端口在场 = 声明即持久化 —— 完整投影（intent + query
      // + scope + provenance）与意图行/绑定行同事务检写（单一持久权威；declared[]
      // 停用；拒绝 = 旅程 typed 拒绝，零内存残留）。
      if (durableIntents !== undefined) {
        const declaredAtIso = new Date(declaredAt).toISOString();
        const persisted = durableIntents.declareIntent({
          principalId: scope.principalId,
          intentId: intent.intentId,
          intentRevision: intent.revision,
          factsDigest: intentFactsDigestOf(intent),
          declaredAt: declaredAtIso,
          ...(lineage?.admissionId !== undefined ? { admissionId: lineage.admissionId } : {}),
          projection: {
            intentJson: JSON.stringify(intent),
            queryJson: JSON.stringify(compiled.eligibilityQuery),
            scopeJson: JSON.stringify({
              principalId: scope.principalId,
              workspaceKey: scope.workspaceKey,
            }),
            provenanceJson: JSON.stringify({
              sessionId,
              declaredAt: declaredAtIso,
              admissionId: lineage?.admissionId ?? null,
            }),
            workspaceId: dependencies.workspaceId,
          },
        });
        if (persisted.status !== "declared") {
          return {
            kind: "refused",
            code:
              persisted.code === "intent_redeclared"
                ? "journey_intent_redeclared"
                : persisted.code === "admission_unknown"
                  ? "journey_admission_unknown"
                  : persisted.code === "admission_already_bound"
                    ? "journey_admission_already_bound"
                    : "journey_persistence_refused",
          };
        }
        return {
          kind: "declared",
          intentId: compiled.intentId,
          principalId: scope.principalId,
          provenance: { sessionId, scope, declaredAt },
        };
      }
      declared.push({ intent, scope, sessionId, declaredAt });
      return {
        kind: "declared",
        intentId: compiled.intentId,
        principalId: scope.principalId,
        provenance: { sessionId, scope, declaredAt },
      };
    },

    discoverJointOpportunities: (intentId, sessionId) => runtime.discoverOpportunities(intentId, sessionId),

    issueGrants: async ({ opportunity, now }): Promise<PayswapJourneyIssuanceVerdict> => {
      // 发行门（consent ≠ authorization —— §7 阶段非蕴含）：非 feasible 或任一
      // party consent 未决 → typed 拒绝、零铸造。
      if (
        opportunity.state !== "feasible" ||
        !opportunity.partyOutcomes.every((party) => party.consentSatisfied)
      ) {
        return { kind: "refused", code: "journey_consent_outstanding" };
      }
      const route = opportunity.settlementRoute;
      if (opportunity.settlementMode !== "route_legs" || route === null) {
        return { kind: "refused", code: "journey_settlement_route_missing" };
      }
      const nowMs = Date.parse(now);
      // 腿分组：connected-account payer → 主体 grant；participant-capability payer
      // → 参与方 grant（补偿桥接腿的独立授权 —— C13 正向孪生）。
      const principalLegs = new Map<string, PayswapRouteLeg[]>();
      const participantLegs = new Map<string, PayswapRouteLeg[]>();
      for (const leg of route.legs) {
        if (leg.payer.kind === "connected-account") {
          const bucket = principalLegs.get(leg.payer.principalId) ?? [];
          bucket.push(leg);
          principalLegs.set(leg.payer.principalId, bucket);
        } else if (leg.payer.kind === "participant-capability") {
          const bucket = participantLegs.get(leg.payer.participantId) ?? [];
          bucket.push(leg);
          participantLegs.set(leg.payer.participantId, bucket);
        }
      }
      // 两阶段：先全部装配（纯命令），后统一铸造 —— 任一装配拒绝 = 零铸造。
      const mints: Array<{ readonly principalId: string; readonly legIds: readonly string[]; readonly mint: PayswapApprovedGrantMintInput }> = [];
      for (const [principalId, legs] of principalLegs) {
        const obligation = opportunity.obligations.find((o) => o.payerPartyKey === principalId);
        if (obligation === undefined) return { kind: "refused", code: "journey_obligation_missing" };
        // P8 wave F（Finding B）：发行义务查找 = durable 投盛行（投影行缺席的意图
        // 永不参与发行 —— 派生面只认持久权威）。
        const intentEntry = projectionIntentById(obligation.intentId);
        if (intentEntry === undefined) return { kind: "refused", code: "journey_obligation_missing" };
        const firstLeg = legs[0]!;
        if (firstLeg.payer.kind !== "connected-account") {
          return { kind: "refused", code: "journey_connection_not_owned" };
        }
        const payee = firstLeg.payee;
        if (payee.kind !== "verified-recipient") {
          return { kind: "refused", code: "journey_payee_unresolved" };
        }
        const assembled = assemblePayswapIntentGrantMint({
          intentBinding: {
            intentId: obligation.intentId,
            intentRevision: obligation.intentRevision,
            factsDigest: obligation.factsDigest,
          },
          principal: principalId,
          // source 恒取 route 腿 payer 引用里的连接身份（永不借用另一主体的连接）。
          source: {
            connectionId: firstLeg.payer.connectionId,
            accountId: `${firstLeg.payer.connectionId}:primary`,
          },
          recipient: { recipientId: payee.recipientId, evidenceRef: payee.identity.evidenceRef },
          amount: { value: sumLegs(legs), currency: firstLeg.amount.currency },
          purpose: intentEntry.intent.purpose.code,
          legs: legs.map((leg) => ({
            legId: leg.legId,
            provider: legProvider(leg),
            recipientId: legRecipientId(leg),
            amount: leg.amount.value,
            currency: leg.amount.currency,
          })),
          fees: { maxTotalFees: "0.00" },
          workspaceId: dependencies.workspaceId,
          issuedAt: nowMs,
          expiresAt: nowMs + 3_600_000,
        });
        if (assembled.kind !== "assembled") return { kind: "refused", code: assembled.code };
        mints.push({ principalId, legIds: legs.map((leg) => leg.legId), mint: assembled.mint });
      }
      for (const [participantId, legs] of participantLegs) {
        // P8 hotfix（Finding E）：参与方 grant 必绑参与者自己的权威能力证据 —— 从
        // 注册表读取半现取；缺席/不完整 = 装配前提不满足（typed 拒绝，零铸造）。
        const participantEvidence = (dependencies.resolveParticipants?.() ?? [])
          .find((entry) => entry.participantId === participantId)?.verifiedCapability;
        if (participantEvidence === undefined) {
          return { kind: "refused", code: "grant_assembly_capability_evidence_required" };
        }
        const assembled = assemblePayswapParticipantGrantMint({
          participantId,
          capabilityEvidence: {
            evidenceRef: participantEvidence.evidenceRef,
            source: participantEvidence.source,
            verifiedAt: participantEvidence.verifiedAt,
          },
          routeId: route.routeId,
          legs: legs.map((leg) => ({
            legId: leg.legId,
            provider: legProvider(leg),
            recipientId: legRecipientId(leg),
            amount: leg.amount.value,
            currency: leg.amount.currency,
          })),
          fees: { maxTotalFees: "0.00" },
          workspaceId: dependencies.workspaceId,
          issuedAt: nowMs,
          expiresAt: nowMs + 3_600_000,
        });
        if (assembled.kind !== "assembled") return { kind: "refused", code: assembled.code };
        mints.push({ principalId: participantId, legIds: legs.map((leg) => leg.legId), mint: assembled.mint });
      }
      // 统一铸造（§1.3 单一铸造路径 —— 只经配对 minter → ledger）。
      const grants: PayswapJourneyGrantIssued[] = [];
      for (const entry of mints) {
        const record = dependencies.grantHandle.ledger.appendApprovedGrant(
          dependencies.grantHandle.minter.mintApprovedGrant(entry.mint),
        );
        grants.push({
          principalId: entry.principalId,
          authorizationId: record.authorizationId,
          legIds: entry.legIds,
          workspaceId: dependencies.workspaceId,
        });
      }
      return { kind: "issued", grants };
    },
  };
}
