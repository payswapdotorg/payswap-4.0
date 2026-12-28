/**
 * PaySwap P8 wave G —— recipient/beneficiary registry 持久化电池（shared CONTRACT
 * 「P8 wave G」2026-12-06 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现 —— TL1 handoff §6 / P8-C 服务半强制行）：
 * 1. **结构**：handle 面恰十四方法（wave G 增五 recipient 面）—— 结构上无
 *    update/delete/rewrite 面。
 * 2. **声明修订管理**：declareRecipient 修订单调（1, 2, ...）；list 全史有序；
 *    当前修订 = max。
 * 3. **声明与验证结构分离**：物主声明（material）单独永不成 verified 记录
 *    （resolve → recipient_unverified）；验证证据行是 verified 的唯一路径。
 * 4. **验证恰钉当前修订**：revision ≠ 当前修订 → recipient_revision_superseded；
 *    **material 修订失效（§6）**：新修订声明的那一刻旧修订验证即不再满足解析。
 * 5. **provider 客户号单独永不 verified**：acceptance 集是已验证目的地 material
 *    的唯一载体 —— 空/不可解析 acceptance 集 → recipient_verification_refused。
 * 6. **撤销终局**：墓碑压倒一切（已验证修订亦拒）；revoked 后 declare/verify →
 *    recipient_revoked；重复撤销 = 新墓碑行（INSERT-only 审计）。
 * 7. **workspace 隔离 + fail-closed 读取**：三表恒 workspace 等值；输入无效 →
 *    recipient_input_invalid（零行）；任一行 JSON 篡改 → recipient_unreadable
 *    （list 全读拒绝；resolve 该 recipient 拒读）。
 * 8. **保留伪标识（PR #148 原样）**：recipientId 含 participant-compensation-bridge
 *    → recipient_pseudo_ref_refused（伪标识永不解析为真实 provider/recipient 引用）。
 * 9. **编译缝合**：读取半证据恰为 payswapVerifiedRecipientEvidenceSchema 形状；
 *    unverified → 编译器 typed intent_recipient_unverified（「为何拒绝」的用户面
 *    由此投影）；verified → kind "intent"。
 *
 * RED = 特征缺席：五 recipient 方法尚未存在 → S 臂 not-a-function；S0 结构
 * 9 ≠ 14；篡改臂 no such table: payswap_recipient。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { payswapVerifiedRecipientEvidenceSchema } from "@zcode/shared/payswap";
import {
  compilePayswapIntent,
  createPayswapDurableStateStore,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityRecord,
} from "@zcode/services/node";

const NOW = "2026-12-06T15:00:00.000Z";
const WORKSPACE = "ws-p8g";

/** 保留参与者伪标识令牌（PR #148 键空间分离 —— grantAssembly 伪绑定 factsDigest）。 */
const RESERVED_PARTICIPANT_TOKEN = "participant-compensation-bridge";

const MATERIAL_1 = JSON.stringify({
  displayName: "P8G Recipient",
  destinations: [{ rail: { class: "card" }, currency: "USD" }],
});
const MATERIAL_2 = JSON.stringify({
  displayName: "P8G Recipient Renamed",
  destinations: [{ rail: { class: "card" }, currency: "USD" }],
});
const ACCEPTANCES = JSON.stringify([{ rail: { class: "card" } }]);

