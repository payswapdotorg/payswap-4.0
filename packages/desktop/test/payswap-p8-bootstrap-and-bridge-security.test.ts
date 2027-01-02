import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { encodeFunctionResult } from "viem";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  webContents: { getAllWebContents: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (s: string) => Buffer.from("ENC:" + s, "utf8"),
    decryptString: (b: Buffer) => {
      const txt = b.toString("utf8");
      if (!txt.startsWith("ENC:")) throw new Error("decrypt failed");
      return txt.slice(4);
    },
  },
}));

import {
  sanitizeZCodeRuntimeEnv,
  shouldCaptureZCodeToolEnvPassthroughKey,
  shouldSanitizeZCodeRuntimeEnvKey,
} from "@zcode/shared";
import {
  canonicalizePayswapAdapterBinding,
  computeAbiDigest,
  PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  type PayswapAdapterBindingV2,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, customPspDefinition, customPspSeed } from "@zcode/shared/payswap-provider-draft";
import { setDataBaseDir } from "@zcode/services/node";
import {
  createPayswapReleaseFixture,
  RELEASE_FIXTURE_EXPIRES_AT,
} from "../../services/test/helpers/payswapReleaseFixture.js";
import { installDesktopPayswapConnections } from "../src/main/payswap/desktopPayswapBootstrap.js";
import {
  createPayswapNetworkRegistryKeyProvider,
  PAYSWAP_NETWORK_REGISTRY_KEY_FILE_NAME,
} from "../src/main/payswap/networkRegistryKeyStore.js";

const dirs: string[] = [];
const prevFlag = process.env.PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI;

afterEach(() => {
  if (prevFlag === undefined) delete process.env.PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI;
  else process.env.PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI = prevFlag;
  delete process.env[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY];
  delete process.env[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY];
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "payswap-bootstrap-sec-"));
  dirs.push(dir);
  return dir;
}

