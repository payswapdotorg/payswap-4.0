/**
 * PaySwap P8 wave I-a —— 统一资金移动控制面投影电池（shared CONTRACT「P8 wave I-a」
 * 2026-12-07 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现 —— TL1 handoff §8 服务半 + §7 生产读缝服务半）：
 * 1. **结构**：handle 面恰十九方法（wave I-a 增 assembleControlSurface 一面 ——
 *    D/G/H 电池结构断言同步更新）。
 * 2. **§7 读缝接线**：fail-closed 自身输入先于门；门 = 组装必经第一步
 *    resolveProtectedDataState —— access ≠ allowed 整体拒绝（原词透传，零 item）。
 * 3. **十一态闭集先序**（单遍首中；I-a 更正）：reconciliation → read-back-pending → submitted →
 *    consent-refused 否决层 → execution-not-provisioned → offer-outstanding →
 *    consent-outstanding → authorized（recipient 权威门控）→ evidence-backed →
 *    candidate-route 地板。
 * 4. **反伪造**：route 居首而 grant 缺席 → 永不 authorized（handoff §8）。
 * 5. **basis 面**：每 item 九域机器可读 why（I-a 更正 + consentRefused /
 *    recipientRefusalCode；executionStage + reconciliationVerdict 闭集）。
 * 6. **逐 candidate recipient 权威**：验证恒经 resolveRecipientRecord；refused =
 *    非证据支撑（非全读拒绝）。
 * 7. **纯读面**：零写入；now 逐字回显 generatedAt；重启存活；workspace 隔离。
 * 8. **fail-closed 输入**：control_surface_input_invalid（零 item）。
 *
 * RED = 特征缺席：assembleControlSurface 尚未存在 → S 臂 not-a-function；S0 结构
 * 18 ≠ 19。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPayswapDurableStateStore } from "@zcode/services/node";

const NOW = "2026-12-07T16:00:00.000Z";
const WORKSPACE = "ws-p8i";
const PRINCIPAL = "principal-1";

const ACCEPTANCES = JSON.stringify([{ rail: { class: "card" } }]);
const MATERIAL_1 = JSON.stringify({
  displayName: "P8I Recipient",
  destinations: [{ rail: { class: "card" }, currency: "USD" }],
});
const MATERIAL_2 = JSON.stringify({
  displayName: "P8I Recipient Revised",
  destinations: [{ rail: { class: "card" }, currency: "USD" }],
});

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
    // Windows 句柄释放时滞（EBUSY/EPERM）—— 有界重试（D3/G/H 电池同款纪律）。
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
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8i-"));
  createdDirs.push(dir);
  const databasePath = join(dir, "payswap-state.sqlite");
  const store = createPayswapDurableStateStore({ databasePath });
  openStores.push(store);
  return { store, databasePath };
}

/** S 臂直投声明输入（wave G 电池 fixture 同构）。 */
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
    principalId: overrides?.principalId ?? PRINCIPAL,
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
    evidenceRef: overrides?.evidenceRef ?? "ev-p8i-1",
    source: overrides?.source ?? "provider-read-back",
    verifiedAt: overrides?.verifiedAt ?? NOW,
    acceptancesJson: overrides?.acceptancesJson ?? ACCEPTANCES,
    freshnessBoundMs: overrides?.freshnessBoundMs ?? 3_600_000,
    verifiedBy: overrides?.verifiedBy ?? PRINCIPAL,
  };
}

