/**
 * PaySwap P8.3 —— “Did booking AC-42 get paid?” 的**真实桌面生产装配**全链路旅程
 * （desktop-payswap CONTRACT 法则 10；accountRuntimeWiring 法则 10；shared CONTRACT
 * 「P8.3 · The wire law of a read」）。
 *
 * 证明整条生产路径（零绕过装配、零 mock 账户服务 / 桥 / 服务工厂；仅 provider 是受控的
 * 内存替身）：
 * `installDesktopPayswapConnections`（真实入口装配 —— main/index.ts 的同一调用，携
 * adapterCatalogue）→ `runtime.durableState.installedReleases.install`（真实安装面，真
 * 签名 bundle）→ 账户服务 connect（真实账户服务，经同一受监督运行时）→
 * `runtime.serve(port)`（真实 servePayswapReaderBridge）→ 真实 stub 的 `adapterLookup`
 * → desktop face 的属主门 → 现行运行时的 reader → 受控 provider。
 *
 * 被测法则：
 * 1. **J1 路径随目录装配**：adapterCatalogue.bindings 在位 = 已安装 adapter 的账户路径
 *    装配；连接账户后，查支付经桥应答 read —— 只带 release 所请求的字段。
 * 2. **J2 安装不授予任何东西**：无账户 → `account_not_connected`，零 provider 触达。
 * 3. **J3 停掉的 adapter 答不了新请求**：暂停 → `extension_paused`；移除 →
 *    `extension_removed`；两者皆 typed 值（不是 reader_error），零 provider 触达。
 * 4. **J4 属主门**：非本地桌面主体的 resolvedScope → reader_error；账户运行时尚未装配、
 *    键仓与 provider 全部零触达（门在 ensureRuntime 之前）。
 * 5. **J5 不发明路径**：宿主未供目录 → 连接被拒、查支付面答诚实 reader_error。
 * 6. **J6 重启拾取**：同一数据根上的新装配从 durable 的安装、账户与许可直接应答。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain } from "electron";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PayswapReaderBridgeError,
  createPayswapReaderBridgeClient,
  payswapAdapterLookupValueSchema,
  type PayswapAdapterDestination,
  type PayswapReaderBridgePort,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayDefinition } from "@zcode/shared/payswap-provider-draft";
import { setDataBaseDir } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PayswapInstalledServiceAccounts } from "@zcode/services/node";
import {
  installDesktopPayswapConnections,
  type InstallDesktopPayswapConnectionsOptions,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
import { createPayswapControlledExamplePay } from "../../services/test/helpers/payswapControlledExamplePay.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "../../services/test/helpers/payswapReleaseFixture.js";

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
const NOW_ISO = "2026-12-28T09:00:00.000Z";
const LOOKUP = "payment_objects.read";
const SERVICE = "Example Pay";
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-p83" };
const FOREIGN_SCOPE = { principalId: "prn-someone-else", workspaceKey: "ws-p83" };
const SESSION = "sess-p83";

const signer = createPayswapReleaseFixture();
/** 1.1.0 · lookup only, narrowed to reference and status: the answer may carry those two fields. */
const NARROW = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayDefinition(),
    version: "1.1.0",
    requestedOperations: [
      { ...examplePayDefinition().requestedOperations[0]!, outputFields: ["reference", "status"] },
    ],
  }),
  policyOverrides: {
    issuedAt: "2026-12-27T12:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    version: "1.1.0",
    revision: 2,
    scopes: ["payments.read"],
    operations: [{ operation: LOOKUP, profile: "payment-lookup-v1" }],
    limits: null,
  },
});
/** 1.0.0 · lookup with every field, and checkout. */
const WIDE = signer.bundle({
  policyOverrides: {
    issuedAt: "2026-12-27T12:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    limits: { maxAmountMinor: "50000" },
  },
});

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(signer.binding),
    service: SERVICE,
    destinations: ["Controlled test ledger"],
    domains: [],
    simulated: true,
  },
];

const createdDirs: string[] = [];
const openServers: PayswapReaderBridgeServer[] = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];
const openInstallations: PayswapDesktopConnectionsInstallation[] = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  // Windows file locks: close every durable connection before the data roots are removed.
  for (const installation of openInstallations.splice(0)) installation.runtime.dispose();
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// doubles（结构面：ipc / safeStorage / 配对端口；服务账户是 provider 替身的一部分）
// ---------------------------------------------------------------------------

