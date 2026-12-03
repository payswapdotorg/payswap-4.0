/**
 * PaySwap P6 wave O2 —— 机会级全维度经济排序与权衡解释器（TL1 handoff §3
 * Work package C）。
 *
 * 纪律：
 * - 零浮点金融运算（exact BigInt 十进制 + 整数 bps/ms）。
 * - 确定性排序：state 优先序 → grossSavings 降序 → transfersAvoided 降序 →
 *   reliabilityBps 降序 → estimatedCompletionMs 升序 → legCount 升序 →
 *   opportunityId 字典序。
 * - 显式权衡说明：当排序领先的更便宜机会比其他可行候选更慢或可靠性更低、或
 *   涉及更多对手方/隐私披露/未接受承诺时，必须显式写入 `tradeOffs` 与
 *   `rankingRationale`。
 */

import type {
  PayswapOpportunityCandidate,
  PayswapOpportunityMetrics,
  PayswapRouteCandidate,
} from "@zcode/shared/payswap";

const STATE_ORDER: Record<string, number> = {
  feasible: 0,
  awaiting_participant_consent: 1,
  awaiting_participant_offer: 2,
  expired_or_stale: 3,
  evidence_supported: 4,
  mathematically_possible: 5,
  unavailable: 6,
};

export function splitExactDecimal(s: string): { units: bigint; scale: number } | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const sign = m[1] === "-" ? -1n : 1n;
  const frac = m[3] ?? "";
  return { units: BigInt(m[2] + frac) * sign, scale: frac.length };
}

function rescale(units: bigint, fromScale: number, toScale: number): bigint {
  let v = units;
  for (let i = fromScale; i < toScale; i += 1) v *= 10n;
  return v;
}

export function renderExactDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const digits = abs.toString().padStart(scale + 1, "0");
  const whole = scale > 0 ? digits.slice(0, digits.length - scale) : digits;
  const frac = scale > 0 ? "." + digits.slice(digits.length - scale) : "";
  return (negative ? "-" : "") + whole + frac;
}

export function addExactDecimal(a: string, b: string): string {
  const da = splitExactDecimal(a);
  const db = splitExactDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity decimal: invalid operand '${a}' / '${b}'`);
  }
  const scale = Math.max(da.scale, db.scale);
  return renderExactDecimal(
    rescale(da.units, da.scale, scale) + rescale(db.units, db.scale, scale),
    scale,
  );
}

export function subtractExactDecimal(a: string, b: string): string {
  const da = splitExactDecimal(a);
  const db = splitExactDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity decimal: invalid operand '${a}' / '${b}'`);
  }
  const scale = Math.max(da.scale, db.scale);
  return renderExactDecimal(
    rescale(da.units, da.scale, scale) - rescale(db.units, db.scale, scale),
    scale,
  );
}

export function multiplyExactDecimal(a: string, b: string, minScale = 2): string {
  const da = splitExactDecimal(a);
  const db = splitExactDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity decimal: invalid operand '${a}' / '${b}'`);
  }
  let product = da.units * db.units;
  let scale = da.scale + db.scale;
  const targetMinScale = Math.max(da.scale, minScale);
  while (scale > targetMinScale && product % 10n === 0n) {
    product /= 10n;
    scale -= 1;
  }
  return renderExactDecimal(product, scale);
}

export function compareExactDecimal(a: string, b: string): number {
  const da = splitExactDecimal(a);
  const db = splitExactDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity decimal: invalid operand '${a}' / '${b}'`);
  }
  const scale = Math.max(da.scale, db.scale);
  const au = rescale(da.units, da.scale, scale);
  const bu = rescale(db.units, db.scale, scale);
  return au === bu ? 0 : au < bu ? -1 : 1;
}

