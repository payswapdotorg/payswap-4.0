/**
 * PaySwap P8 — Adapter binding v1 / v2 schema & canonical digest support.
 *
 * Keeps one signed adapter envelope (definition, binding, release policy, publisher +
 * release Ed25519 signatures, trust anchors). PSP adapters continue using binding v1
 * ({ schemaVersion: 1, providerId }). Blockchain rail adapters carry their reviewed
 * rail profile inside binding v2 ({ schemaVersion: 2, providerId, rail }), covered by
 * the release policy's `bindingDigest`.
 *
 * Pure & total: zero I/O, zero credentials, never throws.
 */

import { payswapCanonicalChainIdSchema } from "./chain.js";
import { payswapMinorUnitExponent } from "./money-units.js";
import { isPayswapExtensionProviderId, type PayswapExtensionProviderId } from "./provider-identity.js";
import { parsePayswapContractProfileBlock, type PayswapContractProfileBlock } from "./contract-adapter-binding.js";

export const PAYSWAP_ADAPTER_BINDING_SCHEMA_VERSIONS = [1, 2] as const;
export type PayswapAdapterBindingSchemaVersion = (typeof PAYSWAP_ADAPTER_BINDING_SCHEMA_VERSIONS)[number];

export const PAYSWAP_CHAIN_RAIL_FAMILIES = ["evm"] as const;
export type PayswapChainRailFamily = (typeof PAYSWAP_CHAIN_RAIL_FAMILIES)[number];

export const PAYSWAP_CHAIN_RAIL_CUSTODY_MODES = ["custodial-provider-api"] as const;
export type PayswapChainRailCustodyMode = (typeof PAYSWAP_CHAIN_RAIL_CUSTODY_MODES)[number];

export const PAYSWAP_CHAIN_RAIL_MERCHANT_IDENTITY_MODES = ["signed-message-proof-of-control"] as const;
export type PayswapChainRailMerchantIdentityMode =
  (typeof PAYSWAP_CHAIN_RAIL_MERCHANT_IDENTITY_MODES)[number];

export const PAYSWAP_CHAIN_RAIL_COLLECTION_ADDRESS_MODES = [
  "unique-deposit-address-per-request",
] as const;
export type PayswapChainRailCollectionAddressMode =
  (typeof PAYSWAP_CHAIN_RAIL_COLLECTION_ADDRESS_MODES)[number];

export const PAYSWAP_CHAIN_RAIL_COLLECTION_FORMATS = ["eip681"] as const;
export type PayswapChainRailCollectionFormat = (typeof PAYSWAP_CHAIN_RAIL_COLLECTION_FORMATS)[number];

export const PAYSWAP_CHAIN_RAIL_FINALITY_RULES = ["confirmations"] as const;
export type PayswapChainRailFinalityRule = (typeof PAYSWAP_CHAIN_RAIL_FINALITY_RULES)[number];

export const PAYSWAP_CHAIN_RAIL_REORG_POLICIES = ["revert-to-pending-and-recheck"] as const;
export type PayswapChainRailReorgPolicy = (typeof PAYSWAP_CHAIN_RAIL_REORG_POLICIES)[number];

export const PAYSWAP_CHAIN_RAIL_REFUND_DESTINATIONS = ["original-payer-address"] as const;
export type PayswapChainRailRefundDestination = (typeof PAYSWAP_CHAIN_RAIL_REFUND_DESTINATIONS)[number];

export interface PayswapChainRailCollection {
  readonly addressMode: PayswapChainRailCollectionAddressMode;
  readonly requestFormat: PayswapChainRailCollectionFormat;
  readonly expiresAfterSeconds: number;
}

export interface PayswapChainRailFinality {
  readonly rule: PayswapChainRailFinalityRule;
  readonly minConfirmations: number;
  readonly reorgPolicy: PayswapChainRailReorgPolicy;
}

export interface PayswapChainRailRefund {
  readonly destination: PayswapChainRailRefundDestination;
  readonly allowDestinationOverride: false;
  readonly feeAsset: string;
  readonly maxFeeBaseUnits: string;
}

