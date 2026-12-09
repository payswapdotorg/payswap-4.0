/**
 * PaySwap P8 wave I-b-1 —— control surface 桥 op + desktop 生产接线电池
 * （shared CONTRACT「P8 wave I-b-1」2026-12-07 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现 —— integrated checklist §1.1 + §1.2）：
 * 1. **additive 版本化臂**：`control_surface` op 加入 reader-bridge 闭集请求集
 *    （workspace_overview 同款）—— 值 = wave I-a assemble 结果 wire 形状，两端各校。
 * 2. **admission 四类臂**：valid（值端到端往返）/ malformed（畸形消息静默忽略 ——
 *    桥法则 4）/ hostile（伪造 scope 形状忽略）/ unauthorized（非属主 principal →
 *    face 抛出 → reader_error）。
 * 3. **诚实 face 缺席**：face 未接线 → reader_error（配置事实，不伪装 timeout）。
 * 4. **权威裁决 = typed 值**：受保护读门拒绝（never_opted_in / opted_out / revoked）
 *    = refused 臂原值上网（永不吞成 reader_error）。
 * 5. **身份违规 = 抛出**：非属主 principal 在触达任何 store/凭据之前抛出（法则 8 原样）。
 * 6. **durable 供给**：candidates 恒自 durable 投影（listIntentProjections）；recipient
 *    证据恒自 durable resolveRecipientRecord；execution 快照经注入读取面（缺席 =
 *    诚实 none）；journey 快照缺席 = 诚实空（永不伪造 authorized）。
 *
 * RED = 特征缺席：客户端 controlSurface 方法尚未存在 → S 臂 not-a-function；
 * `control_surface` op 尚不在闭集（raw-post 请求被桥法则 4 静默忽略）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  createPayswapReaderBridgeClient,
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_READER_BRIDGE_REQUEST_KIND,
  servePayswapReaderBridge,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import {
  createPayswapDurableStateStore,
  payswapDurableStateDatabasePath,
  setDataBaseDir,
} from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-12-07T17:00:00.000Z";
const WORKSPACE = "ws-i1";
// 属主 = 本地桌面主体（法则 8 属主门原样 —— production 的 resolvedScope.principalId
// 恒为该常量；RED 电池原 fixture 值「principal-i1」与属主门法则不一致，随 merge 后
// 立法逐字对齐 —— 断言意图不变：属主应答、非属主抛出）。
const PRINCIPAL = PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID;
const PRINCIPAL_OTHER = "principal-other";
const SCOPE = { principalId: PRINCIPAL, workspaceKey: WORKSPACE };
const SCOPE_OTHER = { principalId: PRINCIPAL_OTHER, workspaceKey: WORKSPACE };
const INTENT_ID_1 = "0193b2a6-8f5e-7000-8000-000000000001";
const INTENT_ID_2 = "0193b2a6-8f5e-7000-8000-000000000002";

const MATERIAL = JSON.stringify({
  displayName: "I-b Recipient",
  destinations: [{ rail: { class: "card" }, currency: "USD" }],
});
const ACCEPTANCES = JSON.stringify([{ rail: { class: "card" } }]);

const createdDirs: string[] = [];
const openServers: PayswapReaderBridgeServer[] = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];
const openStores: Array<ReturnType<typeof createPayswapDurableStateStore>> = [];
const openRuntimes: Array<{ dispose: () => void }> = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  // 受监督运行时的 durable 装配（法则 6/9 持库）先于目录删除关闭（Windows 句柄）。
  for (const runtime of openRuntimes.splice(0)) {
    try {
      runtime.dispose();
    } catch {
      // 清理尽力而为。
    }
  }
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // 清理尽力而为。
    }
  }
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
        id: "acct_1QxIb1",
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

async function assembleWiring(options?: {
  executionSnapshots?: (intentId: string) =>
    | {
        readonly eligibilityPassed: boolean;
        readonly provisioned: boolean;
      }
    | undefined;
}) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-wiring-control-surface-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: recordingApiClient(stripeHandler),
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: { now: () => NOW },
    ...(options?.executionSnapshots === undefined
      ? {}
      : { controlSurfaceOptions: { executionSnapshots: options.executionSnapshots } }),
  });
  openRuntimes.push(runtime);
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  // seed 库 = 受监督运行时的同一 durable 文件（getZCodeDataRootDir = <base>/.zcode；
  // 路径派生用仓库单一实现，不在电池里手写格式）。
  const seedStore = createPayswapDurableStateStore({
    databasePath: payswapDurableStateDatabasePath(join(dir, ".zcode")),
  });
  openStores.push(seedStore);
  return { client, clientPort, seedStore };
}

/** §7 读缝 setup：opt-in 迁移 + 首次披露（门 allowed 的唯一路径）。 */
function optInSeed(store: ReturnType<typeof createPayswapDurableStateStore>): void {
  expect(
    store.recordProtectedDataTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "opted-in",
      at: NOW,
      reason: "user consent recorded",
    }),
  ).toMatchObject({ status: "recorded" });
  expect(
    store.recordProtectedDataDisclosure({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      subject: "balance-detail",
      disclosedAt: NOW,
    }),
  ).toMatchObject({ status: "recorded", firstDisclosure: true });
}

