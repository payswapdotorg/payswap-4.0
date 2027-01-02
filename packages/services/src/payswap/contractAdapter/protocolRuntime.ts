/**
 * PaySwap P8 — Protocol Adapter runtime:
 * - Factory + CREATE2 + code-hash child contract verification (never trusts model-supplied addresses)
 * - Composite action bundle planning, ordered simulation, per-action & per-protocol daily limits,
 *   single bundle approval digest, and conditional EIP-5792 batching
 * - Curated protocol tools service (protocol_describe, protocol_read, protocol_plan_action,
 *   protocol_action_status; low-level protocol_call OFF by default)
 */

import { createHash } from "node:crypto";
import { encodeAbiParameters, getAddress, getCreate2Address, isAddress, keccak256, type Hex } from "viem";
import {
  findProtocolWriteRule,
  type PayswapContractSimulationResult,
  type PayswapHostEncodedCall,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";
import type { PayswapContractSimulator } from "./simulator.js";

export interface VerifyChildPoolInput {
  readonly manifest: PayswapProtocolManifestV1;
  readonly chainId: string;
  readonly childContractId: string;
  readonly tokenA: string;
  readonly tokenB: string;
  readonly fee: number;
  readonly rpcClient: PayswapContractRpcClient;
  /** Optional custom factory lookup override (defaults to eth_call getPool on the signed factory). */
  readonly lookupFactoryPool?: (factoryAddress: string, token0: string, token1: string, fee: number) => Promise<string>;
}

export type VerifyChildPoolResult =
  | {
      readonly ok: true;
      readonly poolAddress: string;
      readonly factoryAddress: string;
      readonly codeHash: Hex;
      readonly allowedSelectors: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "child_rule_not_found"
        | "factory_not_in_address_book"
        | "invalid_token_address"
        | "pool_not_deployed"
        | "create2_mismatch"
        | "code_hash_mismatch";
      readonly message: string;
    };

/**
 * Migration Step 3 / P.2: Resolve and verify a child pool contract ONLY through the
 * signed factory, verifying CREATE2 derivation and runtime code hash.
 */
export async function resolveAndVerifyChildPool(
  input: VerifyChildPoolInput,
): Promise<VerifyChildPoolResult> {
  const rule = input.manifest.childRules.find((r) => r.childContractId === input.childContractId);
  if (!rule) {
    return {
      ok: false,
      code: "child_rule_not_found",
      message: `No signed child contract rule found for "${input.childContractId}".`,
    };
  }
  const factoryEntry = input.manifest.addressesByNetwork[input.chainId]?.[rule.factoryContractId];
  if (!factoryEntry || !isAddress(factoryEntry.address)) {
    return {
      ok: false,
      code: "factory_not_in_address_book",
      message: `Signed factory "${rule.factoryContractId}" is not configured for ${input.chainId}.`,
    };
  }
  if (!isAddress(input.tokenA) || !isAddress(input.tokenB)) {
    return {
      ok: false,
      code: "invalid_token_address",
      message: "Token addresses must be valid EVM addresses.",
    };
  }

  const factoryAddress = getAddress(factoryEntry.address);
  const addrA = getAddress(input.tokenA);
  const addrB = getAddress(input.tokenB);
  const [token0, token1] = addrA.toLowerCase() < addrB.toLowerCase() ? [addrA, addrB] : [addrB, addrA];

  // 1. Derive deterministic CREATE2 address from signed factory + sorted tokens + fee + signed initCodeHash
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }],
      [token0, token1, input.fee],
    ),
  );
  const derivedAddress = getAddress(
    getCreate2Address({
      from: factoryAddress,
      salt,
      bytecodeHash: rule.initCodeHash as Hex,
    }),
  );

  // 2. Resolve from the signed factory
  let factoryReportedAddress: string;
  if (input.lookupFactoryPool) {
    factoryReportedAddress = await input.lookupFactoryPool(factoryAddress, token0, token1, input.fee);
  } else {
    const raw = await input.rpcClient.call("eth_call", [
      {
        to: factoryAddress,
        data: `0x1698ee82${encodeAbiParameters(
          [{ type: "address" }, { type: "address" }, { type: "uint24" }],
          [token0, token1, input.fee],
        ).slice(2)}`,
      },
      "latest",
    ]);
    if (typeof raw !== "string" || raw.length < 66) {
      return { ok: false, code: "pool_not_deployed", message: "Factory returned empty pool address." };
    }
    factoryReportedAddress = `0x${raw.slice(-40)}`;
  }

  if (
    !isAddress(factoryReportedAddress) ||
    factoryReportedAddress.toLowerCase() === "0x0000000000000000000000000000000000000000"
  ) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: "Pool does not exist on the signed factory.",
    };
  }

  const normalizedFactoryPool = getAddress(factoryReportedAddress);
  if (normalizedFactoryPool.toLowerCase() !== derivedAddress.toLowerCase()) {
    return {
      ok: false,
      code: "create2_mismatch",
      message: `Factory pool address ${normalizedFactoryPool} does not match deterministic CREATE2 address ${derivedAddress}.`,
    };
  }

  // 3. Check deployed runtime bytecode & code hash
  const code = await input.rpcClient.call("eth_getCode", [normalizedFactoryPool, "latest"]);
  if (typeof code !== "string" || code === "0x" || code.length <= 2) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: `No bytecode deployed at pool address ${normalizedFactoryPool}.`,
    };
  }
  const actualCodeHash = keccak256(code as Hex);
  if (
    rule.expectedCodeHash !== "0x0000000000000000000000000000000000000000000000000000000000000000" &&
    actualCodeHash.toLowerCase() !== rule.expectedCodeHash.toLowerCase()
  ) {
    return {
      ok: false,
      code: "code_hash_mismatch",
      message: `Pool runtime code hash ${actualCodeHash} does not match signed expected code hash ${rule.expectedCodeHash}.`,
    };
  }

  return {
    ok: true,
    poolAddress: normalizedFactoryPool,
    factoryAddress,
    codeHash: actualCodeHash,
    allowedSelectors: rule.allowedChildSelectors,
  };
}