export interface PayswapChainRailProfile {
  readonly family: PayswapChainRailFamily;
  readonly chainId: string;
  readonly asset: string;
  readonly assetSymbol: string;
  readonly assetDecimals: number;
  readonly accountingCurrency: string;
  readonly accountingMinorUnitExponent: number;
  readonly custody: PayswapChainRailCustodyMode;
  readonly custodyProvider: string;
  readonly merchantIdentity: PayswapChainRailMerchantIdentityMode;
  readonly collection: PayswapChainRailCollection;
  readonly finality: PayswapChainRailFinality;
  readonly refund: PayswapChainRailRefund;
  readonly infrastructure: readonly string[];
}

export interface PayswapAdapterBindingV1 {
  readonly schemaVersion: 1;
  readonly providerId: PayswapExtensionProviderId;
}

export interface PayswapAdapterBindingV2 {
  readonly schemaVersion: 2;
  readonly providerId: PayswapExtensionProviderId;
  readonly rail: PayswapChainRailProfile;
  readonly contract?: PayswapContractProfileBlock;
}

export type PayswapAdapterBinding = PayswapAdapterBindingV1 | PayswapAdapterBindingV2;

export const PAYSWAP_BINDING_ISSUE_CODES = [
  "binding_not_json",
  "binding_not_object",
  "binding_oversized",
  "binding_field_missing",
  "binding_unknown_field",
  "binding_invalid_field",
  "binding_secret_forbidden",
] as const;
export type PayswapBindingIssueCode = (typeof PAYSWAP_BINDING_ISSUE_CODES)[number];

export interface PayswapBindingIssue {
  readonly code: PayswapBindingIssueCode;
  readonly path: string;
  readonly detail: string;
}

export type PayswapBindingParseResult =
  | { readonly kind: "valid"; readonly binding: PayswapAdapterBinding }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapBindingIssue[] };

const MAX_BINDING_BYTES = 16_384;
const MAX_ISSUES = 32;
const ASSET_SYMBOL = /^[A-Z0-9]{2,10}$/;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const CUSTODY_PROVIDER = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const POSITIVE_INT_STRING = /^[1-9][0-9]{0,29}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CAIP19_EVM_ERC20 = /^eip155:[1-9][0-9]*\/erc20:0x[0-9a-fA-F]{40}$/;
const FORBIDDEN_KEY = /(private.?key|seed.?phrase|mnemonic|secret|api.?key|passphrase)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addIssue(
  issues: PayswapBindingIssue[],
  code: PayswapBindingIssueCode,
  path: string,
  detail: string,
): void {
  if (issues.length < MAX_ISSUES) issues.push({ code, path, detail });
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  issues: PayswapBindingIssue[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEY.test(key)) {
      addIssue(issues, "binding_secret_forbidden", path, "binding must never contain key or secret material");
    } else if (!allowedSet.has(key)) {
      addIssue(issues, "binding_unknown_field", path, `unexpected field ${key}`);
    }
  }
}

export function isPayswapChainRailBinding(
  binding: PayswapAdapterBinding,
): binding is PayswapAdapterBindingV2 {
  return binding.schemaVersion === 2;
}

/**
 * Deterministic UTF-8 serialization of a validated adapter binding so `bindingDigest`
 * (SHA-256 of bytes) is reproducible across host and offline packaging tools.
 */
