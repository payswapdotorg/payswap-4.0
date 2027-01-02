/**
 * PaySwap P8 — Calldata argument extraction and base-unit amount derivation for protocol bundles.
 */

import { getAddress, isAddress, type AbiFunction } from "viem";
import type { PayswapHostEncodedCall } from "@zcode/shared/payswap";

export const UINT_RE = /^[0-9]{1,78}$/;

export function isApprovalFunctionName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "approve" || lower === "increaseallowance";
}

export function tryExtractUint(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && UINT_RE.test(value)) return BigInt(value);
  return null;
}

export function formatDecodedValue(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return isAddress(value) ? getAddress(value) : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(formatDecodedValue).join(", ")}]`;
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Flatten ABI-typed call arguments (including tuple structs) into:
 * - decodedArgs: human-readable map for the approval card (e.g. "params.recipient", "spender")
 * - leafValues: leaf name (lowercased) -> raw values for policy enforcement
 */
export function extractDecodedArgs(
  abiFn: AbiFunction,
  args: readonly unknown[],
): {
  readonly decodedArgs: Record<string, string>;
  readonly leafValues: Map<string, unknown[]>;
} {
  const decodedArgs: Record<string, string> = {};
  const leafValues = new Map<string, unknown[]>();
  const addLeaf = (name: string, val: unknown) => {
    const key = name.toLowerCase();
    const list = leafValues.get(key);
    if (list) list.push(val);
    else leafValues.set(key, [val]);
  };

  for (let i = 0; i < abiFn.inputs.length; i++) {
    const inp = abiFn.inputs[i]!;
    const arg = args[i];
    const topName = inp.name || `arg${i}`;
    if (
      inp.type === "tuple" &&
      "components" in inp &&
      Array.isArray(inp.components) &&
      arg &&
      typeof arg === "object"
    ) {
      const obj = arg as Record<string, unknown>;
      for (let j = 0; j < inp.components.length; j++) {
        const comp = inp.components[j]!;
        const compName = comp.name || `field${j}`;
        const val = Array.isArray(arg) ? arg[j] : obj[compName];
        decodedArgs[`${topName}.${compName}`] = formatDecodedValue(val);
        addLeaf(compName, val);
      }
    } else {
      decodedArgs[topName] = formatDecodedValue(arg);
      addLeaf(topName, arg);
    }
  }
  return { decodedArgs, leafValues };
}

/**
 * Derives the base-unit amount directly from host-encoded ABI arguments so the model
 * can never under-report a step's spend amount.
 */
export function deriveAmountFromEncodedCall(
  abiFn: AbiFunction,
  encodedCall: PayswapHostEncodedCall,
): bigint | null {
  const fnLower = abiFn.name.trim().toLowerCase();
  const args = encodedCall.normalizedArgs;

  if (
    (fnLower === "approve" || fnLower === "increaseallowance" || fnLower === "transfer") &&
    args.length >= 2
  ) {
    return tryExtractUint(args[1]);
  }
  if (fnLower === "transferfrom" && args.length >= 3) {
    return tryExtractUint(args[2]);
  }

  const AMOUNT_NAMES = new Set(["amountin", "amount", "value", "addedvalue", "assets", "shares"]);
  for (let i = 0; i < abiFn.inputs.length; i++) {
    const param = abiFn.inputs[i]!;
    const arg = args[i];
    const pName = (param.name ?? "").toLowerCase();
    if (AMOUNT_NAMES.has(pName)) {
      const n = tryExtractUint(arg);
      if (n !== null) return n;
    }
    if (typeof arg === "object" && arg !== null && !Array.isArray(arg)) {
      const rec = arg as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        if (AMOUNT_NAMES.has(k.toLowerCase())) {
          const n = tryExtractUint(v);
          if (n !== null) return n;
        }
      }
    }
  }

  if (UINT_RE.test(encodedCall.valueBaseUnits) && BigInt(encodedCall.valueBaseUnits) > 0n) {
    return BigInt(encodedCall.valueBaseUnits);
  }

  return null;
}
