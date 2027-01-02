import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { encodeAbiParameters, type AbiFunction, type Hex } from "viem";
import {
  PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  buildContractCallApprovalCard,
  canonicalizePayswapAdapterBinding,
  classifyContractAbi,
  compilePayswapInstalledRelease,
  evaluateContractWritePolicy,
  exportPublicKeyBase64,
  parsePayswapAdapterBinding,
  parsePayswapContractProfileBlock,
  sha256PrefixedHex,
  validateAndEncodeTypedIntent,
  verifyPayswapReleaseBundle,
  type PayswapContractSimulationResult,
  type PayswapContractWritePolicy,
} from "@zcode/shared/payswap";
import {
  baseSepoliaUniswapQuoterSandboxDefinition,
  baseSepoliaUsdcContractSandboxDefinition,
  encodeProviderDraft,
} from "../../shared/src/payswap/provider-draft.js";
import {
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
  PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES,
  createPayswapContractDailySpendLedger,
  prepareContractWriteFromSignedBinding,
  BASE_SEPOLIA_USDC_ADDRESS,
  BASE_SEPOLIA_USDC_ERC20_ABI,
  BASE_SEPOLIA_WETH9_ADDRESS,
  EIP1822_PROXIABLE_SLOT,
  EIP1967_BEACON_SLOT,
  EIP1967_IMPLEMENTATION_SLOT,
  IMPLEMENTATION_SELECTOR,
  PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES,
  PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS,
  createContractAdapterDraftFromAddress,
  createEthSimulateV1Simulator,
  createStubContractSimulator,
  executeContractRead,
  fetchVerifiedContractAbi,
  resolveContractProxy,
  type PayswapContractHttpClient,
  type PayswapContractRpcClient,
} from "../src/payswap/contractAdapter/index.js";

const OWN_ADDRESS = "0x1111111111111111111111111111111111111111";
const RECIPIENT_ADDRESS = "0x2222222222222222222222222222222222222222";
const IMPL_ADDRESS = "0x3333333333333333333333333333333333333333";
const BEACON_ADDRESS = "0x4444444444444444444444444444444444444444";
const ZERO_WORD = "0x0000000000000000000000000000000000000000000000000000000000000000";

function padAddressWord(addr: string): string {
  return `0x${"0".repeat(24)}${addr.slice(2).toLowerCase()}`;
}

