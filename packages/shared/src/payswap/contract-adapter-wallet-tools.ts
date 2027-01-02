/**
 * PaySwap P8 — Conversational New Task wallet tools & dual Privy account-model contract.
 *
 * Pure browser-safe leaf module (zero Node I/O).
 * Defines:
 * - Account models: "payswap_managed" (default email-OTP user-owned embedded wallet,
 *   configured via non-secret PAYSWAP_PRIVY_PUBLIC_APP_ID, empty by default) and
 *   "bring_your_own" (merchant's own Privy app stored in PayswapCustodianSvc).
 * - Reviewed Base Sepolia token catalogue (native ETH + USDC).
 * - EIP-681 payment request URI + QR payload builder.
 * - Closed-set New Task model-facing wallet tool contracts (5 operations).
 * - Secret-material leak assertion helper for transcripts & tool payloads.
 */

import { getAddress, isAddress } from "viem";
import {
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_CHAIN_ID_NUM,
  type PayswapPrivyErrorCode,
} from "./contract-adapter-privy.js";

/** Non-secret operator config for the PaySwap-run Privy app. Empty by default. */
export const PAYSWAP_PRIVY_PUBLIC_APP_ID_ENV =
  "PAYSWAP_PRIVY_PUBLIC_APP_ID" as const;

export type PayswapPrivyAccountModel = "payswap_managed" | "bring_your_own";

export interface PayswapReviewedTokenInfo {
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
  readonly isNative: boolean;
  readonly contractAddress?: string;
  readonly caip19: string;
}

export const PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS =
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;

export const PAYSWAP_BASE_SEPOLIA_TOKENS: readonly PayswapReviewedTokenInfo[] =
  Object.freeze([
    Object.freeze({
      symbol: "ETH",
      name: "Ether (Base Sepolia)",
      decimals: 18,
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      isNative: true,
      caip19: "eip155:84532/slip44:60",
    }),
    Object.freeze({
      symbol: "USDC",
      name: "USD Coin (Base Sepolia)",
      decimals: 6,
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      isNative: false,
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      caip19: `eip155:84532/erc20:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}`,
    }),
  ]);

export function findBaseSepoliaToken(symbolOrAddress: string): PayswapReviewedTokenInfo | null {
  const q = symbolOrAddress.trim().toLowerCase();
  for (const tok of PAYSWAP_BASE_SEPOLIA_TOKENS) {
    if (tok.symbol.toLowerCase() === q) return tok;
    if (tok.contractAddress && tok.contractAddress.toLowerCase() === q) return tok;
  }
  return null;
}

/**
 * Formats integer base units into a clean plain-language decimal string (e.g. "25.5 USDC").
 */
export function formatTokenBaseUnits(baseUnits: string | bigint, decimals: number): string {
  const raw = typeof baseUnits === "bigint" ? baseUnits : BigInt(baseUnits);
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  if (decimals <= 0) return (neg ? "-" : "") + abs.toString();
  const factor = 10n ** BigInt(decimals);
  const whole = abs / factor;
  const frac = abs % factor;
  if (frac === 0n) return `${neg ? "-" : ""}${whole.toString()}`;
  const fracPadded = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  const trimmed = fracPadded.slice(0, Math.min(fracPadded.length, 6));
  return `${neg ? "-" : ""}${whole.toString()}.${trimmed}`;
}

/**
 * Parses a decimal token amount (e.g. "12.5") into exact integer base units.
 */
export function parseTokenDecimalToBaseUnits(amount: string, decimals: number): string | null {
  const trimmed = amount.trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(trimmed)) return null;
  const [wholePart, fracPart = ""] = trimmed.split(".");
  if (fracPart.length > decimals) return null;
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const combined = BigInt((wholePart ?? "0") + paddedFrac);
  if (combined <= 0n) return null;
  return combined.toString();
}

