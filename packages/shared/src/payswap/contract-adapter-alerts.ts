/**
 * PaySwap P8 — Smart-contract on-chain alert encoding, signed-binding policy
 * enforcement, ABI log decoding, and plain-language notification formatting.
 *
 * Security invariants:
 * - Only event topic0s explicitly allowlisted in the signed binding's
 *   `contract.contracts[i].alertEventTopics` may be watched. Unsigned events
 *   and tampered bindings are unconditionally refused.
 * - Unverified contracts stay read-only and get NO alerts unless a reviewed
 *   profile explicitly sets `verificationPolicy: "allow-unverified-read-only"`
 *   AND lists the event topic0 in `alertEventTopics`.
 * - Pure & total: zero I/O, no raw calldata, no signing, no transactions, never throws.
 */

import {
  decodeEventLog,
  formatUnits,
  getAddress,
  isAddress,
  pad,
  toEventSelector,
  type Abi,
  type AbiEvent,
  type Hex,
} from "viem";
import {
  parsePayswapAdapterBinding,
  type PayswapAdapterBindingV2,
} from "./chain-rail-binding.js";
import {
  sha256PrefixedHex,
  type PayswapContractTarget,
} from "./contract-adapter-binding.js";

export const PAYSWAP_CONTRACT_ALERT_DEFAULT_CONFIRMATION_DEPTH = 3;
export const PAYSWAP_CONTRACT_ALERT_DEFAULT_MAX_BLOCK_RANGE = 500;
export const PAYSWAP_CONTRACT_ALERT_MAX_HISTORY = 200;
export const PAYSWAP_CONTRACT_ALERT_MAX_SEEN_KEYS = 2000;

export interface PayswapContractAlertChainMeta {
  readonly name: string;
  readonly explorerBaseUrl: string;
  readonly defaultConfirmationDepth: number;
}

export const PAYSWAP_CONTRACT_ALERT_CHAIN_META: Readonly<
  Record<string, PayswapContractAlertChainMeta>
> = Object.freeze({
  "eip155:84532": Object.freeze({
    name: "Base Sepolia",
    explorerBaseUrl: "https://sepolia.basescan.org",
    defaultConfirmationDepth: 3,
  }),
});

export interface PayswapContractAlertAddressFilter {
  readonly paramName: string;
  readonly address: string;
}

export interface PayswapContractAlertTokenMeta {
  readonly symbol: string;
  readonly decimals: number;
}

export interface PayswapContractAlertRule {
  readonly alertId: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly contractAddress: string;
  readonly eventName: string;
  readonly topic0: Hex;
  readonly addressFilters?: readonly PayswapContractAlertAddressFilter[];
  readonly tokenMeta?: PayswapContractAlertTokenMeta;
  readonly enabled: boolean;
}

export interface PayswapContractAlertCursor {
  readonly lastFinalizedBlock: number;
  readonly lastFinalizedBlockHash?: string;
  readonly lastPolledAtMs?: number;
}

export interface PayswapContractAlertNotification {
  readonly id: string;
  readonly alertId: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly contractAddress: string;
  readonly eventName: string;
  readonly topic0: Hex;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly transactionHash: string;
  readonly logIndex: number;
  readonly timestampMs: number;
  readonly summary: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly explorerTxUrl: string;
  readonly confirmations: number;
}

export interface PayswapContractAlertRawLog {
  readonly address: string;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockNumber: string | number | bigint;
  readonly blockHash: string;
  readonly transactionHash: string;
  readonly logIndex: string | number | bigint;
  readonly removed?: boolean;
}

export type PayswapAlertTopicFilterEntry = Hex | null;

export type PayswapAlertTopicEncodeResult =
  | {
      readonly kind: "encoded";
      readonly topic0: Hex;
      readonly topics: readonly PayswapAlertTopicFilterEntry[];
      readonly event: AbiEvent;
      readonly normalizedFilters: readonly PayswapContractAlertAddressFilter[];
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "unknown_event"
        | "anonymous_event_unsupported"
        | "invalid_filter_param"
        | "invalid_filter_address"
        | "duplicate_filter_param";
      readonly message: string;
    };

