/**
 * PaySwap P8 wave H —— protected-data 生命周期电池（shared CONTRACT「P8 wave H」
 * 2026-12-07 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现 —— TL1 handoff §7 服务半强制行）：
 * 1. **结构**：handle 面恰十八方法（wave H 增四 protected-data 面）—— 结构上无
 *    update/delete/rewrite 面。
 * 2. **门裁决 = 纯派生**：resolveProtectedDataState 的 access 是 state 的纯函数
 *    （never-opted-in → protected_data_never_opted_in；opted-in → allowed；
 *    opted-out → protected_data_opted_out；revoked → protected_data_revoked）——
 *    永不产 IO、永不伪造允许。
 * 3. **首次披露标记（§2.3）**：每 (workspace_id, principal_id) 的首个披露行 =
 *    has-ever-received-protected-data 标记（firstDisclosure 幂等派生 —— 标记 =
 *    存在任一行）；重复披露只追加审计行。
 * 4. **状态迁移审计（INSERT-only）**：迁移枚举闭集 {opted-in, opted-out, revoked}；
 *    当前门状态 = 最新迁移行（store 机械记录 —— 语义权威在 host：连接状态/凭据
 *    权威仍在账户服务，门组合在 host 装配）。
 * 5. **granted-then-revoked 审计链（§7）**：listProtectedDataAudit 按序返回披露行
 *    与迁移行 —— 足以确立「曾授权、后撤销」。
 * 6. **重启存活（§7 强制臂）**：新 store 实例（同库文件）读回一致的门状态与审计。
 * 7. **workspace 隔离**：两表恒 workspace 等值；主体身份恒 host 解析（D4/V7 原样）。
 * 8. **fail-closed 输入**：空白字段 / 非 ISO 时刻 / 迁移枚举外 →
 *    protected_data_input_invalid（零行）。
 *
 * RED = 特征缺席：四 protected-data 方法尚未存在 → S 臂 not-a-function；S0 结构
 * 14 ≠ 18。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPayswapDurableStateStore } from "@zcode/services/node";

const NOW = "2026-12-07T15:00:00.000Z";
const WORKSPACE = "ws-p8h";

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
    // Windows 句柄释放时滞（EBUSY/EPERM）—— 有界重试（D3/G 电池同款纪律）。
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
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8h-"));
  createdDirs.push(dir);
  const databasePath = join(dir, "payswap-state.sqlite");
  const store = createPayswapDurableStateStore({ databasePath });
  openStores.push(store);
  return { store, databasePath };
}

/** S 臂直投披露输入（store 面；生产读缝接线 = wave I panel 切片）。 */
function disclosureInput(overrides?: {
  readonly workspaceId?: string;
  readonly principalId?: string;
  readonly subject?: string;
  readonly disclosedAt?: string;
}) {
  return {
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
    principalId: overrides?.principalId ?? "principal-1",
    subject: overrides?.subject ?? "account-overview",
    disclosedAt: overrides?.disclosedAt ?? NOW,
  };
}

/** S 臂直投迁移输入（门状态机 —— 迁移枚举闭集，store 机械记录）。 */
function transitionInput(overrides?: {
  readonly workspaceId?: string;
  readonly principalId?: string;
  readonly transition?: string;
  readonly at?: string;
  readonly reason?: string;
}) {
  return {
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
    principalId: overrides?.principalId ?? "principal-1",
    transition: overrides?.transition ?? "opted-in",
    at: overrides?.at ?? NOW,
    reason: overrides?.reason ?? "user consent recorded",
  };
}

// ---------------------------------------------------------------------------

