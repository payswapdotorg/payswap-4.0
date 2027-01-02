import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  getCreate2Address,
  keccak256,
  toFunctionSelector,
  type Hex,
} from "viem";
import {
  evaluateContractWritePolicy,
  findProtocolWriteRule,
  parsePayswapProtocolManifest,

  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
  readBindingAsProtocolManifest,
  translateProtocolsToSinglePrivyPolicy,
  UNISWAP_V3_POOL_INIT_CODE_HASH,
  validateAndEncodeTypedIntent,
} from "@zcode/shared/payswap";
import { PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING } from "../src/payswap/contractAdapter/contractCatalogue.js";
import {
  createProtocolAdapterDraft,
  createPayswapContractDailySpendLedger,
  createPayswapProtocolActionStatusStore,
  createPayswapProtocolToolsService,
  createStubContractSimulator,
  planProtocolActionBundle,
  resolveAndVerifyChildPool,
} from "../src/payswap/contractAdapter/index.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8-proto-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const OWNER = "0x1111111111111111111111111111111111111111";

describe("PaySwap P8 — Protocol Adapter security properties & negative probes", () => {
  it("Major 10: readBindingAsProtocolManifest preserves embedded protocolManifest and falls back for legacy 1-contract bindings", () => {
    // Legacy 1-contract binding compatibility
    const legacy = readBindingAsProtocolManifest(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING);
    expect(legacy).not.toBeNull();
    expect(legacy!.migratedFromSingleContract).toBe(true);
    expect(legacy!.contracts).toHaveLength(1);
    expect(legacy!.contracts[0]!.contractId).toBe("target");

    // Multi-contract binding with embedded protocolManifest preserves all roles, address book, childRules, actions
    const embeddedBinding = {
      ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
      contract: {
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        protocolManifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      },
    };
    const resolved = readBindingAsProtocolManifest(embeddedBinding);
    expect(resolved).toBe(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST);
    expect(resolved!.contracts.length).toBeGreaterThan(1);
    expect(resolved!.childRules).toHaveLength(1);
    expect(resolved!.actions).toHaveLength(1);
    expect(resolved!.addressesByNetwork["eip155:84532"]?.swapRouter02?.address).toBe(
      PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02,
    );
  });

  it("Major 8: evaluateContractWritePolicy keys live matching by contractId + selector and rejects negative spend", () => {
    const usdcAbi = PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc!;
    const encodedRes = validateAndEncodeTypedIntent({
      abi: usdcAbi,
      intent: {
        contractAddress: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
        functionName: "approve",
        args: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02, "10000000"],
      },
    });
    expect(encodedRes.kind).toBe("encoded");
    if (encodedRes.kind !== "encoded") return;

    const abiFn = usdcAbi.find((item) => item.type === "function" && item.name === "approve");
    if (!abiFn || abiFn.type !== "function") throw new Error("missing approve abi");

    const policy = {
      unverifiedPolicy: "read_only" as const,
      ownAddress: OWNER,
      allowedTokens: [`eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc}`],
      rules: [
        {
          contractId: "usdc",
          enabled: true,
          selector: "0x095ea7b3",
          functionName: "approve",
          maxAmountBaseUnits: "50000000",
          dailyMaxAmountBaseUnits: "200000000",
        },
      ],
    };

    // Matching contractId + selector succeeds
    const allowed = evaluateContractWritePolicy({
      encodedCall: encodedRes.encoded,
      abiFunction: abiFn,
      abiVerified: true,
      policy,
      contractId: "usdc",
      requestedAmountBaseUnits: "10000000",
      dailySpentBaseUnits: "0",
    });
    expect(allowed.kind).toBe("allowed");

    // Different contractId with identical selector (0x095ea7b3) MUST be refused
    const wrongContract = evaluateContractWritePolicy({
      encodedCall: encodedRes.encoded,
      abiFunction: abiFn,
      abiVerified: true,
      policy,
      contractId: "weth9",
      requestedAmountBaseUnits: "10000000",
      dailySpentBaseUnits: "0",
    });
    expect(wrongContract.kind).toBe("refused");
    if (wrongContract.kind === "refused") expect(wrongContract.code).toBe("write_function_not_enabled");

    // Omitting contractId when rules are contract-keyed MUST be refused
    const missingContract = evaluateContractWritePolicy({
      encodedCall: encodedRes.encoded,
      abiFunction: abiFn,
      abiVerified: true,
      policy,
      requestedAmountBaseUnits: "10000000",
      dailySpentBaseUnits: "0",
    });
    expect(missingContract.kind).toBe("refused");

    // Negative dailySpentBaseUnits MUST be refused
    const negSpend = evaluateContractWritePolicy({
      encodedCall: encodedRes.encoded,
      abiFunction: abiFn,
      abiVerified: true,
      policy,
      contractId: "usdc",
      requestedAmountBaseUnits: "10000000",
      dailySpentBaseUnits: "-999999999999",
    });
    expect(negSpend.kind).toBe("refused");
    if (negSpend.kind === "refused") expect(negSpend.code).toBe("invalid_amount");

    // Manifest helper also keys strictly by contractId + selector
    expect(findProtocolWriteRule(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, "usdc", "0x095ea7b3")).not.toBeNull();
    expect(findProtocolWriteRule(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, "weth9", "0x095ea7b3")).toBeNull();
  });

  it("Major 7: parser & runtime reject zero hashes, enforce expectedCodeHash, and use signed lookupFunction", async () => {
    // Curated Uniswap v3 Base Sepolia manifest parses cleanly with real non-zero digests & code hash
    const parsedCurated = parsePayswapProtocolManifest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST);
    expect(parsedCurated.kind).toBe("valid");

    // Negative probe: parser rejects all-zero expectedCodeHash, all-zero initCodeHash, and placeholder/zero abiDigest
    const zeroHash = "0x" + "0".repeat(64);
    const badZeroCode = parsePayswapProtocolManifest({
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          expectedCodeHash: zeroHash,
        },
      ],
    });
    expect(badZeroCode.kind).toBe("invalid");

    const badZeroInit = parsePayswapProtocolManifest({
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          initCodeHash: zeroHash,
        },
      ],
    });
    expect(badZeroInit.kind).toBe("invalid");

    const badPlaceholderDigest = parsePayswapProtocolManifest({
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      contracts: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.contracts.map((c, i) =>
        i === 0 ? { ...c, abiDigest: "sha256:placeholder-v1" } : c,
      ),
    });
    expect(badPlaceholderDigest.kind).toBe("invalid");

    // Runtime fails closed if a zero expectedCodeHash reaches resolveAndVerifyChildPool
    const zeroRuleManifest = {
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          expectedCodeHash: zeroHash,
        },
      ],
    };
    const zeroRes = await resolveAndVerifyChildPool({
      manifest: zeroRuleManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
      tokenB: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
      fee: 500,
      rpcClient: { call: async () => "0x" },
    });
    expect(zeroRes.ok).toBe(false);
    if (!zeroRes.ok) expect(zeroRes.code).toBe("invalid_child_rule");

    // Positive + negative probes with custom signed lookupFunction and real code hash verification
    const usdc = getAddress(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc);
    const weth = getAddress(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9);
    const [token0, token1] = usdc.toLowerCase() < weth.toLowerCase() ? [usdc, weth] : [weth, usdc];
    const salt = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [token0, token1, 500]),
    );
    const expectedPool = getAddress(
      getCreate2Address({
        from: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.factory,
        salt,
        bytecodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH,
      }),
    );

    const matchingRuntimeBytecode = "0x60806040526004361061001e5760003560e01c" as Hex;
    const matchingCodeHash = keccak256(matchingRuntimeBytecode);
    const customLookupManifest = {
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          lookupFunction: "findCustomPool",
          expectedCodeHash: matchingCodeHash,
        },
      ],
    };

    const observedSelectors: string[] = [];
    const expectedCustomSelector = toFunctionSelector("findCustomPool(address,address,uint24)");

    // Fake/mismatched bytecode MUST be refused (code_hash_mismatch)
    const mismatched = await resolveAndVerifyChildPool({
      manifest: customLookupManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: usdc,
      tokenB: weth,
      fee: 500,
      rpcClient: {
        async call(method, params) {
          if (method === "eth_call") {
            const tx = params[0] as { data: string };
            observedSelectors.push(tx.data.slice(0, 10));
            return encodeAbiParameters([{ type: "address" }], [expectedPool]);
          }
          if (method === "eth_getCode") return "0x60006000fd";
          return "0x";
        },
      },
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.code).toBe("code_hash_mismatch");
    // Proves signed lookupFunction was used instead of hardcoded 0x1698ee82
    expect(observedSelectors[0]).toBe(expectedCustomSelector);
    expect(observedSelectors[0]).not.toBe("0x1698ee82");

    // Matching CREATE2 + matching runtime code hash succeeds
    const verified = await resolveAndVerifyChildPool({
      manifest: customLookupManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: usdc,
      tokenB: weth,
      fee: 500,
      rpcClient: {
        async call(method) {
          if (method === "eth_call") return encodeAbiParameters([{ type: "address" }], [expectedPool]);
          if (method === "eth_getCode") return matchingRuntimeBytecode;
          return "0x";
        },
      },
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.poolAddress).toBe(expectedPool);
      expect(verified.codeHash).toBe(matchingCodeHash);
    }
  });

  it("Major 6 + Minors: host-side planner enforces templates, address book, ABI digests, calldata amounts (no approve+swap double-count), durable ledger, shared-state sequence sim, approval card & durable step status", async () => {
    const dir = makeTempDir();
    const ledger = createPayswapContractDailySpendLedger({ filePath: join(dir, "spend.json") });
    const statusFile = join(dir, "actions.json");
    const statusStore = createPayswapProtocolActionStatusStore({ filePath: statusFile });

    let sequenceBatchLengths: number[] = [];
    const sharedStateSimulator = createStubContractSimulator(
      () => ({
        simulated: true,
        simulatorKind: "stub",
        status: "success",
        gasUsedBaseUnits: "50000",
        estimatedFeeBaseUnits: "50000000000000",
        balanceChanges: [],
      }),
      (req) => {
        // Verify all steps were sent in ONE shared-state sequence call
        sequenceBatchLengths.push(req.encodedCalls.length);
        return req.encodedCalls.map(() => ({
          simulated: true as const,
          simulatorKind: "stub" as const,
          status: "success" as const,
          gasUsedBaseUnits: "60000",
          estimatedFeeBaseUnits: "60000000000000",
          balanceChanges: [],
        }));
      },
    );

    const swapStepIntents = [
      {
        stepId: "approve_usdc",
        args: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02, "10000000"],
        tokenCaip19: `eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc}`,
      },
      {
        stepId: "swap_router",
        args: [
          {
            tokenIn: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
            tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
            fee: 500,
            recipient: OWNER,
            amountIn: "10000000",
            amountOutMinimum: "1",
            sqrtPriceLimitX96: "0",
          },
        ],
        tokenCaip19: `eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc}`,
      },
    ];

    // 1. Positive: approve(10M) + swap(10M) counts as 10M (NOT 20M double-count), simulates on shared state, creates 1 approval card & persists durable status
    const plan = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      statusStore,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.totalAmountBaseUnits).toBe("10000000"); // no double counting!
    expect(plan.executionMode).toBe("sequential_confirmed");
    expect(sequenceBatchLengths).toEqual([2]); // one shared-state sequence call
    expect(plan.approvalCard.bundleDigest).toBe(plan.bundleDigest);
    expect(plan.approvalCard.steps).toHaveLength(2);
    expect(plan.stepPlans[0]!.encodedCall.contractAddress).toBe(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc);
    expect(plan.stepPlans[1]!.encodedCall.contractAddress).toBe(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02);

    // Durable step status survives reload from disk
    statusStore.updateStepStatus({
      bundleDigest: plan.bundleDigest,
      stepId: "approve_usdc",
      status: "confirmed",
      txHash: "0x" + "a".repeat(64),
    });
    const reloadedStore = createPayswapProtocolActionStatusStore({ filePath: statusFile });
    const persisted = reloadedStore.getBundle(plan.bundleDigest);
    expect(persisted?.status).toBe("submitted");
    expect(persisted?.steps[0]?.status).toBe("confirmed");
    expect(persisted?.steps[1]?.status).toBe("pending_approval");

    // 2. Negative probe: off-template step MUST be refused
    const offTemplate = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        ...swapStepIntents,
        { stepId: "evil_drain", args: [] },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(offTemplate.ok).toBe(false);
    if (!offTemplate.ok) expect(offTemplate.code).toBe("off_template_step");

    // 3. Negative probe: tampered ABI fails signed abiDigest check
    const tamperedAbi = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      abisByContractId: { ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS, usdc: [] },
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(tamperedAbi.ok).toBe(false);
    if (!tamperedAbi.ok) expect(tamperedAbi.code).toBe("abi_missing_or_digest_mismatch");

    // 4. Negative probe: unlimited ERC-20 approval MUST be refused
    const unlimited = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        {
          stepId: "approve_usdc",
          args: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02, (1n << 255n).toString()],
        },
        swapStepIntents[1]!,
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(unlimited.ok).toBe(false);
    if (!unlimited.ok) expect(unlimited.code).toBe("unlimited_approval_refused");

    // 5. Negative probe: malformed / negative ledger spend MUST be refused
    const badLedger = {
      ...ledger,
      getProtocolDailySpentBaseUnits: () => "-999999999999",
    };
    const negLedger = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: badLedger,
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(negLedger.ok).toBe(false);
    if (!negLedger.ok) expect(negLedger.code).toBe("invalid_ledger_spend");

    // 6. Negative probe: revert on step 2 in shared-state sequence refuses approval card
    const revertingSim = createStubContractSimulator(
      () => ({ simulated: true, simulatorKind: "stub", status: "success", gasUsedBaseUnits: "1", estimatedFeeBaseUnits: "1", balanceChanges: [] }),
      () => [
        { simulated: true, simulatorKind: "stub", status: "success", gasUsedBaseUnits: "50000", estimatedFeeBaseUnits: "50000", balanceChanges: [] },
        { simulated: true, simulatorKind: "stub", status: "reverted", revertReason: "Too little received", gasUsedBaseUnits: "0", estimatedFeeBaseUnits: "0", balanceChanges: [] },
      ],
    );
    const reverted = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: revertingSim,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
    });
    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.code).toBe("step_simulation_reverted");

    // 7. Curated tools service: protocol_read, protocol_plan_action, protocol_action_status all work; protocol_call off by default
    const tools = createPayswapProtocolToolsService({
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
      abisByProtocol: { "protocol.uniswap-v3": PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS },
      rpcClient: {
        async call() {
          return encodeFunctionResult({
            abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc!,
            functionName: "balanceOf",
            result: 42000000n,
          });
        },
      },
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      statusStore,
    });
    const readRes = await tools.read({
      protocolId: "protocol.uniswap-v3",
      chainId: "eip155:84532",
      contractId: "usdc",
      functionName: "balanceOf",
      args: [OWNER],
    });
    expect(readRes.ok).toBe(true);
    if (readRes.ok) expect(readRes.decodedResult).toBe(42000000n);

    const plannedViaTool = await tools.planAction({
      protocolId: "protocol.uniswap-v3",
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      walletSupportsEip5792AtomicBatch: true,
    });
    expect(plannedViaTool.ok).toBe(true);
    if (plannedViaTool.ok) {
      expect(plannedViaTool.executionMode).toBe("eip5792_atomic_batch");
      const statusRes = tools.actionStatus({ bundleDigest: plannedViaTool.bundleDigest });
      expect(statusRes.ok).toBe(true);
    }

    expect(tools.callLowLevel().ok).toBe(false);
  });

  it("Major 9: translateProtocolsToSinglePrivyPolicy enforces function_name, all 4 explicit denies, and testnet-only restriction", () => {
    const legacyManifest = readBindingAsProtocolManifest(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING)!;
    const translated = translateProtocolsToSinglePrivyPolicy({
      policyName: "PaySwap Combined Testnet Policy",
      chainIdNum: 84532,
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, legacyManifest],
    });
    expect(translated.ok).toBe(true);
    if (!translated.ok) return;

    // All 4 explicit denies must be present
    const deniedMethods = new Set(
      translated.policy.rules.filter((r) => r.action === "DENY").map((r) => r.method),
    );
    expect(deniedMethods.has("exportPrivateKey")).toBe(true);
    expect(deniedMethods.has("eth_sign")).toBe(true);
    expect(deniedMethods.has("eth_signTransaction")).toBe(true);
    expect(deniedMethods.has("eth_signTypedData_v4")).toBe(true);

    // Every ALLOW rule must include chain_id, to, AND ethereum_calldata function_name
    const allowRules = translated.policy.rules.filter((r) => r.action === "ALLOW");
    expect(allowRules.length).toBeGreaterThanOrEqual(2);
    for (const rule of allowRules) {
      expect(rule.conditions.some((c) => c.field_source === "ethereum_transaction" && c.field === "chain_id" && c.value === "84532")).toBe(true);
      expect(rule.conditions.some((c) => c.field_source === "ethereum_transaction" && c.field === "to")).toBe(true);
      expect(rule.conditions.some((c) => c.field_source === "ethereum_calldata" && c.field === "function_name")).toBe(true);
    }

    // Negative probe: mainnet chain IDs (including Unichain 130, World Chain 480, Berachain 80094, Ethereum 1, Base 8453) MUST be refused
    for (const mainnetId of [1, 130, 480, 8453, 80094]) {
      const blocked = translateProtocolsToSinglePrivyPolicy({
        policyName: "Bad Mainnet Policy",
        chainIdNum: mainnetId,
        manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe("mainnet_chain_refused");
    }
  });

  it("Minor (protocolDraft): discovered contracts without verified ABI never get zero abiDigest or abiVerified: true", async () => {
    const res = await createProtocolAdapterDraft({
      providerId: "community.demo-dex",
      protocolId: "demo-dex",
      protocolName: "Demo DEX",
      publisher: "community",
      version: "1.0.0",
      protocolVersionLabel: "v1",
      chainId: "eip155:84532",
      ownAddress: OWNER,
      contracts: [
        {
          contractId: "factory",
          label: "Factory",
          role: "factory",
          discoveryMode: "fixed",
          address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.factory,
        },
        {
          contractId: "pool",
          label: "Pool",
          role: "child_pool",
          discoveryMode: "discovered",
        },
      ],
      childRules: [
        {
          childContractId: "pool",
          factoryContractId: "factory",
          lookupFunction: "getPool",
          initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH,
          expectedCodeHash: "0x" + "22".repeat(32),
          allowedChildSelectors: [],
          allowDirectWrite: false,
        },
      ],
      writeRules: [],
      httpClient: {
        async getJson() {
          return {
            status: 200,
            body: {
              match: "exact_match",
              compilation: { name: "USDC" },
              abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc,
            },
          };
        },
      },
      rpcClientForChain: () => ({
        async call(method) {
          if (method === "eth_getCode") return "0x6080604052";
          return "0x" + "0".repeat(64);
        },
      }),
    });
    expect(res.kind, res.kind === "refused" ? `${res.code}: ${res.message}` : "").toBe("created");
    if (res.kind !== "created") return;
    const pool = res.manifest.contracts.find((c) => c.contractId === "pool");
    expect(pool).toBeDefined();
    expect(pool!.abiVerified).toBe(false);
    expect(pool!.abiDigest).not.toBe("sha256:" + "0".repeat(64));
    expect(/^sha256:[0-9a-f]{64}$/.test(pool!.abiDigest)).toBe(true);
  });
});