export function canonicalizePayswapAdapterBinding(binding: PayswapAdapterBinding): Uint8Array {
  if (binding.schemaVersion === 1) {
    return new TextEncoder().encode(
      JSON.stringify({ schemaVersion: 1, providerId: binding.providerId }),
    );
  }
  const { rail } = binding;
  return new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      providerId: binding.providerId,
      rail: {
        family: rail.family,
        chainId: rail.chainId,
        asset: rail.asset,
        assetSymbol: rail.assetSymbol,
        assetDecimals: rail.assetDecimals,
        accountingCurrency: rail.accountingCurrency,
        accountingMinorUnitExponent: rail.accountingMinorUnitExponent,
        custody: rail.custody,
        custodyProvider: rail.custodyProvider,
        merchantIdentity: rail.merchantIdentity,
        collection: {
          addressMode: rail.collection.addressMode,
          requestFormat: rail.collection.requestFormat,
          expiresAfterSeconds: rail.collection.expiresAfterSeconds,
        },
        finality: {
          rule: rail.finality.rule,
          minConfirmations: rail.finality.minConfirmations,
          reorgPolicy: rail.finality.reorgPolicy,
        },
        refund: {
          destination: rail.refund.destination,
          allowDestinationOverride: rail.refund.allowDestinationOverride,
          feeAsset: rail.refund.feeAsset,
          maxFeeBaseUnits: rail.refund.maxFeeBaseUnits,
        },
        infrastructure: [...rail.infrastructure],
      },
      ...(binding.contract ? { contract: binding.contract } : {}),
    }),
  );
}

/**
 * Parse and strictly validate binding bytes (schemaVersion 1 for PSP adapters,
 * schemaVersion 2 for blockchain rail adapters). Pure and total.
 */
