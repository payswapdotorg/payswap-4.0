/**
 * PaySwap P8 — Smart-contract adapter binding v2 profile block.
 *
 * Extends binding v2 (`{ schemaVersion: 2, providerId, rail, contract? }`) with an
 * optional reviewed `contract` profile block covered by the release policy's
 * `bindingDigest`. Keeps one signed adapter envelope (no second signing, registry,
 * or approval engine).
 *
 * Pure & total: zero I/O, zero credentials, never throws.
 */

import { getAddress, isAddress, sha256, toBytes } from "viem";
import {
  parseContractWritePolicyBlock,
  type PayswapContractWritePolicy,
} from "./contract-adapter-write-policy-types.js";
import { parsePayswapProtocolManifest } from "./protocol-adapter-manifest-parse.js";
import type { PayswapProtocolManifestV1 } from "./protocol-adapter-manifest-types.js";

export const PAYSWAP_CONTRACT_ENVIRONMENTS = ["testnet"] as const;
export type PayswapContractEnvironment = (typeof PAYSWAP_CONTRACT_ENVIRONMENTS)[number];

export const PAYSWAP_CONTRACT_VERIFICATION_POLICIES = [
  "require-verified",
  "allow-unverified-read-only",
] as const;
export type PayswapContractVerificationPolicy =
  (typeof PAYSWAP_CONTRACT_VERIFICATION_POLICIES)[number];

export const PAYSWAP_CONTRACT_PROXY_KINDS = [
  "none",
  "eip-1967",
  "eip-1822",
  "eip-1967-beacon",
  "eip-897",
  "zeppelinos",
] as const;
export type PayswapContractProxyKind = (typeof PAYSWAP_CONTRACT_PROXY_KINDS)[number];

export const PAYSWAP_CONTRACT_ABI_SOURCES = [
  "sourcify",
  "explorer",
  "bundled-fixture",
] as const;
export type PayswapContractAbiSource = (typeof PAYSWAP_CONTRACT_ABI_SOURCES)[number];

export interface PayswapContractTarget {
  readonly label: string;
  readonly address: string;
  readonly implementationAddress?: string;
  readonly proxyKind: PayswapContractProxyKind;
  readonly abiDigest: string;
  readonly abiVerified: boolean;
  readonly abiSource: PayswapContractAbiSource;
  readonly readSelectors: readonly string[];
  readonly staticCallReadSelectors?: readonly string[];
  readonly eventTopics: readonly string[];
  readonly alertEventTopics?: readonly string[];
  readonly allowedWriteSelectors: readonly string[];
  readonly erc7730MetadataDigest?: string;
}

export interface PayswapContractApprovalPolicy {
  readonly unlimitedApprovalForbidden: true;
  readonly preferPermit2SignatureTransfer?: boolean;
  readonly maxPermitExpirySeconds?: number;
}

export interface PayswapContractExecutionGuards {
  readonly requireSimulationBeforeCard: true;
  readonly maxFeeBaseUnits: string;
  readonly maxSlippageBps?: number;
  readonly maxDeadlineSeconds?: number;
}

export interface PayswapContractProfileBlock {
  readonly protocol: string;
  readonly environment: PayswapContractEnvironment;
  readonly verificationPolicy: PayswapContractVerificationPolicy;
  readonly contracts: readonly PayswapContractTarget[];
  readonly allowlistedTokens: readonly string[];
  readonly approvalPolicy: PayswapContractApprovalPolicy;
  readonly executionGuards: PayswapContractExecutionGuards;
  /** Signed per-function write limits & constraints. Mandatory whenever any write selector is enabled. */
  readonly writePolicy?: PayswapContractWritePolicy;
  /** Protocol adapters (step 6): signed multi-contract manifest covered by bindingDigest + release.sig. */
  readonly protocolManifest?: PayswapProtocolManifestV1;
}

export interface PayswapContractBindingIssue {
  readonly code:
    | "binding_secret_forbidden"
    | "binding_unknown_field"
    | "binding_invalid_field";
  readonly path: string;
  readonly message: string;
}

export type PayswapContractProfileParseResult =
  | { readonly kind: "valid"; readonly contract: PayswapContractProfileBlock }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapContractBindingIssue[] };