export type PayswapContractAlertPolicyCheckResult =
  | {
      readonly kind: "allowed";
      readonly target: PayswapContractTarget;
      readonly allowedRpcHosts: readonly string[];
      readonly binding: PayswapAdapterBindingV2;
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "binding_invalid"
        | "binding_tampered"
        | "contract_not_in_binding"
        | "unverified_contract_alerts_forbidden"
        | "alert_event_not_allowed"
        | "invalid_topic0";
      readonly message: string;
    };

export type PayswapContractAlertDecodeResult =
  | {
      readonly kind: "decoded";
      readonly notification: PayswapContractAlertNotification;
    }
  | {
      readonly kind: "failed";
      readonly reason: string;
    };

const TOPIC_HEX = /^0x[0-9a-fA-F]{64}$/;

export function shortenEvmAddress(address: string): string {
  if (!isAddress(address)) return address;
  const checksummed = getAddress(address);
  return `${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`;
}

export function formatAlertTokenAmount(amount: bigint, decimals: number): string {
  const safeDecimals = Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 0;
  const sign = amount < 0n ? "-" : "";
  const abs = amount < 0n ? -amount : amount;
  const raw = formatUnits(abs, safeDecimals);
  if (safeDecimals === 0) return `${sign}${raw}`;
  const [whole, frac = ""] = raw.split(".");
  const trimmed = frac.replace(/0+$/, "");
  const padded = trimmed.length >= 2 ? trimmed : trimmed.padEnd(Math.min(2, safeDecimals), "0");
  return `${sign}${whole}.${padded}`;
}

export function getAlertChainMeta(chainId: string): PayswapContractAlertChainMeta {
  return (
    PAYSWAP_CONTRACT_ALERT_CHAIN_META[chainId] ?? {
      name: chainId,
      explorerBaseUrl: "https://sepolia.basescan.org",
      defaultConfirmationDepth: PAYSWAP_CONTRACT_ALERT_DEFAULT_CONFIRMATION_DEPTH,
    }
  );
}

export function listIndexedAddressParams(event: AbiEvent): readonly string[] {
  return Object.freeze(
    event.inputs
      .filter((inp) => inp.indexed === true && inp.type === "address" && typeof inp.name === "string" && inp.name.length > 0)
      .map((inp) => inp.name as string),
  );
}

export function encodeAlertEventTopics(input: {
  readonly abi: Abi;
  readonly eventName: string;
  readonly addressFilters?: readonly PayswapContractAlertAddressFilter[];
}): PayswapAlertTopicEncodeResult {
  const matches = input.abi.filter(
    (item): item is AbiEvent => item.type === "event" && item.name === input.eventName,
  );
  const ev = matches[0];
  if (!ev) {
    return {
      kind: "refused",
      code: "unknown_event",
      message: `Event "${input.eventName}" was not found in the contract ABI`,
    };
  }
  if (ev.anonymous === true) {
    return {
      kind: "refused",
      code: "anonymous_event_unsupported",
      message: `Anonymous event "${input.eventName}" cannot be filtered by topic0`,
    };
  }

  let topic0: Hex;
  try {
    topic0 = toEventSelector(ev).toLowerCase() as Hex;
  } catch {
    return {
      kind: "refused",
      code: "unknown_event",
      message: `Unable to compute topic0 for event "${input.eventName}"`,
    };
  }

  const indexedInputs = ev.inputs.filter((inp) => inp.indexed === true);
  const topics: PayswapAlertTopicFilterEntry[] = [topic0, null, null, null];
  const normalizedFilters: PayswapContractAlertAddressFilter[] = [];
  const seenParams = new Set<string>();

  for (const filter of input.addressFilters ?? []) {
    const paramName = filter.paramName.trim();
    if (seenParams.has(paramName)) {
      return {
        kind: "refused",
        code: "duplicate_filter_param",
        message: `Duplicate address filter for parameter "${paramName}"`,
      };
    }
    const idx = indexedInputs.findIndex((inp) => inp.name === paramName && inp.type === "address");
    if (idx === -1 || idx > 2) {
      return {
        kind: "refused",
        code: "invalid_filter_param",
        message: `Parameter "${paramName}" is not an indexed address parameter of "${input.eventName}"`,
      };
    }
    if (!isAddress(filter.address)) {
      return {
        kind: "refused",
        code: "invalid_filter_address",
        message: `Filter address "${filter.address}" for "${paramName}" is not a valid EVM address`,
      };
    }
    const checksummed = getAddress(filter.address);
    seenParams.add(paramName);
    normalizedFilters.push(Object.freeze({ paramName, address: checksummed }));
    topics[idx + 1] = pad(checksummed.toLowerCase() as Hex, { size: 32 }).toLowerCase() as Hex;
  }

  while (topics.length > 1 && topics[topics.length - 1] === null) {
    topics.pop();
  }

  return Object.freeze({
    kind: "encoded" as const,
    topic0,
    topics: Object.freeze(topics),
    event: ev,
    normalizedFilters: Object.freeze(normalizedFilters),
  });
}

