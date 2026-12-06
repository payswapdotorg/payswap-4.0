/**
 * PaySwap P6 wave W2 —— 协议宿主 verifyInbound / admitVerifiedIntentDraft 在
 * **真实 desktop main 受监督运行时**里的装配证明（accountRuntimeWiring 法则 6 +
 * shared CONTRACT「P6 wave V1/V2」；法级行为住 services 电池，本套件只证明
 * 「生产装配出来的就是它，且生产缺省 fail-closed」）。
 *
 * 被钉住的法则：
 * 1. **生产缺省 fail-closed**：装配不传信任上下文 → 真实装配的 verifyInbound 对
 *    x402 答 `unable-to-verify / network_not_in_trust_context`；受控意图映射门
 *    对未验证结局答 `inbound_not_verified`。
 * 2. **操作员 provision 后真实验证经真实装配**：`protocolTrustContext` 装配面
 *    （bootstrap 同名转发）→ 真实 EIP-3009 签名在真实监督运行时里 verified；
 *    两面孔单次身份互斥（verified 后 handleInbound 答 consumed）。
 * 3. **重放状态活过账户运行时重建**（法则 6）：键可用性变化重建账户运行时，
 *    协议宿主同一实例 —— verified 授权的 replay 状态在重建后仍被拒绝。
 * 4. **协议面零 provider IO / 零键仓读取**（P3 法则延续到 P6 验证面）。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { IpcMain } from "electron";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { setDataBaseDir, createPayswapProtocolTrustContext, x402Eip712Digest } from "@zcode/services/node";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  canonicalJsonStringify,
} from "@zcode/shared/payswap";
import {
  installDesktopPayswapConnections,
} from "../src/main/payswap/index.js";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
  webContents: { fromId: () => undefined },
}));

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w1";
const NOW_ISO = "2026-11-22T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const createdDirs: string[] = [];
const createdInstallations: Array<ReturnType<typeof installDesktopPayswapConnections>> = [];

afterAll(async () => {
  // P8 wave E：admission 现经真实 durable 装配消费 —— 先 dispose 受监督运行时关闭
  // durable store（Windows 文件锁），再清理临时目录（否则 rm EBUSY）。
  for (const installation of createdInstallations.splice(0)) {
    try {
      installation.runtime.dispose();
    } catch {
      // 清理尽力而为。
    }
  }
  for (const dir of createdDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** 测试专用确定性 secp256k1 钥匙（仅测试）。 */
const PAYER_PRIVATE_KEY = new Uint8Array(32).fill(0x42);
const PAYER_PUB = secp256k1.getPublicKey(PAYER_PRIVATE_KEY, false);
const PAYER_ADDRESS =
  "0x" + Buffer.from(keccak_256(PAYER_PUB.slice(1))).toString("hex").slice(24);

const REQUIREMENTS = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};

const PAYMENT_REQUIRED = {
  x402Version: 2,
  resource: { url: "https://api.example.com/premium-data", description: "Access to premium market data" },
  accepts: [REQUIREMENTS],
  extensions: {},
};

function authorizationFor(overrides: Record<string, unknown> = {}) {
  return {
    from: PAYER_ADDRESS,
    to: REQUIREMENTS.payTo,
    value: "10000",
    validAfter: String(Math.floor(NOW_MS / 1000) - 60),
    validBefore: String(Math.floor(NOW_MS / 1000) + 3600),
    nonce: "0x" + "f374".repeat(16),
    ...overrides,
  };
}

function signedX402Payment(authorization = authorizationFor()) {
  const digest = x402Eip712Digest(REQUIREMENTS, authorization);
  const signature = secp256k1.sign(digest, PAYER_PRIVATE_KEY, { extraEntropy: undefined });
  return {
    protocolId: "x402" as const,
    message: {
      x402Kind: "payment-payload" as const,
      payload: {
        x402Version: 2,
        accepted: REQUIREMENTS,
        payload: {
          signature: "0x" + signature.toCompactHex() + (signature.recovery === 0 ? "1b" : "1c"),
          authorization,
        },
        extensions: {},
      },
    },
  };
}

function zeroCallApiClient(): ApiClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request(input: string | URL, _init?: ApiRequestInit): Promise<Response> {
      calls.push(String(input));
      throw new Error("unexpected transport call");
    },
  };
}

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

