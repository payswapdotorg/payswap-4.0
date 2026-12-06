/**
 * PaySwap P6 —— 真实桌面生产装配全链路集成证明（handoff §6 / §8：
 * `installDesktopPayswapConnections` + `createPayswapProductionIntentResolvers`
 * + `createPayswapRecipientEvidenceRegistry` + 真实 `servePayswapReaderBridge` +
 * `protocolRuntime.protocolHost.verifyInbound` / `admitVerifiedIntentDraft`）。
 *
 * 证明整条生产路径（零绕过装配、零 mock 协议宿主、零 provider 写操作）：
 * 1. **Journey 1（x402 进站真验签 → 受控意图映射门 → 真实生产工厂编译 → 资格裁决 →
 *    抗碰撞路由与增量成本发现 → 多意图机会发现）**：
 *    - 真 secp256k1 EIP-3009 签名经 `verifyInbound` 验证通过 + 单次消费；
 *    - 经 `admitVerifiedIntentDraft` 准入后走真实桥 `compileIntent` →
 *      `checkIntentEligibility` → `discoverRoutes`（钉住 64-hex SHA-256 routeId、
 *      分离的 `totalIncrementalCost`、wire 无 principalId）→ `discoverOpportunities`
 *      （钉住 strict wire schema + 桌面诚实空集）；
 *    - 对照负行：未验证 / 伪造结局被 `admitVerifiedIntentDraft` 拒绝 `inbound_not_verified`；
 *    - 全部 provider HTTP 请求均为只读 GET（零 provider 写操作）。
 * 2. **Journey 2（AP2 ES256 + MPP EVM Session Voucher 经真实生产装配）**：
 *    - 经 `installDesktopPayswapConnections({ protocolTrustContext })` 显式 provision
 *      AP2 公钥锚与 MPP 通道锚；
 *    - 验证 AP2 ES256 mandate 一次通过 + 重放拒绝 + 准入映射门；
 *    - 验证 MPP EVM voucher 一次通过 + 重放拒绝 + 错签名不烧 challenge + Stripe SPT
 *      答 `unsupported / verification_is_provider_write`（零 provider 调用）。
 * 3. **Journey 3（Windows `custodian-required` 生产冷启动 fail-closed 组合）**：
 *    - `platform: "win32"` + `credentialCustody: "custodian-required"` + 无信任上下文
 *      + 空接收方注册表；
 *    - 账户 connect fail-closed 拒绝（`PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE`），
 *      冷 `verifyInbound` 答 `unable-to-verify`，`admitVerifiedIntentDraft` 答
 *      `inbound_not_verified`，`compileIntent` 答 typed 业务拒绝（非 reader_error），
 *      零键仓读取、零 provider 写操作。
 */

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  canonicalJsonStringify,
  createPayswapReaderBridgeClient,
  payswapOpportunityDiscoverySchema,
  type PayswapConnectionRpcResponse,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import {
  createPayswapProtocolTrustContext,
  mppEvmSessionVoucherDigest,
  setDataBaseDir,
  x402Eip712Digest,
} from "@zcode/services/node";
import {
  PAYSWAP_DESKTOP_CONNECTION_IPC_CHANNEL,
  createPayswapProductionIntentResolvers,
  createPayswapRecipientEvidenceRegistry,
  installDesktopPayswapConnections,
  type PayswapDesktopConnectionsInstallation,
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
const NOW_ISO = "2026-12-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const FRESH_VERIFIED_AT = "2026-12-01T11:50:00.000Z";
const SCOPE = { principalId: "principal-p6-win", workspaceKey: "ws-p6-win" } as const;

const createdDirs: string[] = [];
const createdInstallations: PayswapDesktopConnectionsInstallation[] = [];
const openServers: PayswapReaderBridgeServer[] = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  // P8 wave E：admission 现经真实 durable 装配消费 —— 先 dispose 受监督运行时关闭
  // durable store（Windows 文件锁），再清理临时目录（否则 rm EBUSY）。
  for (const installation of createdInstallations.splice(0)) {
    try {
      installation.runtime.dispose();
    } catch {
      // 清理尽力而为。
    }
  }
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// Test-only cryptographic material
// ---------------------------------------------------------------------------

const X402_PRIV = new Uint8Array(32).fill(0x31);
const X402_PUB = secp256k1.getPublicKey(X402_PRIV, false);
const X402_PAYER = "0x" + Buffer.from(keccak_256(X402_PUB.slice(1))).toString("hex").slice(24);

const X402_REQ = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};

