import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionResult, type Abi } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  computeAbiDigest,
  PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
  PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
  PAYSWAP_PRIVY_CHAIN_ID,
  type PayswapAdapterBindingV2,
  type PayswapContractAdapterDraftResponse,
} from "@zcode/shared/payswap";
import { createStubContractSimulator, executeContractRead } from "@zcode/services/node";
import { createPayswapDesktopChainRuntime } from "../src/main/payswap/chainRuntimeWiring.js";
import { installContractAdapterDraftIpc } from "../src/main/payswap/contractAdapterDraftIpc.js";
import { startPayswapChainToolsBridgeServer } from "../src/main/payswap/chainToolsBridgeServer.js";
import type { PrivyCredentialStore } from "../src/main/payswap/privyCredentialStore.js";

const ERC20_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const satisfies Abi;

const ERC20_ABI_DIGEST = computeAbiDigest(ERC20_ABI);
const TEST_WALLET = "0x1111111111111111111111111111111111111111";
const TEST_RECIPIENT = "0x2222222222222222222222222222222222222222";
const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function makeMockPrivyStore(): PrivyCredentialStore {
  return {
    getStatus: async () => ({
      configured: true,
      custodianAvailable: true,
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      liveWritesEnabled: false,
      appId: "app_test_mock",
      walletId: "wal_test_1",
      walletAddress: TEST_WALLET,
      accountModel: "payswap_managed",
      managedAppConfigured: true,
      managedEmail: "merchant@example.com",
    }),
    saveAndCheck: async () => {
      throw new Error("not used in test");
    },
    clearCredentials: async () => {
      throw new Error("not used in test");
    },
    createCustodianPrivyClient: () => null,
    sendManagedEmailOtp: async () => ({ ok: false, code: "not_configured", message: "unused" }),
    verifyManagedEmailOtp: async () => {
      throw new Error("not used in test");
    },
  };
}

function makeSignedBinding(): PayswapAdapterBindingV2 {
  const caip19 = `eip155:84532/erc20:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}`;
  return {
    schemaVersion: 2,
    providerId: "example-contract.base-sepolia-usdc",
    rail: {
      family: "evm",
      chainId: "eip155:84532",
      asset: caip19,
      assetSymbol: "USDC",
      assetDecimals: 6,
      accountingCurrency: "USD",
      accountingMinorUnitExponent: 2,
      custody: "custodial-provider-api",
      custodyProvider: "circle-wallets-developer-controlled",
      merchantIdentity: "signed-message-proof-of-control",
      collection: {
        addressMode: "unique-deposit-address-per-request",
        requestFormat: "eip681",
        expiresAfterSeconds: 1800,
      },
      finality: {
        rule: "confirmations",
        minConfirmations: 12,
        reorgPolicy: "revert-to-pending-and-recheck",
      },
      refund: {
        destination: "original-payer-address",
        allowDestinationOverride: false,
        feeAsset: "ETH",
        maxFeeBaseUnits: "500000000000000",
      },
      infrastructure: ["sepolia.base.org", "sourcify.dev"],
    },
    contract: {
      protocol: "erc20",
      environment: "testnet",
      verificationPolicy: "require-verified",
      contracts: [
        {
          label: "Circle USDC (Base Sepolia)",
          address: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          proxyKind: "eip-1967",
          abiDigest: ERC20_ABI_DIGEST,
          abiVerified: true,
          abiSource: "sourcify",
          readSelectors: ["0x70a08231"],
          eventTopics: [TRANSFER_TOPIC0],
          alertEventTopics: [TRANSFER_TOPIC0],
          allowedWriteSelectors: ["0xa9059cbb"],
        },
      ],
      allowlistedTokens: [caip19],
      approvalPolicy: {
        unlimitedApprovalForbidden: true,
        preferPermit2SignatureTransfer: true,
        maxPermitExpirySeconds: 900,
      },
      executionGuards: {
        requireSimulationBeforeCard: true,
        maxFeeBaseUnits: "500000000000000",
      },
      writePolicy: {
        unverifiedPolicy: "refuse_all",
        ownAddress: TEST_WALLET,
        allowedTokens: [caip19],
        rules: [
          {
            enabled: true,
            selector: "0xa9059cbb",
            functionName: "transfer",
            maxAmountBaseUnits: "50000000",
            dailyMaxAmountBaseUnits: "100000000",
            allowedTokens: [caip19],
          },
        ],
      },
    },
  };
}

