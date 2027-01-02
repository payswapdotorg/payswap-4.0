import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeAndPrecheckEvmNetwork,
  PAYSWAP_CURATED_EVM_TESTNETS,
} from "@zcode/shared/payswap";
import { createPayswapEvmNetworkRegistry } from "../src/payswap/contractAdapter/networkRegistry.js";

const PUBLIC_DNS = async () => [{ address: "1.1.1.1", family: 4 }];
const PRIVATE_DNS = async () => [{ address: "127.0.0.1", family: 4 }];

describe("PaySwap EVM Network Registry & Add-a-network validation", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDir() {
    const dir = mkdtempSync(join(tmpdir(), "payswap-netreg-"));
    tempDirs.push(dir);
    return dir;
  }

  it("blocks known EVM mainnets (Ethereum, Base, Arbitrum, Optimism, Polygon) with a clear message", () => {
    for (const mainnetId of [1, 8453, 42161, 10, 137, "0x1", "eip155:8453"]) {
      const res = normalizeAndPrecheckEvmNetwork({
        chainId: mainnetId,
        chainName: "Mainnet Test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: ["https://mainnet.example.org"],
        testnetConfirmed: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("mainnet_blocked");
        expect(res.message.toLowerCase()).toContain("mainnet");
      }
    }
  });

  it("rejects RPC URLs with embedded credentials or API keys in plain config", () => {
    const res1 = normalizeAndPrecheckEvmNetwork({
      chainId: 421614,
      chainName: "Arbitrum Sepolia",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://user:pass@sepolia-rollup.arbitrum.io/rpc"],
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe("secret_in_rpc_url");

    const res2 = normalizeAndPrecheckEvmNetwork({
      chainId: 421614,
      chainName: "Arbitrum Sepolia",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://rpc.example.org/v2?api_key=supersecret123"],
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe("secret_in_rpc_url");
  });

  it("requires explicit testnet confirmation for unknown (non-curated) EVM chain IDs", () => {
    const unconfirmed = normalizeAndPrecheckEvmNetwork({
      chainId: 7777777,
      chainName: "Custom EVM Devnet",
      nativeCurrency: { name: "Test", symbol: "TST", decimals: 18 },
      rpcUrls: ["https://rpc.custom-devnet.example.org"],
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.code).toBe("testnet_confirmation_required");

    const confirmed = normalizeAndPrecheckEvmNetwork({
      chainId: 7777777,
      chainName: "Custom EVM Devnet",
      nativeCurrency: { name: "Test", symbol: "TST", decimals: 18 },
      rpcUrls: ["https://rpc.custom-devnet.example.org"],
      testnetConfirmed: true,
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.candidate.classification).toBe("unknown");
      expect(confirmed.candidate.feeModel).toBe("unknown");
      expect(confirmed.candidate.custodianWriteSupported).toBe(false);
    }
  });

  it("rejects chainId mismatch when eth_chainId returns a different chain ID", async () => {
    const dir = makeDir();
    const reg = createPayswapEvmNetworkRegistry({
      filePath: join(dir, "evm-networks.json"),
      dnsLookup: PUBLIC_DNS,
      rpcClientFactory: () => ({
        call: async (method) => {
          if (method === "eth_chainId") return "0x14a34"; // 84532 instead of 421614
          return "0x100";
        },
      }),
    });

    const res = await reg.validateCandidate({
      chainId: 421614,
      chainName: "Arbitrum Sepolia",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://sepolia-rollup.arbitrum.io/rpc"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("chain_id_mismatch");
    }
  });

  it("rejects unreachable RPCs and private-IP egress targets", async () => {
    const dir = makeDir();
    const regUnreachable = createPayswapEvmNetworkRegistry({
      filePath: join(dir, "evm-networks-1.json"),
      dnsLookup: PUBLIC_DNS,
      rpcClientFactory: () => ({
        call: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    });

    const res1 = await regUnreachable.validateCandidate({
      chainId: 421614,
      chainName: "Arbitrum Sepolia",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://sepolia-rollup.arbitrum.io/rpc"],
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe("rpc_unreachable");

    const regPrivate = createPayswapEvmNetworkRegistry({
      filePath: join(dir, "evm-networks-2.json"),
      dnsLookup: PRIVATE_DNS,
      rpcClientFactory: () => ({ call: vi.fn() }),
    });
    const res2 = await regPrivate.validateCandidate({
      chainId: 421614,
      chainName: "Arbitrum Sepolia",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://internal.example.org/rpc"],
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe("egress_blocked");
  });

  it("saves a validated curated testnet WITHOUT extending policy, gates policy on explicit approval, flags custodian write block on non-84532, and persists across restarts", async () => {
    const dir = makeDir();
    const filePath = join(dir, "evm-networks.json");
    const mockRpc = () => ({
      call: async (method: string) => {
        if (method === "eth_chainId") return "0x66eee"; // 421614
        if (method === "eth_blockNumber") return "0x12345";
        throw new Error("unexpected");
      },
    });

    const reg = createPayswapEvmNetworkRegistry({
      filePath,
      dnsLookup: PUBLIC_DNS,
      rpcClientFactory: mockRpc,
    });

    // Base Sepolia is built-in
    expect(reg.getNetwork(84532)?.builtIn).toBe(true);
    expect(reg.removeNetwork(84532).ok).toBe(false);

    // Propose seam for N.2 does not save
    const arb = PAYSWAP_CURATED_EVM_TESTNETS.find((c) => c.chainIdNum === 421614)!;
    const proposalRes = await reg.proposeNetworkForApproval({
      chainId: arb.chainIdNum,
      chainName: arb.chainName,
      nativeCurrency: arb.nativeCurrency,
      rpcUrls: arb.rpcUrls,
      blockExplorerUrls: arb.blockExplorerUrls,
    });
    expect(proposalRes.ok).toBe(true);
    expect(reg.getNetwork(421614)).toBeNull();

    // Save validated network -> permissions stay all false
    const saveRes = await reg.saveValidatedNetwork({
      chainId: arb.chainIdNum,
      chainName: arb.chainName,
      nativeCurrency: arb.nativeCurrency,
      rpcUrls: arb.rpcUrls,
      blockExplorerUrls: arb.blockExplorerUrls,
    });
    expect(saveRes.ok).toBe(true);
    if (saveRes.ok) {
      expect(saveRes.network.permissions.rpcApproved).toBe(false);
      expect(saveRes.network.permissions.allowReads).toBe(false);
      expect(saveRes.network.permissions.allowContractWrites).toBe(false);
      expect(saveRes.network.custodianWriteSupported).toBe(false);
    }

    // Approval without explicit confirmation is refused
    const unapproved = reg.approveNetworkPolicy({
      chainIdNum: 421614,
      allowReads: true,
      explicitApprovalConfirmed: false,
    });
    expect(unapproved.ok).toBe(false);

    // Writes on non-84532 are blocked by custodian helper notice
    const writeBlocked = reg.approveNetworkPolicy({
      chainIdNum: 421614,
      allowReads: true,
      allowContractWrites: true,
      explicitApprovalConfirmed: true,
    });
    expect(writeBlocked.ok).toBe(false);
    if (!writeBlocked.ok) {
      expect(writeBlocked.code).toBe("custodian_helper_write_blocked");
    }

    // Explicit approval for reads succeeds and includes custodian write-blocked notice
    const readApproved = reg.approveNetworkPolicy({
      chainIdNum: 421614,
      allowReads: true,
      explicitApprovalConfirmed: true,
    });
    expect(readApproved.ok).toBe(true);
    if (readApproved.ok) {
      expect(readApproved.network.permissions.allowReads).toBe(true);
      expect(readApproved.network.permissions.approvalDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(readApproved.notice).toContain("eip155:84532");
    }

    // Survives restart
    const reloaded = createPayswapEvmNetworkRegistry({ filePath, dnsLookup: PUBLIC_DNS, rpcClientFactory: mockRpc });
    expect(reloaded.getNetwork(421614)?.permissions.allowReads).toBe(true);

    // Changing RPC resets approval and requires re-approval
    const rpcUpdated = await reloaded.updateNetworkRpc({
      chainIdNum: 421614,
      rpcUrls: ["https://arbitrum-sepolia.publicnode.com"],
    });
    expect(rpcUpdated.ok).toBe(true);
    if (rpcUpdated.ok) {
      expect(rpcUpdated.reapprovalRequired).toBe(true);
      expect(rpcUpdated.network.permissions.rpcApproved).toBe(false);
      expect(rpcUpdated.network.permissions.allowReads).toBe(false);
    }

    // Disable & remove non-default network
    expect(reloaded.setNetworkEnabled(421614, false).ok).toBe(true);
    expect(reloaded.removeNetwork(421614).ok).toBe(true);
    expect(reloaded.getNetwork(421614)).toBeNull();
  });

  it("Program.cs custodian helper keeps Base Sepolia (84532) default and blocks mainnets unconditionally", () => {
    const progCs = readFileSync(
      join(process.cwd(), "apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs"),
      "utf8",
    );
    expect(progCs).toContain("IsAllowedPrivyTestnetRpcBody");
    expect(progCs).toContain("permitted-testnets.signed.json");
    expect(progCs).toContain("BlockedMainnetChainIds");
    expect(progCs).toContain("new HashSet<int> { 84532 }");
  });
});
