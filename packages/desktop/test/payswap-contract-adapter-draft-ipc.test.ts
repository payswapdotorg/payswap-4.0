import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
  type PayswapContractAdapterDraftResponse,
  type PayswapContractWritePolicy,
} from "@zcode/shared/payswap";
import { installContractAdapterDraftIpc } from "../src/main/payswap/contractAdapterDraftIpc.js";

const TRUSTED_URL = "http://localhost:5173/index.html";
const USDC_PROXY = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const USDC_IMPL = "0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5";

const SAMPLE_USDC_ABI = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "value", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
  { type: "event", name: "Transfer", anonymous: false, inputs: [{ name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false }] },
] as const;

function makeFakeIpcMain() {
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<PayswapContractAdapterDraftResponse>>();
  return {
    handlers,
    handle(channel: string, fn: (event: unknown, payload: unknown) => Promise<PayswapContractAdapterDraftResponse>) {
      handlers.set(channel, fn);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  };
}

function makeEvent(url = TRUSTED_URL) {
  const frame: { url: string; top?: unknown } = { url };
  frame.top = frame;
  return {
    sender: { id: 1, getURL: () => url, mainFrame: frame },
    senderFrame: frame,
  };
}

function makeStubClients(opts?: { verified?: boolean }) {
  const verified = opts?.verified ?? true;
  const paddedImpl = "0x000000000000000000000000" + USDC_IMPL.slice(2).toLowerCase();
  return {
    createRpcClient: () => ({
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
    }),
    createHttpClient: () => ({
      async getJson() {
        if (!verified) return { status: 404, body: { error: "not found" } };
        return {
          status: 200,
          body: {
            match: "match",
            abi: SAMPLE_USDC_ABI,
            compilation: { name: "FiatTokenV2_2" },
          },
        };
      },
    }),
  };
}

describe("PaySwap P8 smart-contract adapter draft IPC", () => {
  it("refuses unauthorized origins and enforces opt-in feature gate (disabled by default)", async () => {
    const ipcMain = makeFakeIpcMain();
    const dispose = installContractAdapterDraftIpc({
      ipcMain: ipcMain as never,
      getMainWindowFrameUrl: () => TRUSTED_URL,
      isEnabled: () => false,
      ...makeStubClients(),
    });
    const handler = ipcMain.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;

    const badOrigin = await handler(makeEvent("https://evil.example/index.html"), { kind: "status" });
    expect(badOrigin).toEqual({
      kind: "refused",
      code: "unauthorized_origin",
      message: "Unauthorized IPC origin",
    });

    const status = await handler(makeEvent(), { kind: "status" });
    expect(status).toEqual({ kind: "status", enabled: false, chains: [] });

    const inspectDisabled = await handler(makeEvent(), {
      kind: "inspect",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
    });
    expect(inspectDisabled.kind).toBe("refused");
    if (inspectDisabled.kind === "refused") expect(inspectDisabled.code).toBe("disabled");

    dispose();
    expect(ipcMain.handlers.has(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)).toBe(false);
  });

  it("inspects verified proxy contract with reads enabled and writes OFF by default, and refuses unverified contracts", async () => {
    const ipcMain = makeFakeIpcMain();
    installContractAdapterDraftIpc({
      ipcMain: ipcMain as never,
      getMainWindowFrameUrl: () => TRUSTED_URL,
      isEnabled: () => true,
      ...makeStubClients({ verified: true }),
    });
    const handler = ipcMain.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;

    const badAddr = await handler(makeEvent(), {
      kind: "inspect",
      chainId: "eip155:84532",
      contractAddress: "0xnotanaddress",
    });
    expect(badAddr.kind).toBe("refused");
    if (badAddr.kind === "refused") expect(badAddr.code).toBe("invalid_contract_address");

    const inspected = await handler(makeEvent(), {
      kind: "inspect",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
    });
    expect(inspected.kind).toBe("inspected");
    if (inspected.kind !== "inspected") return;
    expect(inspected.proxyKind).toBe("zeppelinos");
    expect(inspected.implementationAddress).toBe(USDC_IMPL);
    expect(inspected.abiVerified).toBe(true);
    expect(inspected.abiSource).toBe("sourcify");
    expect(inspected.readFunctions.map((r) => r.name)).toEqual(["name", "balanceOf"]);
    expect(inspected.events.map((e) => e.name)).toEqual(["Transfer"]);
    expect(inspected.writeCandidates.every((w) => w.enabledByDefault === false)).toBe(true);

    // Unverified contract refusal
    const ipcUnverified = makeFakeIpcMain();
    installContractAdapterDraftIpc({
      ipcMain: ipcUnverified as never,
      getMainWindowFrameUrl: () => TRUSTED_URL,
      isEnabled: () => true,
      ...makeStubClients({ verified: false }),
    });
    const unverifiedRes = await ipcUnverified.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!(
      makeEvent(),
      { kind: "inspect", chainId: "eip155:84532", contractAddress: USDC_PROXY },
    );
    expect(unverifiedRes.kind).toBe("refused");
    if (unverifiedRes.kind === "refused") expect(unverifiedRes.code).toBe("unverified_contract_refused");
  });

  it("refuses unlimited approvals and exports unsigned review draft with bounded write policy", async () => {
    const ipcMain = makeFakeIpcMain();
    installContractAdapterDraftIpc({
      ipcMain: ipcMain as never,
      getMainWindowFrameUrl: () => TRUSTED_URL,
      isEnabled: () => true,
      ...makeStubClients({ verified: true }),
    });
    const handler = ipcMain.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;

    // Unlimited ERC-20 approve refused
    const unlimitedApprove = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      enabledWrites: [
        {
          selector: "0x095ea7b3",
          functionName: "approve",
          maxAmountBaseUnits: "MAX_UINT256",
          dailyMaxAmountBaseUnits: "MAX_UINT256",
          allowedTokens: ["eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
        },
      ],
    });
    expect(unlimitedApprove.kind).toBe("refused");
    if (unlimitedApprove.kind === "refused") {
      expect(unlimitedApprove.code).toBe("unlimited_approval_forbidden");
    }

    // setApprovalForAll refused
    const unlimitedNft = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      enabledWrites: [
        {
          selector: "0xa22cb465",
          functionName: "setApprovalForAll",
          maxAmountBaseUnits: "1",
          dailyMaxAmountBaseUnits: "1",
          allowedTokens: [],
        },
      ],
    });
    expect(unlimitedNft.kind).toBe("refused");
    if (unlimitedNft.kind === "refused") {
      expect(unlimitedNft.code).toBe("unlimited_approval_forbidden");
    }

    // Valid bounded transfer export (unsigned draft)
    const exported = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      ownAddress: "0x1111111111111111111111111111111111111111",
      enabledWrites: [
        {
          selector: "0xa9059cbb",
          functionName: "transfer",
          maxAmountBaseUnits: "50000000",
          dailyMaxAmountBaseUnits: "200000000",
          allowedTokens: ["eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
          recipientMustBeOwnAddress: true,
        },
      ],
    });
    expect(exported.kind).toBe("exported");
    if (exported.kind !== "exported") return;
    expect(exported.filename).toBe("community.usdc-sepolia.contract-draft.review.json");
    expect(exported.enabledWriteCount).toBe(1);
    expect(exported.bindingDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const parsed = JSON.parse(exported.draftJson) as Record<string, unknown>;
    expect(parsed.unsigned).toBe(true);
    expect(parsed.requiresReviewerSignature).toBe(true);
    const binding = parsed.binding as { contract: { writePolicy: PayswapContractWritePolicy } };
    const policy = binding.contract.writePolicy;
    expect(policy.rules).toEqual([{
      enabled: true,
      selector: "0xa9059cbb",
      functionName: "transfer",
      maxAmountBaseUnits: "50000000",
      dailyMaxAmountBaseUnits: "200000000",
      allowedTokens: ["eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
      argumentConstraints: [{ paramName: "to", kind: "must_equal_own_address" }],
    }]);

    const noDefaultToken = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      enabledWrites: [{
        selector: "0xa9059cbb",
        functionName: "transfer",
        maxAmountBaseUnits: "10",
        dailyMaxAmountBaseUnits: "20",
        allowedTokens: [],
      }],
    });
    expect(noDefaultToken.kind).toBe("exported");
    if (noDefaultToken.kind === "exported") {
      expect(JSON.parse(noDefaultToken.draftJson).binding.contract.allowlistedTokens).toEqual([]);
    }

    const mismatched = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC_PROXY,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      enabledWrites: [{
        selector: "0x095ea7b3",
        functionName: "transfer",
        maxAmountBaseUnits: "10",
        dailyMaxAmountBaseUnits: "20",
        allowedTokens: [],
      }],
    });
    expect(mismatched.kind).toBe("refused");
    if (mismatched.kind === "refused") expect(mismatched.code).toBe("unknown_write_function");
  });

  it("classifies reviewed QuoterV2 nonpayable quotes as static reads, never inferring by name on unreviewed contracts", async () => {
    const quoterAbi = [
      { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
      { type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ name: "params", type: "tuple", components: [{ name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" }, { name: "amountIn", type: "uint256" }, { name: "fee", type: "uint24" }, { name: "sqrtPriceLimitX96", type: "uint160" }] }], outputs: [{ name: "amountOut", type: "uint256" }] },
    ] as const;
    const ipcMain = makeFakeIpcMain();
    installContractAdapterDraftIpc({
      ipcMain: ipcMain as never,
      getMainWindowFrameUrl: () => TRUSTED_URL,
      isEnabled: () => true,
      createRpcClient: () => ({ async call() { return "0x" + "0".repeat(64); } }),
      createHttpClient: () => ({ async getJson() { return { status: 200, body: { match: "match", abi: quoterAbi, compilation: { name: "QuoterV2" } } }; } }),
    });
    const handler = ipcMain.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;
    // Reviewed Base Sepolia QuoterV2 -> quoteExactInputSingle is a static read
    const reviewed = await handler(makeEvent(), {
      kind: "inspect",
      chainId: "eip155:84532",
      contractAddress: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
    });
    expect(reviewed.kind).toBe("inspected");
    if (reviewed.kind === "inspected") {
      const q = reviewed.readFunctions.find((r) => r.name === "quoteExactInputSingle");
      expect(q?.staticCallOnly).toBe(true);
      expect(reviewed.writeCandidates).toHaveLength(0);
    }
    // Unreviewed contract with the exact same ABI -> quoteExactInputSingle remains a write candidate
    const unreviewed = await handler(makeEvent(), {
      kind: "inspect",
      chainId: "eip155:84532",
      contractAddress: "0x3333333333333333333333333333333333333333",
    });
    expect(unreviewed.kind).toBe("inspected");
    if (unreviewed.kind === "inspected") {
      expect(unreviewed.readFunctions.some((r) => r.name === "quoteExactInputSingle")).toBe(false);
      expect(unreviewed.writeCandidates.some((w) => w.name === "quoteExactInputSingle")).toBe(true);
    }
  });
});