const PROTOCOL_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const SELECTOR_HEX = /^0x[0-9a-fA-F]{8}$/;
const TOPIC_HEX = /^0x[0-9a-fA-F]{64}$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const POSITIVE_INT_STRING = /^[1-9][0-9]{0,38}$/;
const CAIP19_ASSET = /^[a-z0-9-]{3,8}:[a-zA-Z0-9_-]{1,32}\/[a-z0-9-]{3,16}:[a-zA-Z0-9._-]{1,128}$/;

const CONTRACT_FORBIDDEN_SECRET_KEYS = new Set([
  "secret",
  "secretkey",
  "apikey",
  "api_key",
  "privatekey",
  "private_key",
  "seed",
  "seedphrase",
  "seed_phrase",
  "mnemonic",
  "token",
  "accesstoken",
  "access_token",
  "password",
  "passphrase",
  "authorization",
  "authheader",
  "auth_header",
  "rpcurl",
  "rpc_url",
  "signingkey",
  "signing_key",
  "bearer",
  "credentials",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function scanContractSecretFields(
  value: unknown,
  path: string,
  issues: PayswapContractBindingIssue[],
): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanContractSecretFields(item, `${path}[${idx}]`, issues));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    const childPath = `${path}.${key}`;
    if (CONTRACT_FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      issues.push({
        code: "binding_secret_forbidden",
        path: childPath,
        message: `secret or credential field "${key}" is forbidden in binding contract profile`,
      });
    }
    scanContractSecretFields(value[key], childPath, issues);
  }
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: PayswapContractBindingIssue[],
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key) && !CONTRACT_FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      issues.push({
        code: "binding_unknown_field",
        path: `${path}.${key}`,
        message: `unknown field "${key}" in contract binding`,
      });
    }
  }
}

function parseHexList(
  value: unknown,
  pattern: RegExp,
  path: string,
  maxItems: number,
  issues: PayswapContractBindingIssue[],
): readonly string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) {
    issues.push({
      code: "binding_invalid_field",
      path,
      message: `${path} must be an array of at most ${maxItems} entries`,
    });
    return null;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string" || !pattern.test(item)) {
      issues.push({
        code: "binding_invalid_field",
        path: `${path}[${i}]`,
        message: `invalid hex value at ${path}[${i}]`,
      });
      return null;
    }
    const lower = item.toLowerCase();
    if (seen.has(lower)) {
      issues.push({
        code: "binding_invalid_field",
        path: `${path}[${i}]`,
        message: `duplicate entry "${lower}" at ${path}[${i}]`,
      });
      return null;
    }
    seen.add(lower);
    out.push(lower);
  }
  return Object.freeze(out);
}


