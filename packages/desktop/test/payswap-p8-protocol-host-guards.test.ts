import { randomBytes } from "node:crypto";
import {
  PAYSWAP_CURATED_PROTOCOL_MANIFESTS,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES as ADDR,
  type PayswapChainTaskToolRequest,
} from "@zcode/shared/payswap";
import { createPayswapProtocolActionStatusStore } from "@zcode/services/node";
import type { PayswapDesktopChainRuntimeOptions } from "../src/main/payswap/chainRuntimeWiring.js";
import type { PayswapProtocolReleaseEntry, PayswapProtocolReleaseSnapshot } from "../src/main/payswap/protocolInstalledReleases.js";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionResult, type Abi } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  computeAbiDigest,
  PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
  PAYSWAP_PRIVY_CHAIN_ID,
  type PayswapAdapterBindingV2,
} from "@zcode/shared/payswap";
import { createStubContractSimulator } from "@zcode/services/node";
import { createPayswapDesktopChainRuntime } from "../src/main/payswap/chainRuntimeWiring.js";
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

const ATTACKER = "0x9999999999999999999999999999999999999999";
const PROTOCOL = "protocol.uniswap-v3";
const manifest = PAYSWAP_CURATED_PROTOCOL_MANIFESTS.find((m) => m.protocolId === PROTOCOL)!;

