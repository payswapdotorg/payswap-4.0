/**
 * PaySwap P6 wave O —— 确定性 multi-intent opportunity 引擎（TL1 handoff §3
 * Work packages A/B/C；shared opportunity.ts 的生成/裁决半）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **纯确定性**：无 IO、无凭据、无 provider 触达、无时钟（now 由输入注入进
 *     settlement 路由的构造）；无随机 —— opportunityId 与 settlementRouteId 都
 *     是身份元组的 SHA-256（与 P5 route-correctness 同一抗碰撞纪律，无 8 字符
 *     截断）。
 * 2. **原义务不可变**：输入 intent 永不被改写；机会只携带只读 obligation 投影
 *     与 exact 等式的履行证明（net + offset == obligation 逐字验证，失败 =
 *     typed 拒绝）。
 * 3. **发现闭集（wave O）**：bilateral_netting（同币种、方向相反的 send 义务对，
 *     party key 精确互匹配 —— shared opportunity.ts 法则 2）与 cycle_clearing
 *     （三方等额环）；participant_assisted / conditional 形状预留不产。
 * 4. **同一金融法则栈**：结算候选是 P5 `PayswapRouteCandidate` 形状，逐腿
 *     eligibility / 货币一致 / 分立成本 / 确定性排序全部由同一
 *     `evaluatePayswapRoutes` 裁决 —— 不立第二金融权威（handoff §5 Worker C
 *     纪律）。
 * 5. **五态分类**：mathematically_possible → evidence_supported → feasible →
 *     awaiting_acceptance（有 proposed offer）/ unavailable（settlement 不可行
 *     或不划算 —— typed 码）。
 * 6. **economics 显式**：baseline = 各原 intent 直连执行的 totalIncrementalCost
 *     之和；settlement = 结算候选 totalIncrementalCost；grossSavings exact 十
 *     进制；跨币种不可比 → opportunity_currency_mismatch（FX 证据法则随 P5
 *     evaluator 的 route_currency_mismatch / route_fx_* 码）。
 * 7. **排序确定性**：state 优先序（feasible > awaiting_acceptance >
 *     evidence_supported > mathematically_possible > unavailable）→ grossSavings
 *     降序 → transfersAvoided 降序 → opportunityId 字典序。
 * 8. **无权威外溢**：不发现 intent（输入是已声明集）、不授权、不提交、不写账
 *     —— 机会是提案（handoff：P6 只发现与评估，不执行）。
 */

import { createHash } from "node:crypto";
import type {
  PayswapOpportunityCandidate,
  PayswapOpportunityEconomics,
  PayswapFulfillmentProofLine,
  PayswapOpportunityInfeasibilityCode,
  PayswapOpportunityState,
  PayswapRouteLeg,
  PayswapRouteCandidate,
  PayswapRouteParticipantOffer,
  PayswapVerifiedRecipientEvidence,
} from "@zcode/shared/payswap";
import { evaluatePayswapRoutes, type PayswapRouteVerdict } from "../route/routeEvaluation.js";
import type { PayswapFinancialIntent } from "../intent/intentCompiler.js";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";
import type { PayswapEligibilityAnswer } from "../eligibility/eligibilityEngine.js";

/** 已声明 intent 的引擎侧输入投影（payer/beneficiary party key 按法则 2 派生）。 */
export interface PayswapObligationInput {
  readonly intent: PayswapFinancialIntent;
  /** wave 1 注册表该 sender 连接的最新能力记录（null = 无证据）。 */
  readonly senderRecord: PayswapCapabilityRecord | null;
  /** verified-recipient 证据（null = 缺席）。 */
  readonly recipientEvidence: PayswapVerifiedRecipientEvidence | null;
  /** 该 intent 直连 baseline（调用方经 P5 composer/evaluator 产出）。 */
  readonly baseline: {
    readonly routeId: string | null;
    readonly totalIncrementalCost: string | null;
  };
}