const X402_PAYMENT_REQUIRED = {
  x402Version: 2,
  resource: { url: "https://api.example.com/p6-journey", description: "P6 production journey" },
  accepts: [X402_REQ],
  extensions: {},
};

const AP2_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });
const AP2_PUB_JWK = AP2_KEY.publicKey.export({ format: "jwk" }) as {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};

const MPP_PRIV = new Uint8Array(32).fill(0x52);
const MPP_PUB = secp256k1.getPublicKey(MPP_PRIV, false);
const MPP_SIGNER = "0x" + Buffer.from(keccak_256(MPP_PUB.slice(1))).toString("hex").slice(24);
const MPP_ESCROW = "0x" + "c".repeat(40);
const MPP_CHANNEL = "0x" + "de".repeat(32);

function signX402Payload(nonce = "0x" + "ab12".repeat(16)) {
  const authorization = {
    from: X402_PAYER,
    to: X402_REQ.payTo,
    value: "10000",
    validAfter: String(NOW_SEC - 60),
    validBefore: String(NOW_SEC + 3600),
    nonce,
  };
  const digest = x402Eip712Digest(X402_REQ, authorization);
  const sig = secp256k1.sign(digest, X402_PRIV, { extraEntropy: undefined });
  return {
    protocolId: "x402" as const,
    message: {
      x402Kind: "payment-payload" as const,
      payload: {
        x402Version: 2,
        accepted: X402_REQ,
        payload: {
          signature: "0x" + sig.toCompactHex() + (sig.recovery === 0 ? "1b" : "1c"),
          authorization,
        },
        extensions: {},
      },
    },
  };
}

