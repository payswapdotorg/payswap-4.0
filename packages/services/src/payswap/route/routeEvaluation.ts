/**
 * PaySwap P5 wave C1 —— 确定性 route evaluator（shared CONTRACT「P5 确定性
 * route evaluator」+ handoff §6 的裁决/成本/排序法则的实现；route.ts 的
 * schema-only 头注把裁决法则指到本切片）。
 *
 * 法则（normative；违反即实现缺陷）—— 全文见 shared CONTRACT；要点：
 * 1. **纯确定性**：无 IO、无凭据、无 provider 触达、无时钟（now 由输入注入）。
 * 2. **完整性裁决每候选独立**：依赖环 → route_dependency_cycle；悬挂依赖 →
 *    route_dependency_dangling；direct 形状（恰一腿零依赖）→ route_shape_invalid；
 *    direct 腿 amount ≠ routeFacts → route_mutates_original；腿货币 ≠ routeFacts
 *    货币 → route_currency_mismatch（FX 证据法则落地前 fail-closed）；offer 引用
 *    不存在的腿 → route_offer_unknown_leg。
 * 3. **eligibility 集成**：每腿必须有引擎回答（缺席 →
 *    route_eligibility_missing）；refused / ineligible → 腿 blocker（引擎 code/
 *    message 进 note）。
 * 4. **承诺态 = 事实**：被 offer 的腿 ⇒ commitmentsOutstanding: true（schema 的
 *    status 闭集恒为 "proposed"）—— 不是 blocker（P7 负责承诺/授权）。
 * 5. **成本 exact**：minor-unit BigInt 求和 —— legsTotal / feeCeilingTotal /
 *    compensationTotal，币种 = routeFacts 币种。
 * 6. **排序确定性**：infeasible 后置 → exact total 升序 → 腿数升序 → routeId
 *    字典序。direct 候选恒标 baseline（事实标注，不是排名优惠）。
 * 7. **无权威外溢**：不发现、不提交、不授权、不写账。
 */
import { z } from "zod";

import type { PayswapEligibilityAnswer } from "../eligibility/eligibilityEngine.js";
import type {
  PayswapRouteCandidate,
  PayswapRouteLeg,
  PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";

export interface PayswapRouteLegEligibilityInput {
  readonly legId: string;
  readonly answer: PayswapEligibilityAnswer;
}

export interface PayswapRouteFxConversionEvidence {
  readonly evidenceRef: string;
  readonly fromCurrency: string;
  readonly toCurrency: string;
  /** Exact positive decimal exchange rate: 1 unit of fromCurrency = rate units of toCurrency. */
  readonly rate: string;
  /** Explicit evidence-backed FX conversion cost in toCurrency (exact decimal >= 0). */
  readonly fxCost?: { readonly value: string; readonly currency: string };
  readonly observedAt: string;
  readonly expiresAt: string;
}

export interface PayswapRouteEvaluationInput {
  readonly candidates: readonly PayswapRouteCandidate[];
  readonly offers: readonly PayswapRouteParticipantOffer[];
  readonly eligibilityAnswers: readonly PayswapRouteLegEligibilityInput[];
  readonly fxConversions?: readonly PayswapRouteFxConversionEvidence[];
  readonly now: string;
}

export interface PayswapRouteVerdictBlocker {
  readonly code: string;
  readonly note?: string;
}

export interface PayswapRouteLegVerdict {
  readonly legId: string;
  readonly eligibility: "eligible" | "ineligible" | "refused" | "missing";
  readonly blockerNote?: string;
}

export interface PayswapRouteVerdictCost {
  /** The original financial obligation being fulfilled (routeFacts.amount.value). */
  readonly principalAmount: string;
  /** Gross volume flowing through all legs of this route. */
  readonly grossLegVolume: string;
  /** Legacy alias equal to grossLegVolume for wire compatibility. */
  readonly legsTotal: string;
  /** Evidence-backed provider fees and fee ceilings in verdict currency. */
  readonly feeCeilingTotal: string;
  /** Explicitly proposed participant compensation in verdict currency. */
  readonly compensationTotal: string;
  /** Evidence-backed FX conversion cost in verdict currency. */
  readonly fxCostTotal: string;
  /** Additional economic cost of completing the route (fees + compensation + FX cost). */
  readonly totalIncrementalCost: string;
  readonly currency: string;
}

export interface PayswapRouteVerdict {
  readonly routeId: string;
  readonly kind: PayswapRouteCandidate["kind"];
  readonly baseline: boolean;
  readonly feasible: boolean;
  readonly commitmentsOutstanding: boolean;
  readonly blockers: readonly PayswapRouteVerdictBlocker[];
  readonly cost: PayswapRouteVerdictCost;
  readonly legs: readonly PayswapRouteLegVerdict[];
}

export interface PayswapRouteEvaluation {
  readonly now: string;
  readonly baselineRouteId: string | null;
  readonly verdicts: readonly PayswapRouteVerdict[];
}

// ---------------------------------------------------------------------------
// exact decimal 运算（money value 是十进制字符串 —— 零浮点：拆整/小数部分，
// scale 对齐后 BigInt 求和/相乘，再安全渲染回带小数位的十进制字符串）
// ---------------------------------------------------------------------------

function splitDecimal(s: string): { units: bigint; scale: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`route evaluator: money value '${s}' is not an exact decimal string`);
  const sign = m[1] === "-" ? -1n : 1n;
  const frac = m[3] ?? "";
  return { units: BigInt(m[2] + frac) * sign, scale: frac.length };
}

