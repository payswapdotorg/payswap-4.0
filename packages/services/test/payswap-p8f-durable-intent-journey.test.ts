/**
 * PaySwap P8 wave F —— durable intent/provenance 投影电池（shared CONTRACT
 * 「P8 wave F」2026-12-06 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现 —— TL1 handoff §4 Finding B 强制行）：
 * 1. **完整投影持久化**：store.declareIntent 可选 projection 域（intentJson /
 *    queryJson / scopeJson / provenanceJson / workspaceId）与意图行在同一事务内
 *    检写；listIntentProjections({ workspaceId }) 按 workspace 等值读全。
 * 2. **admission 血统**：projection 行携带 admissionId；lookupIntentByAdmission
 *    重启后解析原始 intentId。
 * 3. **legacy face 原样**：无 projection 的 D-era 声明不产生投盛行。
 * 4. **fail-closed**：projection 与行键不一致 / JSON 不可解析 / workspaceId 空 →
 *    intent_projection_invalid（零行）；listIntentProjections 输入无效 →
 *    projection_input_invalid；任一行 JSON 篡改 → projection_unreadable（全读拒绝）。
 * 5. **事务原子性**：admission_unknown 回滚一切（零意图行、零投盛行）。
 * 6. **重启存活（Finding B 核心）**：新旅程实例 + 新 store 实例（同库文件）→
 *    构造播种（seedEntries）→ discoverJointOpportunities 找到与重启前相同的
 *    eligible 义务集（obligation intentId 集合与 factsDigest 逐字相等）。
 * 7. **workspace 隔离**：其它 workspace 的旅程实例读不到本 workspace 投盛行。
 * 8. **调用面零注入 / 零残留**：被拒声明零行；声明数 = 投盛行数（聚合永不携带
 *    任意外部数据）；组合面结构无外溢（恰三方法）。
 * 9. **同主体排除（重启后）**：caller 的其它同主体 send 意图不进 obligations。
 * 10. **不可覆写**：变更事实 = 新意图新行；原投盛行逐字不变。
 *
 * RED = 特征缺席：store 的 listIntentProjections、declareIntent 的 projection /
 * admissionId 投影臂、journey 的 durableIntents 端口与 runtime seedEntries 尚未
 * 存在 → S 臂 not-a-function / 行为缺席失败；J2 重启等价失败（进程内数组死亡）。
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createPayswapGrantLedger } from "@zcode/shared/payswap";
import {
  createPayswapDurableStateStore,
  createPayswapMultiPrincipalJourney,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityRecord,
  type PayswapOpportunityCandidate,
} from "@zcode/services/node";

const NOW = "2026-12-06T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p8f";

const SCOPE_1 = { principalId: "principal-1", workspaceKey: WORKSPACE };
const SCOPE_2 = { principalId: "principal-2", workspaceKey: WORKSPACE };
const SCOPE_3 = { principalId: "principal-3", workspaceKey: WORKSPACE };

const OWN_CONNECTIONS: Record<string, readonly string[]> = {
  "principal-1": ["stripe:conn-1"],
  "principal-2": ["stripe:conn-2"],
  "principal-3": ["stripe:conn-3"],
};

const sha256Hex = (input: string): string => createHash("sha256").update(input).digest("hex");

// ---------------------------------------------------------------------------
// 旅程 fixture（P7-E 电池 fixture A 同构 —— 三方环 50/40/30）
// ---------------------------------------------------------------------------

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p8f", hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
          { kind: "recipientKind", allow: ["verified-recipient"] },
        ],
      },
    ],
  });
}

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft(senderConnectionId: string, recipientId: string, amount: string) {
  return {
    description: `wire ${amount} USD to ${recipientId}`,
    kind: "send" as const,
    amount,
    currency: "USD",
    senderConnectionId,
    recipientId,
    purpose: { code: "family_support" },
  };
}

const CYCLE_DRAFTS = {
  d1: sendDraft("stripe:conn-1", "principal-2", "50.00"),
  d2: sendDraft("stripe:conn-2", "principal-3", "40.00"),
  d3: sendDraft("stripe:conn-3", "principal-1", "30.00"),
};

// ---------------------------------------------------------------------------
// durable fixture：每测试独立库文件；旅程持 durableIntents 端口（RED：运行时
// 尚不认识该依赖 —— 特征缺席）
// ---------------------------------------------------------------------------

const createdDirs: string[] = [];
const openStores: Array<ReturnType<typeof createPayswapDurableStateStore>> = [];

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // 清理尽力而为。
    }
  }
  for (const dir of createdDirs.splice(0)) {
    // Windows 句柄释放时滞（EBUSY/EPERM）—— 有界重试（D3 电池同款纪律）。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4 || !String((error as NodeJS.ErrnoException).code).match(/EPERM|EBUSY|ENOTEMPTY/)) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

function newDatabasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8f-"));
  createdDirs.push(dir);
  return join(dir, "payswap-state.sqlite");
}

function freshDurableJourney(
  databasePath: string,
  options?: { readonly workspaceId?: string },
) {
  const store = createPayswapDurableStateStore({ databasePath });
  openStores.push(store);
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const journey = createPayswapMultiPrincipalJourney({
    now: () => NOW_MS,
    resolvePrincipal: (sessionId: string) =>
      sessionId === "sess-1" ? SCOPE_1 : sessionId === "sess-2" ? SCOPE_2 : sessionId === "sess-3" ? SCOPE_3 : null,
    resolvePrincipalConnections: (principalId: string) => OWN_CONNECTIONS[principalId] ?? [],
    resolveSenderCapability: (connectionId: string) => capabilityRecord(connectionId),
    resolveRecipientEvidence: (recipientId: string) => recipientEvidence(recipientId),
    grantHandle: handle,
    workspaceId: options?.workspaceId ?? WORKSPACE,
    // P8 wave F（RED）：durableIntents 端口 —— 实现缺席时运行时忽略该依赖，
    // 声明只进进程内索引（重启即死亡）→ J2 等价臂失败（特征缺席）。
    durableIntents: store,
  });
  return { store, handle, journey };
}

/** S 臂直投投影输入（store 面；不经过旅程编译半）。 */
function projectionFor(intentId: string, overrides?: {
  readonly intentJson?: string;
  readonly queryJson?: string;
  readonly scopeJson?: string;
  readonly provenanceJson?: string;
  readonly workspaceId?: string;
}) {
  const intentJson = JSON.stringify({
    schemaVersion: 1,
    revision: 1,
    intentId,
    createdAt: NOW,
    principalId: "principal-1",
    kind: "send",
    amount: { value: "50.00", currency: "USD" },
    purpose: { code: "family_support" },
    sender: { principalId: "principal-1", connectionId: "stripe:conn-1" },
    recipient: { kind: "verified-recipient-ref", recipientId: "principal-2", evidenceRef: "ev-x", verifiedAt: NOW },
    operation: "send",
    privacy: "standard",
  });
  return {
    intentJson: overrides?.intentJson ?? intentJson,
    queryJson: overrides?.queryJson ?? JSON.stringify({
      operation: "send",
      connectionId: "stripe:conn-1",
      constraints: { currency: "USD", purpose: "family_support", recipientKind: "verified-recipient" },
    }),
    scopeJson: overrides?.scopeJson ?? JSON.stringify({ principalId: "principal-1", workspaceKey: WORKSPACE }),
    provenanceJson: overrides?.provenanceJson ?? JSON.stringify({ sessionId: "sess-1", declaredAt: NOW, admissionId: null }),
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
  };
}

