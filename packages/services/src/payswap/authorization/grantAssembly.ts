/**
 * PaySwap P7 wave A —— 生产 grant 装配面（formal handoff §7 发行法则：为已准入
 * 意图装配的生产 grant 必须携带 intent 绑定 —— 缺席 = fail-closed 拒绝，不铸造）。
 *
 * 法则（normative）：
 * - **装配 ≠ 铸造**（§1.3 单一铸造路径原样）：本面产出 mint 命令
 *   （PayswapApprovedGrantMintInput）；铸造仍只经配对 minter → ledger —— 本模块
 *   不持有、不触碰 minter。
 * - **fail-closed 校验序**：intent 绑定 → expiry → 腿集（非空 / 无重复 / 单币种 /
 *   合计 == 绑定金额，exact 十进制）→ 组装 tuple（intent 绑定 + 逐腿幂等键）
 *   → digest 由 payswapTupleDigest 独立计算（ledger 端重算法则不变）。
 * - **幂等键绑定金融动作**：payswapLegIdempotencyKey(intentBinding, legId)
 *   （shared authorization-tuple —— 与 digest 同一 canonical JSON 实现）。
 * - 无 IO、无凭据、无时钟 —— 纯确定性组装；数字/字符串合法性由调用方与
 *   strict schema 在 wire 面执行，本面对不可解析十进制 fail-closed（typed 拒绝）。
 */

import {
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapApprovedGrantMintInput,
  type PayswapAuthorizationTuple,
  buildPayswapInternalParticipantAccountRef,
  buildPayswapInternalParticipantEvidenceRef,
} from "@zcode/shared/payswap";
import { addExactDecimal, compareExactDecimal } from "../opportunity/opportunityRanking.js";

export const PAYSWAP_GRANT_ASSEMBLY_REFUSAL_CODES = [
  "grant_assembly_intent_binding_required",
  "grant_assembly_empty_route",
  "grant_assembly_duplicate_leg",
  "grant_assembly_currency_mismatch",
  "grant_assembly_amount_legs_mismatch",
  "grant_assembly_expiry_invalid",
] as const;
export type PayswapGrantAssemblyRefusalCode = (typeof PAYSWAP_GRANT_ASSEMBLY_REFUSAL_CODES)[number];

export interface PayswapIntentBindingRef {
  readonly intentId: string;
  readonly intentRevision: number;
  readonly factsDigest: string;
}

export interface PayswapIntentGrantAssemblyInput {
  readonly intentBinding: PayswapIntentBindingRef | undefined;
  readonly principal: string;
  readonly source: { readonly connectionId: string; readonly accountId: string };
  readonly recipient: { readonly recipientId: string; readonly evidenceRef: string };
  readonly amount: { readonly value: string; readonly currency: string };
  readonly purpose: string;
  readonly legs: ReadonlyArray<{
    readonly legId: string;
    readonly provider: string;
    readonly recipientId: string;
    readonly amount: string;
    readonly currency: string;
  }>;
  readonly fees: { readonly maxTotalFees: string };
  readonly workspaceId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type PayswapIntentGrantAssemblyVerdict =
  | { readonly kind: "assembled"; readonly mint: PayswapApprovedGrantMintInput }
  | {
      readonly kind: "refused";
      readonly code: PayswapGrantAssemblyRefusalCode;
      readonly message: string;
    };

export function assemblePayswapIntentGrantMint(
  input: PayswapIntentGrantAssemblyInput,
): PayswapIntentGrantAssemblyVerdict {
  const binding = input.intentBinding;
  if (
    binding === undefined ||
    typeof binding.intentId !== "string" ||
    binding.intentId.length === 0 ||
    typeof binding.factsDigest !== "string" ||
    binding.factsDigest.length === 0 ||
    !Number.isInteger(binding.intentRevision) ||
    binding.intentRevision <= 0
  ) {
    return refuse(
      "grant_assembly_intent_binding_required",
      "a production grant assembled for an admitted intent must carry the intent binding {intentId, intentRevision, factsDigest}",
    );
  }
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= input.issuedAt) {
    return refuse(
      "grant_assembly_expiry_invalid",
      "expiresAt must be a finite epoch-ms value strictly after issuedAt",
    );
  }
  if (input.legs.length === 0) {
    return refuse("grant_assembly_empty_route", "the grant must bind at least one settlement leg");
  }
  const seenLegIds = new Set<string>();
  for (const leg of input.legs) {
    if (seenLegIds.has(leg.legId)) {
      return refuse("grant_assembly_duplicate_leg", `leg '${leg.legId}' appears more than once in the grant route`);
    }
    seenLegIds.add(leg.legId);
  }
  for (const leg of input.legs) {
    if (leg.currency !== input.amount.currency) {
      return refuse(
        "grant_assembly_currency_mismatch",
        `leg '${leg.legId}' is denominated in '${leg.currency}' but the bound amount is '${input.amount.currency}'; a single-principal grant binds one currency (fail-closed)`,
      );
    }
  }
  let legsTotal = "0.00";
  for (const leg of input.legs) {
    // 不可解析十进制：splitExactDecimal 抛错上升为装配错误（本面只对「可解析但
    // 合计不符」给 typed 拒绝 —— 与电池行对齐）。
    legsTotal = addExactDecimal(legsTotal, leg.amount);
  }
  if (compareExactDecimal(legsTotal, input.amount.value) !== 0) {
    return refuse(
      "grant_assembly_amount_legs_mismatch",
      `bound amount ${input.amount.value} ${input.amount.currency} != covered legs total ${legsTotal} ${input.amount.currency} (exact decimal equality required)`,
    );
  }
  const tuple: PayswapAuthorizationTuple = {
    principal: input.principal,
    source: { ...input.source },
    recipient: { ...input.recipient },
    amount: { ...input.amount },
    purpose: input.purpose,
    route: {
      legs: input.legs.map((leg) => ({
        legId: leg.legId,
        provider: leg.provider,
        recipientId: leg.recipientId,
        amount: leg.amount,
        currency: leg.currency,
        idempotencyKey: payswapLegIdempotencyKey(binding, leg.legId),
      })),
    },
    fees: { ...input.fees },
    intent: { ...binding },
    expiresAt: input.expiresAt,
  };
  return {
    kind: "assembled",
    mint: {
      tuple,
      tupleDigest: payswapTupleDigest(tuple),
      principal: input.principal,
      workspaceId: input.workspaceId,
      issuedAt: input.issuedAt,
    },
  };
}

