/**
 * PaySwap P8 — Runtime smart-contract write gate & durable daily spend ledger.
 *
 * Security invariants:
 * - Loads per-function write limits exclusively from the verified, signed binding v2
 *   `contract.writePolicy` (covered by `bindingDigest` and the reviewer's Ed25519 signature).
 * - Refuses any enabled write function that lacks a signed policy rule.
 * - Runs `evaluateContractWritePolicy` BEFORE simulation and BEFORE constructing an approval card.
 * - Enforces cumulative daily caps using an atomically persisted ledger that survives restarts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAddress, isAddress, type Abi, type AbiFunction } from "viem";
import {
  buildContractCallApprovalCard,
  computeAbiDigest,
  evaluateContractWritePolicy,
  parsePayswapAdapterBinding,
  validateAndEncodeTypedIntent,
  type PayswapContractApprovalCardPresentation,
  type PayswapErc7730DisplayMetadata,
  type PayswapContractSimulationResult,
  type PayswapContractTypedIntent,
  type PayswapContractWritePolicyRefusalCode,
  type PayswapHostEncodedCall,
} from "@zcode/shared/payswap";
import type { PayswapContractSimulator } from "./simulator.js";

export interface PayswapContractSpendRecord {
  readonly idempotencyKey: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly contractAddress: string;
  readonly selector: string;
  readonly utcDate: string; // YYYY-MM-DD
  readonly amountBaseUnits: string;
  readonly state: "reserved" | "committed" | "failed";
  readonly recordedAt: string;
}

interface SpendLedgerSnapshot {
  schemaVersion: 1;
  records: PayswapContractSpendRecord[];
}

export interface PayswapContractDailySpendLedger {
  getDailySpentBaseUnits(query: {
    readonly providerId: string;
    readonly chainId: string;
    readonly contractAddress: string;
    readonly selector: string;
    readonly utcDate: string;
  }): string;
  getProtocolDailySpentBaseUnits?(query: {
    readonly providerId: string;
    readonly chainId: string;
    readonly utcDate: string;
  }): string;
  reserveSpend(entry: {
    readonly idempotencyKey: string;
    readonly providerId: string;
    readonly chainId: string;
    readonly contractAddress: string;
    readonly selector: string;
    readonly utcDate: string;
    readonly amountBaseUnits: string;
    readonly dailyMaxAmountBaseUnits: string;
    readonly recordedAt: string;
  }):
    | { readonly kind: "reserved"; readonly record: PayswapContractSpendRecord; readonly cumulativeSpentBaseUnits: string }
    | { readonly kind: "refused"; readonly code: "duplicate_idempotency_key" | "exceeds_daily_limit"; readonly message: string };
  finalizeSpend(idempotencyKey: string, state: "committed" | "failed"): PayswapContractSpendRecord | null;
  reload(): void;
}

function emptySpendSnapshot(): SpendLedgerSnapshot {
  return { schemaVersion: 1, records: [] };
}

export function createPayswapContractDailySpendLedger(options?: {
  readonly filePath?: string;
}): PayswapContractDailySpendLedger {
  const filePath = options?.filePath;
  let snapshot: SpendLedgerSnapshot = emptySpendSnapshot();

  function load(): void {
    if (!filePath || !existsSync(filePath)) {
      snapshot = emptySpendSnapshot();
      return;
    }
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SpendLedgerSnapshot>;
    if (raw.schemaVersion !== 1 || !Array.isArray(raw.records)) {
      throw new Error("corrupt contract daily spend ledger snapshot");
    }
    snapshot = {
      schemaVersion: 1,
      records: [...raw.records],
    };
  }

  function persist(): void {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    renameSync(tmpPath, filePath);
  }

  load();

  function sumSpent(query: {
    readonly providerId: string;
    readonly chainId: string;
    readonly contractAddress: string;
    readonly selector: string;
    readonly utcDate: string;
  }): bigint {
    const addrLower = query.contractAddress.toLowerCase();
    const selLower = query.selector.toLowerCase();
    let total = 0n;
    for (const r of snapshot.records) {
      if (
        r.state !== "failed" &&
        r.providerId === query.providerId &&
        r.chainId === query.chainId &&
        r.contractAddress.toLowerCase() === addrLower &&
        r.selector.toLowerCase() === selLower &&
        r.utcDate === query.utcDate
      ) {
        total += BigInt(r.amountBaseUnits);
      }
    }
    return total;
  }

  return {
    getDailySpentBaseUnits(query) {
      return sumSpent(query).toString();
    },

    getProtocolDailySpentBaseUnits(query) {
      let total = 0n;
      for (const r of snapshot.records) {
        if (
          r.state !== "failed" &&
          r.providerId === query.providerId &&
          r.chainId === query.chainId &&
          r.utcDate === query.utcDate &&
          /^[0-9]{1,78}$/.test(r.amountBaseUnits)
        ) {
          total += BigInt(r.amountBaseUnits);
        }
      }
      return total.toString();
    },

    reserveSpend(entry) {
      if (snapshot.records.some((r) => r.idempotencyKey === entry.idempotencyKey)) {
        return {
          kind: "refused",
          code: "duplicate_idempotency_key",
          message: `Duplicate contract write idempotencyKey: ${entry.idempotencyKey}`,
        };
      }
      const spent = sumSpent(entry);
      const requested = BigInt(entry.amountBaseUnits);
      const dailyMax = BigInt(entry.dailyMaxAmountBaseUnits);
      if (spent + requested > dailyMax) {
        return {
          kind: "refused",
          code: "exceeds_daily_limit",
          message: `Cumulative daily spend ${(spent + requested).toString()} exceeds signed daily limit ${dailyMax.toString()}`,
        };
      }
      const record: PayswapContractSpendRecord = Object.freeze({
        idempotencyKey: entry.idempotencyKey,
        providerId: entry.providerId,
        chainId: entry.chainId,
        contractAddress: isAddress(entry.contractAddress)
          ? getAddress(entry.contractAddress)
          : entry.contractAddress,
        selector: entry.selector.toLowerCase(),
        utcDate: entry.utcDate,
        amountBaseUnits: requested.toString(),
        state: "reserved",
        recordedAt: entry.recordedAt,
      });
      snapshot.records.push(record);
      persist();
      return {
        kind: "reserved",
        record,
        cumulativeSpentBaseUnits: (spent + requested).toString(),
      };
    },

    finalizeSpend(idempotencyKey, state) {
      const idx = snapshot.records.findIndex((r) => r.idempotencyKey === idempotencyKey);
      if (idx < 0) return null;
      const updated: PayswapContractSpendRecord = Object.freeze({
        ...snapshot.records[idx]!,
        state,
      });
      snapshot.records[idx] = updated;
      persist();
      return updated;
    },

    reload() {
      load();
    },
  };
}

export type PayswapContractWritePrepareRefusalCode =
  | "invalid_binding"
  | "contract_not_in_binding"
  | "abi_digest_mismatch"
  | "amount_derivation_failed"
  | "amount_mismatch"
  | "missing_signed_write_policy"
  | "static_read_cannot_be_sent"
  | "raw_calldata_forbidden"
  | "invalid_contract_address"
  | "unknown_function"
  | "invalid_arguments"
  | "invalid_value"
  | "encode_failed"
  | "simulation_failed"
  | "approval_card_refused"
  | PayswapContractWritePolicyRefusalCode;

export type PayswapContractWritePrepareResult =
  | {
      readonly kind: "ready_for_approval";
      readonly encodedCall: PayswapHostEncodedCall;
      readonly simulation: PayswapContractSimulationResult;
      readonly approvalCard: PayswapContractApprovalCardPresentation;
      readonly dailySpentBeforeBaseUnits: string;
      readonly dailyMaxAmountBaseUnits: string;
      readonly utcDate: string;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapContractWritePrepareRefusalCode;
      readonly message: string;
    };

/**
 * Runtime contract write preparation gate.
 * Loads the signed writePolicy from bindingBytes, enforces evaluateContractWritePolicy
 * against durable daily spend BEFORE calling simulator, and constructs the approval card
 * only after a successful simulation.
 */