function trySplitDecimal(s: string): { units: bigint; scale: number } | null {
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

function formatDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const digits = abs.toString().padStart(scale + 1, "0");
  const whole = scale > 0 ? digits.slice(0, digits.length - scale) : digits;
  const frac = scale > 0 ? "." + digits.slice(digits.length - scale) : "";
  return (negative ? "-" : "") + whole + frac;
}

function addDecimal(a: string, b: string): string {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  const scale = Math.max(da.scale, db.scale);
  const sum = rescale(da.units, da.scale, scale) + rescale(db.units, db.scale, scale);
  return formatDecimal(sum, scale);
}

function multiplyDecimal(a: string, b: string, minScale = 2): string {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  let product = da.units * db.units;
  let scale = da.scale + db.scale;
  const targetMinScale = Math.max(da.scale, minScale);
  while (scale > targetMinScale && product % 10n === 0n) {
    product /= 10n;
    scale -= 1;
  }
  return formatDecimal(product, scale);
}

function compareDecimal(a: string, b: string): number {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  const scale = Math.max(da.scale, db.scale);
  const au = rescale(da.units, da.scale, scale);
  const bu = rescale(db.units, db.scale, scale);
  return au === bu ? 0 : au < bu ? -1 : 1;
}

type FxResolutionResult =
  | {
      readonly kind: "converted";
      readonly value: string;
      readonly quote: PayswapRouteFxConversionEvidence | null;
    }
  | {
      readonly kind: "blocked";
      readonly blocker: PayswapRouteVerdictBlocker;
    };