function createTappedPairedPorts(): { server: PayswapReaderBridgePort; client: PayswapReaderBridgePort } {
  const listeners: { server: Set<(m: unknown) => void>; client: Set<(m: unknown) => void> } = {
    server: new Set(),
    client: new Set(),
  };
  function makeSide(self: "server" | "client"): PayswapReaderBridgePort {
    const peer = self === "server" ? "client" : "server";
    return {
      post(message) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[peer]) listener(payload);
        });
      },
      subscribe(listener) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return { server: makeSide("server"), client: makeSide("client") };
}

function fakeIpcMain() {
  return {
    handle: () => undefined,
    removeHandler: () => undefined,
  } as unknown as Pick<IpcMain, "handle" | "removeHandler">;
}

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

interface Assembly {
  readonly installation: PayswapDesktopConnectionsInstallation;
  readonly client: ReturnType<typeof createPayswapReaderBridgeClient>;
}

/** One real entry assembly on a fresh data root. `catalogue: false` = a host that supplies none. */
async function assemble(
  dir: string,
  examplePay: ReturnType<typeof createPayswapControlledExamplePay>,
  verifications: string[],
  keyFileReads: { count: number },
  options: { catalogue: boolean },
): Promise<Assembly> {
  const services: readonly PayswapInstalledServiceAccounts[] = [
    {
      service: SERVICE,
      simulated: true,
      verify: async (account) => {
        verifications.push(`${account.connectionId}:${account.mode}`);
        return { kind: "verified", providerAccountId: "acct_controlled_1" };
      },
    },
  ];
  let minted = 0;
  const common: InstallDesktopPayswapConnectionsOptions = {
    getMainWindowFrameUrl: () => TRUSTED_URL,
    ipcMain: fakeIpcMain(),
    platform: "linux",
    safeStorage: safeStorageDouble(),
    keyStoreDependencies: {
      resolveKeyStorePath: () => join(dir, "payswap-psp-safe-storage-key"),
      readFile: async (path) => {
        keyFileReads.count += 1;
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
      mintConnectionId: () => `conn-${(minted += 1)}`,
      now: () => NOW_ISO,
    },
  };
  const installation = installDesktopPayswapConnections(
    options.catalogue
      ? {
          ...common,
          adapterCatalogue: {
            trustAnchors: [signer.anchor],
            bindings: CATALOGUE,
            services,
            transports: [examplePay.transport],
          },
        }
      : common,
  );
  openInstallations.push(installation);
  const ports = createTappedPairedPorts();
  const server = installation.runtime.serve(ports.server);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: ports.client, timeoutMs: 5_000 });
  openClients.push(client);
  return { installation, client };
}

/** A fresh data root with the controlled provider behind it and the real entry assembly on top. */
async function freshHost(options: { catalogue: boolean } = { catalogue: true }) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p83-lookup-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const examplePay = createPayswapControlledExamplePay();
  const verifications: string[] = [];
  const keyFileReads = { count: 0 };
  const assembly = await assemble(dir, examplePay, verifications, keyFileReads, options);
  return { dir, examplePay, verifications, keyFileReads, ...assembly };
}

function install(host: Awaited<ReturnType<typeof freshHost>>, bytes: Uint8Array) {
  const result = host.installation.runtime.durableState.installedReleases.install(bytes);
  if (result.kind === "refused") {
    throw new Error(`the fixture must install: ${result.issues.map((issue) => issue.code).join(", ")}`);
  }
}

async function connectAccount(host: Awaited<ReturnType<typeof freshHost>>) {
  const service = (await host.installation.runtime.getRuntime()).accountService;
  const connected = await service.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] });
  if (connected.kind !== "connected") throw new Error(`the account must connect: ${JSON.stringify(connected)}`);
  return connected.connection.connectionId;
}

const look = (
  client: ReturnType<typeof createPayswapReaderBridgeClient>,
  paymentReference = "AC-42",
  scope: { principalId: string; workspaceKey: string } = OWNER_SCOPE,
) => client.adapterLookup({ providerId: PROVIDER, paymentReference }, SESSION, scope);

