/**
 * PaySwap P8 — Smart-contract ABI classifier, typed-intent validator, host calldata
 * encoder, and read-result decoder.
 *
 * Security invariants:
 * - `view` / `pure` functions and `event` items are classified as read-only and available
 *   immediately.
 * - `nonpayable` / `payable` functions are classified as write candidates and are OFF
 *   (`enabledByDefault: false`) until the user explicitly enables them with limits.
 * - The model proposes ONLY structured typed intents (`functionName` + typed `args`).
 *   Raw calldata supplied by the model is unconditionally refused.
 * - Calldata encoding happens strictly on the host via `viem`.
 *
 * Pure & total: zero I/O, never throws on untrusted input.
 */

import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  toEventSelector,
  toFunctionSelector,
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
  type Hex,
} from "viem";
import { sha256PrefixedHex } from "./contract-adapter-binding.js";

export type PayswapContractWriteRiskFlag =
  | "erc20_approval"
  | "nft_approval_for_all"
  | "permit_signature"
  | "admin_ownership"
  | "proxy_upgrade"
  | "payable_eth_transfer";

export interface PayswapClassifiedReadOp {
  readonly name: string;
  readonly signature: string;
  readonly selector: Hex;
  readonly stateMutability: "view" | "pure" | "nonpayable";
  readonly inputs: readonly AbiParameter[];
  readonly outputs: readonly AbiParameter[];
  readonly enabledByDefault: true;
  /** True only when explicitly listed in a reviewed, signed staticCallReadSelectors set (never inferred by name). */
  readonly staticCallOnly?: true;
}

export interface PayswapClassifiedEvent {
  readonly name: string;
  readonly signature: string;
  readonly topic0: Hex;
  readonly inputs: readonly AbiParameter[];
  readonly anonymous: boolean;
}

export interface PayswapClassifiedWriteCandidate {
  readonly name: string;
  readonly signature: string;
  readonly selector: Hex;
  readonly stateMutability: "nonpayable" | "payable";
  readonly inputs: readonly AbiParameter[];
  readonly outputs: readonly AbiParameter[];
  readonly enabledByDefault: false;
  readonly riskFlags: readonly PayswapContractWriteRiskFlag[];
}

export interface PayswapClassifiedContractAbi {
  readonly abiDigest: string;
  readonly readOperations: readonly PayswapClassifiedReadOp[];
  readonly events: readonly PayswapClassifiedEvent[];
  readonly writeCandidates: readonly PayswapClassifiedWriteCandidate[];
}

export type PayswapAbiClassificationResult =
  | { readonly kind: "classified"; readonly classification: PayswapClassifiedContractAbi }
  | { readonly kind: "invalid"; readonly reason: string };

export interface PayswapContractTypedIntent {
  readonly contractAddress: string;
  readonly functionName: string;
  readonly args: readonly unknown[];
  readonly valueBaseUnits?: string;
  // Forbidden raw calldata fields (checked at runtime even if passed via untyped JSON)
  readonly data?: unknown;
  readonly calldata?: unknown;
  readonly rawCalldata?: unknown;
}

export interface PayswapHostEncodedCall {
  readonly contractAddress: string;
  readonly functionName: string;
  readonly signature: string;
  readonly selector: Hex;
  readonly stateMutability: "view" | "pure" | "nonpayable" | "payable";
  readonly normalizedArgs: readonly unknown[];
  readonly valueBaseUnits: string;
  readonly calldata: Hex;
  readonly calldataDigest: string;
}

export type PayswapTypedIntentEncodeResult =
  | { readonly kind: "encoded"; readonly encoded: PayswapHostEncodedCall }
  | {
      readonly kind: "refused";
      readonly code:
        | "raw_calldata_forbidden"
        | "invalid_contract_address"
        | "unknown_function"
        | "invalid_arguments"
        | "invalid_value"
        | "encode_failed";
      readonly message: string;
    };

export type PayswapReadDecodeResult =
  | { readonly kind: "decoded"; readonly value: unknown }
  | { readonly kind: "failed"; readonly message: string };

function formatParamType(param: AbiParameter): string {
  if (param.type.startsWith("tuple")) {
    const suffix = param.type.slice("tuple".length);
    const components = "components" in param && Array.isArray(param.components) ? param.components : [];
    return `(${components.map(formatParamType).join(",")})${suffix}`;
  }
  return param.type;
}

