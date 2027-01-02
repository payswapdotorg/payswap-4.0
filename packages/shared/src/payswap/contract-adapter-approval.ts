/**
 * PaySwap P8 — Host-derived approval card presentation & simulation gate for
 * smart-contract write calls.
 *
 * Security invariants:
 * - No write approval card may be constructed without a successful simulation result.
 * - Estimated fee must not exceed the binding's `executionGuards.maxFeeBaseUnits`.
 * - Target selector must be in `target.allowedWriteSelectors`.
 * - Displays decoded call (with optional ERC-7730 clear-signing labels), simulated
 *   balance changes, contract & implementation address, function, value, and fee ceiling.
 *
 * Pure & total: zero I/O, never throws.
 */

import type { AbiFunction } from "viem";
import type { PayswapHostEncodedCall } from "./contract-adapter-abi.js";
import type { PayswapContractProfileBlock, PayswapContractTarget } from "./contract-adapter-binding.js";

export interface PayswapContractBalanceChange {
  readonly asset: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly deltaBaseUnits: string; // signed decimal integer string, e.g. "-5000000" or "+2000000000000000"
  readonly direction: "in" | "out" | "neutral";
}

export interface PayswapContractApprovalChange {
  readonly token: string;
  readonly spender: string;
  readonly amountBaseUnits: string;
}

export interface PayswapContractSimulationResult {
  readonly simulated: true;
  readonly simulatorKind: "eth_simulateV1" | "stub";
  readonly status: "success" | "reverted";
  readonly revertReason?: string;
  readonly gasUsedBaseUnits: string;
  readonly estimatedFeeBaseUnits: string;
  readonly balanceChanges: readonly PayswapContractBalanceChange[];
  readonly approvalsChanged?: readonly PayswapContractApprovalChange[];
  readonly blockNumber?: string;
}

export interface PayswapErc7730DisplayMetadata {
  readonly intentLabel: string;
  readonly fieldLabels: Readonly<Record<string, string>>;
  readonly metadataDigest: string;
}

export interface PayswapDecodedCallField {
  readonly name: string;
  readonly label: string;
  readonly type: string;
  readonly value: string;
}

export interface PayswapContractApprovalCardPresentation {
  readonly chainId: string;
  readonly protocol: string;
  readonly contractLabel: string;
  readonly contractAddress: string;
  readonly implementationAddress?: string;
  readonly functionName: string;
  readonly functionSignature: string;
  readonly selector: string;
  readonly intentLabel: string;
  readonly erc7730Verified: boolean;
  readonly decodedFields: readonly PayswapDecodedCallField[];
  readonly valueBaseUnits: string;
  readonly estimatedFeeBaseUnits: string;
  readonly feeCeilingBaseUnits: string;
  readonly balanceChanges: readonly {
    readonly asset: string;
    readonly symbol: string;
    readonly deltaBaseUnits: string;
    readonly formattedDelta: string;
    readonly direction: "in" | "out" | "neutral";
  }[];
  readonly simulationSummary: {
    readonly simulatorKind: "eth_simulateV1" | "stub";
    readonly status: "success";
    readonly gasUsedBaseUnits: string;
    readonly blockNumber?: string;
  };
  readonly calldataDigest: string;
}

export type PayswapContractApprovalCardResult =
  | { readonly kind: "ready"; readonly card: PayswapContractApprovalCardPresentation }
  | {
      readonly kind: "refused";
      readonly code:
        | "simulation_required"
        | "simulation_reverted"
        | "selector_not_allowlisted"
        | "contract_not_allowlisted"
        | "fee_exceeds_ceiling"
        | "erc7730_digest_mismatch";
      readonly message: string;
    };

