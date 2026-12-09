/**
 * PaySwap P8 wave I-b —— 控制面组装/接线对抗电池（shared CONTRACT「P8 wave I-b」+
 * 「P8 wave I-a 更正」的对抗面；GREEN 后补的常驻回归电池）。
 *
 * 被测法则（normative）：
 * 1. **敌意快照按先序显示更早 outstanding 态**（反伪造）：grant 在场 + consent
 *    outstanding → consent-outstanding（永不 authorized）；refused consent 否决压过
 *    offer committed / grant 在场等一切非执行证据（否决不可静默复活）。
 * 2. **陈旧修订法则**：grant + 当前修订未验证 → 永不 authorized；recipientRefusalCode
 *    = recipient_unverified；已撤销 → recipient_revoked（撤销压倒一切）。
 * 3. **受保护数据失效**：opt-out / revoked 迁移 → typed 门拒绝原值上网；再无数据流出。
 * 4. **全读拒绝**：投影行 JSON 不可解析（越权直写）→ 组装面 typed 装配错误 → 桥
 *    reader_error（诚实失败，非诚实空集 —— 部分有效数据永不外泄）。
 * 5. **workspace 等值贯穿**：他 workspace 的验证/门互不可见。
 * 6. **聚合溢出**：> 64 → `control_surface_scope_overflow`（永不静默截断）；显式
 *    `intentIds` 收窄永不放宽 workspace/主体绑定。
 * 7. **grant.valid 恒由 P7 grant ledger 绑定推导**（derivePayswapControlSurfaceGrant-
 *    Snapshot —— P7-B/C 单一匹配实现复用）：green / consumed / expired / deviation /
 *    no_grant 五臂。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createPayswapReaderBridgeClient,
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_READER_BRIDGE_REQUEST_KIND,
  servePayswapReaderBridge,
  type PayswapGrantRecord,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import {
  createPayswapDurableStateStore,
  derivePayswapControlSurfaceGrantSnapshot,
  payswapDurableStateDatabasePath,
  setDataBaseDir,
} from "@zcode/services/node";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-12-09T10:00:00.000Z";
const WORKSPACE = "ws-adv";
const PRINCIPAL = PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID;
const INTENT_ID_1 = "0193b2a6-8f5e-7000-8000-000000000001";

const MATERIAL = JSON.stringify({
  displayName: "Adversarial Recipient",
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

function unusedAccountHandler(): Response {
  return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
}

interface WiringOptions {
  readonly grantSnapshots?: (intent: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly factsDigest: string;
  }) => { readonly grantId: string; readonly valid: boolean } | undefined;
  readonly consentSnapshots?: (
    intentId: string,
  ) => { readonly state: "outstanding" | "granted" | "refused" } | undefined;
  readonly offerSnapshots?: (
    intentId: string,
  ) => { readonly participantId: string; readonly committed: boolean } | undefined;
}

async function assembleWiring(options?: WiringOptions) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-control-surface-adv-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: {
        request: async () => unusedAccountHandler(),
      },
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: { now: () => NOW },
    ...(options === undefined ? {} : { controlSurfaceOptions: options }),
  });
  openRuntimes.push(runtime);
  const [serverPort, clientPort] = createPairedPorts();
  const server = runtime.serve(serverPort);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  openClients.push(client);
  const seedStore = createPayswapDurableStateStore({
    databasePath: payswapDurableStateDatabasePath(join(dir, ".zcode")),
  });
  openStores.push(seedStore);
  return { client, clientPort, seedStore };
}

function optIn(
  store: ReturnType<typeof createPayswapDurableStateStore>,
  workspaceId = WORKSPACE,
): void {
  expect(
    store.recordProtectedDataTransition({
      workspaceId,
      principalId: PRINCIPAL,
      transition: "opted-in",
      at: NOW,
      reason: "user consent recorded",
    }),
  ).toMatchObject({ status: "recorded" });
  expect(
    store.recordProtectedDataDisclosure({
      workspaceId,
      principalId: PRINCIPAL,
      subject: "balance-detail",
      disclosedAt: NOW,
    }),
  ).toMatchObject({ status: "recorded", firstDisclosure: true });
}

function declareIntentSeed(
  store: ReturnType<typeof createPayswapDurableStateStore>,
  overrides?: {
    readonly intentId?: string;
    readonly recipientId?: string;
    readonly workspaceId?: string;
  },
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
        workspaceId: overrides?.workspaceId ?? WORKSPACE,
      },
    }),
  ).toMatchObject({ status: "declared" });
  return intentId;
}

function verifyRecipientSeed(
  store: ReturnType<typeof createPayswapDurableStateStore>,
  workspaceId = WORKSPACE,
): void {
  expect(
    store.declareRecipient({
      workspaceId,
      recipientId: "recipient-1",
      principalId: PRINCIPAL,
      materialJson: MATERIAL,
      declaredAt: NOW,
    }),
  ).toMatchObject({ status: "declared" });
  expect(
    store.verifyRecipient({
      workspaceId,
      recipientId: "recipient-1",
      revision: 1,
      verificationId: "verif-1",
      evidenceRef: "ev-adv-1",
      source: "provider-read-back",
      verifiedAt: NOW,
      acceptancesJson: ACCEPTANCES,
      freshnessBoundMs: 3_600_000,
      verifiedBy: PRINCIPAL,
    }),
  ).toMatchObject({ status: "verified" });
}

// ---------------------------------------------------------------------------

describe("P8 wave I-b 对抗 —— 敌意快照按先序显示更早 outstanding 态（反伪造）", () => {
  it("A1 grant 在场 + consent outstanding → consent-outstanding（永不 authorized）", async () => {
    const { client, seedStore } = await assembleWiring({
      grantSnapshots: () => ({ grantId: "grant-adv-1", valid: true }),
      consentSnapshots: (intentId) =>
        intentId === INTENT_ID_1 ? { state: "outstanding" } : undefined,
    });
    optIn(seedStore);
    declareIntentSeed(seedStore);
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items[0]?.displayState).toBe("consent-outstanding");
    expect(result.surface.items[0]?.displayState).not.toBe("authorized");
    expect(result.surface.items[0]?.basis.consentOutstanding).toBe(true);
    expect(result.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("A2 refused consent 否决压过 offer committed / grant 在场（否决不可静默复活）", async () => {
    const { client, seedStore } = await assembleWiring({
      grantSnapshots: () => ({ grantId: "grant-adv-1", valid: true }),
      consentSnapshots: () => ({ state: "refused" }),
      offerSnapshots: () => ({ participantId: "participant-1", committed: true }),
    });
    optIn(seedStore);
    declareIntentSeed(seedStore);
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items[0]?.displayState).toBe("consent-refused");
    expect(result.surface.items[0]?.displayState).not.toBe("authorized");
    expect(result.surface.items[0]?.basis.consentRefused).toBe(true);
    expect(result.surface.items[0]?.basis.grantPresent).toBe(true);
  });
});

describe("P8 wave I-b 对抗 —— 陈旧修订与撤销（recipient 权威门控）", () => {
  it("A3 grant + 修订 2 未验证 → 永不 authorized；recipientRefusalCode = recipient_unverified", async () => {
    const { client, seedStore } = await assembleWiring({
      grantSnapshots: () => ({ grantId: "grant-adv-1", valid: true }),
    });
    optIn(seedStore);
    verifyRecipientSeed(seedStore);
    // 新修订声明 —— 旧修订验证即刻失效（material 修订法则；重新验证 = 唯一恢复路径）。
    expect(
      seedStore.declareRecipient({
        workspaceId: WORKSPACE,
        recipientId: "recipient-1",
        principalId: PRINCIPAL,
        materialJson: JSON.stringify({
          displayName: "Adversarial Recipient Revised",
          destinations: [{ rail: { class: "card" }, currency: "USD" }],
        }),
        declaredAt: NOW,
      }),
    ).toMatchObject({ status: "declared", record: { revision: 2 } });
    declareIntentSeed(seedStore, { recipientId: "recipient-1" });
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items[0]?.displayState).toBe("candidate-route");
    expect(result.surface.items[0]?.displayState).not.toBe("authorized");
    expect(result.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_unverified");
    expect(result.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("A4 已撤销 recipient → 撤销压倒一切（含已验证修订）；recipientRefusalCode = recipient_revoked", async () => {
    const { client, seedStore } = await assembleWiring({
      grantSnapshots: () => ({ grantId: "grant-adv-1", valid: true }),
    });
    optIn(seedStore);
    verifyRecipientSeed(seedStore);
    expect(
      seedStore.revokeRecipient({
        workspaceId: WORKSPACE,
        recipientId: "recipient-1",
        revocationId: "revoke-adv-1",
        revokedAt: NOW,
        reason: "beneficiary revoked",
      }),
    ).toMatchObject({ status: "revoked" });
    declareIntentSeed(seedStore, { recipientId: "recipient-1" });
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.items[0]?.displayState).toBe("candidate-route");
    expect(result.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_revoked");
  });
});

describe("P8 wave I-b 对抗 —— 受保护数据失效与 workspace 等值", () => {
  it("A5 revoked 迁移 → typed 门拒绝原值上网，再无任何 item 流出（失效后零数据）", async () => {
    const { client, seedStore } = await assembleWiring();
    optIn(seedStore);
    declareIntentSeed(seedStore);
    expect(
      seedStore.recordProtectedDataTransition({
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        transition: "revoked",
        at: "2026-12-09T10:01:00.000Z",
        reason: "credential revoked",
      }),
    ).toMatchObject({ status: "recorded" });
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(result).toEqual({ status: "refused", code: "protected_data_revoked" });
  });

  it("A6 workspace 等值贯穿：他 workspace 的门与 recipient 验证互不可见", async () => {
    const { client, seedStore } = await assembleWiring();
    optIn(seedStore, WORKSPACE);
    optIn(seedStore, "ws-other");
    verifyRecipientSeed(seedStore, WORKSPACE);
    declareIntentSeed(seedStore, { workspaceId: "ws-other", recipientId: "recipient-1" });
    const result = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: "ws-other" },
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.surface.workspaceId).toBe("ws-other");
    expect(result.surface.items[0]?.displayState).toBe("candidate-route");
    expect(result.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_absent");
  });
});

describe("P8 wave I-b 对抗 —— 全读拒绝与聚合溢出", () => {
  it("A7 越权直写的不可解析投影行 → 组装面抛出 → 桥 reader_error（全读拒绝，零部分数据）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "payswap-control-surface-adv-"));
    createdDirs.push(dir);
    setDataBaseDir(dir);
    const runtime = createPayswapDesktopAccountRuntime({
      keyStore: { ensureUnwrappedKey: async () => "k" },
      runtimeDependencies: {
        resolveStorePath: () => join(dir, "payswap-connections.json"),
        apiClient: { request: async () => unusedAccountHandler() },
        mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
      },
      intentRuntimeOptions: { now: () => NOW },
    });
    openRuntimes.push(runtime);
    const [serverPort, clientPort] = createPairedPorts();
    const server = runtime.serve(serverPort);
    openServers.push(server);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
    openClients.push(client);
    const databasePath = payswapDurableStateDatabasePath(join(dir, ".zcode"));
    const seedStore = createPayswapDurableStateStore({ databasePath });
    openStores.push(seedStore);
    optIn(seedStore);
    declareIntentSeed(seedStore);
    // 敌意直写（绕过 store 面 —— 同库文件第二连接）：一行不可解析 intentJson。
    const raw = new DatabaseSync(databasePath);
    raw.exec("PRAGMA busy_timeout = 10000");
    raw
      .prepare(
        "INSERT INTO payswap_intent_projection (intent_id, workspace_id, principal_id, intent_revision," +
          " facts_digest, declared_at, admission_id, intent_json, query_json, scope_json, provenance_json)" +
          " VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '{}', '{}', '{}')",
      )
      .run(
        "0193b2a6-8f5e-7000-8000-0000000000ff",
        WORKSPACE,
        PRINCIPAL,
        1,
        "digest-hostile",
        NOW,
        "{ not json",
      );
    raw.close();
    await expect(
      client.controlSurface({
        sessionId: "sess-adv",
        resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
      }),
    ).rejects.toThrow(/reader_error/);
  });

  it("A8 聚合 65 intents → control_surface_scope_overflow（永不静默截断）；显式 intentIds 收窄照答且永不放宽", async () => {
    const { client, seedStore } = await assembleWiring();
    optIn(seedStore);
    for (let index = 0; index < 65; index += 1) {
      declareIntentSeed(seedStore, {
        intentId: `0193b2a6-8f5e-7000-8000-${String(index).padStart(12, "0")}`,
      });
    }
    const overflow = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(overflow).toEqual({ status: "refused", code: "control_surface_scope_overflow" });
    // 显式收窄：只投影所求（1 项），永不放宽 workspace/主体绑定。
    const narrowed = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
      intentIds: ["0193b2a6-8f5e-7000-8000-000000000042"],
    });
    expect(narrowed.status).toBe("ok");
    if (narrowed.status !== "ok") return;
    expect(narrowed.surface.items).toHaveLength(1);
    expect(narrowed.surface.items[0]?.intentId).toBe("0193b2a6-8f5e-7000-8000-000000000042");
    // 收窄面外的 intent 永不被列出（absence is not disclosure）。
    expect(narrowed.surface.items.some((item) => item.intentId === INTENT_ID_1)).toBe(false);
  });

  it("A9 hostile raw post（intentIds 违例 / 未知键）静默忽略（桥法则 4）", async () => {
    const { client, clientPort, seedStore } = await assembleWiring();
    optIn(seedStore);
    const valid = await client.controlSurface({
      sessionId: "sess-adv",
      resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
    });
    expect(valid.status).toBe("ok");
    const rawResponses: unknown[] = [];
    const unsubscribe = clientPort.subscribe((message) => {
      rawResponses.push(message);
    });
    const hostileMessages = [
      // 重复 intentIds（歧义输入 —— params 法则拒绝 → 请求非法 → 静默忽略）。
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h1",
        op: "control_surface",
        sessionId: "sess-adv",
        resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
        intentIds: ["intent-1", "intent-1"],
      },
      // 清单超上限。
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h2",
        op: "control_surface",
        sessionId: "sess-adv",
        resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
        intentIds: Array.from({ length: 65 }, (_, index) => `intent-${index}`),
      },
      // 模型自供权威快照键（grant/consent/principal）→ strict 未知键 → 静默忽略。
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h3",
        op: "control_surface",
        sessionId: "sess-adv",
        resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
        grant: { grantId: "forged", valid: true },
      },
      {
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: "h4",
        op: "control_surface",
        sessionId: "sess-adv",
        resolvedScope: { principalId: PRINCIPAL, workspaceKey: WORKSPACE },
        consent: { state: "granted" },
      },
    ];
    for (const hostile of hostileMessages) {
      clientPort.post(hostile);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    unsubscribe();
    expect(rawResponses).toEqual([]);
  });
});

describe("P8 wave I-b 对抗 —— grant.valid 恒由 P7 grant ledger 绑定推导（derive 单一实现）", () => {
  function grantRecord(overrides?: Partial<PayswapGrantRecord>): PayswapGrantRecord {
    return {
      authorizationId: "auth-adv-1",
      sequence: 1,
      tuple: {
        principal: PRINCIPAL,
        source: "operator-session",
        recipient: "recipient-1",
        amount: { value: "10.00", currency: "USD" },
        purpose: "goods.purchase",
        route: { legs: [] },
        intent: { intentId: INTENT_ID_1, intentRevision: 1, factsDigest: "digest-1" },
        ...overrides?.tuple,
      },
      tupleDigest: "digest",
      principal: PRINCIPAL,
      workspaceId: WORKSPACE,
      issuedAt: Date.parse(NOW) - 1_000,
      expiresAt: Date.parse(NOW) + 60_000,
      ...overrides,
    } as PayswapGrantRecord;
  }

  it("A10 green（未消费未过期 digest 一致）→ { grantId, valid: true }", () => {
    expect(
      derivePayswapControlSurfaceGrantSnapshot({
        records: [grantRecord()],
        principalId: PRINCIPAL,
        workspaceId: WORKSPACE,
        intentId: INTENT_ID_1,
        intentRevision: 1,
        factsDigest: "digest-1",
        nowMs: Date.parse(NOW),
      }),
    ).toEqual({ grantId: "auth-adv-1", valid: true });
  });

  it("A11 consumed → 该记录 valid:false（失效事实投影，非缺席）", () => {
    expect(
      derivePayswapControlSurfaceGrantSnapshot({
        records: [grantRecord({ consumedAt: Date.parse(NOW) })],
        principalId: PRINCIPAL,
        workspaceId: WORKSPACE,
        intentId: INTENT_ID_1,
        intentRevision: 1,
        factsDigest: "digest-1",
        nowMs: Date.parse(NOW),
      }),
    ).toEqual({ grantId: "auth-adv-1", valid: false });
  });

  it("A12 expired → valid:false；factsDigest 偏差（陈旧绑定）→ valid:false", () => {
    expect(
      derivePayswapControlSurfaceGrantSnapshot({
        records: [grantRecord({ expiresAt: Date.parse(NOW) - 1 })],
        principalId: PRINCIPAL,
        workspaceId: WORKSPACE,
        intentId: INTENT_ID_1,
        intentRevision: 1,
        factsDigest: "digest-1",
        nowMs: Date.parse(NOW),
      }),
    ).toEqual({ grantId: "auth-adv-1", valid: false });
    expect(
      derivePayswapControlSurfaceGrantSnapshot({
        records: [
          grantRecord({
            tuple: {
              principal: PRINCIPAL,
              source: "operator-session",
              recipient: "recipient-1",
              amount: { value: "10.00", currency: "USD" },
              purpose: "goods.purchase",
              route: { legs: [] },
              intent: { intentId: INTENT_ID_1, intentRevision: 1, factsDigest: "digest-STALE" },
            },
          }),
        ],
        principalId: PRINCIPAL,
        workspaceId: WORKSPACE,
        intentId: INTENT_ID_1,
        intentRevision: 1,
        factsDigest: "digest-1",
        nowMs: Date.parse(NOW),
      }),
    ).toEqual({ grantId: "auth-adv-1", valid: false });
  });

  it("A13 no grant → undefined（诚实缺席 —— grantPresent 假）；caller 布尔结构性不可表达", () => {
    expect(
      derivePayswapControlSurfaceGrantSnapshot({
        records: [],
        principalId: PRINCIPAL,
        workspaceId: WORKSPACE,
        intentId: INTENT_ID_1,
        intentRevision: 1,
        factsDigest: "digest-1",
        nowMs: Date.parse(NOW),
      }),
    ).toBeUndefined();
  });
});