export interface PayswapEip681PaymentRequest {
  readonly requestId: string;
  readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
  readonly recipientAddress: string;
  readonly tokenSymbol: string;
  readonly tokenAddress?: string;
  readonly amountDisplay: string;
  readonly amountBaseUnits: string;
  readonly eip681Uri: string;
  readonly qrPayload: string;
  readonly plainText: string;
  readonly memo?: string;
  readonly createdAtIso: string;
}

/**
 * Builds an EIP-681 payment request URI, QR-ready payload, and plain-language share text
 * for Base Sepolia (chain 84532).
 */
export function buildEip681PaymentRequest(input: {
  readonly requestId: string;
  readonly recipientAddress: string;
  readonly tokenSymbol: string;
  readonly amountDecimal: string;
  readonly memo?: string;
  readonly nowIso?: string;
}):
  | { readonly ok: true; readonly request: PayswapEip681PaymentRequest }
  | { readonly ok: false; readonly message: string } {
  if (!isAddress(input.recipientAddress)) {
    return { ok: false, message: "Merchant wallet address must be a valid EVM address." };
  }
  const token = findBaseSepoliaToken(input.tokenSymbol);
  if (!token) {
    return {
      ok: false,
      message: `Unsupported token "${input.tokenSymbol}". Reviewed Base Sepolia tokens: ${PAYSWAP_BASE_SEPOLIA_TOKENS.map((t) => t.symbol).join(", ")}.`,
    };
  }
  const baseUnits = parseTokenDecimalToBaseUnits(input.amountDecimal, token.decimals);
  if (!baseUnits) {
    return {
      ok: false,
      message: `Enter a positive ${token.symbol} amount with at most ${token.decimals} decimal places.`,
    };
  }

  const recipient = getAddress(input.recipientAddress);
  const amountDisplay = `${formatTokenBaseUnits(baseUnits, token.decimals)} ${token.symbol}`;
  const eip681Uri = token.isNative
    ? `ethereum:${recipient}@${PAYSWAP_PRIVY_CHAIN_ID_NUM}?value=${baseUnits}`
    : `ethereum:${getAddress(token.contractAddress!)}@${PAYSWAP_PRIVY_CHAIN_ID_NUM}/transfer?address=${recipient}&uint256=${baseUnits}`;

  const memoText = input.memo?.trim() ? ` (${input.memo.trim()})` : "";
  const plainText = `Please send ${amountDisplay} on Base Sepolia to ${recipient}${memoText}. Payment link: ${eip681Uri}`;

  return {
    ok: true,
    request: Object.freeze({
      requestId: input.requestId,
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      recipientAddress: recipient,
      tokenSymbol: token.symbol,
      ...(token.contractAddress ? { tokenAddress: getAddress(token.contractAddress) } : {}),
      amountDisplay,
      amountBaseUnits: baseUnits,
      eip681Uri,
      qrPayload: eip681Uri,
      plainText,
      ...(input.memo?.trim() ? { memo: input.memo.trim() } : {}),
      createdAtIso: input.nowIso ?? new Date().toISOString(),
    }),
  };
}

// ---------------------------------------------------------------------------
// Closed-set New Task Model-Facing Wallet Tool Contracts (5 operations)
// ---------------------------------------------------------------------------

export const PAYSWAP_WALLET_TOOL_NAMES = Object.freeze([
  "wallet_status",
  "wallet_balances",
  "wallet_propose_transfer",
  "wallet_create_payment_request",
  "wallet_recent_activity",
] as const);

export type PayswapWalletToolName = (typeof PAYSWAP_WALLET_TOOL_NAMES)[number];

export interface PayswapWalletOnboardingGuidance {
  readonly action: "open_settings_or_secure_card";
  readonly defaultAccountModel: PayswapPrivyAccountModel;
  readonly managedAppConfigured: boolean;
  readonly availableOptions: readonly ("create_wallet_email_otp" | "link_own_privy_app")[];
  readonly userMessage: string;
}

export interface PayswapWalletTokenBalance {
  readonly symbol: string;
  readonly name: string;
  readonly contractAddress?: string;
  readonly amountBaseUnits: string;
  readonly formatted: string;
}