function formatSignedTokenUnits(deltaBaseUnits: string, decimals: number, symbol: string): string {
  const raw = BigInt(deltaBaseUnits);
  const sign = raw < 0n ? "-" : raw > 0n ? "+" : "";
  const abs = raw < 0n ? -raw : raw;
  if (decimals === 0) {
    return `${sign}${abs.toString()} ${symbol}`;
  }
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${sign}${whole.toString()}.${frac} ${symbol}` : `${sign}${whole.toString()} ${symbol}`;
}

export function buildContractCallApprovalCard(input: {
  readonly chainId: string;
  readonly contractProfile: PayswapContractProfileBlock;
  readonly target: PayswapContractTarget;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly abiFunction: AbiFunction;
  readonly simulation: PayswapContractSimulationResult | null | undefined;
  readonly erc7730?: PayswapErc7730DisplayMetadata;
}): PayswapContractApprovalCardResult {
  const { chainId, contractProfile, target, encodedCall, abiFunction, simulation, erc7730 } = input;

  if (target.address.toLowerCase() !== encodedCall.contractAddress.toLowerCase()) {
    return {
      kind: "refused",
      code: "contract_not_allowlisted",
      message: "encoded call contract address does not match allowlisted target",
    };
  }

  const allowedSelectors = new Set(target.allowedWriteSelectors.map((s) => s.toLowerCase()));
  if (!allowedSelectors.has(encodedCall.selector.toLowerCase())) {
    return {
      kind: "refused",
      code: "selector_not_allowlisted",
      message: `selector ${encodedCall.selector} is not in target.allowedWriteSelectors`,
    };
  }

  if (!simulation || !simulation.simulated) {
    return {
      kind: "refused",
      code: "simulation_required",
      message: "mandatory simulation is required before constructing a contract approval card",
    };
  }

  if (simulation.status !== "success") {
    return {
      kind: "refused",
      code: "simulation_reverted",
      message: simulation.revertReason
        ? `simulation reverted: ${simulation.revertReason}`
        : "simulation reverted",
    };
  }

  const estimatedFee = BigInt(simulation.estimatedFeeBaseUnits);
  const feeCeiling = BigInt(contractProfile.executionGuards.maxFeeBaseUnits);
  if (estimatedFee > feeCeiling) {
    return {
      kind: "refused",
      code: "fee_exceeds_ceiling",
      message: `estimated fee ${estimatedFee.toString()} exceeds ceiling ${feeCeiling.toString()}`,
    };
  }

  let erc7730Verified = false;
  if (erc7730) {
    if (target.erc7730MetadataDigest && erc7730.metadataDigest !== target.erc7730MetadataDigest) {
      return {
        kind: "refused",
        code: "erc7730_digest_mismatch",
        message: "ERC-7730 display metadata digest does not match signed binding",
      };
    }
    erc7730Verified = Boolean(target.erc7730MetadataDigest);
  }

  const decodedFields: PayswapDecodedCallField[] = abiFunction.inputs.map((param, idx) => {
    const name = param.name || `arg${idx}`;
    const label = erc7730?.fieldLabels[name] ?? name;
    const rawVal = encodedCall.normalizedArgs[idx];
    const value = typeof rawVal === "string" ? rawVal : JSON.stringify(rawVal);
    return Object.freeze({ name, label, type: param.type, value });
  });

  const balanceChanges = simulation.balanceChanges.map((bc) =>
    Object.freeze({
      asset: bc.asset,
      symbol: bc.symbol,
      deltaBaseUnits: bc.deltaBaseUnits,
      formattedDelta: formatSignedTokenUnits(bc.deltaBaseUnits, bc.decimals, bc.symbol),
      direction: bc.direction,
    }),
  );

  return {
    kind: "ready",
    card: Object.freeze({
      chainId,
      protocol: contractProfile.protocol,
      contractLabel: target.label,
      contractAddress: target.address,
      ...(target.implementationAddress ? { implementationAddress: target.implementationAddress } : {}),
      functionName: encodedCall.functionName,
      functionSignature: encodedCall.signature,
      selector: encodedCall.selector,
      intentLabel: erc7730?.intentLabel ?? `Call ${encodedCall.functionName} on ${target.label}`,
      erc7730Verified,
      decodedFields: Object.freeze(decodedFields),
      valueBaseUnits: encodedCall.valueBaseUnits,
      estimatedFeeBaseUnits: simulation.estimatedFeeBaseUnits,
      feeCeilingBaseUnits: contractProfile.executionGuards.maxFeeBaseUnits,
      balanceChanges: Object.freeze(balanceChanges),
      simulationSummary: Object.freeze({
        simulatorKind: simulation.simulatorKind,
        status: "success" as const,
        gasUsedBaseUnits: simulation.gasUsedBaseUnits,
        ...(simulation.blockNumber ? { blockNumber: simulation.blockNumber } : {}),
      }),
      calldataDigest: encodedCall.calldataDigest,
    }),
  };
}
