/**
 * PaySwap P8 — 能力门（capability gate）：条件性 / 不支持的操作必须以类型化原因 fail closed。
 *
 * 法则（normative）：
 * - **单一失败点**：按固定次序求值，只报首个失守项（阶段不蕴含 —— 与 P7 执行门
 *   同一纪律）。
 * - **不支持 = 拒绝，不是降级**：provider 未声明的操作、`unavailable` 状态、
 *   未满足的限制条件，一律 typed refusal，绝不「尽力尝试」。
 * - **未求值的限制 = 拒绝**（P8 review Finding 1）：限制类别不在本模块的求值集内，
 *   或求值所必需的事实缺失（无账户国、无金额、无费用、无收款方目的地、无目的码），
 *   一律拒绝。旧实现把这些情况回 `null`（= 满足），于是「restricted 但没人检查」变成了
 *   放行 —— 那是 fail open，与 P8 的全部前提相反。
 * - **与资格引擎同记录可满足**（契约 3.0.0；不变量 I23）：P5 资格引擎要求结算腿查询的
 *   每个约束维度都有同类结构化 restriction，而编译器/机会装配产出的腿恒查询 `purpose`
 *   与 `recipientKind`。两门读同一条操作条目 —— 本门若把这两类当「未求值」，带证据写门
 *   拒绝、不带证据资格拒绝，任何记录都过不了发现产出的腿（「P4 词汇补全」同一缺陷类）。
 *   故 `purpose` 进求值集（值 = host 解析的权威意图目的码，请求无该字段 —— I24）；
 *   `recipientKind` 用接收方证据类值域（与资格引擎同域），不读 provider 目的地类别。
 * - **证据版本化**：能力记录带 revision；请求断言 revision 与当前不一致即
 *   `capability_revision_stale`（陈旧证据不得用于放行资金）。
 * - **收款方核验来自 host**：`verified` 只能由 recipient registry 给出；契约层
 *   没有任何「模型声称已核验」的入口。
 * - 纯函数：无 IO / 无时钟（now 由调用方注入）。
 */

import { comparePayswapAmount } from "./operation-contract.js";
import type { PayswapMoney } from "./parties.js";
import type { PayswapOperationEnvironment, PayswapOperationId } from "./operation-ids.js";

export const PAYSWAP_OPERATION_REFUSAL_CODES = [
  "environment_live_gate_closed",
  "capability_record_missing",
  "capability_record_mismatch",
  "capability_revision_stale",
  "capability_operation_unknown",
  "capability_operation_unavailable",
  "capability_operation_pending",
  "capability_operation_restricted",
  /** 限制类别未被本门求值 —— 不得解释为满足。 */
  "capability_restriction_not_evaluated",
  "capability_amount_out_of_bounds",
  /** 存在金额/币种限制，但请求没有金额 —— 无法证明在界内。 */
  "capability_amount_unknown",
  "capability_currency_not_allowed",
  "capability_currency_unknown",
  "capability_country_not_allowed",
  /** 存在国家限制，但 host 未解析出账户国 —— 无法证明在界内。 */
  "capability_country_unknown",
  "capability_purpose_not_allowed",
  /** 存在 purpose 限制，但 host 未解析出权威意图目的码 —— 无法证明在允许集内。 */
  "capability_purpose_unknown",
  "capability_destination_not_allowed",
  /** 存在目的地限制，但没有已解析的收款方目的地。 */
  "capability_destination_unknown",
  "capability_fee_cap_exceeded",
  /** 存在费用上限，但 host 未给出费用报价 —— 无法证明在界内。 */
  "capability_fee_unknown",
  "beneficiary_missing",
  "beneficiary_unverified",
  "beneficiary_revision_stale",
  "beneficiary_not_payout_eligible",
  /** J-FIX-2：reversal 类（refunds.create）要求交易绑定 —— 宿主未解析出绑定对象。 */
  "transaction_binding_missing",
  /** J-FIX-2：绑定对象不属于本账户 / 生命周期不容退款（未结算/失败/已取消）。 */
  "transaction_binding_invalid",
  /** J-FIX-2：请求金额超过剩余可退（已结算 − 已退 − pending；无金额 = 剩余为零）。 */
  "refund_exceeds_remaining",
] as const;
export type PayswapOperationRefusalCode = (typeof PAYSWAP_OPERATION_REFUSAL_CODES)[number];