describe("P8 wave H —— protected-data 生命周期 durable faces（handoff §7 服务半）", () => {
  it("S0 结构：handle 面恰三十六方法（四 protected-data 面 + wave I-a 控制面加性；P8.3 加性：installed-release 三面 + adapter-consent 两面；无 update/delete 面）", () => {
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

  it("S1 门裁决纯派生（§7 臂 8）：从未 opt-in → protected_data_never_opted_in（零披露零迁移）", () => {
    const { store } = freshStore();
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record).toEqual({
      state: "never-opted-in",
      access: "protected_data_never_opted_in",
      firstDisclosedAt: null,
      disclosureCount: 0,
      transitions: [],
    });
  });

  it("S2 opt-in + 首次披露标记（§2.3）：迁移 recorded → access allowed；披露 firstDisclosure true；firstDisclosedAt 钉首行", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({
      status: "recorded",
      record: { workspaceId: WORKSPACE, principalId: "principal-1", transition: "opted-in", at: NOW, reason: "user consent recorded" },
    });
    const disclosure = store.recordProtectedDataDisclosure(disclosureInput());
    expect(disclosure).toMatchObject({ status: "recorded", firstDisclosure: true });
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.state).toBe("opted-in");
    expect(resolved.record.access).toBe("allowed");
    expect(resolved.record.firstDisclosedAt).toBe(NOW);
    expect(resolved.record.disclosureCount).toBe(1);
    expect(resolved.record.transitions).toEqual([
      { transition: "opted-in", at: NOW, reason: "user consent recorded" },
    ]);
  });

  it("S3 重复披露只追加审计行：firstDisclosure false；disclosureCount 递增；标记不重置", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(store.recordProtectedDataDisclosure(disclosureInput())).toMatchObject({ status: "recorded", firstDisclosure: true });
    const second = store.recordProtectedDataDisclosure(
      disclosureInput({ subject: "balance-detail", disclosedAt: "2026-12-07T15:01:00.000Z" }),
    );
    expect(second).toMatchObject({ status: "recorded", firstDisclosure: false });
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.disclosureCount).toBe(2);
    expect(resolved.record.firstDisclosedAt).toBe(NOW);
    expect(resolved.record.access).toBe("allowed");
  });

  it("S4 opt-out 关闭后续受保护读取（§7 臂 1 服务半）：access → protected_data_opted_out；审计链有序", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(store.recordProtectedDataDisclosure(disclosureInput())).toMatchObject({ status: "recorded", firstDisclosure: true });
    expect(
      store.recordProtectedDataTransition(
        transitionInput({ transition: "opted-out", at: "2026-12-07T15:02:00.000Z", reason: "user opt-out" }),
      ),
    ).toMatchObject({ status: "recorded", record: { transition: "opted-out" } });
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.state).toBe("opted-out");
    expect(resolved.record.access).toBe("protected_data_opted_out");
    // granted-then-revoked 审计链（§7）：迁移历史按序保留 —— opt-out 不抹历史。
    expect(resolved.record.transitions).toEqual([
      { transition: "opted-in", at: NOW, reason: "user consent recorded" },
      { transition: "opted-out", at: "2026-12-07T15:02:00.000Z", reason: "user opt-out" },
    ]);
    expect(resolved.record.firstDisclosedAt).toBe(NOW);
  });

  it("S5 撤销关闭后续受保护读取（§7 臂 2 服务半）：revoked → protected_data_revoked", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(
      store.recordProtectedDataTransition(
        transitionInput({ transition: "revoked", at: "2026-12-07T15:03:00.000Z", reason: "credential revoked" }),
      ),
    ).toMatchObject({ status: "recorded", record: { transition: "revoked" } });
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.state).toBe("revoked");
    expect(resolved.record.access).toBe("protected_data_revoked");
  });

  it("S6 状态机最新行制胜：opt-out 后 re-opt-in → allowed（reversibility 法则 —— 语义权威在 host）", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(
      store.recordProtectedDataTransition(transitionInput({ transition: "opted-out", at: "2026-12-07T15:02:00.000Z", reason: "user opt-out" })),
    ).toMatchObject({ status: "recorded" });
    expect(
      store.recordProtectedDataTransition(transitionInput({ at: "2026-12-07T15:04:00.000Z", reason: "user re-consent" })),
    ).toMatchObject({ status: "recorded" });
    const resolved = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.record.state).toBe("opted-in");
    expect(resolved.record.access).toBe("allowed");
    expect(resolved.record.transitions).toHaveLength(3);
  });

  it("S7 重启存活（§7 臂 6）：新 store 实例（同库文件）读回一致的门状态、披露标记与审计链", () => {
    const { store, databasePath } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(store.recordProtectedDataDisclosure(disclosureInput())).toMatchObject({ status: "recorded", firstDisclosure: true });
    expect(
      store.recordProtectedDataTransition(transitionInput({ transition: "revoked", at: "2026-12-07T15:03:00.000Z", reason: "credential revoked" })),
    ).toMatchObject({ status: "recorded" });
    const before = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    store.close();
    const reopened = createPayswapDurableStateStore({ databasePath });
    openStores.push(reopened);
    const after = reopened.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(after).toEqual(before);
    const audit = reopened.listProtectedDataAudit({ workspaceId: WORKSPACE });
    expect(audit.status).toBe("ok");
    if (audit.status !== "ok") return;
    expect(audit.disclosures).toHaveLength(1);
    expect(audit.transitions).toHaveLength(2);
  });

  it("S8 workspace 隔离：他 workspace 的门状态/披露互不可见", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(store.recordProtectedDataDisclosure(disclosureInput())).toMatchObject({ status: "recorded", firstDisclosure: true });
    expect(
      store.recordProtectedDataTransition(transitionInput({ workspaceId: "ws-other", principalId: "principal-2" })),
    ).toMatchObject({ status: "recorded" });
    const own = store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "principal-1" });
    expect(own.status).toBe("ok");
    if (own.status !== "ok") return;
    expect(own.record.disclosureCount).toBe(1);
    const other = store.resolveProtectedDataState({ workspaceId: "ws-other", principalId: "principal-1" });
    expect(other.status).toBe("ok");
    if (other.status !== "ok") return;
    // 同主体在未授权 workspace = never-opted-in（workspace 等值隔离）。
    expect(other.record.state).toBe("never-opted-in");
    expect(other.record.access).toBe("protected_data_never_opted_in");
    const audit = store.listProtectedDataAudit({ workspaceId: WORKSPACE });
    expect(audit.status).toBe("ok");
    if (audit.status !== "ok") return;
    expect(audit.disclosures.every((row) => row.workspaceId === WORKSPACE)).toBe(true);
    expect(audit.transitions.every((row) => row.workspaceId === WORKSPACE)).toBe(true);
  });

  it("S9 fail-closed 输入：空白字段 / 非 ISO 时刻 / 迁移枚举外 → protected_data_input_invalid（零行）", () => {
    const { store } = freshStore();
    const badDisclosures = [
      disclosureInput({ workspaceId: "" }),
      disclosureInput({ workspaceId: "   " }),
      disclosureInput({ principalId: "" }),
      disclosureInput({ subject: "" }),
      disclosureInput({ disclosedAt: "" }),
      disclosureInput({ disclosedAt: "2026-13-99T00:00:00.000Z" }),
    ];
    for (const bad of badDisclosures) {
      expect(store.recordProtectedDataDisclosure(bad)).toMatchObject({ status: "refused", code: "protected_data_input_invalid" });
    }
    const badTransitions = [
      transitionInput({ workspaceId: "" }),
      transitionInput({ principalId: "" }),
      transitionInput({ transition: "paused" }),
      transitionInput({ transition: "" }),
      transitionInput({ at: "not-iso" }),
      transitionInput({ reason: "" }),
    ];
    for (const bad of badTransitions) {
      expect(store.recordProtectedDataTransition(bad)).toMatchObject({ status: "refused", code: "protected_data_input_invalid" });
    }
    expect(store.resolveProtectedDataState({ workspaceId: "", principalId: "principal-1" })).toMatchObject({
      status: "refused",
      code: "protected_data_input_invalid",
    });
    expect(store.resolveProtectedDataState({ workspaceId: WORKSPACE, principalId: "" })).toMatchObject({
      status: "refused",
      code: "protected_data_input_invalid",
    });
    expect(store.listProtectedDataAudit({ workspaceId: "" })).toMatchObject({
      status: "refused",
      code: "protected_data_input_invalid",
    });
    const audit = store.listProtectedDataAudit({ workspaceId: WORKSPACE });
    expect(audit.status).toBe("ok");
    if (audit.status !== "ok") return;
    expect(audit.disclosures).toEqual([]);
    expect(audit.transitions).toEqual([]);
  });

  it("S10 granted-then-revoked 审计链（§7）：listProtectedDataAudit 按序披露 + 迁移全史 —— 足以确立曾授权后撤销", () => {
    const { store } = freshStore();
    expect(store.recordProtectedDataTransition(transitionInput())).toMatchObject({ status: "recorded" });
    expect(store.recordProtectedDataDisclosure(disclosureInput())).toMatchObject({ status: "recorded", firstDisclosure: true });
    expect(store.recordProtectedDataDisclosure(disclosureInput({ subject: "payment-activity", disclosedAt: "2026-12-07T15:01:00.000Z" }))).toMatchObject({
      status: "recorded",
      firstDisclosure: false,
    });
    expect(
      store.recordProtectedDataTransition(transitionInput({ transition: "revoked", at: "2026-12-07T15:03:00.000Z", reason: "credential revoked" })),
    ).toMatchObject({ status: "recorded" });
    const audit = store.listProtectedDataAudit({ workspaceId: WORKSPACE });
    expect(audit.status).toBe("ok");
    if (audit.status !== "ok") return;
    expect(audit.disclosures.map((row) => row.subject)).toEqual(["account-overview", "payment-activity"]);
    expect(audit.disclosures[0]?.disclosedAt).toBe(NOW);
    expect(audit.transitions.map((row) => row.transition)).toEqual(["opted-in", "revoked"]);
    expect(audit.transitions[1]?.reason).toBe("credential revoked");
  });
});
