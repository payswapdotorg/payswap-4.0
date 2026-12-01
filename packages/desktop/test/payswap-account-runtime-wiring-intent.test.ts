/**
 * PaySwap P5 wave A2 —— desktop main 桥服务端意图面的端到端装配证明
 * （accountRuntimeWiring.ts 法则 7 + services CONTRACT「P5 wave A2」；spec
 * RED 矩阵 W7 的装配半 —— W8 的 agent 侧半住
 * bootstrap/tests/payswap-protocol-entrypoint-intent-binding.test.ts）。
 *
 * 被测法则：
 * 1. **resolvers 在位 → 双意图面接线**：compile_intent 经真实桥服务端（串行
 *    队列 + zod 双端校验）到 services intent 运行时，compiled 臂 = no-secrets
 *    投影 + 派生 eligibilityQuery（principalId 永不上 wire）。
 * 2. **resolvers 缺席 → 意图面不接线**：桥对已过形状校验的意图请求答诚实
 *    reader_error（配置事实 —— account-reader-bridge 法则 4；客户端把
 *    reader_error 抛成带 `[reader_error] ` 前缀的桥错误 —— A1 rev 3 法则）。
 * 3. **principal 永远 host 解析（D4）**：跨 principal 会话的 check 在桥值面答
 *    intent_unknown（absence is not disclosure —— 业务答作数据透传，桥不吞）。
 *
 * 装配级：真实桥服务端 + 真实 intent 运行时（services）+ 配对端口 + 真实
 * keyStore 形状（注入 double）；无 Electron。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  createPayswapReaderBridgeClient,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import {
  payswapCapabilityRecordSchema,
  setDataBaseDir,
} from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { afterEach, describe, expect, it } from "vitest";

// 固定意图时钟并派生证据时间，避免真实日期推进后触发新鲜度拒绝。
const FIXED_NOW = "2026-11-30T12:00:00.000Z";
const T0 = new Date(Date.parse(FIXED_NOW) - 5 * 60_000).toISOString();

const createdDirs: string[] = [];
const openServers: PayswapReaderBridgeServer[] = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function recordingApiClient(handler: (input: string) => Response): ApiClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request(input: string | URL, _init?: ApiRequestInit) {
      calls.push(String(input));
      return handler(String(input));
    },
  };
}

function stripeHandler(input: string): Response {
  if (input.includes("/v1/account")) {
    return new Response(
      JSON.stringify({
        id: "acct_1QxWiring",
        object: "account",
        capabilities: { card_payments: "active" },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
      }),
      { status: 200 },
    );
  }
  if (input.includes("/v1/balance")) {
    return new Response(
      JSON.stringify({
        object: "balance",
        available: [{ amount: 900, currency: "usd" }],
        pending: [],
      }),
      { status: 200 },
    );
  }
  return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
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

function capabilityRecord() {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId: "stripe:conn-1",
    schemaVersion: 1,
    revision: 1,
    declaredAt: T0,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "acct_1QxWiring",
      hasCapabilityEvidence: true,
    },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
        ],
      },
    ],
  });
}

function recipientEvidence() {
  return {
    kind: "verified-recipient" as const,
    recipientId: "party-1",
    identity: {
      evidenceRef: "evd-1",
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0],
      verifiedAt: T0,
    },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft() {
  return {
    description: "wire 100 USD to party-1",
    kind: "send",
    amount: "100.00",
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId: "party-1",
    purpose: { code: "family_support" },
  };
}

const INTENT_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function assembleWiring(intentResolvers?: {
  resolvePrincipal: (sessionId: string) => { principalId: string; workspaceKey: string } | null;
  resolveSenderCapability: (senderConnectionId: string) => ReturnType<typeof capabilityRecord> | null;
  resolveRecipientEvidence: (recipientId: string) => ReturnType<typeof recipientEvidence> | null;
}) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-wiring-intent-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: recordingApiClient(stripeHandler),
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: { now: () => FIXED_NOW },
    ...(intentResolvers === undefined ? {} : { intentResolvers }),
  });
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  return client;
}

const A2_SCOPES: Record<string, { principalId: string; workspaceKey: string } | null> = {
  "sess-a2": { principalId: "principal-a2", workspaceKey: "ws-a2" },
  "sess-other-principal": { principalId: "principal-b", workspaceKey: "ws-a2" },
};

const SCOPE_A2 = { principalId: "principal-a2", workspaceKey: "ws-a2" };
const SCOPE_OTHER_PRINCIPAL = { principalId: "principal-b", workspaceKey: "ws-a2" };

function a2Resolvers() {
  return {
    resolvePrincipal: (sessionId: string) => A2_SCOPES[sessionId] ?? null,
    resolveSenderCapability: (_senderConnectionId: string) => capabilityRecord(),
    resolveRecipientEvidence: (recipientId: string) =>
      recipientId === "party-1" ? recipientEvidence() : null,
  };
}

describe("desktop reader-bridge server intent faces (P5 wave A2 law battery, W7 assembly half)", () => {
  it("with intentResolvers the compile_intent bridge op answers the no-secrets compiled arm end to end", async () => {
    const client = await assembleWiring(a2Resolvers());
    // P5 wave W：桥请求携带跨桥的 host-resolved scope（desktop 直读为 principal 来源）。
    const compiled = await client.compileIntent(sendDraft(), "sess-a2", SCOPE_A2);
    expect(compiled.kind).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    expect(compiled.intentId).toMatch(INTENT_ID_REGEX);
    expect(compiled.summary).toEqual({
      kind: "send",
      amount: { value: "100.00", currency: "USD" },
      purpose: "family_support",
      operation: "collections.read",
      recipientId: "party-1",
      sender: { providerId: "stripe", connectionId: "stripe:conn-1" },
    });
    expect(JSON.stringify(compiled)).not.toContain("principalId");
    expect(compiled.eligibilityQuery).toEqual({
      operation: "collections.read",
      connectionId: "stripe:conn-1",
      constraints: { currency: "USD", purpose: "family_support", recipientKind: "verified-recipient" },
    });
  });

  it("with intentResolvers the check_intent_eligibility bridge op answers the engine verdict end to end", async () => {
    const client = await assembleWiring(a2Resolvers());
    const compiled = await client.compileIntent(sendDraft(), "sess-a2", SCOPE_A2);
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    // 实测仓库法则（2026-11-29 RED @ af54f5c2）：编译派生 query 恒携 recipientKind
    // 约束，能力 restriction 闭集（16 枚）无 recipientKind 维度 → 引擎 unknown ≠
    // ineligible 法则诚实答 unevidenced（接收方问题在 compile 时刻由 recipient
    // 证据拒绝臂把关 —— 见 W7 套件文件头）。
    const check = await client.checkIntentEligibility(compiled.intentId, "sess-a2", SCOPE_A2);
    expect(check.kind).toBe("eligibility");
    if (check.kind !== "eligibility") return;
    expect(check.answer.kind).toBe("refused");
    if (check.answer.kind !== "refused") return;
    expect(check.answer.refused.code).toBe("eligibility_constraint_unevidenced");
    expect(check.answer.refused.message).toContain("recipientKind");
  });

  it("a cross-principal resolved scope answers intent_unknown on the wire (absence is not disclosure)", async () => {
    const client = await assembleWiring(a2Resolvers());
    const compiled = await client.compileIntent(sendDraft(), "sess-a2", SCOPE_A2);
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    // P5 wave W：隔离判定由跨桥的 resolved scope 决定（desktop 永不解析 hint）。
    const check = await client.checkIntentEligibility(
      compiled.intentId,
      "sess-other-principal",
      SCOPE_OTHER_PRINCIPAL,
    );
    expect(check).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
  });

  it("without intentResolvers the compile_intent face answers the honest unwired reader_error", async () => {
    const client = await assembleWiring();
    await expect(client.compileIntent(sendDraft(), "sess-a2", SCOPE_A2)).rejects.toThrow(
      "[reader_error] intent compile face is not wired on this bridge server",
    );
  });

  it("without intentResolvers the check_intent_eligibility face answers the honest unwired reader_error", async () => {
    const client = await assembleWiring();
    await expect(
      client.checkIntentEligibility(
        "0192b1e0-7c3a-7def-9abc-0123456789ab",
        "sess-a2",
        SCOPE_A2,
      ),
    ).rejects.toThrow("[reader_error] intent eligibility face is not wired on this bridge server");
  });
});