describe("PaySwap P8 Smart-Contract Adapter Foundation (offline)", () => {
  describe("1. Binding v2 contract profile block & secret-field refusal", () => {
    it("parses and canonicalizes valid Base Sepolia USDC and Uniswap QuoterV2 contract bindings", () => {
      const usdcBytes = canonicalizePayswapAdapterBinding(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING);
      const parsedUsdc = parsePayswapAdapterBinding(usdcBytes);
      expect(parsedUsdc.kind).toBe("valid");
      if (parsedUsdc.kind === "valid" && parsedUsdc.binding.schemaVersion === 2) {
        expect(parsedUsdc.binding.contract?.protocol).toBe("erc20");
        expect(parsedUsdc.binding.contract?.contracts[0]?.allowedWriteSelectors).toEqual(["0xa9059cbb"]);
        expect(canonicalizePayswapAdapterBinding(parsedUsdc.binding)).toEqual(usdcBytes);
      }

      const quoterBytes = canonicalizePayswapAdapterBinding(PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING);
      const parsedQuoter = parsePayswapAdapterBinding(quoterBytes);
      expect(parsedQuoter.kind).toBe("valid");
      if (parsedQuoter.kind === "valid" && parsedQuoter.binding.schemaVersion === 2) {
        expect(parsedQuoter.binding.contract?.protocol).toBe("uniswap-v3");
        expect(parsedQuoter.binding.contract?.contracts[0]?.allowedWriteSelectors).toEqual([]);
      }
    });

    it("refuses secret/credential fields anywhere inside the contract profile block", () => {
      const poisoned = {
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        rpcUrl: "https://base-sepolia.alchemy.example/v2/fake-secret-key",
        contracts: [
          {
            ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!.contracts[0]!,
            apiKey: "fake_explorer_key_12345",
          },
        ],
      };
      const res = parsePayswapContractProfileBlock(poisoned);
      expect(res.kind).toBe("invalid");
      if (res.kind === "invalid") {
        expect(res.issues.some((i) => i.code === "binding_secret_forbidden")).toBe(true);
      }
    });

    it("refuses mainnet, disabled simulation gate, unlimited approvals, or writes on unverified contracts", () => {
      const mainnet = parsePayswapContractProfileBlock({
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        environment: "mainnet",
      });
      expect(mainnet.kind).toBe("invalid");

      const noSim = parsePayswapContractProfileBlock({
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        executionGuards: {
          ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!.executionGuards,
          requireSimulationBeforeCard: false,
        },
      });
      expect(noSim.kind).toBe("invalid");

      const unverifiedWithWrite = parsePayswapContractProfileBlock({
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        verificationPolicy: "allow-unverified-read-only",
        contracts: [
          {
            ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!.contracts[0]!,
            abiVerified: false,
            allowedWriteSelectors: ["0xa9059cbb"],
          },
        ],
      });
      expect(unverifiedWithWrite.kind).toBe("invalid");
    });
  });

  describe("2. Proxy resolution (EIP-1967, beacon, EIP-1822, EIP-897) & verified ABI fetcher", () => {
    it("resolves EIP-1967 implementation proxy and fetches verified ABI from Sourcify v2", async () => {
      const rpcClient: PayswapContractRpcClient = {
        async call(method, params) {
          if (
            method === "eth_getStorageAt" &&
            params[0] === BASE_SEPOLIA_USDC_ADDRESS &&
            params[1] === EIP1967_IMPLEMENTATION_SLOT
          ) {
            return padAddressWord(IMPL_ADDRESS);
          }
          return ZERO_WORD;
        },
      };
      const seenUrls: string[] = [];
      const httpClient: PayswapContractHttpClient = {
        async getJson(url) {
          seenUrls.push(url);
          if (url.includes(`/contract/84532/${IMPL_ADDRESS}`)) {
            return {
              status: 200,
              body: {
                match: "exact_match",
                compilation: { name: "FiatTokenV2_2" },
                abi: BASE_SEPOLIA_USDC_ERC20_ABI,
              },
            };
          }
          return { status: 404, body: { error: "not found" } };
        },
      };

      const fetched = await fetchVerifiedContractAbi({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
        httpClient,
        rpcClient,
      });

      expect(fetched.kind).toBe("verified");
      if (fetched.kind === "verified") {
        expect(fetched.source).toBe("sourcify");
        expect(fetched.contractName).toBe("FiatTokenV2_2");
        expect(fetched.proxyResolution.proxyKind).toBe("eip-1967");
        expect(fetched.proxyResolution.resolvedAddress).toBe(IMPL_ADDRESS);
      }
      expect(seenUrls[0]).toContain(`/server/v2/contract/84532/${IMPL_ADDRESS}`);
    });

    it("resolves EIP-1967 beacon, EIP-1822 UUPS, and EIP-897 proxies", async () => {
      const beaconRpc: PayswapContractRpcClient = {
        async call(method, params) {
          if (method === "eth_getStorageAt" && params[0] === BASE_SEPOLIA_USDC_ADDRESS && params[1] === EIP1967_BEACON_SLOT) {
            return padAddressWord(BEACON_ADDRESS);
          }
          if (method === "eth_call" && (params[0] as { to: string; data: string }).to === BEACON_ADDRESS && (params[0] as { data: string }).data === IMPLEMENTATION_SELECTOR) {
            return padAddressWord(IMPL_ADDRESS);
          }
          return ZERO_WORD;
        },
      };
      const resBeacon = await resolveContractProxy({ contractAddress: BASE_SEPOLIA_USDC_ADDRESS, rpcClient: beaconRpc });
      expect(resBeacon.proxyKind).toBe("eip-1967-beacon");
      expect(resBeacon.beaconAddress).toBe(BEACON_ADDRESS);
      expect(resBeacon.resolvedAddress).toBe(IMPL_ADDRESS);

      const uupsRpc: PayswapContractRpcClient = {
        async call(method, params) {
          if (method === "eth_getStorageAt" && params[0] === BASE_SEPOLIA_USDC_ADDRESS && params[1] === EIP1822_PROXIABLE_SLOT) {
            return padAddressWord(IMPL_ADDRESS);
          }
          return ZERO_WORD;
        },
      };
      const resUups = await resolveContractProxy({ contractAddress: BASE_SEPOLIA_USDC_ADDRESS, rpcClient: uupsRpc });
      expect(resUups.proxyKind).toBe("eip-1822");
      expect(resUups.resolvedAddress).toBe(IMPL_ADDRESS);

      const eip897Rpc: PayswapContractRpcClient = {
        async call(method, params) {
          if (method === "eth_call" && (params[0] as { to: string }).to === BASE_SEPOLIA_USDC_ADDRESS) {
            return padAddressWord(IMPL_ADDRESS);
          }
          return ZERO_WORD;
        },
      };
      const res897 = await resolveContractProxy({ contractAddress: BASE_SEPOLIA_USDC_ADDRESS, rpcClient: eip897Rpc });
      expect(res897.proxyKind).toBe("eip-897");
      expect(res897.resolvedAddress).toBe(IMPL_ADDRESS);
    });

    it("falls back to block explorer API when Sourcify returns 404, and marks unverified when both miss", async () => {
      const noProxyRpc: PayswapContractRpcClient = { async call() { return ZERO_WORD; } };
      const explorerFallbackHttp: PayswapContractHttpClient = {
        async getJson(url) {
          if (url.includes("sourcify.dev")) return { status: 404, body: {} };
          if (url.includes("action=getabi")) {
            return {
              status: 200,
              body: { status: "1", message: "OK", result: JSON.stringify(BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI) },
            };
          }
          return { status: 404, body: {} };
        },
      };

      const fetched = await fetchVerifiedContractAbi({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
        httpClient: explorerFallbackHttp,
        rpcClient: noProxyRpc,
        explorerBaseUrl: "https://api-sepolia.basescan.org/api",
      });
      expect(fetched.kind).toBe("verified");
      if (fetched.kind === "verified") {
        expect(fetched.source).toBe("explorer");
      }

      const missHttp: PayswapContractHttpClient = { async getJson() { return { status: 404, body: {} }; } };
      const unverified = await fetchVerifiedContractAbi({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
        httpClient: missHttp,
        rpcClient: noProxyRpc,
        explorerBaseUrl: "https://api-sepolia.basescan.org/api",
      });
      expect(unverified.kind).toBe("unverified");
    });
  });

  describe("3. ABI classification & createContractAdapterDraftFromAddress", () => {
    it("classifies view/pure + events as read-only and keeps all writes OFF by default", async () => {
      const classified = classifyContractAbi(BASE_SEPOLIA_USDC_ERC20_ABI);
      expect(classified.kind).toBe("classified");
      if (classified.kind === "classified") {
        expect(classified.classification.readOperations.map((r) => r.name)).toContain("balanceOf");
        expect(classified.classification.readOperations.every((r) => r.enabledByDefault)).toBe(true);
        expect(classified.classification.events.map((e) => e.name)).toEqual(["Transfer", "Approval"]);
        expect(classified.classification.writeCandidates.every((w) => w.enabledByDefault === false)).toBe(true);
        const approveCand = classified.classification.writeCandidates.find((w) => w.name === "approve");
        expect(approveCand?.riskFlags).toContain("erc20_approval");
      }

      const noProxyRpc: PayswapContractRpcClient = { async call() { return ZERO_WORD; } };
      const httpClient: PayswapContractHttpClient = {
        async getJson() {
          return { status: 200, body: { match: "exact_match", compilation: { name: "USDC" }, abi: BASE_SEPOLIA_USDC_ERC20_ABI } };
        },
      };

      // Default creation: zero write functions enabled -> read-only definition
      const readOnlyDraft = await createContractAdapterDraftFromAddress({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
        providerId: "example-contract.base-sepolia-usdc",
        publisher: "example-contract",
        protocol: "erc20",
        httpClient,
        rpcClient: noProxyRpc,
      });
      expect(readOnlyDraft.kind).toBe("created");
      if (readOnlyDraft.kind === "created") {
        expect(readOnlyDraft.draft.definition.requestedOperations).toHaveLength(1);
        expect(readOnlyDraft.draft.definition.requestedOperations[0]?.profile).toBe("contract-call-read-v1");
        expect(readOnlyDraft.draft.binding.contract?.contracts[0]?.allowedWriteSelectors).toEqual([]);
        expect(readOnlyDraft.draft.writePolicyTemplate.rules.every((r) => r.enabled === false)).toBe(true);
      }

      // Opt-in write creation: only transfer enabled
      const writeDraft = await createContractAdapterDraftFromAddress({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
        providerId: "example-contract.base-sepolia-usdc",
        publisher: "example-contract",
        protocol: "erc20",
        enabledWriteFunctions: ["transfer"],
        httpClient,
        rpcClient: noProxyRpc,
      });
      expect(writeDraft.kind).toBe("created");
      if (writeDraft.kind === "created") {
        expect(writeDraft.draft.definition.requestedOperations).toHaveLength(2);
        expect(writeDraft.draft.binding.contract?.contracts[0]?.allowedWriteSelectors).toEqual(["0xa9059cbb"]);
      }

      // Unverified contract refuses writes even under allow-unverified-read-only
      const missHttp: PayswapContractHttpClient = { async getJson() { return { status: 404, body: {} }; } };
      const refusedUnverified = await createContractAdapterDraftFromAddress({
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
        providerId: "example-contract.base-sepolia-usdc",
        publisher: "example-contract",
        verificationPolicy: "allow-unverified-read-only",
        enabledWriteFunctions: ["transfer"],
        unverifiedFallbackAbi: BASE_SEPOLIA_USDC_ERC20_ABI,
        httpClient: missHttp,
        rpcClient: noProxyRpc,
      });
      expect(refusedUnverified.kind).toBe("refused");
      if (refusedUnverified.kind === "refused") {
        expect(refusedUnverified.code).toBe("unverified_contract_write_refused");
      }
    });
  });

  describe("4. Typed-intent validator, host calldata encoder & write policy refusals", () => {
    const transferFn = BASE_SEPOLIA_USDC_ERC20_ABI.find(
      (i): i is AbiFunction => i.type === "function" && i.name === "transfer",
    )!;
    const approveFn = BASE_SEPOLIA_USDC_ERC20_ABI.find(
      (i): i is AbiFunction => i.type === "function" && i.name === "approve",
    )!;
    const usdcAsset = `eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`;

    const policy: PayswapContractWritePolicy = {
      unverifiedPolicy: "read_only",
      ownAddress: OWN_ADDRESS,
      allowedTokens: [usdcAsset],
      rules: [
        {
          enabled: true,
          selector: "0xa9059cbb",
          functionName: "transfer",
          maxAmountBaseUnits: "10000000", // 10 USDC
          dailyMaxAmountBaseUnits: "25000000", // 25 USDC
          maxSlippageBps: 50,
          argumentConstraints: [{ paramName: "to", kind: "must_equal_own_address" }],
        },
        {
          enabled: false,
          selector: "0x095ea7b3",
          functionName: "approve",
          maxAmountBaseUnits: "10000000",
          dailyMaxAmountBaseUnits: "25000000",
        },
      ],
    };

    it("unconditionally refuses raw calldata from the model", () => {
      const res = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [OWN_ADDRESS, "5000000"],
          calldata: "0xa9059cbb000000000000000000000000",
        },
      });
      expect(res.kind).toBe("refused");
      if (res.kind === "refused") expect(res.code).toBe("raw_calldata_forbidden");
    });

    it("unconditionally refuses unlimited ERC-20 approvals (MAX_UINT256) and disabled write functions", () => {
      const maxUint256 = ((1n << 256n) - 1n).toString();
      const encodedApprove = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "approve",
          args: [RECIPIENT_ADDRESS, maxUint256],
        },
      });
      expect(encodedApprove.kind).toBe("encoded");
      if (encodedApprove.kind === "encoded") {
        const decision = evaluateContractWritePolicy({
          encodedCall: encodedApprove.encoded,
          abiFunction: approveFn,
          abiVerified: true,
          policy,
        });
        expect(decision.kind).toBe("refused");
        if (decision.kind === "refused") expect(decision.code).toBe("unlimited_erc20_approval_refused");
      }

      const boundedApprove = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "approve",
          args: [RECIPIENT_ADDRESS, "1000000"],
        },
      });
      if (boundedApprove.kind === "encoded") {
        const decision = evaluateContractWritePolicy({
          encodedCall: boundedApprove.encoded,
          abiFunction: approveFn,
          abiVerified: true,
          policy,
        });
        expect(decision.kind).toBe("refused");
        if (decision.kind === "refused") expect(decision.code).toBe("write_function_not_enabled");
      }
    });

    it("enforces per-call limit, daily limit, token allowlist, slippage, and recipient=ownAddress constraint", () => {
      // Allowed when recipient === ownAddress and within limits
      const okEncoded = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [OWN_ADDRESS, "5000000"],
        },
      });
      expect(okEncoded.kind).toBe("encoded");
      if (okEncoded.kind !== "encoded") return;

      expect(
        evaluateContractWritePolicy({
          encodedCall: okEncoded.encoded,
          abiFunction: transferFn,
          abiVerified: true,
          policy,
          requestedAmountBaseUnits: "5000000",
          dailySpentBaseUnits: "10000000",
          tokenAsset: usdcAsset,
          slippageBps: 25,
        }).kind,
      ).toBe("allowed");

      // Exceeds per-call limit
      const overPerCall = evaluateContractWritePolicy({
        encodedCall: okEncoded.encoded,
        abiFunction: transferFn,
        abiVerified: true,
        policy,
        requestedAmountBaseUnits: "15000000",
        tokenAsset: usdcAsset,
      });
      expect(overPerCall.kind === "refused" && overPerCall.code).toBe("exceeds_per_call_limit");

      // Exceeds daily limit
      const overDaily = evaluateContractWritePolicy({
        encodedCall: okEncoded.encoded,
        abiFunction: transferFn,
        abiVerified: true,
        policy,
        requestedAmountBaseUnits: "8000000",
        dailySpentBaseUnits: "20000000",
        tokenAsset: usdcAsset,
      });
      expect(overDaily.kind === "refused" && overDaily.code).toBe("exceeds_daily_limit");

      // Token not allowlisted
      const badToken = evaluateContractWritePolicy({
        encodedCall: okEncoded.encoded,
        abiFunction: transferFn,
        abiVerified: true,
        policy,
        tokenAsset: "eip155:84532/erc20:0x9999999999999999999999999999999999999999",
      });
      expect(badToken.kind === "refused" && badToken.code).toBe("token_not_allowlisted");

      // Medium 7 negative probe: omitting requestedAmountBaseUnits on a capped rule fails closed
      const missingAmt = evaluateContractWritePolicy({
        encodedCall: okEncoded.encoded,
        abiFunction: transferFn,
        abiVerified: true,
        policy,
      });
      expect(missingAmt.kind === "refused" && missingAmt.code).toBe("invalid_amount");

      // Slippage exceeded
      const badSlip = evaluateContractWritePolicy({
        encodedCall: okEncoded.encoded,
        abiFunction: transferFn,
        abiVerified: true,
        policy,
        requestedAmountBaseUnits: "5000000",
        slippageBps: 100,
      });
      expect(badSlip.kind === "refused" && badSlip.code).toBe("exceeds_max_slippage");

      // Argument constraint violated (recipient !== ownAddress)
      const wrongRecipient = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [RECIPIENT_ADDRESS, "5000000"],
        },
      });
      if (wrongRecipient.kind === "encoded") {
        const res = evaluateContractWritePolicy({
          encodedCall: wrongRecipient.encoded,
          abiFunction: transferFn,
          abiVerified: true,
          policy,
          requestedAmountBaseUnits: "5000000",
        });
        expect(res.kind === "refused" && res.code).toBe("argument_constraint_violated");
      }
    });
  });

  describe("5. Read-operation executor (stubbed eth_call) for USDC & Uniswap QuoterV2", () => {
    it("executes view reads and decodes scalar and multi-output tuple calls, while refusing writes", async () => {
      const encodedBalance = encodeAbiParameters([{ type: "uint256" }], [25_000_000n]);
      const encodedQuote = encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint160" }, { type: "uint32" }, { type: "uint256" }],
        [12_500_000_000_000_000n, 79228162514264337593543950336n, 1, 110_000n],
      );

      const rpcClient: PayswapContractRpcClient = {
        async call(method, params) {
          expect(method).toBe("eth_call");
          const tx = params[0] as { to: string; data: Hex };
          if (tx.to === BASE_SEPOLIA_USDC_ADDRESS && tx.data.startsWith("0x70a08231")) {
            return encodedBalance;
          }
          if (tx.to === BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS) {
            return encodedQuote;
          }
          throw new Error("unexpected eth_call");
        },
      };

      const usdcRead = await executeContractRead({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "balanceOf",
          args: [OWN_ADDRESS],
        },
        rpcClient,
      });
      expect(usdcRead.kind).toBe("ok");
      if (usdcRead.kind === "ok") {
        expect(usdcRead.decoded).toBe("25000000");
      }

      const quoteRead = await executeContractRead({
        abi: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
        staticCallReadSelectors: BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
        intent: {
          contractAddress: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
          functionName: "quoteExactInputSingle",
          args: [
            {
              tokenIn: BASE_SEPOLIA_USDC_ADDRESS,
              tokenOut: BASE_SEPOLIA_WETH9_ADDRESS,
              amountIn: "40000000",
              fee: 500,
              sqrtPriceLimitX96: "0",
            },
          ],
        },
        rpcClient,
      });
      expect(quoteRead.kind).toBe("ok");
      if (quoteRead.kind === "ok") {
        expect(quoteRead.decoded).toEqual([
          "12500000000000000",
          "79228162514264337593543950336",
          1,
          "110000",
        ]);
      }

      // Refuses write function through read executor
      const refusedWrite = await executeContractRead({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [RECIPIENT_ADDRESS, "5000000"],
        },
        rpcClient,
      });
      expect(refusedWrite.kind === "refused" && refusedWrite.code).toBe("read_only_function_required");
    });
  });

  describe("6. Simulation gate & host approval card presentation", () => {
    const transferFn = BASE_SEPOLIA_USDC_ERC20_ABI.find(
      (i): i is AbiFunction => i.type === "function" && i.name === "transfer",
    )!;
    const contractProfile = PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!;
    const target = contractProfile.contracts[0]!;

    it("requires successful simulation, checks fee ceiling, and formats decoded approval card", async () => {
      const encodedRes = validateAndEncodeTypedIntent({
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [RECIPIENT_ADDRESS, "5000000"],
        },
      });
      expect(encodedRes.kind).toBe("encoded");
      if (encodedRes.kind !== "encoded") return;

      // Missing simulation refused
      const noSim = buildContractCallApprovalCard({
        chainId: "eip155:84532",
        contractProfile,
        target,
        encodedCall: encodedRes.encoded,
        abiFunction: transferFn,
        simulation: null,
      });
      expect(noSim.kind === "refused" && noSim.code).toBe("simulation_required");

      // eth_simulateV1 RPC implementation
      const simRpc: PayswapContractRpcClient = {
        async call(method) {
          expect(method).toBe("eth_simulateV1");
          return [
            {
              number: "0x123456",
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0xd6d8", // 55000
                  balanceChanges: [
                    {
                      asset: `eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`,
                      symbol: "USDC",
                      decimals: 6,
                      deltaBaseUnits: "-5000000",
                    },
                  ],
                },
              ],
            },
          ];
        },
      };
      const ethSim = createEthSimulateV1Simulator(simRpc, { defaultGasPriceBaseUnits: "1000000000" });
      const simResult = await ethSim.simulateCall({
        chainId: "eip155:84532",
        fromAddress: OWN_ADDRESS,
        encodedCall: encodedRes.encoded,
      });
      expect(simResult.status).toBe("success");
      expect(simResult.gasUsedBaseUnits).toBe("55000");

      const cardRes = buildContractCallApprovalCard({
        chainId: "eip155:84532",
        contractProfile,
        target,
        encodedCall: encodedRes.encoded,
        abiFunction: transferFn,
        simulation: simResult,
        erc7730: {
          intentLabel: "Transfer USDC on Base Sepolia",
          fieldLabels: { to: "Recipient", value: "Amount (base units)" },
          metadataDigest: sha256PrefixedHex("erc7730-usdc-transfer-v1"),
        },
      });
      expect(cardRes.kind).toBe("ready");
      if (cardRes.kind === "ready") {
        expect(cardRes.card.intentLabel).toBe("Transfer USDC on Base Sepolia");
        expect(cardRes.card.decodedFields[0]?.label).toBe("Recipient");
        expect(cardRes.card.balanceChanges[0]?.formattedDelta).toBe("-5 USDC");
        expect(cardRes.card.calldataDigest).toBe(encodedRes.encoded.calldataDigest);
      }

      // Stub simulator with reverted status refused
      const stubRevert = createStubContractSimulator((): PayswapContractSimulationResult => ({
        simulated: true,
        simulatorKind: "stub",
        status: "reverted",
        revertReason: "ERC20: transfer amount exceeds balance",
        gasUsedBaseUnits: "30000",
        estimatedFeeBaseUnits: "30000000000000",
        balanceChanges: [],
      }));
      const revSim = await stubRevert.simulateCall({
        chainId: "eip155:84532",
        fromAddress: OWN_ADDRESS,
        encodedCall: encodedRes.encoded,
      });
      const revCard = buildContractCallApprovalCard({
        chainId: "eip155:84532",
        contractProfile,
        target,
        encodedCall: encodedRes.encoded,
        abiFunction: transferFn,
        simulation: revSim,
      });
      expect(revCard.kind === "refused" && revCard.code).toBe("simulation_reverted");
    });
  });

  describe("7. Opt-in Catalogue v3 gating (default v1/v2 paths unchanged)", () => {
    it("refuses Catalogue v3 smart-contract bundles unless allowContractAdapter: true is explicitly passed", () => {
      const publisher = generateKeyPairSync("ed25519");
      const reviewer = generateKeyPairSync("ed25519");
      const anchor = { keyId: "test-anchor", publicKeyBase64: exportPublicKeyBase64(reviewer.publicKey) };
      const now = Date.now();

      const def = baseSepoliaUsdcContractSandboxDefinition();
      const defBytes = encodeProviderDraft(def);
      const bindingBytes = PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES;
      const shaHex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
      const policyBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          decision: "approve",
          providerId: def.providerId,
          publisher: def.publisher,
          version: def.version,
          definitionDigest: shaHex(defBytes),
          bindingDigest: shaHex(bindingBytes),
          contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
          catalogueVersion: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION,
          platforms: ["win32"],
          mode: "sandbox",
          regions: ["GH"],
          scopes: ["contract.read", "contract.write"],
          operations: def.requestedOperations.map(({ operation, profile }) => ({ operation, profile })),
          limits: { maxAmountMinor: "5000" },
          publisherKey: exportPublicKeyBase64(publisher.publicKey),
          revision: 1,
          issuedAt: new Date(now - 60_000).toISOString(),
          expiresAt: new Date(now + 3_600_000).toISOString(),
        }),
      );

      const bundleBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          definition: Buffer.from(defBytes).toString("base64"),
          binding: Buffer.from(bindingBytes).toString("base64"),
          policy: policyBytes.toString("base64"),
          publisherSignature: sign(null, defBytes, publisher.privateKey).toString("base64"),
          release: {
            keyId: anchor.keyId,
            signature: sign(null, policyBytes, reviewer.privateKey).toString("base64"),
          },
        }),
      );

      // Default host (allowContractAdapter omitted) refuses Catalogue v3
      const defaultVerify = verifyPayswapReleaseBundle(bundleBytes, {
        now,
        platform: "win32",
        trustAnchors: [anchor],
      });
      expect(defaultVerify.kind).toBe("refused");

      // Opt-in host resolves & compiles cleanly
      const optedInVerify = verifyPayswapReleaseBundle(bundleBytes, {
        now,
        platform: "win32",
        trustAnchors: [anchor],
        allowContractAdapter: true,
      });
      expect(optedInVerify.kind).toBe("resolved");
      if (optedInVerify.kind === "resolved") {
        const compiled = compilePayswapInstalledRelease(
          optedInVerify.release,
          PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS,
          { allowContractAdapter: true },
        );
        expect(compiled.kind).toBe("compiled");
      }

      // Sanity check read-only Uniswap QuoterV2 definition helper
      const quoterDef = baseSepoliaUniswapQuoterSandboxDefinition();
      expect(quoterDef.requestedOperations).toHaveLength(1);
      expect(quoterDef.requestedOperations[0]?.profile).toBe("contract-call-read-v1");
    });
  });

  it("resolves ZeppelinOS proxy slot and requests Sourcify v2 without invalid match field", async () => {
    const requestedUrls: string[] = [];
    const impl = "0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5";
    const paddedImpl = "0x000000000000000000000000" + impl.slice(2).toLowerCase();
    const rpcClient = {
      async call(method: string, params: readonly unknown[]) {
        if (method === "eth_getStorageAt") {
          const slot = String(params[1]).toLowerCase();
          if (slot === "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3") {
            return paddedImpl;
          }
          return "0x" + "0".repeat(64);
        }
        return "0x";
      },
    };
    const httpClient = {
      async getJson(url: string) {
        requestedUrls.push(url);
        return {
          status: 200,
          body: {
            match: "match",
            abi: [
              {
                type: "function",
                name: "symbol",
                stateMutability: "view",
                inputs: [],
                outputs: [{ name: "", type: "string" }],
              },
            ],
            compilation: { name: "FiatTokenV2_2" },
          },
        };
      },
    };
    const res = await fetchVerifiedContractAbi({
      chainId: "eip155:84532",
      contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      httpClient,
      rpcClient,
    });
    expect(res.kind).toBe("verified");
    if (res.kind !== "verified") return;
    expect(res.proxyResolution.proxyKind).toBe("zeppelinos");
    expect(res.proxyResolution.resolvedAddress).toBe(impl);
    expect(requestedUrls[0]).toContain("?fields=abi,compilation");
    expect(requestedUrls[0]).not.toContain("fields=abi,match");
  });

  it("allows static eth_call of nonpayable quoter functions only when allowStaticCallNonpayable is opted in", async () => {
    const quoterAbi = [
      {
        type: "function",
        name: "quoteExactInputSingle",
        stateMutability: "nonpayable",
        inputs: [{ name: "amountIn", type: "uint256" }],
        outputs: [{ name: "amountOut", type: "uint256" }],
      },
      {
        type: "function",
        name: "depositEth",
        stateMutability: "payable",
        inputs: [],
        outputs: [],
      },
    ] as const;
    const rpcClient = {
      async call() {
        return "0x" + (123456n).toString(16).padStart(64, "0");
      },
    };
    // Default refuses nonpayable
    const defaultRes = await executeContractRead({
      abi: quoterAbi,
      intent: {
        contractAddress: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
        functionName: "quoteExactInputSingle",
        args: ["1000000"],
      },
      rpcClient,
    });
    expect(defaultRes.kind).toBe("refused");
    if (defaultRes.kind === "refused") expect(defaultRes.code).toBe("read_only_function_required");

    // Opt-in allows nonpayable via static eth_call
    const optInRes = await executeContractRead({
      abi: quoterAbi,
      intent: {
        contractAddress: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
        functionName: "quoteExactInputSingle",
        args: ["1000000"],
      },
      rpcClient,
      allowStaticCallNonpayable: true,
    });
    expect(optInRes.kind).toBe("ok");
    if (optInRes.kind === "ok") expect(optInRes.decoded).toBe("123456");

    // Payable stays unconditionally refused even with allowStaticCallNonpayable
    const payableRes = await executeContractRead({
      abi: quoterAbi,
      intent: {
        contractAddress: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
        functionName: "depositEth",
        args: [],
      },
      rpcClient,
      allowStaticCallNonpayable: true,
    });
    expect(payableRes.kind).toBe("refused");
    if (payableRes.kind === "refused") expect(payableRes.code).toBe("read_only_function_required");
  });


  it("requires signed writePolicy in binding v2 whenever allowedWriteSelectors is non-empty", () => {
    const baseBinding = JSON.parse(
      new TextDecoder().decode(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES),
    );
    // Missing writePolicy with enabled write selector -> refused
    const withoutPolicy = structuredClone(baseBinding);
    delete withoutPolicy.contract.writePolicy;
    const res1 = parsePayswapAdapterBinding(new TextEncoder().encode(JSON.stringify(withoutPolicy)));
    expect(res1.kind).toBe("invalid");

    // Enabled write selector with no matching enabled rule in writePolicy -> refused
    const missingRule = structuredClone(baseBinding);
    missingRule.contract.writePolicy.rules = [];
    const res2 = parsePayswapAdapterBinding(new TextEncoder().encode(JSON.stringify(missingRule)));
    expect(res2.kind).toBe("invalid");
  });

  it("enforces signed writePolicy BEFORE simulation/card and persists daily cap across restarts", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payswap-daily-spend-"));
    try {
      const ledgerPath = path.join(dir, "daily-spend.json");
      const ownAddr = "0x1111111111111111111111111111111111111111";
      const otherAddr = "0x2222222222222222222222222222222222222222";
      const usdcAsset = "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";

      const bindingObj = JSON.parse(
        new TextDecoder().decode(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES),
      );
      bindingObj.contract.writePolicy = {
        unverifiedPolicy: "refuse_all",
        ownAddress: ownAddr,
        allowedTokens: [usdcAsset],
        rules: [
          {
            enabled: true,
            selector: "0xa9059cbb",
            functionName: "transfer",
            maxAmountBaseUnits: "60000000", // 60 USDC per call
            dailyMaxAmountBaseUnits: "100000000", // 100 USDC per day
            allowedTokens: [usdcAsset],
            argumentConstraints: [{ paramName: "to", kind: "must_equal_own_address" }],
          },
        ],
      };
      const bindingBytes = new TextEncoder().encode(JSON.stringify(bindingObj));

      let simCalls = 0;
      const simulator = createStubContractSimulator(async () => {
        simCalls++;
        return {
          simulated: true,
          simulatorKind: "stub",
          status: "success",
          gasUsedBaseUnits: "50000",
          estimatedFeeBaseUnits: "50000000000000",
          balanceChanges: [],
        };
      });

      const ledger1 = createPayswapContractDailySpendLedger({ filePath: ledgerPath });

      // 1. Recipient constraint violation refused BEFORE simulation (simCalls stays 0)
      const badRecipient = await prepareContractWriteFromSignedBinding({
        bindingBytes,
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [otherAddr, "50000000"],
        },
        fromAddress: ownAddr,
        requestedAmountBaseUnits: "50000000",
        tokenAsset: usdcAsset,
        nowIso: "2027-01-01T10:00:00.000Z",
        simulator,
        dailySpendLedger: ledger1,
      });
      expect(badRecipient.kind).toBe("refused");
      if (badRecipient.kind === "refused") expect(badRecipient.code).toBe("argument_constraint_violated");
      expect(simCalls).toBe(0);

      // 2. Per-call cap violation refused BEFORE simulation (simCalls stays 0)
      const overPerCall = await prepareContractWriteFromSignedBinding({
        bindingBytes,
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [ownAddr, "70000000"],
        },
        fromAddress: ownAddr,
        requestedAmountBaseUnits: "70000000",
        tokenAsset: usdcAsset,
        nowIso: "2027-01-01T10:05:00.000Z",
        simulator,
        dailySpendLedger: ledger1,
      });
      expect(overPerCall.kind).toBe("refused");
      if (overPerCall.kind === "refused") expect(overPerCall.code).toBe("exceeds_per_call_limit");
      expect(simCalls).toBe(0);

      // 3. Valid 60 USDC transfer passes policy, runs simulation, and builds approval card
      const firstValid = await prepareContractWriteFromSignedBinding({
        bindingBytes,
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [ownAddr, "60000000"],
        },
        fromAddress: ownAddr,
        requestedAmountBaseUnits: "60000000",
        tokenAsset: usdcAsset,
        nowIso: "2027-01-01T10:10:00.000Z",
        simulator,
        dailySpendLedger: ledger1,
      });
      expect(firstValid.kind).toBe("ready_for_approval");
      expect(simCalls).toBe(1);

      // Reserve & commit 60 USDC in durable ledger
      const reserved = ledger1.reserveSpend({
        idempotencyKey: "write-001",
        providerId: bindingObj.providerId,
        chainId: "eip155:84532",
        contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
        selector: "0xa9059cbb",
        utcDate: "2027-01-01",
        amountBaseUnits: "60000000",
        dailyMaxAmountBaseUnits: "100000000",
        recordedAt: "2027-01-01T10:10:01.000Z",
      });
      expect(reserved.kind).toBe("reserved");
      ledger1.finalizeSpend("write-001", "committed");

      // 4. Simulate process restart by instantiating a brand-new ledger on the same file
      const ledgerAfterRestart = createPayswapContractDailySpendLedger({ filePath: ledgerPath });
      expect(
        ledgerAfterRestart.getDailySpentBaseUnits({
          providerId: bindingObj.providerId,
          chainId: "eip155:84532",
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          selector: "0xa9059cbb",
          utcDate: "2027-01-01",
        }),
      ).toBe("60000000");

      // Second 50 USDC transfer (60 + 50 = 110 > 100 daily cap) MUST be refused BEFORE simulation!
      const overDailyAfterRestart = await prepareContractWriteFromSignedBinding({
        bindingBytes,
        abi: BASE_SEPOLIA_USDC_ERC20_ABI,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer",
          args: [ownAddr, "50000000"],
        },
        fromAddress: ownAddr,
        requestedAmountBaseUnits: "50000000",
        tokenAsset: usdcAsset,
        nowIso: "2027-01-01T15:00:00.000Z",
        simulator,
        dailySpendLedger: ledgerAfterRestart,
      });
      expect(overDailyAfterRestart.kind).toBe("refused");
      if (overDailyAfterRestart.kind === "refused") {
        expect(overDailyAfterRestart.code).toBe("exceeds_daily_limit");
      }
      expect(simCalls).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies nonpayable quote functions as static reads ONLY when explicitly listed in reviewed staticCallReadSelectors (never by name, never payable)", async () => {
    const abiWithPayableQuote = [
      ...BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
      {
        type: "function",
        name: "payableQuote",
        stateMutability: "payable",
        inputs: [{ name: "amountIn", type: "uint256" }],
        outputs: [{ name: "amountOut", type: "uint256" }],
      },
    ] as const;

    // 1. Without staticCallReadSelectors: quoteExactInputSingle (nonpayable) stays a write candidate (never inferred from name)
    const unreviewed = classifyContractAbi(abiWithPayableQuote);
    expect(unreviewed.kind).toBe("classified");
    if (unreviewed.kind !== "classified") return;
    expect(unreviewed.classification.writeCandidates.some((w) => w.name === "quoteExactInputSingle")).toBe(true);
    expect(unreviewed.classification.readOperations.some((r) => r.name === "quoteExactInputSingle")).toBe(false);

    // 2. With reviewed staticCallReadSelectors (even if payable selector is smuggled in):
    // quoteExactInputSingle becomes staticCallOnly read; payableQuote stays a write candidate!
    const payableSel = "0x" + "12345678";
    const reviewed = classifyContractAbi(abiWithPayableQuote, {
      staticCallReadSelectors: [...BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS, payableSel],
    });
    expect(reviewed.kind).toBe("classified");
    if (reviewed.kind !== "classified") return;
    const quoteRead = reviewed.classification.readOperations.find((r) => r.name === "quoteExactInputSingle");
    expect(quoteRead?.staticCallOnly).toBe(true);
    expect(reviewed.classification.writeCandidates.some((w) => w.name === "quoteExactInputSingle")).toBe(false);
    expect(reviewed.classification.writeCandidates.some((w) => w.name === "payableQuote")).toBe(true);

    // 3. Executor calls staticCallReadSelectors strictly via eth_call, and refuses sending them as writes
    const rpcMethods: string[] = [];
    const readRes = await executeContractRead({
      abi: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
      intent: {
        contractAddress: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
        functionName: "quoteExactInputSingle",
        args: [{
          tokenIn: BASE_SEPOLIA_USDC_ADDRESS,
          tokenOut: "0x4200000000000000000000000000000000000006",
          amountIn: "1000000",
          fee: 3000,
          sqrtPriceLimitX96: "0",
        }],
      },
      staticCallReadSelectors: BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
      rpcClient: {
        async call(method) {
          rpcMethods.push(method);
          return "0x" + "0".repeat(63) + "1" + "0".repeat(64 * 3);
        },
      },
    });
    expect(readRes.kind).toBe("ok");
    expect(rpcMethods).toEqual(["eth_call"]);

    // Attempting to send a staticCallReadSelectors function through the write path is refused
    const sendAttempt = await prepareContractWriteFromSignedBinding({
      bindingBytes: PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES,
      abi: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
      intent: {
        contractAddress: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
        functionName: "quoteExactInputSingle",
        args: [{
          tokenIn: BASE_SEPOLIA_USDC_ADDRESS,
          tokenOut: "0x4200000000000000000000000000000000000006",
          amountIn: "1000000",
          fee: 3000,
          sqrtPriceLimitX96: "0",
        }],
      },
      fromAddress: "0x1111111111111111111111111111111111111111",
      simulator: createStubContractSimulator(async () => {
        throw new Error("simulator must not be called");
      }),
      dailySpendLedger: createPayswapContractDailySpendLedger(),
    });
    expect(sendAttempt.kind).toBe("refused");
    if (sendAttempt.kind === "refused") {
      expect(sendAttempt.code).toBe("static_read_cannot_be_sent");
    }
  });

});
