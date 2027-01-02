import { describe, expect, it } from "vitest";
import { encodeAbiParameters, getCreate2Address, keccak256, type Hex } from "viem";
import {
  findProtocolWriteRule,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
  readBindingAsProtocolManifest,
  translateProtocolsToSinglePrivyPolicy,
  UNISWAP_V3_POOL_INIT_CODE_HASH,
} from "@zcode/shared/payswap";
import { PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING } from "../src/payswap/contractAdapter/contractCatalogue.js";
import {
  createPayswapProtocolToolsService,
  planProtocolActionBundle,
  resolveAndVerifyChildPool,
} from "../src/payswap/contractAdapter/protocolRuntime.js";
import { createStubContractSimulator } from "../src/payswap/contractAdapter/simulator.js";

describe("Protocol adapters: multiple contracts (migration steps 1-5)", () => {
  it("Step 1 (P.5): reads an existing single-contract binding as a 1-contract protocol manifest with role 'target'", () => {
    const manifest = readBindingAsProtocolManifest(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING);
    expect(manifest).not.toBeNull();
    expect(manifest!.contracts).toHaveLength(1);
    expect(manifest!.contracts[0]!.contractId).toBe("target");
    expect(manifest!.contracts[0]!.role).toBe("target");
    expect(manifest!.migratedFromSingleContract).toBe(true);
    expect(findProtocolWriteRule(manifest!, "target", "0xa9059cbb")).not.toBeNull();
  });

  it("Step 2: keys write rules by contractId + selector so two contracts sharing approve never collide", () => {
    // usdc has approve (0x095ea7b3) enabled; weth9 does NOT
    expect(findProtocolWriteRule(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, "usdc", "0x095ea7b3")).not.toBeNull();
    expect(findProtocolWriteRule(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, "weth9", "0x095ea7b3")).toBeNull();
  });

  it("uses the verified official Uniswap v3 Base Sepolia UniversalRouter address (0x492E6456...)", () => {
    expect(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.universalRouter).toBe(
      "0x492E6456D9528771018DeB9E87ef7750EF184104",
    );
    expect(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.universalRouter.toLowerCase()).not.toBe(
      "0x8702463e73f74d0b6765abceb314ef07acb92650",
    );
  });

  it("Step 3 (P.2): resolves child pools ONLY via signed factory + CREATE2 + code hash, refusing forged addresses", async () => {
    const tokenA = PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc;
    const tokenB = PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9;
    const [t0, t1] = tokenA.toLowerCase() < tokenB.toLowerCase() ? [tokenA, tokenB] : [tokenB, tokenA];
    const salt = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, 500]),
    );
    const expectedPool = getCreate2Address({
      from: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.factory,
      salt,
      bytecodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH,
    });
    const fakeBytecode = "0x6080604052" as Hex;

    const okRes = await resolveAndVerifyChildPool({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA,
      tokenB,
      fee: 500,
      lookupFactoryPool: async () => expectedPool,
      rpcClient: {
        call: async (method) => {
          if (method === "eth_getCode") return fakeBytecode;
          throw new Error("unexpected");
        },
      },
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.poolAddress.toLowerCase()).toBe(expectedPool.toLowerCase());
    }

    // Forged / mismatched pool address is refused
    const forgedRes = await resolveAndVerifyChildPool({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA,
      tokenB,
      fee: 500,
      lookupFactoryPool: async () => "0x9999999999999999999999999999999999999999",
      rpcClient: { call: async () => fakeBytecode },
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.code).toBe("create2_mismatch");
  });

  it("Step 4 (P.3): simulates composite action bundle in order, enforces action/protocol limits, selects EIP-5792 only when supported, and keeps protocol_call off by default", async () => {
    const steps = [
      {
        stepId: "approve_usdc",
        contractId: "usdc",
        amountBaseUnits: "10000000",
        encodedCall: {
          contractAddress: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
          functionName: "approve",
          selector: "0x095ea7b3" as Hex,
          calldata: "0x095ea7b30000" as Hex,
          valueBaseUnits: "0",
          stateMutability: "nonpayable" as const,
        },
      },
      {
        stepId: "swap_router",
        contractId: "swapRouter02",
        amountBaseUnits: "10000000",
        encodedCall: {
          contractAddress: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02,
          functionName: "exactInputSingle",
          selector: "0x04e45aaf" as Hex,
          calldata: "0x04e45aaf0000" as Hex,
          valueBaseUnits: "0",
          stateMutability: "nonpayable" as const,
        },
      },
    ];

    const okSim = createStubContractSimulator(() => ({
      simulated: true,
      simulatorKind: "stub",
      status: "success",
      gasUsedBaseUnits: "80000",
      estimatedFeeBaseUnits: "80000000000",
      balanceChanges: [],
    }));

    const seqPlan = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: "0x1111111111111111111111111111111111111111",
      steps,
      simulator: okSim,
      protocolSpentTodayBaseUnits: "0",
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(seqPlan.ok).toBe(true);
    if (seqPlan.ok) {
      expect(seqPlan.executionMode).toBe("sequential_confirmed");
      expect(seqPlan.bundleDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(seqPlan.totalEstimatedFeeBaseUnits).toBe("160000000000");
    }

    const batchPlan = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: "0x1111111111111111111111111111111111111111",
      steps,
      simulator: okSim,
      protocolSpentTodayBaseUnits: "0",
      walletSupportsEip5792AtomicBatch: true,
    });
    expect(batchPlan.ok).toBe(true);
    if (batchPlan.ok) expect(batchPlan.executionMode).toBe("eip5792_atomic_batch");

    // Protocol daily limit exceeded -> refused
    const overDaily = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: "0x1111111111111111111111111111111111111111",
      steps,
      simulator: okSim,
      protocolSpentTodayBaseUnits: "240000000",
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(overDaily.ok).toBe(false);
    if (!overDaily.ok) expect(overDaily.code).toBe("exceeds_protocol_daily_limit");

    // Reverted step refuses the whole approval card
    let calls = 0;
    const revertingSim = createStubContractSimulator(() => {
      calls += 1;
      return {
        simulated: true,
        simulatorKind: "stub",
        status: calls === 2 ? "reverted" : "success",
        revertReason: calls === 2 ? "Too little received" : undefined,
        gasUsedBaseUnits: "80000",
        estimatedFeeBaseUnits: "80000000000",
        balanceChanges: [],
      };
    });
    const reverted = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: "0x1111111111111111111111111111111111111111",
      steps,
      simulator: revertingSim,
      protocolSpentTodayBaseUnits: "0",
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.code).toBe("step_simulation_reverted");

    // Curated tools service keeps protocol_call off by default
    const toolsSvc = createPayswapProtocolToolsService({
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
    });
    expect(toolsSvc.describe().lowLevelProtocolCallEnabled).toBe(false);
    expect(toolsSvc.callLowLevel().ok).toBe(false);
  });

  it("Step 5: translates multiple protocols and addresses into ONE single Privy policy with Permit2 typed-data denied by default", () => {
    const legacyManifest = readBindingAsProtocolManifest(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING)!;
    const translated = translateProtocolsToSinglePrivyPolicy({
      policyName: "PaySwap Merchant Combined Policy",
      chainIdNum: 84532,
      manifests: [legacyManifest, PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
    });
    expect(translated.ok).toBe(true);
    if (translated.ok) {
      expect(translated.contractCount).toBe(2); // USDC + SwapRouter02
      expect(translated.permit2TypedDataDenied).toBe(true);
      const denyTypedData = translated.policy.rules.find(
        (r) => r.method === "eth_signTypedData_v4" && r.action === "DENY",
      );
      expect(denyTypedData).toBeDefined();
    }
  });
});
