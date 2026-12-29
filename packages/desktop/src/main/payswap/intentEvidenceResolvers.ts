/**
 * PaySwap P5 wave F —— 生产 intent 证据解析半（shared CONTRACT「P5 wave F」）。
 *
 * 缺陷史：wave A2 的桥/运行时/引擎全链路有法则证明，但生产装配从未供给
 * `intentResolvers` —— intentRuntime 恒 null，桥对三个意图面恒答 reader_error。
 * 本模块是**生产** resolver 工厂：
 *
 * 法则：
 * 1. **principal 永远 host 解析（D4）**：§8.1 的权威会话 oracle 住 agent protocol
 *    host，desktop main 没有会话 oracle —— 所以解析在 agent host 侧发生、已解析
 *    scope 跨桥到达。`resolveScope(sessionId)` 返回已解析 scope 或 null（未解析
 *    = intent_unknown，absence is not disclosure —— 永不从 hint 猜 principal）。
 * 2. **sender capability = 活账户运行时**（法则 B）：按连接现取最新能力记录
 *    （wave 1 注册表的读取半 —— 读回 + 类别读 = 推导输入；P8 wave J GAP-1 起，
 *    写能力证据读取半在位时写操作条目同批并入 —— 同一推导、同一条记录）；连接
 *    缺席 / 读回 auth-failed / unavailable → null（引擎的 evidence-unavailable，
 *    不编造）。
 * 3. **recipient / participants：无生产存储 → 恒 null / 空数组**（法则 C）——
 *    编译器 typed `recipient_evidence_required`：业务拒绝，不伪造证据。接收方
 *    证据存储是 P5 wave G（Worker A）的交付。
 */

import {
  derivePayswapCapabilityRecord,
  type PayswapCapabilityRecord,
} from "@zcode/services/node";
import type { PayswapAccountService } from "@zcode/services/node";
import type { PayswapRouteFxConversionEvidence } from "@zcode/services/node";
import type { PayswapWriteCapabilityEvidence } from "@zcode/services/node";
import type { PayswapParticipantCapabilityEvidence, PayswapRouteParticipantOffer } from "@zcode/shared/payswap";
import { isPayswapExtensionProviderId } from "@zcode/shared/payswap";
import type { PayswapDesktopIntentResolvers } from "./accountRuntimeWiring.js";
import type { PayswapVerifiedRecipientEvidenceRegistry } from "./recipientEvidenceRegistry.js";

export interface PayswapResolvedIntentScope {
  readonly principalId: string;
  readonly workspaceKey: string;
}

export interface PayswapProductionIntentResolverDependencies {
  /**
   * 已解析 scope 的 fallback 来源。P5 wave W：解析在 agent host 侧发生、**结果跨桥**
   * （桥请求的 resolvedScope = §8.1 解析 outcome + host 铸造的本地主体）—— intent
   * 运行时直读该 scope，本回调只在桥请求缺 scope 时被咨询（注入双的测试面）。生产
   * 装配省略（desktop main 没有会话 oracle —— 永不从 sessionId hint 猜 principal）；
   * 省略时 resolvePrincipal 恒 null（fail-closed → intent_unknown）。
   */
  readonly resolveScope?: (sessionId: string) => PayswapResolvedIntentScope | null;
  /** 活账户服务（受监督运行时的单写者面 —— 读回现取）。 */
  readonly getAccountService: () => Promise<PayswapAccountService>;
  /**
   * P8 wave J GAP-1 —— 写能力证据读取半（运行时的只读面：同一凭据端口 + 托管路由
   * transport）。在位 → sender 记录的写操作条目由 provider 证据推导（经真实读回 +
   * 证据端口 + 纯推导，零硬编码能力），账户身份用读回真值；缺席 → 写半诚实未知
   * （记录无写条目 —— 写路径 typed 拒绝，绝不乐观默认）。
   */
  readonly readWriteCapabilityEvidence?: (connectionId: string) => Promise<PayswapWriteCapabilityEvidence | null>;
  /** 时间源（能力记录推导的 declaredAt —— 与 intent 运行时同一注入时钟）。 */
  readonly now: () => string;
  /**
   * 接收方证据注册表（P5 wave G —— 法则 C 的 wave G 交付）：生产
   * `resolveRecipientEvidence` 从本表现取；注册表缺席 → 恒 null（诚实缺席 ——
   * 编译器 typed `recipient_evidence_required`，不伪造证据）。
   */
  readonly recipientRegistry?: PayswapVerifiedRecipientEvidenceRegistry;
  /**
   * wave V4（TL2 finding B）—— 生产 offer 注册表按 routeId 的读取半（参与方显式
   * 声明的补偿唯一证据源；宿主自有注册表实例，工厂只透传读取半）；缺席 = 诚实空。
   */
  readonly resolveParticipantOffers?: (routeId: string) => readonly PayswapRouteParticipantOffer[];
  /** wave V4 —— rail-bridge 参与方证据读取半（证据源在场时供给）；缺席 = 诚实空。 */
  readonly resolveParticipants?: () => readonly PayswapParticipantCapabilityEvidence[];
  /** wave V4 —— FX 换算证据读取半（evaluator fail-closed 照旧）；缺席 = 诚实空。 */
  readonly resolveFxConversions?: () => readonly PayswapRouteFxConversionEvidence[];
}

