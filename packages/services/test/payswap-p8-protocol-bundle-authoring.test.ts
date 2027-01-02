import { describe, expect, it } from "vitest";
import {
  canonicalizePayswapAdapterBinding,
  parsePayswapAdapterBinding,
  parsePayswapProtocolManifest,
  PAYSWAP_CURATED_PROTOCOL_MANIFESTS,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
} from "@zcode/shared/payswap";
import {
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
  BASE_SEPOLIA_USDC_ADDRESS,
  BASE_SEPOLIA_USDC_ERC20_ABI,
  createProtocolAdapterDraft,
  type PayswapContractHttpClient,
  type PayswapContractRpcClient,
} from "../src/payswap/contractAdapter/index.js";

const ZERO_WORD = "0x" + "0".repeat(64);

const rpc: PayswapContractRpcClient = {
  async call(method) {
    if (method === "eth_getCode") return "0x60016000";
    return ZERO_WORD;
  },
};

const http: PayswapContractHttpClient = {
  async getJson(url: string) {
    const quoter = url.toLowerCase().includes(BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS.slice(2).toLowerCase());
    return {
      status: 200,
      body: {
        match: "exact_match",
        compilation: { name: quoter ? "QuoterV2" : "USDC" },
        abi: quoter ? BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI : BASE_SEPOLIA_USDC_ERC20_ABI,
      },
    };
  },
};