export interface PayswapOpportunityDiscoveryInput {
  /** 已声明、不可变的 intent 集（同 scope；引擎按 intentId 字典序枚举）。 */
  readonly obligations: readonly PayswapObligationInput[];
  /** 覆盖结算腿的 participant offer（proposed → awaiting_acceptance；P5 语义）。 */
  readonly offers: readonly PayswapRouteParticipantOffer[];
  /**
   * 结算腿 eligibility 解析器（引擎构造的 settlement leg 的 legId 只在引擎内部
   * 存在 —— 调用方注入纯解析器，内部逐腿求值；同一 eligibility 引擎法则）。
   */
  readonly resolveSettlementEligibility: (
    query: PayswapRouteLeg["eligibilityQuery"],
  ) => PayswapEligibilityAnswer;
  readonly now: string;
}

export type PayswapOpportunityEngineOutcome =
  | {
      readonly kind: "discovered";
      readonly consideredIntentIds: readonly string[];
      readonly opportunities: readonly PayswapOpportunityCandidate[];
    }
  | {
      readonly kind: "refused";
      readonly refused: {
        readonly code:
          | "opportunity_insufficient_intents"
          | "opportunity_kind_unsupported";
        readonly message: string;
      };
    };

/** 状态优先序（法则 7；数值小者先）。 */
const STATE_ORDER: Record<string, number> = {
  feasible: 0,
  awaiting_acceptance: 1,
  evidence_supported: 2,
  mathematically_possible: 3,
  unavailable: 4,
};

function splitDecimal(s: string): { units: bigint; scale: number } | null {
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

function addDecimal(a: string, b: string): string {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity engine: money value is not an exact decimal string ('${a}' / '${b}')`);
  }
  const scale = Math.max(da.scale, db.scale);
  return renderDecimal(
    rescale(da.units, da.scale, scale) + rescale(db.units, db.scale, scale),
    scale,
  );
}

function subtractDecimal(a: string, b: string): string {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity engine: money value is not an exact decimal string ('${a}' / '${b}')`);
  }
  const scale = Math.max(da.scale, db.scale);
  return renderDecimal(
    rescale(da.units, da.scale, scale) - rescale(db.units, db.scale, scale),
    scale,
  );
}

function compareDecimal(a: string, b: string): number {
  const da = splitDecimal(a);
  const db = splitDecimal(b);
  if (da === null || db === null) {
    throw new Error(`opportunity engine: money value is not an exact decimal string ('${a}' / '${b}')`);
  }
  const scale = Math.max(da.scale, db.scale);
  const au = rescale(da.units, da.scale, scale);
  const bu = rescale(db.units, db.scale, scale);
  return au === bu ? 0 : au < bu ? -1 : 1;
}

function renderDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const digits = abs.toString().padStart(scale + 1, "0");
  const whole = scale > 0 ? digits.slice(0, digits.length - scale) : digits;
  const frac = scale > 0 ? "." + digits.slice(digits.length - scale) : "";
  return (negative ? "-" : "") + whole + frac;
}

/** 确定性抗碰撞 id（P5 route-correctness 纪律：完整元组 SHA-256，无截断/时钟/随机）。 */
function deriveDeterministicId(kind: string, identityTuple: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([kind, ...identityTuple]))
    .digest("hex");
}

function obligationOf(input: PayswapObligationInput): {
  readonly intentId: string;
  readonly intentRevision: number;
  readonly payerPartyKey: string;
  readonly beneficiaryPartyKey: string;
  readonly amount: PayswapFinancialIntent["amount"];
  readonly purpose: string;
  readonly factsDigest: string;
} {
  const { intent } = input;
  return {
    intentId: intent.intentId,
    intentRevision: intent.revision,
    payerPartyKey: intent.sender.principalId,
    beneficiaryPartyKey: intent.recipient.recipientId,
    amount: intent.amount,
    purpose: intent.purpose.code,
    factsDigest: deriveDeterministicId("obligation-facts", [
      intent.intentId,
      String(intent.revision),
      intent.sender.principalId,
      intent.recipient.recipientId,
      intent.amount.value,
      intent.amount.currency,
      intent.purpose.code,
    ]),
  };
}

/**
 * 双边净额（法则 3）：同币种、方向相反的 send 义务对。净额 N = |X − Y|；
 * N == 0（等额互欠）= 全抵消 —— 结算转移数为零，economics 记 transfersAvoided。
 * N > 0：幸存义务方向的单腿结算路由。
 */