/** 能力记录中单个操作的状态闭集（沿用 capabilityRegistry 的既有五值）。 */
export const PAYSWAP_CAPABILITY_OPERATION_STATUSES = [
  "enabled",
  "available",
  "pending",
  "restricted",
  "unavailable",
] as const;
export type PayswapCapabilityOperationStatus = (typeof PAYSWAP_CAPABILITY_OPERATION_STATUSES)[number];

/**
 * 限制类别闭集（与 capabilityRegistry 的 17 种同构）。本门求值其中能求值的子集；
 * 其余类别不是「跳过」，而是 `capability_restriction_not_evaluated` 拒绝。
 */
export const PAYSWAP_CAPABILITY_RESTRICTION_KINDS = [
  "country",
  "currency",
  "method",
  "chain",
  "token",
  "wallet",
  "destination",
  "contractOperation",
  "feeCap",
  "finality",
  "amount",
  "product",
  "entitlement",
  "purpose",
  "recipientKind",
  "rate-limit",
  "other",
] as const;
export type PayswapCapabilityRestrictionKind = (typeof PAYSWAP_CAPABILITY_RESTRICTION_KINDS)[number];

/** 本门真正求值的限制类别。其余类别一律 `capability_restriction_not_evaluated`。 */
export const PAYSWAP_EVALUATED_RESTRICTION_KINDS = [
  "amount",
  "currency",
  "country",
  "destination",
  "recipientKind",
  "purpose",
  "feeCap",
] as const;

/**
 * PaySwap 接收方证据类（doc 12 §3 接收方行）—— 能力记录 `recipientKind` 限制与资格引擎
 * 约束共用的法则值域，只有 host 已核验的收款方成立。provider 目的地类别由 `destination`
 * 限制承载，不是接收方类别。
 */
const VERIFIED_RECIPIENT_KIND = "verified-recipient";

export interface PayswapCapabilityRestriction {
  readonly kind: PayswapCapabilityRestrictionKind;
  readonly note?: string;
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
  /** 十进制定点字符串上限/下限（`amount` / `feeCap` 用），与 `payswapMoneySchema` 的 value 同构。 */
  readonly min?: string;
  readonly max?: string;
}

export interface PayswapCapabilityOperationEntry {
  readonly operation: string;
  readonly status: PayswapCapabilityOperationStatus;
  readonly restrictions: readonly PayswapCapabilityRestriction[];
}

/** 只读投影 —— capabilityRegistry 的记录满足这个形状即可接入。J-FIX-3：可选的
 *  证据身份半（读回 providerAccountId）—— 入账收款类操作的权威主体 = 接收商户
 *  账户自身的已验证身份；null = 身份未验证（fail-closed）。 */
export interface PayswapCapabilityRecordView {
  readonly providerId: string;
  readonly connectionId: string;
  readonly revision: number;
  readonly operations: readonly PayswapCapabilityOperationEntry[];
  readonly evidence?: { readonly providerAccountId: string | null };
}

/** recipient registry 的当前投影 —— 核验结论的唯一来源。 */
export interface PayswapResolvedBeneficiary {
  readonly beneficiaryId: string;
  readonly revision: number;
  readonly verified: boolean;
  readonly payoutEligible: boolean;
  readonly destinationKind: string;
  readonly providerDestinationId: string;
  readonly country?: string;
}

/**
 * J-FIX-2（TL handoff 2026-12-13 §4）—— 交易绑定证据的宿主投影：reversal 类操作
 * （refunds.create）的**事务级**权威唯一来源（provider 对象只读读回端口产物）。
 * 与账户级操作支持（能力记录条目）分层 —— 记录说「provider API 支持退款」，
 * 本投影说「这笔支付可退、可退多少」。金额均为 decimal Money value 字符串。
 */
export interface PayswapResolvedTransaction {
  readonly providerObjectId: string;
  /** 退款目标的规范类别（charge / collection）。 */
  readonly canonicalKind: "charge" | "collection";
  /** 对象在本连接账户名下（读回可达即存在；跨账户 id 答 404 → false）。 */
  readonly owned: boolean;
  /** 生命周期容许退款（已结算/已捕获；未结算/失败/已取消 = false）。 */
  readonly lifecyclePermitsRefund: boolean;
  readonly currency: string | null;
  /** 已捕获金额（captured / amount_received）。 */
  readonly settledAmount?: string;
  /** 已成功退款合计（provider 面的 amount_refunded）。 */
  readonly refundedAmount?: string;
  /** pending 退款合计（refunds 列表 status=pending —— provider 已收单未决）。 */
  readonly pendingRefundAmount?: string;
  /** 剩余可退 = settled − refunded − pending（宿主计算 —— 门只做比较）。 */
  readonly remainingRefundable?: string;
}