async function declareCycle(journey: ReturnType<typeof createPayswapMultiPrincipalJourney>) {
  const d1 = await journey.declareIntent(CYCLE_DRAFTS.d1, "sess-1");
  expect(d1).toMatchObject({ kind: "declared", principalId: "principal-1" });
  const d2 = await journey.declareIntent(CYCLE_DRAFTS.d2, "sess-2");
  expect(d2).toMatchObject({ kind: "declared", principalId: "principal-2" });
  const d3 = await journey.declareIntent(CYCLE_DRAFTS.d3, "sess-3");
  expect(d3).toMatchObject({ kind: "declared", principalId: "principal-3" });
  if (d1.kind !== "declared" || d2.kind !== "declared" || d3.kind !== "declared") {
    throw new Error("expected all three declarations");
  }
  return { d1, d2, d3 };
}

async function cycleCandidate(
  journey: ReturnType<typeof createPayswapMultiPrincipalJourney>,
  intentId: string,
): Promise<PayswapOpportunityCandidate> {
  const wire = await journey.discoverJointOpportunities(intentId, "sess-1");
  if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
  const candidate = wire.opportunities.find(
    (o) => o.kind === "cycle_clearing" && o.settlementMode === "route_legs",
  );
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no cycle_clearing candidate");
  return candidate;
}

