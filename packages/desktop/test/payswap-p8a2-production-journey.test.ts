/**
 * PaySwap P8 wave A2 —— 统一工作区概览的**真实桌面生产装配**全链路旅程（shared CONTRACT
 * 「P8 wave A2」；desktop-payswap CONTRACT 法则 8；formal TL1 handoff §3 P8-A2 /
 * §2 Finding D 的「production wiring + journey tests」半）。
 *
 * 证明整条生产路径（零绕过装配、零 mock 账户服务/桥/服务工厂；仅 provider transport
 * 是录制替身）：
 * `installDesktopPayswapConnections`（真实入口装配 —— main/index.ts 的同一调用）→
 * `runtime.serve(port)`（真实 servePayswapReaderBridge）→ 真实 stub 的
 * `workspaceOverview` → desktop face 的 scope 门 → `createPayswapWorkspaceOverview`
 * （wave A 服务，原样）→ 受监督账户运行时（真实账户服务 + 真实 Stripe adapters + 真实
 * 凭据/连接 store）。
 *
 * 被测法则：
 * 1. **J1 聚合模式**：rows = 全部连接（host 顺序）；connected → detail（四类别 +
 *    capability 摘要）；revoked → 状态行（零凭据触达）；全部 provider 请求均为 GET。
 * 2. **J2 显式模式**：行序 = listed 顺序；unknown id → refused 行（unknown_connection
 *    逐字）；只为 listed id 读。
 * 3. **J3 scope 门（跨主体）**：非本地桌面主体的 resolvedScope → reader_error；账户
 *    服务、键仓、provider 全部零触达（门在 ensureRuntime 之前）。
 * 4. **J4 边界如实**：原生桌面拓扑里连接记录是用户级全局的 —— 同一属主在不同
 *    host 解析工作区下看到同一批连接；wire 永不回显 principal / workspace / session。
 * 5. **J5 auth-failed 状态机**：provider 401 → connected 翻 expired 并持久化 → 行是
 *    expired 状态行（零类别读）；之后的聚合不再触达它的凭据。
 * 6. **J6 行隔离（真实边界故障注入）**：一条连接的状态写失败（store 写入抛出）→
 *    该行是 typed failed 行、错误文本永不上 wire；前后连接的行原样。
 * 7. **J7 恶意/越界请求**：重复 id / 超上限清单被桥的 strict 法则静默忽略（stub 有界
 *    timeout），桥本身永不应答违法请求。
 * 8. **J8 秘密扫描**：整条桥上的一切出站消息不含任何 provider 秘密 / Bearer 材料。
 * 9. **J9 空工作区**：零连接 = 诚实空 rows（broker 层的 S2 not_connected 法则住
 *    dispatch 电池 A2-3c）。
 * 10. **J10 重建拾取**：face 每次调用经 ensureRuntime() 现取 —— 键可用性变化后的
 *    重建运行时即被拾取（accountRuntimeWiring 法则 1 原样）。
 *
 * RED（base 94655db5）：stub 无 workspaceOverview 面 —— 全部以
 * `workspaceOverview is not a function` 呈现（诚实 RED：特征缺席）。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain } from "electron";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapReaderBridgeClient,
  payswapWorkspaceOverviewSchema,
  type PayswapReaderBridgePort,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import {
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
const NOW_ISO = "2026-12-04T15:20:00.000Z";
/** 每条连接各自的 provider 秘密（仅进 provider transport 的 Bearer —— 永不上桥）。 */
const SECRETS = {
  "conn-1": `sk_test_${"a1b2c3d4".repeat(6)}`,
  "conn-2": `sk_test_${"b2c3d4e5".repeat(6)}`,
  "conn-3": `sk_test_${"c3d4e5f6".repeat(6)}`,
  "conn-4": `sk_test_${"d4e5f6a7".repeat(6)}`,
} as const;
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-a2" };
const SESSION = "sess-p8a2";

const createdDirs: string[] = [];
const openServers: PayswapReaderBridgeServer[] = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// doubles（键 store 可变翻转 —— 受监督重建的被测对象）
// ---------------------------------------------------------------------------

