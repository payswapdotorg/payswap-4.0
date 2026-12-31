/**
 * PaySwap P8 — Browser-safe validation helpers for the Settings
 * "Create from contract address" authoring flow.
 *
 * Pure & total: zero Node imports, zero I/O.
 */

import type { PayswapContractWriteRuleDraftInput } from "@zcode/shared/payswap";

const EVM_HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,77}$/;
const UNLIMITED_APPROVAL_THRESHOLD = 1n << 255n;

export interface ContractWriteRuleValidationError {
  readonly code: "unlimited_approval_forbidden" | "invalid_write_policy";
  readonly functionName: string;
  readonly message: string;
}

export function isPlausibleEvmAddress(raw: string): boolean {
  return EVM_HEX_ADDRESS_RE.test(raw.trim());
}

/**
 * Checks whether a single write rule violates unlimited-approval refusal or basic limit invariants.
 * Host IPC enforces the same rules authoritatively before exporting.
 */
export function validateContractWriteRuleClient(
  rule: PayswapContractWriteRuleDraftInput,
  ownAddress?: string,
): ContractWriteRuleValidationError | null {
  const fnLower = rule.functionName.trim().toLowerCase();
  if (fnLower === "setapprovalforall") {
    return {
      code: "unlimited_approval_forbidden",
      functionName: rule.functionName,
      message: "Unlimited NFT setApprovalForAll is forbidden in PaySwap adapters.",
    };
  }

  const maxStr = rule.maxAmountBaseUnits.trim();
  const dailyStr = rule.dailyMaxAmountBaseUnits.trim();
  if (
    (fnLower === "approve" || fnLower === "increaseallowance") &&
    (maxStr.toUpperCase() === "MAX_UINT256" || dailyStr.toUpperCase() === "MAX_UINT256")
  ) {
    return {
      code: "unlimited_approval_forbidden",
      functionName: rule.functionName,
      message: `Unlimited approval on "${rule.functionName}" is forbidden. Enter a bounded base-unit cap.`,
    };
  }

  if (!POSITIVE_INT_RE.test(maxStr) || !POSITIVE_INT_RE.test(dailyStr)) {
    return {
      code: "invalid_write_policy",
      functionName: rule.functionName,
      message: `"${rule.functionName}" requires positive integer per-call and daily base-unit limits.`,
    };
  }

  const maxVal = BigInt(maxStr);
  const dailyVal = BigInt(dailyStr);
  if (
    (fnLower === "approve" || fnLower === "increaseallowance") &&
    (maxVal >= UNLIMITED_APPROVAL_THRESHOLD || dailyVal >= UNLIMITED_APPROVAL_THRESHOLD)
  ) {
    return {
      code: "unlimited_approval_forbidden",
      functionName: rule.functionName,
      message: `Approval cap on "${rule.functionName}" is >= 2^255 (unlimited approval is forbidden).`,
    };
  }

  if (dailyVal < maxVal) {
    return {
      code: "invalid_write_policy",
      functionName: rule.functionName,
      message: `Daily limit for "${rule.functionName}" must be greater than or equal to per-call limit.`,
    };
  }

  if (rule.maxSlippageBps !== undefined) {
    if (
      !Number.isInteger(rule.maxSlippageBps) ||
      rule.maxSlippageBps < 1 ||
      rule.maxSlippageBps > 5000
    ) {
      return {
        code: "invalid_write_policy",
        functionName: rule.functionName,
        message: `Max slippage for "${rule.functionName}" must be between 1 and 5000 bps.`,
      };
    }
  }

  if (rule.recipientMustBeOwnAddress && (!ownAddress || !isPlausibleEvmAddress(ownAddress))) {
    return {
      code: "invalid_write_policy",
      functionName: rule.functionName,
      message: `"${rule.functionName}" restricts recipient to your own address; enter a valid 0x own address.`,
    };
  }

  return null;
}

export function slugifyContractIdentifier(name: string | undefined, fallbackAddress: string): string {
  const base = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  if (base.length >= 2) return base;
  return `contract-${fallbackAddress.slice(2, 10).toLowerCase()}`;
}