export async function prepareContractWriteFromSignedBinding(input: {
  readonly bindingBytes: Uint8Array;
  readonly abi: Abi;
  readonly intent: PayswapContractTypedIntent;
  readonly fromAddress: string;
  readonly simulator: PayswapContractSimulator;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly requestedAmountBaseUnits?: string;
  readonly tokenAsset?: string;
  readonly slippageBps?: number;
  readonly nowIso?: string;
  readonly erc7730?: PayswapErc7730DisplayMetadata;
}): Promise<PayswapContractWritePrepareResult> {
  const parsed = parsePayswapAdapterBinding(input.bindingBytes);
  if (parsed.kind !== "valid" || parsed.binding.schemaVersion !== 2 || !parsed.binding.contract) {
    return {
      kind: "refused",
      code: "invalid_binding",
      message:
        parsed.kind === "invalid"
          ? parsed.issues.map((i) => `${i.path}: ${i.detail}`).join("; ")
          : "binding must be a valid v2 smart-contract binding",
    };
  }

  const binding = parsed.binding;
  const contractBlock = parsed.binding.contract;

  // Validate and encode typed intent on the host first (refuses raw calldata).
  const encodedRes = validateAndEncodeTypedIntent({
    abi: input.abi,
    intent: input.intent,
  });
  if (encodedRes.kind === "refused") {
    return encodedRes;
  }
  const { encoded } = encodedRes;

  const target = contractBlock.contracts.find(
    (c) => c.address.toLowerCase() === encoded.contractAddress.toLowerCase(),
  );
  if (!target) {
    return {
      kind: "refused",
      code: "contract_not_in_binding",
      message: `Contract ${encoded.contractAddress} is not listed in the signed binding`,
    };
  }

  const actualAbiDigest = computeAbiDigest(input.abi);
  if (actualAbiDigest !== target.abiDigest) {
    return {
      kind: "refused",
      code: "abi_digest_mismatch",
      message: `ABI digest ${actualAbiDigest} does not match signed target abiDigest ${target.abiDigest}`,
    };
  }

  const selectorLower = encoded.selector.toLowerCase();
  if ((target.staticCallReadSelectors ?? []).some((s) => s.toLowerCase() === selectorLower)) {
    return {
      kind: "refused",
      code: "static_read_cannot_be_sent",
      message: `Function "${encoded.functionName}" (${encoded.selector}) is a static-call read and cannot be sent as a write transaction`,
    };
  }

  if (!target.allowedWriteSelectors.some((s) => s.toLowerCase() === selectorLower)) {
    return {
      kind: "refused",
      code: "write_function_not_enabled",
      message: `Write function "${encoded.functionName}" (${encoded.selector}) is not in signed allowedWriteSelectors`,
    };
  }

  if (!contractBlock.writePolicy) {
    return {
      kind: "refused",
      code: "missing_signed_write_policy",
      message: "Signed binding has no writePolicy; contract writes are unconditionally refused",
    };
  }

  const abiFunction = input.abi.find(
    (item): item is AbiFunction =>
      item.type === "function" && item.name === encoded.functionName,
  );
  if (!abiFunction) {
    return {
      kind: "refused",
      code: "unknown_function",
      message: `ABI function "${encoded.functionName}" not found`,
    };
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const utcDate = nowIso.slice(0, 10);
  const dailySpentBefore = input.dailySpendLedger.getDailySpentBaseUnits({
    providerId: binding.providerId,
    chainId: binding.rail.chainId,
    contractAddress: encoded.contractAddress,
    selector: selectorLower,
    utcDate,
  });

  // Resolve signed contractId for contract-keyed write policy matching (Major 8).
  let resolvedContractId: string | undefined;
  const manifestNetBook = contractBlock.protocolManifest?.addressesByNetwork[binding.rail.chainId];
  if (manifestNetBook) {
    for (const [cid, entry] of Object.entries(manifestNetBook)) {
      if (entry.address.toLowerCase() === encoded.contractAddress.toLowerCase()) {
        resolvedContractId = cid;
        break;
      }
    }
  } else if (
    contractBlock.contracts.length === 1 &&
    contractBlock.writePolicy.rules.some((r) => r.contractId === "target")
  ) {
    resolvedContractId = "target";
  }

  // Medium 7: Derive base-unit amount directly from host-encoded calldata (never let omitting amountBaseUnits bypass caps)
  const AMOUNT_PARAM_NAMES = new Set([
    "amount",
    "amountin",
    "value",
    "wad",
    "assets",
    "shares",
    "qty",
    "quantity",
    "amount0",
    "amount1",
  ]);
  let derivedAmountBaseUnits: string | undefined;
  let hasAmountParam = false;
  for (let i = 0; i < abiFunction.inputs.length; i++) {
    const inp = abiFunction.inputs[i]!;
    const arg = input.intent.args[i];
    if (inp.name && AMOUNT_PARAM_NAMES.has(inp.name.toLowerCase())) {
      hasAmountParam = true;
      if (typeof arg === "bigint" && arg >= 0n) {
        derivedAmountBaseUnits = arg.toString();
      } else if (typeof arg === "number" && Number.isInteger(arg) && arg >= 0) {
        derivedAmountBaseUnits = BigInt(arg).toString();
      } else if (typeof arg === "string" && /^[0-9]{1,78}$/.test(arg)) {
        derivedAmountBaseUnits = arg;
      }
      break;
    }
    if (
      inp.type === "tuple" &&
      "components" in inp &&
      Array.isArray(inp.components) &&
      arg &&
      typeof arg === "object"
    ) {
      const obj = arg as Record<string, unknown>;
      for (const comp of inp.components) {
        if (comp.name && AMOUNT_PARAM_NAMES.has(comp.name.toLowerCase())) {
          hasAmountParam = true;
          const v = obj[comp.name];
          if (typeof v === "bigint" && v >= 0n) derivedAmountBaseUnits = v.toString();
          else if (typeof v === "number" && Number.isInteger(v) && v >= 0) derivedAmountBaseUnits = BigInt(v).toString();
          else if (typeof v === "string" && /^[0-9]{1,78}$/.test(v)) derivedAmountBaseUnits = v;
          break;
        }
      }
      if (hasAmountParam) break;
    }
  }
  if (derivedAmountBaseUnits === undefined && encoded.valueBaseUnits !== "0") {
    derivedAmountBaseUnits = encoded.valueBaseUnits;
  }
  if (hasAmountParam && derivedAmountBaseUnits === undefined) {
    return {
      kind: "refused",
      code: "amount_derivation_failed",
      message: `Could not derive base-unit amount from calldata for value-moving function "${encoded.functionName}".`,
    };
  }
  if (
    derivedAmountBaseUnits !== undefined &&
    input.requestedAmountBaseUnits !== undefined &&
    BigInt(derivedAmountBaseUnits) !== BigInt(input.requestedAmountBaseUnits)
  ) {
    return {
      kind: "refused",
      code: "amount_mismatch",
      message: `Caller-supplied amountBaseUnits (${input.requestedAmountBaseUnits}) does not match calldata-derived amount (${derivedAmountBaseUnits}).`,
    };
  }
  const effectiveAmountBaseUnits = derivedAmountBaseUnits ?? input.requestedAmountBaseUnits;

  // Enforce signed writePolicy BEFORE simulation and BEFORE approval card.
  const decision = evaluateContractWritePolicy({
    encodedCall: encoded,
    abiFunction,
    abiVerified: target.abiVerified,
    policy: contractBlock.writePolicy,
    ...(resolvedContractId !== undefined ? { contractId: resolvedContractId } : {}),
    ...(effectiveAmountBaseUnits !== undefined
      ? { requestedAmountBaseUnits: effectiveAmountBaseUnits }
      : {}),
    dailySpentBaseUnits: dailySpentBefore,
    ...(input.tokenAsset !== undefined ? { tokenAsset: input.tokenAsset } : {}),
    ...(input.slippageBps !== undefined ? { slippageBps: input.slippageBps } : {}),
  });

  if (decision.kind === "refused") {
    return decision;
  }

  // Run mandatory simulation ONLY after signed writePolicy approves.
  let simulation: PayswapContractSimulationResult;
  try {
    simulation = await input.simulator.simulateCall({
      chainId: binding.rail.chainId,
      fromAddress: input.fromAddress,
      encodedCall: encoded,
    });
  } catch (err) {
    return {
      kind: "refused",
      code: "simulation_failed",
      message: err instanceof Error ? err.message : "contract simulation failed",
    };
  }

  const cardRes = buildContractCallApprovalCard({
    chainId: binding.rail.chainId,
    contractProfile: contractBlock,
    target,
    encodedCall: encoded,
    abiFunction,
    simulation,
    ...(input.erc7730 ? { erc7730: input.erc7730 } : {}),
  });

  if (cardRes.kind === "refused") {
    return {
      kind: "refused",
      code: "approval_card_refused",
      message: cardRes.message,
    };
  }

  return Object.freeze({
    kind: "ready_for_approval" as const,
    encodedCall: encoded,
    simulation,
    approvalCard: cardRes.card,
    dailySpentBeforeBaseUnits: dailySpentBefore,
    dailyMaxAmountBaseUnits: decision.rule.dailyMaxAmountBaseUnits,
    utcDate,
  });
}
