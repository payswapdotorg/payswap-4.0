/** PaySwap P8 — Protocol Adapter composite action bundle planner (host-only quotes + bundle expiry). */

import { createHash, randomBytes } from "node:crypto";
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
import type { PayswapContractRpcClient } from "./abiFetcher.js";
import type { PayswapContractSimulator } from "./simulator.js";
import type { PayswapContractDailySpendLedger } from "./writeExecutor.js";
import type { PayswapProtocolActionStatusStore } from "./protocolActionStore.js";
import { resolveHostProtocolQuote } from "./protocolQuoter.js";
import {
  deriveAmountFromEncodedCall,
  extractDecodedArgs,
  isApprovalFunctionName,
  tryExtractUint,
  UINT_RE,
} from "./protocolCalldataArgs.js";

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
  /** Optional explicit deadline unix timestamp (seconds) when ABI does not embed a deadline param. */
  readonly deadlineUnixSeconds?: number | string;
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
  /** Host-enforced bundle expiry derived from min(rule.maxDeadlineSeconds) across steps. */
  readonly expiresAtIso?: string;
  readonly createdAtIso: string;
  readonly steps: readonly {
    readonly stepId: string;
    readonly contractId: string;
    readonly contractAddress: string;
    readonly functionName: string;
    readonly selector: string;
    readonly derivedAmountBaseUnits: string;
    readonly description: string;
    readonly decodedArgs: Readonly<Record<string, string>>;
  }[];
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
  readonly rpcClient?: PayswapContractRpcClient;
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
        | "invalid_spender"
        | "invalid_recipient"
        | "slippage_quote_required"
        | "exceeds_max_slippage"
        | "deadline_expired"
        | "deadline_exceeds_max"
        | "approval_exceeds_action_amount"
        | "approval_below_action_amount"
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

  // Precompute signed allowed spenders (router + approval_manager roles) for approve/increaseAllowance checks
  const signedAllowedSpenders = new Set<string>(
    input.manifest.contracts
      .filter((c) => c.role === "router" || c.role === "approval_manager")
      .map((c) => netBook[c.contractId]?.address)
      .filter((a): a is string => typeof a === "string" && isAddress(a))
      .map((a) => getAddress(a).toLowerCase()),
  );
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nowSec = BigInt(Math.floor(Date.parse(nowIso) / 1000));

  // 2. Host-build, verify ABI digests, encode calldata, derive amounts, and enforce write rules
  const builtSteps: Array<{
    readonly stepId: string;
    readonly contractId: string;
    readonly description: string;
    readonly encodedCall: PayswapHostEncodedCall;
    readonly derivedAmount: bigint;
    readonly isApprovalStep: boolean;
    readonly tokenCaip19?: string;
    readonly decodedArgs: Readonly<Record<string, string>>;
    readonly slippageCheck?: {
      readonly amountOutMinimum: bigint;
      readonly maxSlippageBps: number;
      readonly tokenInAddress?: string;
      readonly tokenOutAddress?: string;
      readonly fee?: bigint;
      readonly amountIn?: bigint;
    };
  }> = [];
  let minMaxDeadlineSeconds: number | undefined;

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

    const { decodedArgs, leafValues } = extractDecodedArgs(abiFn, intent.args);
    const isApprovalStep = isApprovalFunctionName(encoded.functionName);

    // Medium 4: Derive tokens directly from calldata and ALWAYS enforce rule.allowedTokens
    if (rule.allowedTokens.length > 0) {
      const allowedLower = new Set(rule.allowedTokens.map((t) => t.toLowerCase()));
      const tokensToCheck: string[] = [];
      if (intent.tokenCaip19 !== undefined) {
        tokensToCheck.push(intent.tokenCaip19);
      }
      if (isApprovalStep) {
        tokensToCheck.push(`${input.chainId}/erc20:${signedAddress}`);
      }
      for (const key of ["tokenin", "tokenout", "token", "asset"]) {
        const vals = leafValues.get(key) ?? [];
        for (const v of vals) {
          if (typeof v === "string" && isAddress(v)) {
            tokensToCheck.push(`${input.chainId}/erc20:${getAddress(v)}`);
          }
        }
      }
      if (tokensToCheck.length === 0) {
        return {
          ok: false,
          code: "token_not_allowlisted",
          message: `Could not derive an allowlisted token from calldata for step "${spec.stepId}".`,
        };
      }
      for (const tok of tokensToCheck) {
        if (!allowedLower.has(tok.toLowerCase())) {
          return {
            ok: false,
            code: "token_not_allowlisted",
            message: `Token "${tok}" is not allowlisted for step "${spec.stepId}".`,
          };
        }
      }
    }

    // Major 3a: On approve/increaseAllowance, tie spender strictly to signed router or Permit2
    if (isApprovalStep) {
      const spenderVals = leafValues.get("spender") ?? leafValues.get("operator") ?? [];
      const spender = spenderVals[0];
      if (
        typeof spender !== "string" ||
        !isAddress(spender) ||
        !signedAllowedSpenders.has(getAddress(spender).toLowerCase())
      ) {
        return {
          ok: false,
          code: "invalid_spender",
          message: `Approval spender "${String(spender)}" is not a signed router or approval_manager on ${input.chainId}.`,
        };
      }
    }

    // Major 3b: Tie recipient/to strictly to the signer wallet (normalizedFrom)
    const recipientVals = leafValues.get("recipient") ?? leafValues.get("to") ?? [];
    for (const rec of recipientVals) {
      if (
        typeof rec !== "string" ||
        !isAddress(rec) ||
        getAddress(rec).toLowerCase() !== normalizedFrom.toLowerCase()
      ) {
        return {
          ok: false,
          code: "invalid_recipient",
          message: `Recipient "${String(rec)}" must match the signer wallet ${normalizedFrom}.`,
        };
      }
    }

    // Major 3c / N3: Enforce maxDeadlineSeconds via host-side bundle expiry (expiresAtIso)
    // AND validate any calldata deadline/expiration or explicit deadlineUnixSeconds when present.
    if (rule.maxDeadlineSeconds !== undefined) {
      minMaxDeadlineSeconds =
        minMaxDeadlineSeconds === undefined
          ? rule.maxDeadlineSeconds
          : Math.min(minMaxDeadlineSeconds, rule.maxDeadlineSeconds);
      const deadlineCandidates: unknown[] = [
        ...(leafValues.get("deadline") ?? []),
        ...(leafValues.get("expiration") ?? []),
      ];
      if (intent.deadlineUnixSeconds !== undefined) {
        deadlineCandidates.push(intent.deadlineUnixSeconds);
      }
      for (const rawDeadline of deadlineCandidates) {
        const dl = tryExtractUint(rawDeadline);
        if (dl === null || dl <= nowSec) {
          return {
            ok: false,
            code: "deadline_expired",
            message: `Deadline ${String(rawDeadline)} is missing, invalid, or already expired.`,
          };
        }
        if (dl > nowSec + BigInt(rule.maxDeadlineSeconds)) {
          return {
            ok: false,
            code: "deadline_exceeds_max",
            message: `Deadline ${dl.toString()} exceeds maxDeadlineSeconds (${rule.maxDeadlineSeconds}s).`,
          };
        }
      }
    }

    // Major 3d: Capture slippage check parameters (enforced with quote or simulated output)
    let slippageCheck:
      | {
          readonly amountOutMinimum: bigint;
          readonly maxSlippageBps: number;
          readonly quotedOutputBaseUnits?: bigint;
          readonly tokenOutAddress?: string;
        }
      | undefined;
    if (rule.maxSlippageBps !== undefined) {
      const minOutVals =
        leafValues.get("amountoutminimum") ??
        leafValues.get("amountoutmin") ??
        leafValues.get("minamountout") ??
        [];
      if (minOutVals.length > 0) {
        const minOut = tryExtractUint(minOutVals[0]);
        if (minOut === null || minOut === 0n) {
          return {
            ok: false,
            code: "exceeds_max_slippage",
            message: `amountOutMinimum cannot be 0 when maxSlippageBps (${rule.maxSlippageBps}) is enforced.`,
          };
        }
        const tokenInRaw = (leafValues.get("tokenin") ?? [])[0];
        const tokenInAddress =
          typeof tokenInRaw === "string" && isAddress(tokenInRaw)
            ? getAddress(tokenInRaw)
            : undefined;
        const tokenOutRaw = (leafValues.get("tokenout") ?? [])[0];
        const tokenOutAddress =
          typeof tokenOutRaw === "string" && isAddress(tokenOutRaw)
            ? getAddress(tokenOutRaw)
            : undefined;
        const feeVal = tryExtractUint((leafValues.get("fee") ?? [])[0]);
        const amountInVal = tryExtractUint((leafValues.get("amountin") ?? [])[0]);
        slippageCheck = {
          amountOutMinimum: minOut,
          maxSlippageBps: rule.maxSlippageBps,
          ...(tokenInAddress !== undefined ? { tokenInAddress } : {}),
          ...(tokenOutAddress !== undefined ? { tokenOutAddress } : {}),
          ...(feeVal !== null ? { fee: feeVal } : {}),
          ...(amountInVal !== null ? { amountIn: amountInVal } : {}),
        };
      }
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
      decodedArgs: Object.freeze(decodedArgs),
      ...(slippageCheck !== undefined ? { slippageCheck } : {}),
    });
  }

  // Medium 5: Require exact approval amount when composite bundle has both approve and swap/spend steps
  if (approvalAmountTotal > 0n && nonApprovalAmountTotal > 0n) {
    if (approvalAmountTotal > nonApprovalAmountTotal) {
      return {
        ok: false,
        code: "approval_exceeds_action_amount",
        message: `Approval amount ${approvalAmountTotal.toString()} exceeds action amount ${nonApprovalAmountTotal.toString()}; exact-amount approval is required.`,
      };
    }
    if (approvalAmountTotal < nonApprovalAmountTotal) {
      return {
        ok: false,
        code: "approval_below_action_amount",
        message: `Approval amount ${approvalAmountTotal.toString()} is less than action amount ${nonApprovalAmountTotal.toString()}; exact-amount approval is required.`,
      };
    }
  }

  // 3. Per-action total: avoid double counting approve + swap in one composite action
  const totalActionAmount =
    approvalAmountTotal > 0n && nonApprovalAmountTotal > 0n
      ? nonApprovalAmountTotal
      : approvalAmountTotal + nonApprovalAmountTotal;

  if (action.maxActionAmountBaseUnits && totalActionAmount > BigInt(action.maxActionAmountBaseUnits)) {
    return {
      ok: false,
      code: "exceeds_action_limit",
      message: `Total action amount ${totalActionAmount.toString()} exceeds per-action limit ${action.maxActionAmountBaseUnits}.`,
    };
  }

  // 4. Read cumulative protocol daily spend from the durable ledger (never trust caller-supplied spend)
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
    if (step.slippageCheck) {
      const expectedOut = await resolveHostProtocolQuote({
        manifest: input.manifest,
        chainId: input.chainId,
        abisByContractId: input.abisByContractId,
        ...(input.rpcClient ? { rpcClient: input.rpcClient } : {}),
        simulation: sim,
        ...(step.slippageCheck.tokenInAddress ? { tokenInAddress: step.slippageCheck.tokenInAddress } : {}),
        ...(step.slippageCheck.tokenOutAddress ? { tokenOutAddress: step.slippageCheck.tokenOutAddress } : {}),
        ...(step.slippageCheck.fee !== undefined ? { fee: step.slippageCheck.fee } : {}),
        ...(step.slippageCheck.amountIn !== undefined ? { amountIn: step.slippageCheck.amountIn } : {}),
      });
      if (expectedOut === undefined || expectedOut <= 0n) {
        return {
          ok: false,
          code: "slippage_quote_required",
          message: `Step "${step.stepId}" requires a quote or simulated output to verify maxSlippageBps (${step.slippageCheck.maxSlippageBps}).`,
        };
      }
      const minRequired =
        (expectedOut * BigInt(10_000 - step.slippageCheck.maxSlippageBps)) / 10_000n;
      if (step.slippageCheck.amountOutMinimum < minRequired) {
        return {
          ok: false,
          code: "exceeds_max_slippage",
          message: `Step "${step.stepId}" amountOutMinimum ${step.slippageCheck.amountOutMinimum.toString()} is below minimum ${minRequired.toString()} for maxSlippageBps ${step.slippageCheck.maxSlippageBps}.`,
        };
      }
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

  // Every bundle expires; bundles without a signed maxDeadlineSeconds use a 600-second host limit.
  const expiresAtIso = new Date((Number(nowSec) + (minMaxDeadlineSeconds ?? 600)) * 1000).toISOString();
  // Unique per-plan nonce prevents replanning an identical action from overwriting an existing bundle
  // while keeping approval and submission bound to the exact plan the user saw.
  const planNonce = randomBytes(16).toString("hex");

  const bundleDigest = createHash("sha256")
    .update(
      JSON.stringify({
        planNonce,
        protocolId: input.manifest.protocolId,
        actionId: input.actionId,
        chainId: input.chainId,
        fromAddress: normalizedFrom.toLowerCase(),
        expiresAtIso,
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
    ...(expiresAtIso !== undefined ? { expiresAtIso } : {}),
    createdAtIso: nowIso,
    steps: Object.freeze(
      stepPlans.map((s, idx) =>
        Object.freeze({
          stepId: s.stepId,
          contractId: s.contractId,
          contractAddress: s.encodedCall.contractAddress,
          functionName: s.encodedCall.functionName,
          selector: s.encodedCall.selector,
          derivedAmountBaseUnits: s.derivedAmountBaseUnits,
          description: s.description,
          decodedArgs: builtSteps[idx]!.decodedArgs,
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
        ...(expiresAtIso !== undefined ? { expiresAtIso } : {}),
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
      { supersedePending: true },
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