// ---------------------------------------------------------------------------
// S 臂 —— store 层（projection 域 + listIntentProjections）
// ---------------------------------------------------------------------------

describe("PaySwap P8 wave F — durable intent projection store tier", () => {
  it("S1: declareIntent with projection persists the complete row and listIntentProjections reads it back verbatim by workspace", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const intentId = "00000000-0000-7000-8000-0000000000f1";
    const projection = projectionFor(intentId);
    const declared = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s1"),
      declaredAt: NOW,
      projection,
    });
    expect(declared.status).toBe("declared");
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(1);
    const record = read.records[0]!;
    expect(record.intentId).toBe(intentId);
    expect(record.principalId).toBe("principal-1");
    expect(record.workspaceId).toBe(WORKSPACE);
    expect(record.intentRevision).toBe(1);
    expect(record.factsDigest).toBe(sha256Hex("p8f-s1"));
    expect(record.declaredAt).toBe(NOW);
    expect(record.admissionId).toBeNull();
    expect(record.intentJson).toBe(projection.intentJson);
    expect(record.queryJson).toBe(projection.queryJson);
    expect(record.scopeJson).toBe(projection.scopeJson);
    expect(record.provenanceJson).toBe(projection.provenanceJson);
  });

  it("S2: projection row carries the admission lineage and lookupIntentByAdmission resolves the original intent", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const replayIdentity = sha256Hex("payswap-p8f-s2-replay");
    const consumed = store.consumeAdmission({
      replayIdentity,
      verificationRef: "ref-p8f-s2",
      bindingJson: '{"draftKey":"p8f-s2"}',
      consumedAt: NOW,
    });
    expect(consumed.status).toBe("consumed");
    if (consumed.status !== "consumed") return;
    const intentId = "00000000-0000-7000-8000-0000000000f2";
    const declared = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s2"),
      declaredAt: NOW,
      admissionId: consumed.record.admissionId,
      projection: projectionFor(intentId),
    });
    expect(declared.status).toBe("declared");
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records[0]!.admissionId).toBe(consumed.record.admissionId);
    const lookup = store.lookupIntentByAdmission({ admissionId: consumed.record.admissionId });
    expect(lookup).toEqual({ status: "ok", intentId });
  });

  it("S3: the legacy face (no projection) stays honest — intent row without a projection row", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const declared = store.declareIntent({
      principalId: "principal-1",
      intentId: "00000000-0000-7000-8000-0000000000f3",
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s3"),
      declaredAt: NOW,
    });
    expect(declared.status).toBe("declared");
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(0);
    expect(store.listIntents({ principalId: "principal-1" })).toHaveLength(1);
  });

  it("S4: projection input that disagrees with the row key or fails to parse is refused with zero rows", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const intentId = "00000000-0000-7000-8000-0000000000f4";
    // (a) intentJson 不可解析。
    const unparseable = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s4a"),
      declaredAt: NOW,
      projection: projectionFor(intentId, { intentJson: "not-json" }),
    });
    expect(unparseable).toEqual({ status: "refused", code: "intent_projection_invalid" });
    // (b) intentJson 内 intentId ≠ 行键。
    const mismatched = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s4b"),
      declaredAt: NOW,
      projection: projectionFor(intentId, {
        intentJson: JSON.stringify({ ...JSON.parse(projectionFor(intentId).intentJson), intentId: "00000000-0000-7000-8000-0000000000ff" }),
      }),
    });
    expect(mismatched).toEqual({ status: "refused", code: "intent_projection_invalid" });
    // (c) workspaceId 空。
    const emptyWorkspace = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s4c"),
      declaredAt: NOW,
      projection: projectionFor(intentId, { workspaceId: "" }),
    });
    expect(emptyWorkspace).toEqual({ status: "refused", code: "intent_projection_invalid" });
    // 零副作用：意图行与投盛行都不存在。
    expect(store.listIntents({ principalId: "principal-1" })).toHaveLength(0);
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(0);
  });

  it("S5: a duplicate declaration is refused and the original projection row stays byte-identical", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const intentId = "00000000-0000-7000-8000-0000000000f5";
    const projection = projectionFor(intentId);
    const first = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s5"),
      declaredAt: NOW,
      projection,
    });
    expect(first.status).toBe("declared");
    const before = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(before.status).toBe("ok");
    const duplicate = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s5-changed"),
      declaredAt: NOW,
      projection,
    });
    expect(duplicate).toEqual({ status: "refused", code: "intent_redeclared" });
    const after = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(after.status).toBe("ok");
    if (before.status !== "ok" || after.status !== "ok") return;
    expect(after.records).toHaveLength(1);
    expect(JSON.stringify(after.records[0])).toBe(JSON.stringify(before.records[0]));
  });

  it("S6: listIntentProjections refuses an invalid workspace input", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    expect(store.listIntentProjections({ workspaceId: "" })).toEqual({
      status: "refused",
      code: "projection_input_invalid",
    });
  });

  it("S7: a tampered projection row fails the whole read closed (projection_unreadable)", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const intentId = "00000000-0000-7000-8000-0000000000f7";
    const declared = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s7"),
      declaredAt: NOW,
      projection: projectionFor(intentId),
    });
    expect(declared.status).toBe("declared");
    // 物理探针（D3 先例）：应用面无 UPDATE —— 篡改只经裸连接注入。
    const raw = new DatabaseSync(databasePath);
    try {
      raw.prepare("UPDATE payswap_intent_projection SET intent_json = 'not-json' WHERE intent_id = ?").run(intentId);
    } finally {
      raw.close();
    }
    expect(store.listIntentProjections({ workspaceId: WORKSPACE })).toEqual({
      status: "refused",
      code: "projection_unreadable",
    });
  });

  it("S8: the transaction is atomic — an unknown admission rolls back the intent row and the projection row", () => {
    const databasePath = newDatabasePath();
    const store = createPayswapDurableStateStore({ databasePath });
    openStores.push(store);
    const intentId = "00000000-0000-7000-8000-0000000000f8";
    const refused = store.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s8"),
      declaredAt: NOW,
      admissionId: sha256Hex("payswap-p8f-s8-unknown-admission"),
      projection: projectionFor(intentId),
    });
    expect(refused).toEqual({ status: "refused", code: "admission_unknown" });
    expect(store.listIntents({ principalId: "principal-1" })).toHaveLength(0);
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(0);
  });

  it("S9: the projection survives a restart — a new store instance on the same database reads the identical row", () => {
    const databasePath = newDatabasePath();
    const first = createPayswapDurableStateStore({ databasePath });
    const intentId = "00000000-0000-7000-8000-0000000000f9";
    const projection = projectionFor(intentId);
    const declared = first.declareIntent({
      principalId: "principal-1",
      intentId,
      intentRevision: 1,
      factsDigest: sha256Hex("p8f-s9"),
      declaredAt: NOW,
      projection,
    });
    expect(declared.status).toBe("declared");
    const before = first.listIntentProjections({ workspaceId: WORKSPACE });
    first.close();
    const second = createPayswapDurableStateStore({ databasePath });
    openStores.push(second);
    const after = second.listIntentProjections({ workspaceId: WORKSPACE });
    expect(after.status).toBe("ok");
    expect(before.status).toBe("ok");
    if (before.status !== "ok" || after.status !== "ok") return;
    expect(JSON.stringify(after.records)).toBe(JSON.stringify(before.records));
  });
});