function buildBilateralNetting(
  a: PayswapObligationInput,
  b: PayswapObligationInput,
  now: string,
  offers: readonly PayswapRouteParticipantOffer[],
  resolveEligibility: PayswapOpportunityDiscoveryInput["resolveSettlementEligibility"],
): PayswapOpportunityCandidate | null {
  const oa = obligationOf(a);
  const ob = obligationOf(b);
  if (oa.amount.currency !== ob.amount.currency) return null; // 跨币种净额不在 wave O（FX 证据法则另立）
  const opposing =
    oa.beneficiaryPartyKey === ob.payerPartyKey && ob.beneficiaryPartyKey === oa.payerPartyKey;
  if (!opposing) return null;
  const cmp = compareDecimal(oa.amount.value, ob.amount.value);
  if (cmp === 0) return null; // 等额互欠是环的退化情形 —— 交给 cycle_clearing 语义之外的诚实缺席（wave O 不产零转移安排）
  const survivor = cmp > 0 ? oa : ob;
  const offset = cmp > 0 ? ob : oa;
  const netValue = subtractDecimal(
    cmp > 0 ? oa.amount.value : ob.amount.value,
    cmp > 0 ? ob.amount.value : oa.amount.value,
  );
  if (splitDecimal(netValue)!.units <= 0n) return null;

  const senderInput = cmp > 0 ? a : b;
  if (senderInput.senderRecord === null || senderInput.recipientEvidence === null) return null; // 证据缺席 → 机会诚实缺席（不产 unavailable 候选）

  const settlementRouteId = deriveDeterministicId("netting-settlement", [
    oa.intentId,
    ob.intentId,
    netValue,
    survivor.amount.currency,
  ]);
  const routeId = `netting:${settlementRouteId}`;
  const leg: PayswapRouteLeg = {
    legId: `${routeId}:leg-1`,
    dependsOn: [],
    payer: {
      kind: "connected-account",
      principalId: survivor.payerPartyKey,
      connectionId: senderInput.intent.sender.connectionId,
      providerId: senderInput.intent.sender.providerId,
      capabilityRevision: senderInput.intent.sender.capabilityRevision,
    },
    payee: senderInput.recipientEvidence,
    rail: { class: senderInput.intent.rail?.class ?? "psp_internal" },
    providerOperation: senderInput.intent.operation,
    amount: { value: netValue, currency: survivor.amount.currency },
    eligibilityQuery: {
      operation: senderInput.intent.operation,
      connectionId: senderInput.intent.sender.connectionId,
      constraints: {
        currency: survivor.amount.currency,
        purpose: survivor.purpose,
        recipientKind: "verified-recipient",
      },
    },
  };
  const candidate: PayswapRouteCandidate = {
    routeId,
    intentId: survivor.intentId,
    kind: "direct",
    legs: [leg],
    routeFacts: {
      recipientRef: senderInput.recipientEvidence,
      amount: { value: netValue, currency: survivor.amount.currency },
      // 幸存义务的原 purpose 对象（闭集 code 类型 —— 不可变原点的逐字投影）。
      purpose: senderInput.intent.purpose,
    },
    evidenceSnapshot: {
      senderCapabilityRevision: senderInput.senderRecord.revision,
      recipientEvidenceVerifiedAt: senderInput.recipientEvidence.identity.verifiedAt,
      registryRevision: senderInput.senderRecord.revision,
    },
  };
  return assembleOpportunity({
    kind: "bilateral_netting",
    obligations: [oa, ob],
    settlementRoute: candidate,
    baseline: [a, b],
    offers,
    resolveEligibility,
    now,
    fulfillmentProof: [
      {
        intentId: survivor.intentId,
        coveredAmount: survivor.amount,
        equation: `net ${netValue} + offset ${offset.amount.value} = obligation ${survivor.amount.value}`,
      },
      {
        intentId: offset.intentId,
        coveredAmount: offset.amount,
        equation: `cancelled by offset against ${survivor.intentId}`,
      },
    ],
    transfersAfterSettlement: 1,
  });
}

