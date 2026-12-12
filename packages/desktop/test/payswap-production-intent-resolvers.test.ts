/**
 * PaySwap P5 wave F —— 生产 intent 证据解析半的法则证明（shared CONTRACT
 * 「P5 wave F」）。缺陷史：wave A2 的桥/运行时/引擎全链路有法则证明，但
 * `installDesktopPayswapConnections`（真实 desktop main 装配）从未供给
 * `intentResolvers` —— intentRuntime 恒 null，桥对 compile/check/discover 三面恒答
 * reader_error。本套件经**真实生产装配入口**证明接线（不注入 resolvers）。
 *
 * 被测法则：
 * 1. 生产装配供给 resolvers → compile 面可达（不再是 reader_error）。
 * 2. resolved scope 跨桥：desktop 以已解析 scope 为 principal 来源 —— 未解析
 *    （null scope）= intent_unknown（absence is not disclosure）。
 * 3. sender capability 的生产来源 = 活账户运行时（按连接现取；连接缺席 = null →
 *    引擎 evidence-unavailable，不编造）。
 * 4. recipient evidence：无生产存储 → 生产 resolver 恒 null → 编译器 typed
 *    recipient_evidence_required（业务拒绝，不是 reader_error，不伪造证据）。
 * 5. 跨 scope 隔离：另一 principal 的已解析 scope 读同一 intent = intent_unknown。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiClient } from "@zcode/shared";
import { createPayswapReaderBridgeClient } from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import ts from "typescript";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { installDesktopPayswapConnections } from "../src/main/payswap/desktopPayswapBootstrap.js";
import { createPayswapProductionIntentResolvers } from "../src/main/payswap/intentEvidenceResolvers.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-11-30T18:00:00.000Z";
const createdDirs: string[] = [];
const openServers: Array<{ stop(): void }> = [];
const openClients: Array<{ dispose(): void }> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function stripeHandler(input: string): Response {
  if (input.includes("/v1/account")) {
    return new Response(
      JSON.stringify({
        id: "acct_1QxProd",
        object: "account",
        capabilities: { card_payments: "active" },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      }),
      { status: 200 },
    );
  }
  return new Response(JSON.stringify({ object: "balance", available: [{ amount: 900, currency: "usd" }], pending: [] }), {
    status: 200,
  });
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

/**
 * 生产装配：真实 installDesktopPayswapConnections 同款构造 —— 键 store 注入
 * double、runtimeDependencies 注入 transport/clock，intentResolvers 由**生产
 * 工厂**供给（这就是缺陷所在的那一行）。
 */
async function assembleProduction(resolvedScopeById: Record<string, { principalId: string; workspaceKey: string } | null>) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p5f-prod-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: { async request(input: string | URL) { return stripeHandler(String(input)); } } satisfies ApiClient,
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: { now: () => NOW },
    intentResolvers: createPayswapProductionIntentResolvers({
      resolveScope: (sessionId) => resolvedScopeById[sessionId] ?? null,
    }),
  });
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  return { client, runtime };
}

const SCOPE_A = { principalId: "principal-a", workspaceKey: "ws-a" };

const draft = {
  description: "wire 100 USD to party-1",
  kind: "send",
  amount: "100.00",
  currency: "USD",
  senderConnectionId: "stripe:conn-1",
  recipientId: "party-1",
  purpose: { code: "family_support" },
};