describe("PaySwap desktop chain runtime wiring (Majors 3, 4, 5)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-wiring-"));
    tempDirs.push(dir);
    return dir;
  }

  it("stays disabled by default with zero network calls", async () => {
    let rpcCalled = false;
    const runtime = createPayswapDesktopChainRuntime({
      dataDir: makeDir(),
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => false,
      rpcClientFactory: () => ({
        async call() {
          rpcCalled = true;
          return "0x0";
        },
      }),
    });

    expect(runtime.isEnabled()).toBe(false);
    expect(runtime.startAlertPoller()).toBe(false);
    expect(await runtime.pollAlertsOnce()).toBeNull();
    const res = await runtime.dispatchTool({ tool: "wallet_status" });
    expect(res.ok).toBe(false);
    expect(rpcCalled).toBe(false);
    runtime.dispose();
  });

  it("Major 4: resolves installed signed bindings & verifies ABI digest on host; readExecutor defaults abiVerified to false", async () => {
    // 1. readExecutor defaults abiVerified to false -> refused under unverifiedPolicy: "refuse_all"
    const defaultUnverified = await executeContractRead({
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
      rpcClient: { call: async () => "0x" },
      unverifiedPolicy: "refuse_all",
    });
    expect(defaultUnverified.kind).toBe("refused");
    if (defaultUnverified.kind === "refused") {
      expect(defaultUnverified.code).toBe("unverified_contract_refused");
    }

    const signedBinding = makeSignedBinding();
    const bindingBytes = canonicalizePayswapAdapterBinding(signedBinding);
    let returnTamperedAbi = false;

    const runtime = createPayswapDesktopChainRuntime({
      dataDir: makeDir(),
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      resolveInstalledContractBundle: (providerId) => {
        if (providerId !== signedBinding.providerId) return null;
        return {
          bindingBytes,
          resolveAbiByDigest: () => (returnTamperedAbi ? [] : ERC20_ABI),
        };
      },
      rpcClientFactory: () => ({
        async call(method) {
          if (method === "eth_call") {
            return encodeFunctionResult({
              abi: ERC20_ABI,
              functionName: "balanceOf",
              result: 12_500_000n,
            });
          }
          return "0x14a34";
        },
      }),
      simulatorFactory: () =>
        createStubContractSimulator(() => ({
          simulated: true,
          simulatorKind: "stub",
          status: "success",
          gasUsedBaseUnits: "45000",
          estimatedFeeBaseUnits: "45000000000000",
          balanceChanges: [],
        })),
    });

    // 2. Host-resolved contract_read (model passes ONLY providerId + typed intent)
    const readOk = await runtime.dispatchTool({
      tool: "contract_read",
      providerId: signedBinding.providerId,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
    });
    expect(readOk.ok, JSON.stringify(readOk)).toBe(true);
    if (readOk.ok && readOk.tool === "contract_read") {
      expect(readOk.decoded).toBe("12500000");
    }

    // 3. Host-resolved contract_propose_write (model passes ONLY providerId + typed intent)
    const writeOk = await runtime.dispatchTool({
      tool: "contract_propose_write",
      providerId: signedBinding.providerId,
      fromAddress: TEST_WALLET,
      tokenAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      amountBaseUnits: "10000000",
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
    });
    expect(writeOk.ok).toBe(true);
    if (writeOk.ok && writeOk.tool === "contract_propose_write") {
      expect(writeOk.approvalRequired).toBe(true);
      expect(writeOk.liveWritesEnabled).toBe(false);
    }

    // 4. Negative probe: uninstalled provider MUST be refused
    const uninstalled = await runtime.dispatchTool({
      tool: "contract_propose_write",
      providerId: "evil.uninstalled-provider",
      fromAddress: TEST_WALLET,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
    });
    expect(uninstalled.ok).toBe(false);
    if (!uninstalled.ok) expect(uninstalled.code).toBe("contract_bundle_not_installed");

    // 5. Negative probe: tampered ABI fails signed abiDigest check
    returnTamperedAbi = true;
    const tamperedRead = await runtime.dispatchTool({
      tool: "contract_read",
      providerId: signedBinding.providerId,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
    });
    expect(tamperedRead.ok).toBe(false);
    if (!tamperedRead.ok) expect(tamperedRead.code).toBe("abi_digest_mismatch");

    const tamperedWrite = await runtime.dispatchTool({
      tool: "contract_propose_write",
      providerId: signedBinding.providerId,
      fromAddress: TEST_WALLET,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
    });
    expect(tamperedWrite.ok).toBe(false);
    if (!tamperedWrite.ok) expect(tamperedWrite.code).toBe("abi_digest_mismatch");

    // Medium 7 negative probes: omitting amountBaseUnits STILL enforces per-call limit from calldata,
    // and passing a smaller amountBaseUnits than calldata fails closed with amount_mismatch.
    returnTamperedAbi = false;
    const overCapOmitted = await runtime.dispatchTool({
      tool: "contract_propose_write",
      providerId: signedBinding.providerId,
      fromAddress: TEST_WALLET,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "999999999999"],
      },
    });
    expect(overCapOmitted.ok).toBe(false);
    if (!overCapOmitted.ok) expect(overCapOmitted.code).toBe("exceeds_per_call_limit");

    const liedAmount = await runtime.dispatchTool({
      tool: "contract_propose_write",
      providerId: signedBinding.providerId,
      fromAddress: TEST_WALLET,
      amountBaseUnits: "1",
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
    });
    expect(liedAmount.ok).toBe(false);
    if (!liedAmount.ok) expect(liedAmount.code).toBe("amount_mismatch");

    runtime.dispose();
  });

  it("Major 5: alert rule IPC writes rules, starts poller with resolveBindingForAlert, and polls RPC", async () => {
    vi.useFakeTimers();
    try {
    const signedBinding = makeSignedBinding();
    let getLogsCalls = 0;

    const runtime = createPayswapDesktopChainRuntime({
      dataDir: makeDir(),
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      resolveBindingForAlert: (providerId) =>
        providerId === signedBinding.providerId ? signedBinding : null,
      dnsLookup: async () => [{ address: "1.1.1.1", family: 4 }],
      rpcClientFactory: () => ({
        async call(method) {
          if (method === "eth_blockNumber") return "0x64"; // block 100
          if (method === "eth_getBlockByNumber") {
            return { number: "0x58", hash: "0x" + "1".repeat(64) };
          }
          if (method === "eth_getLogs") {
            getLogsCalls++;
            return [];
          }
          return "0x0";
        },
      }),
    });

    const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
    const removeIpc = installContractAdapterDraftIpc({
      ipcMain: {
        handle(channel, fn) {
          handlers.set(channel, fn as never);
        },
        removeHandler(channel) {
          handlers.delete(channel);
        },
      },
      getMainWindowFrameUrl: () => "http://localhost:5173/index.html",
      isEnabled: () => true,
      chainRuntime: runtime,
    });

    const invoke = async (req: unknown): Promise<PayswapContractAdapterDraftResponse> => {
      const fn = handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;
      const frame: { url: string; top?: unknown } = { url: "http://localhost:5173/index.html" };
      frame.top = frame;
      return (await fn(
        { sender: { id: 1, getURL: () => frame.url, mainFrame: frame }, senderFrame: frame },
        req,
      )) as PayswapContractAdapterDraftResponse;
    };

    const created = await invoke({
      kind: "alertCreate",
      rule: {
        alertId: "usdc-transfer-alert",
        providerId: signedBinding.providerId,
        chainId: "eip155:84532",
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        eventName: "Transfer",
        topic0: TRANSFER_TOPIC0,
      },
    });
    expect(created.kind, JSON.stringify(created)).toBe("alertMutateResult");
    if (created.kind === "alertMutateResult" && created.ok) {
      expect(created.pollerRunning).toBe(true);
    }

    const listed = await invoke({ kind: "alertList" });
    expect(listed.kind).toBe("alertListResult");
    if (listed.kind === "alertListResult") {
      expect(listed.rules).toHaveLength(1);
      expect(listed.pollerRunning).toBe(true);
    }

    const pollPromise = invoke({ kind: "alertPollNow" });
    await vi.advanceTimersByTimeAsync(5_000);
    const polled = await pollPromise;
    expect(polled.kind).toBe("alertPollResult");
    if (polled.kind === "alertPollResult") {
      expect(polled.ok).toBe(true);
    }
    expect(getLogsCalls).toBeGreaterThanOrEqual(1);

    const removed = await invoke({ kind: "alertRemove", alertId: "usdc-transfer-alert" });
    expect(removed.kind).toBe("alertMutateResult");
    if (removed.kind === "alertMutateResult" && removed.ok) {
      expect(removed.removed).toBe(true);
      expect(removed.pollerRunning).toBe(false);
    }

    removeIpc();
    runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Major 3: authenticated loopback chain tools bridge serves dispatchTool with valid bearer token and rejects unauthorized calls", async () => {
    const runtime = createPayswapDesktopChainRuntime({
      dataDir: makeDir(),
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
    });
    const bridge = await startPayswapChainToolsBridgeServer(runtime);
    try {
      // Missing token -> 401
      const unauth = await fetch(bridge.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "wallet_status" }),
      });
      expect(unauth.status).toBe(401);

      // Valid bearer token -> 200 with wallet_status result
      const ok = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ tool: "wallet_status" }),
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { ok: boolean; tool: string };
      expect(body.ok).toBe(true);
      expect(body.tool).toBe("wallet_status");
    } finally {
      await bridge.close();
      runtime.dispose();
    }
  });

  it("N4 + N5: enforces allowContractWrites via purpose='write' and dispatches curated protocol tools (protocol_call remains off)", async () => {
    const rpcPurposes: Array<{ chainId: string; purpose: string | undefined }> = [];
    const runtime = createPayswapDesktopChainRuntime({
      dataDir: makeDir(),
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      resolveAllowedRpcUrl: (chainId, purpose) => {
        rpcPurposes.push({ chainId, purpose });
        if (purpose === "write") return null; // simulate allowContractWrites: false
        return { rpcUrl: "https://sepolia.base.org", allowedHosts: ["sepolia.base.org"] };
      },
      rpcClientFactory: () => ({
        async call() {
          // balanceOf -> 1000n (32-byte padded hex)
          return "0x" + (1000n).toString(16).padStart(64, "0");
        },
      }),
    });
    try {
      // N5: protocol_describe works
      const desc = await runtime.dispatchTool({ tool: "protocol_describe" });
      expect(desc.ok).toBe(true);
      if (desc.ok && desc.tool === "protocol_describe") {
        expect(desc.protocols.length).toBeGreaterThanOrEqual(1);
      }

      // N5: protocol_read works (uses purpose='read')
      const readRes = await runtime.dispatchTool({
        tool: "protocol_read",
        protocolId: "protocol.uniswap-v3",
        chainId: "eip155:84532",
        contractId: "usdc",
        functionName: "balanceOf",
        args: ["0x1111111111111111111111111111111111111111"],
      });
      expect(readRes.ok, JSON.stringify(readRes)).toBe(true);
      if (readRes.ok && readRes.tool === "protocol_read") expect(readRes.decodedResult).toBe("1000");

      // N5: protocol_action_status works
      const statusRes = await runtime.dispatchTool({ tool: "protocol_action_status" });
      expect(statusRes.ok).toBe(true);

      // N4: contract_propose_write and protocol_plan_action pass purpose='write' and are refused when allowContractWrites is false
      const writeRes = await runtime.dispatchTool({
        tool: "contract_propose_write",
        providerId: "test-provider",
        fromAddress: "0x1111111111111111111111111111111111111111",
        intent: {
          contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          functionName: "transfer",
          args: ["0x2222222222222222222222222222222222222222", "10"],
        },
      });
      expect(writeRes.ok).toBe(false);
      if (!writeRes.ok) expect(writeRes.code).toBe("unsupported_chain");

      const planRes = await runtime.dispatchTool({
        tool: "protocol_plan_action",
        protocolId: "protocol.uniswap-v3",
        actionId: "swap_usdc_to_weth",
        chainId: "eip155:84532",
        fromAddress: "0x1111111111111111111111111111111111111111",
        stepIntents: [],
      });
      expect(planRes.ok).toBe(false);
      if (!planRes.ok) expect(planRes.code).toBe("unsupported_chain");

      expect(rpcPurposes.some((p) => p.purpose === "write")).toBe(true);

      // N5: protocol_call is NOT dispatched (remains off)
      const rawCall = await runtime.dispatchTool({
        tool: "protocol_call",
      } as unknown as Parameters<typeof runtime.dispatchTool>[0]);
      expect(rawCall.ok).toBe(false);
      if (!rawCall.ok) expect(rawCall.code).toBe("unknown_tool");
    } finally {
      runtime.dispose();
    }
  });
});