export interface PayswapExpectedPaymentWatch {
  readonly watchId: string;
  readonly requestId: string;
  readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
  readonly recipientAddress: string;
  readonly tokenSymbol: string;
  readonly tokenAddress?: string;
  readonly expectedAmountBaseUnits: string;
  readonly status: "watching" | "paid";
  readonly matchedTxHash?: string;
  readonly createdAtIso: string;
}

export interface PayswapWalletActivityItem {
  readonly id: string;
  readonly summary: string;
  readonly tokenSymbol?: string;
  readonly txHash?: string;
  readonly explorerUrl?: string;
  readonly timestampIso: string;
  readonly direction?: "incoming" | "outgoing" | "event";
}

export type PayswapWalletToolRequest =
  | { readonly tool: "wallet_status" }
  | { readonly tool: "wallet_balances" }
  | {
      readonly tool: "wallet_propose_transfer";
      readonly toAddress: string;
      readonly tokenSymbol: string;
      readonly amountDecimal: string;
      readonly memo?: string;
    }
  | {
      readonly tool: "wallet_create_payment_request";
      readonly tokenSymbol: string;
      readonly amountDecimal: string;
      readonly memo?: string;
    }
  | { readonly tool: "wallet_recent_activity"; readonly limit?: number };

export type PayswapWalletToolResponse =
  | {
      readonly ok: true;
      readonly tool: "wallet_status";
      readonly connected: boolean;
      readonly accountModel?: PayswapPrivyAccountModel;
      readonly walletAddress?: string;
      readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
      readonly liveWritesEnabled: boolean;
      readonly onboarding?: PayswapWalletOnboardingGuidance;
    }
  | {
      readonly ok: true;
      readonly tool: "wallet_balances";
      readonly walletAddress: string;
      readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
      readonly balances: readonly PayswapWalletTokenBalance[];
      readonly summaryText: string;
    }
  | {
      readonly ok: true;
      readonly tool: "wallet_propose_transfer";
      readonly status: "approval_required";
      readonly proposalId: string;
      readonly callDigest: string;
      readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
      readonly fromAddress: string;
      readonly toAddress: string;
      readonly tokenSymbol: string;
      readonly amountDisplay: string;
      readonly amountBaseUnits: string;
      readonly dailySpentBeforeBaseUnits: string;
      readonly dailyMaxAmountBaseUnits: string;
      readonly liveWritesEnabled: boolean;
      readonly summaryText: string;
    }
  | {
      readonly ok: true;
      readonly tool: "wallet_create_payment_request";
      readonly paymentRequest: PayswapEip681PaymentRequest;
      readonly watch: PayswapExpectedPaymentWatch;
    }
  | {
      readonly ok: true;
      readonly tool: "wallet_recent_activity";
      readonly walletAddress: string;
      readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
      readonly items: readonly PayswapWalletActivityItem[];
      readonly summaryText: string;
    }
  | {
      readonly ok: false;
      readonly tool: PayswapWalletToolName;
      readonly code:
        | "disabled"
        | "wallet_not_connected"
        | "invalid_input"
        | "unsupported_token"
        | "policy_refused"
        | "exceeds_daily_limit"
        | "rpc_unavailable"
        | PayswapPrivyErrorCode;
      readonly message: string;
      readonly onboarding?: PayswapWalletOnboardingGuidance;
    };

const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /wallet-auth:[A-Za-z0-9+/=_-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Basics+[A-Za-z0-9+/=]{16,}/i,
  /privy-authorization-signature/i,
  /"appSecret"s*:/i,
  /"authPrivateKey"s*:/i,
];

/**
 * Verifies that a serialized tool input, output, or transcript chunk contains zero
 * credential or private-key material.
 */
export function containsPrivySecretMaterial(
  value: unknown,
  knownSecrets: readonly string[] = [],
): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const re of SECRET_LEAK_PATTERNS) {
    if (re.test(text)) return true;
  }
  for (const s of knownSecrets) {
    const t = s.trim();
    if (t.length >= 6 && text.includes(t)) return true;
  }
  return false;
}