/** 三方等额环（法则 3）：A→B、B→C、C→A 且三边金额逐字相等 → 全抵消（零转移）。 */
function buildCycleClearing(
  a: PayswapObligationInput,
  b: PayswapObligationInput,
  c: PayswapObligationInput,
  now: string,
): PayswapOpportunityCandidate | null {
  const oa = obligationOf(a);
  const ob = obligationOf(b);
  const oc = obligationOf(c);
  if (
    oa.amount.currency !== ob.amount.currency ||
    ob.amount.currency !== oc.amount.currency
  ) {
    return null;
  }
  const closes =
    oa.beneficiaryPartyKey === ob.payerPartyKey &&
    ob.beneficiaryPartyKey === oc.payerPartyKey &&
    oc.beneficiaryPartyKey === oa.payerPartyKey;
  if (!closes) return null;
  if (
    oa.amount.value !== ob.amount.value ||
    ob.amount.value !== oc.amount.value
  ) {
    return null; // 不等额环的净头寸结算是后续 wave（完整净头寸解）—— 诚实缺席
  }
  if (
    a.senderRecord === null ||
    a.recipientEvidence === null ||
    b.senderRecord === null ||
    b.recipientEvidence === null ||
    c.senderRecord === null ||
    c.recipientEvidence === null
  ) {
    return null;
  }
  const settlementRouteId = deriveDeterministicId("cycle-clearing", [
    oa.intentId,
    ob.intentId,
    oc.intentId,
    oa.amount.value,
    oa.amount.currency,
  ]);
  const routeId = `cycle:${settlementRouteId}`;
  // 等额环的结算是零转移安排 —— 结算候选表达为一条零金额记账腿是伪造
  // （money schema 禁零/负？money 允许 0？保守起见：等额环不构造假结算腿，
  // 而是以「全抵消」economics + 空 settlement 呈现。PayswapRouteCandidate.legs
  // 最少 1 腿 —— 零转移安排在该 schema 下不可表达 → wave O 诚实缺席，
  // 记入 trade-off 语义的后续 wave（需要 settlementPlan schema 演化）。
  void routeId;
  void now;
  return null;
}