function convertToTargetCurrency(
  amount: { readonly value: string; readonly currency: string },
  targetCurrency: string,
  fxConversions: readonly PayswapRouteFxConversionEvidence[],
  now: string,
  subjectLabel: string,
): FxResolutionResult {
  if (amount.currency === targetCurrency) {
    return { kind: "converted", value: amount.value, quote: null };
  }
  const matches = fxConversions.filter(
    (fx) => fx.fromCurrency === amount.currency && fx.toCurrency === targetCurrency,
  );
  if (matches.length === 0) {
    return {
      kind: "blocked",
      blocker: {
        code: "route_currency_mismatch",
        note: `${subjectLabel} is denominated in '${amount.currency}' but the route verdict currency is '${targetCurrency}'; explicit FX evidence is required — fail-closed`,
      },
    };
  }
  if (matches.length > 1) {
    return {
      kind: "blocked",
      blocker: {
        code: "route_fx_evidence_invalid",
        note: `${subjectLabel} has ${matches.length} conflicting FX quotes for '${amount.currency}->${targetCurrency}'; fail-closed`,
      },
    };
  }
  const fx = matches[0]!;
  const nowMs = Date.parse(now);
  const obsMs = Date.parse(fx.observedAt);
  const expMs = Date.parse(fx.expiresAt);
  const parsedRate = trySplitDecimal(fx.rate);
  if (
    fx.evidenceRef.trim().length === 0 ||
    Number.isNaN(nowMs) ||
    Number.isNaN(obsMs) ||
    Number.isNaN(expMs) ||
    expMs <= obsMs ||
    parsedRate === null ||
    parsedRate.units <= 0n
  ) {
    return {
      kind: "blocked",
      blocker: {
        code: "route_fx_evidence_invalid",
        note: `FX evidence '${fx.evidenceRef}' for '${amount.currency}->${targetCurrency}' has invalid rate or timestamps — fail-closed`,
      },
    };
  }
  if (expMs <= nowMs) {
    return {
      kind: "blocked",
      blocker: {
        code: "route_fx_evidence_stale",
        note: `FX evidence '${fx.evidenceRef}' for '${amount.currency}->${targetCurrency}' expired at '${fx.expiresAt}' (now='${now}') — fail-closed`,
      },
    };
  }
  if (fx.fxCost !== undefined) {
    if (fx.fxCost.currency !== targetCurrency) {
      return {
        kind: "blocked",
        blocker: {
          code: "route_currency_mismatch",
          note: `FX evidence '${fx.evidenceRef}' fxCost is in '${fx.fxCost.currency}' instead of target currency '${targetCurrency}' — fail-closed`,
        },
      };
    }
    const parsedFxCost = trySplitDecimal(fx.fxCost.value);
    if (parsedFxCost === null || parsedFxCost.units < 0n) {
      return {
        kind: "blocked",
        blocker: {
          code: "route_fx_evidence_invalid",
          note: `FX evidence '${fx.evidenceRef}' carries an invalid negative or non-decimal fxCost — fail-closed`,
        },
      };
    }
  }
  return {
    kind: "converted",
    value: multiplyDecimal(amount.value, fx.rate),
    quote: fx,
  };
}

// ---------------------------------------------------------------------------
// exact minor-unit 运算（金额是十进制字符串 —— 零浮点）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 依赖图
// ---------------------------------------------------------------------------

function detectDependencyBlockers(
  legs: readonly PayswapRouteLeg[],
): PayswapRouteVerdictBlocker[] {
  const blockers: PayswapRouteVerdictBlocker[] = [];
  const ids = new Set(legs.map((l) => l.legId));
  for (const l of legs) {
    for (const dep of l.dependsOn) {
      if (!ids.has(dep)) {
        blockers.push({
          code: "route_dependency_dangling",
          note: `leg '${l.legId}' depends on unknown leg '${dep}'`,
        });
      }
    }
  }
  // 成环检测（DFS 三色；依赖边 a → a.dependsOn）。
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>(legs.map((l) => [l.legId, WHITE]));
  const byId = new Map(legs.map((l) => [l.legId, l]));
  const visit = (legId: string, path: string[]): boolean => {
    color.set(legId, GRAY);
    const leg = byId.get(legId);
    if (leg) {
      for (const dep of leg.dependsOn) {
        if (!ids.has(dep)) continue;
        if (color.get(dep) === GRAY) {
          blockers.push({
            code: "route_dependency_cycle",
            note: `dependency cycle through '${dep}' (path: ${[...path, legId, dep].join(" -> ")})`,
          });
          return true;
        }
        if (color.get(dep) === WHITE && visit(dep, [...path, legId])) return true;
      }
    }
    color.set(legId, BLACK);
    return false;
  };
  for (const l of legs) {
    if (color.get(l.legId) === WHITE && visit(l.legId, [])) break;
  }
  return blockers;
}

// ---------------------------------------------------------------------------
// 求值
// ---------------------------------------------------------------------------

