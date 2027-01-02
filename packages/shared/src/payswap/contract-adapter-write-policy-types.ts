/**
 * PaySwap P8 — Signed smart-contract write policy types & strict parser.
 *
 * Leaf module (zero imports from contract-adapter-abi.ts or contract-adapter-binding.ts)
 * so both binding v2 parsing and runtime policy evaluation share the exact same schema
 * without circular imports.
 */

import { getAddress, isAddress } from "viem";

export type PayswapUnverifiedContractPolicy = "read_only" | "refuse_all";

export type PayswapContractArgConstraint =
  | {
      readonly paramName: string;
      readonly kind: "must_equal_own_address";
    }
  | {
      readonly paramName: string;
      readonly kind: "allowlist";
      readonly values: readonly string[];
    };

export interface PayswapContractWriteRule {
  /** Protocol adapters: the manifest contractId this rule applies to (required for multi-contract bundles). */
  readonly contractId?: string;
  readonly enabled: boolean;
  readonly selector: string;
  readonly functionName: string;
  readonly maxAmountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
  readonly allowedTokens?: readonly string[];
  readonly maxSlippageBps?: number;
  readonly argumentConstraints?: readonly PayswapContractArgConstraint[];
}

export interface PayswapContractWritePolicy {
  readonly unverifiedPolicy: PayswapUnverifiedContractPolicy;
  readonly ownAddress: string;
  readonly allowedTokens: readonly string[];
  readonly rules: readonly PayswapContractWriteRule[];
}

export interface PayswapContractWritePolicyIssue {
  readonly code: "binding_invalid_field" | "binding_unknown_field" | "binding_secret_forbidden";
  readonly path: string;
  readonly message: string;
}

const SELECTOR_HEX = /^0x[0-9a-fA-F]{8}$/;
const CAIP19_ASSET = /^[a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}\/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: PayswapContractWritePolicyIssue[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      issues.push({
        code: "binding_unknown_field",
        path: `${path}.${key}`,
        message: `unknown field "${key}" in contract binding`,
      });
    }
  }
}

const POSITIVE_UINT_78 = /^[1-9][0-9]{0,77}$/;
const UNLIMITED_CAP_THRESHOLD = 1n << 255n;

