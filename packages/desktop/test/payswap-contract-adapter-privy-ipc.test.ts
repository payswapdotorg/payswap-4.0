import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import {
  PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
  PAYSWAP_PRIVY_APP_SECRET_SLOT,
  PAYSWAP_PRIVY_AUTH_KEY_SLOT,
  type PayswapContractAdapterDraftRequest,
  type PayswapContractAdapterDraftResponse,
} from "@zcode/shared/payswap";
import { createPrivyRestClient, type PayswapCustodianBridge } from "@zcode/services/node";
import { installContractAdapterDraftIpc } from "../src/main/payswap/contractAdapterDraftIpc.js";
import { createPrivyCredentialStore } from "../src/main/payswap/privyCredentialStore.js";
import { provisionDesktopCustodianBridge } from "../src/main/payswap/custodianClient.js";

function makeTestP256WalletAuth(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  return `wallet-auth:${b64}`;
}

function makeFakeCustodianBridge(): {
  readonly bridge: PayswapCustodianBridge;
  readonly slots: Map<string, string>;
} {
  const slots = new Map<string, string>();
  const bridge: PayswapCustodianBridge = {
    async push(key: string, slot?: string) {
      slots.set(slot ?? "default", key);
    },
    async get() {
      return { status: 200, body: "{}" };
    },
    async post() {
      return { status: 200, body: "{}" };
    },
    async stripePost() {
      return { status: 200, body: "{}" };
    },
    async paystackPost() {
      return { status: 200, body: "{}" };
    },
    async paypalSandboxPost() {
      return { status: 200, body: "{}" };
    },
    async tokenGet() {
      return { status: 200, body: "{}" };
    },
    async drop(slot?: string) {
      slots.delete(slot ?? "default");
    },
    async describe(slot: string) {
      if (!slots.has(slot)) return { kind: "absent" };
      return {
        kind: "described",
        metadata: {
          slot,
          credentialClass: "secret",
          mode: "test",
          revision: 1,
          recordedAt: "2027-01-01T12:00:00.000Z",
        },
      };
    },
  };
  return { bridge, slots };
}

function makeFakeIpcHarness(frameUrl = "https://localhost:5173/index.html") {
  let handler: ((event: IpcMainInvokeEvent, req: unknown) => Promise<unknown>) | null = null;
  const ipcMain: Pick<IpcMain, "handle" | "removeHandler"> = {
    handle(channel, fn) {
      if (channel === PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL) {
        handler = fn as (event: IpcMainInvokeEvent, req: unknown) => Promise<unknown>;
      }
    },
    removeHandler(channel) {
      if (channel === PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL) handler = null;
    },
  };
  const invoke = async (
    req: PayswapContractAdapterDraftRequest,
    urlOverride?: string,
  ): Promise<PayswapContractAdapterDraftResponse> => {
    if (!handler) throw new Error("handler not installed");
    const url = urlOverride ?? frameUrl;
    const frame: { url: string; top?: unknown } = { url };
    frame.top = frame;
    const event = {
      sender: { id: 1, getURL: () => url, mainFrame: frame },
      senderFrame: frame,
    } as unknown as IpcMainInvokeEvent;
    return (await handler(event, req)) as PayswapContractAdapterDraftResponse;
  };
  return { ipcMain, invoke };
}

