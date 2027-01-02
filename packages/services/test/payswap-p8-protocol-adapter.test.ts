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

    // Runtime fails closed if a zero initCodeHash reaches resolveAndVerifyChildPool
    const zeroRuleManifest = {
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          initCodeHash: zeroHash,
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

    // POOL CHECK agreed design: signed factory + signed lookupFunction + CREATE2 + non-empty code + token0/token1/fee + selector check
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

    const customLookupManifest = {
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      childRules: [
        {
          ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.childRules[0]!,
          lookupFunction: "findCustomPool",
        },
      ],
    };
    const expectedCustomSelector = toFunctionSelector("findCustomPool(address,address,uint24)");
    const token0Sel = toFunctionSelector("token0()");
    const token1Sel = toFunctionSelector("token1()");
    const feeSel = toFunctionSelector("fee()");

    const observedSelectors: string[] = [];
    // Negative probe: mismatched fee() returned by pool MUST be refused (pool_params_mismatch)
    const badFee = await resolveAndVerifyChildPool({
      manifest: customLookupManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: usdc,
      tokenB: weth,
      fee: 500,
      requestedSelector: "0x3850c7bd",
      rpcClient: {
        async call(method, params) {
          if (method === "eth_getCode") return "0x6080604052";
          if (method === "eth_call") {
            const tx = params[0] as { data: string };
            const sel = tx.data.slice(0, 10);
            observedSelectors.push(sel);
            if (sel === expectedCustomSelector) return encodeAbiParameters([{ type: "address" }], [expectedPool]);
            if (sel === token0Sel) return encodeAbiParameters([{ type: "address" }], [token0]);
            if (sel === token1Sel) return encodeAbiParameters([{ type: "address" }], [token1]);
            if (sel === feeSel) return encodeAbiParameters([{ type: "uint24" }], [3000]); // wrong fee!
          }
          return "0x";
        },
      },
    });
    expect(badFee.ok).toBe(false);
    if (!badFee.ok) expect(badFee.code).toBe("pool_params_mismatch");
    expect(observedSelectors[0]).toBe(expectedCustomSelector);
    expect(observedSelectors[0]).not.toBe("0x1698ee82");

    // Negative probe: disallowed selector on child rule MUST be refused
    const badSel = await resolveAndVerifyChildPool({
      manifest: customLookupManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: usdc,
      tokenB: weth,
      fee: 500,
      requestedSelector: "0xdeadbeef",
      rpcClient: { call: async () => "0x" },
    });
    expect(badSel.ok).toBe(false);
    if (!badSel.ok) expect(badSel.code).toBe("selector_not_allowed");

    // Positive: matching factory + CREATE2 + non-empty code + matching token0/token1/fee + allowed selector
    const verified = await resolveAndVerifyChildPool({
      manifest: customLookupManifest,
      chainId: "eip155:84532",
      childContractId: "pool",
      tokenA: usdc,
      tokenB: weth,
      fee: 500,
      requestedSelector: "0x3850c7bd",
      rpcClient: {
        async call(method, params) {
          if (method === "eth_getCode") return "0x6080604052";
          if (method === "eth_call") {
            const tx = params[0] as { data: string };
            const sel = tx.data.slice(0, 10);
            if (sel === expectedCustomSelector) return encodeAbiParameters([{ type: "address" }], [expectedPool]);
            if (sel === token0Sel) return encodeAbiParameters([{ type: "address" }], [token0]);
            if (sel === token1Sel) return encodeAbiParameters([{ type: "address" }], [token1]);
            if (sel === feeSel) return encodeAbiParameters([{ type: "uint24" }], [500]);
          }
          return "0x";
        },
      },
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.poolAddress).toBe(expectedPool);
      expect(verified.token0).toBe(token0);
      expect(verified.token1).toBe(token1);
      expect(verified.fee).toBe(500);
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
        return req.encodedCalls.map((call, idx) => ({
          simulated: true as const,
          simulatorKind: "stub" as const,
          status: "success" as const,
          gasUsedBaseUnits: "60000",
          estimatedFeeBaseUnits: "60000000000000",
          balanceChanges:
            idx === 1 && call.functionName === "exactInputSingle"
              ? [
                  {
                    asset: `eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9}`,
                    deltaBaseUnits: "+10000000000000000",
                  },
                ]
              : [],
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
            amountOutMinimum: "9900000000000000",
            sqrtPriceLimitX96: "0",
          },
        ],
        deadlineUnixSeconds: Math.floor(Date.parse("2027-01-02T12:00:00.000Z") / 1000) + 300,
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
    // Major 3: approval card displays decoded arguments for every step
    expect(plan.approvalCard.steps[0]!.decodedArgs["spender"]).toBe(
      getAddress(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02),
    );
    expect(plan.approvalCard.steps[1]!.decodedArgs["params.recipient"]).toBe(getAddress(OWNER));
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
      nowIso: "2027-01-02T12:00:00.000Z",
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
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.code).toBe("step_simulation_reverted");

    // 6b. Major 3 + Medium 4 + Medium 5 negative probes
    const ATTACKER = "0x9999999999999999999999999999999999999999";
    // Attacker as approval spender -> invalid_spender
    const badSpender = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        { stepId: "approve_usdc", args: [ATTACKER, "10000000"] },
        swapStepIntents[1]!,
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(badSpender.ok).toBe(false);
    if (!badSpender.ok) expect(badSpender.code).toBe("invalid_spender");

    // Attacker as swap recipient -> invalid_recipient
    const badRecipient = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
        {
          stepId: "swap_router",
          args: [
            {
              tokenIn: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
              tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
              fee: 500,
              recipient: ATTACKER,
              amountIn: "10000000",
              amountOutMinimum: "9900000000000000",
              sqrtPriceLimitX96: "0",
            },
          ],
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(badRecipient.ok).toBe(false);
    if (!badRecipient.ok) expect(badRecipient.code).toBe("invalid_recipient");

    // amountOutMinimum=0 despite maxSlippageBps=100 -> exceeds_max_slippage
    const zeroMinOut = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
        {
          stepId: "swap_router",
          args: [
            {
              tokenIn: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
              tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
              fee: 500,
              recipient: OWNER,
              amountIn: "10000000",
              amountOutMinimum: "0",
              sqrtPriceLimitX96: "0",
            },
          ],
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(zeroMinOut.ok).toBe(false);
    if (!zeroMinOut.ok) expect(zeroMinOut.code).toBe("exceeds_max_slippage");

    // Deadline exceeding maxDeadlineSeconds (600s) -> deadline_exceeds_max
    const badDeadline = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
        {
          ...swapStepIntents[1]!,
          deadlineUnixSeconds: Math.floor(Date.parse("2027-01-02T12:00:00.000Z") / 1000) + 9999,
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(badDeadline.ok).toBe(false);
    if (!badDeadline.ok) expect(badDeadline.code).toBe("deadline_exceeds_max");

    // N2: Caller-supplied quotedOutputBaseUnits is IGNORED; minOut=1 with forged caller quote="1" is refused
    const forgedCallerQuote = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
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
          ...({ quotedOutputBaseUnits: "1" } as Record<string, unknown>),
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(forgedCallerQuote.ok).toBe(false);
    if (!forgedCallerQuote.ok) expect(forgedCallerQuote.code).toBe("exceeds_max_slippage");

    // N2: Fails closed with slippage_quote_required when neither QuoterV2 nor simulation yields output
    const emptySim = createStubContractSimulator(
      () => ({ simulated: true as const, simulatorKind: "stub" as const, status: "success" as const, gasUsedBaseUnits: "60000", estimatedFeeBaseUnits: "60000000000000", balanceChanges: [] }),
      (req) => req.encodedCalls.map(() => ({ simulated: true as const, simulatorKind: "stub" as const, status: "success" as const, gasUsedBaseUnits: "60000", estimatedFeeBaseUnits: "60000000000000", balanceChanges: [] })),
    );
    const noQuoteFailClosed = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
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
          ...({ quotedOutputBaseUnits: "1" } as Record<string, unknown>),
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: emptySim,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(noQuoteFailClosed.ok).toBe(false);
    if (!noQuoteFailClosed.ok) expect(noQuoteFailClosed.code).toBe("slippage_quote_required");

    // N2: Host-side QuoterV2 eth_call (using signed quoterV2 address) supplies expected output even with empty sim balanceChanges
    const quoterRpc: PayswapContractRpcClient = {
      async call(method, params) {
        if (method === "eth_call") {
          const callObj = params[0] as { to: string };
          expect(callObj.to.toLowerCase()).toBe(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.quoterV2.toLowerCase());
          return encodeFunctionResult({
            abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.quoterV2!,
            functionName: "quoteExactInputSingle",
            result: [10_000_000_000_000_000n, 0n, 0, 50_000n],
          });
        }
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const quoterPlan = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
        {
          stepId: "swap_router",
          args: [
            {
              tokenIn: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
              tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
              fee: 500,
              recipient: OWNER,
              amountIn: "10000000",
              amountOutMinimum: "9900000000000000",
              sqrtPriceLimitX96: "0",
            },
          ],
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: emptySim,
      rpcClient: quoterRpc,
      dailySpendLedger: ledger,
      statusStore,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(quoterPlan.ok).toBe(true);
    if (quoterPlan.ok) {
      // N3: Host-side bundle expiry derived from rule.maxDeadlineSeconds (600s) even though SwapRouter02 exactInputSingle has no deadline param
      expect(quoterPlan.approvalCard.expiresAtIso).toBe("2027-01-02T12:10:00.000Z");
      const beforeExpiry = statusStore.assertBundleNotExpired(quoterPlan.bundleDigest, "2027-01-02T12:05:00.000Z");
      expect(beforeExpiry.ok).toBe(true);
      const afterExpiry = statusStore.assertBundleNotExpired(quoterPlan.bundleDigest, "2027-01-02T12:10:01.000Z");
      expect(afterExpiry.ok).toBe(false);
      if (!afterExpiry.ok) expect(afterExpiry.code).toBe("bundle_expired");
      // Stale execution transition is refused
      const staleSubmit = statusStore.updateStepStatus({
        bundleDigest: quoterPlan.bundleDigest,
        stepId: "swap_router",
        status: "submitted",
        nowIso: "2027-01-02T12:10:01.000Z",
      });
      expect(staleSubmit).toBeNull();
    }

    // Other (b): translateProtocolsToSinglePrivyPolicy requires ownAddress and fails closed without it
    const missingOwnRes = translateProtocolsToSinglePrivyPolicy({
      policyName: "Missing ownAddress probe",
      chainIdNum: 84532,
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
      abisByContract: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      ownAddress: "" as string,
    });
    expect(missingOwnRes.ok).toBe(false);
    if (!missingOwnRes.ok) expect(missingOwnRes.code).toBe("invalid_own_address");

    // Medium 4: tokenIn=attacker WITHOUT tokenCaip19 supplied -> token_not_allowlisted
    const badTokenIn = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        swapStepIntents[0]!,
        {
          stepId: "swap_router",
          args: [
            {
              tokenIn: ATTACKER,
              tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
              fee: 500,
              recipient: OWNER,
              amountIn: "10000000",
              amountOutMinimum: "9900000000000000",
              sqrtPriceLimitX96: "0",
            },
          ],
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(badTokenIn.ok).toBe(false);
    if (!badTokenIn.ok) expect(badTokenIn.code).toBe("token_not_allowlisted");

    // Medium 5: approving 50 USDC for a 1 USDC swap -> approval_exceeds_action_amount
    const overApproval = await planProtocolActionBundle({
      manifest: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: [
        { stepId: "approve_usdc", args: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02, "50000000"] },
        {
          stepId: "swap_router",
          args: [
            {
              tokenIn: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc,
              tokenOut: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9,
              fee: 500,
              recipient: OWNER,
              amountIn: "1000000",
              amountOutMinimum: "990000000000000",
              sqrtPriceLimitX96: "0",
            },
          ],
          quotedOutputBaseUnits: "1000000000000000",
        },
      ],
      abisByContractId: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
      simulator: sharedStateSimulator,
      dailySpendLedger: ledger,
      walletSupportsEip5792AtomicBatch: false,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(overApproval.ok).toBe(false);
    if (!overApproval.ok) expect(overApproval.code).toBe("approval_exceeds_action_amount");

    // 7. Curated tools service: live child-pool verifier + host-derived EIP-5792 capability
    const usdcAddr = getAddress(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc);
    const wethAddr = getAddress(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9);
    const [t0, t1] = usdcAddr.toLowerCase() < wethAddr.toLowerCase() ? [usdcAddr, wethAddr] : [wethAddr, usdcAddr];
    const poolSalt = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, 500]),
    );
    const livePool = getAddress(
      getCreate2Address({
        from: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.factory,
        salt: poolSalt,
        bytecodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH,
      }),
    );

    const tools = createPayswapProtocolToolsService({
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST],
      abisByProtocol: { "protocol.uniswap-v3": PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS },
      rpcClient: {
        async call(method, params) {
          if (method === "eth_getCode") return "0x6080604052";
          const tx = params[0] as { to: string; data: string };
          const sel = tx.data.slice(0, 10);
          if (sel === toFunctionSelector("getPool(address,address,uint24)")) {
            return encodeAbiParameters([{ type: "address" }], [livePool]);
          }
          if (sel === toFunctionSelector("token0()")) return encodeAbiParameters([{ type: "address" }], [t0]);
          if (sel === toFunctionSelector("token1()")) return encodeAbiParameters([{ type: "address" }], [t1]);
          if (sel === toFunctionSelector("fee()")) return encodeAbiParameters([{ type: "uint24" }], [500]);
          if (sel === "0x3850c7bd") {
            return encodeFunctionResult({
              abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.pool!,
              functionName: "slot0",
              result: [1000n, 0, 0, 0, 0, 0, true],
            });
          }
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
      resolveWalletCapabilities: () => ({ eip5792AtomicBatch: true }),
    });
    const readRes = await tools.read({
      protocolId: "protocol.uniswap-v3",
      chainId: "eip155:84532",
      contractId: "usdc",
      functionName: "balanceOf",
      args: [OWNER],
    });
    expect(readRes.ok).toBe(true);
    if (readRes.ok) expect(readRes.decodedResult).toBe("42000000");

    // Live child-pool read without childPoolLookup -> refused
    const childNoLookup = await tools.read({
      protocolId: "protocol.uniswap-v3",
      chainId: "eip155:84532",
      contractId: "pool",
      functionName: "slot0",
      args: [],
    });
    expect(childNoLookup.ok).toBe(false);
    if (!childNoLookup.ok) expect(childNoLookup.code).toBe("child_pool_lookup_required");

    // Live child-pool read WITH childPoolLookup -> verifies factory + CREATE2 + code + token0/token1/fee + selector
    const childOk = await tools.read({
      protocolId: "protocol.uniswap-v3",
      chainId: "eip155:84532",
      contractId: "pool",
      functionName: "slot0",
      args: [],
      childPoolLookup: { tokenA: usdcAddr, tokenB: wethAddr, fee: 500 },
    });
    expect(childOk.ok).toBe(true);
    if (childOk.ok) expect(childOk.contractAddress).toBe(livePool);

    const plannedViaTool = await tools.planAction({
      protocolId: "protocol.uniswap-v3",
      actionId: "swap_usdc_to_weth",
      chainId: "eip155:84532",
      fromAddress: OWNER,
      stepIntents: swapStepIntents,
      nowIso: "2027-01-02T12:00:00.000Z",
    });
    expect(plannedViaTool.ok).toBe(true);
    if (plannedViaTool.ok) {
      expect(plannedViaTool.executionMode).toBe("eip5792_atomic_batch");
      const statusRes = tools.actionStatus({ bundleDigest: plannedViaTool.bundleDigest });
      expect(statusRes.ok).toBe(true);
    }

    expect(tools.callLowLevel().ok).toBe(false);
  });

  it("Major 9 + Medium 6: translateProtocolsToSinglePrivyPolicy enforces ABI, per-tx caps, argument constraints, all 4 denies, and testnet-only restriction", () => {
    const legacyManifest = readBindingAsProtocolManifest(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING)!;

    // Medium 6 negative probe: omitting ABI for a non-curated manifest fails closed (never emits function_name without ABI)
    const missingAbi = translateProtocolsToSinglePrivyPolicy({
      policyName: "Missing ABI Policy",
      chainIdNum: 84532,
      ownAddress: OWNER,
      manifests: [legacyManifest],
    });
    expect(missingAbi.ok).toBe(false);
    if (!missingAbi.ok) expect(missingAbi.code).toBe("missing_abi_for_policy");

    const translated = translateProtocolsToSinglePrivyPolicy({
      policyName: "PaySwap Combined Testnet Policy",
      chainIdNum: 84532,
      ownAddress: OWNER,
      manifests: [PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST, legacyManifest],
      abisByContract: {
        target: [
          {
            type: "function",
            name: "transfer",
            stateMutability: "nonpayable",
            inputs: [
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
            ],
            outputs: [{ name: "", type: "bool" }],
          },
        ],
      },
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

    // Every ALLOW rule must include chain_id, to, function_name WITH abi, AND a per-tx lte amount cap
    const allowRules = translated.policy.rules.filter((r) => r.action === "ALLOW");
    expect(allowRules.length).toBeGreaterThanOrEqual(2);
    for (const rule of allowRules) {
      expect(rule.conditions.some((c) => c.field_source === "ethereum_transaction" && c.field === "chain_id" && c.value === "84532")).toBe(true);
      expect(rule.conditions.some((c) => c.field_source === "ethereum_transaction" && c.field === "to")).toBe(true);
      const fnCond = rule.conditions.find((c) => c.field_source === "ethereum_calldata" && c.field === "function_name");
      expect(fnCond).toBeDefined();
      expect(Array.isArray(fnCond?.abi) && fnCond.abi.length === 1).toBe(true);
      expect(rule.conditions.some((c) => c.operator === "lte")).toBe(true);
    }
    const approveRule = allowRules.find((r) => r.name.endsWith(":approve"));
    expect(approveRule?.conditions.some((c) => c.field === "approve.spender" && c.operator === "in")).toBe(true);
    const swapRule = allowRules.find((r) => r.name.endsWith(":exactInputSingle"));
    expect(swapRule?.conditions.some((c) => c.field === "exactInputSingle.params.recipient" && c.operator === "eq" && c.value === getAddress(OWNER))).toBe(true);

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