export function formatCanonicalSignature(name: string, inputs: readonly AbiParameter[]): string {
  return `${name}(${inputs.map(formatParamType).join(",")})`;
}

function detectWriteRiskFlags(fn: AbiFunction): readonly PayswapContractWriteRiskFlag[] {
  const flags: PayswapContractWriteRiskFlag[] = [];
  const lower = fn.name.toLowerCase();
  if (lower === "approve" || lower === "increaseallowance") {
    flags.push("erc20_approval");
  }
  if (lower === "setapprovalforall") {
    flags.push("nft_approval_for_all");
  }
  if (lower.includes("permit")) {
    flags.push("permit_signature");
  }
  if (
    lower === "transferownership" ||
    lower === "renounceownership" ||
    lower === "grantrole" ||
    lower === "setadmin"
  ) {
    flags.push("admin_ownership");
  }
  if (lower === "upgradeto" || lower === "upgradetoandcall" || lower === "changeadmin") {
    flags.push("proxy_upgrade");
  }
  if (fn.stateMutability === "payable") {
    flags.push("payable_eth_transfer");
  }
  return Object.freeze(flags);
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
}

export function computeAbiDigest(abi: Abi): string {
  return sha256PrefixedHex(canonicalizeJson(abi));
}

export function classifyContractAbi(
  rawAbi: unknown,
  options?: { readonly staticCallReadSelectors?: readonly string[] },
): PayswapAbiClassificationResult {
  if (!Array.isArray(rawAbi) || rawAbi.length === 0) {
    return { kind: "invalid", reason: "ABI must be a non-empty JSON array" };
  }

  const staticReadSet = new Set(
    (options?.staticCallReadSelectors ?? []).map((sel) => sel.toLowerCase()),
  );
  const readOperations: PayswapClassifiedReadOp[] = [];
  const events: PayswapClassifiedEvent[] = [];
  const writeCandidates: PayswapClassifiedWriteCandidate[] = [];

  for (const item of rawAbi) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { kind: "invalid", reason: "ABI contains non-object entry" };
    }
    const entry = item as Record<string, unknown>;
    const type = entry.type;

    if (type === "function") {
      const fn = item as AbiFunction;
      if (typeof fn.name !== "string" || fn.name.length === 0 || !Array.isArray(fn.inputs)) {
        return { kind: "invalid", reason: "ABI function entry missing name or inputs" };
      }
      const signature = formatCanonicalSignature(fn.name, fn.inputs);
      const selector = toFunctionSelector(fn).toLowerCase() as Hex;
      const mut = fn.stateMutability;

      if (mut === "view" || mut === "pure") {
        readOperations.push(
          Object.freeze({
            name: fn.name,
            signature,
            selector,
            stateMutability: mut,
            inputs: Object.freeze([...fn.inputs]),
            outputs: Object.freeze([...(fn.outputs ?? [])]),
            enabledByDefault: true as const,
          }),
        );
      } else if (mut === "nonpayable" && staticReadSet.has(selector)) {
        readOperations.push(
          Object.freeze({
            name: fn.name,
            signature,
            selector,
            stateMutability: "nonpayable" as const,
            inputs: Object.freeze([...fn.inputs]),
            outputs: Object.freeze([...(fn.outputs ?? [])]),
            enabledByDefault: true as const,
            staticCallOnly: true as const,
          }),
        );
      } else if (mut === "nonpayable" || mut === "payable") {
        writeCandidates.push(
          Object.freeze({
            name: fn.name,
            signature,
            selector,
            stateMutability: mut,
            inputs: Object.freeze([...fn.inputs]),
            outputs: Object.freeze([...(fn.outputs ?? [])]),
            enabledByDefault: false as const,
            riskFlags: detectWriteRiskFlags(fn),
          }),
        );
      } else {
        return { kind: "invalid", reason: `unsupported stateMutability on ${fn.name}` };
      }
    } else if (type === "event") {
      const ev = item as AbiEvent;
      if (typeof ev.name !== "string" || ev.name.length === 0 || !Array.isArray(ev.inputs)) {
        return { kind: "invalid", reason: "ABI event entry missing name or inputs" };
      }
      const signature = formatCanonicalSignature(ev.name, ev.inputs);
      const topic0 = toEventSelector(ev).toLowerCase() as Hex;
      events.push(
        Object.freeze({
          name: ev.name,
          signature,
          topic0,
          inputs: Object.freeze([...ev.inputs]),
          anonymous: Boolean(ev.anonymous),
        }),
      );
    }
  }

  return {
    kind: "classified",
    classification: Object.freeze({
      abiDigest: computeAbiDigest(rawAbi as Abi),
      readOperations: Object.freeze(readOperations),
      events: Object.freeze(events),
      writeCandidates: Object.freeze(writeCandidates),
    }),
  };
}

