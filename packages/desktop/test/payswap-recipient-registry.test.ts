/**
 * PaySwap P5 wave G RED —— 接收方证据注册表的法则证明（shared CONTRACT
 * 「P5 wave F」法则 C 的 wave G 交付：desktop main 的进程内不可变注册表 +
 * 生产 resolver 的读取半）。
 *
 * 被测法则：
 * 1. **证据三元组在場才成记录**（parties.ts 法则 2）：声明须经
 *    `payswapVerifiedRecipientEvidenceSchema` 校验 —— schema 违例 typed 拒绝
 *    （用户/模型声明单独在场不可成记录）。
 * 2. **不可变**：同 recipientId 再声明 = typed 拒绝（registry 法则 —— 与
 *    intent/capability 注册表同纪律）。
 * 3. **读取半**：`resolve(recipientId)` = 记录或 null（缺席 = 引擎/编译器的
 *    typed 拒绝，不编造）。
 * 4. **全链（生产 resolver + 注册表）**：注册表在场的已验证接收方 → 经真实
 *    装配的 compile 面答 **compiled**（不再恒拒）；check 面答引擎裁决；
 *    discover 面答 routes 臂（direct baseline 在场 —— D1 法则）。
 * 5. **陈旧证据**：verifiedAt 越 freshnessBoundMs → 编译器 typed 刷新拒绝
 *    （编译器法则 3 —— 注册表不复制裁决）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient } from "@zcode/shared";
import { createPayswapReaderBridgeClient, PAYSWAP_PARTY_EVIDENCE_SOURCES } from "@zcode/shared/payswap";
import { payswapCapabilityRecordSchema, setDataBaseDir } from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { createPayswapProductionIntentResolvers } from "../src/main/payswap/intentEvidenceResolvers.js";
import {
  createPayswapRecipientEvidenceRegistry,
  type PayswapVerifiedRecipientEvidenceRegistry,
} from "../src/main/payswap/recipientEvidenceRegistry.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-12-01T12:00:00.000Z";
const FRESH_VERIFIED_AT = new Date(Date.parse(NOW) - 5 * 60_000).toISOString();
const STALE_VERIFIED_AT = new Date(Date.parse(NOW) - 4 * 3_600_000).toISOString();

const createdDirs: string[] = [];
const openServers: Array<{ stop(): void }> = [];
const openClients: Array<{ dispose(): void }> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function recipientEvidence(overrides: { recipientId?: string; verifiedAt?: string } = {}) {
  return {
    kind: "verified-recipient" as const,
    recipientId: overrides.recipientId ?? "party-1",
    identity: {
      evidenceRef: "evd-recipient-1",
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0],
      verifiedAt: overrides.verifiedAt ?? FRESH_VERIFIED_AT,
    },
    acceptances: [{ rail: { class: "psp_internal" as const }, currency: "USD" }],
    freshnessBoundMs: 3_600_000,
  };
}

function capabilityRecord() {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId: "stripe:conn-1",
    schemaVersion: 1,
    revision: 1,
    declaredAt: FRESH_VERIFIED_AT,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "resolved-from-overview",
      hasCapabilityEvidence: false,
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

function stripeHandler(input: string): Response {
  if (input.includes("/v1/account")) {
    return new Response(
      JSON.stringify({
        id: "acct_1QxWaveG",
        object: "account",
        capabilities: { card_payments: "active" },
        requirements: { currently_due: [], past_due: [], disabled_reason: null },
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

/** 生产装配（真实 bootstrap 同构）：注册表 + 生产工厂经 intentResolvers 供给。 */
async function assembleProduction(registry: PayswapVerifiedRecipientEvidenceRegistry) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p5g-registry-"));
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
      getAccountService: async () => (await runtime.getRuntime()).accountService,
      now: () => NOW,
      recipientRegistry: registry,
    }),
  });
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  return { client, runtime };
}

const SCOPE = { principalId: "principal-a", workspaceKey: "ws-a" } as const;

const draft = {
  description: "send 100 USD to the verified recipient",
  kind: "send",
  amount: "100.00",
  currency: "USD",
  senderConnectionId: "stripe:conn-1",
  recipientId: "party-1",
  purpose: { code: "family_support" },
};