/** §7 读缝 setup：opt-in 迁移 + 首次披露（门 allowed 的唯一路径）。 */
function optIn(store: ReturnType<typeof createPayswapDurableStateStore>): void {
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

/** S 臂 candidate 快照（权威输出直投 —— surface 永不升级快照）。 */
function candidate(overrides?: {
  readonly intentId?: string;
  readonly kind?: string;
  readonly routePresent?: boolean;
  readonly recipientId?: string;
  readonly grant?: { readonly grantId: string; readonly valid: boolean };
  readonly consent?: { readonly state: string };
  readonly offer?: { readonly participantId: string; readonly committed: boolean };
  readonly execution?: {
    readonly eligibilityPassed: boolean;
    readonly provisioned: boolean;
    readonly submittedAt?: string;
    readonly readBackAt?: string;
    readonly reconciliation?: { readonly verdict: string; readonly contradiction: boolean };
  };
}) {
  return {
    intentId: overrides?.intentId ?? "0193b2a6-8f5e-7000-8000-000000000001",
    kind: overrides?.kind ?? "send",
    routePresent: overrides?.routePresent ?? true,
    ...(overrides?.recipientId !== undefined ? { recipientId: overrides.recipientId } : {}),
    ...(overrides?.grant !== undefined ? { grant: overrides.grant } : {}),
    ...(overrides?.consent !== undefined ? { consent: overrides.consent } : {}),
    ...(overrides?.offer !== undefined ? { offer: overrides.offer } : {}),
    ...(overrides?.execution !== undefined ? { execution: overrides.execution } : {}),
  };
}

/** S 臂组装输入（caller 权威快照直投）。 */
function surfaceInput(
  candidates: readonly ReturnType<typeof candidate>[],
  overrides?: { readonly workspaceId?: string; readonly principalId?: string; readonly now?: string },
) {
  return {
    workspaceId: overrides?.workspaceId ?? WORKSPACE,
    principalId: overrides?.principalId ?? PRINCIPAL,
    now: overrides?.now ?? NOW,
    candidates,
  };
}

// ---------------------------------------------------------------------------

describe("P8 wave I-a —— 统一资金移动控制面投影（handoff §8 服务半 + §7 读缝服务半）", () => {
  it("S0 结构：handle 面恰三十六方法（wave I-a 增 assembleControlSurface —— D/G/H 电池结构断言同步更新；P8.3 加性同步更新）", () => {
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

  it("S1 §7 读缝接线：从未 opt-in → 整体拒绝 protected_data_never_opted_in（零 item —— 门先于任何投影）", () => {
    const { store } = freshStore();
    expect(store.assembleControlSurface(surfaceInput([candidate()]))).toMatchObject({
      status: "refused",
      code: "protected_data_never_opted_in",
    });
  });

  it("S2 读缝接线：opt-out → protected_data_opted_out（后续受保护读取被门拦截）", () => {
    const { store } = freshStore();
    optIn(store);
    expect(
      store.recordProtectedDataTransition({
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        transition: "opted-out",
        at: "2026-12-07T16:01:00.000Z",
        reason: "user opt-out",
      }),
    ).toMatchObject({ status: "recorded" });
    expect(store.assembleControlSurface(surfaceInput([candidate()]))).toMatchObject({
      status: "refused",
      code: "protected_data_opted_out",
    });
  });

  it("S3 读缝接线：revoked → protected_data_revoked（凭据撤销后整体拒绝）", () => {
    const { store } = freshStore();
    optIn(store);
    expect(
      store.recordProtectedDataTransition({
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        transition: "revoked",
        at: "2026-12-07T16:02:00.000Z",
        reason: "credential revoked",
      }),
    ).toMatchObject({ status: "recorded" });
    expect(store.assembleControlSurface(surfaceInput([candidate()]))).toMatchObject({
      status: "refused",
      code: "protected_data_revoked",
    });
  });

  it("S4 地板态：bare candidate（route 在场、无任何权威）→ candidate-route；generatedAt = now 逐字；basis 九域全假/none（I-a 更正 +2 域）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(surfaceInput([candidate()]));
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.workspaceId).toBe(WORKSPACE);
    expect(assembled.surface.principalId).toBe(PRINCIPAL);
    expect(assembled.surface.generatedAt).toBe(NOW);
    expect(assembled.surface.items).toEqual([
      {
        intentId: "0193b2a6-8f5e-7000-8000-000000000001",
        kind: "send",
        displayState: "candidate-route",
        basis: {
          routePresent: true,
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
    ]);
  });

  it("S5 evidence-backed：recipient 当席验证（resolveRecipientRecord ok）→ evidence-backed；basis.recipientVerified 真", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    const assembled = store.assembleControlSurface(surfaceInput([candidate({ recipientId: "recipient-1" })]));
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("evidence-backed");
    expect(assembled.surface.items[0]?.basis.recipientVerified).toBe(true);
  });

  it("S6 offer-outstanding：参与者未承诺 → offer-outstanding（压过 evidence-backed）", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1", offer: { participantId: "participant-1", committed: false } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("offer-outstanding");
    expect(assembled.surface.items[0]?.basis.offerOutstanding).toBe(true);
    expect(assembled.surface.items[0]?.basis.recipientVerified).toBe(true);
  });

  it("S7 consent-outstanding：受影响方未同意 → consent-outstanding（敌意快照 grant 在场亦按先序显示 outstanding 态 —— 反伪造）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({ consent: { state: "outstanding" }, grant: { grantId: "grant-1", valid: true } }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("consent-outstanding");
    expect(assembled.surface.items[0]?.basis.consentOutstanding).toBe(true);
    expect(assembled.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("S8 authorized：恰一有效 grant 快照、无 outstanding 门 → authorized；无效 grant（valid:false）跌回 candidate-route", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({ grant: { grantId: "grant-1", valid: true } }),
        candidate({ intentId: "0193b2a6-8f5e-7000-8000-000000000002", grant: { grantId: "grant-2", valid: false } }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("authorized");
    expect(assembled.surface.items[0]?.basis.grantPresent).toBe(true);
    expect(assembled.surface.items[1]?.displayState).toBe("candidate-route");
  });

  it("S9 execution-not-provisioned：eligibility 通过但无 provisioned provider-write 路径 → execution-not-provisioned（authorized 之上）；eligibility 未通过 → 跌回 authorized", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({ grant: { grantId: "grant-1", valid: true }, execution: { eligibilityPassed: true, provisioned: false } }),
        candidate({
          intentId: "0193b2a6-8f5e-7000-8000-000000000002",
          grant: { grantId: "grant-2", valid: true },
          execution: { eligibilityPassed: false, provisioned: false },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("execution-not-provisioned");
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("eligible-unprovisioned");
    expect(assembled.surface.items[1]?.displayState).toBe("authorized");
  });

  it("S10 submitted：provider 操作已尝试（submittedAt 在场、无 read-back）→ submitted", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          grant: { grantId: "grant-1", valid: true },
          execution: { eligibilityPassed: true, provisioned: true, submittedAt: "2026-12-07T16:01:00.000Z" },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("submitted");
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("submitted");
  });

  it("S11 read-back-pending：read-back 在场而无权威结局 → read-back-pending", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          grant: { grantId: "grant-1", valid: true },
          execution: {
            eligibilityPassed: true,
            provisioned: true,
            submittedAt: "2026-12-07T16:01:00.000Z",
            readBackAt: "2026-12-07T16:02:00.000Z",
          },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("read-back-pending");
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("read-back-pending");
  });

  it("S12 reconciled：权威结局证据确立结果 —— settled 与 failed 皆 reconciled（verdict 载入 basis）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          grant: { grantId: "grant-1", valid: true },
          execution: {
            eligibilityPassed: true,
            provisioned: true,
            submittedAt: "2026-12-07T16:01:00.000Z",
            readBackAt: "2026-12-07T16:02:00.000Z",
            reconciliation: { verdict: "settled", contradiction: false },
          },
        }),
        candidate({
          intentId: "0193b2a6-8f5e-7000-8000-000000000002",
          grant: { grantId: "grant-2", valid: true },
          execution: {
            eligibilityPassed: true,
            provisioned: true,
            submittedAt: "2026-12-07T16:01:00.000Z",
            readBackAt: "2026-12-07T16:02:00.000Z",
            reconciliation: { verdict: "failed", contradiction: false },
          },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("reconciled");
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("reconciled");
    expect(assembled.surface.items[0]?.basis.reconciliationVerdict).toBe("settled");
    expect(assembled.surface.items[1]?.displayState).toBe("reconciled");
    expect(assembled.surface.items[1]?.basis.reconciliationVerdict).toBe("failed");
  });

  it("S13 indeterminate：reconciliation 矛盾（contradiction = true）→ indeterminate", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          grant: { grantId: "grant-1", valid: true },
          execution: {
            eligibilityPassed: true,
            provisioned: true,
            submittedAt: "2026-12-07T16:01:00.000Z",
            readBackAt: "2026-12-07T16:02:00.000Z",
            reconciliation: { verdict: "settled", contradiction: true },
          },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("indeterminate");
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("indeterminate");
  });

  it("S14 反伪造（handoff §8）：route 居首而 grant 缺席 → 永不 authorized（仍 candidate-route）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(surfaceInput([candidate()]));
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    const displayState = assembled.surface.items[0]?.displayState;
    expect(displayState).toBe("candidate-route");
    expect(displayState).not.toBe("authorized");
  });

  it("S15 fail-closed 输入（先于门）：空白 workspace/principal/intentId/kind、非 ISO now/submittedAt、consent.state 出闭集 → control_surface_input_invalid（零 item）", () => {
    const { store } = freshStore();
    optIn(store);
    const hostileInputs = [
      surfaceInput([candidate()], { workspaceId: "" }),
      surfaceInput([candidate()], { workspaceId: "   " }),
      surfaceInput([candidate()], { principalId: "" }),
      surfaceInput([candidate()], { now: "not-iso" }),
      surfaceInput([candidate({ intentId: "" })]),
      surfaceInput([candidate({ kind: "" })]),
      surfaceInput([candidate({ consent: { state: "weird" } })]),
      surfaceInput([candidate({ execution: { eligibilityPassed: true, provisioned: true, submittedAt: "not-iso" } })]),
    ];
    for (const bad of hostileInputs) {
      expect(store.assembleControlSurface(bad)).toMatchObject({
        status: "refused",
        code: "control_surface_input_invalid",
      });
    }
  });

  it("S16 workspace 隔离：recipient 验证 workspace 等值 —— 他 workspace 同 recipientId 非 evidence-backed（门亦逐 workspace opt-in）", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(
      store.recordProtectedDataTransition({
        workspaceId: "ws-other",
        principalId: PRINCIPAL,
        transition: "opted-in",
        at: NOW,
        reason: "user consent recorded",
      }),
    ).toMatchObject({ status: "recorded" });
    expect(
      store.recordProtectedDataDisclosure({
        workspaceId: "ws-other",
        principalId: PRINCIPAL,
        subject: "balance-detail",
        disclosedAt: NOW,
      }),
    ).toMatchObject({ status: "recorded", firstDisclosure: true });
    const own = store.assembleControlSurface(surfaceInput([candidate({ recipientId: "recipient-1" })]));
    expect(own.status).toBe("ok");
    if (own.status !== "ok") return;
    expect(own.surface.items[0]?.displayState).toBe("evidence-backed");
    const other = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1" })], { workspaceId: "ws-other" }),
    );
    expect(other.status).toBe("ok");
    if (other.status !== "ok") return;
    expect(other.surface.items[0]?.displayState).toBe("candidate-route");
  });

  it("S17 重启存活：新 store 实例（同库文件）+ 同快照 → 同一 surface（门与验证读自 durable 库）", () => {
    const { store, databasePath } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    const input = surfaceInput([
      candidate({ recipientId: "recipient-1", grant: { grantId: "grant-1", valid: true } }),
    ]);
    const before = store.assembleControlSurface(input);
    expect(before.status).toBe("ok");
    store.close();
    const reopened = createPayswapDurableStateStore({ databasePath });
    openStores.push(reopened);
    const after = reopened.assembleControlSurface(input);
    expect(after).toEqual(before);
  });
});

