/**
 * PaySwap P6 wave 3B —— 区块链 vs PSP 路由比较与跨链桥/跨链互换/封装资产
 * fail-closed 法则电池（规范路线图 P6 Acceptance 条款证明）。
 */

import { describe, expect, it } from "vitest";
import {
  payswapChainVsPspVerdictSchema,
  type PayswapRouteComparisonOption,
} from "@zcode/shared/payswap";
import { comparePayswapChainVsPspRoutes } from "@zcode/services/node";

const NOW = "2026-12-01T12:00:00.000Z";

function freshChainOption(
  overrides: Partial<PayswapRouteComparisonOption> = {},
): PayswapRouteComparisonOption {
  return {
    optionId: "opt-chain-base-usdc",
    railFamily: "blockchain",
    mechanism: "direct_transfer",
    transferAmount: { value: "100.00", currency: "USD" },
    gasCost: {
      amount: { value: "0.15", currency: "USD" },
      basis: "estimate",
      evidenceRef: "ev-gas-base-1",
    },
    platformRelayerFee: {
      amount: { value: "0.10", currency: "USD" },
      basis: "actual_evidence",
      evidenceRef: "ev-relayer-1",
    },
    conversionLiquidityCost: {
      amount: { value: "0.05", currency: "USD" },
      basis: "estimate",
      evidenceRef: "ev-liq-1",
    },
    estimatedCompletionMs: 12_000,
    privacy: "public_ledger",
    corridorEligibility: "evidenced_eligible",
    corridorEvidenceRef: "ev-corridor-us-1",
    chainSnapshot: {
      snapshotId: "snap-base-1",
      chainId: "eip155:8453",
      networkName: "base-mainnet",
      tokenSymbol: "USDC",
      tokenContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      infrastructureProvider: "alchemy-primary",
      capturedAt: "2026-12-01T11:59:00.000Z",
      expiresAt: "2026-12-01T12:05:00.000Z",
      signedAttestationRef: "att-base-1",
      networkCongestion: "low",
      finalityReorgRisk: "medium",
    },
    ...overrides,
  };
}

function pspOption(
  overrides: Partial<PayswapRouteComparisonOption> = {},
): PayswapRouteComparisonOption {
  return {
    optionId: "opt-psp-stripe",
    railFamily: "psp",
    mechanism: "direct_transfer",
    transferAmount: { value: "100.00", currency: "USD" },
    platformRelayerFee: {
      amount: { value: "1.50", currency: "USD" },
      basis: "actual_evidence",
      evidenceRef: "ev-stripe-fee-1",
    },
    estimatedCompletionMs: 3_000,
    privacy: "standard",
    corridorEligibility: "evidenced_eligible",
    corridorEvidenceRef: "ev-corridor-us-1",
    pspEvidenceRef: "ev-stripe-cap-1",
    ...overrides,
  };
}

