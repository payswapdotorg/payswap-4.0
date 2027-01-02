/**
 * PaySwap P8 — Smart-contract write allowlist, spending limits, and safety policy.
 *
 * Security invariants:
 * - Write functions are OFF by default; only functions explicitly enabled by the user
 *   with a matching rule (by selector or functionName) may proceed.
 * - Unlimited ERC-20 approvals (approve / increaseAllowance >= 2^255) and NFT
 *   setApprovalForAll(..., true) are unconditionally refused.
 * - Unverified contracts refuse all writes; read behavior follows `unverifiedPolicy`
 *   (default: `"read_only"`, optional: `"refuse_all"`).
 * - Per-call max amount, daily cumulative max amount, token allowlist, max slippage,
 *   and argument constraints (e.g. recipient === ownAddress) are enforced strictly on
 *   host-validated typed intents.
 *
 * Pure & total: zero I/O, never throws.
 */

import { getAddress, isAddress, type AbiFunction } from "viem";
import type { PayswapHostEncodedCall } from "./contract-adapter-abi.js";

export const UNLIMITED_APPROVAL_THRESHOLD = 1n << 255n;

export type {
  PayswapUnverifiedContractPolicy,
  PayswapContractArgConstraint,
  PayswapContractWriteRule,
  PayswapContractWritePolicy,
} from "./contract-adapter-write-policy-types.js";
import type {
  PayswapUnverifiedContractPolicy,
  PayswapContractWriteRule,
  PayswapContractWritePolicy,
} from "./contract-adapter-write-policy-types.js";

export type PayswapContractWritePolicyRefusalCode =
  | "unverified_contract_refused"
  | "unverified_contract_write_refused"
  | "not_a_write_function"
  | "write_function_not_enabled"
  | "unlimited_erc20_approval_refused"
  | "unlimited_nft_approval_refused"
  | "token_not_allowlisted"
  | "exceeds_per_call_limit"
  | "exceeds_daily_limit"
  | "exceeds_max_slippage"
  | "argument_constraint_violated"
  | "invalid_amount";

export type PayswapContractWritePolicyDecision =
  | { readonly kind: "allowed"; readonly rule: PayswapContractWriteRule }
  | {
      readonly kind: "refused";
      readonly code: PayswapContractWritePolicyRefusalCode;
      readonly message: string;
    };

export function evaluateUnverifiedReadPolicy(input: {
  readonly abiVerified: boolean;
  readonly unverifiedPolicy: PayswapUnverifiedContractPolicy;
}): { readonly kind: "allowed" } | { readonly kind: "refused"; readonly code: "unverified_contract_refused"; readonly message: string } {
  if (!input.abiVerified && input.unverifiedPolicy === "refuse_all") {
    return {
      kind: "refused",
      code: "unverified_contract_refused",
      message: "unverified contract is refused by policy",
    };
  }
  return { kind: "allowed" };
}

