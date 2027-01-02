/**
 * PaySwap P8 — Privy server wallet types, policy translator & secret-redaction helpers.
 *
 * Pure leaf module (zero Node I/O, browser-safe) shared between shared IPC types,
 * services Privy REST client / coordinator, desktop main IPC, and Settings UI.
 *
 * Security invariants:
 * - Base Sepolia (eip155:84532 / chain 84532) ONLY — never mainnet.
 * - Live sending is gated behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1 (off by default).
 * - Translated Privy policies are default-deny, chain-84532-only, contract+function+arg
 *   allowlisted, per-tx and 24h cumulative capped, with explicit DENY for key export.
 * - Secrets (App Secret, P-256 authorization private key) are NEVER included in status
 *   objects, config files, logs, or error messages.
 */

import { getAddress, isAddress, type Abi, type AbiFunction } from "viem";
import type {
  PayswapContractWritePolicy,
  PayswapContractWriteRule,
} from "./contract-adapter-write-policy-types.js";

export const PAYSWAP_PRIVY_LIVE_WRITES_ENV =
  "PAYSWAP_ENABLE_PRIVY_LIVE_WRITES" as const;

export const PAYSWAP_PRIVY_CHAIN_ID = "eip155:84532" as const;
export const PAYSWAP_PRIVY_CHAIN_ID_NUM = 84532 as const;

export const PAYSWAP_PRIVY_API_BASE_URL = "https://api.privy.io/v1" as const;

/** Custodian named-pipe slots (validated by PayswapCustodianSvc IsValidCustodianSlot). */
export const PAYSWAP_PRIVY_APP_SECRET_SLOT =
  "privy:contract-adapter:app-secret" as const;
export const PAYSWAP_PRIVY_AUTH_KEY_SLOT =
  "privy:contract-adapter:auth-private-key" as const;

export type PayswapPrivyErrorCode =
  | "invalid_input"
  | "invalid_auth_key"
  | "invalid_credentials"
  | "forbidden"
  | "rate_limited"
  | "server_error"
  | "network_error"
  | "custodian_unavailable"
  | "unsupported_chain"
  | "policy_translation_refused"
  | "policy_violation"
  | "live_writes_disabled"
  | "approval_required"
  | "approval_mismatch"
  | "exceeds_daily_limit"
  | "duplicate_idempotency_key"
  | "tx_status_unknown";

/** Non-secret Privy wallet configuration status safe to return to the renderer. */
export interface PayswapPrivyConfigStatus {
  readonly configured: boolean;
  readonly appId?: string;
  readonly appSecretStored: boolean;
  readonly authKeyStored: boolean;
  readonly walletId?: string;
  readonly walletAddress?: string;
  readonly policyId?: string;
  readonly chainId: typeof PAYSWAP_PRIVY_CHAIN_ID;
  readonly liveWritesEnabled: boolean;
  readonly custodianAvailable: boolean;
  readonly accountModel?: "payswap_managed" | "bring_your_own";
  readonly managedAppConfigured?: boolean;
  readonly managedEmail?: string;
  readonly lastCheckedAt?: string;
}

export interface PayswapPrivyCredentialsInput {
  readonly appId: string;
  readonly appSecret: string;
  readonly authPrivateKey: string;
}

export interface PayswapPrivyCredentialValidationResult {
  readonly ok: boolean;
  readonly code?: "invalid_input" | "invalid_auth_key";
  readonly message?: string;
  readonly normalizedAppId?: string;
}

const APP_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Strips the optional `wallet-auth:` prefix or PEM headers from a Privy P-256
 * authorization private key and returns the bare base64 PKCS8 body, or null if invalid.
 */
export function extractPrivyAuthKeyBase64(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("wallet-auth:")) {
    const body = trimmed.slice("wallet-auth:".length).trim().replace(/\s+/g, "");
    return body.length >= 32 && BASE64_RE.test(body) ? body : null;
  }
  if (trimmed.includes("-----BEGIN PRIVATE KEY-----")) {
    const body = trimmed
      .replace(/-----BEGIN PRIVATE KEY-----/g, "")
      .replace(/-----END PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
    return body.length >= 32 && BASE64_RE.test(body) ? body : null;
  }
  const compact = trimmed.replace(/\s+/g, "");
  return compact.length >= 32 && BASE64_RE.test(compact) ? compact : null;
}

/**
 * Validates Privy credential inputs before sending over IPC or to Privy.
 * Never echoes any secret value in error messages.
 */