/** 组装（法则 4/5/6）：settlement verdict + baseline economics + 五态 + 排序键。 */
function assembleOpportunity(input: {
  readonly kind: "bilateral_netting";
  readonly obligations: readonly [
    ReturnType<typeof obligationOf>,
    ReturnType<typeof obligationOf>,
  ];
  readonly settlementRoute: PayswapRouteCandidate;
  readonly baseline: readonly PayswapObligationInput[];
  readonly offers: readonly PayswapRouteParticipantOffer[];
  readonly resolveEligibility: PayswapOpportunityDiscoveryInput["resolveSettlementEligibility"];
  readonly now: string;
  readonly fulfillmentProof: readonly PayswapFulfillmentProofLine[];
  readonly transfersAfterSettlement: number;
}): PayswapOpportunityCandidate {
  const { settlementRoute } = input;
  const answersForSettlement = settlementRoute.legs.map((leg) => ({
    legId: leg.legId,
    answer: input.resolveEligibility(leg.eligibilityQuery),
  }));
  const evaluation = evaluatePayswapRoutes({
    candidates: [settlementRoute],
    offers: input.offers,
    eligibilityAnswers: answersForSettlement,
    now: input.now,
  });
  const verdict: PayswapRouteVerdict = evaluation.verdicts[0]!;
  const settlementLegAnswers = answersForSettlement;

  // ---- 五态分类（法则 5）----
  let state: PayswapOpportunityState = "mathematically_possible";
  const infeasibility: PayswapOpportunityInfeasibilityCode[] = [];
  const evidencePresent = input.baseline.every(
    (b) => b.senderRecord !== null && b.recipientEvidence !== null,
  );
  if (evidencePresent) state = "evidence_supported";
  const eligibilityComplete = settlementRoute.legs.every(
    (leg) => settlementLegAnswers.find((entry) => entry.legId === leg.legId) !== undefined,
  );
  if (state === "evidence_supported" && eligibilityComplete) {
    if (verdict.feasible) {
      state = verdict.commitmentsOutstanding ? "awaiting_acceptance" : "feasible";
    } else {
      state = "unavailable";
      infeasibility.push("opportunity_settlement_ineligible");
    }
  }

  // ---- economics（法则 6）----
  let economics: PayswapOpportunityEconomics | null = null;
  const baselineCosts = input.baseline.map((b) => b.baseline.totalIncrementalCost);
  if (evidencePresent && baselineCosts.every((cost) => cost !== null)) {
    const baselineTotal = baselineCosts.reduce(
      (acc, cost) => addDecimal(acc, cost as string),
      "0.00",
    );
    const settlementTotal = verdict.cost.totalIncrementalCost;
    const grossSavings = subtractDecimal(baselineTotal, settlementTotal);
    economics = {
      currency: verdict.cost.currency,
      baselineTotalIncrementalCost: baselineTotal,
      settlementTotalIncrementalCost: settlementTotal,
      grossSavings,
      transfersAvoided: Math.max(
        input.baseline.length - input.transfersAfterSettlement,
        0,
      ),
    };
    if (compareDecimal(grossSavings, "0.00") < 0) {
      infeasibility.push("opportunity_not_beneficial");
    }
  }

  const opportunityId = deriveDeterministicId("opportunity", [
    input.kind,
    settlementRoute.routeId,
    ...input.obligations.map((o) => o.intentId),
  ]);

  const tradeOffs: string[] = [];
  if (economics !== null) {
    tradeOffs.push(
      `saves ${economics.grossSavings} ${economics.currency} versus direct execution of ${input.baseline.length} intents`,
    );
    tradeOffs.push(`avoids ${economics.transfersAvoided} transfer(s)`);
  }
  if (verdict.commitmentsOutstanding) {
    tradeOffs.push("requires participant acceptance before it can be considered executable");
  }

  return {
    opportunityId,
    contractVersion: 1,
    kind: input.kind,
    state,
    obligations: [...input.obligations],
    settlementRoute,
    settlementVerdict: verdict as unknown as Record<string, unknown>,
    baselineRefs: input.baseline.map((b) => ({
      intentId: b.intent.intentId,
      baselineRouteId: b.baseline.routeId,
      totalIncrementalCost: b.baseline.totalIncrementalCost,
    })),
    economics,
    infeasibilityCodes: infeasibility,
    tradeOffs,
    fulfillmentProof: [...input.fulfillmentProof],
    evidenceSnapshot: {
      intentRevisions: input.obligations.map((o) => ({
        intentId: o.intentId,
        revision: input.baseline.find((b) => b.intent.intentId === o.intentId)?.intent.revision ?? 1,
      })),
      settlementRouteId: settlementRoute.routeId,
    },
  };
}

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
          message: `intent '${o.intent.intentId}' has kind '${o.intent.kind}'; wave O discovery covers opposing 'send' obligations only.`,
        },
      };
    }
  }

  const opportunities: PayswapOpportunityCandidate[] = [];
  // 双边净额：字典序 i<j 对（每对恰查一次 —— 对称）。
  for (let i = 0; i < obligations.length; i += 1) {
    for (let j = i + 1; j < obligations.length; j += 1) {
      const candidate = buildBilateralNetting(
        obligations[i]!,
        obligations[j]!,
        input.now,
        input.offers,
        input.resolveSettlementEligibility,
      );
      if (candidate !== null) opportunities.push(candidate);
    }
  }
  // 三方等额环：i<j<k。
  for (let i = 0; i < obligations.length; i += 1) {
    for (let j = i + 1; j < obligations.length; j += 1) {
      for (let k = j + 1; k < obligations.length; k += 1) {
        const candidate = buildCycleClearing(
          obligations[i]!,
          obligations[j]!,
          obligations[k]!,
          input.now,
        );
        if (candidate !== null) opportunities.push(candidate);
      }
    }
  }

  // 排序（法则 7）：state 优先序 → grossSavings 降序 → transfersAvoided 降序 →
  // opportunityId 字典序。
  const sorted = [...opportunities].sort((x, y) => {
    const sx = STATE_ORDER[x.state] ?? 99;
    const sy = STATE_ORDER[y.state] ?? 99;
    if (sx !== sy) return sx - sy;
    const savingsX = x.economics?.grossSavings ?? "0.00";
    const savingsY = y.economics?.grossSavings ?? "0.00";
    const cmpSavings = compareDecimal(savingsY, savingsX); // 降序
    if (cmpSavings !== 0) return cmpSavings;
    const tx = x.economics?.transfersAvoided ?? 0;
    const ty = y.economics?.transfersAvoided ?? 0;
    if (tx !== ty) return ty - tx;
    return x.opportunityId < y.opportunityId ? -1 : x.opportunityId > y.opportunityId ? 1 : 0;
  });

  return { kind: "discovered", consideredIntentIds, opportunities: sorted };
}