describe("PaySwap P6 wave 3B — chain-vs-PSP comparison & bridge/wrapped-asset guard", () => {
  it("compares blockchain vs PSP routes with exact decimal math, distinguishes estimates from actual fees, and explains speed/risk/privacy trade-offs", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [pspOption(), freshChainOption()],
      now: NOW,
    });
    expect(result.verdicts).toHaveLength(2);
    const [first, second] = result.verdicts;
    expect(first?.optionId).toBe("opt-chain-base-usdc");
    expect(first?.eligible).toBe(true);
    expect(first?.executable).toBe(false);
    // 0.15 gas (estimate) + 0.05 liquidity (estimate) = 0.20 estimated; 0.10 relayer = 0.10 actual; total = 0.30
    expect(first?.estimatedCostTotal).toBe("0.20");
    expect(first?.actualEvidenceCostTotal).toBe("0.10");
    expect(first?.totalIncrementalCost).toBe("0.30");
    expect(first?.tradeOffs.some((t) => t.includes("estimated fee/gas"))).toBe(true);
    expect(first?.tradeOffs.some((t) => t.includes("slower than fastest eligible option"))).toBe(true);
    expect(first?.tradeOffs.some((t) => t.includes("higher finality/reorg risk"))).toBe(true);
    expect(first?.tradeOffs.some((t) => t.includes("public-ledger visibility"))).toBe(true);

    expect(second?.optionId).toBe("opt-psp-stripe");
    expect(second?.estimatedCostTotal).toBe("0.00");
    expect(second?.actualEvidenceCostTotal).toBe("1.50");
    expect(second?.totalIncrementalCost).toBe("1.50");
    for (const v of result.verdicts) {
      expect(payswapChainVsPspVerdictSchema.safeParse(v).success).toBe(true);
    }
  });

  it("bridges, cross-chain swaps, and wrapped assets are NEVER direct/eligible routes and always fail closed", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [
        freshChainOption({ optionId: "opt-bridge", mechanism: "bridge" }),
        freshChainOption({ optionId: "opt-swap", mechanism: "cross_chain_swap" }),
        freshChainOption({ optionId: "opt-wrapped", mechanism: "wrapped_asset" }),
      ],
      now: NOW,
    });
    const byId = Object.fromEntries(result.verdicts.map((v) => [v.optionId, v]));
    expect(byId["opt-bridge"]?.eligible).toBe(false);
    expect(byId["opt-bridge"]?.executable).toBe(false);
    expect(byId["opt-bridge"]?.blockerCodes).toContain("route_bridge_unsupported");

    expect(byId["opt-swap"]?.eligible).toBe(false);
    expect(byId["opt-swap"]?.blockerCodes).toContain("route_cross_chain_swap_unsupported");

    expect(byId["opt-wrapped"]?.eligible).toBe(false);
    expect(byId["opt-wrapped"]?.blockerCodes).toContain("route_wrapped_asset_unsupported");
  });

  it("missing, stale, or unsigned chain snapshots, unevidenced corridors, and currency mismatches all fail closed", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [
        freshChainOption({ optionId: "opt-no-snap", chainSnapshot: undefined }),
        freshChainOption({
          optionId: "opt-stale-snap",
          chainSnapshot: { ...freshChainOption().chainSnapshot!, expiresAt: "2026-12-01T11:59:59.000Z" },
        }),
        freshChainOption({
          optionId: "opt-unsigned-snap",
          chainSnapshot: { ...freshChainOption().chainSnapshot!, signedAttestationRef: undefined },
        }),
        pspOption({ optionId: "opt-unknown-corridor", corridorEligibility: "unknown", corridorEvidenceRef: undefined }),
        pspOption({
          optionId: "opt-eur-fee",
          platformRelayerFee: { amount: { value: "2.00", currency: "EUR" }, basis: "actual_evidence", evidenceRef: "ev-eur" },
        }),
      ],
      now: NOW,
    });
    const byId = Object.fromEntries(result.verdicts.map((v) => [v.optionId, v]));
    expect(byId["opt-no-snap"]?.blockerCodes).toContain("chain_evidence_missing");
    expect(byId["opt-stale-snap"]?.blockerCodes).toContain("chain_evidence_stale");
    expect(byId["opt-unsigned-snap"]?.blockerCodes).toContain("chain_evidence_unsigned");
    expect(byId["opt-unknown-corridor"]?.blockerCodes).toContain("corridor_eligibility_unevidenced");
    expect(byId["opt-eur-fee"]?.blockerCodes).toContain("comparison_currency_mismatch");
    expect(byId["opt-eur-fee"]?.actualEvidenceCostTotal).toBe("0.00");
    expect(result.verdicts.every((v) => v.eligible === false && v.executable === false)).toBe(true);
  });
});