describe("PaySwap P8 — Real Desktop Bootstrap Wiring, Bridge Token Isolation & safeStorage HMAC", () => {
  it("Blocker 1 + Major 2: real installDesktopPayswapConnections resolves signed bindings via installedReleases.resolve (no adapterCatalogue.contractBindings) and isolates bridge token from process.env", async () => {
    const dataRoot = makeTempDir();
    setDataBaseDir(dataRoot);
    process.env.PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI = "1";

    const signer = createPayswapReleaseFixture();
    const providerId = "community.base-sepolia-usdc-real";
    const usdcAbi = PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc!;
    const usdcDigest = computeAbiDigest(usdcAbi);

    const caip19 = `eip155:84532/erc20:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}`;
    const binding: PayswapAdapterBindingV2 = {
      schemaVersion: 2,
      providerId,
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
            label: "USDC",
            address: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
            proxyKind: "eip-1967",
            abiDigest: usdcDigest,
            abiVerified: true,
            abiSource: "sourcify",
            readSelectors: ["0x70a08231"],
            eventTopics: [],
            alertEventTopics: [],
            allowedWriteSelectors: [],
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
      },
    };
    const bindingBytes = canonicalizePayswapAdapterBinding(binding);
    const def = customPspDefinition({
      ...customPspSeed("https://sepolia.base.org"),
      providerId,
      version: "1.0.0",
      apiOrigin: "https://sepolia.base.org",
      checkoutOrigin: "https://sepolia.base.org",
    });
    const signedBundle = signer.bundle({
      definition: encodeProviderDraft(def),
      binding: bindingBytes,
      policyOverrides: {
        providerId,
        publisher: def.publisher,
        version: def.version,
        mode: "sandbox",
        revision: 1,
        issuedAt: "2026-12-30T00:00:00.000Z",
        expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
        regions: ["US"],
        limits: { maxAmountMinor: "10000" },
        scopes: ["payments.read"],
        operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v1" }],
      },
    });

    const installation = installDesktopPayswapConnections({
      getMainWindowFrameUrl: () => "http://localhost:5173/index.html",
      adapterCatalogue: {
        bindings: [],
        trustAnchors: [signer.anchor],
        // NOTE: NO contractBindings supplied — real production shape!
      },
      chainRpcClientFactory: () => ({
        async call(method) {
          if (method === "eth_call") {
            return encodeFunctionResult({
              abi: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc!,
              functionName: "balanceOf",
              result: 42_000_000n,
            });
          }
          throw new Error(`unexpected rpc method ${method}`);
        },
      }),
    });

    try {
      // Major 2: bridge startup is awaitable and NEVER written to desktop process.env
      const bridgeCreds = await installation.waitForChainToolsBridgeReady();
      expect(bridgeCreds).not.toBeNull();
      expect(bridgeCreds!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chain-tool$/);
      expect(bridgeCreds!.token.length).toBeGreaterThanOrEqual(32);
      expect(process.env[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
      expect(process.env[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();

      const targetedEnv = installation.getChainToolsBridgeEnv();
      expect(targetedEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBe(bridgeCreds!.url);
      expect(targetedEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBe(bridgeCreds!.token);

      // Before install: contract_read MUST fail closed with contract_binding_not_installed
      const beforeInstall = await installation.chainRuntime.dispatchTool({
        tool: "contract_read",
        providerId,
        intent: {
          contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "balanceOf",
          args: ["0x1111111111111111111111111111111111111111"],
        },
      });
      expect(beforeInstall.ok).toBe(false);
      if (!beforeInstall.ok) expect(beforeInstall.code).toBe("contract_bundle_not_installed");

      // Install the signed bundle into the REAL durable installedReleases store
      const installRes = installation.runtime.durableState.installedReleases.install(signedBundle);
      expect(installRes.kind, JSON.stringify(installRes)).toBe("installed");

      // Installed release also powers protocol tools through the real desktop bootstrap.
      const protocolRead = {
        tool: "protocol_read" as const,
        protocolId: providerId,
        contractId: "target",
        functionName: "balanceOf",
        args: ["0x1111111111111111111111111111111111111111"],
      };
      const installedProtocolRead = await installation.chainRuntime.dispatchTool(protocolRead);
      expect(installedProtocolRead.ok, JSON.stringify(installedProtocolRead)).toBe(true);
      if (installedProtocolRead.ok && installedProtocolRead.tool === "protocol_read") {
        expect(installedProtocolRead.decodedResult).toBe("42000000");
      }
      expect((await installation.chainRuntime.dispatchTool({ tool: "protocol_describe", protocolId: providerId })).ok).toBe(true);
      expect(installation.runtime.durableState.installedReleases.pause(providerId).kind).toBe("changed");
      expect(await installation.chainRuntime.dispatchTool(protocolRead)).toMatchObject({ ok: false, code: "protocol_not_enabled" });
      expect(installation.runtime.durableState.installedReleases.resume(providerId).kind).toBe("changed");

      // Other (a): Positive end-to-end contract_read (balanceOf) through real installDesktopPayswapConnections + mocked RPC
      const posRes = await installation.chainRuntime.dispatchTool({
        tool: "contract_read",
        providerId,
        intent: {
          contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "balanceOf",
          args: ["0x1111111111111111111111111111111111111111"],
        },
      });
      expect(posRes.ok, JSON.stringify(posRes)).toBe(true);
      if (posRes.ok && posRes.tool === "contract_read") {
        expect(posRes.decoded).toBe("42000000");
      }

      // Now contract_read resolves the signed binding directly from current.release.binding
      // (it will proceed past binding & ABI digest verification; if offline/RPC fails, the error is NOT contract_binding_not_installed or abi_digest_mismatch)
      const afterInstall = await installation.chainRuntime.dispatchTool({
        tool: "contract_read",
        providerId,
        intent: {
          contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "transfer", // disallowed selector proves the real signed binding was parsed & enforced!
          args: ["0x2222222222222222222222222222222222222222", "100"],
        },
      });
      expect(afterInstall.ok).toBe(false);
      if (!afterInstall.ok) {
        expect(afterInstall.code).not.toBe("contract_bundle_not_installed");
        expect(afterInstall.code).not.toBe("abi_not_found");
        expect(afterInstall.code).not.toBe("abi_digest_mismatch");
      }

      // Negative probe: revoking the release causes binding lookup to fail closed again
      const revoked = installation.runtime.durableState.installedReleases.revoke(providerId);
      expect(revoked.kind).toBe("changed");
      expect(await installation.chainRuntime.dispatchTool(protocolRead)).toMatchObject({ ok: false, code: "protocol_revoked" });
      expect(await installation.chainRuntime.dispatchTool({ tool: "protocol_describe", protocolId: providerId })).toMatchObject({
        ok: false,
        code: "protocol_revoked",
      });
      expect(await installation.chainRuntime.dispatchTool({ tool: "protocol_describe" })).toMatchObject({ ok: true, protocols: [] });
      const afterRevoke = await installation.chainRuntime.dispatchTool({
        tool: "contract_read",
        providerId,
        intent: {
          contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
          functionName: "balanceOf",
          args: ["0x1111111111111111111111111111111111111111"],
        },
      });
      expect(afterRevoke.ok).toBe(false);
      if (!afterRevoke.ok) expect(afterRevoke.code).toBe("contract_bundle_not_installed");
    } finally {
      installation.registration.unregister();
      installation.runtime.dispose();
    }
  });

  it("Major 2: runtimeEnv strips PAYSWAP_CHAIN_TOOLS_BRIDGE_{URL,TOKEN} from all child envs and blocks tool-env passthrough", () => {
    const leakedEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      [PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]: "http://127.0.0.1:44444/chain-tool",
      [PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]: "a".repeat(64),
    };
    const sanitized = sanitizeZCodeRuntimeEnv(leakedEnv);
    expect(sanitized[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
    expect(sanitized[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();
    expect(shouldSanitizeZCodeRuntimeEnvKey(PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY)).toBe(true);
    expect(shouldSanitizeZCodeRuntimeEnvKey(PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY)).toBe(true);
    expect(shouldCaptureZCodeToolEnvPassthroughKey(PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY)).toBe(false);
    expect(shouldCaptureZCodeToolEnvPassthroughKey(PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY)).toBe(false);
  });

  it("Low: networkRegistryKeyStore wraps HMAC key with Electron safeStorage (no plaintext on disk) and fails closed when unavailable", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, PAYSWAP_NETWORK_REGISTRY_KEY_FILE_NAME);
    const provider = createPayswapNetworkRegistryKeyProvider({
      safeStorage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptString: (s) => Buffer.from("SAFE_WRAPPED:" + s, "utf8"),
        decryptString: (b) => b.toString("utf8").replace(/^SAFE_WRAPPED:/, ""),
      },
      platform: "win32",
      resolveKeyStorePath: () => keyPath,
    });

    const key1 = provider();
    expect(key1).not.toBeNull();
    expect(key1!.length).toBe(32);
    expect(existsSync(keyPath)).toBe(true);
    const diskBytes = readFileSync(keyPath, "utf8");
    expect(diskBytes.startsWith("SAFE_WRAPPED:")).toBe(true);
    expect(diskBytes).not.toBe(key1!.toString("hex"));

    // Fails closed when safeStorage is unavailable
    const unavailable = createPayswapNetworkRegistryKeyProvider({
      safeStorage: {
        isEncryptionAvailable: () => false,
        getSelectedStorageBackend: () => "basic_text",
        encryptString: () => Buffer.alloc(0),
        decryptString: () => "",
      },
      platform: "win32",
      resolveKeyStorePath: () => join(dir, "unused-key"),
    });
    expect(unavailable()).toBeNull();
    expect(existsSync(join(dir, "unused-key"))).toBe(false);
  });
});