export interface PayswapCapabilityGateInput {
  readonly environment: PayswapOperationEnvironment;
  readonly operation: PayswapOperationId;
  readonly record: PayswapCapabilityRecordView | null;
  readonly expectedConnectionId: string;
  readonly expectedProviderId: string;
  readonly expectedRevision?: number;
  readonly money?: PayswapMoney;
  /** Host-resolved currency for amountless operations (e.g. collections.confirm). */
  readonly currency?: string;
  /** host 的费用报价（不是模型给的）—— feeCap 限制的唯一输入。 */
  readonly fee?: PayswapMoney;
  /**
   * host 解析的权威意图目的码（绑定腿的 eligibilityQuery）—— `purpose` 限制的唯一输入。
   * 请求没有 purpose 字段；缺省而记录带该限制 = `capability_purpose_unknown`。
   */
  readonly purpose?: string;
  readonly beneficiary?: PayswapResolvedBeneficiary | null;
  readonly beneficiaryRequired: boolean;
  readonly accountCountry?: string;
  /**
   * J-FIX-2 —— 事务绑定证据（reversal 类操作的**事务级**权威；宿主经 provider
   * 对象只读读回端口解析）。`transactionRequired` = 需求表的 reversal 类信号
   * （与 beneficiaryRequired 同源同纪律）；在位时门强制三段裁决：绑定在案 /
   * 对象持有且生命周期容退 / 剩余可退覆盖请求金额。
   */
  readonly transaction?: PayswapResolvedTransaction | null;
  readonly transactionRequired?: boolean;
}

export type PayswapCapabilityVerdict =
  | { readonly kind: "permitted" }
  | {
      readonly kind: "refused";
      readonly code: PayswapOperationRefusalCode;
      readonly restrictionKind?: PayswapCapabilityRestrictionKind;
      readonly note?: string;
    };