describe("P6 wave V6 — comparator evidence boundary (finding E)", () => {
  it("a PSP option without pspEvidenceRef can no longer be marked eligible (psp_evidence_missing, fail-closed)", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [
        pspOption({ optionId: "opt-psp-no-evidence", pspEvidenceRef: undefined }),
        pspOption({ optionId: "opt-psp-blank-evidence", pspEvidenceRef: "   " }),
      ],
      now: NOW,
    });
    const byId = Object.fromEntries(result.verdicts.map((v) => [v.optionId, v]));
    // PSP 无能力证据 → 不凭空 eligible（typed blocker，chain_evidence_unsigned 镜像）。
    expect(byId["opt-psp-no-evidence"]?.eligible).toBe(false);
    expect(byId["opt-psp-no-evidence"]?.blockerCodes).toContain("psp_evidence_missing");
    expect(byId["opt-psp-blank-evidence"]?.eligible).toBe(false);
    expect(byId["opt-psp-blank-evidence"]?.blockerCodes).toContain("psp_evidence_missing");
  });

  it("eligible verdicts are explicitly provisional: presence-only evidence adjudication (typed field + standing trade-off)", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [pspOption({ optionId: "opt-psp-evidenced" }), freshChainOption({ optionId: "opt-chain-fresh" })],
      now: NOW,
    });
    const byId = Object.fromEntries(result.verdicts.map((v) => [v.optionId, v]));
    // 有证据的 PSP 与新鲜 chain 快照保持 eligible —— 但资格恒 provisional。
    expect(byId["opt-psp-evidenced"]?.eligible).toBe(true);
    expect(byId["opt-chain-fresh"]?.eligible).toBe(true);
    for (const verdict of result.verdicts) {
      expect(verdict.evidenceAdjudication).toBe("presence-checked-provisional");
    }
    for (const verdict of result.verdicts) {
      if (!verdict.eligible) continue;
      expect(verdict.tradeOffs.some((t) => t.includes("presence-checked only"))).toBe(true);
    }
    // wire 形状过 strict schema（GREEN 增列后仍通过 —— 输出契约一致性）。
    for (const verdict of result.verdicts) {
      expect(payswapChainVsPspVerdictSchema.safeParse(verdict).success).toBe(true);
    }
  });
});

describe("P6 wave V10 — comparator boundary pins (formal handoff §5 mandatory rows)", () => {
  it("a non-empty but unregistered PSP evidence reference stays presence-checked-provisional — authority-validated is unrepresentable", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [pspOption({ optionId: "opt-psp-unregistered-ref", pspEvidenceRef: "psp-ref-unregistered-xyz" })],
      now: NOW,
    });
    expect(result.verdicts).toHaveLength(1);
    const verdict = result.verdicts[0]!;
    // §5 row 1：非空引用 ≠ 已认证 —— 存在性检查通过 → provisional，standing trade-off 在列。
    expect(verdict.evidenceAdjudication).toBe("presence-checked-provisional");
    expect(verdict.tradeOffs.some((t) => t.includes("eligibility is provisional"))).toBe(true);
    // 闭集执行：伪造 authority-validated 的裁决在 strict schema 面 fail-closed（不可表示）。
    const forged = { ...verdict, evidenceAdjudication: "authority-validated" };
    expect(payswapChainVsPspVerdictSchema.safeParse(forged).success).toBe(false);
  });

  it("a PSP evidence reference whose corridor/participant match cannot be proven stays provisional at the comparator face (validation is upstream)", () => {
    const result = comparePayswapChainVsPspRoutes({
      targetCurrency: "USD",
      options: [
        pspOption({ optionId: "opt-psp-other-corridor-ref", pspEvidenceRef: "psp-ref-other-corridor" }),
      ],
      now: NOW,
    });
    expect(result.verdicts).toHaveLength(1);
    const verdict = result.verdicts[0]!;
    // §5：comparator 仅存在性/新鲜度检查 —— 引用归属与走廊真实性裁决属上游证据权威；
    // 结果恒 provisional，eligible 永不蕴含已验证；wire 形状照旧过 strict schema。
    expect(verdict.evidenceAdjudication).toBe("presence-checked-provisional");
    expect(verdict.tradeOffs.some((t) => t.includes("eligibility is provisional"))).toBe(true);
    expect(payswapChainVsPspVerdictSchema.safeParse(verdict).success).toBe(true);
  });
});