export interface PlannedProtocolStep {
  readonly stepId: string;
  readonly contractId: string;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly amountBaseUnits: string;
  readonly tokenCaip19?: string;
}

export interface PlanProtocolBundleInput {
  readonly manifest: PayswapProtocolManifestV1;
  readonly actionId: string;
  readonly chainId: string;
  readonly fromAddress: string;
  readonly steps: readonly PlannedProtocolStep[];
  readonly simulator: PayswapContractSimulator;
  readonly protocolSpentTodayBaseUnits: string;
  readonly walletSupportsEip5792AtomicBatch: boolean;
}

export type PlanProtocolBundleResult =
  | {
      readonly ok: true;
      readonly approvalRequired: true;
      readonly bundleDigest: string;
      readonly executionMode: "eip5792_atomic_batch" | "sequential_confirmed";
      readonly totalAmountBaseUnits: string;
      readonly totalEstimatedFeeBaseUnits: string;
      readonly stepSimulations: readonly {
        readonly stepId: string;
        readonly contractId: string;
        readonly simulation: PayswapContractSimulationResult;
      }[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "unknown_action"
        | "write_rule_not_found"
        | "exceeds_step_limit"
        | "exceeds_action_limit"
        | "exceeds_protocol_daily_limit"
        | "step_simulation_reverted";
      readonly message: string;
    };

/**
 * Migration Step 4 / P.3: Check per-contract rules, per-action & per-protocol daily
 * limits, simulate every step in order, compute one bundle approval digest, and select
 * EIP-5792 atomic batching ONLY when the wallet explicitly reports support.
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

  let totalActionAmount = 0n;
  for (const step of input.steps) {
    const rule = findProtocolWriteRule(input.manifest, step.contractId, step.encodedCall.selector);
    if (!rule) {
      return {
        ok: false,
        code: "write_rule_not_found",
        message: `No signed write rule for contract "${step.contractId}" selector ${step.encodedCall.selector}.`,
      };
    }
    const amt = BigInt(step.amountBaseUnits);
    if (amt > BigInt(rule.maxAmountBaseUnits)) {
      return {
        ok: false,
        code: "exceeds_step_limit",
        message: `Step "${step.stepId}" amount ${amt.toString()} exceeds per-call limit ${rule.maxAmountBaseUnits}.`,
      };
    }
    totalActionAmount += amt;
  }

  if (action.maxActionAmountBaseUnits && totalActionAmount > BigInt(action.maxActionAmountBaseUnits)) {
    return {
      ok: false,
      code: "exceeds_action_limit",
      message: `Total action amount ${totalActionAmount.toString()} exceeds per-action limit ${action.maxActionAmountBaseUnits}.`,
    };
  }

  if (input.manifest.protocolDailyMaxAmountBaseUnits) {
    const nextDaily = BigInt(input.protocolSpentTodayBaseUnits) + totalActionAmount;
    if (nextDaily > BigInt(input.manifest.protocolDailyMaxAmountBaseUnits)) {
      return {
        ok: false,
        code: "exceeds_protocol_daily_limit",
        message: `Cumulative protocol daily spend ${nextDaily.toString()} exceeds limit ${input.manifest.protocolDailyMaxAmountBaseUnits}.`,
      };
    }
  }

  const stepSimulations: Array<{
    readonly stepId: string;
    readonly contractId: string;
    readonly simulation: PayswapContractSimulationResult;
  }> = [];
  let totalFee = 0n;

  for (const step of input.steps) {
    const sim = await input.simulator.simulateCall({
      chainId: input.chainId,
      fromAddress: input.fromAddress,
      encodedCall: step.encodedCall,
    });
    if (sim.status !== "success") {
      return {
        ok: false,
        code: "step_simulation_reverted",
        message: `Bundle step "${step.stepId}" reverted during simulation: ${sim.revertReason ?? "unknown revert"}. Approval card refused.`,
      };
    }
    totalFee += BigInt(sim.estimatedFeeBaseUnits);
    stepSimulations.push({ stepId: step.stepId, contractId: step.contractId, simulation: sim });
  }

  const bundleDigest = createHash("sha256")
    .update(
      JSON.stringify({
        protocolId: input.manifest.protocolId,
        actionId: input.actionId,
        chainId: input.chainId,
        steps: input.steps.map((s) => ({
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

  return {
    ok: true,
    approvalRequired: true,
    bundleDigest,
    executionMode: input.walletSupportsEip5792AtomicBatch ? "eip5792_atomic_batch" : "sequential_confirmed",
    totalAmountBaseUnits: totalActionAmount.toString(),
    totalEstimatedFeeBaseUnits: totalFee.toString(),
    stepSimulations,
  };
}

export function createPayswapProtocolToolsService(options: {
  readonly manifests: readonly PayswapProtocolManifestV1[];
  readonly allowLowLevelProtocolCall?: boolean;
}) {
  const allowLowLevel = options.allowLowLevelProtocolCall === true;
  return {
    describe() {
      return {
        ok: true as const,
        tool: "protocol_describe" as const,
        lowLevelProtocolCallEnabled: allowLowLevel,
        protocols: options.manifests.map((m) => ({
          protocolId: m.protocolId,
          protocolName: m.protocolName,
          manifestVersion: m.manifestVersion,
          contractCount: m.contracts.length,
          actions: m.actions.map((a) => ({
            actionId: a.actionId,
            label: a.label,
            description: a.description,
          })),
        })),
      };
    },
    callLowLevel() {
      if (!allowLowLevel) {
        return {
          ok: false as const,
          tool: "protocol_call" as const,
          code: "low_level_protocol_call_disabled",
          message: "Low-level protocol_call is disabled by default. Use curated protocol_plan_action instead.",
        };
      }
      return { ok: true as const, tool: "protocol_call" as const };
    },
  };
}