export function evaluateContractWritePolicy(input: {
  readonly encodedCall: PayswapHostEncodedCall;
  readonly abiFunction: AbiFunction;
  readonly abiVerified: boolean;
  readonly policy: PayswapContractWritePolicy;
  readonly contractId?: string;
  readonly requestedAmountBaseUnits?: string;
  readonly dailySpentBaseUnits?: string;
  readonly tokenAsset?: string;
  readonly slippageBps?: number;
}): PayswapContractWritePolicyDecision {
  const { encodedCall, abiFunction, abiVerified, policy } = input;

  if (encodedCall.stateMutability === "view" || encodedCall.stateMutability === "pure") {
    return {
      kind: "refused",
      code: "not_a_write_function",
      message: `function "${encodedCall.functionName}" is read-only`,
    };
  }

  if (!abiVerified) {
    return {
      kind: "refused",
      code:
        policy.unverifiedPolicy === "refuse_all"
          ? "unverified_contract_refused"
          : "unverified_contract_write_refused",
      message: "writes are unconditionally refused on unverified contracts",
    };
  }

  // Unconditionally refuse unlimited ERC-20 approvals and NFT approval-for-all.
  const fnLower = encodedCall.functionName.toLowerCase();
  if ((fnLower === "approve" || fnLower === "increaseallowance") && encodedCall.normalizedArgs.length >= 2) {
    const rawAmt = encodedCall.normalizedArgs[1];
    if (typeof rawAmt === "string" && /^[0-9]+$/.test(rawAmt)) {
      if (BigInt(rawAmt) >= UNLIMITED_APPROVAL_THRESHOLD) {
        return {
          kind: "refused",
          code: "unlimited_erc20_approval_refused",
          message: "unlimited ERC-20 token approvals are unconditionally refused",
        };
      }
    }
  }
  if (fnLower === "setapprovalforall" && encodedCall.normalizedArgs.length >= 2) {
    if (encodedCall.normalizedArgs[1] === true) {
      return {
        kind: "refused",
        code: "unlimited_nft_approval_refused",
        message: "setApprovalForAll(..., true) is unconditionally refused",
      };
    }
  }

  const rulesUseContractId = policy.rules.some(
    (r) => typeof r.contractId === "string" && r.contractId.length > 0,
  );
  const effectiveContractId = input.contractId?.trim();
  if (rulesUseContractId && !effectiveContractId) {
    return {
      kind: "refused",
      code: "write_function_not_enabled",
      message: `write function "${encodedCall.functionName}" (${encodedCall.selector}) requires an explicit contractId`,
    };
  }
  const rule = policy.rules.find((r) => {
    const selectorMatch =
      r.selector.toLowerCase() === encodedCall.selector.toLowerCase() &&
      r.functionName === encodedCall.functionName;
    if (!selectorMatch) return false;
    if (effectiveContractId !== undefined || rulesUseContractId) {
      return r.contractId === effectiveContractId;
    }
    return true;
  });
  if (!rule || !rule.enabled) {
    return {
      kind: "refused",
      code: "write_function_not_enabled",
      message: `write function "${encodedCall.functionName}" (${encodedCall.selector}) is not enabled by the user`,
    };
  }

  // Token allowlist check
  if (input.tokenAsset !== undefined) {
    const allowedSet = new Set(rule.allowedTokens ?? policy.allowedTokens);
    if (!allowedSet.has(input.tokenAsset)) {
      return {
        kind: "refused",
        code: "token_not_allowlisted",
        message: `token "${input.tokenAsset}" is not in the allowlist for "${encodedCall.functionName}"`,
      };
    }
  }

  // Per-call and daily spending limits (fail closed when rule caps spending and amount is missing)
  if (input.requestedAmountBaseUnits === undefined) {
    if (rule.maxAmountBaseUnits !== undefined) {
      return {
        kind: "refused",
        code: "invalid_amount",
        message: `amountBaseUnits is required to enforce spending limits on "${encodedCall.functionName}"`,
      };
    }
  } else {
    if (!/^[0-9]{1,78}$/.test(input.requestedAmountBaseUnits)) {
      return {
        kind: "refused",
        code: "invalid_amount",
        message: "requestedAmountBaseUnits must be a non-negative integer string",
      };
    }
    const rawSpentToday = input.dailySpentBaseUnits ?? "0";
    if (!/^[0-9]{1,78}$/.test(rawSpentToday)) {
      return {
        kind: "refused",
        code: "invalid_amount",
        message: "dailySpentBaseUnits must be a non-negative integer string",
      };
    }
    const requested = BigInt(input.requestedAmountBaseUnits);
    const perCallMax = BigInt(rule.maxAmountBaseUnits);
    if (requested > perCallMax) {
      return {
        kind: "refused",
        code: "exceeds_per_call_limit",
        message: `amount ${requested.toString()} exceeds per-call limit ${perCallMax.toString()}`,
      };
    }
    const spentToday = BigInt(rawSpentToday);
    const dailyMax = BigInt(rule.dailyMaxAmountBaseUnits);
    if (spentToday + requested > dailyMax) {
      return {
        kind: "refused",
        code: "exceeds_daily_limit",
        message: `cumulative daily amount ${(spentToday + requested).toString()} exceeds daily limit ${dailyMax.toString()}`,
      };
    }
  }

  // Slippage check
  if (input.slippageBps !== undefined && rule.maxSlippageBps !== undefined) {
    if (input.slippageBps > rule.maxSlippageBps) {
      return {
        kind: "refused",
        code: "exceeds_max_slippage",
        message: `slippage ${input.slippageBps} bps exceeds max ${rule.maxSlippageBps} bps`,
      };
    }
  }

  // Named argument constraints (e.g. recipient === ownAddress)
  if (rule.argumentConstraints && rule.argumentConstraints.length > 0) {
    const normalizedOwn = isAddress(policy.ownAddress)
      ? getAddress(policy.ownAddress).toLowerCase()
      : policy.ownAddress.toLowerCase();

    for (const constraint of rule.argumentConstraints) {
      const idx = abiFunction.inputs.findIndex((p) => p.name === constraint.paramName);
      if (idx < 0 || idx >= encodedCall.normalizedArgs.length) {
        return {
          kind: "refused",
          code: "argument_constraint_violated",
          message: `constrained parameter "${constraint.paramName}" not found on "${encodedCall.functionName}"`,
        };
      }
      const actual = encodedCall.normalizedArgs[idx];
      if (typeof actual !== "string") {
        return {
          kind: "refused",
          code: "argument_constraint_violated",
          message: `parameter "${constraint.paramName}" must be a string to match constraint`,
        };
      }
      if (constraint.kind === "must_equal_own_address") {
        if (actual.toLowerCase() !== normalizedOwn) {
          return {
            kind: "refused",
            code: "argument_constraint_violated",
            message: `parameter "${constraint.paramName}" must equal own address ${policy.ownAddress}`,
          };
        }
      } else if (constraint.kind === "allowlist") {
        const allowed = new Set(constraint.values.map((v) => v.toLowerCase()));
        if (!allowed.has(actual.toLowerCase())) {
          return {
            kind: "refused",
            code: "argument_constraint_violated",
            message: `parameter "${constraint.paramName}" value "${actual}" is not allowlisted`,
          };
        }
      }
    }
  }

  return { kind: "allowed", rule };
}
