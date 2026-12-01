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
 *    （wave 1 注册表的读取半 —— 读回 + 类别读 = 推导输入）；连接缺席 / 读回
 *    auth-failed / unavailable → null（引擎的 evidence-unavailable，不编造）。
 * 3. **recipient / participants：无生产存储 → 恒 null / 空数组**（法则 C）——
 *    编译器 typed `recipient_evidence_required`：业务拒绝，不伪造证据。接收方
 *    证据存储是 P5 wave G（Worker A）的交付。
 */

import {
  derivePayswapCapabilityRecord,
  type PayswapCapabilityRecord,
} from "@zcode/services/node";
import type { PayswapVerifiedRecipientEvidence } from "@zcode/shared/payswap";
import type { PayswapAccountService } from "@zcode/services/node";
import type { PayswapDesktopIntentResolvers } from "./accountRuntimeWiring.js";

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
  /** 时间源（能力记录推导的 declaredAt —— 与 intent 运行时同一注入时钟）。 */
  readonly now: () => string;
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
      const detail = await accountService.getOverviewData({ connectionId });
      if (detail.kind !== "detail") {
        // refused / expired / revoked → 无证据（不编造）。
        return null;
      }
      // derive：verified 读回 + detail 的证据半 + 类别读 = 推导输入（wave 1 纯
      // 函数）。identityGap 只在 provider 官方不暴露身份时由 adapter 声明 ——
      // getOverviewData 的 detail 不携带 providerAccountId（内部状态），推导
      // 不需要它（只看 kind === "verified"）。
      return derivePayswapCapabilityRecord({
        providerId: detail.connection.providerId,
        connectionId,
        outcome: { kind: "verified", providerAccountId: "resolved-from-overview" },
        ...(detail.evidence !== undefined ? { evidence: detail.evidence } : {}),
        data: detail.data,
        now: dependencies.now(),
      });
    } catch {
      return null;
    }
  };

  return {
    resolvePrincipal: (sessionId) => dependencies.resolveScope?.(sessionId) ?? null,
    resolveSenderCapability: (senderConnectionId) =>
      resolveSenderCapability(senderConnectionId),
    resolveRecipientEvidence: () => null,
  };
}