// ---------------------------------------------------------------------------
// J 臂 —— 旅程层（durableIntents 端口：聚合/发行读半换血，重启存活）
// ---------------------------------------------------------------------------

describe("PaySwap P8 wave F — durable intent projection journey tier", () => {
  it("J1: two independently authenticated principals declare through the journey and both projections persist with complete provenance", async () => {
    const databasePath = newDatabasePath();
    const { store, journey } = freshDurableJourney(databasePath);
    const d1 = await journey.declareIntent(CYCLE_DRAFTS.d1, "sess-1");
    expect(d1).toMatchObject({ kind: "declared", principalId: "principal-1" });
    const d2 = await journey.declareIntent(CYCLE_DRAFTS.d2, "sess-2");
    expect(d2).toMatchObject({ kind: "declared", principalId: "principal-2" });
    if (d1.kind !== "declared" || d2.kind !== "declared") {
      throw new Error("expected both declarations");
    }
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(2);
    const byIntent = new Map(read.records.map((record) => [record.intentId, record]));
    const row1 = byIntent.get(d1.intentId);
    expect(row1).toBeDefined();
    if (row1 === undefined) return;
    const provenance = JSON.parse(row1.provenanceJson) as { sessionId: string; declaredAt: string; admissionId: string | null };
    expect(provenance.sessionId).toBe("sess-1");
    expect(provenance.declaredAt).toBe(NOW);
    expect(provenance.admissionId).toBeNull();
    const scope = JSON.parse(row1.scopeJson) as { principalId: string; workspaceKey: string };
    expect(scope).toEqual({ principalId: "principal-1", workspaceKey: WORKSPACE });
  });

  it("J2: discovery after restart finds the same eligible obligations — the cycle survives the process boundary", async () => {
    const databasePath = newDatabasePath();
    const first = freshDurableJourney(databasePath);
    const { d1 } = await declareCycle(first.journey);
    const before = await cycleCandidate(first.journey, d1.intentId);
    // 重启：新旅程实例 + 新 store 实例（同库文件）——进程内数组已死亡。
    first.store.close();
    const second = freshDurableJourney(databasePath);
    const after = await cycleCandidate(second.journey, d1.intentId);
    expect(after.kind).toBe(before.kind);
    expect(after.settlementMode).toBe(before.settlementMode);
    const beforeIds = before.obligations.map((o) => o.intentId).sort();
    const afterIds = after.obligations.map((o) => o.intentId).sort();
    expect(afterIds).toEqual(beforeIds);
    // factsDigest 逐字同源：持久化派生 == 义务投影派生。
    const beforeDigests = new Map(before.obligations.map((o) => [o.intentId, o.factsDigest]));
    for (const obligation of after.obligations) {
      expect(obligation.factsDigest).toBe(beforeDigests.get(obligation.intentId));
    }
  });

  it("J3: a journey bound to another workspace reads nothing — projections are workspace-isolated", async () => {
    const databasePath = newDatabasePath();
    const first = freshDurableJourney(databasePath);
    const { d1 } = await declareCycle(first.journey);
    first.store.close();
    const other = freshDurableJourney(databasePath, { workspaceId: "ws-other" });
    const read = other.store.listIntentProjections({ workspaceId: "ws-other" });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(0);
    // 其它 workspace 的旅程实例：条目播种为空 → 意图未知（absence is not disclosure）。
    const wire = await other.journey.discoverJointOpportunities(d1.intentId, "sess-1");
    expect(wire.kind).toBe("refused");
    if (wire.kind !== "refused") return;
    expect(wire.refusal.code).toBe("intent_unknown");
  });

  it("J4: refused declarations leave zero rows and successful ones leave exactly one row each — no external data can enter the projection registry", async () => {
    const databasePath = newDatabasePath();
    const { store, journey } = freshDurableJourney(databasePath);
    // 连接所有权拒绝（不可冒充）：零残留。
    const impersonated = await journey.declareIntent(
      { ...CYCLE_DRAFTS.d1, senderConnectionId: "stripe:conn-2" },
      "sess-1",
    );
    expect(impersonated).toEqual({ kind: "refused", code: "journey_connection_not_owned" });
    const afterRefusal = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(afterRefusal.status).toBe("ok");
    if (afterRefusal.status !== "ok") return;
    expect(afterRefusal.records).toHaveLength(0);
    // 三方声明 → 恰三行（聚合永不携带任意外部数据）。
    await declareCycle(journey);
    const read = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.records).toHaveLength(3);
    // 组合面结构无外溢（恰三方法 —— 端口在场也不扩）。
    expect(Object.keys(journey).sort()).toEqual(["declareIntent", "discoverJointOpportunities", "issueGrants"]);
  });

  it("J5: same-principal exclusion holds after restart — the caller's other own intents never enter the obligations", async () => {
    const databasePath = newDatabasePath();
    const first = freshDurableJourney(databasePath);
    const { d1 } = await declareCycle(first.journey);
    const ownSecond = await first.journey.declareIntent(
      sendDraft("stripe:conn-1", "principal-2", "10.00"),
      "sess-1",
    );
    expect(ownSecond).toMatchObject({ kind: "declared", principalId: "principal-1" });
    if (ownSecond.kind !== "declared") return;
    first.store.close();
    const second = freshDurableJourney(databasePath);
    const candidate = await cycleCandidate(second.journey, d1.intentId);
    const obligationIds = candidate.obligations.map((o) => o.intentId).sort();
    // caller 的另一个同主体 send 意图永不作为对手方义务出现（同主体排除重启后成立）。
    expect(obligationIds).not.toContain(ownSecond.intentId);
    expect(candidate.obligations).toHaveLength(3);
  });

  it("J6: changed facts mint a new declaration — the original projection row stays byte-identical", async () => {
    const databasePath = newDatabasePath();
    const { store, journey } = freshDurableJourney(databasePath);
    const d1 = await journey.declareIntent(CYCLE_DRAFTS.d1, "sess-1");
    expect(d1).toMatchObject({ kind: "declared" });
    if (d1.kind !== "declared") return;
    const before = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(before.status).toBe("ok");
    if (before.status !== "ok") return;
    expect(before.records).toHaveLength(1);
    const changed = await journey.declareIntent(
      sendDraft("stripe:conn-1", "principal-2", "55.00"),
      "sess-1",
    );
    expect(changed).toMatchObject({ kind: "declared", principalId: "principal-1" });
    if (changed.kind !== "declared") return;
    expect(changed.intentId).not.toBe(d1.intentId);
    const after = store.listIntentProjections({ workspaceId: WORKSPACE });
    expect(after.status).toBe("ok");
    if (after.status !== "ok") return;
    expect(after.records).toHaveLength(2);
    const original = after.records.find((record) => record.intentId === d1.intentId);
    const previous = before.records.find((record) => record.intentId === d1.intentId);
    expect(original).toBeDefined();
    expect(previous).toBeDefined();
    if (original === undefined || previous === undefined) return;
    expect(JSON.stringify(original)).toBe(JSON.stringify(previous));
  });
});