/** durable 意图投影 seed（行键一致法则：intentJson 携带行 intentId）。 */
function declareIntentSeed(
  store: ReturnType<typeof createPayswapDurableStateStore>,
  overrides?: { readonly intentId?: string; readonly recipientId?: string },
): string {
  const intentId = overrides?.intentId ?? INTENT_ID_1;
  expect(
    store.declareIntent({
      principalId: PRINCIPAL,
      intentId,
      intentRevision: 1,
      factsDigest: `digest-${intentId}`,
      declaredAt: NOW,
      projection: {
        intentJson: JSON.stringify({
          intentId,
          kind: "send",
          recipientId: overrides?.recipientId ?? null,
        }),
        queryJson: "{}",
        scopeJson: "{}",
        provenanceJson: "{}",
        workspaceId: WORKSPACE,
      },
    }),
  ).toMatchObject({ status: "declared" });
  return intentId;
}

/** durable recipient 声明 + 独立验证 seed（verified 的唯一路径）。 */
function verifyRecipientSeed(store: ReturnType<typeof createPayswapDurableStateStore>): void {
  expect(
    store.declareRecipient({
      workspaceId: WORKSPACE,
      recipientId: "recipient-1",
      principalId: PRINCIPAL,
      materialJson: MATERIAL,
      declaredAt: NOW,
    }),
  ).toMatchObject({ status: "declared" });
  expect(
    store.verifyRecipient({
      workspaceId: WORKSPACE,
      recipientId: "recipient-1",
      revision: 1,
      verificationId: "verif-1",
      evidenceRef: "ev-ib1-1",
      source: "provider-read-back",
      verifiedAt: NOW,
      acceptancesJson: ACCEPTANCES,
      freshnessBoundMs: 3_600_000,
      verifiedBy: PRINCIPAL,
    }),
  ).toMatchObject({ status: "verified" });
}

// ---------------------------------------------------------------------------