async function assembleConnections(options?: {
  provisionTrust?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-verify-wiring-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const ipcMain = {
    handle: () => {},
    removeHandler: () => {},
  } as unknown as Pick<IpcMain, "handle" | "removeHandler">;
  const apiClient = zeroCallApiClient();
  const clock = { iso: NOW_ISO };
  const keyStoreReads: string[] = [];
  const installation = installDesktopPayswapConnections({
    getMainWindowFrameUrl: () => TRUSTED_URL,
    ipcMain,
    platform: "linux",
    safeStorage: safeStorageDouble(),
    keyStoreDependencies: {
      resolveKeyStorePath: () => join(dir, "payswap-psp-safe-storage-key"),
      readFile: async (path) => {
        keyStoreReads.push(path);
        try {
          return await readFile(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      },
      writeFile: async (path, data) => {
        await writeFile(path, data, { mode: 0o600 });
      },
    },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient,
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
      now: () => clock.iso,
    },
    // P6 wave V2：操作员 provision 面（本电池 (b) 臂显式 provision x402 网络）。
    ...(options?.provisionTrust
      ? {
          protocolTrustContext: createPayswapProtocolTrustContext({
            x402: { networks: ["eip155:84532"] },
          }),
        }
      : {}),
  });
  createdInstallations.push(installation);
  return { installation, apiClient, clock, keyStoreReads, dir };
}

describe("payswap desktop protocol verifyInbound wiring (P6 wave W2) — the supervised assembly", () => {
  it("production default is fail-closed: verifyInbound through the real assembly answers unable-to-verify, and the mapping gate refuses the unverified outcome", async () => {
    const { installation } = await assembleConnections();
    const host = installation.runtime.protocolRuntime.protocolHost;
    await host.issueX402PaymentRequired({ wirePaymentRequired: PAYMENT_REQUIRED });

    const outcome = await host.verifyInbound(signedX402Payment());
    expect(outcome.kind, JSON.stringify(outcome)).toBe("unable-to-verify");
    if (outcome.kind !== "unable-to-verify") return;
    expect(outcome.reasonCode).toBe("network_not_in_trust_context");

    const admission = host.admitVerifiedIntentDraft({
      outcome,
      draft: {
        description: "pay from a protocol message",
        kind: "send",
        amount: "100.00",
        currency: "USD",
        senderConnectionId: "stripe:conn-1",
        recipientId: "merchant-1",
        purpose: { code: "supplier_payment" },
      },
    });
    expect(admission).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });
    // 未验证结局未消费任何重放状态：同载荷再验证仍同答（不是 replayed）。
    const second = await host.verifyInbound(signedX402Payment());
    expect(second).toMatchObject({ kind: "unable-to-verify", reasonCode: "network_not_in_trust_context" });
  });

  it("with a provisioned trust context the real EIP-3009 signature verifies through the real assembly; the two faces share one single-use identity; the gate admits the verified outcome", async () => {
    const { installation, apiClient, keyStoreReads } = await assembleConnections({ provisionTrust: true });
    const host = installation.runtime.protocolRuntime.protocolHost;
    await host.issueX402PaymentRequired({ wirePaymentRequired: PAYMENT_REQUIRED });

    const payment = signedX402Payment();
    const verified = await host.verifyInbound(payment);
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;
    expect(verified.subject).toEqual({ kind: "x402-payer", address: PAYER_ADDRESS.toLowerCase() });

    // 两面孔共享单次身份：verified 后 P3 会话面拒绝（consumed）。
    const session = await host.handleInbound(payment);
    expect(session.kind).toBe("refused");
    if (session.kind === "refused") expect(session.refusal.code).toBe("protocol_challenge_consumed");

    // 受控意图映射门：真验证结局 → admitted（draft 原样；wave V3 —— 实质字段与
    // 认证材料一致，非自由发明）。
    const draft = {
      description: "pay the verified x402 authorization exactly as authenticated",
      kind: "send",
      amount: "10000",
      currency: "USD",
      recipient: REQUIREMENTS.payTo,
      senderConnectionId: "stripe:conn-1",
      recipientId: "merchant-1",
      purpose: { code: "supplier_payment" as const },
    };
    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft });
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind === "admitted") {
      expect(admitted.protocolId).toBe("x402");
      expect(admitted.draft).toEqual(draft);
    }

    // 协议面零 transport 调用、零键仓读取。
    expect(apiClient.calls).toEqual([]);
    expect(keyStoreReads).toEqual([]);
  });

  it("verified replay state survives an account-runtime rebuild (protocol host is assembled exactly once — wave V1 law through the real assembly)", async () => {
    const { installation } = await assembleConnections({ provisionTrust: true });
    const runtime = installation.runtime;
    const host = runtime.protocolRuntime.protocolHost;
    await host.issueX402PaymentRequired({ wirePaymentRequired: PAYMENT_REQUIRED });
    const payment = signedX402Payment();
    expect((await host.verifyInbound(payment)).kind).toBe("verified");

    // 键可用性变化重建账户运行时（首次装配）。
    const before = runtime.runtimeRebuilds;
    await runtime.getRuntime();
    expect(runtime.runtimeRebuilds).toBeGreaterThanOrEqual(before + 1);

    // 协议宿主同一实例；verified 的授权重放仍拒绝（注册表未被重建重置）。
    expect(runtime.protocolRuntime.protocolHost).toBe(host);
    const replay = await host.verifyInbound(payment);
    expect(replay).toMatchObject({ kind: "replayed", reasonCode: "credential_already_consumed" });
  });
});

void canonicalJsonStringify;