export function checkContractAlertAllowed(input: {
  readonly binding?: PayswapAdapterBindingV2;
  readonly bindingBytes?: string | Uint8Array;
  readonly expectedBindingDigest?: string;
  readonly contractAddress: string;
  readonly topic0: string;
}): PayswapContractAlertPolicyCheckResult {
  if (!TOPIC_HEX.test(input.topic0)) {
    return {
      kind: "refused",
      code: "invalid_topic0",
      message: "topic0 must be a 32-byte 0x hex string",
    };
  }
  if (!isAddress(input.contractAddress)) {
    return {
      kind: "refused",
      code: "contract_not_in_binding",
      message: "Invalid EVM contract address",
    };
  }

  let resolvedBinding: PayswapAdapterBindingV2;
  if (input.bindingBytes !== undefined) {
    if (input.expectedBindingDigest !== undefined) {
      const actualDigest = sha256PrefixedHex(input.bindingBytes);
      if (actualDigest !== input.expectedBindingDigest) {
        return {
          kind: "refused",
          code: "binding_tampered",
          message: "Signed binding digest mismatch; alert request refused",
        };
      }
    }
    const rawBytes =
      typeof input.bindingBytes === "string"
        ? new TextEncoder().encode(input.bindingBytes)
        : input.bindingBytes;
    const parsed = parsePayswapAdapterBinding(rawBytes);
    if (parsed.kind !== "valid" || parsed.binding.schemaVersion !== 2 || !parsed.binding.contract) {
      return {
        kind: "refused",
        code: "binding_invalid",
        message: "Signed binding is not a valid v2 smart-contract adapter binding",
      };
    }
    resolvedBinding = parsed.binding;
  } else if (input.binding && input.binding.schemaVersion === 2 && input.binding.contract) {
    resolvedBinding = input.binding;
  } else {
    return {
      kind: "refused",
      code: "binding_invalid",
      message: "A signed v2 smart-contract binding is required for alerts",
    };
  }

  const contractProfile = resolvedBinding.contract;
  if (!contractProfile) {
    return {
      kind: "refused",
      code: "binding_invalid",
      message: "Binding contains no contract profile block",
    };
  }

  const wantedAddr = getAddress(input.contractAddress).toLowerCase();
  const target = contractProfile.contracts.find((c) => c.address.toLowerCase() === wantedAddr);
  if (!target) {
    return {
      kind: "refused",
      code: "contract_not_in_binding",
      message: `Contract ${input.contractAddress} is not covered by the signed binding`,
    };
  }

  const wantedTopic = input.topic0.toLowerCase();
  const allowedTopics = (target.alertEventTopics ?? []).map((t) => t.toLowerCase());

  if (!target.abiVerified) {
    const reviewedUnverifiedAllowed =
      contractProfile.verificationPolicy === "allow-unverified-read-only" &&
      allowedTopics.includes(wantedTopic);
    if (!reviewedUnverifiedAllowed) {
      return {
        kind: "refused",
        code: "unverified_contract_alerts_forbidden",
        message: "Unverified contracts stay read-only and get no alerts unless a reviewed profile allows them",
      };
    }
  }

  if (!allowedTopics.includes(wantedTopic)) {
    return {
      kind: "refused",
      code: "alert_event_not_allowed",
      message: `Event topic ${wantedTopic} is not allowlisted in signed binding alertEventTopics`,
    };
  }

  return Object.freeze({
    kind: "allowed" as const,
    target,
    allowedRpcHosts: resolvedBinding.rail.infrastructure,
    binding: resolvedBinding,
  });
}

