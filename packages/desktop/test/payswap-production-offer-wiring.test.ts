/**
 * PaySwap wave V4 —— 生产 resolver 工厂与 desktop 装配的 offer seam 法则证明
 * （TL2 交接评审 finding B；shared CONTRACT「P6 wave V4」）。
 *
 * 被测法则：
 * 1. **生产工厂 seam（RED）**：`createPayswapProductionIntentResolvers` 在证据源
 *    在场时把宿主 offer 注册表读取半（按 routeId 键控）带进 resolver 面 —— 生产
 *    resolver 从此能携带补偿证据源；缺席 = 诚实空。
 * 2. **装配透传端到端（RED）**：真实 desktop 装配（accountRuntimeWiring 法则 7 +
 *    桥服务端）把 resolver 面的 offer 读取半透传给 intent 运行时 —— 经真实桥的
 *    discover_routes 面回答注册表声明的真实补偿（compensationTotal 逐字反映）
 *    与 commitmentsOutstanding，不再默认零。
 *
 * 装配级：真实桥服务端 + 真实 intent 运行时 + 配对端口；offer 经 wave F 注册表
 * declare（与 payswap-production-offer-economics.test.ts 同款两阶段）。typed seam
 * 注记：GREEN 把 resolveParticipantOffers 提升为 resolver/依赖契约字段；RED 经
 * 双重断言注入（只量行为差，不制造类型噪音）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPayswapReaderBridgeClient } from "@zcode/shared/payswap";
import {
  createPayswapOfferRegistry,
  payswapCapabilityRecordSchema,
  setDataBaseDir,
} from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { createPayswapProductionIntentResolvers } from "../src/main/payswap/intentEvidenceResolvers.js";
import { afterEach, describe, expect, it } from "vitest";

const FIXED_NOW = "2026-12-02T09:00:00.000Z";
const T0 = new Date(Date.parse(FIXED_NOW) - 5 * 60_000).toISOString();

const createdDirs: string[] = [];
const openServers: Array<{ stop(): void }> = [];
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
      source: "provider-read-back" as const,
      verifiedAt: T0,
    },
    acceptances: [{ rail: { class: "psp_internal" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft(recipientId: string, amount: string) {
  return {
    description: `wire ${amount} USD to ${recipientId}`,
    kind: "send" as const,
    amount,
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId,
    purpose: { code: "family_support" },
  };
}

function participantEvidence(participantId: string) {
  return {
    kind: "participant-capability" as const,
    participantId,
    financialRole: "rail_bridge" as const,
    verifiedCapability: { evidenceRef: `ev-${participantId}`, source: "participant-account-evidence" as const, verifiedAt: T0 },
    authority: { scope: "route-legs" as const },
    availability: { status: "available" as const, evidenceRef: `ev-${participantId}-avail`, observedAt: T0 },
    freshnessBoundMs: 3_600_000,
  };
}

function offerFor(routeId: string, compensation: string) {
  return {
    participant: participantEvidence("part-v4-1"),
    legIds: [`${routeId}:leg-1`],
    compensation: { value: compensation, currency: "USD" },
    evidenceRefs: ["offer-evidence-part-v4-1"],
    status: "proposed" as const,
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

const SCOPE = { principalId: "principal-v4", workspaceKey: "ws-v4" };
const SCOPES: Record<string, { principalId: string; workspaceKey: string } | null> = {
  "sess-v4": SCOPE,
};

type DesktopRuntimeOptions = Parameters<typeof createPayswapDesktopAccountRuntime>[0];

function assembleWiring(offersByRouteId: Map<string, readonly object[]>) {
  const dir = mkdtemp(join(tmpdir(), "payswap-offer-wiring-")).then(async (dir) => {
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
      intentResolvers: {
        resolvePrincipal: (sessionId: string) => SCOPES[sessionId] ?? null,
        resolveSenderCapability: (senderConnectionId: string) => capabilityRecord(senderConnectionId),
        resolveRecipientEvidence: (recipientId: string) =>
          recipientId.startsWith("party-") ? recipientEvidence(recipientId) : null,
        // GREEN 把该 reader 提升为 resolver/依赖契约字段；RED 阶段经双重断言注入。
        resolveParticipantOffers: (routeId: string) => offersByRouteId.get(routeId) ?? [],
      } as unknown as NonNullable<DesktopRuntimeOptions["intentResolvers"]>,
    });
    const [serverPort, clientPort] = createPairedPorts();
    const server = runtime.serve(serverPort);
    openServers.push(server);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
    openClients.push(client);
    return client;
  });
  return dir;
}

describe("wave V4 production offer wiring (desktop main)", () => {
  it("the real desktop assembly threads the host offer registry reader into the intent runtime — route face answers actual proposed compensation end to end", async () => {
    const offersByRouteId = new Map<string, readonly object[]>();
    const client = await assembleWiring(offersByRouteId);
    const compiled = await client.compileIntent(sendDraft("party-1", "100.00"), "sess-v4", SCOPE);
    if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);

    const first = await client.discoverRoutes(compiled.intentId, "sess-v4", SCOPE);
    if (first.kind !== "routes") throw new Error(`expected routes, got ${JSON.stringify(first)}`);
    const routeId = (first.candidates[0] as { routeId: string }).routeId;
    expect(routeId.startsWith("direct:")).toBe(true);

    // 生产 offer 注册表（wave F）：declare → 宿主按 routeId 现取 latest。
    const registry = createPayswapOfferRegistry();
    const declared = registry.declare(offerFor(routeId, "2.50"), routeId);
    offersByRouteId.set(routeId, [declared]);

    const second = await client.discoverRoutes(compiled.intentId, "sess-v4", SCOPE);
    if (second.kind !== "routes") throw new Error(`expected routes, got ${JSON.stringify(second)}`);
    const evaluation = second.evaluation as {
      verdicts: Array<{ feasible: boolean; commitmentsOutstanding: boolean; cost: { compensationTotal: string } }>;
    };
    expect(evaluation.verdicts.length).toBeGreaterThan(0);
    const verdict = evaluation.verdicts[0]!;
    expect(verdict.cost.compensationTotal).toBe("2.50");
    expect(verdict.commitmentsOutstanding).toBe(true);
  });

  it("the production intent resolver factory carries the host offer registry reader when an evidence source is supplied", () => {
    // 工厂 seam 单独证明：不经桥，直接驱动生产 resolver 工厂。
    const consultedRouteIds: string[] = [];
    const deps = {
      getAccountService: () => Promise.reject(new Error("not consulted in this battery")),
      now: () => FIXED_NOW,
      resolveParticipantOffers: (routeId: string) => {
        consultedRouteIds.push(routeId);
        return [];
      },
    } as unknown as Parameters<typeof createPayswapProductionIntentResolvers>[0];
    const resolvers = createPayswapProductionIntentResolvers(deps);
    const reader = (resolvers as { resolveParticipantOffers?: (routeId: string) => readonly object[] })
      .resolveParticipantOffers;
    expect(typeof reader).toBe("function");
    reader!("direct:probe");
    expect(consultedRouteIds).toEqual(["direct:probe"]);
  });
});
