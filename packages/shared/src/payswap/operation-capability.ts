/**
 * PaySwap P8 — 能力门（capability gate）：条件性 / 不支持的操作必须以类型化原因 fail closed。
 *
 * 法则（normative）：
 * - **单一失败点**：按固定次序求值，只报首个失守项（阶段不蕴含 —— 与 P7 执行门
 *   同一纪律）。
 * - **不支持 = 拒绝，不是降级**：provider 未声明的操作、`unavailable` 状态、
 *   未满足的限制条件，一律 typed refusal，绝不「尽力尝试」。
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
  "capability_amount_out_of_bounds",
  "capability_currency_not_allowed",
  "capability_country_not_allowed",
  "capability_destination_not_allowed",
  "capability_fee_cap_exceeded",
  "beneficiary_missing",
  "beneficiary_unverified",
  "beneficiary_revision_stale",
  "beneficiary_not_payout_eligible",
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

export interface PayswapCapabilityRestriction {
  readonly kind:
    | "country"
    | "currency"
    | "method"
    | "chain"
    | "token"
    | "wallet"
    | "destination"
    | "contractOperation"
    | "feeCap"
    | "finality"
    | "amount"
    | "product"
    | "entitlement"
    | "purpose"
    | "recipientKind"
    | "rate-limit"
    | "other";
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

/** 只读投影 —— capabilityRegistry 的记录满足这个形状即可接入。 */
export interface PayswapCapabilityRecordView {
  readonly providerId: string;
  readonly connectionId: string;
  readonly revision: number;
  readonly operations: readonly PayswapCapabilityOperationEntry[];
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

export interface PayswapCapabilityGateInput {
  readonly environment: PayswapOperationEnvironment;
  readonly operation: PayswapOperationId;
  readonly record: PayswapCapabilityRecordView | null;
  readonly expectedConnectionId: string;
  readonly expectedProviderId: string;
  readonly expectedRevision?: number;
  readonly money?: PayswapMoney;
  readonly fee?: PayswapMoney;
  readonly beneficiary?: PayswapResolvedBeneficiary | null;
  readonly beneficiaryRequired: boolean;
  readonly accountCountry?: string;
}

export type PayswapCapabilityVerdict =
  | { readonly kind: "permitted" }
  | {
      readonly kind: "refused";
      readonly code: PayswapOperationRefusalCode;
      readonly restrictionKind?: PayswapCapabilityRestriction["kind"];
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
    if (input.beneficiary !== undefined && input.beneficiary !== null && !input.beneficiary.payoutEligible) {
      return refused("beneficiary_not_payout_eligible");
    }
  }

  // 6. 操作必须在记录里（未声明 = 不支持）。
  const entry = record.operations.find((candidate) => candidate.operation === input.operation);
  if (entry === undefined) {
    return refused("capability_operation_unknown");
  }

  // 7. 状态。
  if (entry.status === "unavailable") return refused("capability_operation_unavailable");
  if (entry.status === "pending") return refused("capability_operation_pending");
  if (entry.status === "restricted") {
    // restricted 仍可能被显式限制条件放行；无限制明细则拒绝。
    if (entry.restrictions.length === 0) {
      return refused("capability_operation_restricted");
    }
  }

  // 8. 限制条件逐条求值。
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
      if (amount === undefined) return null;
      if (restriction.min !== undefined && comparePayswapAmount(amount, restriction.min) < 0) {
        return refused("capability_amount_out_of_bounds", "amount", `below minimum ${restriction.min}`);
      }
      if (restriction.max !== undefined && comparePayswapAmount(amount, restriction.max) > 0) {
        return refused("capability_amount_out_of_bounds", "amount", `above maximum ${restriction.max}`);
      }
      return null;
    }
    case "feeCap": {
      const fee = input.fee?.value;
      if (fee === undefined || restriction.max === undefined) return null;
      if (comparePayswapAmount(fee, restriction.max) > 0) {
        return refused("capability_fee_cap_exceeded", "feeCap", `fee above cap ${restriction.max}`);
      }
      return null;
    }
    case "currency": {
      const currency = input.money?.currency;
      if (currency === undefined) return null;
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
      if (country === undefined) return null;
      if (restriction.deny?.includes(country) === true) {
        return refused("capability_country_not_allowed", "country", `${country} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(country)) {
        return refused("capability_country_not_allowed", "country", `${country} is not in the allow list`);
      }
      return null;
    }
    case "destination":
    case "recipientKind":
    case "product": {
      const target = input.beneficiary;
      if (target === null || target === undefined) return null;
      const value = restriction.kind === "destination" ? target.providerDestinationId : target.destinationKind;
      if (restriction.deny?.includes(value) === true) {
        return refused("capability_destination_not_allowed", restriction.kind, `${value} is denied`);
      }
      if (restriction.allow !== undefined && !restriction.allow.includes(value)) {
        return refused("capability_destination_not_allowed", restriction.kind, `${value} is not in the allow list`);
      }
      return null;
    }
    default:
      // 未建模的限制类别不解释为放行，也不解释为拒绝：它由阶段的 typed 验证
      // （provider conformance）覆盖，此处不猜测。
      return null;
  }
}

function refused(
  code: PayswapOperationRefusalCode,
  restrictionKind?: PayswapCapabilityRestriction["kind"],
  note?: string,
): PayswapCapabilityVerdict {
  return {
    kind: "refused",
    code,
    ...(restrictionKind === undefined ? {} : { restrictionKind }),
    ...(note === undefined ? {} : { note }),
  };
}