export function parsePayswapAdapterBinding(bytes: Uint8Array): PayswapBindingParseResult {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return {
      kind: "invalid",
      issues: Object.freeze([{ code: "binding_not_json", path: "", detail: "binding bytes are empty" }]),
    };
  }
  if (bytes.byteLength > MAX_BINDING_BYTES) {
    return {
      kind: "invalid",
      issues: Object.freeze([
        { code: "binding_oversized", path: "", detail: `binding exceeds ${MAX_BINDING_BYTES} bytes` },
      ]),
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return {
      kind: "invalid",
      issues: Object.freeze([{ code: "binding_not_json", path: "", detail: "binding is not valid UTF-8 JSON" }]),
    };
  }
  if (!isPlainObject(raw)) {
    return {
      kind: "invalid",
      issues: Object.freeze([{ code: "binding_not_object", path: "", detail: "binding root must be an object" }]),
    };
  }

  const issues: PayswapBindingIssue[] = [];
  const version = raw.schemaVersion;
  if (version !== 1 && version !== 2) {
    addIssue(issues, "binding_invalid_field", "schemaVersion", "schemaVersion must be 1 or 2");
    return { kind: "invalid", issues: Object.freeze(issues) };
  }

  const providerId: PayswapExtensionProviderId | null =
    typeof raw.providerId === "string" && isPayswapExtensionProviderId(raw.providerId)
      ? raw.providerId
      : null;
  if (providerId === null) {
    addIssue(
      issues,
      raw.providerId === undefined ? "binding_field_missing" : "binding_invalid_field",
      "providerId",
      "providerId must be a valid extension provider identifier",
    );
  }

  if (version === 1) {
    checkAllowedKeys(raw, ["schemaVersion", "providerId"], "", issues);
    if (issues.length > 0 || providerId === null) {
      return { kind: "invalid", issues: Object.freeze(issues) };
    }
    return {
      kind: "valid",
      binding: Object.freeze({ schemaVersion: 1, providerId }),
    };
  }

  // schemaVersion === 2
  checkAllowedKeys(raw, ["schemaVersion", "providerId", "rail", "contract"], "", issues);
  if (!isPlainObject(raw.rail)) {
    addIssue(
      issues,
      raw.rail === undefined ? "binding_field_missing" : "binding_invalid_field",
      "rail",
      "binding v2 requires a rail object",
    );
    return { kind: "invalid", issues: Object.freeze(issues) };
  }

  const rail = raw.rail;
  checkAllowedKeys(
    rail,
    [
      "family",
      "chainId",
      "asset",
      "assetSymbol",
      "assetDecimals",
      "accountingCurrency",
      "accountingMinorUnitExponent",
      "custody",
      "custodyProvider",
      "merchantIdentity",
      "collection",
      "finality",
      "refund",
      "infrastructure",
    ],
    "rail",
    issues,
  );

  const family = rail.family === "evm" ? "evm" : null;
  if (family === null) {
    addIssue(issues, "binding_invalid_field", "rail.family", "only evm is supported in this MVP");
  }

  const chainId =
    typeof rail.chainId === "string" && payswapCanonicalChainIdSchema.safeParse(rail.chainId).success
      ? rail.chainId
      : null;
  if (chainId === null) {
    addIssue(issues, "binding_invalid_field", "rail.chainId", "chainId must be a canonical CAIP-2 string");
  } else if (family === "evm" && !/^eip155:[1-9][0-9]*$/.test(chainId)) {
    addIssue(issues, "binding_invalid_field", "rail.chainId", "evm rail requires an eip155:<chainId> CAIP-2 id");
  }

  const asset = typeof rail.asset === "string" ? rail.asset : null;
  if (asset === null || !CAIP19_EVM_ERC20.test(asset)) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.asset",
      "asset must be a valid CAIP-19 eip155:<chainId>/erc20:0x<40-hex> identifier",
    );
  } else if (chainId !== null && !asset.startsWith(`${chainId}/`)) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.asset",
      "asset CAIP-19 chain prefix must match rail.chainId",
    );
  }

  const assetSymbol =
    typeof rail.assetSymbol === "string" && ASSET_SYMBOL.test(rail.assetSymbol)
      ? rail.assetSymbol
      : null;
  if (assetSymbol === null) {
    addIssue(issues, "binding_invalid_field", "rail.assetSymbol", "assetSymbol must be 2-10 uppercase alphanumerics");
  }

  const assetDecimals =
    typeof rail.assetDecimals === "number" &&
    Number.isInteger(rail.assetDecimals) &&
    rail.assetDecimals >= 0 &&
    rail.assetDecimals <= 18
      ? rail.assetDecimals
      : null;
  if (assetDecimals === null) {
    addIssue(issues, "binding_invalid_field", "rail.assetDecimals", "assetDecimals must be an integer 0..18");
  }

  const accountingCurrency =
    typeof rail.accountingCurrency === "string" && ISO_CURRENCY.test(rail.accountingCurrency)
      ? rail.accountingCurrency
      : null;
  const expectedExponent = accountingCurrency ? payswapMinorUnitExponent(accountingCurrency) : null;
  if (accountingCurrency === null || expectedExponent === null) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.accountingCurrency",
      "accountingCurrency must be a known 3-letter ISO 4217 currency",
    );
  }

  const accountingMinorUnitExponent =
    typeof rail.accountingMinorUnitExponent === "number" &&
    Number.isInteger(rail.accountingMinorUnitExponent) &&
    rail.accountingMinorUnitExponent >= 0 &&
    rail.accountingMinorUnitExponent <= 4
      ? rail.accountingMinorUnitExponent
      : null;
  if (accountingMinorUnitExponent === null) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.accountingMinorUnitExponent",
      "accountingMinorUnitExponent must be a valid minor-unit exponent",
    );
  } else if (expectedExponent !== null && accountingMinorUnitExponent !== expectedExponent) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.accountingMinorUnitExponent",
      `exponent must match ISO 4217 exponent (${expectedExponent}) for ${accountingCurrency}`,
    );
  }

  if (
    assetDecimals !== null &&
    accountingMinorUnitExponent !== null &&
    assetDecimals < accountingMinorUnitExponent
  ) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.assetDecimals",
      "assetDecimals must be >= accountingMinorUnitExponent",
    );
  }

  const custody = rail.custody === "custodial-provider-api" ? "custodial-provider-api" : null;
  if (custody === null) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.custody",
      "only custodial-provider-api custody is allowed in MVP (no local private keys)",
    );
  }

  const custodyProvider =
    typeof rail.custodyProvider === "string" && CUSTODY_PROVIDER.test(rail.custodyProvider)
      ? rail.custodyProvider
      : null;
  if (custodyProvider === null) {
    addIssue(issues, "binding_invalid_field", "rail.custodyProvider", "custodyProvider must be a lowercase identifier");
  }

  const merchantIdentity =
    rail.merchantIdentity === "signed-message-proof-of-control"
      ? "signed-message-proof-of-control"
      : null;
  if (merchantIdentity === null) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.merchantIdentity",
      "merchantIdentity must be signed-message-proof-of-control",
    );
  }

  // collection
  let collectionOut: PayswapChainRailCollection | null = null;
  if (!isPlainObject(rail.collection)) {
    addIssue(issues, "binding_invalid_field", "rail.collection", "collection must be an object");
  } else {
    checkAllowedKeys(
      rail.collection,
      ["addressMode", "requestFormat", "expiresAfterSeconds"],
      "rail.collection",
      issues,
    );
    const addressMode =
      rail.collection.addressMode === "unique-deposit-address-per-request"
        ? "unique-deposit-address-per-request"
        : null;
    if (addressMode === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.collection.addressMode",
        "addressMode must be unique-deposit-address-per-request",
      );
    }
    const requestFormat = rail.collection.requestFormat === "eip681" ? "eip681" : null;
    if (requestFormat === null) {
      addIssue(issues, "binding_invalid_field", "rail.collection.requestFormat", "requestFormat must be eip681");
    }
    const expiresAfterSeconds =
      typeof rail.collection.expiresAfterSeconds === "number" &&
      Number.isInteger(rail.collection.expiresAfterSeconds) &&
      rail.collection.expiresAfterSeconds >= 60 &&
      rail.collection.expiresAfterSeconds <= 86_400
        ? rail.collection.expiresAfterSeconds
        : null;
    if (expiresAfterSeconds === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.collection.expiresAfterSeconds",
        "expiresAfterSeconds must be an integer between 60 and 86400",
      );
    }
    if (addressMode && requestFormat && expiresAfterSeconds !== null) {
      collectionOut = Object.freeze({ addressMode, requestFormat, expiresAfterSeconds });
    }
  }

  // finality
  let finalityOut: PayswapChainRailFinality | null = null;
  if (!isPlainObject(rail.finality)) {
    addIssue(issues, "binding_invalid_field", "rail.finality", "finality must be an object");
  } else {
    checkAllowedKeys(
      rail.finality,
      ["rule", "minConfirmations", "reorgPolicy"],
      "rail.finality",
      issues,
    );
    const rule = rail.finality.rule === "confirmations" ? "confirmations" : null;
    if (rule === null) {
      addIssue(issues, "binding_invalid_field", "rail.finality.rule", "finality rule must be confirmations");
    }
    const minConfirmations =
      typeof rail.finality.minConfirmations === "number" &&
      Number.isInteger(rail.finality.minConfirmations) &&
      rail.finality.minConfirmations >= 1 &&
      rail.finality.minConfirmations <= 1000
        ? rail.finality.minConfirmations
        : null;
    if (minConfirmations === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.finality.minConfirmations",
        "minConfirmations must be an integer 1..1000",
      );
    }
    const reorgPolicy =
      rail.finality.reorgPolicy === "revert-to-pending-and-recheck"
        ? "revert-to-pending-and-recheck"
        : null;
    if (reorgPolicy === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.finality.reorgPolicy",
        "reorgPolicy must be revert-to-pending-and-recheck",
      );
    }
    if (rule && minConfirmations !== null && reorgPolicy) {
      finalityOut = Object.freeze({ rule, minConfirmations, reorgPolicy });
    }
  }

  // refund
  let refundOut: PayswapChainRailRefund | null = null;
  if (!isPlainObject(rail.refund)) {
    addIssue(issues, "binding_invalid_field", "rail.refund", "refund must be an object");
  } else {
    checkAllowedKeys(
      rail.refund,
      ["destination", "allowDestinationOverride", "feeAsset", "maxFeeBaseUnits"],
      "rail.refund",
      issues,
    );
    const destination =
      rail.refund.destination === "original-payer-address" ? "original-payer-address" : null;
    if (destination === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.refund.destination",
        "refund destination must be original-payer-address",
      );
    }
    const allowDestinationOverride = rail.refund.allowDestinationOverride === false ? false : null;
    if (allowDestinationOverride === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.refund.allowDestinationOverride",
        "allowDestinationOverride must be false in MVP",
      );
    }
    const feeAsset =
      typeof rail.refund.feeAsset === "string" && ASSET_SYMBOL.test(rail.refund.feeAsset)
        ? rail.refund.feeAsset
        : null;
    if (feeAsset === null) {
      addIssue(issues, "binding_invalid_field", "rail.refund.feeAsset", "feeAsset must be 2-10 uppercase alphanumerics");
    }
    const maxFeeBaseUnits =
      typeof rail.refund.maxFeeBaseUnits === "string" &&
      POSITIVE_INT_STRING.test(rail.refund.maxFeeBaseUnits)
        ? rail.refund.maxFeeBaseUnits
        : null;
    if (maxFeeBaseUnits === null) {
      addIssue(
        issues,
        "binding_invalid_field",
        "rail.refund.maxFeeBaseUnits",
        "maxFeeBaseUnits must be a positive integer string",
      );
    }
    if (destination && allowDestinationOverride === false && feeAsset && maxFeeBaseUnits) {
      refundOut = Object.freeze({
        destination,
        allowDestinationOverride: false,
        feeAsset,
        maxFeeBaseUnits,
      });
    }
  }

  // infrastructure
  const infraOut: string[] = [];
  if (!Array.isArray(rail.infrastructure) || rail.infrastructure.length === 0 || rail.infrastructure.length > 8) {
    addIssue(
      issues,
      "binding_invalid_field",
      "rail.infrastructure",
      "infrastructure must be a non-empty array of 1..8 hostnames",
    );
  } else {
    const seen = new Set<string>();
    rail.infrastructure.forEach((host, idx) => {
      if (typeof host !== "string" || !HOSTNAME.test(host)) {
        addIssue(
          issues,
          "binding_invalid_field",
          `rail.infrastructure[${idx}]`,
          "infrastructure entry must be a bare lowercase hostname",
        );
      } else if (seen.has(host)) {
        addIssue(
          issues,
          "binding_invalid_field",
          `rail.infrastructure[${idx}]`,
          "duplicate infrastructure hostname",
        );
      } else {
        seen.add(host);
        infraOut.push(host);
      }
    });
  }

  let contractOut: PayswapContractProfileBlock | undefined;
  if (raw.contract !== undefined) {
    const parsedContract = parsePayswapContractProfileBlock(raw.contract);
    if (parsedContract.kind === "invalid") {
      for (const ci of parsedContract.issues) {
        addIssue(issues, ci.code, ci.path, ci.message);
      }
    } else {
      contractOut = parsedContract.contract;
    }
  }

  if (
    issues.length > 0 ||
    providerId === null ||
    family === null ||
    chainId === null ||
    asset === null ||
    assetSymbol === null ||
    assetDecimals === null ||
    accountingCurrency === null ||
    accountingMinorUnitExponent === null ||
    custody === null ||
    custodyProvider === null ||
    merchantIdentity === null ||
    collectionOut === null ||
    finalityOut === null ||
    refundOut === null
  ) {
    return { kind: "invalid", issues: Object.freeze(issues) };
  }

  return {
    kind: "valid",
    binding: Object.freeze({
      schemaVersion: 2,
      providerId,
      rail: Object.freeze({
        family,
        chainId,
        asset,
        assetSymbol,
        assetDecimals,
        accountingCurrency,
        accountingMinorUnitExponent,
        custody,
        custodyProvider,
        merchantIdentity,
        collection: collectionOut,
        finality: finalityOut,
        refund: refundOut,
        infrastructure: Object.freeze(infraOut),
      }),
      ...(contractOut ? { contract: contractOut } : {}),
    }),
  };
}