/** 配对端口 + 服务端出站消息的观察面（J8 秘密扫描的采样点）。 */
function createTappedPairedPorts(): {
  server: PayswapReaderBridgePort;
  client: PayswapReaderBridgePort;
  postedByServer: unknown[];
} {
  const listeners: { server: Set<(m: unknown) => void>; client: Set<(m: unknown) => void> } = {
    server: new Set(),
    client: new Set(),
  };
  const postedByServer: unknown[] = [];
  function makeSide(self: "server" | "client", tap?: (message: unknown) => void): PayswapReaderBridgePort {
    const peer = self === "server" ? "client" : "server";
    return {
      post(message) {
        const payload = structuredClone(message);
        tap?.(payload);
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
  return {
    server: makeSide("server", (message) => postedByServer.push(message)),
    client: makeSide("client"),
    postedByServer,
  };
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

interface ProviderCall {
  url: string;
  method: string;
  /** 请求所携 Bearer 对应的连接（按秘密反查）—— 证明哪条连接的凭据被用在哪里。 */
  connection: string | null;
}

/**
 * 录制型 provider transport（只读 Stripe 形状；可编程：按连接秘密返回 401 = provider
 * 拒绝凭据，即唯一的 expiry 证据）。`onAuthFailedRead` 在 401 应答返回前的同一同步 tick
 * 触发 —— J6 用它把「下一次 store 写」精确导向故障，零时序依赖。
 */
function providerTransport(
  state: { authFailedConnections: Set<string> },
  hooks?: { onAuthFailedRead?: (connection: string | null) => void },
) {
  const calls: ProviderCall[] = [];
  const apiClient: ApiClient = {
    async request(input: string | URL, init?: ApiRequestInit) {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const authorization = readAuthorization(init);
      const connection =
        Object.entries(SECRETS).find(([, secret]) => authorization.endsWith(secret))?.[0] ?? null;
      calls.push({ url, method, connection });
      if (url.includes("/v1/account")) {
        if (connection !== null && state.authFailedConnections.has(connection)) {
          hooks?.onAuthFailedRead?.(connection);
          return new Response(JSON.stringify({ error: { message: "Invalid API Key provided" } }), {
            status: 401,
          });
        }
        return new Response(
          JSON.stringify({
            id: `acct_${connection ?? "unknown"}`,
            object: "account",
            capabilities: { card_payments: "active" },
            requirements: { currently_due: [], past_due: [], disabled_reason: null },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/balance")) {
        return new Response(
          JSON.stringify({ object: "balance", available: [{ amount: 900, currency: "usd" }], pending: [] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
    },
  };
  return { apiClient, calls };
}

function readAuthorization(init?: ApiRequestInit): string {
  const headers = init?.headers;
  if (!headers) return "";
  if (typeof Headers !== "undefined" && headers instanceof Headers) return headers.get("Authorization") ?? "";
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() === "authorization") return String(value);
    }
    return "";
  }
  for (const [name, value] of Object.entries(headers as Record<string, string>)) {
    if (name.toLowerCase() === "authorization") return String(value);
  }
  return "";
}

/** 真实入口装配（main/index.ts 的同一调用）+ 真实桥服务端/stub + 出站消息采样。
 * `failStoreWriteOnAuthFailure`（J6 故障注入）：任一 auth-failed provider 读同步武装
 * **恰一次** store 写失败 —— 写路径导向父级是普通文件的路径（ENOTDIR = 真实文件系统
 * 失败，零时序依赖；一次后自动复位）。 */
async function assembleRealDesktop(options: { failStoreWriteOnAuthFailure?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p8a2-journey-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const transportState = { authFailedConnections: new Set<string>() };
  let failNextStoreWrite = false;
  const { apiClient, calls } = providerTransport(transportState, {
    // transport 仅在 auth-failed 读分支调用本 hook —— 同步武装恰一次写失败（仅 J6 启用）。
    onAuthFailedRead: () => {
      if (options.failStoreWriteOnAuthFailure) failNextStoreWrite = true;
    },
  });
  // 故障路径的父级是**普通文件**：mkdir/写锁/写临时文件全部真实失败（ENOTDIR）——
  // 不依赖原子写助手对缺失目录的行为。
  await writeFile(join(dir, "blocked"), "a file, not a directory");
  let minted = 0;
  const keyFileReads = { count: 0 };
  const installation: PayswapDesktopConnectionsInstallation = installDesktopPayswapConnections({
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
      // 连接记录 store：resolveStorePath 每次操作现调 —— J6 的故障注入缝（一次性把
      // 下一次 store 操作导向父级为普通文件的路径 = 真实 ENOTDIR 失败；随后自动复位）。
      resolveStorePath: () => {
        if (failNextStoreWrite) {
          failNextStoreWrite = false;
          return join(dir, "blocked", "payswap-connections.json");
        }
        return join(dir, "payswap-connections.json");
      },
      apiClient,
      mintConnectionId: () => `conn-${(minted += 1)}`,
      now: () => NOW_ISO,
    },
  });
  const ports = createTappedPairedPorts();
  const server = installation.runtime.serve(ports.server);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: ports.client, timeoutMs: 5_000 });
  openClients.push(client);
  return { installation, client, calls, transportState, keyFileReads, postedByServer: ports.postedByServer };
}

async function connectAll(installation: PayswapDesktopConnectionsInstallation, count: number) {
  const service = (await installation.runtime.getRuntime()).accountService;
  const ids: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const connectionId = `conn-${index}`;
    const connected = await service.connect({
      providerId: "stripe",
      operatorSecret: SECRETS[connectionId as keyof typeof SECRETS],
      displayName: `Stripe ${connectionId}`,
    });
    if (connected.kind !== "connected") throw new Error(`expected ${connectionId} to connect`);
    ids.push(connected.connection.connectionId);
  }
  return { service, ids };
}

const workspaceCall = (
  client: ReturnType<typeof createPayswapReaderBridgeClient>,
  connectionIds?: readonly string[],
) => client.workspaceOverview(connectionIds, SESSION, OWNER_SCOPE);

describe("PaySwap P8 wave A2 — real desktop production-assembly journey for the workspace overview", () => {
  it("J1: no-id aggregation through the real entry assembly — every connection is a row in host order, only connected rows carry data, every provider request is a GET", async () => {
    const { installation, client, calls } = await assembleRealDesktop();
    const { service, ids } = await connectAll(installation, 3);
    expect(await service.revoke({ connectionId: ids[2]! })).toMatchObject({ kind: "revoked" });

    const wire = await workspaceCall(client);
    expect(payswapWorkspaceOverviewSchema.parse(wire)).toEqual(wire);
    expect(wire.generatedAt).toBe(NOW_ISO);
    expect(wire.rows.map((row) => row.outcome)).toEqual(["detail", "detail", "revoked"]);

    const [first, second, third] = wire.rows;
    expect(first).toMatchObject({
      outcome: "detail",
      connection: { connectionId: "conn-1", providerId: "stripe", mode: "test", displayName: "Stripe conn-1", status: "connected" },
      capability: { kind: "evidence" },
      data: {
        balance: { status: "ok", data: { available: [{ amount: "900", currency: "usd" }], pending: [] } },
      },
    });
    // capability 只是摘要 —— 证据内部结构永不重上 wire（wave A 法则原样经生产装配）。
    expect(JSON.stringify(first)).not.toContain("card_payments");
    expect(second).toMatchObject({ outcome: "detail", connection: { connectionId: "conn-2" } });
    expect(third).toEqual({
      outcome: "revoked",
      connection: { connectionId: "conn-3", providerId: "stripe", mode: "test", displayName: "Stripe conn-3", status: "revoked" },
    });

    // 只读：全部 provider 请求均为 GET；revoked 连接的凭据永不被触达。
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls.some((call) => call.connection === "conn-3")).toBe(false);
  });

  it("J2: explicit ids read in listed order; an unknown id is a verbatim refused row; only the listed ids are read", async () => {
    const { installation, client, calls } = await assembleRealDesktop();
    await connectAll(installation, 3);
    calls.length = 0;

    const wire = await workspaceCall(client, ["conn-3", "conn-nope", "conn-1"]);
    expect(wire.rows).toHaveLength(3);
    expect(wire.rows.map((row) => ("connection" in row ? row.connection.connectionId : row.connectionId))).toEqual([
      "conn-3",
      "conn-nope",
      "conn-1",
    ]);
    expect(wire.rows[1]).toEqual({
      outcome: "refused",
      connectionId: "conn-nope",
      refusal: { code: "unknown_connection", message: expect.stringContaining("conn-nope") },
    });
    // 未列出的连接永不被读（absence is not disclosure）。
    expect(calls.some((call) => call.connection === "conn-2")).toBe(false);
    expect(calls.filter((call) => call.connection === "conn-nope")).toEqual([]);
  });

  it("J3: the scope gate — a foreign principal is refused before the account service, the key store or any provider is touched", async () => {
    const { installation, client, calls, keyFileReads } = await assembleRealDesktop();
    await connectAll(installation, 2);
    const providerCallsBefore = calls.length;
    const keyReadsBefore = keyFileReads.count;

    await expect(
      client.workspaceOverview(undefined, SESSION, {
        principalId: "principal-foreign",
        workspaceKey: "ws-a2",
      }),
    ).rejects.toMatchObject({ code: "reader_error" });

    expect(calls).toHaveLength(providerCallsBefore);
    expect(keyFileReads.count).toBe(keyReadsBefore);
  });

  it("J4: the boundary as it is — connections are user-global for the owning principal, and the wire never echoes principal / workspace / session", async () => {
    const { installation, client } = await assembleRealDesktop();
    await connectAll(installation, 1);
    const here = await client.workspaceOverview(undefined, SESSION, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      workspaceKey: "ws-one",
    });
    const there = await client.workspaceOverview(undefined, SESSION, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      workspaceKey: "ws-two",
    });
    expect(there.rows).toEqual(here.rows);
    const serialized = JSON.stringify([here, there]);
    expect(serialized).not.toContain("principal");
    expect(serialized).not.toContain("workspaceKey");
    expect(serialized).not.toContain(SESSION);
  });

  it("J5: a provider 401 flips connected → expired (persisted), the row is an expired state row with zero category reads, and later aggregates never touch that credential again", async () => {
    const { installation, client, calls, transportState } = await assembleRealDesktop();
    await connectAll(installation, 2);
    calls.length = 0;
    transportState.authFailedConnections.add("conn-2");

    const wire = await workspaceCall(client);
    expect(wire.rows.map((row) => row.outcome)).toEqual(["detail", "expired"]);
    expect(wire.rows[1]).toMatchObject({ outcome: "expired", connection: { connectionId: "conn-2", status: "expired" } });
    // expired 行：恰一次验证读、零类别读（短路原样）。
    expect(calls.filter((call) => call.connection === "conn-2").map((call) => call.url)).toEqual([
      expect.stringContaining("/v1/account"),
    ]);

    // 持久化事实：记录已翻 expired —— 之后的聚合里它是状态行，凭据零触达。
    calls.length = 0;
    const again = await workspaceCall(client);
    expect(again.rows.map((row) => row.outcome)).toEqual(["detail", "expired"]);
    expect(calls.some((call) => call.connection === "conn-2")).toBe(false);
  });

  it("J6: row isolation at a real boundary — one connection's state write fails and becomes a typed failed row (error text never on the wire); rows before and after are intact", async () => {
    const { installation, client, calls, transportState } = await assembleRealDesktop({
      failStoreWriteOnAuthFailure: true,
    });
    await connectAll(installation, 3);
    calls.length = 0;
    // 故障注入：conn-2 的验证读答 401（→ 服务要把它翻 expired 并落盘）—— 同步 hook
    // 把紧随其后的那一次 store 操作导向父级为普通文件的路径 = 真实写失败。
    transportState.authFailedConnections.add("conn-2");

    const wire = await workspaceCall(client);
    expect(wire.rows.map((row) => row.outcome)).toEqual(["detail", "failed", "detail"]);
    expect(wire.rows[1]).toEqual({
      outcome: "failed",
      connectionId: "conn-2",
      code: "workspace_overview_row_failed",
      message: expect.stringContaining("never placed on the wire"),
    });
    // 错误文本（ENOTDIR / blocked / 路径 / 堆栈）永不上 wire。
    const failedRow = JSON.stringify(wire.rows[1]);
    for (const forbidden of ["ENOTDIR", "blocked", "payswap-connections.json", tmpdir()]) {
      expect(failedRow.includes(forbidden), forbidden).toBe(false);
    }
    expect(wire.rows[0]).toMatchObject({ outcome: "detail", connection: { connectionId: "conn-1" } });
    expect(wire.rows[2]).toMatchObject({ outcome: "detail", connection: { connectionId: "conn-3" } });
  });

  it("J7: hostile requests die at the bridge law — duplicate ids and an over-limit list are silently ignored (bounded stub timeout); the bridge never answers an unlawful request", async () => {
    const { installation, client } = await assembleRealDesktop();
    await connectAll(installation, 2);
    const overLimit = Array.from({ length: 33 }, (_, index) => `conn-${index}`);
    await expect(workspaceCall(client, ["conn-1", "conn-1"])).rejects.toMatchObject({ code: "timeout" });
    await expect(workspaceCall(client, overLimit)).rejects.toMatchObject({ code: "timeout" });
    // 合法请求照常 —— 违法请求不污染桥的串行队列。
    expect((await workspaceCall(client, ["conn-2"])).rows).toHaveLength(1);
  });

  it("J8: secret scan of the complete bridge traffic — no provider secret or bearer material ever crosses the bridge", async () => {
    const { installation, client, postedByServer } = await assembleRealDesktop();
    await connectAll(installation, 4);
    await workspaceCall(client);
    await workspaceCall(client, ["conn-4", "conn-nope"]);
    await expect(
      client.workspaceOverview(undefined, SESSION, { principalId: "principal-foreign", workspaceKey: "ws-x" }),
    ).rejects.toMatchObject({ code: "reader_error" });

    expect(postedByServer.length).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(postedByServer);
    for (const secret of Object.values(SECRETS)) {
      expect(serialized.includes(secret)).toBe(false);
    }
    for (const forbidden of ["sk_test_", "Bearer ", "authorization"]) {
      expect(serialized.toLowerCase().includes(forbidden.toLowerCase()), forbidden).toBe(false);
    }
  });

  it("J9: an empty workspace is an honest empty rows list — nothing is fabricated", async () => {
    const { client } = await assembleRealDesktop();
    expect(await workspaceCall(client)).toEqual({ schemaVersion: 1, generatedAt: NOW_ISO, rows: [] });
    // 显式模式对未知 id 照答 typed refused 行（不捏造连接）。
    expect((await workspaceCall(client, ["ghost"])).rows).toEqual([
      {
        outcome: "refused",
        connectionId: "ghost",
        refusal: { code: "unknown_connection", message: expect.stringContaining("ghost") },
      },
    ]);
  });

  it("J10: the face binds per call — a runtime rebuilt after a key-availability change is picked up without restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "payswap-p8a2-rebuild-"));
    createdDirs.push(dir);
    setDataBaseDir(dir);
    const keyState = { key: null as string | null };
    const runtime = createPayswapDesktopAccountRuntime({
      keyStore: { ensureUnwrappedKey: async () => keyState.key },
      runtimeDependencies: {
        resolveStorePath: () => join(dir, "payswap-connections.json"),
        apiClient: providerTransport({ authFailedConnections: new Set<string>() }).apiClient,
        mintConnectionId: () => "conn-1",
        now: () => NOW_ISO,
      },
    });
    const ports = createTappedPairedPorts();
    openServers.push(runtime.serve(ports.server));
    const client = createPayswapReaderBridgeClient({ port: ports.client, timeoutMs: 5_000 });
    openClients.push(client);

    // 无键装配：空工作区照答（重建计数 1）。
    expect((await workspaceCall(client)).rows).toEqual([]);
    expect(runtime.runtimeRebuilds).toBe(1);
    // 钥匙串恢复 → 下一次 face 调用拾取重建后的运行时，连接落真实凭据 store。
    keyState.key = "a".repeat(64);
    const connected = await (await runtime.getRuntime()).accountService.connect({
      providerId: "stripe",
      operatorSecret: SECRETS["conn-1"],
    });
    expect(connected.kind).toBe("connected");
    expect(runtime.runtimeRebuilds).toBe(2);
    expect((await workspaceCall(client)).rows.map((row) => row.outcome)).toEqual(["detail"]);
  });
});