describe("P8 wave I-a 更正（handoff §2 强制更正：refused consent 否决态 + authorized recipient 权威门控 + basis 九域）", () => {
  it("C1 拒绝否决：refused consent + valid grant → consent-refused（永不 authorized）；basis.consentRefused 真且 grantPresent 真", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ consent: { state: "refused" }, grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("consent-refused");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(true);
    expect(assembled.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("C2 否决不可被非执行证据静默复活：refused consent + offer committed + eligibility 通过 → 仍 consent-refused（executionStage 诚实载入 basis）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          consent: { state: "refused" },
          offer: { participantId: "participant-1", committed: true },
          grant: { grantId: "grant-1", valid: true },
          execution: { eligibilityPassed: true, provisioned: false },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("consent-refused");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.displayState).not.toBe("execution-not-provisioned");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(true);
    expect(assembled.surface.items[0]?.basis.offerOutstanding).toBe(false);
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("eligible-unprovisioned");
  });

  it("C3 否决压过 evidence-backed：refused consent + recipient 当席验证 → consent-refused", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({ recipientId: "recipient-1", consent: { state: "refused" }, grant: { grantId: "grant-1", valid: true } }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("consent-refused");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(true);
    expect(assembled.surface.items[0]?.basis.recipientVerified).toBe(true);
  });

  it("C4 执行事实与否决并存：refused consent + submitted → submitted（历史执行事实先于否决）；basis.consentRefused 机器可读持久可见；永不 authorized", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          consent: { state: "refused" },
          grant: { grantId: "grant-1", valid: true },
          execution: { eligibilityPassed: true, provisioned: true, submittedAt: "2026-12-07T16:01:00.000Z" },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("submitted");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(true);
    expect(assembled.surface.items[0]?.basis.executionStage).toBe("submitted");
  });

  it("C5 显式 re-consent 是恢复授权唯一路径（保持语义）：granted + 同一 grant → authorized", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ consent: { state: "granted" }, grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("authorized");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(false);
  });

  it("C6 快照缺席 ≠ outstanding ≠ granted（host I-b 供图义务法则）：consent 缺席 + grant → authorized（保持语义）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("authorized");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(false);
    expect(assembled.surface.items[0]?.basis.consentOutstanding).toBe(false);
  });

  it("P1 route 缺席 + grant = 安全语义（保持）：authorized 且 basis.routePresent 假 —— route 是 basis 上下文而非授权要件", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ routePresent: false, grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("authorized");
    expect(assembled.surface.items[0]?.basis.routePresent).toBe(false);
  });

  it("P2 offer-outstanding 压过 authorized（保持语义）：offer 未承诺 + grant → offer-outstanding", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ offer: { participantId: "participant-1", committed: false }, grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("offer-outstanding");
    expect(assembled.surface.items[0]?.basis.offerOutstanding).toBe(true);
    expect(assembled.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("P3 reconciled 结局与否决并存：reconciliation settled + refused consent → reconciled；basis.consentRefused 真（矛盾持久机器可读；verdict 永不被伪造改写）", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([
        candidate({
          consent: { state: "refused" },
          grant: { grantId: "grant-1", valid: true },
          execution: {
            eligibilityPassed: true,
            provisioned: true,
            submittedAt: "2026-12-07T16:01:00.000Z",
            readBackAt: "2026-12-07T16:02:00.000Z",
            reconciliation: { verdict: "settled", contradiction: false },
          },
        }),
      ]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("reconciled");
    expect(assembled.surface.items[0]?.basis.reconciliationVerdict).toBe("settled");
    expect(assembled.surface.items[0]?.basis.consentRefused).toBe(true);
  });

  it("R1 grant + recipient 缺席 → 永不 authorized（跌回 candidate-route）；basis.recipientRefusalCode = recipient_absent", () => {
    const { store } = freshStore();
    optIn(store);
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-missing", grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("candidate-route");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.basis.recipientVerified).toBe(false);
    expect(assembled.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_absent");
    expect(assembled.surface.items[0]?.basis.grantPresent).toBe(true);
  });

  it("R2 grant + recipient 已声明未验证 → 永不 authorized；recipientRefusalCode = recipient_unverified", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1", grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("candidate-route");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_unverified");
  });

  it("R3 陈旧修订法则：grant + recipient 材料修订（当前修订未验证）→ 永不 authorized；recipientRefusalCode = recipient_unverified", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput({ revision: 1 }))).toMatchObject({ status: "verified" });
    expect(store.declareRecipient(declarationInput({ materialJson: MATERIAL_2 }))).toMatchObject({
      status: "declared",
      record: { revision: 2 },
    });
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1", grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("candidate-route");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.displayState).not.toBe("evidence-backed");
    expect(assembled.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_unverified");
  });

  it("R4 grant + 已撤销 recipient → 永不 authorized（撤销压倒一切，含已验证修订）；recipientRefusalCode = recipient_revoked", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    expect(
      store.revokeRecipient({
        workspaceId: WORKSPACE,
        recipientId: "recipient-1",
        revocationId: "revoke-1",
        revokedAt: NOW,
        reason: "beneficiary revoked",
      }),
    ).toMatchObject({ status: "revoked" });
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1", grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("candidate-route");
    expect(assembled.surface.items[0]?.displayState).not.toBe("authorized");
    expect(assembled.surface.items[0]?.basis.recipientRefusalCode).toBe("recipient_revoked");
  });

  it("R5 authorized 门控保持路径：recipient 当前修订验证 ok + grant → authorized；recipientRefusalCode null", () => {
    const { store } = freshStore();
    optIn(store);
    expect(store.declareRecipient(declarationInput())).toMatchObject({ status: "declared" });
    expect(store.verifyRecipient(verificationInput())).toMatchObject({ status: "verified" });
    const assembled = store.assembleControlSurface(
      surfaceInput([candidate({ recipientId: "recipient-1", grant: { grantId: "grant-1", valid: true } })]),
    );
    expect(assembled.status).toBe("ok");
    if (assembled.status !== "ok") return;
    expect(assembled.surface.items[0]?.displayState).toBe("authorized");
    expect(assembled.surface.items[0]?.basis.recipientVerified).toBe(true);
    expect(assembled.surface.items[0]?.basis.recipientRefusalCode).toBeNull();
  });
});