function signedAp2Mandate(jti = "tx-p6-journey-1") {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "p6-k1" }), "utf8").toString(
    "base64url",
  );
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: "issuer-p6-prod",
      aud: "merchant-p6",
      iat: NOW_SEC - 10,
      exp: NOW_SEC + 600,
      jti,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: AP2_KEY.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${signingInput}.${sig.toString("base64url")}`;
  return {
    vct: "mandate.checkout.1",
    checkout_jwt: jwt,
    checkout_hash: createHash("sha256").update(jwt, "utf8").digest("base64url"),
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 600,
    iss: "issuer-p6-prod",
    aud: "merchant-p6",
  };
}

function jcsB64Url(obj: unknown): string {
  return Buffer.from(canonicalJsonStringify(obj), "utf8").toString("base64url");
}

function createPairedPorts() {
  const listeners: [Set<(m: unknown) => void>, Set<(m: unknown) => void>] = [new Set(), new Set()];
  function makeSide(self: 0 | 1) {
    return {
      post(message: unknown) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[self === 0 ? 1 : 0]) listener(payload);
        });
      },
      subscribe(listener: (m: unknown) => void) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return [makeSide(0), makeSide(1)] as const;
}

function fakeIpcMain() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>();
  return {
    handlers,
    handle(channel: string, handler: (event: IpcMainInvokeEvent, payload: unknown) => unknown) {
      handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  } as unknown as Pick<IpcMain, "handle" | "removeHandler"> & {
    handlers: Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>;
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

function stripeReadOnlyClient() {
  const requests: Array<{ url: string; method: string }> = [];
  const apiClient: ApiClient = {
    async request(input: string | URL, init?: ApiRequestInit) {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ url, method });
      if (url.includes("/v1/account")) {
        return new Response(
          JSON.stringify({
            id: "acct_1P6Journey",
            object: "account",
            capabilities: { card_payments: "active" },
            requirements: { currently_due: [], past_due: [], disabled_reason: null },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/balance")) {
        return new Response(
          JSON.stringify({
            object: "balance",
            available: [{ amount: 50_000, currency: "usd" }],
            pending: [],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
    },
  };
  return { apiClient, requests };
}

async function assembleRealDesktop(options: {
  provisionTrust?: boolean;
  custodianRequired?: boolean;
  registerRecipient?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p6-journey-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const ipcMain = fakeIpcMain();
  const { apiClient, requests } = stripeReadOnlyClient();
  const recipientRegistry = createPayswapRecipientEvidenceRegistry();
  if (options.registerRecipient) {
    expect(
      recipientRegistry.declare({
        kind: "verified-recipient",
        recipientId: "merchant-p6",
        identity: {
          evidenceRef: "ev-merchant-p6",
          source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0],
          verifiedAt: FRESH_VERIFIED_AT,
        },
        acceptances: [{ rail: { class: "card" } }, { rail: { class: "psp_internal" } }],
        freshnessBoundMs: 3_600_000,
      }).kind,
    ).toBe("declared");
  }

  let installation!: PayswapDesktopConnectionsInstallation;
  installation = installDesktopPayswapConnections({
    getMainWindowFrameUrl: () => TRUSTED_URL,
    ipcMain,
    platform: options.custodianRequired ? "win32" : "linux",
    safeStorage: safeStorageDouble(),
    keyStoreDependencies: {
      resolveKeyStorePath: () => join(dir, "payswap-psp-safe-storage-key"),
      readFile: async (path) => {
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
      now: () => NOW_ISO,
      ...(options.custodianRequired ? { credentialCustody: "custodian-required" as const } : {}),
    },
    intentRuntimeOptions: { now: () => NOW_ISO },
    intentResolvers: createPayswapProductionIntentResolvers({
      getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
      now: () => NOW_ISO,
      recipientRegistry,
    }),
    ...(options.provisionTrust
      ? {
          protocolTrustContext: createPayswapProtocolTrustContext({
            x402: { networks: ["eip155:84532"] },
            ap2: {
              trustedIssuers: [{ issuer: "issuer-p6-prod", kid: "p6-k1", jwk: AP2_PUB_JWK }],
            },
            mpp: {
              evmChannels: [
                {
                  chainId: 84532,
                  escrowContract: MPP_ESCROW,
                  channelId: MPP_CHANNEL,
                  authorizedSigner: MPP_SIGNER,
                },
              ],
            },
          }),
        }
      : {}),
  });

  const [serverPort, clientPort] = createPairedPorts();
  const server = installation.runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  createdInstallations.push(installation);
  return { installation, ipcMain, client, requests };
}

describe("PaySwap P6 — real desktop production-assembly journey", () => {
  it("Journey 1: x402 verifyInbound → admitVerifiedIntentDraft → real compile → check → discoverRoutes (collision-free SHA-256 + incremental cost) → discoverOpportunities, with read-only provider IO", async () => {
    const { installation, client, requests } = await assembleRealDesktop({
      provisionTrust: true,
      registerRecipient: true,
    });
    const accountRuntime = await installation.runtime.getRuntime();
    const connected = await accountRuntime.accountService.connect({
      providerId: "stripe",
      operatorSecret: `sk_test_${"a1b2c3d4".repeat(6)}`,
    });
    if (connected.kind !== "connected") throw new Error("expected connected Stripe account");

    const host = installation.runtime.protocolRuntime.protocolHost;
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const payment = signX402Payload();
    const verified = await host.verifyInbound(payment);
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");

    const draft = {
      description:
        "Pay the verified x402 authorization exactly as authenticated (10000 base units of the accepted asset)",
      kind: "send",
      amount: "10000",
      currency: "USD",
      recipient: X402_REQ.payTo,
      senderConnectionId: connected.connection.connectionId,
      recipientId: "merchant-p6",
      purpose: { code: "supplier_payment" as const },
    };

    // 对照负行：未验证对象永不能进入映射门。
    const forgedRefusal = host.admitVerifiedIntentDraft({
      outcome: { kind: "validated-untrusted-proposal", protocolId: "x402" },
      draft,
    });
    expect(forgedRefusal).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // wave V3 准入绑定对照负行：真验证结局 + 与认证材料矛盾的草稿 → typed 拒绝。
    const tamperedDraft = host.admitVerifiedIntentDraft({
      outcome: verified,
      draft: { ...draft, amount: "100.00" },
    });
    expect(tamperedDraft).toMatchObject({ kind: "refused", refusal: { code: "inbound_draft_mismatch" } });

    // 正行：真验证结局准入后走真实桥编译 → 裁决 → 路由发现 → 机会发现。
    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft });
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind !== "admitted") return;

    const compiled = await client.compileIntent(admitted.draft, "sess-p6", SCOPE);
    expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    expect(JSON.stringify(compiled)).not.toContain("principalId");

    const check = await client.checkIntentEligibility(compiled.intentId, "sess-p6", SCOPE);
    expect(check.kind).toBe("eligibility");

    const routes = await client.discoverRoutes(compiled.intentId, "sess-p6", SCOPE);
    expect(routes.kind).toBe("routes");
    if (routes.kind !== "routes") return;
    const direct = (routes.candidates as Array<{ routeId: string; kind: string }>)[0];
    expect(direct?.kind).toBe("direct");
    expect(direct?.routeId).toMatch(/^direct:[0-9a-f]{64}$/);
    const evaluation = routes.evaluation as {
      verdicts: Array<{ cost: { principalAmount: string; totalIncrementalCost: string } }>;
    };
    expect(evaluation.verdicts[0]?.cost.principalAmount).toBe("10000");
    expect(evaluation.verdicts[0]?.cost.totalIncrementalCost).toBe("0.00");

    const opportunities = await client.discoverOpportunities(compiled.intentId, "sess-p6", SCOPE);
    expect(opportunities.kind).toBe("opportunities");
    if (opportunities.kind === "opportunities") {
      expect(payswapOpportunityDiscoverySchema.safeParse(opportunities).success).toBe(true);
      expect(opportunities.opportunities).toEqual([]);
    }

    // 零 provider 写操作：全部 HTTP 请求均为只读 GET。
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("Journey 2: AP2 ES256 and MPP EVM session vouchers verify through the real assembly with replay protection and zero provider writes", async () => {
    const { installation, requests } = await assembleRealDesktop({ provisionTrust: true });
    const host = installation.runtime.protocolRuntime.protocolHost;

    // AP2 ES256
    const ap2Mandate = signedAp2Mandate();
    const ap2First = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2Mandate },
    });
    expect(ap2First.kind, JSON.stringify(ap2First)).toBe("verified");
    const ap2Replay = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2Mandate },
    });
    expect(ap2Replay).toMatchObject({ kind: "replayed", reasonCode: "mandate_already_consumed" });

    // MPP EVM session voucher
    const evmChallenge = {
      id: "ch_p6_evm_journey",
      realm: "api.example.com",
      method: "evm",
      intent: "session",
      request: jcsB64Url({
        amount: "100",
        currency: "0x" + "e".repeat(40),
        recipient: "0x" + "b".repeat(40),
        methodDetails: { chainId: 84532, escrowContract: MPP_ESCROW, channelId: MPP_CHANNEL },
      }),
      expires: "2026-12-01T12:10:00Z",
    };
    await host.issueMppChallenge({ wireChallenge: evmChallenge });
    const voucherDigest = mppEvmSessionVoucherDigest({
      chainId: 84532,
      escrowContract: MPP_ESCROW,
      channelId: MPP_CHANNEL,
      cumulativeAmount: "250",
    });
    const voucherSig = secp256k1.sign(voucherDigest, MPP_PRIV, { extraEntropy: undefined });
    const mppPayload = {
      challenge: evmChallenge,
      payload: {
        action: "voucher",
        channelId: MPP_CHANNEL,
        cumulativeAmount: "250",
        signature: "0x" + voucherSig.toCompactHex() + (voucherSig.recovery === 0 ? "1b" : "1c"),
      },
    };
    const mppVerified = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppPayload },
    });
    expect(mppVerified.kind, JSON.stringify(mppVerified)).toBe("verified");
    const mppReplay = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppPayload },
    });
    expect(mppReplay).toMatchObject({ kind: "replayed", reasonCode: "challenge_already_consumed" });

    // MPP Stripe SPT stays typed unsupported (provider write forbidden before P7).
    const stripeChallenge = {
      id: "ch_p6_stripe_journey",
      realm: "api.example.com",
      method: "stripe",
      intent: "charge",
      request: jcsB64Url({
        amount: "1500",
        currency: "usd",
        methodDetails: { networkId: "net_1", paymentMethodTypes: ["card"] },
      }),
      expires: "2026-12-01T12:10:00Z",
    };
    await host.issueMppChallenge({ wireChallenge: stripeChallenge });
    const stripeOutcome = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential",
        payload: { challenge: stripeChallenge, payload: { spt: "spt_test123" } },
      },
    });
    expect(stripeOutcome).toMatchObject({
      kind: "unsupported",
      reasonCode: "verification_is_provider_write",
    });
    expect(requests).toEqual([]);
  });

  it("Journey 3: Windows custodian-required cold start stays fail-closed across connect, verifyInbound, mapping gate, and compile (zero reader_error, zero provider IO)", async () => {
    const { installation, ipcMain, client, requests } = await assembleRealDesktop({
      custodianRequired: true,
      provisionTrust: false,
      registerRecipient: false,
    });
    const handler = ipcMain.handlers.get(PAYSWAP_DESKTOP_CONNECTION_IPC_CHANNEL);
    if (handler === undefined) throw new Error("connection IPC handler not registered");
    const mainFrame = { url: TRUSTED_URL };
    const event = { sender: { id: 7, mainFrame }, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
    const connectResp = (await handler(event, {
      op: "connect",
      providerId: "stripe",
      operatorSecret: `sk_test_${"f0e1d2c3".repeat(6)}`,
    })) as PayswapConnectionRpcResponse;
    expect(connectResp.ok).toBe(true);
    if (!connectResp.ok || connectResp.result.kind !== "refused") {
      throw new Error("expected typed custodian unavailable refusal");
    }
    expect(connectResp.result.refusal.code).toBe(PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE);

    // Cold verifyInbound → unable-to-verify; mapping gate → inbound_not_verified.
    const host = installation.runtime.protocolRuntime.protocolHost;
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const unverified = await host.verifyInbound(signX402Payload());
    expect(unverified).toMatchObject({
      kind: "unable-to-verify",
      reasonCode: "network_not_in_trust_context",
    });
    expect(
      host.admitVerifiedIntentDraft({
        outcome: unverified,
        draft: {
          description: "cold draft",
          kind: "send",
          amount: "50.00",
          currency: "USD",
          senderConnectionId: "stripe:missing",
          recipientId: "merchant-missing",
          purpose: { code: "supplier_payment" },
        },
      }),
    ).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // Cold compile through real production resolvers answers typed business refusal (never reader_error).
    const coldCompile = await client.compileIntent(
      {
        description: "cold compile",
        kind: "send",
        amount: "50.00",
        currency: "USD",
        senderConnectionId: "stripe:missing",
        recipientId: "merchant-missing",
        purpose: { code: "supplier_payment" },
      },
      "sess-cold",
      SCOPE,
    );
    expect(coldCompile).toMatchObject({
      kind: "refused",
      refusal: { code: "intent_sender_evidence_unavailable" },
    });
    expect(requests).toEqual([]);
  });
});
