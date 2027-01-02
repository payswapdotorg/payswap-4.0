import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
  type PayswapContractAdapterDraftResponse,
} from "@zcode/shared/payswap";
import { installContractAdapterDraftIpc } from "../src/main/payswap/contractAdapterDraftIpc.js";
import { prepare } from "../../../scripts/payswap/sandbox-package.mjs";

const TRUSTED_URL = "http://localhost:5173/index.html";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const QUOTER = "0xC5290058841028F1614F3A6F0F5816cAd0df5E27";

const ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
];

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
  return { sender: { id: 1, getURL: () => url, mainFrame: frame }, senderFrame: frame };
}

function install(enabled: boolean) {
  const ipcMain = makeFakeIpcMain();
  installContractAdapterDraftIpc({
    ipcMain: ipcMain as never,
    getMainWindowFrameUrl: () => TRUSTED_URL,
    isEnabled: () => enabled,
    createRpcClient: () => ({
      async call(method: string) {
        if (method === "eth_getCode") return "0x60016000";
        return "0x" + "0".repeat(64);
      },
    }),
    createHttpClient: () => ({
      async getJson() {
        return { status: 200, body: { match: "match", abi: ABI, compilation: { name: "Token" } } };
      },
    }),
  });
  return ipcMain.handlers.get(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL)!;
}

const bundle = {
  kind: "protocolExportDraft",
  chainId: "eip155:84532",
  providerId: "community.protocol-bundle",
  publisher: "community",
  version: "1.0.0",
  protocolId: "demo-protocol",
  protocolName: "Demo protocol",
  protocolVersionLabel: "v1",
  contracts: [
    { contractId: "usdc", label: "USDC", role: "token", address: USDC },
    { contractId: "quoter", label: "Quoter", role: "quoter", address: QUOTER },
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
      steps: [{ stepId: "transfer", contractId: "usdc", functionName: "transfer", selector: "0xa9059cbb", kind: "write", description: "Transfer" }],
    },
  ],
};

describe("protocol bundle creator IPC", () => {
  it("keeps protocol authoring behind PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI", async () => {
    const handler = install(false);
    const res = await handler(makeEvent(), bundle);
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") expect(res.code).toBe("disabled");
  });

  it("exports an unsigned multi-contract protocol draft and the review path accepts it", async () => {
    const handler = install(true);
    const inspected = await handler(makeEvent(), { kind: "protocolInspectContract", chainId: "eip155:84532", contractAddress: USDC });
    expect(inspected.kind).toBe("inspected");

    const exported = await handler(makeEvent(), bundle);
    expect(exported.kind).toBe("exported");
    if (exported.kind !== "exported") return;
    expect(exported.filename).toBe("community.protocol-bundle.protocol-draft.review.json");
    expect(exported.contractCount).toBe(2);
    const parsed = JSON.parse(exported.draftJson) as {
      unsigned: boolean;
      requiresReviewerSignature: boolean;
      binding: { contract: { protocolManifest?: { contracts: unknown[] }; contracts: unknown[] } };
    };
    expect(parsed.unsigned).toBe(true);
    expect(parsed.requiresReviewerSignature).toBe(true);
    expect(parsed.binding.contract.protocolManifest?.contracts).toHaveLength(2);

    const dir = mkdtempSync(join(tmpdir(), "payswap-protocol-review-"));
    try {
      const exportPath = join(dir, "draft.json");
      const termsPath = join(dir, "terms.json");
      writeFileSync(exportPath, exported.draftJson);
      writeFileSync(termsPath, JSON.stringify({
        revision: 1,
        issuedAt: "2027-01-01T00:00:00.000Z",
        expiresAt: "2027-02-01T00:00:00.000Z",
        publisherKey: "A".repeat(43) + "=",
        maxAmountMinor: "1000",
      }));
      const out = join(dir, "prepared");
      const prepared = prepare(exportPath, termsPath, out) as { bindingDigest: string };
      expect(prepared.bindingDigest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still exports a single-contract draft without a protocol manifest", async () => {
    const handler = install(true);
    const exported = await handler(makeEvent(), {
      kind: "exportDraft",
      chainId: "eip155:84532",
      contractAddress: USDC,
      providerId: "community.usdc-sepolia",
      publisher: "community",
      version: "1.0.0",
      enabledWrites: [],
    });
    expect(exported.kind).toBe("exported");
    if (exported.kind !== "exported") return;
    const parsed = JSON.parse(exported.draftJson) as { binding: { contract: { protocolManifest?: unknown; contracts: unknown[] } } };
    expect(parsed.binding.contract.protocolManifest).toBeUndefined();
    expect(parsed.binding.contract.contracts).toHaveLength(1);
  });

  it("refuses a protocol bundle with 17 contracts", async () => {
    const handler = install(true);
    const res = await handler(makeEvent(), {
      ...bundle,
      contracts: Array.from({ length: 17 }, (_, i) => ({ contractId: "c" + i, role: "target", address: USDC })),
    });
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") expect(res.code).toBe("invalid_protocol_manifest");
  });
});
