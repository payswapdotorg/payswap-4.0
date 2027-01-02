/**
 * PaySwap P8 — Opt-in live read-only verification against public Base Sepolia RPC
 * (https://sepolia.base.org) and Sourcify v2 API (https://sourcify.dev/server/v2).
 *
 * Skipped by default in normal engineering test runs.
 * Enable explicitly with: PAYSWAP_LIVE_CHAIN_READS=1
 *
 * Safety invariants:
 * - Zero private keys, zero API secrets, zero signing, zero transactions broadcast.
 * - Strictly read-only JSON-RPC calls (eth_blockNumber, eth_getStorageAt, eth_call, eth_simulateV1).
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyContractAbi,
  validateAndEncodeTypedIntent,
} from "@zcode/shared/payswap";
import {
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
  createContractAdapterDraftFromAddress,
  createEthSimulateV1Simulator,
  createFetchContractHttpClient,
  createJsonRpcContractClient,
  executeContractRead,
  fetchVerifiedContractAbi,
} from "../src/payswap/contractAdapter/index.js";

const LIVE_ENABLED = process.env.PAYSWAP_LIVE_CHAIN_READS === "1";
const BASE_SEPOLIA_RPC = process.env.PAYSWAP_BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org";
const BASE_SEPOLIA_CHAIN_ID = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BASE_SEPOLIA_WETH = "0x4200000000000000000000000000000000000006";
const BASE_SEPOLIA_QUOTER_V2 = "0xC5290058841028F1614F3A6F0F5816cAd0df5E27";
// Real Uniswap V3 USDC/WETH 0.3% pool on Base Sepolia (holds USDC balance for balanceOf & simulation)
const BASE_SEPOLIA_USDC_WETH_POOL_3000 = "0x46880b404cd35c165eddeff7421019f8dd25f4ad";
const EVIDENCE_OUT_DIR = process.env.PAYSWAP_LIVE_CHAIN_EVIDENCE_DIR;

const suite = LIVE_ENABLED ? describe : describe.skip;

suite("PaySwap P8 smart-contract adapter live read-only verification (Base Sepolia)", () => {
  const httpClient = createFetchContractHttpClient({ timeoutMs: 20_000 });
  const publicRpc = createJsonRpcContractClient(BASE_SEPOLIA_RPC, { timeoutMs: 20_000 });
  const allowedMethods = new Set(["eth_blockNumber", "eth_getStorageAt", "eth_call", "eth_simulateV1"]);
  const rpcClient = {
    async call(method: string, params: readonly unknown[]) {
      if (!allowedMethods.has(method)) throw new Error(`RPC method not allowed in read-only test: ${method}`);
      return publicRpc.call(method, params);
    },
  };

  it(
    "resolves Circle USDC proxy, fetches Sourcify v2 ABI, executes ERC-20 reads, quotes Uniswap V3 USDC->WETH, and runs eth_simulateV1",
    async () => {
      const blockHex = (await rpcClient.call("eth_blockNumber", [])) as string;
      const blockNumber = BigInt(blockHex).toString();
      expect(BigInt(blockNumber)).toBeGreaterThan(0n);

      // 1. Circle USDC: proxy resolution + Sourcify v2 ABI + draft + eth_call reads
      const usdcFetch = await fetchVerifiedContractAbi({
        chainId: BASE_SEPOLIA_CHAIN_ID,
        contractAddress: BASE_SEPOLIA_USDC,
        httpClient,
        rpcClient,
      });
      expect(usdcFetch.kind).toBe("verified");
      if (usdcFetch.kind !== "verified") return;
      expect(usdcFetch.source).toBe("sourcify");
      expect(usdcFetch.proxyResolution.proxyKind).not.toBe("none");
      expect(usdcFetch.proxyResolution.resolvedAddress.toLowerCase()).not.toBe(
        BASE_SEPOLIA_USDC.toLowerCase(),
      );

      const usdcClassRes = classifyContractAbi(usdcFetch.abi);
      expect(usdcClassRes.kind).toBe("classified");
      if (usdcClassRes.kind !== "classified") return;
      const usdcClassified = usdcClassRes.classification;
      expect(usdcClassified.readOperations.length).toBeGreaterThan(0);
      expect(usdcClassified.writeCandidates.length).toBeGreaterThan(0);

      const usdcDraft = await createContractAdapterDraftFromAddress({
        chainId: BASE_SEPOLIA_CHAIN_ID,
        contractAddress: BASE_SEPOLIA_USDC,
        providerId: "live-check.base-sepolia-usdc",
        publisher: "payswap-live-check",
        httpClient,
        rpcClient,
      });
      expect(usdcDraft.kind).toBe("created");
      if (usdcDraft.kind === "created") {
        // Writes must default OFF
        expect(usdcDraft.draft.binding.contract?.contracts[0]?.allowedWriteSelectors).toEqual([]);
      }

      const [nameRes, symbolRes, decimalsRes, totalSupplyRes, balanceRes] = await Promise.all([
        executeContractRead({
          abi: usdcFetch.abi,
          intent: { contractAddress: BASE_SEPOLIA_USDC, functionName: "name", args: [] },
          rpcClient,
        }),
        executeContractRead({
          abi: usdcFetch.abi,
          intent: { contractAddress: BASE_SEPOLIA_USDC, functionName: "symbol", args: [] },
          rpcClient,
        }),
        executeContractRead({
          abi: usdcFetch.abi,
          intent: { contractAddress: BASE_SEPOLIA_USDC, functionName: "decimals", args: [] },
          rpcClient,
        }),
        executeContractRead({
          abi: usdcFetch.abi,
          intent: { contractAddress: BASE_SEPOLIA_USDC, functionName: "totalSupply", args: [] },
          rpcClient,
        }),
        executeContractRead({
          abi: usdcFetch.abi,
          intent: {
            contractAddress: BASE_SEPOLIA_USDC,
            functionName: "balanceOf",
            args: [BASE_SEPOLIA_USDC_WETH_POOL_3000],
          },
          rpcClient,
        }),
      ]);

      expect(nameRes.kind).toBe("ok");
      expect(symbolRes.kind).toBe("ok");
      expect(decimalsRes.kind).toBe("ok");
      expect(totalSupplyRes.kind).toBe("ok");
      expect(balanceRes.kind).toBe("ok");
      if (
        nameRes.kind !== "ok" ||
        symbolRes.kind !== "ok" ||
        decimalsRes.kind !== "ok" ||
        totalSupplyRes.kind !== "ok" ||
        balanceRes.kind !== "ok"
      ) {
        return;
      }

      expect(nameRes.decoded).toBe("USDC");
      expect(symbolRes.decoded).toBe("USDC");
      expect(Number(decimalsRes.decoded)).toBe(6);
      expect(BigInt(String(totalSupplyRes.decoded))).toBeGreaterThan(0n);
      expect(BigInt(String(balanceRes.decoded))).toBeGreaterThan(0n);

      // 2. Uniswap V3 QuoterV2: Sourcify v2 ABI + quoteExactInputSingle (1 USDC -> WETH, fee 3000)
      const quoterFetch = await fetchVerifiedContractAbi({
        chainId: BASE_SEPOLIA_CHAIN_ID,
        contractAddress: BASE_SEPOLIA_QUOTER_V2,
        httpClient,
        rpcClient,
      });
      expect(quoterFetch.kind).toBe("verified");
      if (quoterFetch.kind !== "verified") return;
      expect(quoterFetch.source).toBe("sourcify");
      const quoterClassRes = classifyContractAbi(quoterFetch.abi, { staticCallReadSelectors: BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS });
      expect(quoterClassRes.kind).toBe("classified");
      if (quoterClassRes.kind !== "classified") return;
      const quoterClassified = quoterClassRes.classification;
      expect(quoterClassified.readOperations.length).toBeGreaterThanOrEqual(7);
      expect(quoterClassified.writeCandidates.length).toBe(0);

      const quoteAmountIn = "1000000"; // 1 USDC (6 decimals)
      const quoteRes = await executeContractRead({
        abi: quoterFetch.abi,
        intent: {
          contractAddress: BASE_SEPOLIA_QUOTER_V2,
          functionName: "quoteExactInputSingle",
          args: [
            {
              tokenIn: BASE_SEPOLIA_USDC,
              tokenOut: BASE_SEPOLIA_WETH,
              amountIn: quoteAmountIn,
              fee: 3000,
              sqrtPriceLimitX96: "0",
            },
          ],
        },
        rpcClient,
        staticCallReadSelectors: BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
      });

      let quoteEvidence: Record<string, unknown>;
      if (quoteRes.kind === "ok" && Array.isArray(quoteRes.decoded)) {
        const [amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate] =
          quoteRes.decoded as readonly unknown[];
        expect(BigInt(String(amountOut))).toBeGreaterThan(0n);
        quoteEvidence = {
          supported: true,
          poolAddress: BASE_SEPOLIA_USDC_WETH_POOL_3000,
          feeTier: 3000,
          amountInBaseUnits: quoteAmountIn,
          amountOutWei: String(amountOut),
          sqrtPriceX96After: String(sqrtPriceX96After),
          initializedTicksCrossed: Number(initializedTicksCrossed),
          gasEstimate: String(gasEstimate),
        };
      } else {
        quoteEvidence = {
          supported: false,
          reason: quoteRes.kind === "refused" ? quoteRes.message : "unexpected decode shape",
        };
      }

      // 3. eth_simulateV1 check: simulate 1 base-unit USDC transfer from USDC-holding pool (NO signing, NO broadcast)
      const transferEncoded = validateAndEncodeTypedIntent({
        abi: usdcFetch.abi,
        intent: {
          contractAddress: BASE_SEPOLIA_USDC,
          functionName: "transfer",
          args: ["0x000000000000000000000000000000000000dEaD", "1"],
        },
      });
      expect(transferEncoded.kind).toBe("encoded");
      if (transferEncoded.kind !== "encoded") return;

      let simulationEvidence: Record<string, unknown>;
      try {
        // validation: false allows simulating from a contract address holding USDC without requiring ETH gas funding
        const simulator = createEthSimulateV1Simulator(rpcClient, { validation: false });
        const simResult = await simulator.simulateCall({
          chainId: BASE_SEPOLIA_CHAIN_ID,
          fromAddress: BASE_SEPOLIA_USDC_WETH_POOL_3000,
          encodedCall: transferEncoded.encoded,
        });
        expect(simResult.simulated).toBe(true);
        expect(simResult.status).toBe("success");
        expect(BigInt(simResult.gasUsedBaseUnits)).toBeGreaterThan(0n);
        simulationEvidence = {
          supported: true,
          simulatorKind: simResult.simulatorKind,
          status: simResult.status,
          fromAddress: BASE_SEPOLIA_USDC_WETH_POOL_3000,
          toRecipient: "0x000000000000000000000000000000000000dEaD",
          amountBaseUnits: "1",
          gasUsedBaseUnits: simResult.gasUsedBaseUnits,
          estimatedFeeBaseUnits: simResult.estimatedFeeBaseUnits,
          blockNumber: simResult.blockNumber ?? blockNumber,
          signedOrBroadcast: false,
        };
      } catch (err) {
        simulationEvidence = {
          supported: false,
          reason: err instanceof Error ? err.message : String(err),
          signedOrBroadcast: false,
        };
      }

      if (EVIDENCE_OUT_DIR) {
        fs.mkdirSync(EVIDENCE_OUT_DIR, { recursive: true });
        const evidence = {
          recordedAt: new Date().toISOString(),
          rpcUrl: BASE_SEPOLIA_RPC,
          chainId: BASE_SEPOLIA_CHAIN_ID,
          blockNumber,
          usdc: {
            proxyAddress: BASE_SEPOLIA_USDC,
            proxyKind: usdcFetch.proxyResolution.proxyKind,
            implementationAddress: usdcFetch.proxyResolution.resolvedAddress,
            abiSource: usdcFetch.source,
            contractName: usdcFetch.contractName ?? null,
            readFunctionCount: usdcClassified.readOperations.length,
            writeCandidateCount: usdcClassified.writeCandidates.length,
            eventCount: usdcClassified.events.length,
            reads: {
              name: String(nameRes.decoded),
              symbol: String(symbolRes.decoded),
              decimals: Number(decimalsRes.decoded),
              totalSupplyBaseUnits: String(totalSupplyRes.decoded),
              balanceOfPoolAddress: BASE_SEPOLIA_USDC_WETH_POOL_3000,
              balanceOfPoolBaseUnits: String(balanceRes.decoded),
            },
          },
          quoterV2: {
            address: BASE_SEPOLIA_QUOTER_V2,
            proxyKind: quoterFetch.proxyResolution.proxyKind,
            abiSource: quoterFetch.source,
            contractName: quoterFetch.contractName ?? null,
            readFunctionCount: quoterClassified.readOperations.length,
            writeCandidateCount: quoterClassified.writeCandidates.length,
            quoteExactInputSingle: quoteEvidence,
          },
          ethSimulateV1: simulationEvidence,
        };
        fs.writeFileSync(
          path.join(EVIDENCE_OUT_DIR, "evidence.json"),
          JSON.stringify(evidence, null, 2) + "\n",
          "utf8",
        );
      }
    },
    60_000,
  );

  it(
    "polls real recent Base Sepolia USDC Transfer logs via PayswapContractAlertPoller (read-only)",
    async () => {
      const {
        BASE_SEPOLIA_USDC_ERC20_ABI,
        PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
        PayswapContractAlertPoller,
        PayswapContractAlertStore,
      } = await import("../src/payswap/contractAdapter/index.js");
      const { canonicalizePayswapAdapterBinding, sha256PrefixedHex } = await import(
        "@zcode/shared/payswap"
      );
      const os = await import("node:os");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payswap-live-alerts-"));
      try {
        const store = new PayswapContractAlertStore({
          filePath: path.join(tmpDir, "alerts.json"),
        });
        const transferTopic0 =
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;
        store.upsertRule({
          alertId: "live-usdc-transfer",
          providerId: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.providerId,
          chainId: BASE_SEPOLIA_CHAIN_ID,
          contractAddress: BASE_SEPOLIA_USDC,
          eventName: "Transfer",
          topic0: transferTopic0,
          tokenMeta: { symbol: "USDC", decimals: 6 },
          enabled: true,
        });

        const bindingBytes = canonicalizePayswapAdapterBinding(
          PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
        );
        const bindingDigest = sha256PrefixedHex(bindingBytes);

        const poller = new PayswapContractAlertPoller({
          store,
          rpcUrl: BASE_SEPOLIA_RPC,
          abi: BASE_SEPOLIA_USDC_ERC20_ABI,
          bindingBytes,
          expectedBindingDigest: bindingDigest,
          confirmationDepth: 3,
          initialLookbackBlocks: 40,
          maxBlockRange: 50,
          minRequestIntervalMs: 50,
        });

        const result = await poller.pollOnce();
        expect(result.kind).toBe("ok");
        expect(result.safeHead).toBeGreaterThan(0);
        expect(result.chunksScanned).toBeGreaterThanOrEqual(1);
        for (const n of result.notifications) {
          expect(n.eventName).toBe("Transfer");
          expect(n.summary).toContain("USDC");
          expect(n.summary).toContain("Base Sepolia");
          expect(n.explorerTxUrl).toMatch(/^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}$/);
        }

        const outDir = process.env.PAYSWAP_LIVE_ALERTS_EVIDENCE_DIR ?? EVIDENCE_OUT_DIR;
        if (outDir) {
          fs.mkdirSync(outDir, { recursive: true });
          const fromBlock = Math.max(0, (result.safeHead ?? 0) - 40);
          const evidence = {
            recordedAt: new Date().toISOString(),
            rpcUrl: BASE_SEPOLIA_RPC,
            chainId: BASE_SEPOLIA_CHAIN_ID,
            contractAddress: BASE_SEPOLIA_USDC,
            latestBlock: result.latestBlock ?? null,
            safeHead: result.safeHead ?? null,
            blockRange: { fromBlock, toBlock: result.safeHead ?? null },
            decodedCount: result.notifications.length,
            sampleNotification: result.notifications[0] ?? null,
            signedOrBroadcast: false,
          };
          fs.writeFileSync(
            path.join(outDir, "live-alerts-evidence.json"),
            JSON.stringify(evidence, null, 2) + "\n",
            "utf8",
          );
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
