/**
 * PaySwap P6 wave O/O2 —— 确定性 multi-intent opportunity 引擎入口（TL1 handoff
 * §3 Work packages A/B/C；组装半住 `opportunityAssembly.ts`，发现 builder 住
 * `opportunityDiscovery.ts`，排序/权衡住 `opportunityRanking.ts`，共享输入契约
 * 住叶子模块 `opportunityContracts.ts` —— 本文件只持 typed 拒绝与确定性枚举序）。
 *
 * 法则（normative）：
 * 1. **纯确定性**：无 IO、无凭据、无 provider 触达、无随机；id 为完整身份元组
 *    SHA-256。
 * 2. **原义务不可变**：输入 intent 永不被改写；履行证明以 exact 十进制等式逐字
 *    构造。
 * 3. **同一金融法则栈**：所有结算腿复用 P5 `evaluatePayswapRoutes` —— 不立第二
 *    金融权威。
 * 4. **四类发现枚举序**：i<j 对（netting/assisted/conditional）先；三方有向环
 *    （i<j, k≠j, 全 > i）随后；最终经 `rankPayswapOpportunities` 确定性排序。
 * 5. **无权威外溢**：不发现 intent（输入是已声明集）、不授权、不提交、不写账
 *    —— 机会恒 `executable: false`（P6 只发现与评估，不执行）。
 */

import type { PayswapOpportunityCandidate } from "@zcode/shared/payswap";
import { rankPayswapOpportunities } from "./opportunityRanking.js";
import {
  buildBilateralAndAssisted,
  buildConditionalOpportunities,
  buildThreePartyCycle,
} from "./opportunityDiscovery.js";
import type {
  PayswapOpportunityDiscoveryInput,
  PayswapOpportunityEngineOutcome,
} from "./opportunityContracts.js";

export type {
  PayswapObligationInput,
  PayswapOpportunityDiscoveryInput,
  PayswapOpportunityEngineOutcome,
} from "./opportunityContracts.js";

export function discoverPayswapOpportunities(
  input: PayswapOpportunityDiscoveryInput,
): PayswapOpportunityEngineOutcome {
  const obligations = [...input.obligations].sort((x, y) =>
    x.intent.intentId < y.intent.intentId ? -1 : x.intent.intentId > y.intent.intentId ? 1 : 0,
  );
  const consideredIntentIds = obligations.map((o) => o.intent.intentId);
  if (obligations.length < 2) {
    return {
      kind: "refused",
      refused: {
        code: "opportunity_insufficient_intents",
        message:
          "multi-intent opportunity discovery requires at least two independently submitted intents in the same scope.",
      },
    };
  }
  for (const o of obligations) {
    if (o.intent.kind !== "send") {
      return {
        kind: "refused",
        refused: {
          code: "opportunity_kind_unsupported",
          message: `intent '${o.intent.intentId}' has kind '${o.intent.kind}'; wave O/O2 discovery covers 'send' obligations only.`,
        },
      };
    }
  }

  const opportunities: PayswapOpportunityCandidate[] = [];

  // 1) Bilateral netting + participant-assisted + conditional over i < j pairs
  for (let i = 0; i < obligations.length; i += 1) {
    for (let j = i + 1; j < obligations.length; j += 1) {
      opportunities.push(...buildBilateralAndAssisted(obligations[i]!, obligations[j]!, input));
      opportunities.push(...buildConditionalOpportunities(obligations[i]!, obligations[j]!, input));
    }
  }

  // 2) Canonical 3-party directed cycles over distinct index triples (i<j, k≠j, all > i)
  for (let i = 0; i < obligations.length; i += 1) {
    for (let j = i + 1; j < obligations.length; j += 1) {
      for (let k = i + 1; k < obligations.length; k += 1) {
        if (j === k) continue;
        const cycleCandidate = buildThreePartyCycle(
          [obligations[i]!, obligations[j]!, obligations[k]!],
          input,
        );
        if (cycleCandidate !== null) opportunities.push(cycleCandidate);
      }
    }
  }

  return {
    kind: "discovered",
    consideredIntentIds,
    opportunities: rankPayswapOpportunities(opportunities),
  };
}
