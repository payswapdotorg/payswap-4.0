/**
 * PaySwap P6 wave W2 —— desktop main 桥服务端 discover_opportunities 面的端到端
 * 装配证明（accountRuntimeWiring 法则 7 + shared CONTRACT「P6 wave O/O2」）。
 *
 * 被测法则：
 * 1. **resolvers 在位 → 机会面接线**：真实装配（桥服务端 + services intent 运行
 *    时 + 单一注册表）→ compile_intent 两条 → discover_opportunities 经真实桥应
 *    答 opportunities 臂（strict wire schema 端到端校验）。桌面单主体 scope 的
 *    诚实边界：同主体 send 意图对 = 诚实空集（opposing 义务需对方主体 —— 引擎
 *    级证明住 payswap-opportunity-engine.test.ts）。
 * 2. **scope 法则**：跨 scope / 未知会话 → intent_unknown（absence is not
 *    disclosure —— 业务答作数据透传）。
 * 3. **resolvers 缺席 → 面不接线**：诚实 reader_error（配置事实 —— 桥法则 4）。
 *
 * 装配级：真实桥服务端 + 真实 intent 运行时 + 配对端口；无 Electron。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPayswapReaderBridgeClient,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  payswapOpportunityDiscoverySchema,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import {
  payswapCapabilityRecordSchema,
  setDataBaseDir,
} from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { afterEach, describe, expect, it } from "vitest";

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

function capabilityRecord(connectionId: string) {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: T0,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "acct_1",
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

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: {
      evidenceRef: `evd-${recipientId}`,
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0],
      verifiedAt: T0,
    },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft(recipientId: string, amount: string) {
  return {
    description: `wire ${amount} USD to ${recipientId}`,
    kind: "send",
    amount,
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId,
    purpose: { code: "family_support" },
  };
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

const SCOPE = { principalId: "principal-a2", workspaceKey: "ws-a2" };
const SCOPE_OTHER = { principalId: "principal-zz", workspaceKey: "ws-a2" };

const SCOPES: Record<string, { principalId: string; workspaceKey: string } | null> = {
  "sess-a2": SCOPE,
  "sess-other": SCOPE_OTHER,
  "sess-unresolvable": null,
};

async function assembleWiring(withResolvers: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-wiring-opportunity-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: {
        async request() {
          throw new Error("unexpected transport call");
        },
      },
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: { now: () => FIXED_NOW },
    ...(withResolvers
      ? {
          intentResolvers: {
            resolvePrincipal: (sessionId: string) => SCOPES[sessionId] ?? null,
            resolveSenderCapability: (senderConnectionId: string) => capabilityRecord(senderConnectionId),
            resolveRecipientEvidence: (recipientId: string) =>
              recipientId.startsWith("party-") ? recipientEvidence(recipientId) : null,
          },
        }
      : {}),
  });
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  return client;
}

describe("desktop reader-bridge discover_opportunities face (P6 wave W2 law battery)", () => {
  it("compiles two same-principal sends and answers the honest desktop empty opportunities arm through the real bridge (wire schema holds end to end)", async () => {
    const client = await assembleWiring(true);
    const first = await client.compileIntent(sendDraft("party-1", "100.00"), "sess-a2", SCOPE);
    if (first.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(first)}`);
    const second = await client.compileIntent(sendDraft("party-2", "40.00"), "sess-a2", SCOPE);
    if (second.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(second)}`);

    const outcome = await client.discoverOpportunities(first.intentId, "sess-a2", SCOPE);
    expect(outcome.kind).toBe("opportunities");
    if (outcome.kind !== "opportunities") return;
    expect(outcome.primaryIntentId).toBe(first.intentId);
    // 桌面单主体 scope：两条 send 的 payer 恒同主体 → opposing 义务结构性缺席
    // （诚实空 —— 非 unavailable 伪候选）。
    expect(outcome.consideredIntentIds).toEqual([first.intentId, second.intentId]);
    expect(outcome.opportunities).toEqual([]);
    const parsed = payswapOpportunityDiscoverySchema.safeParse(outcome);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });

  it("a single intent in scope answers honest empty (not a refusal)", async () => {
    const client = await assembleWiring(true);
    const compiled = await client.compileIntent(sendDraft("party-1", "100.00"), "sess-a2", SCOPE);
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    const outcome = await client.discoverOpportunities(compiled.intentId, "sess-a2", SCOPE);
    expect(outcome).toMatchObject({ kind: "opportunities", opportunities: [] });
  });

  it("a cross-scope resolved scope answers intent_unknown on the wire (absence is not disclosure)", async () => {
    const client = await assembleWiring(true);
    const compiled = await client.compileIntent(sendDraft("party-1", "100.00"), "sess-a2", SCOPE);
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    const outcome = await client.discoverOpportunities(compiled.intentId, "sess-other", SCOPE_OTHER);
    expect(outcome).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
  });

  it("without intentResolvers the discover_opportunities face answers the honest unwired reader_error", async () => {
    const client = await assembleWiring(false);
    await expect(
      client.discoverOpportunities("0192b1e0-7c3a-7def-9abc-0123456789ab", "sess-a2", SCOPE),
    ).rejects.toThrow("[reader_error] intent opportunity face is not wired on this bridge server");
  });
});