export function computeDependencyDepth(route: PayswapRouteCandidate | null): number {
  if (route === null || route.legs.length === 0) return 0;
  const byId = new Map(route.legs.map((l) => [l.legId, l]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const leg = byId.get(id);
    let maxDep = 0;
    if (leg !== undefined) {
      for (const dep of leg.dependsOn) {
        if (byId.has(dep)) maxDep = Math.max(maxDep, depthOf(dep));
      }
    }
    visiting.delete(id);
    const result = 1 + maxDep;
    memo.set(id, result);
    return result;
  };
  let best = 0;
  for (const leg of route.legs) {
    best = Math.max(best, depthOf(leg.legId));
  }
  return best;
}

/** 排序并注入跨候选权衡说明（WP-C：为什么 #1 优先，以及更便宜但更慢/可靠性更低的权衡）。 */
export function rankPayswapOpportunities(
  candidates: readonly PayswapOpportunityCandidate[],
): readonly PayswapOpportunityCandidate[] {
  const sorted = [...candidates].sort((x, y) => {
    const sx = STATE_ORDER[x.state] ?? 99;
    const sy = STATE_ORDER[y.state] ?? 99;
    if (sx !== sy) return sx - sy;

    const hasEconX = x.economics !== null;
    const hasEconY = y.economics !== null;
    if (hasEconX !== hasEconY) return hasEconX ? -1 : 1;
    if (x.economics !== null && y.economics !== null) {
      const cmpSavings = compareExactDecimal(y.economics.grossSavings, x.economics.grossSavings);
      if (cmpSavings !== 0) return cmpSavings;
      if (x.economics.transfersAvoided !== y.economics.transfersAvoided) {
        return y.economics.transfersAvoided - x.economics.transfersAvoided;
      }
    }

    const relX = x.metrics.reliabilityBps;
    const relY = y.metrics.reliabilityBps;
    if (relX !== null && relY !== null && relX !== relY) {
      return relY - relX;
    }

    const timeX = x.metrics.estimatedCompletionMs;
    const timeY = y.metrics.estimatedCompletionMs;
    if (timeX !== null && timeY !== null && timeX !== timeY) {
      return timeX - timeY;
    }

    if (x.metrics.legCount !== y.metrics.legCount) {
      return x.metrics.legCount - y.metrics.legCount;
    }

    return x.opportunityId < y.opportunityId ? -1 : x.opportunityId > y.opportunityId ? 1 : 0;
  });

  // 跨候选权衡比对：寻找同集内最快与最可靠的非 unavailable 候选以生成明确权衡解释。
  const viable = sorted.filter((c) => c.state !== "unavailable");
  let fastestMs: number | null = null;
  let highestRelBps: number | null = null;
  for (const c of viable) {
    if (c.metrics.estimatedCompletionMs !== null) {
      fastestMs =
        fastestMs === null
          ? c.metrics.estimatedCompletionMs
          : Math.min(fastestMs, c.metrics.estimatedCompletionMs);
    }
    if (c.metrics.reliabilityBps !== null) {
      highestRelBps =
        highestRelBps === null
          ? c.metrics.reliabilityBps
          : Math.max(highestRelBps, c.metrics.reliabilityBps);
    }
  }

  return sorted.map((candidate, index) => {
    const extraTradeOffs: string[] = [];
    if (
      fastestMs !== null &&
      candidate.metrics.estimatedCompletionMs !== null &&
      candidate.metrics.estimatedCompletionMs > fastestMs
    ) {
      extraTradeOffs.push(
        `slower than fastest viable alternative (${candidate.metrics.estimatedCompletionMs}ms vs ${fastestMs}ms)`,
      );
    }
    if (
      highestRelBps !== null &&
      candidate.metrics.reliabilityBps !== null &&
      candidate.metrics.reliabilityBps < highestRelBps
    ) {
      extraTradeOffs.push(
        `lower reliability than most reliable viable alternative (${candidate.metrics.reliabilityBps} bps vs ${highestRelBps} bps)`,
      );
    }
    if (candidate.metrics.privacyDisclosureCount > 0) {
      extraTradeOffs.push(
        `discloses obligation details to ${candidate.metrics.privacyDisclosureCount} third-party participant(s)`,
      );
    }
    if (candidate.metrics.unacceptedCommitmentCount > 0) {
      extraTradeOffs.push(
        `${candidate.metrics.unacceptedCommitmentCount} unaccepted participant commitment(s) outstanding`,
      );
    }

    const combinedTradeOffs = [...new Set([...candidate.tradeOffs, ...extraTradeOffs])];
    const nextPeer = sorted[index + 1];
    let rationale = candidate.rankingRationale;
    if (index === 0 && nextPeer !== undefined) {
      const parts: string[] = [`rank #1 (${candidate.state})`];
      if (candidate.economics !== null && nextPeer.economics !== null) {
        parts.push(
          `savings ${candidate.economics.grossSavings} ${candidate.economics.currency} vs next candidate ${nextPeer.economics.grossSavings} ${nextPeer.economics.currency}`,
        );
      }
      if (extraTradeOffs.length > 0) {
        parts.push(`trade-offs: ${extraTradeOffs.join("; ")}`);
      }
      rationale = parts.join(" — ");
    }

    return {
      ...candidate,
      tradeOffs: combinedTradeOffs,
      rankingRationale: rationale,
    };
  });
}

export function buildOpportunityMetrics(input: {
  readonly route: PayswapRouteCandidate | null;
  readonly partyKeys: readonly string[];
  readonly estimatedCompletionMs: number | null;
  readonly reliabilityBps: number | null;
  readonly minEvidenceFreshnessMs: number | null;
  readonly privacyDisclosureCount: number;
  readonly unacceptedCommitmentCount: number;
}): PayswapOpportunityMetrics {
  return {
    legCount: input.route?.legs.length ?? 0,
    counterpartyCount: new Set(input.partyKeys).size,
    dependencyDepth: computeDependencyDepth(input.route),
    estimatedCompletionMs: input.estimatedCompletionMs,
    reliabilityBps: input.reliabilityBps,
    minEvidenceFreshnessMs: input.minEvidenceFreshnessMs,
    privacyDisclosureCount: input.privacyDisclosureCount,
    unacceptedCommitmentCount: input.unacceptedCommitmentCount,
  };
}
