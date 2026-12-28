/**
 * PaySwap P8 wave D —— 持久化基座电池（shared CONTRACT「P8 wave D —— 持久化基座」
 * 2026-12-05 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现）：
 * 1. **存储技术**：`node:sqlite`（DatabaseSync）自有 DB 文件（WAL + busy_timeout）；
 *    迁移走仓库既有 `@zcode/shared/sqlite-migrations` 框架（每迁移带 touchedTables
 *    清单；加性演进）—— 同一路径重复打开幂等，迁移不重复执行、不破坏既有状态。
 * 2. **持久意图/出处（Finding B）**：意图与逐主体 provenance 从进程内 Map 迁移为
 *    durable 投影 —— 重启不丢；每主体隔离键（principal + intentId + revision）唯一；
 *    逐字重声明或同键不同 factsDigest → typed `intent_redeclared`（fail-closed，
 *    无静默覆盖）；不同主体永不碰撞。
 * 3. **durable exactly-once 消费（Finding A 升级）**：inbound 验证注册表的消费记录
 *    获得持久唯一约束 —— per verificationRef 在**同库文件的所有 store 实例**间恰好
 *    一次；逐字重放 → `verification_replayed` 且携带**同一**确定性 admissionId；
 *    进程内注册表重启 fail-closed 丢失的诚实边界，durable 版不再成立。
 * 4. **append-only 证据账本（Finding C）**：P7-D 内存证据账本落同库专表 —— API 面不变
 *    （append/records 同形，同五 kind、同逐 kind 闭合载荷键集、同拒绝码
 *    evidence_event_kind_unknown / evidence_event_payload_invalid /
 *    evidence_anchor_missing，stage 由 kind 派生），行为逐字保持；锚定强化 ——
 *    从单字段 idempotencyKey 存在性探测升级为多重匹配（leg-outcome ← leg-submitted:
 *    idempotencyKey+legId+operationId；read-back ← leg-submitted: idempotencyKey+legId；
 *    reconciliation-verdict ← read-back: seq+idempotencyKey+legId）；逐行 prev-digest
 *    哈希链随迁移加入 —— 篡改在读取面可检（`evidence_chain_tampered`）。
 * 5. **重启生存（Finding B 核心）**：写行 → close → 同库路径重开**新** store 实例 ——
 *    行/主体/锚定/消费状态逐字存活、唯一性照常成立。
 *
 * 计划的公共面（GREEN 步骤的设计契约；本电池先钉住它）：
 * - 模块 `packages/services/src/payswap/durableState.ts` 导出
 *   `createPayswapDurableStateStore(options: { databasePath: string })`，返回 handle，
 *   面恰：`close()` / `declareIntent()` / `listIntents({ principalId })` /
 *   `consumeVerification()` / `appendEvidence()` / `recordsEvidence()` ——
 *   结构上无 update/delete/rewrite 面。
 * - `recordsEvidence()` 在读取面验链，返回
 *   `{ status: "ok", records } | { status: "refused", code: "evidence_chain_tampered" }`。
 * - 物理探针面（篡改/迁移观察所需）：证据专表 `payswap_evidence`（`seq` 序号列、
 *   `row_digest` 行摘要列）；迁移 journal 为框架默认 `schema_migration`。
 *
 * RED = 特征缺席：durableState 模块与其桶导出尚未存在 → 每行 not-a-function 失败。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPayswapDurableExecutionEvidenceLedger,
  createPayswapDurableStateStore,
  reconcilePayswapExecution,
  type PayswapExecutionReadBackPort,
  type PayswapReadBackOutcome,
} from "@zcode/services/node";

const NOW = "2026-12-05T12:00:00.000Z";

/** 每个用例自建 DB 文件（避免用例间串扰）；store 与裸连接都由用例自行关闭。 */
const tempDirs: string[] = [];

afterEach(() => {
  // Windows：句柄未全放时会 EPERM/ENOTEMPTY —— 清理尽力而为，不判失败。
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响裁决。
    }
  }
});

function createStateDb(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const databasePath = join(dir, "payswap-state.sqlite");
  const store = createPayswapDurableStateStore({ databasePath });
  return { dir, databasePath, store };
}