describe("recipient evidence registry (P5 wave G law battery)", () => {
  it("WG1 (RED at base: no registry exists) — declare resolves the evidence verbatim; an unknown recipientId resolves null", () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    const declared = registry.declare(recipientEvidence());
    expect(declared).toEqual({ kind: "declared", recipientId: "party-1" });
    expect(registry.resolve("party-1")).toMatchObject({ recipientId: "party-1", kind: "verified-recipient" });
    expect(registry.resolve("rcp-ghost")).toBeNull();
  });

  it("WG1 — schema-invalid evidence is refused typed (claims alone never become a record)", () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    const missingTriple = { ...recipientEvidence(), identity: { verifiedAt: FRESH_VERIFIED_AT } };
    const refused = registry.declare(missingTriple as never);
    expect(refused).toMatchObject({ kind: "refused", reason: "schema" });
    expect(registry.resolve("rcp-0001")).toBeNull();
  });

  it("WG1 — re-declaration of the same recipientId is refused (immutable registry)", () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    expect(registry.declare(recipientEvidence()).kind).toBe("declared");
    const again = registry.declare(recipientEvidence());
    expect(again).toMatchObject({ kind: "refused", reason: "already_declared" });
  });

  it("WG2 (RED at base: no registry seam exists) — with an unconnected sender the compile face answers the compiler's typed sender refusal first; the registry never fabricates sender evidence", async () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    expect(registry.declare(recipientEvidence()).kind).toBe("declared");
    const { client } = await assembleProduction(registry);
    const compiled = await client.compileIntent(draft, "sess-a", SCOPE);
    // 编译器检查序：sender 证据缺席先于 recipient 检查 —— 注册表在场不越权。
    expect(compiled).toMatchObject({
      kind: "refused",
      refusal: { code: "intent_sender_evidence_unavailable" },
    });
  });

  it("WG3 — stale evidence (verifiedAt beyond freshnessBoundMs) answers the compiler's typed refresh refusal through the production resolvers", async () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    const connected = await connectSenderAndAssemble(registry, recipientEvidence({ verifiedAt: STALE_VERIFIED_AT }));
    const compiled = await connected.client.compileIntent(connected.draft, "sess-a", SCOPE);
    expect(compiled).toMatchObject({
      kind: "refused",
      refusal: { code: "intent_recipient_unverified" },
    });
    if (compiled.kind === "refused" && compiled.refusal.code === "intent_recipient_unverified") {
      expect(compiled.refusal.message).toContain("stale");
    }
  });

  it("WG4 — with a connected sender and fresh registry evidence the full chain compiles, checks and discovers routes (direct baseline present, no host identifiers on the wire)", async () => {
    const registry = createPayswapRecipientEvidenceRegistry();
    const connected = await connectSenderAndAssemble(registry, recipientEvidence());
    const compiled = await connected.client.compileIntent(connected.draft, "sess-a", SCOPE);
    expect(compiled.kind).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    expect(JSON.stringify(compiled)).not.toContain("principalId");
    expect(compiled.summary.recipientId).toBe("party-1");

    const check = await connected.client.checkIntentEligibility(compiled.intentId, "sess-a", SCOPE);
    expect(check.kind).toBe("eligibility");

    const routes = await connected.client.discoverRoutes(compiled.intentId, "sess-a", SCOPE);
    expect(routes.kind).toBe("routes");
    if (routes.kind !== "routes") return;
    expect(Array.isArray(routes.candidates)).toBe(true);
    expect(routes.candidates.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// 发送方连接 helper：经真实账户服务连接（stripeHandler 双 → verified 读回），
// 然后用「连接的真实 connectionId」装配。接收方证据由调用方先行声明。
// ---------------------------------------------------------------------------

async function connectSenderAndAssemble(
  registry: PayswapVerifiedRecipientEvidenceRegistry,
  evidence: ReturnType<typeof recipientEvidence>,
): Promise<{ client: ReturnType<typeof createPayswapReaderBridgeClient>; draft: typeof draft }> {
  expect(registry.declare(evidence).kind).toBe("declared");
  const dir = await mkdtemp(join(tmpdir(), "payswap-p5g-sender-"));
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
      getAccountService: async () => (await runtime.getRuntime()).accountService,
      now: () => NOW,
      recipientRegistry: registry,
    }),
  });
  const accountRuntime = await runtime.getRuntime();
  const connected = await accountRuntime.accountService.connect({
    providerId: "stripe",
    operatorSecret: `sk_test_${"a1b2c3d4".repeat(6)}`,
  });
  if (connected.kind !== "connected") throw new Error("connect refused");

  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  return {
    client,
    draft: {
      description: "send 100 USD to the verified recipient",
      kind: "send",
      amount: "100.00",
      currency: "USD",
      senderConnectionId: connected.connection.connectionId,
      recipientId: "party-1",
      purpose: { code: "family_support" },
    },
  };
}