describe("PaySwap P8.3 — real desktop production-assembly journey for a payment lookup", () => {
  it("J1: with the catalogue supplied, a connected account's lookup crosses the real bridge and answers only the approved fields", async () => {
    const host = await freshHost();
    install(host, NARROW);
    const connectionId = await connectAccount(host);
    expect(host.verifications).toEqual([`${connectionId}:test`]);

    const value = await look(host.client);
    expect(payswapAdapterLookupValueSchema.parse(value)).toEqual(value);
    expect(value).toEqual({
      kind: "read",
      adapter: { providerId: PROVIDER, version: "1.1.0", revision: 2, policyDigest: expect.stringMatching(/^[0-9a-f]{64}$/), simulated: true },
      connectionId,
      operation: LOOKUP,
      profile: "payment-lookup-v1",
      // The provider reports the amount and the currency; the narrowed release does not request them.
      fields: { reference: "AC-42", status: "settled" },
    });
    expect(host.examplePay.calls).toHaveLength(1);
    expect(host.examplePay.calls[0]!.inputs).toEqual({ paymentReference: "AC-42" });
  });

  it("J2: installation grants nothing — before an account is connected the lookup is a typed refusal and no provider is asked", async () => {
    const host = await freshHost();
    install(host, WIDE);
    expect(await look(host.client)).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(host.examplePay.calls).toHaveLength(0);
    expect(host.verifications).toEqual([]);
  });

  it("J3: a paused or removed adapter cannot answer a new request — typed refusals, never a provider call", async () => {
    const host = await freshHost();
    install(host, WIDE);
    await connectAccount(host);
    expect((await look(host.client)).kind).toBe("read");
    host.installation.runtime.durableState.installedReleases.pause(PROVIDER);
    expect(await look(host.client)).toMatchObject({ kind: "refused", code: "extension_paused" });
    host.installation.runtime.durableState.installedReleases.remove(PROVIDER);
    expect(await look(host.client)).toMatchObject({ kind: "refused", code: "extension_removed" });
    expect(host.examplePay.calls).toHaveLength(1);
  });

  it("J4: the scope gate — a foreign principal is refused before the runtime is built, the key store read or any provider is asked", async () => {
    const host = await freshHost();
    install(host, WIDE);
    const before = host.installation.runtime.runtimeRebuilds;
    const keyReads = host.keyFileReads.count;
    await expect(look(host.client, "AC-42", FOREIGN_SCOPE)).rejects.toBeInstanceOf(PayswapReaderBridgeError);
    await expect(look(host.client, "AC-42", FOREIGN_SCOPE)).rejects.toMatchObject({ code: "reader_error" });
    expect(host.installation.runtime.runtimeRebuilds).toBe(before);
    expect(host.keyFileReads.count).toBe(keyReads);
    expect(host.examplePay.calls).toHaveLength(0);
  });

  it("J5: a host that supplies no catalogue assembles no path — nothing is invented", async () => {
    const host = await freshHost({ catalogue: false });
    expect((await host.installation.runtime.getRuntime()).installedAdapterReader).toBeNull();
    const service = (await host.installation.runtime.getRuntime()).accountService;
    expect(
      await service.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] }),
    ).toMatchObject({ kind: "refused", refusal: { code: "unsupported_provider" } });
    await expect(look(host.client)).rejects.toMatchObject({ code: "reader_error" });
    expect(host.examplePay.calls).toHaveLength(0);
  });

  it("J6: nothing lives only in memory — a new assembly on the same data root answers from the durable install, account and consent", async () => {
    const host = await freshHost();
    install(host, WIDE);
    const connectionId = await connectAccount(host);
    expect((await look(host.client)).kind).toBe("read");
    host.installation.runtime.dispose();

    const restarted = await assemble(host.dir, host.examplePay, host.verifications, host.keyFileReads, { catalogue: true });
    const value = await look(restarted.client);
    expect(value).toMatchObject({ kind: "read", connectionId, adapter: { version: "1.0.0" } });
    // The account was not connected again, and the provider confirmed it only once, at the first connect.
    expect(host.verifications).toEqual([`${connectionId}:test`]);
    expect(host.examplePay.calls).toHaveLength(2);
  });
});