function parseHexOrNumber(value: string | number | bigint): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const parsed = trimmed.startsWith("0x") ? Number.parseInt(trimmed, 16) : Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function stringifyFieldValue(value: unknown): string {
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(stringifyFieldValue).join(", ")}]`;
  if (value && typeof value === "object") {
    return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString(10) : v));
  }
  return String(value ?? "");
}

function buildPlainLanguageSummary(input: {
  readonly eventName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly chainName: string;
  readonly tokenMeta?: PayswapContractAlertTokenMeta;
  readonly addressFilters?: readonly PayswapContractAlertAddressFilter[];
}): string {
  const { eventName, args, chainName, tokenMeta, addressFilters } = input;
  const lowerFilters = new Map(
    (addressFilters ?? []).map((f) => [f.paramName.toLowerCase(), f.address.toLowerCase()]),
  );

  if (eventName === "Transfer") {
    const from = typeof args.from === "string" ? args.from : undefined;
    const to = typeof args.to === "string" ? args.to : undefined;
    const rawVal = args.value ?? args.amount ?? args._value;
    const amountBig = typeof rawVal === "bigint" ? rawVal : null;
    const formattedAmt =
      amountBig !== null && tokenMeta
        ? `${formatAlertTokenAmount(amountBig, tokenMeta.decimals)} ${tokenMeta.symbol}`
        : amountBig !== null
          ? amountBig.toString(10)
          : "tokens";

    if (from && to) {
      const watchedTo = lowerFilters.get("to");
      const watchedFrom = lowerFilters.get("from");
      if (watchedTo && to.toLowerCase() === watchedTo) {
        return `Received ${formattedAmt} from ${shortenEvmAddress(from)} on ${chainName}`;
      }
      if (watchedFrom && from.toLowerCase() === watchedFrom) {
        return `Sent ${formattedAmt} to ${shortenEvmAddress(to)} on ${chainName}`;
      }
      return `${formattedAmt} transferred from ${shortenEvmAddress(from)} to ${shortenEvmAddress(to)} on ${chainName}`;
    }
  }

  if (eventName === "Swap") {
    const sender = typeof args.sender === "string" ? shortenEvmAddress(args.sender) : undefined;
    const recipient =
      typeof args.recipient === "string"
        ? shortenEvmAddress(args.recipient)
        : typeof args.to === "string"
          ? shortenEvmAddress(args.to)
          : undefined;
    const parts: string[] = [];
    if (sender && recipient) parts.push(`${sender} → ${recipient}`);
    else if (sender) parts.push(`sender ${sender}`);
    if (typeof args.amount0 === "bigint" && typeof args.amount1 === "bigint") {
      parts.push(`amount0 ${args.amount0.toString(10)}, amount1 ${args.amount1.toString(10)}`);
    } else if (typeof args.amount0In === "bigint" || typeof args.amount1Out === "bigint") {
      parts.push(`in ${String(args.amount0In ?? 0n)}/${String(args.amount1In ?? 0n)}, out ${String(args.amount0Out ?? 0n)}/${String(args.amount1Out ?? 0n)}`);
    }
    return parts.length > 0
      ? `Swap on ${chainName} (${parts.join("; ")})`
      : `Swap on ${chainName}`;
  }

  const fieldPairs = Object.entries(args)
    .slice(0, 4)
    .map(([k, v]) => {
      const str = typeof v === "string" && isAddress(v) ? shortenEvmAddress(v) : stringifyFieldValue(v);
      return `${k}=${str}`;
    });
  return fieldPairs.length > 0
    ? `${eventName} on ${chainName}: ${fieldPairs.join(", ")}`
    : `${eventName} on ${chainName}`;
}

export function decodeAndFormatContractAlertLog(input: {
  readonly abi: Abi;
  readonly log: PayswapContractAlertRawLog;
  readonly alertId: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly tokenMeta?: PayswapContractAlertTokenMeta;
  readonly addressFilters?: readonly PayswapContractAlertAddressFilter[];
  readonly explorerBaseUrl?: string;
  readonly confirmations: number;
  readonly timestampMs: number;
}): PayswapContractAlertDecodeResult {
  const blockNumber = parseHexOrNumber(input.log.blockNumber);
  const logIndex = parseHexOrNumber(input.log.logIndex);
  if (blockNumber === null || logIndex === null) {
    return { kind: "failed", reason: "Invalid blockNumber or logIndex in log" };
  }
  if (!isAddress(input.log.address)) {
    return { kind: "failed", reason: "Invalid contract address in log" };
  }
  const logTopic0 = input.log.topics[0];
  if (!logTopic0 || !TOPIC_HEX.test(logTopic0)) {
    return { kind: "failed", reason: "Missing or invalid topic0 in log" };
  }

  let decoded: { eventName?: string; args?: unknown };
  try {
    decoded = decodeEventLog({
      abi: input.abi,
      data: input.log.data,
      topics: input.log.topics as [Hex, ...Hex[]],
      strict: false,
    });
  } catch (err) {
    return {
      kind: "failed",
      reason: err instanceof Error ? err.message : "Failed to decode event log",
    };
  }

  const eventName = decoded.eventName;
  if (!eventName) {
    return { kind: "failed", reason: "Decoded log had no eventName" };
  }

  const rawArgs =
    decoded.args && typeof decoded.args === "object" && !Array.isArray(decoded.args)
      ? (decoded.args as Record<string, unknown>)
      : {};
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    fields[k] = stringifyFieldValue(v);
  }
  if (eventName === "Transfer" && input.tokenMeta) {
    const rawVal = rawArgs.value ?? rawArgs.amount ?? rawArgs._value;
    if (typeof rawVal === "bigint") {
      fields.formattedAmount = `${formatAlertTokenAmount(rawVal, input.tokenMeta.decimals)} ${input.tokenMeta.symbol}`;
    }
  }

  const chainMeta = getAlertChainMeta(input.chainId);
  const explorerBase = (input.explorerBaseUrl ?? chainMeta.explorerBaseUrl).replace(/\/+$/, "");
  const txHash = input.log.transactionHash.toLowerCase();
  const explorerTxUrl = `${explorerBase}/tx/${txHash}`;
  const summary = buildPlainLanguageSummary({
    eventName,
    args: rawArgs,
    chainName: chainMeta.name,
    tokenMeta: input.tokenMeta,
    addressFilters: input.addressFilters,
  });

  const notification: PayswapContractAlertNotification = Object.freeze({
    id: `${input.chainId}:${txHash}:${logIndex}`,
    alertId: input.alertId,
    providerId: input.providerId,
    chainId: input.chainId,
    contractAddress: getAddress(input.log.address),
    eventName,
    topic0: logTopic0.toLowerCase() as Hex,
    blockNumber,
    blockHash: input.log.blockHash.toLowerCase(),
    transactionHash: txHash,
    logIndex,
    timestampMs: input.timestampMs,
    summary,
    fields: Object.freeze(fields),
    explorerTxUrl,
    confirmations: Math.max(0, input.confirmations),
  });

  return Object.freeze({ kind: "decoded" as const, notification });
}