export function evaluatePayswapRoutes(input: PayswapRouteEvaluationInput): PayswapRouteEvaluation {
  const now = input.now;
  const fxConversions = input.fxConversions ?? [];
  const allKnownLegIds = new Set<string>();
  for (const candidate of input.candidates) {
    for (const l of candidate.legs) allKnownLegIds.add(l.legId);
  }
  const answersByLeg = new Map<string, PayswapEligibilityAnswer>();
  for (const entry of input.eligibilityAnswers) answersByLeg.set(entry.legId, entry.answer);

  const verdicts: PayswapRouteVerdict[] = [];
  let baselineRouteId: string | null = null;

  for (const route of input.candidates) {
    const blockers: PayswapRouteVerdictBlocker[] = [];
    const legs: PayswapRouteLegVerdict[] = [];
    let commitmentsOutstanding = false;
    let feasible = true;
    const targetCurrency = route.routeFacts.amount.currency;
    const routeLegIds = new Set(route.legs.map((l) => l.legId));

    // 1) 完整性裁决（先于 eligibility —— 形状非法的候选不做证据集成）。
    blockers.push(...detectDependencyBlockers(route.legs));

    if (route.kind === "direct") {
      const only = route.legs[0];
      if (only === undefined || route.legs.length !== 1) {
        blockers.push({
          code: "route_shape_invalid",
          note: `kind 'direct' requires exactly one leg with no dependencies; got ${route.legs.length} legs`,
        });
      } else {
        if (only.dependsOn.length > 0) {
          blockers.push({
            code: "route_shape_invalid",
            note: "kind 'direct' requires a dependency-free single leg",
          });
        }
        if (only.amount.currency !== targetCurrency) {
          blockers.push({
            code: "route_currency_mismatch",
            note: `direct leg settles in '${only.amount.currency}' but the intent facts carry '${targetCurrency}'`,
          });
        } else if (only.amount.value !== route.routeFacts.amount.value) {
          blockers.push({
            code: "route_mutates_original",
            note: `direct leg settles '${only.amount.value}' but the original intent carries '${route.routeFacts.amount.value}'`,
          });
        }
      }
    }

    // Offer 归属检查：引用任意候选均不存在的腿或跨路由悬挂的 offer 触发
    // route_offer_unknown_leg；属于同批其他候选合法腿的 offer 不污染本候选。
    const coveringOffers: PayswapRouteParticipantOffer[] = [];
    for (const offer of input.offers) {
      const touchesRoute = offer.legIds.some((legId) => routeLegIds.has(legId));
      if (touchesRoute) {
        let validForRoute = true;
        for (const legId of offer.legIds) {
          if (!routeLegIds.has(legId)) {
            validForRoute = false;
            blockers.push({
              code: "route_offer_unknown_leg",
              note: `an offer covers leg '${legId}' which does not exist on route '${route.routeId}'`,
            });
          }
        }
        if (validForRoute) coveringOffers.push(offer);
      } else {
        for (const legId of offer.legIds) {
          if (!allKnownLegIds.has(legId)) {
            blockers.push({
              code: "route_offer_unknown_leg",
              note: `an offer covers leg '${legId}' which does not exist on route '${route.routeId}'`,
            });
          }
        }
      }
    }


    // wave T (T-B3): covering-offer capacity adjudication (handoff sec.3 offer contract
    // "Capacity or availability constraints"). Covered-leg total (exact decimal) above the
    // declared ceiling answers the typed route_participant_capacity_insufficient blocker —
    // insufficient capacity never pretends full coverage; covered legs denominated in a
    // currency other than the ceiling answer the same code fail-closed (capacity is not
    // comparable across currencies without explicit FX evidence — no invented conversion).
    // Total equal to the ceiling is acceptable (boundary unchanged). Compensation still
    // counts as proposal fact in the cost (same split as declined: disclosure vs feasibility).
    for (const offer of coveringOffers) {
      if (offer.capacityLimit === undefined) continue;
      const coveredLegs = route.legs.filter((leg) => offer.legIds.includes(leg.legId));
      const mismatchedLeg = coveredLegs.find(
        (leg) => leg.amount.currency !== offer.capacityLimit!.currency,
      );
      if (mismatchedLeg !== undefined) {
        blockers.push({
          code: "route_participant_capacity_insufficient",
          note: `offer from participant '${offer.participant.participantId}' declares capacityLimit in '${offer.capacityLimit.currency}' but covers leg '${mismatchedLeg.legId}' denominated in '${mismatchedLeg.amount.currency}'; capacity is not comparable across currencies without explicit FX evidence — fail-closed`,
        });
        continue;
      }
      let coveredTotal = "0.00";
      for (const leg of coveredLegs) {
        coveredTotal = addDecimal(coveredTotal, leg.amount.value);
      }
      if (compareDecimal(coveredTotal, offer.capacityLimit.value) > 0) {
        blockers.push({
          code: "route_participant_capacity_insufficient",
          note: `offer from participant '${offer.participant.participantId}' declares capacityLimit ${offer.capacityLimit.value} ${offer.capacityLimit.currency} but covers legs totaling ${coveredTotal} ${offer.capacityLimit.currency}; insufficient capacity — the offer cannot fully cover its legs`,
        });
      }
    }


    // 2) 币种一致性与成本 exact 求和（本金、总腿流量、费用、补偿、FX 成本显式分立；
    //    外币未经有效新鲜 FX 证据永不静默并入本币成本）。
    let grossLegVolume = "0.00";
    let feeCeilingTotal = "0.00";
    let compensationTotal = "0.00";
    const appliedFxQuotes = new Map<string, PayswapRouteFxConversionEvidence>();

    for (const leg of route.legs) {
      if (route.kind !== "direct" || leg.amount.currency === targetCurrency) {
        const legConv = convertToTargetCurrency(
          leg.amount,
          targetCurrency,
          fxConversions,
          now,
          `leg '${leg.legId}' amount`,
        );
        if (legConv.kind === "blocked") {
          blockers.push(legConv.blocker);
        } else {
          grossLegVolume = addDecimal(grossLegVolume, legConv.value);
          if (legConv.quote !== null) appliedFxQuotes.set(legConv.quote.evidenceRef, legConv.quote);
        }
      }

      if (leg.feeCeiling !== undefined) {
        const feeConv = convertToTargetCurrency(
          leg.feeCeiling,
          targetCurrency,
          fxConversions,
          now,
          `leg '${leg.legId}' feeCeiling`,
        );
        if (feeConv.kind === "blocked") {
          blockers.push(feeConv.blocker);
        } else {
          feeCeilingTotal = addDecimal(feeCeilingTotal, feeConv.value);
          if (feeConv.quote !== null) appliedFxQuotes.set(feeConv.quote.evidenceRef, feeConv.quote);
        }
      }
    }

    for (const offer of coveringOffers) {
      const compConv = convertToTargetCurrency(
        offer.compensation,
        targetCurrency,
        fxConversions,
        now,
        `offer from participant '${offer.participant.participantId}' compensation`,
      );
      if (compConv.kind === "blocked") {
        blockers.push(compConv.blocker);
      } else {
        compensationTotal = addDecimal(compensationTotal, compConv.value);
        if (compConv.quote !== null) appliedFxQuotes.set(compConv.quote.evidenceRef, compConv.quote);
      }
    }

    let fxCostTotal = "0.00";
    const sortedAppliedFx = [...appliedFxQuotes.values()].sort((a, b) =>
      a.evidenceRef < b.evidenceRef ? -1 : a.evidenceRef > b.evidenceRef ? 1 : 0,
    );
    for (const fx of sortedAppliedFx) {
      if (fx.fxCost !== undefined) {
        fxCostTotal = addDecimal(fxCostTotal, fx.fxCost.value);
      }
    }

    // 3) eligibility 集成（逐腿；答案缺席 = fail-closed）。
    if (blockers.length === 0) {
      for (const leg of route.legs) {
        const answer = answersByLeg.get(leg.legId);
        if (!answer) {
          blockers.push({
            code: "route_eligibility_missing",
            note: `leg '${leg.legId}' has no eligibility answer; unknown = unavailable (fail-closed)`,
          });
          legs.push({ legId: leg.legId, eligibility: "missing" });
          continue;
        }
        if (answer.kind === "refused") {
          blockers.push({
            code: "route_eligibility_missing",
            note: `leg '${leg.legId}' eligibility engine refused (${answer.refused.code}): ${answer.refused.message}`,
          });
          legs.push({ legId: leg.legId, eligibility: "refused", blockerNote: answer.refused.code });
          continue;
        }
        if (!answer.eligible) {
          for (const b of answer.blockers) {
            blockers.push({ code: "route_leg_ineligible", note: `leg '${leg.legId}': ${b.note ?? b.kind}` });
          }
          legs.push({ legId: leg.legId, eligibility: "ineligible" });
          continue;
        }
        legs.push({ legId: leg.legId, eligibility: "eligible" });
      }
      if (legs.some((l) => l.eligibility !== "eligible")) feasible = false;
    } else {
      for (const leg of route.legs) legs.push({ legId: leg.legId, eligibility: "missing" });
    }

    // 4) 承诺态（wave D2）：proposed offer → outstanding；accepted → 已承诺
    //（不再 outstanding）；declined → infeasible + blocker（参与方拒绝 = 该组合
    // 变体死亡，不是 unknown）。
    for (const offer of coveringOffers) {
      if (offer.status === "proposed") commitmentsOutstanding = true;
      if (offer.status === "declined") {
        blockers.push({
          code: "route_participant_declined",
          note: `participant '${offer.participant.participantId}' declined the offer for legs [${offer.legIds.join(", ")}]; the composed variant is dead (not unknown)`,
        });
      }
    }

    const totalIncrementalCost = addDecimal(
      addDecimal(feeCeilingTotal, compensationTotal),
      fxCostTotal,
    );
    const cost: PayswapRouteVerdictCost = {
      principalAmount: route.routeFacts.amount.value,
      grossLegVolume,
      legsTotal: grossLegVolume,
      feeCeilingTotal,
      compensationTotal,
      fxCostTotal,
      totalIncrementalCost,
      currency: targetCurrency,
    };

    if (feasible && blockers.length > 0) feasible = false;

    const baseline = route.kind === "direct";
    if (baseline && baselineRouteId === null) baselineRouteId = route.routeId;

    verdicts.push({
      routeId: route.routeId,
      kind: route.kind,
      baseline,
      feasible,
      commitmentsOutstanding,
      blockers,
      cost,
      legs,
    });
  }

  // 5) 排序：feasible 先 → totalIncrementalCost 升序（绝不按 grossLegVolume 惩罚组合路由）
  //    → 腿数升序 → routeId 字典序。
  const legCountByRoute = new Map(input.candidates.map((c) => [c.routeId, c.legs.length]));
  const sorted = [...verdicts].sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    const cmp = compareDecimal(a.cost.totalIncrementalCost, b.cost.totalIncrementalCost);
    if (cmp !== 0) return cmp;
    const la = legCountByRoute.get(a.routeId) ?? 0;
    const lb = legCountByRoute.get(b.routeId) ?? 0;
    if (la !== lb) return la - lb;
    return a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0;
  });

  return { now, baselineRouteId, verdicts: sorted };
}


export const payswapRouteEvaluationSchema = z
  .object({
    now: z.string().min(1),
    baselineRouteId: z.string().min(1).nullable(),
    verdicts: z.array(
      z
        .object({
          routeId: z.string().min(1),
          kind: z.enum(["direct", "composed", "conditional"]),
          baseline: z.boolean(),
          feasible: z.boolean(),
          commitmentsOutstanding: z.boolean(),
          blockers: z.array(
            z
              .object({
                code: z.string().min(1),
                note: z.string().min(1).optional(),
              })
              .strict(),
          ),
          cost: z
            .object({
              principalAmount: z.string().regex(/^-?\d+(\.\d+)?$/),
              grossLegVolume: z.string().regex(/^-?\d+(\.\d+)?$/),
              legsTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              feeCeilingTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              compensationTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              fxCostTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              totalIncrementalCost: z.string().regex(/^-?\d+(\.\d+)?$/),
              currency: z.string().regex(/^[A-Z]{3}$/),
            })
            .strict(),
          legs: z.array(
            z
              .object({
                legId: z.string().min(1),
                eligibility: z.enum(["eligible", "ineligible", "refused", "missing"]),
                blockerNote: z.string().min(1).optional(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