describe("P8 wave I-b-1 —— control surface 桥 op + desktop 生产接线（checklist §1.1+§1.2）", () => {
  it("S1 valid admission：control_surface 端到端回答 wave I-a assemble 结果（空候选集恰形）", async () => {
    const { client, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(result).toEqual({
      status: "ok",
      surface: {
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        generatedAt: NOW,
        items: [],
      },
    });
  });

  it("S2 malformed admission：畸形消息静默忽略（桥法则 4）—— 有效基线照答后无第二响应", async () => {
    const { client, clientPort, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    const valid = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(valid.status).toBe("ok");
    const rawResponses: unknown[] = [];
    const unsubscribe = clientPort.subscribe((message) => {
      rawResponses.push(message);
    });
    const malformedMessages = [
      // kind 缺失
      { callId: "m1", op: "control_surface", sessionId: "sess-i1", resolvedScope: SCOPE },
      // 未知 op
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "m2",
        op: "control_surface_extra",
        sessionId: "sess-i1",
        resolvedScope: SCOPE,
      },
      // 多余键（strict）
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "m3",
        op: "control_surface",
        sessionId: "sess-i1",
        resolvedScope: SCOPE,
        extra: true,
      },
    ];
    for (const malformed of malformedMessages) {
      clientPort.post(malformed);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    unsubscribe();
    expect(rawResponses).toEqual([]);
  });

  it("S3 hostile admission：伪造 scope 形状（空 principalId / workspaceKey 缺失）静默忽略", async () => {
    const { client, clientPort, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    const valid = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(valid.status).toBe("ok");
    const rawResponses: unknown[] = [];
    const unsubscribe = clientPort.subscribe((message) => {
      rawResponses.push(message);
    });
    const hostileMessages = [
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h1",
        op: "control_surface",
        sessionId: "sess-i1",
        resolvedScope: { principalId: "", workspaceKey: WORKSPACE },
      },
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h2",
        op: "control_surface",
        sessionId: "sess-i1",
        resolvedScope: { principalId: PRINCIPAL },
      },
    ];
    for (const hostile of hostileMessages) {
      clientPort.post(hostile);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    unsubscribe();
    expect(rawResponses).toEqual([]);
  });

  it("S4 unauthorized：非属主 principal → face 在触达任何 store 之前抛出 → reader_error", async () => {
    const { client, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    await expect(
      client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE_OTHER }),
    ).rejects.toThrow(/reader_error/);
  });

  it("S5 诚实 face 缺席：未接线 controlSurfaceReader → reader_error（配置事实，不伪装 timeout）", async () => {
    const [serverPort, clientPort] = createPairedPorts();
    const server = servePayswapReaderBridge({
      port: serverPort,
      accountOverviewReader: async () => [],
      accountDetailReader: async () => {
        throw new Error("unused in this arm");
      },
    });
    openServers.push(server);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 2_000 });
    openClients.push(client);
    await expect(
      client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE }),
    ).rejects.toThrow(/reader_error/);
  });

  it("S6 权威裁决 = typed 值：门拒绝三态（never-opted-in / opted-out / revoked）原值上网，永不 reader_error", async () => {
    // never-opted-in（全新库）
    {
      const { client } = await assembleWiring();
      const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
      expect(result).toEqual({ status: "refused", code: "protected_data_never_opted_in" });
    }
    // opted-out
    {
      const { client, seedStore } = await assembleWiring();
      optInSeed(seedStore);
      expect(
        seedStore.recordProtectedDataTransition({
          workspaceId: WORKSPACE,
          principalId: PRINCIPAL,
          transition: "opted-out",
          at: "2026-12-07T17:01:00.000Z",
          reason: "user opt-out",
        }),
      ).toMatchObject({ status: "recorded" });
      const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
      expect(result).toEqual({ status: "refused", code: "protected_data_opted_out" });
    }
    // revoked
    {
      const { client, seedStore } = await assembleWiring();
      optInSeed(seedStore);
      expect(
        seedStore.recordProtectedDataTransition({
          workspaceId: WORKSPACE,
          principalId: PRINCIPAL,
          transition: "revoked",
          at: "2026-12-07T17:02:00.000Z",
          reason: "credential revoked",
        }),
      ).toMatchObject({ status: "recorded" });
      const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
      expect(result).toEqual({ status: "refused", code: "protected_data_revoked" });
    }
  });

  it("S7 durable 供给：durable 意图投影 → candidate-route item（basis 九域诚实缺省 —— I-a 更正九域）", async () => {
    const { client, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    const intentId = declareIntentSeed(seedStore);
    const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(result).toEqual({
      status: "ok",
      surface: {
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        generatedAt: NOW,
        items: [
          {
            intentId,
            kind: "send",
            displayState: "candidate-route",
            basis: {
              routePresent: false,
              recipientVerified: false,
              grantPresent: false,
              consentOutstanding: false,
              consentRefused: false,
              offerOutstanding: false,
              executionStage: "none",
              reconciliationVerdict: null,
              recipientRefusalCode: null,
            },
          },
        ],
      },
    });
  });

  it("S8 durable recipient 读半：durable 验证 recipient → evidence-backed（recipientVerified 真）", async () => {
    const { client, seedStore } = await assembleWiring();
    optInSeed(seedStore);
    verifyRecipientSeed(seedStore);
    const intentId = declareIntentSeed(seedStore, { recipientId: "recipient-1" });
    const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items).toHaveLength(1);
    expect(result.surface.items[0]?.intentId).toBe(intentId);
    expect(result.surface.items[0]?.displayState).toBe("evidence-backed");
    expect(result.surface.items[0]?.basis.recipientVerified).toBe(true);
  });

  it("S9 execution 快照注入：host 执行权威快照 → execution-not-provisioned（eligible-unprovisioned）", async () => {
    const { client, seedStore } = await assembleWiring({
      executionSnapshots: (intentId) =>
        intentId === INTENT_ID_1 ? { eligibilityPassed: true, provisioned: false } : undefined,
    });
    optInSeed(seedStore);
    const intentId = declareIntentSeed(seedStore);
    const result = await client.controlSurface({ sessionId: "sess-i1", resolvedScope: SCOPE });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items).toHaveLength(1);
    expect(result.surface.items[0]?.intentId).toBe(intentId);
    expect(result.surface.items[0]?.displayState).toBe("execution-not-provisioned");
    expect(result.surface.items[0]?.basis.executionStage).toBe("eligible-unprovisioned");
  });
});