const NON_NEGATIVE_INT_STRING = /^(0|[1-9][0-9]{0,77})$/;
const SIGNED_INT_STRING = /^-?(0|[1-9][0-9]{0,77})$/;
const HEX_BYTES = /^0x([0-9a-fA-F]{2})*$/;

function coerceArg(param: AbiParameter, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const t = param.type;

  if (t.endsWith("]")) {
    if (!Array.isArray(value)) {
      return { ok: false, error: `expected array for ${param.name || t}` };
    }
    const baseType = t.slice(0, t.lastIndexOf("["));
    const elemParam: AbiParameter = { ...param, type: baseType } as AbiParameter;
    const out: unknown[] = [];
    for (const el of value) {
      const res = coerceArg(elemParam, el);
      if (!res.ok) return res;
      out.push(res.value);
    }
    return { ok: true, value: out };
  }

  if (t === "address") {
    if (typeof value !== "string" || !isAddress(value)) {
      return { ok: false, error: `invalid EVM address for ${param.name || "address"}` };
    }
    return { ok: true, value: getAddress(value) };
  }

  if (t === "bool") {
    if (typeof value !== "boolean") {
      return { ok: false, error: `expected boolean for ${param.name || "bool"}` };
    }
    return { ok: true, value };
  }

  if (t === "string") {
    if (typeof value !== "string") {
      return { ok: false, error: `expected string for ${param.name || "string"}` };
    }
    return { ok: true, value };
  }

  if (t === "bytes" || /^bytes([1-9]|[12][0-9]|3[0-2])$/.test(t)) {
    if (typeof value !== "string" || !HEX_BYTES.test(value)) {
      return { ok: false, error: `expected 0x-hex bytes for ${param.name || t}` };
    }
    if (t !== "bytes") {
      const byteLen = Number(t.slice("bytes".length));
      if ((value.length - 2) / 2 !== byteLen) {
        return { ok: false, error: `expected exactly ${byteLen} bytes for ${param.name || t}` };
      }
    }
    return { ok: true, value: value as Hex };
  }

  if (/^uint([0-9]+)?$/.test(t)) {
    if (typeof value === "bigint") {
      if (value < 0n) return { ok: false, error: `negative value for ${t}` };
      return { ok: true, value };
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      return { ok: true, value: BigInt(value) };
    }
    if (typeof value === "string" && NON_NEGATIVE_INT_STRING.test(value)) {
      return { ok: true, value: BigInt(value) };
    }
    return { ok: false, error: `expected non-negative integer for ${param.name || t}` };
  }

  if (/^int([0-9]+)?$/.test(t)) {
    if (typeof value === "bigint") return { ok: true, value };
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      return { ok: true, value: BigInt(value) };
    }
    if (typeof value === "string" && SIGNED_INT_STRING.test(value)) {
      return { ok: true, value: BigInt(value) };
    }
    return { ok: false, error: `expected integer for ${param.name || t}` };
  }

  if (t === "tuple" && "components" in param && Array.isArray(param.components)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, error: `expected object for tuple ${param.name || "tuple"}` };
    }
    const inputObj = value as Record<string, unknown>;
    const outObj: Record<string, unknown> = {};
    for (const comp of param.components) {
      if (!comp.name || !(comp.name in inputObj)) {
        return { ok: false, error: `missing tuple field ${comp.name ?? "<unnamed>"}` };
      }
      const res = coerceArg(comp, inputObj[comp.name]);
      if (!res.ok) return res;
      outObj[comp.name] = res.value;
    }
    return { ok: true, value: outObj };
  }

  return { ok: false, error: `unsupported Solidity type "${t}"` };
}