export function parseContractWritePolicyBlock(
  raw: unknown,
  path: string,
  issues: PayswapContractWritePolicyIssue[],
): PayswapContractWritePolicy | null {
  if (!isPlainObject(raw)) {
    issues.push({
      code: "binding_invalid_field",
      path,
      message: "writePolicy must be an object",
    });
    return null;
  }
  checkAllowedKeys(raw, ["unverifiedPolicy", "ownAddress", "allowedTokens", "rules"], path, issues);

  const unverifiedPolicy =
    raw.unverifiedPolicy === "read_only" || raw.unverifiedPolicy === "refuse_all"
      ? raw.unverifiedPolicy
      : null;
  if (unverifiedPolicy === null) {
    issues.push({
      code: "binding_invalid_field",
      path: `${path}.unverifiedPolicy`,
      message: 'unverifiedPolicy must be "read_only" or "refuse_all"',
    });
  }

  const ownAddress =
    typeof raw.ownAddress === "string" && isAddress(raw.ownAddress)
      ? getAddress(raw.ownAddress)
      : null;
  if (ownAddress === null) {
    issues.push({
      code: "binding_invalid_field",
      path: `${path}.ownAddress`,
      message: "ownAddress must be a valid EVM address",
    });
  }

  const allowedTokens: string[] = [];
  if (!Array.isArray(raw.allowedTokens) || raw.allowedTokens.length > 64) {
    issues.push({
      code: "binding_invalid_field",
      path: `${path}.allowedTokens`,
      message: "allowedTokens must be an array of at most 64 CAIP-19 asset IDs",
    });
  } else {
    const seen = new Set<string>();
    raw.allowedTokens.forEach((tok, idx) => {
      if (typeof tok !== "string" || !CAIP19_ASSET.test(tok)) {
        issues.push({
          code: "binding_invalid_field",
          path: `${path}.allowedTokens[${idx}]`,
          message: "token must be a valid CAIP-19 asset ID",
        });
      } else if (seen.has(tok)) {
        issues.push({
          code: "binding_invalid_field",
          path: `${path}.allowedTokens[${idx}]`,
          message: "duplicate token in writePolicy.allowedTokens",
        });
      } else {
        seen.add(tok);
        allowedTokens.push(tok);
      }
    });
  }

  const rulesOut: PayswapContractWriteRule[] = [];
  if (!Array.isArray(raw.rules) || raw.rules.length > 64) {
    issues.push({
      code: "binding_invalid_field",
      path: `${path}.rules`,
      message: "writePolicy.rules must be an array of at most 64 rules",
    });
  } else {
    const seenSelectors = new Set<string>();
    raw.rules.forEach((item, idx) => {
      const rp = `${path}.rules[${idx}]`;
      if (!isPlainObject(item)) {
        issues.push({ code: "binding_invalid_field", path: rp, message: "rule must be an object" });
        return;
      }
      checkAllowedKeys(
        item,
        [
          "enabled",
          "selector",
          "functionName",
          "maxAmountBaseUnits",
          "dailyMaxAmountBaseUnits",
          "allowedTokens",
          "maxSlippageBps",
          "argumentConstraints",
          "contractId",
        ],
        rp,
        issues,
      );
      let contractId: string | undefined;
      if (item.contractId !== undefined) {
        if (typeof item.contractId === "string" && /^[a-z][a-zA-Z0-9_]{0,47}$/.test(item.contractId)) {
          contractId = item.contractId;
        } else {
          issues.push({ code: "binding_invalid_field", path: rp + ".contractId", message: "contractId must be a manifest contract id" });
        }
      }
      const enabled = typeof item.enabled === "boolean" ? item.enabled : null;
      if (enabled === null) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.enabled`, message: "enabled must be boolean" });
      }
      const selector =
        typeof item.selector === "string" && SELECTOR_HEX.test(item.selector)
          ? item.selector.toLowerCase()
          : null;
      if (selector === null) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.selector`, message: "selector must be 0x + 8 hex" });
      } else if (seenSelectors.has((contractId ?? "") + ":" + selector)) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.selector`, message: contractId ? "duplicate selector " + selector + " for contractId " + contractId : "duplicate selector in writePolicy.rules" });
      } else {
        seenSelectors.add((contractId ?? "") + ":" + selector);
      }
      const functionName =
        typeof item.functionName === "string" && item.functionName.trim().length > 0 && item.functionName.length <= 128
          ? item.functionName.trim()
          : null;
      if (functionName === null) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.functionName`, message: "functionName must be a non-empty string" });
      }
      const maxStr =
        typeof item.maxAmountBaseUnits === "string" && POSITIVE_UINT_78.test(item.maxAmountBaseUnits)
          ? item.maxAmountBaseUnits
          : null;
      if (maxStr === null) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.maxAmountBaseUnits`, message: "maxAmountBaseUnits must be a positive integer string" });
      }
      const dailyStr =
        typeof item.dailyMaxAmountBaseUnits === "string" && POSITIVE_UINT_78.test(item.dailyMaxAmountBaseUnits)
          ? item.dailyMaxAmountBaseUnits
          : null;
      if (dailyStr === null) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.dailyMaxAmountBaseUnits`, message: "dailyMaxAmountBaseUnits must be a positive integer string" });
      }
      if (maxStr && dailyStr && BigInt(dailyStr) < BigInt(maxStr)) {
        issues.push({ code: "binding_invalid_field", path: `${rp}.dailyMaxAmountBaseUnits`, message: "dailyMaxAmountBaseUnits must be >= maxAmountBaseUnits" });
      }
      if (enabled && functionName) {
        const lowerFn = functionName.toLowerCase();
        if (lowerFn === "setapprovalforall") {
          issues.push({ code: "binding_invalid_field", path: `${rp}.functionName`, message: "setApprovalForAll cannot be enabled in writePolicy" });
        }
        if ((lowerFn === "approve" || lowerFn === "increaseallowance") && maxStr && dailyStr) {
          if (BigInt(maxStr) >= UNLIMITED_CAP_THRESHOLD || BigInt(dailyStr) >= UNLIMITED_CAP_THRESHOLD) {
            issues.push({ code: "binding_invalid_field", path: `${rp}.maxAmountBaseUnits`, message: "unlimited ERC-20 approval cap (>= 2^255) is forbidden" });
          }
        }
      }

      let ruleTokens: readonly string[] | undefined;
      if (item.allowedTokens !== undefined) {
        if (!Array.isArray(item.allowedTokens) || item.allowedTokens.length > 64) {
          issues.push({ code: "binding_invalid_field", path: `${rp}.allowedTokens`, message: "rule allowedTokens must be an array of at most 64 CAIP-19 IDs" });
        } else {
          const toks: string[] = [];
          const seen = new Set<string>();
          item.allowedTokens.forEach((tok, tidx) => {
            if (typeof tok !== "string" || !CAIP19_ASSET.test(tok) || seen.has(tok)) {
              issues.push({ code: "binding_invalid_field", path: `${rp}.allowedTokens[${tidx}]`, message: "invalid or duplicate rule token CAIP-19 ID" });
            } else {
              seen.add(tok);
              toks.push(tok);
            }
          });
          ruleTokens = Object.freeze(toks);
        }
      }

      let maxSlippageBps: number | undefined;
      if (item.maxSlippageBps !== undefined) {
        if (typeof item.maxSlippageBps === "number" && Number.isInteger(item.maxSlippageBps) && item.maxSlippageBps >= 1 && item.maxSlippageBps <= 5000) {
          maxSlippageBps = item.maxSlippageBps;
        } else {
          issues.push({ code: "binding_invalid_field", path: `${rp}.maxSlippageBps`, message: "maxSlippageBps must be an integer 1..5000" });
        }
      }

      let argConstraints: readonly PayswapContractArgConstraint[] | undefined;
      if (item.argumentConstraints !== undefined) {
        if (!Array.isArray(item.argumentConstraints) || item.argumentConstraints.length > 16) {
          issues.push({ code: "binding_invalid_field", path: `${rp}.argumentConstraints`, message: "argumentConstraints must be an array of at most 16 items" });
        } else {
          const parsedConstraints: PayswapContractArgConstraint[] = [];
          item.argumentConstraints.forEach((c, cidx) => {
            const cp = `${rp}.argumentConstraints[${cidx}]`;
            if (!isPlainObject(c) || typeof c.paramName !== "string" || c.paramName.trim().length === 0) {
              issues.push({ code: "binding_invalid_field", path: cp, message: "argument constraint requires non-empty paramName" });
              return;
            }
            if (c.kind === "must_equal_own_address") {
              checkAllowedKeys(c, ["paramName", "kind"], cp, issues);
              parsedConstraints.push(Object.freeze({ paramName: c.paramName.trim(), kind: "must_equal_own_address" as const }));
            } else if (c.kind === "allowlist") {
              checkAllowedKeys(c, ["paramName", "kind", "values"], cp, issues);
              if (!Array.isArray(c.values) || c.values.length === 0 || c.values.length > 64 || !c.values.every((v) => typeof v === "string" && v.length > 0)) {
                issues.push({ code: "binding_invalid_field", path: `${cp}.values`, message: "allowlist values must be a non-empty string array" });
              } else {
                parsedConstraints.push(Object.freeze({ paramName: c.paramName.trim(), kind: "allowlist" as const, values: Object.freeze([...c.values]) }));
              }
            } else {
              issues.push({ code: "binding_invalid_field", path: `${cp}.kind`, message: "invalid argument constraint kind" });
            }
          });
          argConstraints = Object.freeze(parsedConstraints);
        }
      }

      if (enabled !== null && selector && functionName && maxStr && dailyStr) {
        rulesOut.push(
          Object.freeze({
            ...(contractId ? { contractId } : {}),
            enabled,
            selector,
            functionName,
            maxAmountBaseUnits: maxStr,
            dailyMaxAmountBaseUnits: dailyStr,
            ...(ruleTokens !== undefined ? { allowedTokens: ruleTokens } : {}),
            ...(maxSlippageBps !== undefined ? { maxSlippageBps } : {}),
            ...(argConstraints !== undefined ? { argumentConstraints: argConstraints } : {}),
          }),
        );
      }
    });
  }

  if (unverifiedPolicy === null || ownAddress === null) return null;
  return Object.freeze({
    unverifiedPolicy,
    ownAddress,
    allowedTokens: Object.freeze(allowedTokens),
    rules: Object.freeze(rulesOut),
  });
}