function refuse(code: PayswapGrantAssemblyRefusalCode, message: string): PayswapIntentGrantAssemblyVerdict {
  return { kind: "refused", code, message };
}

// ---------------------------------------------------------------------------
// P7 wave E —— 参与方 grant 装配面（补偿桥接腿的独立授权 —— C13 fail-closed 的
// 正向孪生）。法则（normative）：
// - **补偿 grant 永不是意图授权**：tuple 无 intent 绑定（P1.7 可选域缺席态）——
//   参与方 grant 只授权其自己的桥接腿，永不借意图绑定越权。
// - **键由同一派生法则派生**（payswapLegIdempotencyKey）：路由作用域伪绑定
//   {intentId: routeId, intentRevision: 1, factsDigest: "participant-compensation-bridge"}
//   —— 重试稳定、跨路由/腿不碰撞、与意图绑定键空间不混。
// - **participantId / routeId 必填**（grant_assembly_participant_required /
//   grant_assembly_route_required）；腿集闭合法则与主体面同款（非空 / 无重复 /
//   单币种 / 绑定金额即腿合计，exact 十进制）；expiry 法则同款。
// - 装配 ≠ 铸造（§1.3 原样）：产出 mint 命令；铸造只经配对 minter → ledger。
// ---------------------------------------------------------------------------

export const PAYSWAP_PARTICIPANT_GRANT_ASSEMBLY_REFUSAL_CODES = [
  "grant_assembly_participant_required",
  "grant_assembly_route_required",
  "grant_assembly_empty_route",
  "grant_assembly_duplicate_leg",
  "grant_assembly_currency_mismatch",
  "grant_assembly_expiry_invalid",
  "grant_assembly_capability_evidence_required",
] as const;
export type PayswapParticipantGrantAssemblyRefusalCode =
  (typeof PAYSWAP_PARTICIPANT_GRANT_ASSEMBLY_REFUSAL_CODES)[number];

