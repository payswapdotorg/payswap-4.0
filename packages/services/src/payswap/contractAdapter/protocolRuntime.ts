/**
 * PaySwap P8 — Protocol Adapter runtime:
 * - Factory + CREATE2 + code-hash child contract verification (never trusts model-supplied addresses,
 *   never skips on zero hash, uses signed lookupFunction)
 * - Host-side composite action bundle planning from signed action templates, signed address book,
 *   verified ABIs (by signed abiDigest), calldata-derived amounts (no approve+swap double counting),
 *   durable daily spend ledger reads, shared-state sequence simulation, single approval card, and
 *   durable bundle + step status tracking
 * - Curated protocol tools service (protocol_describe, protocol_read, protocol_plan_action,
 *   protocol_action_status; low-level protocol_call OFF by default)
 */

import { createHash } from "node:crypto";
import { getAddress, isAddress, type Abi, type AbiFunction } from "viem";
import {
  computeAbiDigest,
  findProtocolWriteRule,
  UNLIMITED_APPROVAL_THRESHOLD,
  validateAndEncodeTypedIntent,
  type PayswapContractSimulationResult,
  type PayswapHostEncodedCall,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import type { PayswapContractSimulator } from "./simulator.js";
import type { PayswapContractDailySpendLedger } from "./writeExecutor.js";
import type { PayswapProtocolActionStatusStore } from "./protocolActionStore.js";

const UINT_RE = /^[0-9]{1,78}$/;

export {
  resolveAndVerifyChildPool,
  type VerifyChildPoolInput,
  type VerifyChildPoolResult,
} from "./protocolChildPool.js";

export interface ProtocolActionStepIntent {
  readonly stepId: string;
  readonly args: readonly unknown[];
  readonly valueBaseUnits?: string;
  readonly tokenCaip19?: string;
}

export interface ProtocolActionStepPlan {
  readonly stepId: string;
  readonly contractId: string;
  readonly description: string;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly derivedAmountBaseUnits: string;
  readonly isApprovalStep: boolean;
  readonly tokenCaip19?: string;
  readonly simulation: PayswapContractSimulationResult;
}

export interface ProtocolBundleApprovalCard {
  readonly kind: "protocol_action_bundle";
  readonly protocolId: string;
  readonly protocolName: string;
  readonly actionId: string;
  readonly actionLabel: string;
  readonly chainId: string;
  readonly fromAddress: string;
  readonly bundleDigest: string;
  readonly executionMode: "eip5792_atomic_batch" | "sequential_confirmed";
  readonly totalAmountBaseUnits: string;
  readonly totalEstimatedFeeBaseUnits: string;
  readonly createdAtIso: string;
  readonly steps: readonly {
    readonly stepId: string;
    readonly contractId: string;
    readonly contractAddress: string;
    readonly functionName: string;
    readonly selector: string;
    readonly derivedAmountBaseUnits: string;
    readonly description: string;
  }[];
}

function isApprovalFunctionName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "approve" || lower === "increaseallowance";
}

function tryExtractUint(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && UINT_RE.test(value)) return BigInt(value);
  return null;
}

/**
 * Derives the base-unit amount directly from host-encoded ABI arguments so the model
 * can never under-report a step's spend amount.
 */
function deriveAmountFromEncodedCall(
  abiFn: AbiFunction,
  encodedCall: PayswapHostEncodedCall,
): bigint | null {
  const fnLower = abiFn.name.trim().toLowerCase();
  const args = encodedCall.normalizedArgs;

  // Standard ERC-20 approve(spender, amount) / increaseAllowance(spender, addedValue) / transfer(to, amount)
  if (
    (fnLower === "approve" || fnLower === "increaseallowance" || fnLower === "transfer") &&
    args.length >= 2
  ) {
    return tryExtractUint(args[1]);
  }
  if (fnLower === "transferfrom" && args.length >= 3) {
    return tryExtractUint(args[2]);
  }

  // Named amount parameter (top-level or inside a tuple/struct such as SwapRouter02 exactInputSingle(params))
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

  // Native value fallback for payable calls with no explicit uint amount arg
  if (UINT_RE.test(encodedCall.valueBaseUnits) && BigInt(encodedCall.valueBaseUnits) > 0n) {
    return BigInt(encodedCall.valueBaseUnits);
  }

  return null;
}