export function evaluatePayswapOperationCapability(
  input: PayswapCapabilityGateInput,
): PayswapCapabilityVerdict {
  // 1. live gate（P8 始终关闭；operator 单独控制，roadmap §10）。
  if (input.environment === "live") {
    return refused("environment_live_gate_closed");
  }

  // 2. 记录在场。
  const record = input.record;
  if (record === null) {
    return refused("capability_record_missing");
  }

  // 3. 记录归属：连接与 provider 都必须对得上（跨账户放行是最危险的错配）。
  if (record.connectionId !== input.expectedConnectionId || record.providerId !== input.expectedProviderId) {
    return refused("capability_record_mismatch");
  }

  // 4. 证据版本。
  if (input.expectedRevision !== undefined && record.revision !== input.expectedRevision) {
    return refused("capability_revision_stale");
  }

  // 5. 收款方核验（先于操作检查：不能对未核验收款方做任何出款判断）。
  if (input.beneficiaryRequired) {
    const beneficiary = input.beneficiary ?? null;
    if (beneficiary === null) return refused("beneficiary_missing");
    if (!beneficiary.verified) return refused("beneficiary_unverified");
    if (!beneficiary.payoutEligible) return refused("beneficiary_not_payout_eligible");
  }

  // 6. 操作必须在记录里（未声明 = 不支持）。
  const entry = record.operations.find((candidate) => candidate.operation === input.operation);
  if (entry === undefined) {
    return refused("capability_operation_unknown");
  }

  // 7. 状态。
  if (entry.status === "unavailable") return refused("capability_operation_unavailable");
  if (entry.status === "pending") return refused("capability_operation_pending");
  if (entry.status === "restricted" && entry.restrictions.length === 0) {
    // restricted 但没有限制明细则无从证明它被允许 —— 拒绝，而不是当作 enabled。
    return refused("capability_operation_restricted");
  }

  // 8. 事务绑定裁决（J-FIX-2，reversal 类专属 —— 先于限制求值：对象没绑对，
  //     逐条限制没有裁决意义）。三段：在案 → 持有 + 生命周期 → 剩余可退。
  //     refused 的第二参是 restrictionKind —— 事务面不是限制类别，note 走第三参。
  if (input.transactionRequired === true) {
    const transaction = input.transaction ?? null;
    if (transaction === null) {
      return refused(
        "transaction_binding_missing",
        undefined,
        "transaction binding declared but the host resolved no bound provider object",
      );
    }
    if (!transaction.owned || !transaction.lifecyclePermitsRefund) {
      return refused(
        "transaction_binding_invalid",
        undefined,
        !transaction.owned
          ? "the bound provider object does not resolve under this connected account (not owned)"
          : "the bound provider object's lifecycle does not permit a refund (unsettled, failed, or canceled)",
      );
    }
    // 币种一致性：绑定支付结算币种 ≠ 请求币种 = 币种拒绝（复用既有码 —— 限制
    // 求值只覆盖记录条目的限制，交易面币种是另一维事实）。
    const requestedCurrency = input.money?.currency;
    if (transaction.currency !== null && requestedCurrency !== undefined && requestedCurrency !== transaction.currency) {
      return refused(
        "capability_currency_not_allowed",
        "currency",
        `the bound payment settles in ${transaction.currency}, not ${requestedCurrency}`,
      );
    }
    const requested = input.money?.value;
    const remaining = transaction.remainingRefundable;
    if (remaining === undefined) {
      return refused(
        "transaction_binding_invalid",
        undefined,
        "the transaction evidence carries no remaining-refundable amount (host resolved no settled total)",
      );
    }
    if (requested === undefined) {
      // 全额退款：剩余必须为正 —— 零剩余 = 无物可退。
      if (comparePayswapAmount(remaining, "0") <= 0) {
        return refused("refund_exceeds_remaining", undefined, "nothing remains refundable on the bound payment");
      }
    } else if (comparePayswapAmount(requested, remaining) > 0) {
      return refused(
        "refund_exceeds_remaining",
        undefined,
        `requested ${requested} exceeds the remaining refundable ${remaining}`,
      );
    }
  }

  // 9. 限制条件逐条求值（任何一条无法求值即拒绝）。
  for (const restriction of entry.restrictions) {
    const verdict = evaluateRestriction(restriction, input);
    if (verdict !== null) return verdict;
  }

  return { kind: "permitted" };
}