export interface PayswapParticipantGrantAssemblyInput {
  readonly participantId: string;
  /**
   * P8 hotfix（Finding E）：参与方**自己的**权威能力证据绑定（verifiedCapability
   * 快照 —— 参与方能力证据注册表的记录面）。必带：补偿 grant 永不无名装配；绑定
   * 上铸造命令（审计/对账的证据锚），tuple 里的 source/recipient 引用是内部伪
   * 标识（isPayswapInternalParticipantRef）—— 永不冒充真实连接/证据。
   */
  readonly capabilityEvidence: {
    readonly evidenceRef: string;
    readonly source: string;
    readonly verifiedAt: string;
  };
  readonly routeId: string;
  readonly legs: ReadonlyArray<{
    readonly legId: string;
    readonly provider: string;
    readonly recipientId: string;
    readonly amount: string;
    readonly currency: string;
  }>;
  readonly fees: { readonly maxTotalFees: string };
  readonly workspaceId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type PayswapParticipantGrantAssemblyVerdict =
  | { readonly kind: "assembled"; readonly mint: PayswapApprovedGrantMintInput }
  | {
      readonly kind: "refused";
      readonly code: PayswapParticipantGrantAssemblyRefusalCode;
      readonly message: string;
    };

const PARTICIPANT_KEY_FACTS_DIGEST = "participant-compensation-bridge";

export function assemblePayswapParticipantGrantMint(
  input: PayswapParticipantGrantAssemblyInput,
): PayswapParticipantGrantAssemblyVerdict {
  if (typeof input.participantId !== "string" || input.participantId.length === 0) {
    return participantRefuse(
      "grant_assembly_participant_required",
      "a participant grant must name its own participantId",
    );
  }
  if (typeof input.routeId !== "string" || input.routeId.length === 0) {
    return participantRefuse(
      "grant_assembly_route_required",
      "a participant grant must name the route its legs serve",
    );
  }
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= input.issuedAt) {
    return participantRefuse(
      "grant_assembly_expiry_invalid",
      "expiresAt must be a finite epoch-ms value strictly after issuedAt",
    );
  }
  if (input.legs.length === 0) {
    return participantRefuse("grant_assembly_empty_route", "the participant grant must bind at least one bridge leg");
  }
  const seenLegIds = new Set<string>();
  for (const leg of input.legs) {
    if (seenLegIds.has(leg.legId)) {
      return participantRefuse(
        "grant_assembly_duplicate_leg",
        `leg '${leg.legId}' appears more than once in the participant grant route`,
      );
    }
    seenLegIds.add(leg.legId);
  }
  const currency = input.legs[0]!.currency;
  for (const leg of input.legs) {
    if (leg.currency !== currency) {
      return participantRefuse(
        "grant_assembly_currency_mismatch",
        `leg '${leg.legId}' is denominated in '${leg.currency}' but the grant is '${currency}'; a participant grant binds one currency (fail-closed)`,
      );
    }
  }
  let legsTotal = "0.00";
  for (const leg of input.legs) {
    legsTotal = addExactDecimal(legsTotal, leg.amount);
  }
  // P8 hotfix（Finding E）：能力证据必带且形状合法（参与方自己的 verifiedCapability
  // 快照 —— 非空 ref / 非空源 / 可解析时间）。
  const capability = input.capabilityEvidence;
  if (
    typeof capability?.evidenceRef !== "string" ||
    capability.evidenceRef.length === 0 ||
    typeof capability?.source !== "string" ||
    capability.source.length === 0 ||
    typeof capability?.verifiedAt !== "string" ||
    Number.isNaN(Date.parse(capability.verifiedAt))
  ) {
    return participantRefuse(
      "grant_assembly_capability_evidence_required",
      "a participant grant must bind the participant's own authoritative capability evidence (verifiedCapability snapshot: evidenceRef, source, verifiedAt)",
    );
  }
  const keyBasis = { intentId: input.routeId, intentRevision: 1, factsDigest: PARTICIPANT_KEY_FACTS_DIGEST };
  const tuple: PayswapAuthorizationTuple = {
    principal: input.participantId,
    // 内部伪标识（专用命名空间）—— 永不冒充已连接账户 ID / 已验证证据引用（Finding E）。
    source: {
      connectionId: buildPayswapInternalParticipantAccountRef(input.participantId),
      accountId: buildPayswapInternalParticipantAccountRef(input.participantId),
    },
    recipient: {
      recipientId: input.legs[0]!.recipientId,
      evidenceRef: buildPayswapInternalParticipantEvidenceRef(input.legs[0]!.recipientId),
    },
    amount: { value: legsTotal, currency },
    purpose: "participant_compensation",
    route: {
      legs: input.legs.map((leg) => ({
        legId: leg.legId,
        provider: leg.provider,
        recipientId: leg.recipientId,
        amount: leg.amount,
        currency: leg.currency,
        idempotencyKey: payswapLegIdempotencyKey(keyBasis, leg.legId),
      })),
    },
    fees: { ...input.fees },
    expiresAt: input.expiresAt,
  };
  return {
    kind: "assembled",
    mint: {
      tuple,
      tupleDigest: payswapTupleDigest(tuple),
      principal: input.participantId,
      workspaceId: input.workspaceId,
      issuedAt: input.issuedAt,
      // Finding E：权威能力证据绑定上铸造命令（审计/对账的证据锚 —— tuple 里的
      // source/recipient 是内部伪标识，永不作真实引用解析）。
      participantCapabilityEvidence: {
        evidenceRef: capability.evidenceRef,
        source: capability.source,
        verifiedAt: capability.verifiedAt,
      },
    },
  };
}

function participantRefuse(
  code: PayswapParticipantGrantAssemblyRefusalCode,
  message: string,
): PayswapParticipantGrantAssemblyVerdict {
  return { kind: "refused", code, message };
}