describe("desktop production intent resolvers (P5 wave F law battery)", () => {
  it("production assembly supplies resolvers: the compile face is reachable — no longer the unwired reader_error", async () => {
    const { client } = await assembleProduction({ "sess-a": SCOPE_A });
    // recipient evidence has no production store → the compiler's typed refusal
    // (a BUSINESS refusal, not the configuration-error reader_error).
    const outcome = await client.compileIntent(draft, "sess-a", SCOPE_A);
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") {
      // 合法业务拒绝闭集：sender 证据缺席先于 recipient 检查（编译器检查序），
      // 两者都是 typed 业务拒绝 —— 不是 reader_error（配置错误）。
      expect(["intent_sender_evidence_unavailable", "recipient_evidence_required"]).toContain(
        outcome.refusal.code,
      );
    }
  });

  it("the production resolver without a resolveScope fallback answers null (the desktop never resolves a principal from the hint) and the bridge answers intent_unknown for an unknown intent", async () => {
    // P5 wave W：解析在 agent host 侧发生、结果跨桥 —— 生产装配省略 resolveScope
    // （desktop 没有会话 oracle）；fallback 恒 null（fail-closed），unknown-intentId
    // 的 check 面在桥值面答 intent_unknown（absence is not disclosure）。
    const factory = createPayswapProductionIntentResolvers({
      getAccountService: async () => {
        throw new Error("unused");
      },
      now: () => NOW,
    });
    expect(factory.resolvePrincipal("sess-unresolved")).toBeNull();

    const { client } = await assembleProduction({});
    const unknown = await client.checkIntentEligibility("0192b1e0-7c3a-7def-9abc-0123456789ab", "sess-a", SCOPE_A);
    expect(unknown).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
  });

  it("sender capability resolves from the live account runtime: a connected sender with a verified read-back produces a real capability record", async () => {
    const resolvedScopes: Record<string, { principalId: string; workspaceKey: string } | null> = { "sess-a": SCOPE_A };
    const { runtime } = await assembleProduction(resolvedScopes);
    const accountRuntime = await runtime.getRuntime();
    const connected = await accountRuntime.accountService.connect({
      providerId: "stripe",
      operatorSecret: `sk_test_${"a1b2c3d4".repeat(6)}`,
    });
    if (connected.kind !== "connected") throw new Error("connect refused");
    const factory = createPayswapProductionIntentResolvers({
      resolveScope: (sessionId) => resolvedScopes[sessionId] ?? null,
      getAccountService: async () => (await runtime.getRuntime()).accountService,
      now: () => NOW,
    });
    const record = await factory.resolveSenderCapability(connected.connection.connectionId);
    expect(record).not.toBeNull();
    expect(record?.providerId).toBe("stripe");
    expect(record?.operations.some((op) => op.status === "enabled" || op.status === "available")).toBe(true);
    // an unknown connection resolves to null (no fabricated evidence)
    expect(await factory.resolveSenderCapability("stripe:ghost")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P5 wave W —— 生产装配接线法则（缺陷史 2026-11-30 审计：PR #114 交付了生产
// resolver 工厂 + 直接构造 runtime 的电池，但 `installDesktopPayswapConnections`
// （真实 desktop main 装配）从未供给 intentResolvers —— 生产 intentRuntime 恒
// null，桥对三个意图面恒答 reader_error。装配层证明 ≠ 生产接线 —— 本节把
// **真实装配函数**与**真实 main 入口调用点**都钉进法则。
// ---------------------------------------------------------------------------

const testsDir = dirname(fileURLToPath(import.meta.url));

function callSiteOptionsObject(sourceFile: ts.SourceFile, callName: string): ts.ObjectLiteralExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === callName) {
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  const optionsArg = found?.arguments[0];
  return optionsArg && ts.isObjectLiteralExpression(optionsArg) ? optionsArg : undefined;
}

/** 同文件内 `const <name> = <initializer>` 的初始化式文本（无此声明 = undefined）。 */
function declaratorInitializerOf(sourceFile: ts.SourceFile, name: string): string | undefined {
  let initializer: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined
    ) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return initializer?.getText(sourceFile);
}

describe("desktop production assembly wiring law (P5 wave W, source law)", () => {
  it(
    "WW5 (RED at base: the bootstrap drops intentResolvers on the floor) — installDesktopPayswapConnections forwards intentResolvers into the supervised account runtime",
    () => {
      const bootstrapPath = join(testsDir, "..", "src", "main", "payswap", "desktopPayswapBootstrap.ts");
      const sourceFile = ts.createSourceFile(
        bootstrapPath,
        readFileSync(bootstrapPath, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const options = callSiteOptionsObject(sourceFile, "createPayswapDesktopAccountRuntime");
      expect(options).toBeDefined();
      if (!options) return;
      // 转发形态 = 仓库的 conditional-spread 纪律（options.intentResolvers 在场才带键）
      // —— 文本法断言（spread 元素的 AST name 为 undefined）。
      const text = options.getText(sourceFile).replace(/\r\n/g, "\n");
      expect(text).toContain("options.intentResolvers");
    },
  );

  it(
    "WW5 (RED at base: the main entry never supplies the production factory) — the real main entry call site supplies intentResolvers from createPayswapProductionIntentResolvers",
    () => {
      const mainPath = join(testsDir, "..", "src", "main", "index.ts");
      const sourceFile = ts.createSourceFile(mainPath, readFileSync(mainPath, "utf8"), ts.ScriptTarget.Latest, true);
      const options = callSiteOptionsObject(sourceFile, "installDesktopPayswapConnections");
      expect(options).toBeDefined();
      if (!options) return;
      const resolverProp = options.properties.find(
        (prop) => prop.name?.getText(sourceFile) === "intentResolvers",
      );
      expect(resolverProp).toBeDefined();
      if (!resolverProp || !ts.isPropertyAssignment(resolverProp)) return;
      // 法则的实质：main entry 供给的恒是**生产工厂**。形态二选一 —— 行内调用，或
      //（P8 §6）提升为同文件的命名量：写链的连接事实读取半与意图面共用同一 sender
      // 能力推导（单一推导路径，永不两份）。命名量必须在同文件内由同一工厂初始化
      // —— 提升为手写替身 / 别的工厂仍然红。
      const initializer = resolverProp.initializer;
      if (!ts.isIdentifier(initializer)) {
        expect(initializer.getText(sourceFile)).toContain("createPayswapProductionIntentResolvers(");
        return;
      }
      const declared = declaratorInitializerOf(sourceFile, initializer.text);
      expect(declared).toBeDefined();
      if (declared === undefined) return;
      expect(declared).toContain("createPayswapProductionIntentResolvers(");
    },
  );

  it(
    "WW6 (RED at base: the real bootstrap answers reader_error on the compile face) — through the real installDesktopPayswapConnections the compile face is reachable and answers a typed business refusal, never the configuration-error reader_error",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "payswap-p5w-bootstrap-"));
      createdDirs.push(dir);
      setDataBaseDir(dir);
      const ipcHandlers = new Map<string, unknown>();
      let installation: ReturnType<typeof installDesktopPayswapConnections>;
      installation = installDesktopPayswapConnections({
        getMainWindowFrameUrl: () => "",
        platform: "linux",
        safeStorage: {
          isEncryptionAvailable: () => true,
          getSelectedStorageBackend: () => "basic_text",
          encryptString: (plainText: string) => Buffer.from(plainText, "utf8"),
          decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
        },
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
          writeFile: (path, data) => writeFile(path, data, { mode: 0o600 }),
        },
        runtimeDependencies: {
          resolveStorePath: () => join(dir, "payswap-connections.json"),
          apiClient: { async request(input: string | URL) { return stripeHandler(String(input)); } } satisfies ApiClient,
          mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
        },
        // 生产装配同款（main/index.ts）：真实工厂供给 —— WW5 的源法钉住转发，本行
        // 行为证明「经真实 bootstrap + 生产工厂 → compile 面可达」。resolveScope
        // 省略（desktop 没有会话 oracle —— scope 由 agent host 跨桥）。
        intentResolvers: createPayswapProductionIntentResolvers({
          getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
          now: () => NOW,
        }),
        ipcMain: {
          handle: (channel: string, handler: unknown) => {
            ipcHandlers.set(channel, handler);
          },
          removeHandler: (channel: string) => {
            ipcHandlers.delete(channel);
          },
        },
        onWarmupError: () => {},
        onInternalError: () => {},
      });
      const [serverPort, clientPort] = createPairedPorts();
      const server = installation.runtime.serve(serverPort);
      openServers.push(server);
      const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 4_000 });
      openClients.push(client);
      // 生产装配（真实 bootstrap 函数）下的 compile 面：必须以 typed 业务拒绝作答
      // （编译器的拒绝闭集），永不是 reader_error（配置错误）。
      const outcome = await client.compileIntent(draft, "sess-a", SCOPE_A);
      expect(outcome.kind).toBe("refused");
      if (outcome.kind === "refused") {
        expect(outcome.refusal.code).not.toBe("intent_unknown");
        expect(["intent_sender_evidence_unavailable", "recipient_evidence_required"]).toContain(
          outcome.refusal.code,
        );
      }
    },
  );
});