export function serializeDecodedAbiValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(serializeDecodedAbiValue);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeDecodedAbiValue(v);
    }
    return out;
  }
  return value;
}

export function validateAndEncodeTypedIntent(input: {
  readonly abi: Abi;
  readonly intent: PayswapContractTypedIntent;
}): PayswapTypedIntentEncodeResult {
  const { abi, intent } = input;

  // Hard invariant: never accept raw calldata from the model.
  if (
    intent.data !== undefined ||
    intent.calldata !== undefined ||
    intent.rawCalldata !== undefined
  ) {
    return {
      kind: "refused",
      code: "raw_calldata_forbidden",
      message: "raw calldata is forbidden; model must propose typed functionName and args only",
    };
  }

  if (typeof intent.contractAddress !== "string" || !isAddress(intent.contractAddress)) {
    return {
      kind: "refused",
      code: "invalid_contract_address",
      message: "contractAddress must be a valid EVM address",
    };
  }
  const normalizedAddress = getAddress(intent.contractAddress);

  const valueBaseUnits = intent.valueBaseUnits ?? "0";
  if (typeof valueBaseUnits !== "string" || !NON_NEGATIVE_INT_STRING.test(valueBaseUnits)) {
    return {
      kind: "refused",
      code: "invalid_value",
      message: "valueBaseUnits must be a non-negative integer string",
    };
  }

  const fnItems = abi.filter(
    (item): item is AbiFunction => item.type === "function" && item.name === intent.functionName,
  );
  if (fnItems.length === 0) {
    return {
      kind: "refused",
      code: "unknown_function",
      message: `function "${intent.functionName}" does not exist in contract ABI`,
    };
  }

  const matchingFn = fnItems.find((fn) => fn.inputs.length === intent.args.length);
  if (!matchingFn) {
    return {
      kind: "refused",
      code: "invalid_arguments",
      message: `function "${intent.functionName}" argument count mismatch (got ${intent.args.length})`,
    };
  }

  if (matchingFn.stateMutability !== "payable" && BigInt(valueBaseUnits) > 0n) {
    return {
      kind: "refused",
      code: "invalid_value",
      message: `non-payable function "${intent.functionName}" cannot carry native value`,
    };
  }

  const coercedArgs: unknown[] = [];
  for (let i = 0; i < matchingFn.inputs.length; i++) {
    const res = coerceArg(matchingFn.inputs[i]!, intent.args[i]);
    if (!res.ok) {
      return {
        kind: "refused",
        code: "invalid_arguments",
        message: res.error,
      };
    }
    coercedArgs.push(res.value);
  }

  try {
    const calldata = encodeFunctionData({
      abi: [matchingFn],
      functionName: matchingFn.name,
      args: coercedArgs,
    });
    const selector = toFunctionSelector(matchingFn).toLowerCase() as Hex;
    const signature = formatCanonicalSignature(matchingFn.name, matchingFn.inputs);

    return {
      kind: "encoded",
      encoded: Object.freeze({
        contractAddress: normalizedAddress,
        functionName: matchingFn.name,
        signature,
        selector,
        stateMutability: matchingFn.stateMutability as "view" | "pure" | "nonpayable" | "payable",
        normalizedArgs: Object.freeze(coercedArgs.map(serializeDecodedAbiValue)),
        valueBaseUnits,
        calldata,
        calldataDigest: sha256PrefixedHex(calldata),
      }),
    };
  } catch (err) {
    return {
      kind: "refused",
      code: "encode_failed",
      message: err instanceof Error ? err.message : "ABI encoding failed",
    };
  }
}

export function decodeContractReadResult(input: {
  readonly abi: Abi;
  readonly functionName: string;
  readonly data: Hex;
}): PayswapReadDecodeResult {
  try {
    const decoded = decodeFunctionResult({
      abi: input.abi,
      functionName: input.functionName,
      data: input.data,
    });
    return { kind: "decoded", value: serializeDecodedAbiValue(decoded) };
  } catch (err) {
    return {
      kind: "failed",
      message: err instanceof Error ? err.message : "ABI result decoding failed",
    };
  }
}