export function validatePrivyCredentialsInput(
  input: PayswapPrivyCredentialsInput,
): PayswapPrivyCredentialValidationResult {
  const appId = typeof input.appId === "string" ? input.appId.trim() : "";
  if (!APP_ID_RE.test(appId)) {
    return {
      ok: false,
      code: "invalid_input",
      message: "Enter a valid Privy App ID (letters, numbers, hyphens, or underscores).",
    };
  }
  const appSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
  if (appSecret.length < 8 || /\s/.test(appSecret)) {
    return {
      ok: false,
      code: "invalid_input",
      message: "Enter a valid Privy App Secret (at least 8 characters with no spaces).",
    };
  }
  const authKey =
    typeof input.authPrivateKey === "string" ? input.authPrivateKey.trim() : "";
  if (extractPrivyAuthKeyBase64(authKey) === null) {
    return {
      ok: false,
      code: "invalid_auth_key",
      message:
        "Enter a valid P-256 authorization private key (wallet-auth:... or PEM/base64 PKCS#8).",
    };
  }
  return { ok: true, normalizedAppId: appId };
}

/**
 * Scrubs any Privy secrets, Basic auth headers, wallet-auth tokens, or PEM key blocks
 * from error messages or diagnostic strings.
 */
export function redactPrivySecrets(
  text: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  let out = text;
  for (const s of secrets) {
    if (typeof s === "string") {
      const trimmed = s.trim();
      if (trimmed.length >= 6) {
        out = out.split(trimmed).join("[REDACTED]");
      }
      const b64 = extractPrivyAuthKeyBase64(trimmed);
      if (b64 && b64.length >= 16) {
        out = out.split(b64).join("[REDACTED]");
      }
    }
  }
  out = out.replace(/wallet-auth:[A-Za-z0-9+/=_-]+/g, "wallet-auth:[REDACTED]");
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]");
  out = out.replace(/privy-authorization-signature["':\s]+[A-Za-z0-9+/=]+/gi, "privy-authorization-signature: [REDACTED]");
  return out;
}

// ---------------------------------------------------------------------------
// Privy Policy v1.0 Schema & Signed WritePolicy -> Privy Policy Translator
// ---------------------------------------------------------------------------

export type PayswapPrivyPolicyOperator = "eq" | "in" | "lte" | "lt" | "gte" | "gt";

export interface PayswapPrivyPolicyCondition {
  readonly field_source: "ethereum_transaction" | "ethereum_calldata" | "reference";
  readonly field: string;
  readonly operator: PayswapPrivyPolicyOperator;
  readonly value: string | readonly string[];
  readonly abi?: readonly AbiFunction[];
}

export interface PayswapPrivyPolicyRule {
  readonly name: string;
  readonly method:
    | "eth_sendTransaction"
    | "exportPrivateKey"
    | "eth_sign"
    | "eth_signTransaction"
    | "eth_signTypedData_v4";
  readonly conditions: readonly PayswapPrivyPolicyCondition[];
  readonly action: "ALLOW" | "DENY";
}

export interface PayswapPrivyPolicyDocument {
  readonly version: "1.0";
  readonly name: string;
  readonly chain_type: "ethereum";
  readonly rules: readonly PayswapPrivyPolicyRule[];
}

export interface PayswapPrivyAggregationSpec {
  readonly placeholderKey: string;
  readonly name: string;
  readonly method: "eth_sendTransaction";
  readonly window: {
    readonly type: "rolling";
    readonly duration: "24h";
  };
  readonly metric: {
    readonly type: "sum";
    readonly field_source: "ethereum_transaction" | "ethereum_calldata";
    readonly field: string;
    readonly abi?: readonly AbiFunction[];
  };
  readonly conditions: readonly PayswapPrivyPolicyCondition[];
  readonly dailyMaxAmountBaseUnits: string;
}

export type PayswapPrivyPolicyTranslationResult =
  | {
      readonly ok: true;
      readonly policy: PayswapPrivyPolicyDocument;
      readonly aggregations: readonly PayswapPrivyAggregationSpec[];
    }
  | {
      readonly ok: false;
      readonly code: "unsupported_chain" | "policy_translation_refused";
      readonly message: string;
    };

const POSITIVE_UINT_RE = /^[1-9][0-9]{0,77}$/;
const UNLIMITED_THRESHOLD = 1n << 255n;
const AMOUNT_PARAM_RE =
  /^(amount|_amount|value|_value|amountin|amount_in|amountout|amount_out|wad|assets|shares)$/i;

function findAbiFunction(abi: Abi, rule: PayswapContractWriteRule): AbiFunction | null {
  const fnNameLower = rule.functionName.trim().toLowerCase();
  for (const item of abi) {
    if (item.type === "function" && item.name.toLowerCase() === fnNameLower) {
      return item;
    }
  }
  return null;
}

function findAmountInputName(fn: AbiFunction): string | null {
  const uintInputs = fn.inputs.filter(
    (inp) => typeof inp.type === "string" && /^uint(8|16|32|64|96|128|160|256)?$/.test(inp.type) && typeof inp.name === "string" && inp.name.length > 0,
  );
  const named = uintInputs.find((inp) => AMOUNT_PARAM_RE.test(inp.name!));
  if (named?.name) return named.name;
  if (uintInputs.length === 1 && uintInputs[0]?.name) return uintInputs[0].name;
  return null;
}

/**
 * Translates a PaySwap signed `PayswapContractWritePolicy` into a Privy Policy v1.0
 * document and its 24h cumulative spending aggregation specs.
 *
 * Enforces:
 * - Base Sepolia (eip155:84532) ONLY
 * - Default-deny (only explicitly enabled, signed rules become ALLOW rules)
 * - Explicit DENY for key export (`exportPrivateKey`) and raw blind signing
 * - Allowlisted contract address + function ABI + argument constraints (recipients / ownAddress)
 * - Per-transaction amount cap + 24h rolling cumulative daily cap via Privy aggregations
 * - Unconditionally refuses `setApprovalForAll`, unlimited approvals, and unverified contracts
 */
export function translateWritePolicyToPrivyPolicy(input: {
  readonly policyName: string;
  readonly chainId: string;
  readonly contractAddress: string;
  readonly abi: Abi;
  readonly writePolicy: PayswapContractWritePolicy;
  readonly abiVerified?: boolean;
  readonly aggregationIdsByPlaceholder?: Readonly<Record<string, string>>;
}): PayswapPrivyPolicyTranslationResult {
  if (input.chainId !== PAYSWAP_PRIVY_CHAIN_ID) {
    return {
      ok: false,
      code: "unsupported_chain",
      message: `Privy wallet policies are restricted to Base Sepolia (${PAYSWAP_PRIVY_CHAIN_ID}); got ${input.chainId}`,
    };
  }
  if (input.abiVerified === false) {
    return {
      ok: false,
      code: "policy_translation_refused",
      message: "Refused to create Privy write policy for an unverified contract.",
    };
  }
  if (!isAddress(input.contractAddress)) {
    return {
      ok: false,
      code: "policy_translation_refused",
      message: "Contract address must be a valid EVM address.",
    };
  }
  if (!isAddress(input.writePolicy.ownAddress)) {
    return {
      ok: false,
      code: "policy_translation_refused",
      message: "writePolicy.ownAddress must be a valid EVM address.",
    };
  }

  const checksumContract = getAddress(input.contractAddress);
  const checksumOwn = getAddress(input.writePolicy.ownAddress);
  const enabledRules = input.writePolicy.rules.filter((r) => r.enabled);
  if (enabledRules.length === 0) {
    return {
      ok: false,
      code: "policy_translation_refused",
      message: "Cannot create a Privy write policy with zero enabled write rules.",
    };
  }

  const privyRules: PayswapPrivyPolicyRule[] = [
    Object.freeze({
      name: "Deny private key export",
      method: "exportPrivateKey",
      conditions: Object.freeze([]),
      action: "DENY",
    }),
    Object.freeze({
      name: "Deny raw eth_sign",
      method: "eth_sign",
      conditions: Object.freeze([]),
      action: "DENY",
    }),
    Object.freeze({
      name: "Deny unsigned raw eth_signTransaction",
      method: "eth_signTransaction",
      conditions: Object.freeze([]),
      action: "DENY",
    }),
  ];

  const aggregations: PayswapPrivyAggregationSpec[] = [];

  for (const rule of enabledRules) {
    const fnLower = rule.functionName.trim().toLowerCase();
    if (fnLower === "setapprovalforall") {
      return {
        ok: false,
        code: "policy_translation_refused",
        message: "setApprovalForAll is unconditionally forbidden in Privy wallet policies.",
      };
    }

    if (
      !POSITIVE_UINT_RE.test(rule.maxAmountBaseUnits) ||
      !POSITIVE_UINT_RE.test(rule.dailyMaxAmountBaseUnits)
    ) {
      return {
        ok: false,
        code: "policy_translation_refused",
        message: `Rule "${rule.functionName}" has invalid amount limits.`,
      };
    }
    const maxTx = BigInt(rule.maxAmountBaseUnits);
    const maxDaily = BigInt(rule.dailyMaxAmountBaseUnits);
    if (maxTx >= UNLIMITED_THRESHOLD || maxDaily >= UNLIMITED_THRESHOLD) {
      return {
        ok: false,
        code: "policy_translation_refused",
        message: `Rule "${rule.functionName}" exceeds maximum safe cap (unlimited approvals are forbidden).`,
      };
    }
    if (maxDaily < maxTx) {
      return {
        ok: false,
        code: "policy_translation_refused",
        message: `Rule "${rule.functionName}" daily limit cannot be lower than its per-transaction limit.`,
      };
    }

    const abiFn = findAbiFunction(input.abi, rule);
    if (!abiFn) {
      return {
        ok: false,
        code: "policy_translation_refused",
        message: `Function "${rule.functionName}" not found in contract ABI.`,
      };
    }

    const baseConditions: PayswapPrivyPolicyCondition[] = [
      Object.freeze({
        field_source: "ethereum_transaction",
        field: "chain_id",
        operator: "eq",
        value: String(PAYSWAP_PRIVY_CHAIN_ID_NUM),
      }),
      Object.freeze({
        field_source: "ethereum_transaction",
        field: "to",
        operator: "eq",
        value: checksumContract,
      }),
      Object.freeze({
        field_source: "ethereum_calldata",
        field: "function_name",
        operator: "eq",
        value: abiFn.name,
        abi: Object.freeze([abiFn]),
      }),
    ];

    const conditions: PayswapPrivyPolicyCondition[] = [...baseConditions];

    // Per-transaction amount limit
    const amountParam = findAmountInputName(abiFn);
    if (amountParam) {
      conditions.push(
        Object.freeze({
          field_source: "ethereum_calldata",
          field: `${abiFn.name}.${amountParam}`,
          operator: "lte",
          value: rule.maxAmountBaseUnits,
          abi: Object.freeze([abiFn]),
        }),
      );
    } else {
      conditions.push(
        Object.freeze({
          field_source: "ethereum_transaction",
          field: "value",
          operator: "lte",
          value: rule.maxAmountBaseUnits,
        }),
      );
    }

    // Argument constraints (e.g. allowlisted recipients or must_equal_own_address)
    for (const constraint of rule.argumentConstraints ?? []) {
      const paramExists = abiFn.inputs.some((inp) => inp.name === constraint.paramName);
      if (!paramExists) {
        return {
          ok: false,
          code: "policy_translation_refused",
          message: `Constraint parameter "${constraint.paramName}" not found on "${abiFn.name}".`,
        };
      }
      if (constraint.kind === "must_equal_own_address") {
        conditions.push(
          Object.freeze({
            field_source: "ethereum_calldata",
            field: `${abiFn.name}.${constraint.paramName}`,
            operator: "eq",
            value: checksumOwn,
            abi: Object.freeze([abiFn]),
          }),
        );
      } else if (constraint.kind === "allowlist") {
        if (constraint.values.length === 0) {
          return {
            ok: false,
            code: "policy_translation_refused",
            message: `Allowlist constraint on "${abiFn.name}.${constraint.paramName}" cannot be empty.`,
          };
        }
        const normalizedValues = constraint.values.map((v) =>
          isAddress(v) ? getAddress(v) : v,
        );
        conditions.push(
          Object.freeze({
            field_source: "ethereum_calldata",
            field: `${abiFn.name}.${constraint.paramName}`,
            operator: "in",
            value: Object.freeze(normalizedValues),
            abi: Object.freeze([abiFn]),
          }),
        );
      }
    }

    // Cumulative 24h daily limit via Privy aggregation reference
    const placeholderKey = `daily_${checksumContract.slice(2, 10).toLowerCase()}_${abiFn.name.toLowerCase()}`;
    const resolvedAggId =
      input.aggregationIdsByPlaceholder?.[placeholderKey] ?? placeholderKey;

    aggregations.push(
      Object.freeze({
        placeholderKey,
        name: `PaySwap 24h cap: ${abiFn.name} on ${checksumContract.slice(0, 10)}`,
        method: "eth_sendTransaction",
        window: Object.freeze({ type: "rolling", duration: "24h" }),
        metric: amountParam
          ? Object.freeze({
              type: "sum",
              field_source: "ethereum_calldata",
              field: `${abiFn.name}.${amountParam}`,
              abi: Object.freeze([abiFn]),
            })
          : Object.freeze({
              type: "sum",
              field_source: "ethereum_transaction",
              field: "value",
            }),
        conditions: Object.freeze(baseConditions),
        dailyMaxAmountBaseUnits: rule.dailyMaxAmountBaseUnits,
      }),
    );

    conditions.push(
      Object.freeze({
        field_source: "reference",
        field: `aggregation.${resolvedAggId}`,
        operator: "lte",
        value: rule.dailyMaxAmountBaseUnits,
      }),
    );

    privyRules.push(
      Object.freeze({
        name: `Allow ${abiFn.name} on ${checksumContract} (Base Sepolia)`,
        method: "eth_sendTransaction",
        conditions: Object.freeze(conditions),
        action: "ALLOW",
      }),
    );
  }

  return {
    ok: true,
    policy: Object.freeze({
      version: "1.0",
      name: input.policyName.trim() || `PaySwap Base Sepolia (${checksumContract.slice(0, 10)})`,
      chain_type: "ethereum",
      rules: Object.freeze(privyRules),
    }),
    aggregations: Object.freeze(aggregations),
  };
}