/** P7-D 形状的合法 leg 链事件（consume → submit → outcome → read-back → verdict）。 */
function legChainInputs(params: {
  operationId: string;
  authorizationId: string;
  payerPartyKey: string;
  legId: string;
  idempotencyKey: string;
}) {
  return [
    {
      kind: "authorization-consumed" as const,
      at: NOW,
      operationId: params.operationId,
      authorizationId: params.authorizationId,
      payerPartyKey: params.payerPartyKey,
    },
    {
      kind: "leg-submitted" as const,
      at: NOW,
      operationId: params.operationId,
      legId: params.legId,
      idempotencyKey: params.idempotencyKey,
      authorizationId: params.authorizationId,
      payerPartyKey: params.payerPartyKey,
      providerOperation: "psp.transfer",
      amount: { value: "10.00", currency: "USD" },
    },
    {
      kind: "leg-outcome" as const,
      at: NOW,
      operationId: params.operationId,
      legId: params.legId,
      idempotencyKey: params.idempotencyKey,
      authorizationId: params.authorizationId,
      outcome: "submitted" as const,
      providerRef: `prov-${params.legId}`,
    },
    {
      kind: "read-back" as const,
      at: NOW,
      legId: params.legId,
      idempotencyKey: params.idempotencyKey,
      outcome: "settled" as const,
      providerRef: `prov-${params.legId}`,
      settledAt: "2026-12-05T13:00:00.000Z",
    },
    {
      kind: "reconciliation-verdict" as const,
      at: NOW,
      legId: params.legId,
      idempotencyKey: params.idempotencyKey,
      verdict: "settled" as const,
      contradiction: false,
      localOutcome: "submitted" as const,
      readBackEventId: 4,
    },
  ];
}

