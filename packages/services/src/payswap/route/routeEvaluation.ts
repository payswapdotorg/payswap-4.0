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

export interface PayswapRouteEvaluationInput {
  readonly candidates: readonly PayswapRouteCandidate[];
  readonly offers: readonly PayswapRouteParticipantOffer[];
  readonly eligibilityAnswers: readonly PayswapRouteLegEligibilityInput[];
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
  readonly legsTotal: string;
  readonly feeCeilingTotal: string;
  readonly compensationTotal: string;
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
// scale 对齐后 BigInt 求和，再渲染回带小数位的十进制字符串）
// ---------------------------------------------------------------------------

function splitDecimal(s: string): { units: bigint; scale: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`route evaluator: money value '${s}' is not an exact decimal string`);
  const sign = m[1] === "-" ? -1n : 1n;
  const frac = m[3] ?? "";
  return { units: BigInt(m[2] + frac) * sign, scale: frac.length };
}

function rescale(units: bigint, fromScale: number, toScale: number): bigint {
  let v = units;
  for (let i = fromScale; i < toScale; i += 1) v *= 10n;
  return v;
}

function addDecimal(a: string, b: string): string {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  const scale = Math.max(da.scale, db.scale);
  const sum = rescale(da.units, da.scale, scale) + rescale(db.units, db.scale, scale);
  const digits = sum.toString().replace("-", "");
  const whole = digits.slice(0, digits.length - scale) || "0";
  const frac = scale > 0 ? "." + digits.slice(digits.length - scale).padStart(scale, "0") : "";
  return (sum < 0n ? "-" : "") + whole + frac;
}

function compareDecimal(a: string, b: string): number {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  const scale = Math.max(da.scale, db.scale);
  const au = rescale(da.units, da.scale, scale);
  const bu = rescale(db.units, db.scale, scale);
  return au === bu ? 0 : au < bu ? -1 : 1;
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
  const offersByLeg = new Map<string, PayswapRouteParticipantOffer>();
  for (const offer of input.offers) {
    for (const legId of offer.legIds) offersByLeg.set(legId, offer);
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

    // 1) 完整性裁决（先于 eligibility —— 形状非法的候选不做证据集成）。
    blockers.push(...detectDependencyBlockers(route.legs));

    if (route.kind === "direct" && route.legs.length !== 1) {
      blockers.push({
        code: "route_shape_invalid",
        note: `kind 'direct' requires exactly one leg with no dependencies; got ${route.legs.length} legs`,
      });
    }

    for (const l of route.legs) {
      if (l.amount.currency !== route.routeFacts.amount.currency) {
        blockers.push({
          code: "route_currency_mismatch",
          note: `leg '${l.legId}' settles in '${l.amount.currency}' but the intent facts carry '${route.routeFacts.amount.currency}'; no FX evidence law exists yet — fail-closed`,
        });
      }
    }
    if (route.kind === "direct") {
      const only = route.legs[0];
      if (only === undefined || route.legs.length !== 1) {
        blockers.push({
          code: "route_shape_invalid",
          note: `kind 'direct' requires exactly one leg with no dependencies; got ${route.legs.length} legs`,
        });
      } else {
        if (only.dependsOn.length > 0) {
          blockers.push({ code: "route_shape_invalid", note: "kind 'direct' requires a dependency-free single leg" });
        }
        if (only.amount.value !== route.routeFacts.amount.value) {
          blockers.push({
            code: "route_mutates_original",
            note: `direct leg settles '${only.amount.value}' but the original intent carries '${route.routeFacts.amount.value}'`,
          });
        }
        if (only.amount.currency !== route.routeFacts.amount.currency) {
          blockers.push({
            code: "route_currency_mismatch",
            note: `direct leg settles in '${only.amount.currency}' but the intent facts carry '${route.routeFacts.amount.currency}'`,
          });
        }
      }
    }

    for (const offer of input.offers) {
      for (const legId of offer.legIds) {
        if (!route.legs.some((l) => l.legId === legId)) {
          blockers.push({
            code: "route_offer_unknown_leg",
            note: `an offer covers leg '${legId}' which does not exist on route '${route.routeId}'`,
          });
        }
      }
    }

    // 2) eligibility 集成（逐腿；答案缺席 = fail-closed）。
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

    // 3) 承诺态（wave D2）：proposed offer → outstanding；accepted → 已承诺
    //（不再 outstanding）；declined → infeasible + blocker（参与方拒绝 = 该组合
    // 变体死亡，不是 unknown）。
    for (const leg of route.legs) {
      const covering = input.offers.filter((o) => o.legIds.includes(leg.legId));
      for (const offer of covering) {
        if (offer.status === "proposed") commitmentsOutstanding = true;
        if (offer.status === "declined") {
          blockers.push({
            code: "route_participant_declined",
            note: `participant '${offer.participant.participantId}' declined the offer for leg '${leg.legId}'; the composed variant is dead (not unknown)`,
          });
        }
      }
    }

    // 4) 成本 exact 求和（render 规范化到 2 位小数 —— money schema 的十进制形状）。
    let legsTotal = "0.00";
    let feeCeilingTotal = "0.00";
    for (const leg of route.legs) {
      legsTotal = addDecimal(legsTotal, leg.amount.value);
      if (leg.feeCeiling) feeCeilingTotal = addDecimal(feeCeilingTotal, leg.feeCeiling.value);
    }
    let compensationTotal = "0.00";
    for (const offer of input.offers) {
      if (offer.legIds.some((legId) => route.legs.some((l) => l.legId === legId))) {
        compensationTotal = addDecimal(compensationTotal, offer.compensation.value);
      }
    }
    const cost = {
      legsTotal,
      feeCeilingTotal,
      compensationTotal,
      currency: route.routeFacts.amount.currency,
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

  // 5) 排序：feasible 先 → exact total 升序 → 腿数升序 → routeId 字典序。
  const order = new Map(verdicts.map((v) => [v.routeId, v]));
  const total = (v: PayswapRouteVerdict) =>
    addDecimal(addDecimal(v.cost.legsTotal, v.cost.feeCeilingTotal), v.cost.compensationTotal);
  const legCount = (v: PayswapRouteVerdict) => input.candidates.find((c) => c.routeId === v.routeId)?.legs.length ?? 0;
  const sorted = [...verdicts].sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    const ta = total(a), tb = total(b);
    const cmp = compareDecimal(ta, tb);
    if (cmp !== 0) return cmp;
    const la = legCount(a), lb = legCount(b);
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
              legsTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              feeCeilingTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
              compensationTotal: z.string().regex(/^-?\d+(\.\d+)?$/),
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
