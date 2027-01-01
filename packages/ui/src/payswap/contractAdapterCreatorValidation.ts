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

const PRIVY_APP_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const PRIVY_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function validatePrivyCredentialsClient(input: {
  readonly appId: string;
  readonly appSecret: string;
  readonly authPrivateKey: string;
}): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const appId = input.appId.trim();
  if (!PRIVY_APP_ID_RE.test(appId)) {
    return {
      ok: false,
      message: "Enter a valid Privy App ID (letters, numbers, hyphens, or underscores).",
    };
  }
  const appSecret = input.appSecret.trim();
  if (appSecret.length < 8 || /\s/.test(appSecret)) {
    return {
      ok: false,
      message: "Enter a valid Privy App Secret (at least 8 characters with no spaces).",
    };
  }
  const rawKey = input.authPrivateKey.trim();
  let b64 = rawKey;
  if (b64.startsWith("wallet-auth:")) {
    b64 = b64.slice("wallet-auth:".length).trim().replace(/\s+/g, "");
  } else if (b64.includes("-----BEGIN PRIVATE KEY-----")) {
    b64 = b64
      .replace(/-----BEGIN PRIVATE KEY-----/g, "")
      .replace(/-----END PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
  } else {
    b64 = b64.replace(/\s+/g, "");
  }
  if (b64.length < 32 || !PRIVY_BASE64_RE.test(b64)) {
    return {
      ok: false,
      message:
        "Enter a valid P-256 authorization private key (wallet-auth:... or PEM/base64 PKCS#8).",
    };
  }
  return { ok: true };
}