describe("P8 wave D — the durable-state base (persistent intent/provenance, durable exactly-once consumption, append-only evidence ledger)", () => {
  it("S1: opening a store on a fresh path creates its own DB file and applies migrations through the shared framework; reopening the same path is idempotent", () => {
    const { databasePath, store } = createStateDb("payswap-p8d-bootstrap-");
    // 自有 DB 文件：store 打开即真实落盘（node:sqlite DatabaseSync，非内存影子）。
    expect(existsSync(databasePath)).toBe(true);
    // 迁移走 @zcode/shared/sqlite-migrations 框架 —— journal 里留下已应用迁移记录。
    const raw = new DatabaseSync(databasePath);
    const journal = raw.prepare("select count(*) as applied from schema_migration").get() as {
      applied: number;
    };
    expect(journal.applied).toBeGreaterThan(0);
    raw.close();
    store.close();
    // 同路径二次打开幂等：迁移不重复执行、不破坏既有状态，新写入照常成功。
    const reopened = createPayswapDurableStateStore({ databasePath });
    expect(
      reopened.declareIntent({
        principalId: "p-1",
        intentId: "i-s1",
        intentRevision: 1,
        factsDigest: "digest-s1",
        declaredAt: NOW,
      }),
    ).toMatchObject({ status: "declared" });
    reopened.close();
    const again = createPayswapDurableStateStore({ databasePath });
    expect(again.listIntents({ principalId: "p-1" }).length).toBe(1);
    again.close();
  });

  it("S2: intent keys are unique per (principalId, intentId, intentRevision) — identical re-declaration and same-key digest drift are typed refusals, distinct principals never collide", () => {
    const { store } = createStateDb("payswap-p8d-intent-");
    const input = {
      principalId: "p-1",
      intentId: "i-s2",
      intentRevision: 1,
      factsDigest: "digest-s2",
      declaredAt: NOW,
    };
    const first = store.declareIntent(input);
    expect(first).toMatchObject({ status: "declared" });
    if (first.status !== "declared") return;
    expect(first.record).toMatchObject(input);
    // 逐字重声明 → intent_redeclared（fail-closed，无静默覆盖）。
    expect(store.declareIntent(input)).toMatchObject({ status: "refused", code: "intent_redeclared" });
    // 同键不同 factsDigest → 同样 intent_redeclared（覆盖与漂移都不可表示）。
    expect(
      store.declareIntent({ ...input, factsDigest: "digest-s2-drift" }),
    ).toMatchObject({ status: "refused", code: "intent_redeclared" });
    // revision 进键：新 revision 是新意图（非覆盖）。
    expect(
      store.declareIntent({ ...input, intentRevision: 2 }),
    ).toMatchObject({ status: "declared" });
    // 不同主体同 (intentId, revision) 永不碰撞。
    expect(
      store.declareIntent({ ...input, principalId: "p-2" }),
    ).toMatchObject({ status: "declared" });
    expect(store.listIntents({ principalId: "p-1" }).length).toBe(2);
    expect(store.listIntents({ principalId: "p-2" }).length).toBe(1);
    // 输入校验 fail-closed：空 principalId / intentId / factsDigest → intent_input_invalid，零副作用。
    for (const invalid of [
      { ...input, principalId: "" },
      { ...input, intentId: "" },
      { ...input, factsDigest: "" },
      { ...input, declaredAt: "" },
    ]) {
      expect(store.declareIntent(invalid)).toMatchObject({
        status: "refused",
        code: "intent_input_invalid",
      });
    }
    expect(store.listIntents({ principalId: "p-1" }).length).toBe(2);
    store.close();
  });

  it("S3 (Finding B): intents survive restart — close, reopen a NEW store on the same databasePath, and the intent is present and still unique", () => {
    const { databasePath, store } = createStateDb("payswap-p8d-restart-");
    const input = {
      principalId: "p-1",
      intentId: "i-s3",
      intentRevision: 1,
      factsDigest: "digest-s3",
      declaredAt: NOW,
    };
    expect(store.declareIntent(input)).toMatchObject({ status: "declared" });
    store.close();
    // 进程生命周期边界：全新实例、同一 DB 文件。
    const reopened = createPayswapDurableStateStore({ databasePath });
    const intents = reopened.listIntents({ principalId: "p-1" });
    expect(intents.length).toBe(1);
    expect(intents[0]).toMatchObject(input);
    // 唯一性随重启存活：重开后逐字重声明 / 同键漂移仍被拒。
    expect(reopened.declareIntent(input)).toMatchObject({ status: "refused", code: "intent_redeclared" });
    expect(
      reopened.declareIntent({ ...input, factsDigest: "digest-s3-drift" }),
    ).toMatchObject({ status: "refused", code: "intent_redeclared" });
    reopened.close();
  });

  it("S4 (Finding A durable upgrade): verification consumption is exactly-once across ALL store instances on the same database file — verbatim retry is verification_replayed with the SAME admissionId, and the state survives restart", () => {
    const { databasePath, store: storeA } = createStateDb("payswap-p8d-consume-");
    const input = { verificationRef: "ver-s4", admissionKey: "admit-s4", consumedAt: NOW };
    const first = storeA.consumeVerification(input);
    expect(first).toMatchObject({ status: "consumed" });
    if (first.status !== "consumed") return;
    // admissionId 确定性（重启/跨实例可复现，非进程内随机）。
    expect(first.record.admissionId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.record).toMatchObject(input);
    // 同实例逐字重试 → verification_replayed，携带同一 admissionId（零新授权）。
    const retry = storeA.consumeVerification(input);
    expect(retry).toMatchObject({ status: "refused", code: "verification_replayed" });
    if (retry.status !== "refused" || retry.code !== "verification_replayed") return;
    expect(retry.admissionId).toBe(first.record.admissionId);
    // 第二个 store 实例（同一 databasePath、WAL 双连接并发）共享消费状态。
    const storeB = createPayswapDurableStateStore({ databasePath });
    expect(storeB.consumeVerification(input)).toMatchObject({
      status: "refused",
      code: "verification_replayed",
      admissionId: first.record.admissionId,
    });
    // 不同 verificationRef 互不串扰 —— 各自恰一消费、各自确定性 id。
    const other = storeB.consumeVerification({
      verificationRef: "ver-s4-other",
      admissionKey: "admit-s4-other",
      consumedAt: NOW,
    });
    expect(other).toMatchObject({ status: "consumed" });
    if (other.status !== "consumed") return;
    expect(other.record.admissionId).not.toBe(first.record.admissionId);
    // 输入校验 fail-closed：空 verificationRef / admissionKey → verification_input_invalid。
    expect(
      storeB.consumeVerification({ verificationRef: "", admissionKey: "admit-s4", consumedAt: NOW }),
    ).toMatchObject({ status: "refused", code: "verification_input_invalid" });
    expect(
      storeB.consumeVerification({ verificationRef: "ver-s4-x", admissionKey: "", consumedAt: NOW }),
    ).toMatchObject({ status: "refused", code: "verification_input_invalid" });
    storeA.close();
    storeB.close();
    // 重启后 durable exactly-once 成立（Finding A 的进程内注册表在重启后 fail-closed
    // 丢失、可被重放；durable 版本不再如此）。
    const storeC = createPayswapDurableStateStore({ databasePath });
    expect(storeC.consumeVerification(input)).toMatchObject({
      status: "refused",
      code: "verification_replayed",
      admissionId: first.record.admissionId,
    });
    storeC.close();
  });

  it("S5: the durable evidence ledger is a behavior-preserving mirror of the P7-D in-memory ledger — closed event vocabulary, closed per-kind payload key sets, structural anchoring, derived stages, monotonic seq", () => {
    const { store } = createStateDb("payswap-p8d-mirror-");
    // P7-D D4 的锚定拒绝原样成立（锚缺席 = typed 拒绝，零副作用）。
    expect(
      store.appendEvidence({
        kind: "leg-submitted",
        at: NOW,
        operationId: "op-s5",
        legId: "leg-s5",
        idempotencyKey: "key-s5",
        authorizationId: "auth-s5",
        payerPartyKey: "p-1",
        providerOperation: "psp.transfer",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    expect(
      store.appendEvidence({
        kind: "leg-outcome",
        at: NOW,
        operationId: "op-s5",
        legId: "leg-s5",
        idempotencyKey: "key-s5",
        authorizationId: "auth-s5",
        outcome: "unknown",
        note: "provider-timeout",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    expect(
      store.appendEvidence({
        kind: "read-back",
        at: NOW,
        legId: "leg-s5",
        idempotencyKey: "key-s5",
        outcome: "settled",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    expect(
      store.appendEvidence({
        kind: "reconciliation-verdict",
        at: NOW,
        legId: "leg-s5",
        idempotencyKey: "key-s5",
        verdict: "settled",
        contradiction: false,
        localOutcome: "unknown",
        readBackEventId: 42,
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // P7-D D3 的合法链逐字成立：consume → submit → outcome → read-back → verdict，
    // seq 单调（1 起），stage 由 kind 派生（caller 不可供）。
    const chain = legChainInputs({
      operationId: "op-s5",
      authorizationId: "auth-s5",
      payerPartyKey: "p-1",
      legId: "leg-s5",
      idempotencyKey: "key-s5",
    });
    const read = store.recordsEvidence();
    expect(read).toMatchObject({ status: "ok" });
    if (read.status !== "ok") return;
    for (const input of chain) {
      expect(store.appendEvidence(input)).toMatchObject({ status: "appended" });
    }
    const after = store.recordsEvidence();
    expect(after).toMatchObject({ status: "ok" });
    if (after.status !== "ok") return;
    expect(after.records.map((record) => record.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(after.records.map((record) => record.stage)).toEqual([
      "user-authorization",
      "execution",
      "execution",
      "provider-read-back",
      "reconciliation",
    ]);
    // P7-D D2 的闭集拒绝原样成立（逐 kind 载荷键集闭合、敌对枚举不可表示、零副作用）。
    const refusals: Array<{ input: unknown; code: string }> = [
      {
        // 闭集外 kind —— 托管余额面在词表里根本不存在。
        input: { kind: "custody-balance", at: NOW, payerPartyKey: "p-1", balance: "100.00" },
        code: "evidence_event_kind_unknown",
      },
      {
        // 缺必需字段（leg-submitted 缺 authorizationId）。
        input: {
          kind: "leg-submitted",
          at: NOW,
          operationId: "op-s5",
          legId: "leg-s5",
          idempotencyKey: "key-s5",
          payerPartyKey: "p-1",
          providerOperation: "psp.transfer",
          amount: { value: "10.00", currency: "USD" },
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 多余字段。
        input: {
          kind: "leg-outcome",
          at: NOW,
          operationId: "op-s5",
          legId: "leg-s5",
          idempotencyKey: "key-s5",
          authorizationId: "auth-s5",
          outcome: "unknown",
          settled: true,
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— leg-outcome 闭集无 settled（结算词汇进不了执行结局）。
        input: {
          kind: "leg-outcome",
          at: NOW,
          operationId: "op-s5",
          legId: "leg-s5",
          idempotencyKey: "key-s5",
          authorizationId: "auth-s5",
          outcome: "settled",
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— read-back 闭集无 submitted。
        input: { kind: "read-back", at: NOW, legId: "leg-s5", idempotencyKey: "key-s5", outcome: "submitted" },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— verdict 闭集外。
        input: {
          kind: "reconciliation-verdict",
          at: NOW,
          legId: "leg-s5",
          idempotencyKey: "key-s5",
          verdict: "custody-settled",
          contradiction: false,
          localOutcome: "unknown",
          readBackEventId: 1,
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // caller 不可供 stage：载荷里多一个 stage 字段 = 载荷非法。
        input: {
          kind: "authorization-consumed",
          at: NOW,
          stage: "execution",
          operationId: "op-s5",
          authorizationId: "auth-s5",
          payerPartyKey: "p-9",
        },
        code: "evidence_event_payload_invalid",
      },
    ];
    for (const refusal of refusals) {
      expect(store.appendEvidence(refusal.input as never)).toMatchObject({
        status: "refused",
        code: refusal.code,
      });
    }
    // 全部拒绝零副作用：账本仍恰 5 条合法事件。
    const settled = store.recordsEvidence();
    expect(settled).toMatchObject({ status: "ok" });
    if (settled.status !== "ok") return;
    expect(settled.records.length).toBe(5);
    store.close();
  });

  it("S6 (Finding C upgrade): anchors are multi-field — matching idempotencyKey alone no longer anchors; wrong legId or wrong operationId is evidence_anchor_missing", () => {
    const { store } = createStateDb("payswap-p8d-anchor-");
    const consumed = store.appendEvidence({
      kind: "authorization-consumed",
      at: NOW,
      operationId: "op-s6",
      authorizationId: "auth-s6",
      payerPartyKey: "p-1",
    });
    expect(consumed).toMatchObject({ status: "appended" });
    const submitted = store.appendEvidence({
      kind: "leg-submitted",
      at: NOW,
      operationId: "op-s6",
      legId: "leg-s6a",
      idempotencyKey: "key-s6",
      authorizationId: "auth-s6",
      payerPartyKey: "p-1",
      providerOperation: "psp.transfer",
      amount: { value: "10.00", currency: "USD" },
    });
    expect(submitted).toMatchObject({ status: "appended" });
    // 升级核心：同 idempotencyKey 但 WRONG legId —— 单字段存在性探测（P7-D 内存账本）
    // 会放行，durable 账本必须拒绝。
    expect(
      store.appendEvidence({
        kind: "leg-outcome",
        at: NOW,
        operationId: "op-s6",
        legId: "leg-s6b",
        idempotencyKey: "key-s6",
        authorizationId: "auth-s6",
        outcome: "submitted",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 同 idempotencyKey + 同 legId 但 WRONG operationId —— 三重匹配缺一即拒。
    expect(
      store.appendEvidence({
        kind: "leg-outcome",
        at: NOW,
        operationId: "op-s6-other",
        legId: "leg-s6a",
        idempotencyKey: "key-s6",
        authorizationId: "auth-s6",
        outcome: "submitted",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 正例对照：三字段全匹配才入账 —— 拒绝是特异性而非一刀切。
    expect(
      store.appendEvidence({
        kind: "leg-outcome",
        at: NOW,
        operationId: "op-s6",
        legId: "leg-s6a",
        idempotencyKey: "key-s6",
        authorizationId: "auth-s6",
        outcome: "submitted",
        providerRef: "prov-s6",
      }),
    ).toMatchObject({ status: "appended" });
    // read-back 同样升级：同 idempotencyKey、WRONG legId → 拒绝。
    expect(
      store.appendEvidence({
        kind: "read-back",
        at: NOW,
        legId: "leg-s6b",
        idempotencyKey: "key-s6",
        outcome: "settled",
        providerRef: "prov-s6",
        settledAt: "2026-12-05T13:00:00.000Z",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    expect(
      store.appendEvidence({
        kind: "read-back",
        at: NOW,
        legId: "leg-s6a",
        idempotencyKey: "key-s6",
        outcome: "settled",
        providerRef: "prov-s6",
        settledAt: "2026-12-05T13:00:00.000Z",
      }),
    ).toMatchObject({ status: "appended" });
    // reconciliation-verdict：seq+idempotencyKey+legId 三重匹配 —— 同 seq 同键、
    // WRONG legId → 拒绝。
    expect(
      store.appendEvidence({
        kind: "reconciliation-verdict",
        at: NOW,
        legId: "leg-s6b",
        idempotencyKey: "key-s6",
        verdict: "settled",
        contradiction: false,
        localOutcome: "submitted",
        readBackEventId: 4,
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    expect(
      store.appendEvidence({
        kind: "reconciliation-verdict",
        at: NOW,
        legId: "leg-s6a",
        idempotencyKey: "key-s6",
        verdict: "settled",
        contradiction: false,
        localOutcome: "submitted",
        readBackEventId: 4,
      }),
    ).toMatchObject({ status: "appended" });
    // 锚定拒绝零副作用：账本恰 5 条合法事件（consume/submit/outcome/read-back/verdict）。
    const read = store.recordsEvidence();
    expect(read).toMatchObject({ status: "ok" });
    if (read.status !== "ok") return;
    expect(read.records.map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "leg-outcome",
      "read-back",
      "reconciliation-verdict",
    ]);
    store.close();
  });

  it("S7 (Finding C upgrade): the row hash chain verifies on read — external tampering of a stored digest via a second node:sqlite connection reports evidence_chain_tampered, and the detection survives restart", () => {
    const { databasePath, store } = createStateDb("payswap-p8d-chain-");
    const chain = legChainInputs({
      operationId: "op-s7",
      authorizationId: "auth-s7",
      payerPartyKey: "p-1",
      legId: "leg-s7",
      idempotencyKey: "key-s7",
    }).slice(0, 3);
    for (const input of chain) {
      expect(store.appendEvidence(input)).toMatchObject({ status: "appended" });
    }
    const before = store.recordsEvidence();
    expect(before).toMatchObject({ status: "ok" });
    if (before.status !== "ok") return;
    expect(before.records.length).toBe(3);
    // 外部篡改：第二条连接直接改写 seq=2 的行摘要列（模拟绕过 append 面的写）。
    const raw = new DatabaseSync(databasePath);
    raw.exec("PRAGMA busy_timeout = 5000");
    raw
      .prepare("update payswap_evidence set row_digest = ? where seq = ?")
      .run("f".repeat(64), 2);
    raw.close();
    // store 仍在开启 —— 下一次经验证的读取必须报篡改（篡改在读取面可检）。
    expect(store.recordsEvidence()).toMatchObject({
      status: "refused",
      code: "evidence_chain_tampered",
    });
    store.close();
    // 篡改检测跨重启持续成立（哈希链随行落库，不是进程内断言）。
    const reopened = createPayswapDurableStateStore({ databasePath });
    expect(reopened.recordsEvidence()).toMatchObject({
      status: "refused",
      code: "evidence_chain_tampered",
    });
    reopened.close();
  });

  it("S8: the durable face is structurally append-only — exactly the planned handle keys (no update/delete face), and every read returns copies", () => {
    const { store } = createStateDb("payswap-p8d-appendonly-");
    // 结构断言：handle 面恰计划中的三十四方法（§2C 增六计划操作面 + 三租约面；wave E/F/G/H/I-a 原样）（wave E 增 consumeAdmission /
    // lookupIntentByAdmission；wave F 增 listIntentProjections；wave G 增五
    // recipient 面；wave H 增四 protected-data 面；wave I-a 增控制面投影
    // face；J-FIX-19/§2 增三 customer-action 面；P8.3 增三 installed-release 面，2026-12-28 增两
    // adapter-consent 面 —— INSERT-only）—— 结构上无 update/delete/rewrite 面。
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
    expect(
      store.appendEvidence({
        kind: "authorization-consumed",
        at: NOW,
        operationId: "op-s8",
        authorizationId: "auth-s8",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      store.appendEvidence({
        kind: "leg-submitted",
        at: NOW,
        operationId: "op-s8",
        legId: "leg-s8",
        idempotencyKey: "key-s8",
        authorizationId: "auth-s8",
        payerPartyKey: "p-1",
        providerOperation: "psp.transfer",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "appended" });
    // 拷贝语义：recordsEvidence() 返回拷贝 —— 数组扩张、字段改写、嵌套 amount 深改
    // 永不泄漏进库。
    const snapshot = store.recordsEvidence();
    expect(snapshot).toMatchObject({ status: "ok" });
    if (snapshot.status !== "ok") return;
    snapshot.records.push({ kind: "custody-balance", seq: 99 } as never);
    (snapshot.records[0] as { seq: number }).seq = 999;
    const submitted = snapshot.records[1] as unknown as {
      amount: { value: string };
    };
    submitted.amount.value = "9999";
    const reread = store.recordsEvidence();
    expect(reread).toMatchObject({ status: "ok" });
    if (reread.status !== "ok") return;
    expect(reread.records.map((record) => record.seq)).toEqual([1, 2]);
    const legSubmitted = reread.records[1] as unknown as {
      amount: { value: string };
    };
    expect(legSubmitted.amount.value).toBe("10.00");
    // appendEvidence 返回的同样是拷贝 —— 变异不影响库内权威行。
    const appended = store.appendEvidence({
      kind: "authorization-consumed",
      at: NOW,
      operationId: "op-s8-b",
      authorizationId: "auth-s8-b",
      payerPartyKey: "p-1",
    });
    expect(appended).toMatchObject({ status: "appended" });
    if (appended.status !== "appended") return;
    (appended.record as { seq: number }).seq = 42;
    const finalRead = store.recordsEvidence();
    expect(finalRead).toMatchObject({ status: "ok" });
    if (finalRead.status !== "ok") return;
    expect(finalRead.records.map((record) => record.seq)).toEqual([1, 2, 3]);
    store.close();
  });

  it("S9 (P8 wave D2): anchor tuples are exact — a mismatched payer on leg-submitted or a mismatched authorization on leg-outcome is evidence_anchor_missing", () => {
    const { store } = createStateDb("payswap-p8d2-anchor-");
    expect(
      store.appendEvidence({
        kind: "authorization-consumed",
        at: NOW,
        operationId: "op-s9",
        authorizationId: "auth-s9",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    const submitted = {
      kind: "leg-submitted" as const,
      at: NOW,
      operationId: "op-s9",
      legId: "leg-s9",
      idempotencyKey: "key-s9",
      authorizationId: "auth-s9",
      payerPartyKey: "p-1",
      providerOperation: "psp.transfer",
      amount: { value: "10.00", currency: "USD" },
    };
    // payer 错配：同 operationId + authorizationId 也不得入账。
    expect(store.appendEvidence({ ...submitted, payerPartyKey: "p-2" })).toMatchObject({
      status: "refused",
      code: "evidence_anchor_missing",
    });
    // operationId 错配同样拒绝。
    expect(store.appendEvidence({ ...submitted, operationId: "op-s9-other" })).toMatchObject({
      status: "refused",
      code: "evidence_anchor_missing",
    });
    expect(store.appendEvidence(submitted)).toMatchObject({ status: "appended" });
    const outcome = {
      kind: "leg-outcome" as const,
      at: NOW,
      operationId: "op-s9",
      legId: "leg-s9",
      idempotencyKey: "key-s9",
      authorizationId: "auth-s9",
      outcome: "submitted" as const,
      providerRef: "prov-s9",
    };
    // authorizationId 错配：同 key + legId + operationId 也不得入账。
    expect(store.appendEvidence({ ...outcome, authorizationId: "auth-s9-other" })).toMatchObject({
      status: "refused",
      code: "evidence_anchor_missing",
    });
    expect(store.appendEvidence(outcome)).toMatchObject({ status: "appended" });
    const read = store.recordsEvidence();
    expect(read).toMatchObject({ status: "ok" });
    if (read.status !== "ok") return;
    expect(read.records.map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "leg-outcome",
    ]);
    store.close();
  });

  it("S10 (P8 wave D2): the durable execution ledger adapter reconciles open/pending legs append-only and refuses a tampered chain before any read-back port call", async () => {
    const { databasePath, store } = createStateDb("payswap-p8d2-adapter-");
    const ledger = createPayswapDurableExecutionEvidenceLedger(store);
    const chain = legChainInputs({
      operationId: "op-s10",
      authorizationId: "auth-s10",
      payerPartyKey: "p-1",
      legId: "leg-s10",
      idempotencyKey: "key-s10",
    }).slice(0, 3);
    for (const input of chain) expect(ledger.append(input)).toMatchObject({ status: "appended" });
    expect(ledger.records().map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(ledger.read()).toMatchObject({ status: "ok" });

    let calls = 0;
    let next: PayswapReadBackOutcome = { kind: "pending", note: "awaiting-provider" };
    const readBack: PayswapExecutionReadBackPort = {
      readBackLeg: async () => {
        calls += 1;
        return next;
      },
    };

    const first = await reconcilePayswapExecution({ evidence: ledger, readBack, now: NOW });
    expect(first).toMatchObject({ kind: "reconciled" });
    if (first.kind !== "reconciled") return;
    expect(first.legs[0]).toMatchObject({
      verdict: "open-pending",
      contradiction: false,
      localOutcome: "submitted",
    });
    expect(calls).toBe(1);

    // P8 §2B：settled 主张携带实际结算额（与该腿期望金额一致 —— 证据里的 leg-submitted）。
    next = {
      kind: "settled",
      providerRef: "prov-s10",
      settledAt: "2026-12-05T13:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    };
    const second = await reconcilePayswapExecution({ evidence: ledger, readBack, now: NOW });
    expect(second).toMatchObject({ kind: "reconciled" });
    if (second.kind !== "reconciled") return;
    expect(second.legs[0]).toMatchObject({ verdict: "settled", contradiction: false });
    expect(calls).toBe(2);
    const afterSettled = ledger.read();
    expect(afterSettled).toMatchObject({ status: "ok" });
    if (afterSettled.status !== "ok") return;
    const settledCount = afterSettled.records.length;

    // 终结裁决关闭该键：第三次对账不再问端口、不再追加。
    const third = await reconcilePayswapExecution({ evidence: ledger, readBack, now: NOW });
    expect(third).toMatchObject({ kind: "reconciled", legs: [] });
    expect(calls).toBe(2);
    const afterThird = ledger.read();
    expect(afterThird).toMatchObject({ status: "ok" });
    if (afterThird.status !== "ok") return;
    expect(afterThird.records.length).toBe(settledCount);

    // 外部篡改落库行 —— records() 抛 typed 篡改错误，read() 返回 typed 拒绝。
    const raw = new DatabaseSync(databasePath);
    raw.exec("PRAGMA busy_timeout = 5000");
    raw.prepare("update payswap_evidence set row_digest = ? where seq = ?").run("f".repeat(64), 2);
    raw.close();
    expect(() => ledger.records()).toThrow(/chain/i);
    expect(ledger.read()).toMatchObject({ status: "refused", code: "evidence_chain_tampered" });
    // 对账遇篡改 fail-closed，且零新增 read-back 端口调用。
    const tampered = await reconcilePayswapExecution({ evidence: ledger, readBack, now: NOW });
    expect(tampered).toMatchObject({ kind: "refused", code: "evidence_chain_tampered" });
    expect(calls).toBe(2);
    store.close();
  });
});
