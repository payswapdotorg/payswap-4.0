/**
 * PaySwap P6 wave 3B —— 确定性 区块链 vs PSP 路由比较器（规范路线图 P6
 * Acceptance 条款实现；零浮点 BigInt exact 运算、无 IO、无时钟）。
 * wave V6（TL2 finding E）：证据裁决仅 presence-only —— eligible 恒 provisional
 * （typed evidenceAdjudication），pspEvidenceRef 缺席 fail-closed（psp_evidence_missing）。
 */

import type {
  PayswapChainComparisonBlockerCode,
  PayswapChainVsPspVerdict,
  PayswapRouteComparisonOption,
} from "@zcode/shared/payswap";
import { addExactDecimal, compareExactDecimal } from "./opportunityRanking.js";

const RISK_ORDER: Record<PayswapChainVsPspVerdict["finalityReorgRisk"], number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

export interface PayswapChainVsPspComparisonInput {
  readonly targetCurrency: string;
  readonly options: readonly PayswapRouteComparisonOption[];
  readonly now: string;
}

export interface PayswapChainVsPspComparisonResult {
  readonly now: string;
  readonly targetCurrency: string;
  readonly verdicts: readonly PayswapChainVsPspVerdict[];
}

export function comparePayswapChainVsPspRoutes(
  input: PayswapChainVsPspComparisonInput,
): PayswapChainVsPspComparisonResult {
  const nowMs = Date.parse(input.now);
  const rawVerdicts: PayswapChainVsPspVerdict[] = [];

  for (const option of input.options) {
    const blockers: PayswapChainComparisonBlockerCode[] = [];

    // 1) 桥 / 跨链互换 / 封装资产永不是直连路由（规范路线图 P6 强条款）。
    if (option.mechanism === "bridge") {
      blockers.push("route_bridge_unsupported");
    } else if (option.mechanism === "cross_chain_swap") {
      blockers.push("route_cross_chain_swap_unsupported");
    } else if (option.mechanism === "wrapped_asset") {
      blockers.push("route_wrapped_asset_unsupported");
    }

    // 2) 法律 / 通道合规必须有证据支撑。
    if (option.corridorEligibility === "unknown" || option.corridorEvidenceRef === undefined) {
      blockers.push("corridor_eligibility_unevidenced");
    } else if (option.corridorEligibility === "evidenced_ineligible") {
      blockers.push("corridor_ineligible");
    }

    // 3) 区块链证据快照新鲜度与签名校验（缺失 / 过期 / 未签名均 fail-closed）。
    if (option.railFamily === "blockchain") {
      const snap = option.chainSnapshot;
      if (snap === undefined) {
        blockers.push("chain_evidence_missing");
      } else {
        if (snap.signedAttestationRef === undefined || snap.signedAttestationRef.trim().length === 0) {
          blockers.push("chain_evidence_unsigned");
        }
        const expMs = Date.parse(snap.expiresAt);
        if (Number.isNaN(nowMs) || Number.isNaN(expMs) || expMs <= nowMs) {
          blockers.push("chain_evidence_stale");
        }
      }
    }

    // 3.5) PSP 证据 fail-closed（wave V6 finding E）：pspEvidenceRef 缺席/空白 = 无任何
    // PSP 能力证据 → 不再凭空 eligible（chain_evidence_unsigned 同款镜像）。
    if (
      option.railFamily === "psp" &&
      (option.pspEvidenceRef === undefined || option.pspEvidenceRef.trim().length === 0)
    ) {
      blockers.push("psp_evidence_missing");
    }

    // 4) 币种一致性与估费/实费严格分离（exact BigInt，零浮点）。
    let estimatedCostTotal = "0.00";
    let actualEvidenceCostTotal = "0.00";
    if (option.transferAmount.currency !== input.targetCurrency) {
      blockers.push("comparison_currency_mismatch");
    }
    const costItems = [
      option.gasCost,
      option.platformRelayerFee,
      option.conversionLiquidityCost,
    ].filter((c): c is NonNullable<typeof c> => c !== undefined);

    for (const item of costItems) {
      if (item.amount.currency !== input.targetCurrency) {
        blockers.push("comparison_currency_mismatch");
        continue;
      }
      if (item.basis === "estimate") {
        estimatedCostTotal = addExactDecimal(estimatedCostTotal, item.amount.value);
      } else {
        actualEvidenceCostTotal = addExactDecimal(actualEvidenceCostTotal, item.amount.value);
      }
    }

    const totalIncrementalCost = addExactDecimal(estimatedCostTotal, actualEvidenceCostTotal);
    const finalityReorgRisk: PayswapChainVsPspVerdict["finalityReorgRisk"] =
      option.railFamily === "blockchain"
        ? (option.chainSnapshot?.finalityReorgRisk ?? "high")
        : "none";
    const networkCongestion: PayswapChainVsPspVerdict["networkCongestion"] =
      option.railFamily === "blockchain"
        ? (option.chainSnapshot?.networkCongestion ?? "degraded")
        : "not_applicable";

    const tradeOffs: string[] = [];
    if (compareExactDecimal(estimatedCostTotal, "0.00") > 0) {
      tradeOffs.push(
        `includes ${estimatedCostTotal} ${input.targetCurrency} estimated fee/gas (distinguished from ${actualEvidenceCostTotal} ${input.targetCurrency} actual-evidence fees)`,
      );
    }
    if (option.railFamily === "blockchain" && option.privacy === "public_ledger") {
      tradeOffs.push("public-ledger visibility exposes transfer metadata on-chain");
    }
    if (finalityReorgRisk === "medium" || finalityReorgRisk === "high") {
      tradeOffs.push(`carries ${finalityReorgRisk} finality/reorganization risk`);
    }
    if (networkCongestion === "high" || networkCongestion === "degraded") {
      tradeOffs.push(`network congestion is ${networkCongestion}`);
    }
    // wave V6（finding E）：eligible 资格恒 provisional —— 证据引用仅做存在性/新鲜度
    // 检查，真实性裁决在上游 host 证据权威；显式声明依赖上游验证。
    if (blockers.length === 0) {
      tradeOffs.push(
        "eligibility is provisional: evidence references are presence-checked only and have not been validated against host evidence authorities",
      );
    }

    rawVerdicts.push({
      optionId: option.optionId,
      railFamily: option.railFamily,
      mechanism: option.mechanism,
      eligible: blockers.length === 0,
      executable: false,
      currency: input.targetCurrency,
      transferAmount: option.transferAmount.value,
      estimatedCostTotal,
      actualEvidenceCostTotal,
      totalIncrementalCost,
      estimatedCompletionMs: option.estimatedCompletionMs,
      finalityReorgRisk,
      networkCongestion,
      privacy: option.privacy,
      blockerCodes: [...new Set(blockers)],
      evidenceAdjudication: "presence-checked-provisional",
      tradeOffs,
    });
  }

  // 确定性排序：eligible 先 → totalIncrementalCost 升序 → finalityReorgRisk 升序 →
  // estimatedCompletionMs 升序 → optionId 字典序。
  const sorted = [...rawVerdicts].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    const cmpCost = compareExactDecimal(a.totalIncrementalCost, b.totalIncrementalCost);
    if (cmpCost !== 0) return cmpCost;
    const cmpRisk = RISK_ORDER[a.finalityReorgRisk] - RISK_ORDER[b.finalityReorgRisk];
    if (cmpRisk !== 0) return cmpRisk;
    if (a.estimatedCompletionMs !== b.estimatedCompletionMs) {
      return a.estimatedCompletionMs - b.estimatedCompletionMs;
    }
    return a.optionId < b.optionId ? -1 : a.optionId > b.optionId ? 1 : 0;
  });

  // 跨候选权衡补充（当最便宜的可行方案比另一可行方案更慢或风险更高时显式标出）。
  const eligible = sorted.filter((v) => v.eligible);
  const fastestMs =
    eligible.length > 0 ? Math.min(...eligible.map((v) => v.estimatedCompletionMs)) : null;
  const lowestRisk =
    eligible.length > 0 ? Math.min(...eligible.map((v) => RISK_ORDER[v.finalityReorgRisk])) : null;

  const verdicts = sorted.map((v) => {
    const extra: string[] = [];
    if (v.eligible && fastestMs !== null && v.estimatedCompletionMs > fastestMs) {
      extra.push(`slower than fastest eligible option (${v.estimatedCompletionMs}ms vs ${fastestMs}ms)`);
    }
    if (v.eligible && lowestRisk !== null && RISK_ORDER[v.finalityReorgRisk] > lowestRisk) {
      extra.push(`higher finality/reorg risk (${v.finalityReorgRisk}) than lower-risk eligible option`);
    }
    return extra.length === 0 ? v : { ...v, tradeOffs: [...v.tradeOffs, ...extra] };
  });

  return { now: input.now, targetCurrency: input.targetCurrency, verdicts };
}
