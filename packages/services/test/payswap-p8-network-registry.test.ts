import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeAndPrecheckEvmNetwork,
  PAYSWAP_CURATED_EVM_TESTNETS,
} from "@zcode/shared/payswap";
import { createJsonRpcContractClient } from "../src/payswap/contractAdapter/abiFetcher.js";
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
    for (const mainnetId of [1, 130, 480, 8453, 42161, 10, 137, 80094, 7777777, "0x1", "eip155:8453"]) {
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

  it("requires BOTH verifiable testnet evidence and explicit confirmation for unknown EVM chain IDs", () => {
    // Unlisted chain WITHOUT testnet evidence MUST fail even when testnetConfirmed is ticked
    const noEvidence = normalizeAndPrecheckEvmNetwork({
      chainId: 999888777,
      chainName: "My Custom Mainnet",
      nativeCurrency: { name: "Coin", symbol: "COIN", decimals: 18 },
      rpcUrls: ["https://rpc.example.org"],
      testnetConfirmed: true,
    });
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.code).toBe("testnet_confirmation_required");

    // Unlisted chain WITH testnet evidence still requires explicit confirmation
    const unconfirmed = normalizeAndPrecheckEvmNetwork({
      chainId: 999888777,
      chainName: "Custom EVM Devnet",
      nativeCurrency: { name: "Test", symbol: "TST", decimals: 18 },
      rpcUrls: ["https://rpc.custom-devnet.example.org"],
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.code).toBe("testnet_confirmation_required");

    const confirmed = normalizeAndPrecheckEvmNetwork({
      chainId: 999888777,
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

  it("re-validates evm-networks.json on load and strips tampered/unsigned approvalDigest permissions", async () => {
    const dir = makeDir();
    const filePath = join(dir, "evm-networks.json");
    const reg = createPayswapEvmNetworkRegistry({
      filePath,
      dnsLookup: PUBLIC_DNS,
      rpcClientFactory: () => ({
        async call(method) {
          if (method === "eth_chainId") return "0xaa36a7"; // Ethereum Sepolia 11155111
          if (method === "eth_blockNumber") return "0x10";
          return "0x0";
        },
      }),
    });
    const saved = await reg.saveValidatedNetwork({
      chainId: 11155111,
      chainName: "Ethereum Sepolia",
      nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: ["https://rpc.sepolia.org"],
    });
    expect(saved.ok).toBe(true);

    // Tamper on disk: inject Ethereum Mainnet (1) AND forge allowReads=true with an unsigned digest on Sepolia
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      schemaVersion: 1;
      networks: Array<Record<string, unknown>>;
    };
    for (const n of raw.networks) {
      if (n.chainIdNum === 11155111) {
        n.permissions = {
          rpcApproved: true,
          allowReads: true,
          allowContractWrites: false,
          allowWalletWrites: false,
          approvalDigest: "0".repeat(64),
        };
      }
    }
    raw.networks.push({
      ...raw.networks[0],
      chainIdNum: 1,
      caip2: "eip155:1",
      chainName: "Ethereum Mainnet",
      builtIn: false,
    });
    writeFileSync(filePath, JSON.stringify(raw, null, 2), "utf8");

    // Never write a plaintext .key file beside evm-networks.json
    expect(() => readFileSync(`${filePath}.key`, "utf8")).toThrow();

    // Tamper built-in Base Sepolia (84532) permissions on disk too — Base Sepolia must NOT skip HMAC verification
    const tamperedBase = JSON.parse(readFileSync(filePath, "utf8")) as {
      schemaVersion: 1;
      networks: Array<Record<string, unknown>>;
    };
    for (const n of tamperedBase.networks) {
      if (n.chainIdNum === 84532) {
        n.permissions = {
          rpcApproved: true,
          allowReads: true,
          allowContractWrites: true,
          allowWalletWrites: true,
          approvalDigest: "f".repeat(64),
        };
      }
    }
    writeFileSync(filePath, JSON.stringify(tamperedBase, null, 2), "utf8");

    const reloaded = createPayswapEvmNetworkRegistry({ filePath, dnsLookup: PUBLIC_DNS });
    expect(reloaded.getNetworkByCaip2("eip155:1")).toBeNull();
    const sepolia = reloaded.getNetworkByCaip2("eip155:11155111");
    expect(sepolia).not.toBeNull();
    expect(sepolia!.permissions.allowReads).toBe(false);
    expect(sepolia!.permissions.rpcApproved).toBe(false);
    const baseSepolia = reloaded.getNetworkByCaip2("eip155:84532");
    expect(baseSepolia!.permissions.allowContractWrites).toBe(false);
    expect(baseSepolia!.permissions.allowReads).toBe(false);

    // When OS secure storage key provider returns null, approveNetworkPolicy fails closed
    const noKeyReg = createPayswapEvmNetworkRegistry({
      filePath,
      approvalKeyProvider: () => null,
      dnsLookup: PUBLIC_DNS,
    });
    const denied = noKeyReg.approveNetworkPolicy({
      chainIdNum: 11155111,
      allowReads: true,
      explicitApprovalConfirmed: true,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("secure_storage_unavailable");
  });

  it("createJsonRpcContractClient rechecks DNS egress at use time and blocks loopback/private IPs", async () => {
    let fetchCalled = false;
    const client = createJsonRpcContractClient("https://rpc.sepolia.example.org", {
      dnsLookup: PRIVATE_DNS,
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error("should not reach fetch");
      }) as typeof fetch,
    });
    await expect(client.call("eth_chainId", [])).rejects.toThrow(/non-public IP/i);
    expect(fetchCalled).toBe(false);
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

    const testKey = Buffer.alloc(32, 0x42);
    const reg = createPayswapEvmNetworkRegistry({
      filePath,
      approvalKey: testKey,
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

    // Survives restart (with same host-bound key)
    const reloaded = createPayswapEvmNetworkRegistry({ filePath, approvalKey: testKey, dnsLookup: PUBLIC_DNS, rpcClientFactory: mockRpc });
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


});