describe("PaySwap P8 — host sender, installed protocol releases and guarded bundle entry points", () => {
  const dirs: string[] = [];
  const runtimes: Array<{ dispose(): void }> = [];
  afterEach(() => {
    while (runtimes.length) runtimes.pop()!.dispose();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setup(overrides: Partial<PayswapDesktopChainRuntimeOptions> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "payswap-p8-probes-"));
    dirs.push(dir);
    const state = {
      wallet: TEST_WALLET as string | null,
      configured: true,
      live: false,
      time: Date.parse("2027-01-02T12:00:00.000Z"),
      entries: [
        {
          providerId: "community.uniswap",
          protocolId: PROTOCOL,
          state: "active",
          manifest,
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          bindingDigest: "binding-1",
        },
      ] as PayswapProtocolReleaseEntry[],
      storeUnavailable: false,
      rpcCalls: 0,
      simulatedSenders: [] as string[],
      onRead: undefined as undefined | (() => void),
    };
    const base = makeMockPrivyStore();
    const privyCredentialStore: PrivyCredentialStore = {
      ...base,
      getStatus: async () => ({
        ...(await base.getStatus()),
        configured: state.configured,
        walletAddress: state.wallet ?? undefined,
      }),
    };
    const signedBinding = makeSignedBinding();
    const runtime = createPayswapDesktopChainRuntime({
      dataDir: dir,
      privyCredentialStore,
      isEnabled: () => true,
      isLiveWritesEnabled: () => state.live,
      nowIso: () => new Date(state.time).toISOString(),
      resolveAllowedRpcUrl: () => ({ rpcUrl: "https://sepolia.base.org", allowedHosts: ["sepolia.base.org"] }),
      readInstalledProtocolReleases: (): PayswapProtocolReleaseSnapshot =>
        state.storeUnavailable ? { ok: false, message: "unavailable" } : { ok: true, entries: state.entries },
      resolveInstalledContractBundle: (providerId) =>
        providerId === signedBinding.providerId
          ? { bindingBytes: canonicalizePayswapAdapterBinding(signedBinding), resolveAbiByDigest: () => ERC20_ABI }
          : null,
      rpcClientFactory: () => ({
        async call(method, params) {
          state.rpcCalls++;
          if (method === "eth_call") {
            const tx = params[0] as { to: string };
            if (tx.to.toLowerCase() === ADDR.quoterV2.toLowerCase()) {
              return encodeFunctionResult({
                abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.quoterV2!,
                functionName: "quoteExactInputSingle",
                result: [10_000_000_000_000_000n, 0n, 0, 50_000n],
              });
            }
            state.onRead?.();
            return "0x" + (1000n).toString(16).padStart(64, "0");
          }
          return "0x14a34";
        },
      }),
      simulatorFactory: () =>
        createStubContractSimulator(
          (req) => {
            state.simulatedSenders.push(req.fromAddress);
            return {
              simulated: true,
              simulatorKind: "stub",
              status: "success",
              gasUsedBaseUnits: "45000",
              estimatedFeeBaseUnits: "45000000000000",
              balanceChanges: [],
            };
          },
          (req) => {
            state.simulatedSenders.push(req.fromAddress);
            return req.encodedCalls.map(() => ({
              simulated: true as const,
              simulatorKind: "stub" as const,
              status: "success" as const,
              gasUsedBaseUnits: "60000",
              estimatedFeeBaseUnits: "60000000000000",
              balanceChanges: [],
            }));
          },
        ),
      ...overrides,
    });
    runtimes.push(runtime);
    const reload = () => createPayswapProtocolActionStatusStore({ filePath: join(dir, "protocol-actions.json") });
    const probe = (request: unknown) => runtime.dispatchTool(request as PayswapChainTaskToolRequest);
    const setState = (next: PayswapProtocolReleaseEntry["state"], digest = "binding-1") => {
      state.entries = [{ ...state.entries[0]!, state: next, bindingDigest: digest }];
    };
    return { runtime, state, probe, reload, setState, dir };
  }

  const planRequest = {
    tool: "protocol_plan_action" as const,
    protocolId: PROTOCOL,
    actionId: "swap_usdc_to_weth",
    chainId: "eip155:84532",
    stepIntents: [
      {
        stepId: "approve_usdc",
        args: [ADDR.swapRouter02, "10000000"],
        tokenCaip19: "eip155:84532/erc20:" + ADDR.usdc,
      },
      {
        stepId: "swap_router",
        args: [
          {
            tokenIn: ADDR.usdc,
            tokenOut: ADDR.weth9,
            fee: 500,
            recipient: TEST_WALLET,
            amountIn: "10000000",
            amountOutMinimum: "9900000000000000",
            sqrtPriceLimitX96: "0",
          },
        ],
      },
    ],
  };
  const writeRequest = {
    tool: "contract_propose_write" as const,
    providerId: "example-contract.base-sepolia-usdc",
    tokenAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
    amountBaseUnits: "10000000",
    intent: {
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      functionName: "transfer",
      args: [TEST_RECIPIENT, "10000000"],
    },
  };
  const readRequest = {
    tool: "protocol_read" as const,
    protocolId: PROTOCOL,
    contractId: "usdc",
    functionName: "balanceOf",
    args: [TEST_WALLET],
  };

  async function plan(t: ReturnType<typeof setup>): Promise<string> {
    const res = await t.runtime.dispatchTool(planRequest);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok || res.tool !== "protocol_plan_action") throw new Error("plan failed");
    return res.bundleDigest;
  }

  it("uses only the configured Privy wallet and rejects model-supplied fromAddress on every chain and protocol tool", async () => {
    const t = setup();
    const digest = await plan(t);
    expect(t.reload().getBundle(digest)?.fromAddress.toLowerCase()).toBe(TEST_WALLET);
    const written = await t.runtime.dispatchTool(writeRequest);
    expect(written.ok, JSON.stringify(written)).toBe(true);
    expect(t.state.simulatedSenders.length).toBeGreaterThanOrEqual(2);
    expect(new Set(t.state.simulatedSenders.map((s) => s.toLowerCase()))).toEqual(new Set([TEST_WALLET]));

    const simulations = t.state.simulatedSenders.length;
    const calls = t.state.rpcCalls;
    const tools: unknown[] = [
      planRequest,
      writeRequest,
      readRequest,
      { tool: "protocol_describe", protocolId: PROTOCOL },
      { tool: "protocol_action_status" },
      { tool: "contract_read", providerId: writeRequest.providerId, intent: writeRequest.intent },
      { tool: "wallet_status" },
      { tool: "wallet_balances" },
      { tool: "wallet_propose_transfer", toAddress: ATTACKER, tokenSymbol: "USDC", amountDecimal: "1" },
      { tool: "wallet_create_payment_request", tokenSymbol: "USDC", amountDecimal: "1" },
      { tool: "wallet_recent_activity" },
      { tool: "network_propose_add", chainId: 84532 },
    ];
    for (const request of tools) {
      expect(await t.probe({ ...(request as object), fromAddress: ATTACKER })).toMatchObject({
        ok: false,
        code: "model_sender_not_allowed",
      });
    }
    for (const field of ["from", "sender", "sender_address", "owner", "ownerAddress", "ownAddress", "walletAddress"]) {
      expect(await t.probe({ ...planRequest, [field]: ATTACKER })).toMatchObject({ ok: false, code: "model_sender_not_allowed" });
    }
    expect(
      await t.probe({ ...writeRequest, intent: { ...writeRequest.intent, owner: ATTACKER } }),
    ).toMatchObject({ ok: false, code: "model_sender_not_allowed" });
    expect(
      await t.probe({
        ...planRequest,
        stepIntents: [{ ...planRequest.stepIntents[0]!, fromAddress: ATTACKER }, planRequest.stepIntents[1]],
      }),
    ).toMatchObject({ ok: false, code: "model_sender_not_allowed" });

    const bridge = await startPayswapChainToolsBridgeServer(t.runtime);
    try {
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + bridge.token },
        body: JSON.stringify({ ...planRequest, fromAddress: ATTACKER }),
      });
      expect(await response.json()).toMatchObject({ ok: false, code: "model_sender_not_allowed" });
      // Approval and submission are host-only and are not bridge tools.
      const approve = await fetch(bridge.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + bridge.token },
        body: JSON.stringify({ tool: "approveProtocolBundle", bundleDigest: digest }),
      });
      expect(await approve.json()).toMatchObject({ ok: false });
      expect(t.reload().getBundle(digest)?.status).toBe("pending_approval");
    } finally {
      await bridge.close();
    }

    expect(t.state.simulatedSenders.length).toBe(simulations);
    expect(t.state.rpcCalls).toBe(calls);
    expect(t.reload().listBundles()).toHaveLength(1);
  });

  it("refuses planning and contract writes with wallet_not_configured when no valid Privy wallet is configured", async () => {
    const t = setup();
    for (const wallet of [null, "", "not-an-address", "0x0000000000000000000000000000000000000000"]) {
      t.state.wallet = wallet;
      expect(await t.runtime.dispatchTool(planRequest)).toMatchObject({ ok: false, code: "wallet_not_configured" });
      expect(await t.runtime.dispatchTool(writeRequest)).toMatchObject({ ok: false, code: "wallet_not_configured" });
    }
    t.state.wallet = TEST_WALLET;
    t.state.configured = false;
    expect(await t.runtime.dispatchTool(planRequest)).toMatchObject({ ok: false, code: "wallet_not_configured" });
    expect(await t.runtime.dispatchTool(writeRequest)).toMatchObject({ ok: false, code: "wallet_not_configured" });
    expect(t.state.simulatedSenders).toEqual([]);
    expect(t.reload().listBundles()).toEqual([]);
  });

  it("honours revocation, pause and removal on every protocol tool, including approval and submission", async () => {
    const submit = vi.fn(async () => undefined);
    const t = setup({ submitProtocolBundleToChain: submit, builtinProtocolIds: [PROTOCOL] });
    t.state.live = true;
    expect((await t.runtime.dispatchTool({ tool: "protocol_describe", protocolId: PROTOCOL })).ok).toBe(true);
    expect((await t.runtime.dispatchTool(readRequest)).ok).toBe(true);
    const digest = await plan(t);

    for (const [state, code] of [
      ["inactive", "protocol_not_enabled"],
      ["revoked", "protocol_revoked"],
    ] as const) {
      t.setState(state);
      const calls = t.state.rpcCalls;
      for (const request of [
        { tool: "protocol_describe", protocolId: PROTOCOL },
        readRequest,
        planRequest,
        { tool: "protocol_action_status", bundleDigest: digest },
      ]) {
        expect(await t.probe(request)).toMatchObject({ ok: false, code });
      }
      expect(await t.runtime.dispatchTool({ tool: "protocol_describe" })).toMatchObject({ ok: true, protocols: [] });
      expect(await t.runtime.dispatchTool({ tool: "protocol_action_status" })).toMatchObject({ ok: true, bundles: [] });
      expect(await t.runtime.approveProtocolBundle(digest)).toMatchObject({ ok: false, code });
      expect(t.state.rpcCalls).toBe(calls);
    }

    t.setState("active");
    expect((await t.runtime.approveProtocolBundle(digest)).ok).toBe(true);
    t.setState("revoked");
    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "protocol_revoked" });
    t.setState("active", "binding-2");
    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "protocol_release_changed" });
    expect(submit).not.toHaveBeenCalled();

    t.setState("active");
    t.state.onRead = () => t.setState("revoked");
    expect(await t.runtime.dispatchTool(readRequest)).toMatchObject({ ok: false, code: "protocol_revoked" });
    t.state.onRead = undefined;

    t.state.storeUnavailable = true;
    expect(await t.runtime.dispatchTool({ tool: "protocol_describe" })).toMatchObject({
      ok: false,
      code: "protocol_release_store_unavailable",
    });
    expect(await t.runtime.dispatchTool(readRequest)).toMatchObject({ ok: false, code: "protocol_release_store_unavailable" });
  });

  it("does not fall back to curated manifests unless the host explicitly allows a built-in protocol", async () => {
    const t = setup();
    t.state.entries = [];
    expect(await t.runtime.dispatchTool({ tool: "protocol_describe" })).toMatchObject({ ok: true, protocols: [] });
    for (const request of [{ tool: "protocol_describe", protocolId: PROTOCOL }, readRequest, planRequest]) {
      expect(await t.probe(request)).toMatchObject({ ok: false, code: "protocol_not_installed" });
    }

    const builtin = setup({ builtinProtocolIds: [PROTOCOL] });
    builtin.state.entries = [];
    expect((await builtin.runtime.dispatchTool({ tool: "protocol_describe", protocolId: PROTOCOL })).ok).toBe(true);
    expect((await builtin.runtime.dispatchTool(readRequest)).ok).toBe(true);
    const digest = await plan(builtin);
    expect(builtin.reload().getBundle(digest)?.protocolSourceDigest).toMatch(/^builtin:/);
  });

  it("N3: refuses expired, legacy, mismatched and unapproved bundles before approval or submission", async () => {
    const submit = vi.fn(async () => undefined);
    const t = setup({ submitProtocolBundleToChain: submit });
    t.state.live = true;
    const digest = await plan(t);
    const bundle = t.reload().getBundle(digest)!;
    expect(bundle.expiresAtIso).toBe("2027-01-02T12:10:00.000Z");

    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "invalid_bundle_state" });
    expect(await t.runtime.approveProtocolBundle("missing")).toMatchObject({ ok: false, code: "bundle_not_found" });

    t.state.wallet = ATTACKER;
    expect(await t.runtime.approveProtocolBundle(digest)).toMatchObject({ ok: false, code: "wallet_mismatch" });
    t.state.wallet = TEST_WALLET;

    t.state.time = Date.parse("2027-01-02T12:10:01.000Z");
    expect(await t.runtime.approveProtocolBundle(digest)).toMatchObject({ ok: false, code: "bundle_expired" });
    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "bundle_expired" });
    expect(t.reload().getBundle(digest)?.status).toBe("pending_approval");

    t.state.time = Date.parse("2027-01-02T12:01:00.000Z");
    expect((await t.runtime.approveProtocolBundle(digest)).ok).toBe(true);
    t.state.time = Date.parse("2027-01-02T12:11:00.000Z");
    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "bundle_expired" });
    expect(submit).not.toHaveBeenCalled();

    const legacyDigest = "0x" + randomBytes(32).toString("hex");
    const { expiresAtIso: _expires, ...legacy } = bundle;
    const legacyDir = mkdtempSync(join(tmpdir(), "payswap-p8-legacy-"));
    dirs.push(legacyDir);
    createPayswapProtocolActionStatusStore({ filePath: join(legacyDir, "protocol-actions.json") }).saveBundle({
      ...legacy,
      bundleDigest: legacyDigest,
    });
    const other = createPayswapDesktopChainRuntime({
      dataDir: legacyDir,
      privyCredentialStore: makeMockPrivyStore(),
      isEnabled: () => true,
      isLiveWritesEnabled: () => true,
      submitProtocolBundleToChain: submit,
    });
    runtimes.push(other);
    expect(await other.approveProtocolBundle(legacyDigest)).toMatchObject({ ok: false, code: "bundle_expiry_missing" });
    expect(await other.submitProtocolBundle(legacyDigest)).toMatchObject({ ok: false, code: "bundle_expiry_missing" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("N3: submits an approved live bundle once through the guarded host entry point", async () => {
    const unavailable = setup();
    const first = await plan(unavailable);
    expect((await unavailable.runtime.approveProtocolBundle(first)).ok).toBe(true);
    expect(await unavailable.runtime.submitProtocolBundle(first)).toMatchObject({ ok: false, code: "live_writes_disabled" });
    unavailable.state.live = true;
    expect(await unavailable.runtime.submitProtocolBundle(first)).toMatchObject({
      ok: false,
      code: "protocol_submission_unavailable",
    });

    const submit = vi.fn(async (b: { fromAddress: string }) => {
      expect(b.fromAddress.toLowerCase()).toBe(TEST_WALLET);
    });
    const t = setup({ submitProtocolBundleToChain: submit });
    t.state.live = true;
    const digest = await plan(t);
    expect((await t.runtime.approveProtocolBundle(digest)).ok).toBe(true);
    const [a, b] = await Promise.all([t.runtime.submitProtocolBundle(digest), t.runtime.submitProtocolBundle(digest)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(t.reload().getBundle(digest)?.status).toBe("submitted");

    const failing = setup({
      submitProtocolBundleToChain: async () => {
        throw new Error("mock failure");
      },
    });
    failing.state.live = true;
    const failedDigest = await plan(failing);
    expect((await failing.runtime.approveProtocolBundle(failedDigest)).ok).toBe(true);
    expect(await failing.runtime.submitProtocolBundle(failedDigest)).toMatchObject({
      ok: false,
      code: "protocol_submission_failed",
    });
    expect(failing.reload().getBundle(failedDigest)?.status).toBe("failed");
    expect(await failing.runtime.submitProtocolBundle(failedDigest)).toMatchObject({ ok: false, code: "invalid_bundle_state" });
  });

  it("replanning an identical action while pending, approved, submitting, or submitted never overwrites an existing bundle", async () => {
    let releaseSubmit!: () => void;
    const submitStarted = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    let allowFinish!: () => void;
    const finishSubmit = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    const txHashApprove = "0x" + "a".repeat(64);
    const txHashSwap = "0x" + "b".repeat(64);

    const submit = vi.fn(async () => {
      releaseSubmit();
      await finishSubmit;
      return { txHashes: { approve_usdc: txHashApprove, swap_router: txHashSwap } };
    });
    const t = setup({ submitProtocolBundleToChain: submit });
    t.state.live = true;

    // 1. Replan while pending_approval -> distinct bundleDigest, previous pending bundle is superseded
    const d0 = await plan(t);
    const d2 = await plan(t);
    expect(d2).not.toBe(d0);
    expect(t.reload().getBundle(d0)).toMatchObject({ status: "failed", supersededByBundleDigest: d2 });
    expect(await t.runtime.approveProtocolBundle(d0)).toMatchObject({ ok: false, code: "invalid_bundle_state" });
    expect(await t.runtime.submitProtocolBundle(d0)).toMatchObject({ ok: false, code: "invalid_bundle_state" });
    expect(t.reload().getBundle(d2)?.status).toBe("pending_approval");
    expect((await t.runtime.approveProtocolBundle(d2)).ok).toBe(true);
    const d1 = await plan(t);
    expect(d1).not.toBe(d2);
    expect(t.reload().getBundle(d1)?.status).toBe("pending_approval");

    // 2. Replan while approved -> approved bundle stays approved, new bundle requires fresh approval
    expect((await t.runtime.approveProtocolBundle(d1)).ok).toBe(true);
    const d3 = await plan(t);
    expect(d3).not.toBe(d1);
    expect(d3).not.toBe(d2);
    expect(t.reload().getBundle(d1)?.status).toBe("approved");
    expect(t.reload().getBundle(d3)?.status).toBe("pending_approval");
    expect(await t.runtime.submitProtocolBundle(d3)).toMatchObject({ ok: false, code: "invalid_bundle_state" });

    // 3. Replan while submitting (mid-flight) -> in-flight bundle stays submitted, finishes with txHashes, new bundle stays pending_approval
    const inFlight = t.runtime.submitProtocolBundle(d1);
    await submitStarted;
    expect(t.reload().getBundle(d1)?.status).toBe("submitted");
    const d4 = await plan(t);
    expect(d4).not.toBe(d1);
    expect(t.reload().getBundle(d1)?.status).toBe("submitted");
    expect(t.reload().getBundle(d4)?.status).toBe("pending_approval");

    allowFinish();
    const submittedRes = await inFlight;
    expect(submittedRes.ok, JSON.stringify(submittedRes)).toBe(true);
    const submittedRecord = t.reload().getBundle(d1)!;
    expect(submittedRecord.status).toBe("submitted");
    expect(submittedRecord.steps.find((s) => s.stepId === "approve_usdc")?.txHash).toBe(txHashApprove);
    expect(submittedRecord.steps.find((s) => s.stepId === "swap_router")?.txHash).toBe(txHashSwap);

    // 4. Replan while submitted -> submitted bundle keeps submitted status and txHashes intact
    const d5 = await plan(t);
    expect(d5).not.toBe(d1);
    const afterReplan = t.reload().getBundle(d1)!;
    expect(afterReplan.status).toBe("submitted");
    expect(afterReplan.steps.find((s) => s.stepId === "approve_usdc")?.txHash).toBe(txHashApprove);
    expect(t.reload().getBundle(d5)?.status).toBe("pending_approval");

    // 5. Defense-in-depth: direct saveBundle refuses to overwrite any existing bundle (pending, approved, or submitted)
    const directStore = createPayswapProtocolActionStatusStore({ filePath: join(t.dir, "protocol-actions.json") });
    for (const digest of [d5, d3, d2, d1]) {
      const existing = directStore.getBundle(digest)!;
      expect(() => directStore.saveBundle({ ...existing, status: "pending_approval" })).toThrow(/already exists/i);
    }
    expect(t.reload().getBundle(d1)?.status).toBe("submitted");
    expect(t.reload().getBundle(d2)?.status).toBe("approved");
    expect(t.reload().getBundle(d3)?.supersededByBundleDigest).toBe(d4);
    expect(t.reload().getBundle(d5)?.status).toBe("pending_approval");
  });
  it("records normalized transaction hashes after the desktop submitter returns, even if the bundle expired in flight", async () => {
    let t!: ReturnType<typeof setup>;
    const upper = "0x" + "AB".repeat(32);
    t = setup({
      submitProtocolBundleToChain: async (b) => {
        expect(b.status).toBe("submitted");
        t.state.time = Date.parse("2027-01-02T12:11:00.000Z");
        return { txHashes: { approve_usdc: upper, swap_router: "0x" + "CD".repeat(32) } };
      },
    });
    t.state.live = true;
    const digest = await plan(t);
    expect((await t.runtime.approveProtocolBundle(digest)).ok).toBe(true);
    const res = await t.runtime.submitProtocolBundle(digest);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const saved = t.reload().getBundle(digest)!;
    expect(saved.status).toBe("submitted");
    expect(saved.steps.map((step) => step.txHash)).toEqual([upper.toLowerCase(), "0x" + "cd".repeat(32)]);
  });

  it.each([
    ["invalid_tx_hash", { approve_usdc: "0x1234" }],
    ["unknown_step", { unknown: "0x" + "a".repeat(64) }],
  ] as const)("desktop submission refuses %s and keeps the sent bundle submitted without resending", async (code, txHashes) => {
    const submit = vi.fn(async () => ({ txHashes }));
    const t = setup({ submitProtocolBundleToChain: submit });
    t.state.live = true;
    const digest = await plan(t);
    expect((await t.runtime.approveProtocolBundle(digest)).ok).toBe(true);
    const res = await t.runtime.submitProtocolBundle(digest);
    expect(res).toMatchObject({ ok: false, code: "protocol_tx_hash_recording_failed" });
    if (!res.ok) expect(res.message).toContain(code);
    const saved = t.reload().getBundle(digest)!;
    expect(saved.status).toBe("submitted");
    expect(saved.steps.every((step) => step.txHash === undefined)).toBe(true);
    expect(await t.runtime.submitProtocolBundle(digest)).toMatchObject({ ok: false, code: "invalid_bundle_state" });
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it("prunes expired pending and superseded bundles and refuses their approval or submission", async () => {
    const submit = vi.fn(async () => ({ txHashes: { approve_usdc: "0x" + "a".repeat(64) } }));
    const t = setup({ submitProtocolBundleToChain: submit });
    t.state.live = true;
    const approved = await plan(t);
    expect((await t.runtime.approveProtocolBundle(approved)).ok).toBe(true);
    const pending = await plan(t);
    const approvedBefore = t.reload().getBundle(approved);

    t.state.time = Date.parse("2027-01-02T12:11:00.000Z");
    const fresh = await plan(t);
    expect(t.reload().getBundle(pending)).toBeNull();
    expect(t.reload().getBundle(approved)).toEqual(approvedBefore);
    expect(await t.runtime.approveProtocolBundle(pending)).toMatchObject({ ok: false, code: "bundle_not_found" });
    expect(await t.runtime.submitProtocolBundle(pending)).toMatchObject({ ok: false, code: "bundle_not_found" });

    const replacement = await plan(t);
    const superseded = t.reload().getBundle(fresh)!;
    expect(superseded.supersededByBundleDigest).toBe(replacement);
    t.state.time = Date.parse("2027-01-02T12:22:00.000Z");
    const latest = await plan(t);
    expect(t.reload().getBundle(fresh)).toBeNull();
    expect(t.reload().getBundle(replacement)).toBeNull();
    expect(t.reload().getBundle(latest)?.status).toBe("pending_approval");
    expect(t.reload().getBundle(approved)).toEqual(approvedBefore);
    expect(submit).not.toHaveBeenCalled();
  });
});