describe("PaySwap P8 contract-adapter Privy credential IPC (custodian-backed)", () => {
  it("verifies credentials via read-only Privy API call, pushes secrets ONLY to custodian slots, and never writes secrets to disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-ipc-"));
    const configPath = join(dir, "privy-wallet-config.json");
    const appSecret = "privy_test_secret_abc123456";
    const authPrivateKey = makeTestP256WalletAuth();
    const { bridge, slots } = makeFakeCustodianBridge();

    try {
      const store = createPrivyCredentialStore({
        configPath,
        getCustodianBridge: () => bridge,
        isLiveWritesEnabled: () => false,
        createPrivyClient: (opts) =>
          createPrivyRestClient({
            ...opts,
            fetchFn: async () => ({
              status: 200,
              ok: true,
              text: async () => JSON.stringify({ data: [{ id: "w_testnet_1" }] }),
            }),
          }),
      });

      const { ipcMain, invoke } = makeFakeIpcHarness();
      installContractAdapterDraftIpc({
        ipcMain,
        getMainWindowFrameUrl: () => "https://localhost:5173/index.html",
        isEnabled: () => true,
        privyCredentialStore: store,
      });

      // Initially unconfigured
      const before = await invoke({ kind: "privyStatus" });
      expect(before.kind).toBe("privyStatus");
      if (before.kind === "privyStatus") {
        expect(before.status.configured).toBe(false);
        expect(before.status.custodianAvailable).toBe(true);
        expect(before.status.liveWritesEnabled).toBe(false);
      }

      // Save & check
      const saved = await invoke({
        kind: "privySaveAndCheck",
        appId: "app_base_sepolia_1",
        appSecret,
        authPrivateKey,
      });
      expect(saved.kind).toBe("privyCheckResult");
      if (saved.kind === "privyCheckResult") {
        expect(saved.ok).toBe(true);
        if (saved.ok) {
          expect(saved.walletCount).toBe(1);
          expect(saved.status.configured).toBe(true);
          expect(saved.status.appId).toBe("app_base_sepolia_1");
          expect(saved.status.appSecretStored).toBe(true);
          expect(saved.status.authKeyStored).toBe(true);
        }
      }

      // Secrets went to the exact custodian slots
      expect(slots.get(PAYSWAP_PRIVY_APP_SECRET_SLOT)).toBe(appSecret);
      expect(slots.get(PAYSWAP_PRIVY_AUTH_KEY_SLOT)).toBe(authPrivateKey);

      // Metadata file on disk contains ONLY public fields — NEVER secrets!
      const rawFile = readFileSync(configPath, "utf8");
      expect(rawFile).toContain("app_base_sepolia_1");
      expect(rawFile).not.toContain(appSecret);
      expect(rawFile).not.toContain(authPrivateKey);
      expect(rawFile).not.toContain(authPrivateKey.slice(12));

      // Clear credentials drops both custodian slots
      const cleared = await invoke({ kind: "privyClearCredentials" });
      expect(cleared.kind).toBe("privyCleared");
      expect(slots.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when custodian is unavailable and scrubs secrets from Privy errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-failclosed-"));
    const configPath = join(dir, "privy-wallet-config.json");
    const appSecret = "privy_secret_do_not_leak_999";
    const authPrivateKey = makeTestP256WalletAuth();

    try {
      // 1. Custodian unavailable -> refuses without touching Privy or disk
      const storeNoCustodian = createPrivyCredentialStore({
        configPath,
        getCustodianBridge: () => null,
      });
      const resNoCustodian = await storeNoCustodian.saveAndCheck({
        appId: "app_12345",
        appSecret,
        authPrivateKey,
      });
      expect(resNoCustodian.ok).toBe(false);
      if (!resNoCustodian.ok) {
        expect(resNoCustodian.code).toBe("custodian_unavailable");
        expect(resNoCustodian.message).not.toContain(appSecret);
        expect(resNoCustodian.message).not.toContain(authPrivateKey);
      }

      // 2. Privy 401 -> refuses, does NOT push to custodian, does NOT leak secrets
      const { bridge, slots } = makeFakeCustodianBridge();
      const store401 = createPrivyCredentialStore({
        configPath,
        getCustodianBridge: () => bridge,
        createPrivyClient: (opts) =>
          createPrivyRestClient({
            ...opts,
            fetchFn: async () => ({
              status: 401,
              ok: false,
              text: async () => `Bad secret ${appSecret}`,
            }),
          }),
      });
      const res401 = await store401.saveAndCheck({
        appId: "app_12345",
        appSecret,
        authPrivateKey,
      });
      expect(res401.ok).toBe(false);
      expect(slots.size).toBe(0);
      if (!res401.ok) {
        expect(res401.code).toBe("invalid_credentials");
        expect(res401.message).not.toContain(appSecret);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PaySwap P8 custodian privyRequest transport & post-restart client", () => {
  it("routes --custodian-privy-request argv with slots only (zero plaintext secrets) and works post-restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-custodian-tx-"));
    const configPath = join(dir, "privy-wallet-config.json");
    const fakeEndpoint = join(dir, "endpoint.json");
    const fakeHelper = join(dir, "helper.exe");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(fakeEndpoint, JSON.stringify({ pipe: "test", token: "tok" }), "utf8");
    writeFileSync(fakeHelper, "", "utf8");

    const calls: { args: string[]; stdin?: string }[] = [];
    try {
      const prov = provisionDesktopCustodianBridge({
        endpointFile: fakeEndpoint,
        helperPath: fakeHelper,
        runClient: (_helper, args, opts) => {
          calls.push({ args, stdin: opts?.stdin });
          if (args.includes("--custodian-register")) {
            return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }), stderr: "" };
          }
          if (args.includes("--custodian-privy-request")) {
            if (args.includes("/v1/wallets/w_1/rpc")) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  v: 1,
                  status: 200,
                  body: JSON.stringify({
                    method: "eth_sendTransaction",
                    data: { transaction_id: "tx_cust_1", hash: "0xcusthash", caip2: "eip155:84532" },
                  }),
                }),
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ v: 1, status: 200, body: JSON.stringify({ data: [{ id: "w_1" }] }) }),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        },
      });
      expect(prov.state).toBe("active");
      if (prov.state !== "active") return;

      // Simulate post-restart: metadata file has ONLY public appId (no secrets anywhere)
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, appId: "app_restart_1234" }), "utf8");
      const storeAfterRestart = createPrivyCredentialStore({
        configPath,
        getCustodianBridge: () => prov.bridge,
      });

      const client = storeAfterRestart.createCustodianPrivyClient();
      expect(client).not.toBeNull();
      const check = await client!.checkConnection();
      expect(check.ok).toBe(true);

      const tx = await client!.sendEthTransaction({
        walletId: "w_1",
        chainId: 84532,
        to: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        data: "0xa9059cbb",
        idempotencyKey: "idem-restart-0001",
      });
      expect(tx.ok).toBe(true);
      if (tx.ok) {
        expect(tx.transactionId).toBe("tx_cust_1");
        expect(tx.hash).toBe("0xcusthash");
      }

      const rpcCall = calls.find((c) => c.args.includes("/v1/wallets/w_1/rpc"))!;
      expect(rpcCall.args).toContain("--custodian-privy-request");
      expect(rpcCall.args).toContain("--secret-slot");
      expect(rpcCall.args).toContain(PAYSWAP_PRIVY_APP_SECRET_SLOT);
      expect(rpcCall.args).toContain("--auth-slot");
      expect(rpcCall.args).toContain(PAYSWAP_PRIVY_AUTH_KEY_SLOT);
      expect(rpcCall.args).toContain("--sign");
      expect(rpcCall.stdin).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PaySwap-run managed email OTP onboarding (default account model)", () => {
  it("reports not configured by default when PAYSWAP_PRIVY_PUBLIC_APP_ID is empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-managed-off-"));
    try {
      const store = createPrivyCredentialStore({
        configPath: join(dir, "privy-wallet-config.json"),
        getCustodianBridge: () => null,
        getManagedPublicAppId: () => "",
      });
      const status = await store.getStatus();
      expect(status.configured).toBe(false);
      expect(status.managedAppConfigured).toBe(false);

      const otp = await store.sendManagedEmailOtp("merchant@example.com");
      expect(otp.ok).toBe(false);
      if (!otp.ok) expect(otp.message).toContain("not configured");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completes email OTP onboarding with public App ID only (zero secrets on disk)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-managed-on-"));
    const configPath = join(dir, "privy-wallet-config.json");
    try {
      const store = createPrivyCredentialStore({
        configPath,
        getCustodianBridge: () => null,
        getManagedPublicAppId: () => "app_public_payswap_demo",
        managedOnboardingClient: {
          async sendEmailOtp() {
            return { ok: true, challengeId: "chal_123" };
          },
          async verifyEmailOtp({ code }) {
            if (code !== "654321") return { ok: false, message: "Wrong code" };
            return { ok: true, walletAddress: "0x1111111111111111111111111111111111111111", walletId: "w_user_1" };
          },
        },
      });

      const sent = await store.sendManagedEmailOtp("merchant@example.com");
      expect(sent.ok).toBe(true);
      if (!sent.ok) return;

      const verified = await store.verifyManagedEmailOtp({
        challengeId: sent.challengeId,
        email: "merchant@example.com",
        code: "654321",
      });
      expect(verified.ok).toBe(true);
      expect(verified.status.configured).toBe(true);
      expect(verified.status.accountModel).toBe("payswap_managed");
      expect(verified.status.managedEmail).toBe("merchant@example.com");
      expect(verified.status.walletAddress).toBe("0x1111111111111111111111111111111111111111");

      const diskText = readFileSync(configPath, "utf8");
      expect(diskText).toContain("payswap_managed");
      expect(diskText).not.toContain("appSecret");
      expect(diskText).not.toContain("authPrivateKey");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