export function parsePayswapContractProfileBlock(raw: unknown): PayswapContractProfileParseResult {
  const issues: PayswapContractBindingIssue[] = [];
  if (!isPlainObject(raw)) {
    return {
      kind: "invalid",
      issues: Object.freeze([
        { code: "binding_invalid_field", path: "contract", message: "contract must be an object" },
      ]),
    };
  }

  scanContractSecretFields(raw, "contract", issues);
  if (issues.length > 0) {
    return { kind: "invalid", issues: Object.freeze(issues) };
  }

  checkAllowedKeys(
    raw,
    [
      "protocol",
      "environment",
      "verificationPolicy",
      "contracts",
      "allowlistedTokens",
      "approvalPolicy",
      "executionGuards",
      "writePolicy",
      "protocolManifest",
    ],
    "contract",
    issues,
  );

  let protocolManifestOut: PayswapProtocolManifestV1 | undefined;
  if (raw.protocolManifest !== undefined) {
    const pm = parsePayswapProtocolManifest(raw.protocolManifest);
    if (pm.kind === "invalid") {
      for (const issue of pm.issues) {
        issues.push({
          code: "binding_invalid_field",
          path: issue.path ? "contract.protocolManifest." + issue.path : "contract.protocolManifest",
          message: issue.message,
        });
      }
    } else {
      protocolManifestOut = pm.manifest;
    }
  }

  const protocol =
    typeof raw.protocol === "string" && PROTOCOL_ID.test(raw.protocol) ? raw.protocol : null;
  if (protocol === null) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.protocol",
      message: "protocol must be 2..48 lowercase alphanumerics or hyphens",
    });
  }

  const environment =
    raw.environment === "testnet" ? ("testnet" as const) : null;
  if (environment === null) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.environment",
      message: "only testnet environment is permitted in P8",
    });
  }

  const verificationPolicy =
    raw.verificationPolicy === "require-verified" ||
    raw.verificationPolicy === "allow-unverified-read-only"
      ? raw.verificationPolicy
      : null;
  if (verificationPolicy === null) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.verificationPolicy",
      message: "verificationPolicy must be require-verified or allow-unverified-read-only",
    });
  }

  const contractsOut: PayswapContractTarget[] = [];
  if (!Array.isArray(raw.contracts) || raw.contracts.length === 0 || raw.contracts.length > 16) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.contracts",
      message: "contracts must be a non-empty array of 1..16 contract targets",
    });
  } else {
    const seenAddresses = new Set<string>();
    raw.contracts.forEach((entry, idx) => {
      const p = `contract.contracts[${idx}]`;
      if (!isPlainObject(entry)) {
        issues.push({ code: "binding_invalid_field", path: p, message: "contract target must be an object" });
        return;
      }
      checkAllowedKeys(
        entry,
        [
          "label",
          "address",
          "implementationAddress",
          "proxyKind",
          "abiDigest",
          "abiVerified",
          "abiSource",
          "readSelectors",
          "staticCallReadSelectors",
          "eventTopics",
          "alertEventTopics",
          "allowedWriteSelectors",
          "erc7730MetadataDigest",
        ],
        p,
        issues,
      );

      const label =
        typeof entry.label === "string" && entry.label.trim().length >= 1 && entry.label.length <= 120
          ? entry.label.trim()
          : null;
      if (label === null) {
        issues.push({ code: "binding_invalid_field", path: `${p}.label`, message: "label must be 1..120 chars" });
      }

      let address: string | null = null;
      if (typeof entry.address === "string" && isAddress(entry.address)) {
        address = getAddress(entry.address);
        const lower = address.toLowerCase();
        if (seenAddresses.has(lower)) {
          issues.push({ code: "binding_invalid_field", path: `${p}.address`, message: "duplicate contract address" });
        } else {
          seenAddresses.add(lower);
        }
      } else {
        issues.push({ code: "binding_invalid_field", path: `${p}.address`, message: "valid EVM address required" });
      }

      let implementationAddress: string | undefined;
      if (entry.implementationAddress !== undefined) {
        if (typeof entry.implementationAddress === "string" && isAddress(entry.implementationAddress)) {
          implementationAddress = getAddress(entry.implementationAddress);
        } else {
          issues.push({
            code: "binding_invalid_field",
            path: `${p}.implementationAddress`,
            message: "implementationAddress must be a valid EVM address",
          });
        }
      }

      const proxyKind =
        typeof entry.proxyKind === "string" &&
        (PAYSWAP_CONTRACT_PROXY_KINDS as readonly string[]).includes(entry.proxyKind)
          ? (entry.proxyKind as PayswapContractProxyKind)
          : null;
      if (proxyKind === null) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.proxyKind`,
          message: "invalid proxyKind",
        });
      }

      const abiDigest =
        typeof entry.abiDigest === "string" && SHA256_DIGEST.test(entry.abiDigest)
          ? entry.abiDigest
          : null;
      if (abiDigest === null) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.abiDigest`,
          message: "abiDigest must be sha256:<64-hex>",
        });
      }

      const abiVerified = typeof entry.abiVerified === "boolean" ? entry.abiVerified : null;
      if (abiVerified === null) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.abiVerified`,
          message: "abiVerified must be boolean",
        });
      }

      const abiSource =
        typeof entry.abiSource === "string" &&
        (PAYSWAP_CONTRACT_ABI_SOURCES as readonly string[]).includes(entry.abiSource)
          ? (entry.abiSource as PayswapContractAbiSource)
          : null;
      if (abiSource === null) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.abiSource`,
          message: "invalid abiSource",
        });
      }

      const readSelectors = parseHexList(entry.readSelectors, SELECTOR_HEX, `${p}.readSelectors`, 128, issues);
      const staticCallReadSelectors =
        entry.staticCallReadSelectors !== undefined
          ? parseHexList(entry.staticCallReadSelectors, SELECTOR_HEX, `${p}.staticCallReadSelectors`, 64, issues)
          : undefined;
      const eventTopics = parseHexList(entry.eventTopics ?? [], TOPIC_HEX, `${p}.eventTopics`, 128, issues);
      const alertEventTopics =
        entry.alertEventTopics !== undefined
          ? parseHexList(entry.alertEventTopics, TOPIC_HEX, `${p}.alertEventTopics`, 64, issues)
          : undefined;
      const allowedWriteSelectors = parseHexList(
        entry.allowedWriteSelectors,
        SELECTOR_HEX,
        `${p}.allowedWriteSelectors`,
        64,
        issues,
      );

      if (staticCallReadSelectors && allowedWriteSelectors) {
        const writeSet = new Set(allowedWriteSelectors);
        for (const sel of staticCallReadSelectors) {
          if (writeSet.has(sel)) {
            issues.push({
              code: "binding_invalid_field",
              path: `${p}.staticCallReadSelectors`,
              message: `selector ${sel} cannot appear in both staticCallReadSelectors and allowedWriteSelectors`,
            });
          }
        }
      }
      if (alertEventTopics && eventTopics && eventTopics.length > 0) {
        const knownEvents = new Set(eventTopics);
        for (const topic of alertEventTopics) {
          if (!knownEvents.has(topic)) {
            issues.push({
              code: "binding_invalid_field",
              path: `${p}.alertEventTopics`,
              message: `alert event topic ${topic} must also be listed in eventTopics`,
            });
          }
        }
      }
      if (abiVerified === false && allowedWriteSelectors && allowedWriteSelectors.length > 0) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.allowedWriteSelectors`,
          message: "unverified contracts cannot enable write selectors",
        });
      }
      if (verificationPolicy === "require-verified" && abiVerified === false) {
        issues.push({
          code: "binding_invalid_field",
          path: `${p}.abiVerified`,
          message: "unverified contract rejected by require-verified policy",
        });
      }

      let erc7730MetadataDigest: string | undefined;
      if (entry.erc7730MetadataDigest !== undefined) {
        if (typeof entry.erc7730MetadataDigest === "string" && SHA256_DIGEST.test(entry.erc7730MetadataDigest)) {
          erc7730MetadataDigest = entry.erc7730MetadataDigest;
        } else {
          issues.push({
            code: "binding_invalid_field",
            path: `${p}.erc7730MetadataDigest`,
            message: "erc7730MetadataDigest must be sha256:<64-hex>",
          });
        }
      }

      if (
        label &&
        address &&
        proxyKind &&
        abiDigest &&
        abiVerified !== null &&
        abiSource &&
        readSelectors &&
        eventTopics &&
        allowedWriteSelectors
      ) {
        contractsOut.push(
          Object.freeze({
            label,
            address,
            ...(implementationAddress ? { implementationAddress } : {}),
            proxyKind,
            abiDigest,
            abiVerified,
            abiSource,
            readSelectors,
            ...(staticCallReadSelectors ? { staticCallReadSelectors } : {}),
            eventTopics,
            ...(alertEventTopics ? { alertEventTopics } : {}),
            allowedWriteSelectors,
            ...(erc7730MetadataDigest ? { erc7730MetadataDigest } : {}),
          }),
        );
      }
    });
  }

  // allowlistedTokens
  const tokensOut: string[] = [];
  if (!Array.isArray(raw.allowlistedTokens) || raw.allowlistedTokens.length > 64) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.allowlistedTokens",
      message: "allowlistedTokens must be an array of at most 64 CAIP-19 asset IDs",
    });
  } else {
    const seenTokens = new Set<string>();
    raw.allowlistedTokens.forEach((tok, idx) => {
      if (typeof tok !== "string" || !CAIP19_ASSET.test(tok)) {
        issues.push({
          code: "binding_invalid_field",
          path: `contract.allowlistedTokens[${idx}]`,
          message: "allowlisted token must be a valid CAIP-19 asset ID",
        });
      } else if (seenTokens.has(tok)) {
        issues.push({
          code: "binding_invalid_field",
          path: `contract.allowlistedTokens[${idx}]`,
          message: "duplicate allowlisted token",
        });
      } else {
        seenTokens.add(tok);
        tokensOut.push(tok);
      }
    });
  }

  // approvalPolicy
  let approvalPolicyOut: PayswapContractApprovalPolicy | null = null;
  if (!isPlainObject(raw.approvalPolicy)) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.approvalPolicy",
      message: "approvalPolicy must be an object",
    });
  } else {
    checkAllowedKeys(
      raw.approvalPolicy,
      ["unlimitedApprovalForbidden", "preferPermit2SignatureTransfer", "maxPermitExpirySeconds"],
      "contract.approvalPolicy",
      issues,
    );
    if (raw.approvalPolicy.unlimitedApprovalForbidden !== true) {
      issues.push({
        code: "binding_invalid_field",
        path: "contract.approvalPolicy.unlimitedApprovalForbidden",
        message: "unlimitedApprovalForbidden must be true",
      });
    }
    let preferPermit2SignatureTransfer: boolean | undefined;
    if (raw.approvalPolicy.preferPermit2SignatureTransfer !== undefined) {
      if (typeof raw.approvalPolicy.preferPermit2SignatureTransfer === "boolean") {
        preferPermit2SignatureTransfer = raw.approvalPolicy.preferPermit2SignatureTransfer;
      } else {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.approvalPolicy.preferPermit2SignatureTransfer",
          message: "preferPermit2SignatureTransfer must be boolean",
        });
      }
    }
    let maxPermitExpirySeconds: number | undefined;
    if (raw.approvalPolicy.maxPermitExpirySeconds !== undefined) {
      if (
        typeof raw.approvalPolicy.maxPermitExpirySeconds === "number" &&
        Number.isInteger(raw.approvalPolicy.maxPermitExpirySeconds) &&
        raw.approvalPolicy.maxPermitExpirySeconds >= 60 &&
        raw.approvalPolicy.maxPermitExpirySeconds <= 86400
      ) {
        maxPermitExpirySeconds = raw.approvalPolicy.maxPermitExpirySeconds;
      } else {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.approvalPolicy.maxPermitExpirySeconds",
          message: "maxPermitExpirySeconds must be an integer 60..86400",
        });
      }
    }
    if (raw.approvalPolicy.unlimitedApprovalForbidden === true) {
      approvalPolicyOut = Object.freeze({
        unlimitedApprovalForbidden: true as const,
        ...(preferPermit2SignatureTransfer !== undefined ? { preferPermit2SignatureTransfer } : {}),
        ...(maxPermitExpirySeconds !== undefined ? { maxPermitExpirySeconds } : {}),
      });
    }
  }

  // executionGuards
  let executionGuardsOut: PayswapContractExecutionGuards | null = null;
  if (!isPlainObject(raw.executionGuards)) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.executionGuards",
      message: "executionGuards must be an object",
    });
  } else {
    checkAllowedKeys(
      raw.executionGuards,
      ["requireSimulationBeforeCard", "maxFeeBaseUnits", "maxSlippageBps", "maxDeadlineSeconds"],
      "contract.executionGuards",
      issues,
    );
    if (raw.executionGuards.requireSimulationBeforeCard !== true) {
      issues.push({
        code: "binding_invalid_field",
        path: "contract.executionGuards.requireSimulationBeforeCard",
        message: "requireSimulationBeforeCard must be true",
      });
    }
    const maxFeeBaseUnits =
      typeof raw.executionGuards.maxFeeBaseUnits === "string" &&
      POSITIVE_INT_STRING.test(raw.executionGuards.maxFeeBaseUnits)
        ? raw.executionGuards.maxFeeBaseUnits
        : null;
    if (maxFeeBaseUnits === null) {
      issues.push({
        code: "binding_invalid_field",
        path: "contract.executionGuards.maxFeeBaseUnits",
        message: "maxFeeBaseUnits must be a positive integer string",
      });
    }
    let maxSlippageBps: number | undefined;
    if (raw.executionGuards.maxSlippageBps !== undefined) {
      if (
        typeof raw.executionGuards.maxSlippageBps === "number" &&
        Number.isInteger(raw.executionGuards.maxSlippageBps) &&
        raw.executionGuards.maxSlippageBps >= 0 &&
        raw.executionGuards.maxSlippageBps <= 10000
      ) {
        maxSlippageBps = raw.executionGuards.maxSlippageBps;
      } else {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.executionGuards.maxSlippageBps",
          message: "maxSlippageBps must be an integer 0..10000",
        });
      }
    }
    let maxDeadlineSeconds: number | undefined;
    if (raw.executionGuards.maxDeadlineSeconds !== undefined) {
      if (
        typeof raw.executionGuards.maxDeadlineSeconds === "number" &&
        Number.isInteger(raw.executionGuards.maxDeadlineSeconds) &&
        raw.executionGuards.maxDeadlineSeconds >= 30 &&
        raw.executionGuards.maxDeadlineSeconds <= 3600
      ) {
        maxDeadlineSeconds = raw.executionGuards.maxDeadlineSeconds;
      } else {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.executionGuards.maxDeadlineSeconds",
          message: "maxDeadlineSeconds must be an integer 30..3600",
        });
      }
    }
    if (raw.executionGuards.requireSimulationBeforeCard === true && maxFeeBaseUnits) {
      executionGuardsOut = Object.freeze({
        requireSimulationBeforeCard: true as const,
        maxFeeBaseUnits,
        ...(maxSlippageBps !== undefined ? { maxSlippageBps } : {}),
        ...(maxDeadlineSeconds !== undefined ? { maxDeadlineSeconds } : {}),
      });
    }
  }

  // writePolicy (signed inside binding; mandatory whenever any write selector is enabled)
  let writePolicyOut: PayswapContractWritePolicy | undefined;
  const anyWriteSelectors = contractsOut.flatMap((c) => c.allowedWriteSelectors);
  if (raw.writePolicy !== undefined) {
    const parsedWp = parseContractWritePolicyBlock(raw.writePolicy, "contract.writePolicy", issues);
    if (parsedWp) writePolicyOut = parsedWp;
  } else if (anyWriteSelectors.length > 0) {
    issues.push({
      code: "binding_invalid_field",
      path: "contract.writePolicy",
      message: "writePolicy is required whenever any allowedWriteSelectors are enabled",
    });
  }
  if (protocolManifestOut) {
    const fixed = protocolManifestOut.contracts.filter((c) => c.discoveryMode === "fixed");
    if (fixed.length !== contractsOut.length) {
      issues.push({
        code: "binding_invalid_field",
        path: "contract.protocolManifest.contracts",
        message: "binding contracts must match the manifest's fixed contracts one-to-one",
      });
    }
  }
  if (writePolicyOut && anyWriteSelectors.length > 0 && protocolManifestOut) {
    const rules = writePolicyOut.rules.filter((r) => r.enabled);
    for (const c of protocolManifestOut.contracts) {
      for (const sel of c.allowedWriteSelectors) {
        if (!rules.some((r) => r.contractId === c.contractId && r.selector.toLowerCase() === sel.toLowerCase())) {
          issues.push({
            code: "binding_invalid_field",
            path: "contract.writePolicy.rules",
            message: "enabled write selector " + sel + " on " + c.contractId + " has no matching enabled contract-keyed rule",
          });
        }
      }
    }
    for (const r of rules) {
      if (!r.contractId) {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.writePolicy.rules",
          message: "protocol bundle write rules must be keyed by contractId",
        });
      }
    }
  } else if (writePolicyOut && anyWriteSelectors.length > 0) {
    const enabledRuleSelectors = new Set(
      writePolicyOut.rules.filter((r) => r.enabled).map((r) => r.selector.toLowerCase()),
    );
    for (const sel of anyWriteSelectors) {
      if (!enabledRuleSelectors.has(sel.toLowerCase())) {
        issues.push({
          code: "binding_invalid_field",
          path: "contract.writePolicy.rules",
          message: `enabled write selector ${sel} has no matching enabled rule in signed writePolicy`,
        });
      }
    }
  }

  if (
    issues.length > 0 ||
    protocol === null ||
    environment === null ||
    verificationPolicy === null ||
    approvalPolicyOut === null ||
    executionGuardsOut === null
  ) {
    return { kind: "invalid", issues: Object.freeze(issues) };
  }

  return {
    kind: "valid",
    contract: Object.freeze({
      protocol,
      environment,
      verificationPolicy,
      contracts: Object.freeze(contractsOut),
      allowlistedTokens: Object.freeze(tokensOut),
      approvalPolicy: approvalPolicyOut,
      executionGuards: executionGuardsOut,
      ...(writePolicyOut ? { writePolicy: writePolicyOut } : {}),
      ...(protocolManifestOut ? { protocolManifest: protocolManifestOut } : {}),
    }),
  };
}

export function sha256PrefixedHex(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? toBytes(input) : input;
  const hex = sha256(bytes).slice(2);
  return `sha256:${hex}`;
}