const createdDirs: string[] = [];
const openStores: Array<ReturnType<typeof createPayswapDurableStateStore>> = [];
const openDbs: DatabaseSync[] = [];

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // 清理尽力而为。
    }
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // 清理尽力而为。
    }
  }
  for (const dir of createdDirs.splice(0)) {
    // Windows 句柄释放时滞（EBUSY/EPERM）—— 有界重试（D3/F 电池同款纪律）。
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

function freshStore(): { store: ReturnType<typeof createPayswapDurableStateStore>; databasePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8g-"));
  createdDirs.push(dir);
  const databasePath = join(dir, "payswap-state.sqlite");
  const store = createPayswapDurableStateStore({ databasePath });
  openStores.push(store);
  return { store, databasePath };
}

/** S 臂直投声明输入（store 面；不经过用户面装配 —— 装配属 wave I panel 切片）。 */
function declarationInput(overrides?: {
  readonly workspaceId?: string;
  readonly recipientId?: string;
  readonly principalId?: string;
  readonly materialJson?: string;
  readonly declaredAt?: string;
}) {
  return {
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
    recipientId: overrides?.recipientId ?? "recipient-1",
    principalId: overrides?.principalId ?? "principal-1",
    materialJson: overrides?.materialJson ?? MATERIAL_1,
    declaredAt: overrides?.declaredAt ?? NOW,
  };
}

/** S 臂直投验证输入（evidence 三元组 + acceptance 集 —— verified 的唯一路径）。 */
function verificationInput(overrides?: {
  readonly workspaceId?: string;
  readonly recipientId?: string;
  readonly revision?: number;
  readonly verificationId?: string;
  readonly evidenceRef?: string;
  readonly source?: string;
  readonly verifiedAt?: string;
  readonly acceptancesJson?: string;
  readonly freshnessBoundMs?: number;
  readonly verifiedBy?: string;
}) {
  return {
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
    recipientId: overrides?.recipientId ?? "recipient-1",
    revision: overrides?.revision ?? 1,
    verificationId: overrides?.verificationId ?? "verif-1",
    evidenceRef: overrides?.evidenceRef ?? "ev-p8g-1",
    source: overrides?.source ?? "provider-read-back",
    verifiedAt: overrides?.verifiedAt ?? NOW,
    acceptancesJson: overrides?.acceptancesJson ?? ACCEPTANCES,
    freshnessBoundMs: overrides?.freshnessBoundMs ?? 3_600_000,
    verifiedBy: overrides?.verifiedBy ?? "principal-1",
  };
}

// ---------------------------------------------------------------------------
// 编译缝合 fixture（wave F 电池 fixture 同构 —— 能力记录 + send 草稿）
// ---------------------------------------------------------------------------

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p8g", hasCapabilityEvidence: true },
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

/** 电池确定性 UUIDv7（host id 法则 —— 编译器永不铸 id；S11 缝合 fixture）。 */
function fixtureIntentId(recipientId: string): string {
  const suffix = recipientId.replace(/[^0-9a-f]/g, "").padEnd(12, "0").slice(0, 12);
  return `0193b2a6-8f5e-7000-8000-${suffix}`;
}

/** 读取半 → 编译器证据（恰 schema 形状；refused → null —— 缺席裁决住编译器）。 */
function evidenceFromStore(
  store: ReturnType<typeof createPayswapDurableStateStore>,
  workspaceId: string,
  recipientId: string,
) {
  const resolved = store.resolveRecipientRecord({ workspaceId, recipientId });
  if (resolved.status !== "ok") return null;
  return payswapVerifiedRecipientEvidenceSchema.parse(resolved.record.evidence);
}

// ---------------------------------------------------------------------------

describe("P8 wave G —— recipient/beneficiary registry durable faces（handoff §6 服务半）", () => {
  it("S0 结构：handle 面恰三十六方法（五 recipient 面 + wave H 四 protected-data 面 + wave I-a 控制面加性；P8.3 加性：installed-release 三面 + adapter-consent 两面；无 update/delete 面）", () => {
    const { store } = freshStore();
    expect(Object.keys(store).sort()).toEqual([
      "appendAdapterConsentEvent",
      "appendEvidence",
      "appendReleaseEvent",
      "assembleControlSurface",
      "claimOperationReservation",
      "close",
      "closePlannedOperation",
      "consumeAdmission",
      "consumeVerification",
      "countLivePlannedOperations",
      "declareIntent",
      "declarePlannedOperation",
      "declareRecipient",
      "latestPlannedDispatch",
      "listAdapterConsentEvents",
      "listCustomerActions",
      "listIntentProjections",
      "listIntents",
      "listOperationReservationHoldings",
      "listProtectedDataAudit",
      "listRecipientRevisions",
      "listReleaseEvents",
      "listReleaseProviders",
      "lookupCustomerAction",
      "lookupIntentByAdmission",
      "lookupPlannedOperation",
      "putCustomerAction",
      "recordPlannedDispatch",
      "recordProtectedDataDisclosure",
      "recordProtectedDataTransition",
      "recordsEvidence",
      "releaseOperationReservation",
      "resolveProtectedDataState",
      "resolveRecipientRecord",
      "revokeRecipient",
      "verifyRecipient",
    ]);
  });

  it("S1 声明修订管理：首条 revision 1；再声明 revision 2；list 全史有序（recipient_id, revision）；当前修订 = max", () => {
    const { store } = freshStore();
    const first = store.declareRecipient(declarationInput());
    expect(first).toMatchObject({
      status: "declared",
      record: { workspaceId: WORKSPACE, recipientId: "recipient-1", revision: 1, principalId: "principal-1", materialJson: MATERIAL_1, declaredAt: NOW },
    });
    const second = store.declareRecipient(declarationInput({ materialJson: MATERIAL_2 }));
    expect(second).toMatchObject({ status: "declared", record: { revision: 2 } });
    const list = store.listRecipientRevisions({ workspaceId: WORKSPACE, recipientId: "recipient-1" });
    expect(list.status).toBe("ok");
    if (list.status !== "ok") return;
    expect(list.records.map((row) => row.revision)).toEqual([1, 2]);
    expect(list.records[0]?.verification).toBeNull();
    expect(list.records[0]?.revokedAt).toBeNull();
    // 无 recipientId 过滤 = workspace 全史（recipient-2 追加后三行，排序稳定）。
    store.declareRecipient(declarationInput({ recipientId: "recipient-2" }));
    const all = store.listRecipientRevisions({ workspaceId: WORKSPACE });
    expect(all.status).toBe("ok");
    if (all.status !== "ok") return;
    expect(all.records.map((row) => `${row.recipientId}#${row.revision}`)).toEqual([
      "recipient-1#1",
      "recipient-1#2",
      "recipient-2#1",
    ]);
  });

  it("S2 声明输入无效 → recipient_input_invalid（零行 —— list 恒空）", () => {
    const { store } = freshStore();
    const badInputs = [
      declarationInput({ workspaceId: "" }),
      declarationInput({ workspaceId: "   " }),
      declarationInput({ recipientId: "" }),
      declarationInput({ principalId: "" }),
      declarationInput({ materialJson: "" }),
      declarationInput({ materialJson: "not-json" }),
      declarationInput({ declaredAt: "" }),
      declarationInput({ declaredAt: "2026-13-99T00:00:00.000Z" }),
    ];
    for (const bad of badInputs) {
      expect(store.declareRecipient(bad)).toMatchObject({ status: "refused", code: "recipient_input_invalid" });
    }
    expect(store.listRecipientRevisions({ workspaceId: WORKSPACE })).toMatchObject({ status: "ok", records: [] });
  });

  it("S3 保留伪标识（PR #148 原样）：含 participant-compensation-bridge 的 recipientId 永不声明/验证/撤销/解析", () => {
    const { store } = freshStore();
    const pseudoId = `route-x-${RESERVED_PARTICIPANT_TOKEN}`;
    expect(store.declareRecipient(declarationInput({ recipientId: pseudoId }))).toMatchObject({
      status: "refused",
      code: "recipient_pseudo_ref_refused",
    });
    expect(store.verifyRecipient(verificationInput({ recipientId: pseudoId }))).toMatchObject({
      status: "refused",
      code: "recipient_pseudo_ref_refused",
    });
    expect(store.revokeRecipient({ workspaceId: WORKSPACE, recipientId: pseudoId, revocationId: "revoke-p", revokedAt: NOW, reason: "x" })).toMatchObject({
      status: "refused",
      code: "recipient_pseudo_ref_refused",
    });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: pseudoId })).toMatchObject({
      status: "refused",
      code: "recipient_pseudo_ref_refused",
    });
    expect(store.listRecipientRevisions({ workspaceId: WORKSPACE, recipientId: pseudoId })).toMatchObject({
      status: "refused",
      code: "recipient_pseudo_ref_refused",
    });
    expect(store.listRecipientRevisions({ workspaceId: WORKSPACE })).toMatchObject({ status: "ok", records: [] });
  });

  it("S4 验证恰钉当前修订 + 读取半 schema 形状：verify → resolve ok，evidence 恰为 strict schema 形状", () => {
    const { store } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    const verified = store.verifyRecipient(verificationInput());
    expect(verified).toMatchObject({
      status: "verified",
      record: {
        workspaceId: WORKSPACE,
        recipientId: "recipient-1",
        revision: 1,
        verificationId: "verif-1",
        evidenceRef: "ev-p8g-1",
        source: "provider-read-back",
        verifiedAt: NOW,
        freshnessBoundMs: 3_600_000,
        verifiedBy: "principal-1",
      },
    });
    const resolved = store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.revision).toBe(1);
    // strict schema 形状法则：identity 三元组 + displayName（material 规范域）+ acceptance 集 + freshness。
    expect(payswapVerifiedRecipientEvidenceSchema.parse(resolved.record.evidence)).toEqual({
      kind: "verified-recipient",
      recipientId: "recipient-1",
      identity: { displayName: "P8G Recipient", evidenceRef: "ev-p8g-1", source: "provider-read-back", verifiedAt: NOW },
      acceptances: [{ rail: { class: "card" } }],
      freshnessBoundMs: 3_600_000,
    });
  });

  it("S5 证据形状 fail-closed：客户号单独 / 空 acceptance 集 / 枚举外 source / 非 int freshness / 非 ISO → recipient_verification_refused", () => {
    const { store } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    const badInputs = [
      // provider 客户号单独（无 acceptance 集）—— 永不成为 verified 证据（§6）。
      verificationInput({ evidenceRef: "cus_Q9xP8G000", acceptancesJson: "[]" }),
      verificationInput({ evidenceRef: "" }),
      verificationInput({ acceptancesJson: "[]" }),
      verificationInput({ acceptancesJson: "not-json" }),
      verificationInput({ source: "customer-record" }),
      verificationInput({ source: "" }),
      verificationInput({ freshnessBoundMs: 0 }),
      verificationInput({ freshnessBoundMs: 1.5 }),
      verificationInput({ verifiedAt: "not-iso" }),
    ];
    for (const bad of badInputs) {
      expect(store.verifyRecipient(bad)).toMatchObject({ status: "refused", code: "recipient_verification_refused" });
    }
    // 零验证行：resolve 仍 recipient_unverified（声明与验证结构分离）。
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_unverified",
    });
  });

  it("S6 验证幂等与修订钉：absent → recipient_absent；同修订同 verificationId → recipient_verification_duplicate；superseded 修订 → recipient_revision_superseded", () => {
    const { store } = freshStore();
    expect(store.verifyRecipient(verificationInput({ recipientId: "recipient-9" }))).toMatchObject({
      status: "refused",
      code: "recipient_absent",
    });
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({
      status: "refused",
      code: "recipient_verification_duplicate",
    });
    // 同修订不同 verificationId = 新证据行（多证据行允许 —— PK 含 verification_id）。
    expect(store.verifyRecipient(verificationInput({ verificationId: "verif-1b", evidenceRef: "ev-p8g-1b" }))).toMatchObject({
      status: "verified",
    });
    // material 修订后旧修订验证 → superseded。
    expect(store.declareRecipient(declarationInput({ materialJson: MATERIAL_2 }))).toMatchObject({ status: "declared", record: { revision: 2 } });
    expect(store.verifyRecipient(verificationInput({ verificationId: "verif-stale", revision: 1 }))).toMatchObject({
      status: "refused",
      code: "recipient_revision_superseded",
    });
  });

  it("S7 material 修订失效（§6）：新修订声明的那一刻旧修订验证即不再满足解析 —— resolve → recipient_unverified", () => {
    const { store } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({ status: "ok" });
    expect(store.declareRecipient(declarationInput({ materialJson: MATERIAL_2 }))).toMatchObject({ status: "declared", record: { revision: 2 } });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_unverified",
    });
    const list = store.listRecipientRevisions({ workspaceId: WORKSPACE, recipientId: "recipient-1" });
    expect(list.status).toBe("ok");
    if (list.status !== "ok") return;
    // rev1 保留已验证史（审计），rev2 未验证 —— why 面机器可读。
    expect(list.records[0]?.verification?.verificationId).toBe("verif-1");
    expect(list.records[1]?.verification).toBeNull();
  });

  it("S8 撤销终局：墓碑压倒已验证修订；revoked 后 declare/verify → recipient_revoked；重复撤销 = 新墓碑行（审计）", () => {
    const { store } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(store.revokeRecipient({ workspaceId: WORKSPACE, recipientId: "recipient-1", revocationId: "revoke-1", revokedAt: NOW, reason: "user opt-out" })).toMatchObject({
      status: "revoked",
      record: { revocationId: "revoke-1", revokedAt: NOW, reason: "user opt-out" },
    });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_revoked",
    });
    expect(store.verifyRecipient(verificationInput({ verificationId: "verif-2" }))).toMatchObject({
      status: "refused",
      code: "recipient_revoked",
    });
    expect(store.declareRecipient(declarationInput({ materialJson: MATERIAL_2 }))).toMatchObject({
      status: "refused",
      code: "recipient_revoked",
    });
    // 重复撤销 = 新墓碑行（INSERT-only 审计），解析仍拒。
    expect(store.revokeRecipient({ workspaceId: WORKSPACE, recipientId: "recipient-1", revocationId: "revoke-2", revokedAt: NOW, reason: "duplicate opt-out" })).toMatchObject({
      status: "revoked",
      record: { revocationId: "revoke-2" },
    });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_revoked",
    });
    const list = store.listRecipientRevisions({ workspaceId: WORKSPACE, recipientId: "recipient-1" });
    expect(list.status).toBe("ok");
    if (list.status !== "ok") return;
    // 撤销史在 list 面 machine-readable（revokedAt 非空）—— 已验证史保留。
    expect(list.records.every((row) => row.revokedAt === NOW)).toBe(true);
    expect(list.records[0]?.verification?.verificationId).toBe("verif-1");
  });

  it("S9 workspace 隔离：三表恒 workspace 等值；他 workspace 的同 id recipient 互不可见", () => {
    const { store } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(store.declareRecipient(declarationInput({ workspaceId: "ws-other", principalId: "principal-2" }))).toMatchObject({
      status: "declared",
    });
    expect(store.verifyRecipient(verificationInput({ workspaceId: "ws-other" }))).toMatchObject({ status: "verified" });
    const own = store.listRecipientRevisions({ workspaceId: WORKSPACE });
    expect(own.status).toBe("ok");
    if (own.status !== "ok") return;
    expect(own.records.map((row) => row.workspaceId)).toEqual([WORKSPACE]);
    expect(store.resolveRecipientRecord({ workspaceId: "ws-empty", recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_absent",
    });
    expect(store.resolveRecipientRecord({ workspaceId: "ws-other", recipientId: "recipient-1" })).toMatchObject({
      status: "ok",
    });
  });

  it("S10 fail-closed 读取：输入无效 → recipient_input_invalid；JSON 篡改行 → recipient_unreadable（list 全读拒绝；resolve 该 recipient 拒读）", () => {
    const { store, databasePath } = freshStore();
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.listRecipientRevisions({ workspaceId: "" })).toMatchObject({ status: "refused", code: "recipient_input_invalid" });
    expect(store.listRecipientRevisions({ workspaceId: "   " })).toMatchObject({ status: "refused", code: "recipient_input_invalid" });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "" })).toMatchObject({
      status: "refused",
      code: "recipient_input_invalid",
    });
    // 第二裸连接直改库（WAL 多连接；D 电池同款纪律）—— material_json 篡改行。
    const raw = new DatabaseSync(databasePath);
    openDbs.push(raw);
    raw.exec(
      `INSERT INTO payswap_recipient (workspace_id, recipient_id, revision, principal_id, material_json, declared_at)`
        + ` VALUES ('${WORKSPACE}', 'recipient-bad', 1, 'principal-1', 'not-json', '${NOW}')`,
    );
    expect(store.listRecipientRevisions({ workspaceId: WORKSPACE })).toMatchObject({
      status: "refused",
      code: "recipient_unreadable",
    });
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-bad" })).toMatchObject({
      status: "refused",
      code: "recipient_unreadable",
    });
    // resolve 同 workspace 的完好 recipient 不受殃及（resolve 作用域 = 该 recipient）。
    expect(store.resolveRecipientRecord({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_unverified",
    });
    // acceptances_json 篡改行 → list 全读拒绝。
    raw.exec(
      `INSERT INTO payswap_recipient_verification (workspace_id, recipient_id, revision, verification_id, evidence_ref, source, verified_at, acceptances_json, freshness_bound_ms, verified_by)`
        + ` VALUES ('${WORKSPACE}', 'recipient-1', 1, 'verif-bad', 'ev-bad', 'provider-read-back', '${NOW}', 'not-json', 3600000, 'principal-1')`,
    );
    expect(store.listRecipientRevisions({ workspaceId: WORKSPACE, recipientId: "recipient-1" })).toMatchObject({
      status: "refused",
      code: "recipient_unreadable",
    });
  });

  it("S11 编译缝合：unverified → 编译器 typed intent_recipient_unverified（why 的用户面投影）；verified（store 证据 schema 形状）→ kind intent", () => {
    const { store } = freshStore();
    const compileInput = (recipientId: string) => ({
      draft: sendDraft(recipientId, "50.00"),
      intentId: fixtureIntentId(recipientId),
      principalId: "principal-1",
      senderCapabilityRecord: capabilityRecord("stripe:conn-1"),
      recipientEvidence: evidenceFromStore(store, WORKSPACE, recipientId),
      now: NOW,
    });
    // 声明未验证 → 读取半 null → 编译器 typed 拒绝（声明与验证结构分离的端到端面）。
    expect(store.declareRecipient(declarationInput({ recipientId: "recipient-un" }))).toMatchObject({ status: "declared" });
    expect(compilePayswapIntent(compileInput("recipient-un"))).toMatchObject({
      kind: "refused",
      refused: { code: "intent_recipient_unverified" },
    });
    // 验证后 → 读取半恰 schema 形状 → 编译通过。
    expect(store.verifyRecipient(verificationInput({ recipientId: "recipient-un", verificationId: "verif-un" }))).toMatchObject({
      status: "verified",
    });
    expect(compilePayswapIntent(compileInput("recipient-un")).kind).toBe("intent");
  });
});
