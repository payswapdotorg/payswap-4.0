import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionResult, type Abi } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
  PAYSWAP_PRIVY_CHAIN_ID,
  type PayswapAdapterBindingV2,
} from "@zcode/shared/payswap";

import { createStubContractSimulator } from "@zcode/services/node";
import { createPayswapDesktopChainRuntime } from "../src/main/payswap/chainRuntimeWiring.js";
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

const TEST_WALLET = "0x1111111111111111111111111111111111111111";
const TEST_RECIPIENT = "0x2222222222222222222222222222222222222222";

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
          abiDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          abiVerified: true,
          abiSource: "sourcify",
          readSelectors: ["0x70a08231"],
          eventTopics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
          alertEventTopics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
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
            dailyMaxAmountBaseUnits: "200000000",
            allowedTokens: [caip19],
          },
        ],
      },
    },
  };
}

describe("createPayswapDesktopChainRuntime", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays completely off when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI is not enabled (zero RPC calls, poller never starts)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-rt-off-"));
    tempDirs.push(dir);
    const rpcCall = vi.fn();

    const rt = createPayswapDesktopChainRuntime({
      dataDir: dir,
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => false,
      isLiveWritesEnabled: () => false,
      rpcClientFactory: () => ({ call: rpcCall }),
      resolveBindingForAlert: () => makeSignedBinding(),
    });

    rt.alertStore.upsertRule({
      alertId: "alert-1",
      providerId: "example-contract.base-sepolia-usdc",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      enabled: true,
      createdAt: "2027-01-02T10:00:00.000Z",
    });

    expect(rt.startAlertPoller()).toBe(false);
    expect(rt.isAlertPollerRunning()).toBe(false);
    expect(await rt.pollAlertsOnce()).toBeNull();

    const statusRes = await rt.dispatchTool({ tool: "wallet_status" });
    expect(statusRes.ok).toBe(false);
    if (!statusRes.ok) {
      expect(statusRes.code).toBe("feature_disabled");
    }

    const readRes = await rt.dispatchTool({
      tool: "contract_read",
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
    });
    expect(readRes.ok).toBe(false);
    expect(rpcCall).not.toHaveBeenCalled();

    rt.dispose();
  });

  it("wires wallet tools, contract_read, contract_propose_write (approval-gated, live writes off), and alert poller when enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-rt-on-"));
    tempDirs.push(dir);
    const encodedBalance = encodeFunctionResult({
      abi: ERC20_ABI,
      functionName: "balanceOf",
      result: 25_000_000n,
    });

    const rpcCall = vi.fn(async (method: string) => {
      if (method === "eth_call") return encodedBalance;
      if (method === "eth_blockNumber") return "0x10";
      if (method === "eth_getLogs") return [];
      if (method === "eth_getBalance") return "0xde0b6b3a7640000";
      throw new Error(`unexpected rpc method: ${method}`);
    });

    const rt = createPayswapDesktopChainRuntime({
      dataDir: dir,
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      rpcClientFactory: () => ({ call: rpcCall }),
      simulatorFactory: () => createStubContractSimulator(() => ({
        simulated: true,
        simulatorKind: "stub",
        status: "success",
        gasUsedBaseUnits: "65000",
        estimatedFeeBaseUnits: "65000000000",
        balanceChanges: [],
      })),
      resolveBindingForAlert: () => makeSignedBinding(),
      dnsLookup: async () => [{ address: "1.1.1.1", family: 4 }],
    });

    // 1. wallet_status works
    const statusRes = await rt.dispatchTool({ tool: "wallet_status" });
    expect(statusRes.ok).toBe(true);
    if (statusRes.ok && statusRes.tool === "wallet_status") {
      expect(statusRes.connected).toBe(true);
      expect(statusRes.liveWritesEnabled).toBe(false);
    }

    // 2. contract_read executes via mocked RPC
    const readRes = await rt.dispatchTool({
      tool: "contract_read",
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
    });
    expect(readRes.ok).toBe(true);
    if (readRes.ok && readRes.tool === "contract_read") {
      expect(readRes.decoded).toBe("25000000");
      expect(readRes.chainId).toBe(PAYSWAP_PRIVY_CHAIN_ID);
    }

    // 3. contract_read refuses mainnet / unapproved chain
    const mainnetRead = await rt.dispatchTool({
      tool: "contract_read",
      chainId: "eip155:1",
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "balanceOf",
        args: [TEST_WALLET],
      },
    });
    expect(mainnetRead.ok).toBe(false);
    if (!mainnetRead.ok) {
      expect(mainnetRead.code).toBe("unsupported_chain");
    }

    // 4. contract_propose_write enforces signed policy & returns approval-required proposal (liveWritesEnabled=false)
    const bindingBytes = canonicalizePayswapAdapterBinding(makeSignedBinding());
    const writeRes = await rt.dispatchTool({
      tool: "contract_propose_write",
      providerId: "example-contract.base-sepolia-usdc",
      bindingBytes,
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
      fromAddress: TEST_WALLET,
      tokenAddress: `eip155:84532/erc20:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}`,
      amountBaseUnits: "10000000",
    });
    if (!writeRes.ok) throw new Error(`${writeRes.code}: ${writeRes.message}`);
    if (writeRes.ok && writeRes.tool === "contract_propose_write") {
      expect(writeRes.approvalRequired).toBe(true);
      expect(writeRes.liveWritesEnabled).toBe(false);
      expect(writeRes.callDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    // 5. Alert poller starts only when enabled rules exist, polls cleanly, and stops on dispose
    expect(rt.startAlertPoller()).toBe(false);
    rt.alertStore.upsertRule({
      alertId: "alert-1",
      providerId: "example-contract.base-sepolia-usdc",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      enabled: true,
      createdAt: "2027-01-02T10:00:00.000Z",
    });
    expect(rt.startAlertPoller()).toBe(true);
    expect(rt.isAlertPollerRunning()).toBe(true);
    const pollSummary = await rt.pollAlertsOnce();
    expect(pollSummary).not.toBeNull();

    rt.dispose();
    expect(rt.isAlertPollerRunning()).toBe(false);
  });

  it("polls alerts per provider, notifies once, exposes recent alerts, and refuses mismatched rules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-rt-alerts-"));
    tempDirs.push(dir);
    const secondBinding: PayswapAdapterBindingV2 = {
      ...makeSignedBinding(),
      providerId: "example-contract.second-usdc",
    };
    const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;
    const pad = (address: string) => ("0x" + "0".repeat(24) + address.slice(2)) as `0x${string}`;
    let logIndex = 0;
    const logQueries: unknown[] = [];
    const rpcCall = vi.fn(async (method: string, params: readonly unknown[]) => {
      if (method === "eth_blockNumber") return "0x20";
      if (method === "eth_getBlockByNumber") return { hash: "0x" + "ab".repeat(32) };
      if (method === "eth_getLogs") {
        logQueries.push(params[0]);
        logIndex += 1;
        return [{
          address: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          topics: [transferTopic, pad(TEST_WALLET), pad(TEST_RECIPIENT)],
          data: ("0x" + "0".repeat(63) + "a") as `0x${string}`,
          blockNumber: "0x1d",
          blockHash: "0x" + "ab".repeat(32),
          transactionHash: ("0x" + logIndex.toString(16).padStart(64, "0")) as `0x${string}`,
          logIndex: "0x" + logIndex.toString(16),
        }];
      }
      throw new Error("unexpected rpc method: " + method);
    });
    const notified: string[] = [];
    const http = vi.fn(async () => ({ status: 404, body: {} }));
    const rt = createPayswapDesktopChainRuntime({
      dataDir: dir,
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      rpcClientFactory: () => ({ call: rpcCall }),
      resolveBindingForAlert: (providerId) =>
        providerId === secondBinding.providerId ? secondBinding
          : providerId === "example-contract.base-sepolia-usdc" ? makeSignedBinding() : null,
      alertHttpClient: { getJson: http },
      onAlertNotification: (n) => notified.push(n.alertId),
      dnsLookup: async () => [{ address: "1.1.1.1", family: 4 }],
    });
    const baseRule = {
      providerId: "example-contract.base-sepolia-usdc",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: transferTopic,
      enabled: true,
    };
    rt.alertStore.upsertRule({ ...baseRule, alertId: "first" });
    rt.alertStore.upsertRule({ ...baseRule, alertId: "second", providerId: secondBinding.providerId });
    rt.alertStore.upsertRule({ ...baseRule, alertId: "unknown-provider", providerId: "example-contract.missing" });
    rt.alertStore.upsertRule({ ...baseRule, alertId: "mainnet", chainId: "eip155:1" });
    rt.alertStore.upsertRule({ ...baseRule, alertId: "wrong-event", eventName: "Approval" });

    const summary = await rt.pollAlertsOnce();
    expect(notified.sort(), JSON.stringify(summary)).toEqual(["first", "second"]);
    expect(summary?.notifications).toHaveLength(2);
    expect(summary?.refusedRules?.map((r) => r.alertId).sort()).toEqual(["mainnet", "unknown-provider", "wrong-event"]);
    expect(logQueries).toHaveLength(2);
    expect(http).not.toHaveBeenCalled();

    const activity = await rt.dispatchTool({ tool: "wallet_recent_activity" });
    expect(activity.ok).toBe(true);
    if (activity.ok && activity.tool === "wallet_recent_activity") {
      expect(activity.items).toHaveLength(2);
    }
    rt.dispose();
  });

  it("accepts JSON string bindings for write proposals and enforces provider, network, token and amount", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-rt-write-"));
    tempDirs.push(dir);
    const rpcCall = vi.fn(async () => "0x");
    const rt = createPayswapDesktopChainRuntime({
      dataDir: dir,
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      rpcClientFactory: () => ({ call: rpcCall }),
      simulatorFactory: () => createStubContractSimulator(() => ({
        simulated: true,
        simulatorKind: "stub",
        status: "success",
        gasUsedBaseUnits: "65000",
        estimatedFeeBaseUnits: "65000000000",
        balanceChanges: [],
      })),
    });
    const request = {
      tool: "contract_propose_write" as const,
      providerId: "example-contract.base-sepolia-usdc",
      bindingBytes: new TextDecoder().decode(canonicalizePayswapAdapterBinding(makeSignedBinding())),
      abi: ERC20_ABI,
      intent: {
        contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
        functionName: "transfer",
        args: [TEST_RECIPIENT, "10000000"],
      },
      fromAddress: TEST_WALLET,
      tokenAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      amountBaseUnits: "10000000",
    };
    const ok = await rt.dispatchTool(request);
    if (!ok.ok) throw new Error(ok.code + ": " + ok.message);
    expect(ok.ok).toBe(true);

    const cases = [
      [{ ...request, providerId: "example-contract.other" }, "invalid_binding"],
      [{ ...request, bindingBytes: "{}" }, "invalid_binding"],
      [{ ...request, amountBaseUnits: "50000001" }, "exceeds_per_call_limit"],
      [{ ...request, amountBaseUnits: "not-a-number" }, "invalid_input"],
      [{ ...request, tokenAddress: TEST_RECIPIENT }, "token_not_allowlisted"],
      [{ ...request, chainId: "eip155:1" }, "unsupported_chain"],
    ] as const;
    for (const [req, code] of cases) {
      const res = await rt.dispatchTool({ ...req, abi: ERC20_ABI, intent: request.intent });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe(code);
    }
    rt.dispose();
  });

});