export interface PlanProtocolBundleInput {
  readonly manifest: PayswapProtocolManifestV1;
  readonly actionId: string;
  readonly chainId: string;
  readonly fromAddress: string;
  readonly stepIntents: readonly ProtocolActionStepIntent[];
  readonly abisByContractId: Readonly<Record<string, Abi>>;
  readonly simulator: PayswapContractSimulator;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly statusStore?: PayswapProtocolActionStatusStore;
  readonly walletSupportsEip5792AtomicBatch: boolean;
  readonly nowIso?: string;
}

export type PlanProtocolBundleResult =
  | {
      readonly ok: true;
      readonly approvalRequired: true;
      readonly bundleDigest: string;
      readonly executionMode: "eip5792_atomic_batch" | "sequential_confirmed";
      readonly totalAmountBaseUnits: string;
      readonly totalEstimatedFeeBaseUnits: string;
      readonly approvalCard: ProtocolBundleApprovalCard;
      readonly stepPlans: readonly ProtocolActionStepPlan[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "unknown_action"
        | "off_template_step"
        | "missing_required_step"
        | "contract_not_in_manifest"
        | "contract_not_in_address_book"
        | "abi_missing_or_digest_mismatch"
        | "unverified_contract_write_refused"
        | "invalid_step_intent"
        | "selector_mismatch"
        | "unlimited_approval_refused"
        | "write_rule_not_found"
        | "token_not_allowlisted"
        | "amount_derivation_failed"
        | "exceeds_step_limit"
        | "exceeds_action_limit"
        | "exceeds_protocol_daily_limit"
        | "invalid_ledger_spend"
        | "sequence_simulation_unavailable"
        | "step_simulation_reverted";
      readonly message: string;
    };

/**
 * Migration Step 4 / P.3: Host-side composite action planner.
 * Builds every step from the signed action template + signed address book + verified ABI,
 * derives amounts from encoded calldata (never double-counting approve + swap), checks
 * durable daily spend, simulates the entire sequence on shared state, produces one
 * approval card, and records durable bundle + step status.
 */
export async function planProtocolActionBundle(
  input: PlanProtocolBundleInput,
): Promise<PlanProtocolBundleResult> {
  const action = input.manifest.actions.find((a) => a.actionId === input.actionId);
  if (!action) {
    return {
      ok: false,
      code: "unknown_action",
      message: `Action "${input.actionId}" is not defined in protocol manifest "${input.manifest.protocolId}".`,
    };
  }

  if (!isAddress(input.fromAddress)) {
    return {
      ok: false,
      code: "invalid_step_intent",
      message: "fromAddress must be a valid EVM address.",
    };
  }
  const normalizedFrom = getAddress(input.fromAddress);

  const netBook = input.manifest.addressesByNetwork[input.chainId];
  if (!netBook) {
    return {
      ok: false,
      code: "contract_not_in_address_book",
      message: `Protocol "${input.manifest.protocolId}" has no signed address book for ${input.chainId}.`,
    };
  }

  // 1. Validate stepIntents strictly against the signed action template (order, required steps, no extras)
  const templateById = new Map(action.steps.map((s, idx) => [s.stepId, { spec: s, idx }]));
  const seenStepIds = new Set<string>();
  let lastIdx = -1;
  for (const intent of input.stepIntents) {
    const entry = templateById.get(intent.stepId);
    if (!entry) {
      return {
        ok: false,
        code: "off_template_step",
        message: `Step "${intent.stepId}" is not in the signed template for action "${action.actionId}".`,
      };
    }
    if (seenStepIds.has(intent.stepId)) {
      return {
        ok: false,
        code: "off_template_step",
        message: `Duplicate step "${intent.stepId}" is not allowed in action "${action.actionId}".`,
      };
    }
    if (entry.idx < lastIdx) {
      return {
        ok: false,
        code: "off_template_step",
        message: `Step "${intent.stepId}" is out of signed template order for action "${action.actionId}".`,
      };
    }
    lastIdx = entry.idx;
    seenStepIds.add(intent.stepId);
  }
  for (const spec of action.steps) {
    if (!spec.optional && !seenStepIds.has(spec.stepId)) {
      return {
        ok: false,
        code: "missing_required_step",
        message: `Required step "${spec.stepId}" is missing from action "${action.actionId}".`,
      };
    }
  }
  if (input.stepIntents.length === 0) {
    return {
      ok: false,
      code: "missing_required_step",
      message: `Action "${action.actionId}" requires at least one step.`,
    };
  }

  // 2. Host-build, verify ABI digests, encode calldata, derive amounts, and enforce write rules
  const builtSteps: Array<{
    readonly stepId: string;
    readonly contractId: string;
    readonly description: string;
    readonly encodedCall: PayswapHostEncodedCall;
    readonly derivedAmount: bigint;
    readonly isApprovalStep: boolean;
    readonly tokenCaip19?: string;
  }> = [];

  let approvalAmountTotal = 0n;
  let nonApprovalAmountTotal = 0n;

  for (const intent of input.stepIntents) {
    const spec = templateById.get(intent.stepId)!.spec;
    const contractEntry = input.manifest.contracts.find((c) => c.contractId === spec.contractId);
    if (!contractEntry) {
      return {
        ok: false,
        code: "contract_not_in_manifest",
        message: `Contract "${spec.contractId}" is not declared in manifest "${input.manifest.protocolId}".`,
      };
    }
    if (!contractEntry.abiVerified) {
      return {
        ok: false,
        code: "unverified_contract_write_refused",
        message: `Contract "${spec.contractId}" does not have a verified ABI; write refused.`,
      };
    }
    const addrEntry = netBook[spec.contractId];
    if (!addrEntry || !isAddress(addrEntry.address)) {
      return {
        ok: false,
        code: "contract_not_in_address_book",
        message: `Signed address for "${spec.contractId}" is missing on ${input.chainId}.`,
      };
    }
    const signedAddress = getAddress(addrEntry.address);

    const abi = input.abisByContractId[spec.contractId];
    if (!abi || computeAbiDigest(abi) !== contractEntry.abiDigest) {
      return {
        ok: false,
        code: "abi_missing_or_digest_mismatch",
        message: `ABI for "${spec.contractId}" is missing or does not match signed abiDigest ${contractEntry.abiDigest}.`,
      };
    }

    const encodedRes = validateAndEncodeTypedIntent({
      abi,
      intent: {
        contractAddress: signedAddress,
        functionName: spec.functionName,
        args: intent.args,
        ...(intent.valueBaseUnits !== undefined ? { valueBaseUnits: intent.valueBaseUnits } : {}),
      },
    });
    if (encodedRes.kind === "refused") {
      return {
        ok: false,
        code: "invalid_step_intent",
        message: `Step "${spec.stepId}" intent refused: ${encodedRes.message}`,
      };
    }
    const encoded = encodedRes.encoded;
    if (encoded.selector.toLowerCase() !== spec.selector.toLowerCase()) {
      return {
        ok: false,
        code: "selector_mismatch",
        message: `Step "${spec.stepId}" encoded selector ${encoded.selector} does not match signed template selector ${spec.selector}.`,
      };
    }

    // Unconditionally refuse unlimited ERC-20 approvals and setApprovalForAll(..., true)
    const fnLower = encoded.functionName.toLowerCase();
    if (fnLower === "setapprovalforall" && encoded.normalizedArgs[1] === true) {
      return {
        ok: false,
        code: "unlimited_approval_refused",
        message: "setApprovalForAll(..., true) is unconditionally refused.",
      };
    }
    if (isApprovalFunctionName(encoded.functionName) && encoded.normalizedArgs.length >= 2) {
      const rawApproval = tryExtractUint(encoded.normalizedArgs[1]);
      if (rawApproval !== null && rawApproval >= UNLIMITED_APPROVAL_THRESHOLD) {
        return {
          ok: false,
          code: "unlimited_approval_refused",
          message: "Unlimited ERC-20 approvals are unconditionally refused.",
        };
      }
    }

    const rule = findProtocolWriteRule(input.manifest, spec.contractId, encoded.selector);
    if (!rule) {
      return {
        ok: false,
        code: "write_rule_not_found",
        message: `No signed write rule for contract "${spec.contractId}" selector ${encoded.selector}.`,
      };
    }

    if (intent.tokenCaip19 !== undefined && rule.allowedTokens.length > 0) {
      if (!rule.allowedTokens.includes(intent.tokenCaip19)) {
        return {
          ok: false,
          code: "token_not_allowlisted",
          message: `Token "${intent.tokenCaip19}" is not allowlisted for step "${spec.stepId}".`,
        };
      }
    }

    const abiFn = abi.find(
      (item): item is AbiFunction => item.type === "function" && item.name === spec.functionName,
    );
    if (!abiFn) {
      return {
        ok: false,
        code: "invalid_step_intent",
        message: `ABI function "${spec.functionName}" not found on "${spec.contractId}".`,
      };
    }

    const derivedAmount = deriveAmountFromEncodedCall(abiFn, encoded);
    if (derivedAmount === null) {
      return {
        ok: false,
        code: "amount_derivation_failed",
        message: `Could not derive base-unit amount from calldata for step "${spec.stepId}".`,
      };
    }

    if (derivedAmount > BigInt(rule.maxAmountBaseUnits)) {
      return {
        ok: false,
        code: "exceeds_step_limit",
        message: `Step "${spec.stepId}" amount ${derivedAmount.toString()} exceeds per-call limit ${rule.maxAmountBaseUnits}.`,
      };
    }

    const isApprovalStep = isApprovalFunctionName(encoded.functionName);
    if (isApprovalStep) {
      approvalAmountTotal += derivedAmount;
    } else {
      nonApprovalAmountTotal += derivedAmount;
    }

    builtSteps.push({
      stepId: spec.stepId,
      contractId: spec.contractId,
      description: spec.description,
      encodedCall: encoded,
      derivedAmount,
      isApprovalStep,
      ...(intent.tokenCaip19 !== undefined ? { tokenCaip19: intent.tokenCaip19 } : {}),
    });
  }

  // 3. Per-action total: avoid double counting approve + swap in one composite action
  const totalActionAmount =
    approvalAmountTotal > 0n && nonApprovalAmountTotal > 0n
      ? approvalAmountTotal > nonApprovalAmountTotal
        ? approvalAmountTotal
        : nonApprovalAmountTotal
      : approvalAmountTotal + nonApprovalAmountTotal;

  if (action.maxActionAmountBaseUnits && totalActionAmount > BigInt(action.maxActionAmountBaseUnits)) {
    return {
      ok: false,
      code: "exceeds_action_limit",
      message: `Total action amount ${totalActionAmount.toString()} exceeds per-action limit ${action.maxActionAmountBaseUnits}.`,
    };
  }

  // 4. Read cumulative protocol daily spend from the durable ledger (never trust caller-supplied spend)
  const nowIso = input.nowIso ?? new Date().toISOString();
  const utcDate = nowIso.slice(0, 10);
  const rawSpentToday = input.dailySpendLedger.getProtocolDailySpentBaseUnits
    ? input.dailySpendLedger.getProtocolDailySpentBaseUnits({
        providerId: input.manifest.protocolId,
        chainId: input.chainId,
        utcDate,
      })
    : "0";
  if (!UINT_RE.test(rawSpentToday)) {
    return {
      ok: false,
      code: "invalid_ledger_spend",
      message: `Durable spend ledger returned non-unsigned value "${rawSpentToday}".`,
    };
  }

  if (input.manifest.protocolDailyMaxAmountBaseUnits) {
    const nextDaily = BigInt(rawSpentToday) + totalActionAmount;
    if (nextDaily > BigInt(input.manifest.protocolDailyMaxAmountBaseUnits)) {
      return {
        ok: false,
        code: "exceeds_protocol_daily_limit",
        message: `Cumulative protocol daily spend ${nextDaily.toString()} exceeds limit ${input.manifest.protocolDailyMaxAmountBaseUnits}.`,
      };
    }
  }

  // 5. Simulate the ENTIRE sequence on shared state (step N sees step N-1's state)
  if (!input.simulator.simulateSequence) {
    return {
      ok: false,
      code: "sequence_simulation_unavailable",
      message: "Simulator does not support shared-state sequence simulation.",
    };
  }
  const sequenceResults = await input.simulator.simulateSequence({
    chainId: input.chainId,
    fromAddress: normalizedFrom,
    encodedCalls: builtSteps.map((s) => s.encodedCall),
  });
  if (sequenceResults.length !== builtSteps.length) {
    return {
      ok: false,
      code: "step_simulation_reverted",
      message: `Expected ${builtSteps.length} sequence simulation results, received ${sequenceResults.length}.`,
    };
  }

  const stepPlans: ProtocolActionStepPlan[] = [];
  let totalFee = 0n;
  for (let i = 0; i < builtSteps.length; i++) {
    const step = builtSteps[i]!;
    const sim = sequenceResults[i]!;
    if (sim.status !== "success") {
      return {
        ok: false,
        code: "step_simulation_reverted",
        message: `Bundle step "${step.stepId}" reverted during shared-state simulation: ${sim.revertReason ?? "unknown revert"}. Approval card refused.`,
      };
    }
    totalFee += BigInt(sim.estimatedFeeBaseUnits);
    stepPlans.push(
      Object.freeze({
        stepId: step.stepId,
        contractId: step.contractId,
        description: step.description,
        encodedCall: step.encodedCall,
        derivedAmountBaseUnits: step.derivedAmount.toString(),
        isApprovalStep: step.isApprovalStep,
        ...(step.tokenCaip19 !== undefined ? { tokenCaip19: step.tokenCaip19 } : {}),
        simulation: sim,
      }),
    );
  }

  const executionMode = input.walletSupportsEip5792AtomicBatch
    ? ("eip5792_atomic_batch" as const)
    : ("sequential_confirmed" as const);

  const bundleDigest = createHash("sha256")
    .update(
      JSON.stringify({
        protocolId: input.manifest.protocolId,
        actionId: input.actionId,
        chainId: input.chainId,
        fromAddress: normalizedFrom.toLowerCase(),
        steps: stepPlans.map((s) => ({
          stepId: s.stepId,
          contractId: s.contractId,
          to: s.encodedCall.contractAddress.toLowerCase(),
          selector: s.encodedCall.selector.toLowerCase(),
          calldata: s.encodedCall.calldata.toLowerCase(),
          valueBaseUnits: s.encodedCall.valueBaseUnits,
        })),
      }),
    )
    .digest("hex");

  const approvalCard: ProtocolBundleApprovalCard = Object.freeze({
    kind: "protocol_action_bundle",
    protocolId: input.manifest.protocolId,
    protocolName: input.manifest.protocolName,
    actionId: action.actionId,
    actionLabel: action.label,
    chainId: input.chainId,
    fromAddress: normalizedFrom,
    bundleDigest,
    executionMode,
    totalAmountBaseUnits: totalActionAmount.toString(),
    totalEstimatedFeeBaseUnits: totalFee.toString(),
    createdAtIso: nowIso,
    steps: Object.freeze(
      stepPlans.map((s) =>
        Object.freeze({
          stepId: s.stepId,
          contractId: s.contractId,
          contractAddress: s.encodedCall.contractAddress,
          functionName: s.encodedCall.functionName,
          selector: s.encodedCall.selector,
          derivedAmountBaseUnits: s.derivedAmountBaseUnits,
          description: s.description,
        }),
      ),
    ),
  });

  if (input.statusStore) {
    input.statusStore.saveBundle(
      Object.freeze({
        bundleDigest,
        protocolId: input.manifest.protocolId,
        actionId: action.actionId,
        chainId: input.chainId,
        fromAddress: normalizedFrom,
        executionMode,
        totalAmountBaseUnits: totalActionAmount.toString(),
        totalEstimatedFeeBaseUnits: totalFee.toString(),
        status: "pending_approval",
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
        steps: Object.freeze(
          stepPlans.map((s) =>
            Object.freeze({
              stepId: s.stepId,
              contractId: s.contractId,
              contractAddress: s.encodedCall.contractAddress,
              functionName: s.encodedCall.functionName,
              selector: s.encodedCall.selector,
              derivedAmountBaseUnits: s.derivedAmountBaseUnits,
              status: "pending_approval" as const,
              updatedAtIso: nowIso,
            }),
          ),
        ),
      }),
    );
  }

  return {
    ok: true,
    approvalRequired: true,
    bundleDigest,
    executionMode,
    totalAmountBaseUnits: totalActionAmount.toString(),
    totalEstimatedFeeBaseUnits: totalFee.toString(),
    approvalCard,
    stepPlans: Object.freeze(stepPlans),
  };
}

export type {
  PayswapProtocolActionStatusStore,
  ProtocolActionBundleRecord,
  ProtocolActionStepRecord,
  ProtocolStepExecutionStatus,
} from "./protocolActionStore.js";