/**
 * 生产 resolver 工厂。`resolveSenderCapability(connectionId)` 经活账户服务的
 * `getOverviewData`（验证读 + 类别读）现取推导输入，再过 wave 1 的纯推导
 * `derivePayswapCapabilityRecord` —— 与测试注入面同一法则，零硬编码能力。
 */
export function createPayswapProductionIntentResolvers(
  dependencies: PayswapProductionIntentResolverDependencies,
): PayswapDesktopIntentResolvers {
  const resolveSenderCapability = async (connectionId: string): Promise<PayswapCapabilityRecord | null> => {
    try {
      const accountService = await dependencies.getAccountService();
      // P8.3（services CONTRACT「The capability record of an installed adapter's account」）：
      // 已安装 adapter 的账户没有概览读（不留秘密）—— 其写证据只来自已安装写路径，经
      // 同一个写能力证据读取半（runtime.writeCapabilityEvidence）。连接非 connected /
      // 读取半缺席 / 证据缺席或 provider 错配 → 无记录（不编造）。记录经与内置 provider
      // 同一个纯推导产出 —— 不二开词汇表。
      const installed = (await accountService.listConnections()).find(
        (row) => row.connectionId === connectionId,
      );
      if (installed !== undefined && isPayswapExtensionProviderId(installed.providerId)) {
        if (installed.status !== "connected" || dependencies.readWriteCapabilityEvidence === undefined) return null;
        const evidence = await dependencies.readWriteCapabilityEvidence(connectionId);
        if (
          evidence === null ||
          evidence.providerId !== installed.providerId ||
          evidence.providerAccountId === null
        ) {
          return null;
        }
        return derivePayswapCapabilityRecord({
          providerId: installed.providerId,
          connectionId,
          outcome: { kind: "verified", providerAccountId: evidence.providerAccountId },
          writeCapabilityEvidence: evidence,
          now: dependencies.now(),
        });
      }
      const detail = await accountService.getOverviewData({ connectionId });
      if (detail.kind !== "detail") {
        // refused / expired / revoked → 无证据（不编造）。
        return null;
      }
      // P8 wave J GAP-1 —— 写能力证据读取半：读取半在位 → 写操作条目由 provider
      // 证据推导并入同一条记录（同一 schema、同一状态闭集）；证据缺席 / 读取半
      // 降级 / provider 错配 → 写半诚实未知（读半照常，绝不静默、绝不乐观默认）。
      let writeCapabilityEvidence: PayswapWriteCapabilityEvidence | undefined;
      let providerAccountId = "resolved-from-overview";
      if (dependencies.readWriteCapabilityEvidence !== undefined) {
        try {
          const evidence = await dependencies.readWriteCapabilityEvidence(connectionId);
          if (evidence !== null) {
            if (evidence.providerId !== detail.connection.providerId) {
              // 供图装配漂移 = 装配错误事实：写半诚实未知 + 可见上报（伪造或错接的
              // 证据绝不进记录）。
              console.error(
                `[payswap] write-capability evidence provider mismatch ('${evidence.providerId}' vs connection provider '${detail.connection.providerId}'); write half stays unknown`,
              );
            } else {
              writeCapabilityEvidence = evidence;
              // 账户身份 = 读回真值（evidence 端口的读回产物）；证据面未读到身份
              // （null）时保持读半的既有行为。
              if (evidence.providerAccountId !== null) providerAccountId = evidence.providerAccountId;
            }
          }
        } catch (error) {
          // fail-safe 可见性（下方同一法则）：降级不抛出，但绝不静默 —— 读半照常、
          // 写半 unknown（unknown ≠ enabled；写路径 typed 拒绝）。
          console.error("[payswap] write-capability evidence resolution degraded (write half unknown):", error);
        }
      }
      // derive：verified 读回 + detail 的证据半 + 类别读 = 推导输入（wave 1 纯
      // 函数）。identityGap 只在 provider 官方不暴露身份时由 adapter 声明 ——
      // getOverviewData 的 detail 不携带 providerAccountId（内部状态），推导
      // 不需要它（只看 kind === "verified"）。
      // P5 wave W 审计修复（缺陷 4）：evidence 必须进 outcome（derive 读
      // `input.outcome.evidence`）—— PR #114 曾把它散在 derive 输入顶层而被
      // 静默丢弃（Stripe 能力旗永不进生产 sender 记录；wave F 电池的弱断言
      // `some enabled|available` 被 balances.read 掩盖）。
      return derivePayswapCapabilityRecord({
        providerId: detail.connection.providerId,
        connectionId,
        outcome: {
          kind: "verified",
          providerAccountId,
          ...(detail.evidence !== undefined ? { evidence: detail.evidence } : {}),
        },
        // 写能力证据是推导输入的顶层字段（与 outcome 并列 —— wave 1 推导面的形状），
        // 不是 outcome 的一部分；放错位置会被静默丢弃（零写条目 = 写半 unknown）。
        ...(writeCapabilityEvidence === undefined ? {} : { writeCapabilityEvidence }),
        data: detail.data,
        now: dependencies.now(),
      });
    } catch (error) {
      // fail-safe 可见性（accountWarmup 法则 3 同款）：降级不抛出，但绝不静默 ——
      // live journey 2026-12-01 的两处生产缺陷（evidence 丢布线 / schema 漂移）正是
      // 靠这条可见性线定位。console.error 在 desktop main 进程落到宿主日志。
      console.error("[payswap] intent sender-capability resolution degraded (no evidence):", error);
      return null;
    }
  };

  return {
    resolvePrincipal: (sessionId) => dependencies.resolveScope?.(sessionId) ?? null,
    resolveSenderCapability: (senderConnectionId) =>
      resolveSenderCapability(senderConnectionId),
    // P5 wave G（法则 C 的交付）：注册表在场的已验证接收方从表现取（读回 + 三元组
    // 校验都在声明时完成 —— 读取半是纯查表）；注册表缺席 → 恒 null（诚实缺席）。
    resolveRecipientEvidence: (recipientId) =>
      dependencies.recipientRegistry?.resolve(recipientId) ?? null,
    // wave V4（TL2 finding B）：证据源在场时透传宿主读取半；缺席 = 诚实空。
    ...(dependencies.resolveParticipants === undefined
      ? {}
      : { resolveParticipants: () => dependencies.resolveParticipants!() }),
    ...(dependencies.resolveParticipantOffers === undefined
      ? {}
      : { resolveParticipantOffers: (routeId: string) => dependencies.resolveParticipantOffers!(routeId) }),
    ...(dependencies.resolveFxConversions === undefined
      ? {}
      : { resolveFxConversions: () => dependencies.resolveFxConversions!() }),
  };
}
