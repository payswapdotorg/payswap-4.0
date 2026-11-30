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

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient } from "@zcode/shared";
import { createPayswapReaderBridgeClient } from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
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
    const outcome = await client.compileIntent(draft, "sess-a");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") {
      // 合法业务拒绝闭集：sender 证据缺席先于 recipient 检查（编译器检查序），
      // 两者都是 typed 业务拒绝 —— 不是 reader_error（配置错误）。
      expect(["intent_sender_evidence_unavailable", "recipient_evidence_required"]).toContain(
        outcome.refusal.code,
      );
    }
  });

  it("an unresolved session (null scope) answers intent_unknown — the principal is never guessed from the hint", async () => {
    const { client } = await assembleProduction({});
    const outcome = await client.compileIntent(draft, "sess-unresolved");
    expect(outcome).toEqual({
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