function evaluateRestriction(
  restriction: PayswapCapabilityRestriction,
  input: PayswapCapabilityGateInput,
): PayswapCapabilityVerdict | null {
  switch (restriction.kind) {
    case "amount": {
      const amount = input.money?.value;
      if (amount === undefined) {
        // 有金额界但不知道金额 —— 不能声称在界内。
        return refused("capability_amount_unknown", "amount", "amount bounds declared but no amount presented");
      }
      if (restriction.min !== undefined && comparePayswapAmount(amount, restriction.min) < 0) {
        return refused("capability_amount_out_of_bounds", "amount", `below minimum ${restriction.min}`);
      }
      if (restriction.max !== undefined && comparePayswapAmount(amount, restriction.max) > 0) {
        return refused("capability_amount_out_of_bounds", "amount", `above maximum ${restriction.max}`);
      }
      return null;
    }
    case "feeCap": {
      if (restriction.max === undefined) {
        return refused("capability_restriction_not_evaluated", "feeCap", "fee cap declares no maximum");
      }
      const fee = input.fee?.value;
      if (fee === undefined) {
        return refused("capability_fee_unknown", "feeCap", "fee cap declared but no host fee quote");
      }
      if (comparePayswapAmount(fee, restriction.max) > 0) {
        return refused("capability_fee_cap_exceeded", "feeCap", `fee above cap ${restriction.max}`);
      }
      return null;
    }
    case "currency": {
      const currency = input.money?.currency ?? input.currency;
      if (currency === undefined) {
        return refused("capability_currency_unknown", "currency", "currency restriction declared but no amount presented");
      }
      if (restriction.deny?.includes(currency) === true) {
        return refused("capability_currency_not_allowed", "currency", `${currency} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(currency)) {
        return refused("capability_currency_not_allowed", "currency", `${currency} is not in the allow list`);
      }
      return null;
    }
    case "country": {
      const country = input.accountCountry;
      if (country === undefined) {
        return refused("capability_country_unknown", "country", "country restriction declared but account country is unresolved");
      }
      if (restriction.deny?.includes(country) === true) {
        return refused("capability_country_not_allowed", "country", `${country} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(country)) {
        return refused("capability_country_not_allowed", "country", `${country} is not in the allow list`);
      }
      return null;
    }
    case "destination":
    case "recipientKind": {
      const target = input.beneficiary ?? null;
      if (target === null) {
        // J-FIX-3（TL handoff 2026-12-13 §4）：操作类权威主体分流 —— beneficiary-less
        // 操作类（initiation/authorization/capture/reversal；requiresBeneficiary ===
        // false）不存在出款收款方。recipientKind 的权威主体 = **接收商户账户自身**
        // （入账收款落的正是本连接账户）—— 权威证据 = 记录自身的已验证账户身份
        // （读回 providerAccountId 非空）。destination 限制在没有受益人的操作上
        // 永远无主体可评（入账收款无目的地）—— 即使身份已验证也 fail-closed。
        // 出款类（requiresBeneficiary === true）路径逐字不变。
        if (!input.beneficiaryRequired) {
          const identityVerified =
            typeof input.record?.evidence?.providerAccountId === "string" &&
            input.record.evidence.providerAccountId.length > 0;
          if (restriction.kind === "recipientKind" && identityVerified) {
            if (
              restriction.deny?.includes(VERIFIED_RECIPIENT_KIND) === true ||
              restriction.allow?.includes(VERIFIED_RECIPIENT_KIND) === false
            ) {
              return refused(
                "capability_destination_not_allowed",
                "recipientKind",
                `the receiving merchant account does not satisfy the recipient-kind restriction (${VERIFIED_RECIPIENT_KIND} required by the record)`,
              );
            }
            return null;
          }
          return refused(
            "capability_destination_unknown",
            restriction.kind,
            identityVerified
              ? "a destination restriction has no subject on a beneficiary-less operation (inbound collections have no destination)"
              : "inbound-collection authority requires the receiving merchant account's verified identity (read-back provider account id); the record carries none",
          );
        }
        return refused(
          "capability_destination_unknown",
          restriction.kind,
          "destination restriction declared but no resolved beneficiary",
        );
      }
      // recipientKind 的值域 = 接收方证据类（与资格引擎同域）—— 不是 provider 目的地
      // 类别；且只有 host 已核验的收款方才是 verified-recipient。
      if (restriction.kind === "recipientKind" && !target.verified) {
        return refused(
          "beneficiary_unverified",
          "recipientKind",
          "recipient-kind restriction declared but the beneficiary is not host-verified",
        );
      }
      const value = restriction.kind === "destination" ? target.providerDestinationId : VERIFIED_RECIPIENT_KIND;
      if (restriction.deny?.includes(value) === true) {
        return refused("capability_destination_not_allowed", restriction.kind, `${value} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(value)) {
        return refused("capability_destination_not_allowed", restriction.kind, `${value} is not in the allow list`);
      }
      return null;
    }
    case "purpose": {
      // 目的码只来自 host（权威意图的 purpose）；host 没解析出目的码时不得当作满足。
      const purpose = input.purpose;
      if (purpose === undefined) {
        return refused("capability_purpose_unknown", "purpose", "purpose restriction declared but no host-resolved intent purpose");
      }
      if (restriction.deny?.includes(purpose) === true) {
        return refused("capability_purpose_not_allowed", "purpose", `${purpose} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(purpose)) {
        return refused("capability_purpose_not_allowed", "purpose", `${purpose} is not in the allow list`);
      }
      return null;
    }
    default:
      // 未建模的限制类别：**不是**放行，也不猜测它是否满足。provider conformance
      // 阶段若确实求值了它，应把该类别从记录里移除或改用已建模类别；在此之前，
      // 一个无法求值的限制必须阻断。
      return refused(
        "capability_restriction_not_evaluated",
        restriction.kind,
        `restriction kind ${restriction.kind} is not evaluated by the capability gate`,
      );
  }
}

function refused(
  code: PayswapOperationRefusalCode,
  restrictionKind?: PayswapCapabilityRestrictionKind,
  note?: string,
): PayswapCapabilityVerdict {
  return {
    kind: "refused",
    code,
    ...(restrictionKind === undefined ? {} : { restrictionKind }),
    ...(note === undefined ? {} : { note }),
  };
}