function baseInput() {
  return {
    chainId: "eip155:84532",
    providerId: "community.uniswap-bundle",
    publisher: "community",
    version: "1.0.0",
    protocolId: "uniswap-v3",
    protocolName: "Uniswap v3",
    protocolVersionLabel: "v3",
    contracts: [
      { contractId: "usdc", label: "USDC", role: "token", address: BASE_SEPOLIA_USDC_ADDRESS },
      { contractId: "quoter", label: "Quoter", role: "quoter", address: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS },
    ],
    writeRules: [
      {
        contractId: "usdc",
        selector: "0xa9059cbb",
        functionName: "transfer",
        maxAmountBaseUnits: "1000000",
        dailyMaxAmountBaseUnits: "5000000",
        allowedTokens: ["eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
      },
    ],
    protocolDailyMaxAmountBaseUnits: "9000000",
    actions: [
      {
        actionId: "pay",
        label: "Pay",
        description: "Transfer USDC",
        maxActionAmountBaseUnits: "1000000",
        steps: [
          {
            stepId: "transfer",
            contractId: "usdc",
            functionName: "transfer",
            selector: "0xa9059cbb",
            kind: "write",
            description: "Transfer",
          },
        ],
      },
    ],
    httpClient: http,
    rpcClientForChain: (chainId: string) => (chainId === "eip155:84532" || chainId === "eip155:11155111" ? rpc : null),
  };
}

describe("protocol adapter bundle authoring", () => {
  it("strictly parses every curated protocol manifest", async () => {
    const shared = await import("@zcode/shared/payswap");
    const curated = Object.entries(shared).filter(([name, value]) =>
      name.endsWith("_MANIFEST") && typeof value === "object" && value !== null && "contracts" in value && "addressesByNetwork" in value,
    );
    expect(curated.length).toBeGreaterThan(0);
    for (const [name, manifest] of curated) {
      const parsed = parsePayswapProtocolManifest(manifest);
      expect(parsed.kind === "invalid" ? parsed.issues : [], name).toEqual([]);
      expect(parsed.kind, name).toBe("valid");
      expect(PAYSWAP_CURATED_PROTOCOL_MANIFESTS, name).toContain(manifest);
    }
    for (const manifest of PAYSWAP_CURATED_PROTOCOL_MANIFESTS) {
      const parsed = parsePayswapProtocolManifest(manifest);
      expect(parsed.kind === "invalid" ? parsed.issues : [], manifest.protocolId).toEqual([]);
      expect(parsed.kind, manifest.protocolId).toBe("valid");
    }
  });

  it("includes read-only position manager and multicall entries from the official Base Sepolia deployments", () => {
    const parsed = parsePayswapProtocolManifest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST);
    expect(parsed.kind).toBe("valid");
    if (parsed.kind !== "valid") return;
    const book = parsed.manifest.addressesByNetwork["eip155:84532"];
    expect(book?.positionManager?.address).toBe("0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2");
    expect(book?.multicall?.address).toBe("0xd867e273eAbD6c853fCd0Ca0bFB6a3aE6491d2C1");
    expect(book?.universalRouter?.address).toBe(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.universalRouter);
    for (const [contractId, role] of [["positionManager", "position_manager"], ["multicall", "multicall"]] as const) {
      const entry = parsed.manifest.contracts.find((c) => c.contractId === contractId);
      expect(entry?.role).toBe(role);
      expect(entry?.discoveryMode).toBe("fixed");
      expect(entry?.allowedWriteSelectors).toEqual([]);
    }
  });

  it("rejects a protocol manifest whose address book names a contract that is not listed", () => {
    const book = PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST.addressesByNetwork["eip155:84532"];
    const parsed = parsePayswapProtocolManifest({
      ...PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
      addressesByNetwork: {
        "eip155:84532": {
          ...book,
          unlisted: { address: "0x1111111111111111111111111111111111111111" },
        },
      },
    });
    expect(parsed.kind).toBe("invalid");
  });

  it("builds a signed-manifest draft whose digest covers the protocol manifest", async () => {
    const result = await createProtocolAdapterDraft(baseInput());
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.binding.contract?.contracts).toHaveLength(2);
    expect(result.binding.contract?.protocolManifest?.protocolId).toBe("uniswap-v3");
    expect(result.binding.contract?.protocolManifest?.protocolDailyMaxAmountBaseUnits).toBe("9000000");
    expect(result.binding.contract?.protocolManifest?.actions[0]?.maxActionAmountBaseUnits).toBe("1000000");
    expect(result.binding.contract?.writePolicy?.rules[0]?.contractId).toBe("usdc");
    const bytes = canonicalizePayswapAdapterBinding(result.binding);
    const reparsed = parsePayswapAdapterBinding(bytes);
    expect(reparsed.kind).toBe("valid");
    if (reparsed.kind === "valid" && reparsed.binding.schemaVersion === 2) {
      expect(reparsed.binding.contract?.protocolManifest?.contracts).toHaveLength(2);
    }
    const changed = structuredClone(result.binding);
    if (changed.contract?.protocolManifest) {
      (changed.contract.protocolManifest as { protocolName: string }).protocolName = "Changed";
    }
    expect(canonicalizePayswapAdapterBinding(changed)).not.toEqual(bytes);
  });

  it("keeps a one-contract protocol bundle valid and rejects more than 16 contracts", async () => {
    const one = await createProtocolAdapterDraft({
      ...baseInput(),
      contracts: [{ contractId: "usdc", label: "USDC", role: "token", address: BASE_SEPOLIA_USDC_ADDRESS }],
    });
    expect(one.kind).toBe("created");
    const many = await createProtocolAdapterDraft({
      ...baseInput(),
      contracts: Array.from({ length: 17 }, (_, i) => ({
        contractId: "c" + i,
        role: "target",
        address: BASE_SEPOLIA_USDC_ADDRESS,
      })),
    });
    expect(many.kind).toBe("refused");
  });

  it("records a per-network address and refuses an unapproved network", async () => {
    const ok = await createProtocolAdapterDraft({
      ...baseInput(),
      contracts: [
        {
          contractId: "usdc",
          label: "USDC",
          role: "token",
          address: BASE_SEPOLIA_USDC_ADDRESS,
          addressesByNetwork: { "eip155:11155111": BASE_SEPOLIA_USDC_ADDRESS },
        },
      ],
    });
    expect(ok.kind).toBe("created");
    if (ok.kind === "created") {
      expect(ok.manifest.addressesByNetwork["eip155:11155111"]?.usdc?.address.toLowerCase()).toBe(BASE_SEPOLIA_USDC_ADDRESS.toLowerCase());
    }
    const blocked = await createProtocolAdapterDraft({
      ...baseInput(),
      contracts: [
        {
          contractId: "usdc",
          role: "token",
          address: BASE_SEPOLIA_USDC_ADDRESS,
          addressesByNetwork: { "eip155:1": BASE_SEPOLIA_USDC_ADDRESS },
        },
      ],
    });
    expect(blocked.kind).toBe("refused");
  });

  it("accepts a factory child rule and refuses a write rule on a discovered child", async () => {
    const child = await createProtocolAdapterDraft({
      ...baseInput(),
      contracts: [
        { contractId: "factory", label: "Factory", role: "factory", address: BASE_SEPOLIA_USDC_ADDRESS },
        { contractId: "pool", label: "Pool", role: "child_pool", discoveryMode: "discovered" },
      ],
      writeRules: [],
      actions: [],
      childRules: [
        {
          childContractId: "pool",
          factoryContractId: "factory",
          lookupFunction: "getPool",
          initCodeHash: "0x" + "11".repeat(32),
          expectedCodeHash: "0x" + "22".repeat(32),
          allowedChildSelectors: [],
          allowDirectWrite: false,
        },
      ],
    });
    expect(child.kind).toBe("created");
    const bad = await createProtocolAdapterDraft({
      ...baseInput(),
      writeRules: [
        {
          contractId: "pool",
          selector: "0xa9059cbb",
          functionName: "transfer",
          maxAmountBaseUnits: "1",
          dailyMaxAmountBaseUnits: "1",
          allowedTokens: [],
        },
      ],
    });
    expect(bad.kind).toBe("refused");
  });
});
