/**
 * PaySwap P8 wave D —— 持久化基座 store（shared CONTRACT「P8 wave D —— 持久化
 * 基座」2026-12-05 立法块；GREEN 实现先行于接线）。
 *
 * 法则（normative）：
 * - **存储技术**：`node:sqlite`（DatabaseSync）自有 DB 文件，WAL + busy_timeout；
 *   迁移走 `@zcode/shared/sqlite-migrations` 框架同步应用原语（见 durableStateSchema.ts
 *   —— async runner 的 pending 路径在同步工厂内不可完成，框架自身的同步用法同构）。
 * - **持久意图/出处（Finding B）**：每主体隔离键（principal + intentId + revision）
 *   唯一；逐字重声明或同键不同 factsDigest → typed `intent_redeclared`（fail-closed，
 *   无静默覆盖）；不同主体永不碰撞。
 * - **durable exactly-once 消费（Finding A 升级）**：per verificationRef 在同库文件
 *   的**所有 store 实例**间恰一消费（唯一约束 + 事务内 check-and-set）；逐字重放 →
 *   `verification_replayed` 且携带**同一**确定性 admissionId（SHA-256 over
 *   verificationRef + admissionKey —— 重启/跨实例可复现，非进程内随机）。
 * - **append-only 证据账本（Finding C 升级）**：P7-D 行为逐字保持（同五 kind、同
 *   闭合载荷键集、同拒绝码、stage 由 kind 派生、seq 单调 1 起、读面拷贝），锚定
 *   多重匹配（见 durableStateEvidence.ts 锚字段集；匹配本体重 IO 住本文件 SQL 面），
 *   逐行 prev-digest 哈希链随迁移落库 —— 篡改在读取面可检：
 *   `recordsEvidence()` 返回 `{ status: "ok", records } |
 *   { status: "refused", code: "evidence_chain_tampered" }`。
 * - **结构 append-only**：handle 面恰八方法（wave E 增 consumeAdmission /
 *   lookupIntentByAdmission；S8 结构断言），无 update/delete/rewrite 面（SQL 面
 *   亦然：无 UPDATE/DELETE 语句 —— admission 绑定走 INSERT-only 专表）；全部读取
 *   返回拷贝。
 * - **纯确定性输出**：无时钟/随机进法则输出（at 由 caller 供；admissionId 是输入
 *   摘要；journal 时间戳是框架记账元数据，不进任何法则面）。
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  PayswapEvidenceAppendInput,
  PayswapEvidenceAppendResult,
  PayswapEvidenceEventKind,
  PayswapEvidenceEventRecord,
} from "./execution/evidenceLedger.js";
import {
  buildEvidenceRecord,
  cloneEvidenceRecord,
  EVIDENCE_GENESIS_DIGEST,
  EVENT_KINDS,
  payloadValid,
  payswapEvidenceRowDigest,
  sha256Hex,
} from "./durableStateEvidence.js";
import {
  migratePayswapDurableStateSchema,
  PAYSWAP_DURABLE_STATE_MIGRATIONS,
} from "./durableStateSchema.js";
import {
  createPayswapDurableRecipientFaces,
  type PayswapDurableRecipientFaces,
} from "./durableStateRecipient.js";
import {
  createPayswapDurableProtectedDataFaces,
  type PayswapDurableProtectedDataFaces,
} from "./durableStateProtectedData.js";
import {
  createPayswapDurableControlSurfaceFaces,
  type PayswapDurableControlSurfaceFaces,
} from "./durableStateControlSurface.js";
import {
  createPayswapDurableOperationReservations,
  createPayswapDurablePlannedOperationFaces,
  type PayswapDurablePlannedOperationFaces,
} from "./durableStatePlannedOperations.js";
// J-FIX-19/§2：customer 动作的 durable 持久化半（0007 迁移 —— 幂等键锚定，重启可恢复）。
import {
  createPayswapDurableCustomerActionFaces,
  type PayswapDurableCustomerActionFaces,
} from "./durableStateCustomerActions.js";
// P8.3（2026-12-27）：已安装 release 事件流的 durable 持久化半（0009 迁移 —— INSERT-only）。
import {
  createPayswapDurableInstalledReleaseFaces,
  type PayswapDurableInstalledReleaseFaces,
} from "./durableStateInstalledReleases.js";
// P8.3（2026-12-28）：adapter 账户许可的 durable 持久化半（0010 迁移 —— INSERT-only）。
import {
  createPayswapDurableAdapterConsentFaces,
  type PayswapDurableAdapterConsentFaces,
} from "./durableStateAdapterConsents.js";

/** 连接忙等上限（毫秒）：WAL 多连接（含电池的第二裸连接）互不即败。 */
const PAYSWAP_DURABLE_STATE_BUSY_TIMEOUT_MS = 10_000;

/** 操作租约缺省 TTL（毫秒）：陈旧 = 持有者崩溃；同键可重新占用（崩溃恢复半）。 */
export const PAYSWAP_OPERATION_RESERVATION_TTL_MS = 10 * 60_000;
/**
 * P8 wave F —— 旅程 durable 半端口（结构子集；生产装配的 store 天然满足）。
 * CONTRACT「P8 wave F」：聚合与发行只读 durable 投盛行 —— 单一持久权威，进程内
 * declared[] 索引停用（端口在场时）。
 */
export type PayswapDurableIntentProjectionPort = Pick<
  PayswapDurableStateStore,
  "declareIntent" | "listIntentProjections"
>;

export type PayswapDurableEvidenceRecordsResult =
  | { readonly status: "ok"; readonly records: readonly PayswapEvidenceEventRecord[] }
  | { readonly status: "refused"; readonly code: "evidence_chain_tampered" };

export interface PayswapDurableStateStore {
  readonly appendEvidence: (input: PayswapEvidenceAppendInput) => PayswapEvidenceAppendResult;
  readonly close: () => void;
  readonly consumeVerification: (
    input: PayswapDurableVerificationConsumptionInput,
  ) => PayswapDurableVerificationConsumptionResult;
  readonly consumeAdmission: (
    input: PayswapDurableAdmissionConsumptionInput,
  ) => PayswapDurableAdmissionConsumptionResult;
  readonly declareIntent: (input: PayswapDurableIntentDeclarationInput) => PayswapDurableIntentDeclarationResult;
  readonly lookupIntentByAdmission: (input: {
    readonly admissionId: string;
  }) => PayswapDurableAdmissionIntentLookupResult;
  /** P8 wave F —— 投影读取半（workspace 等值；任一行 JSON 不可解析 → 全读拒绝）。 */
  readonly listIntentProjections: (input: {
    readonly workspaceId: string;
  }) => PayswapDurableIntentProjectionsResult;
  readonly listIntents: (input: { readonly principalId: string }) => readonly PayswapDurableIntentRecord[];
  /** P8 wave G —— recipient/beneficiary registry 持久化面（shared CONTRACT「P8 wave G」）。 */
  readonly declareRecipient: PayswapDurableRecipientFaces["declareRecipient"];
  readonly verifyRecipient: PayswapDurableRecipientFaces["verifyRecipient"];
  readonly revokeRecipient: PayswapDurableRecipientFaces["revokeRecipient"];
  readonly listRecipientRevisions: PayswapDurableRecipientFaces["listRecipientRevisions"];
  readonly resolveRecipientRecord: PayswapDurableRecipientFaces["resolveRecipientRecord"];
  /** P8 wave H —— protected-data 生命周期持久化面（shared CONTRACT「P8 wave H」）。 */
  readonly recordProtectedDataDisclosure: PayswapDurableProtectedDataFaces["recordProtectedDataDisclosure"];
  readonly recordProtectedDataTransition: PayswapDurableProtectedDataFaces["recordProtectedDataTransition"];
  readonly resolveProtectedDataState: PayswapDurableProtectedDataFaces["resolveProtectedDataState"];
  readonly listProtectedDataAudit: PayswapDurableProtectedDataFaces["listProtectedDataAudit"];
  /** P8 wave I-a —— 统一资金移动控制面投影面（shared CONTRACT「P8 wave I-a」）。 */
  readonly assembleControlSurface: PayswapDurableControlSurfaceFaces["assembleControlSurface"];
  /**
   * P8 handoff §2C（2026-12-08）—— 计划操作/派发事实/关闭墓碑的持久半：重启后
   * 腿端口与读回桥仍能取回已批准规划与 provider 对象引用（INSERT-only + 摘要）。
   */
  readonly declarePlannedOperation: PayswapDurablePlannedOperationFaces["declarePlannedOperation"];
  readonly lookupPlannedOperation: PayswapDurablePlannedOperationFaces["lookupPlannedOperation"];
  readonly recordPlannedDispatch: PayswapDurablePlannedOperationFaces["recordPlannedDispatch"];
  readonly latestPlannedDispatch: PayswapDurablePlannedOperationFaces["latestPlannedDispatch"];
  readonly closePlannedOperation: PayswapDurablePlannedOperationFaces["closePlannedOperation"];
  readonly countLivePlannedOperations: PayswapDurablePlannedOperationFaces["countLivePlannedOperations"];
  /** P8 handoff §2C —— 操作租约的 durable 实现（journal 追加行；跨实例互斥）。 */
  readonly claimOperationReservation: ReturnType<typeof createPayswapDurableOperationReservations>["claim"];
  readonly releaseOperationReservation: ReturnType<typeof createPayswapDurableOperationReservations>["release"];
  readonly listOperationReservationHoldings: ReturnType<typeof createPayswapDurableOperationReservations>["holdings"];
  readonly recordsEvidence: () => PayswapDurableEvidenceRecordsResult;
  /**
   * J-FIX-19/§2 —— customer 动作的 durable 持久化半（0007 迁移）：provider 产生的
   * checkout 动作按幂等键锚定入表（INSERT-only；wire 只携带 host 铸造的 actionId）。
   */
  readonly putCustomerAction: PayswapDurableCustomerActionFaces["putCustomerAction"];
  readonly listCustomerActions: PayswapDurableCustomerActionFaces["listCustomerActions"];
  readonly lookupCustomerAction: PayswapDurableCustomerActionFaces["lookupCustomerAction"];
  /**
   * P8.3（2026-12-27）—— 已安装 release 事件流的持久化面（0009 迁移）：用户添加 provider 的
   * install / pause / resume / revoke / remove / policy-revoked 事件（INSERT-only；现行状态由
   * 事件折叠派生）。生命周期裁决在 installedReleaseStore.ts，此处只保证记下与读出一致。
   */
  readonly appendReleaseEvent: PayswapDurableInstalledReleaseFaces["appendReleaseEvent"];
  readonly listReleaseEvents: PayswapDurableInstalledReleaseFaces["listReleaseEvents"];
  readonly listReleaseProviders: PayswapDurableInstalledReleaseFaces["listReleaseProviders"];
  /**
   * P8.3（2026-12-28）—— adapter 账户许可的持久化面（0010 迁移）：一个账户对一个已安装
   * adapter 的决定（INSERT-only；现行许可 = 该连接的最后一行）。覆盖裁决在 shared
   * adapter-consent.ts，此处只保证记下与读出一致。
   */
  readonly appendAdapterConsentEvent: PayswapDurableAdapterConsentFaces["appendAdapterConsentEvent"];
  readonly listAdapterConsentEvents: PayswapDurableAdapterConsentFaces["listAdapterConsentEvents"];
}

interface EvidenceRow {
  readonly seq: number;
  readonly payload: string;
  readonly row_digest: string;
}

import type {
  PayswapDurableIntentDeclarationInput,
  PayswapDurableIntentRecord,
  PayswapDurableIntentProjection,
  PayswapDurableIntentProjectionRecord,
  PayswapDurableIntentProjectionsResult,
  PayswapDurableIntentDeclarationResult,
  PayswapDurableVerificationConsumptionInput,
  PayswapDurableVerificationConsumptionRecord,
  PayswapDurableVerificationConsumptionResult,
  PayswapDurableAdmissionConsumptionInput,
  PayswapDurableAdmissionConsumptionRecord,
  PayswapDurableAdmissionConsumptionResult,
  PayswapDurableAdmissionIntentLookupResult,
  PayswapDurableAdmissionConsumptionPort,
} from "./durableStateValidation.js";
// wire 类型搬入 durableStateValidation.ts（拆分去环 —— 2026-12-08）；此处按名重导出保持公共面稳定。
export type {
  PayswapDurableIntentDeclarationInput,
  PayswapDurableIntentRecord,
  PayswapDurableIntentProjection,
  PayswapDurableIntentProjectionRecord,
  PayswapDurableIntentProjectionsResult,
  PayswapDurableIntentDeclarationResult,
  PayswapDurableVerificationConsumptionInput,
  PayswapDurableVerificationConsumptionRecord,
  PayswapDurableVerificationConsumptionResult,
  PayswapDurableAdmissionConsumptionInput,
  PayswapDurableAdmissionConsumptionRecord,
  PayswapDurableAdmissionConsumptionResult,
  PayswapDurableAdmissionIntentLookupResult,
  PayswapDurableAdmissionConsumptionPort,
} from "./durableStateValidation.js";

import {
  admissionIdFor,
  validateAdmissionConsumptionInput,
  validateIntentInput,
  validateIntentProjection,
  validateVerificationConsumptionInput,
  waveEAdmissionIdFor,
  type ValidatedIntentInput,
} from "./durableStateValidation.js";

/**
 * 创建 durable state store（同步工厂 —— 打开即迁移完成、表与 journal 就位）。
 * 同一路径重开幂等（迁移不重复执行、既有状态不破坏）；同库文件支持多实例
 * （WAL 双连接）—— 消费唯一性与意图唯一性跨实例成立。
 */
export function createPayswapDurableStateStore(options: { databasePath: string }): PayswapDurableStateStore {
  const databasePath = options.databasePath;
  if (typeof databasePath !== "string" || databasePath.trim() === "") {
    throw new Error("PaySwap durable state store requires a non-empty databasePath");
  }
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA busy_timeout = ${PAYSWAP_DURABLE_STATE_BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = WAL");
  migratePayswapDurableStateSchema(db, PAYSWAP_DURABLE_STATE_MIGRATIONS);

  let closed = false;

  /** 库级写事务（原子性半；busy_timeout 管跨连接争用）。 */
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  function assertOpen(): void {
    if (closed) throw new Error("PaySwap durable state store is closed");
  }

  /**
   * 多重锚匹配（S6 升级核心）：同 idempotencyKey 但错 legId / 错 operationId /
   * 错 seq 一律 `evidence_anchor_missing` —— 单字段存在性探测被删除。事务内
   * 读锚：锚只认已提交（或本事务）行，杜绝跨连接竞态半锚。
   */
  function anchorExists(sql: string, params: readonly (string | number)[]): boolean {
    return Boolean(db.prepare(sql).get(...params));
  }

  function hasDurableAnchor(kind: PayswapEvidenceEventKind, record: Record<string, unknown>): boolean {
    switch (kind) {
      case "authorization-consumed":
        return true;
      case "leg-submitted":
        // P8-D2 精确 tuple：payer 也是锚字段（证据表无 payer 列，读数走 JSON1）；
        // 同 operationId + authorizationId 也不能换 payer 入账。
        return anchorExists(
          "SELECT 1 FROM payswap_evidence WHERE kind = 'authorization-consumed'"
            + " AND operation_id = ? AND authorization_id = ?"
            + " AND json_extract(payload, '$.payerPartyKey') = ? LIMIT 1",
          [record.operationId as string, record.authorizationId as string, record.payerPartyKey as string],
        );
      case "leg-outcome":
        // P8-D2 精确 tuple：authorizationId 与 operationId 都必须匹配提交事实。
        return anchorExists(
          "SELECT 1 FROM payswap_evidence WHERE kind = 'leg-submitted'"
            + " AND idempotency_key = ? AND leg_id = ? AND operation_id = ?"
            + " AND authorization_id = ? LIMIT 1",
          [
            record.idempotencyKey as string,
            record.legId as string,
            record.operationId as string,
            record.authorizationId as string,
          ],
        );
      case "read-back":
        return anchorExists(
          "SELECT 1 FROM payswap_evidence WHERE kind = 'leg-submitted'"
            + " AND idempotency_key = ? AND leg_id = ? LIMIT 1",
          [record.idempotencyKey as string, record.legId as string],
        );
      case "reconciliation-verdict":
        return anchorExists(
          "SELECT 1 FROM payswap_evidence WHERE kind = 'read-back'"
            + " AND seq = ? AND idempotency_key = ? AND leg_id = ? LIMIT 1",
          [record.readBackEventId as number, record.idempotencyKey as string, record.legId as string],
        );
    }
  }

  function previousRowDigest(seq: number): string {
    if (seq <= 1) return EVIDENCE_GENESIS_DIGEST;
    const row = db.prepare("SELECT row_digest FROM payswap_evidence WHERE seq = ?").get(seq - 1) as
      | { row_digest: string }
      | undefined;
    return row ? row.row_digest : EVIDENCE_GENESIS_DIGEST;
  }

  const recipientFaces = createPayswapDurableRecipientFaces({ db, transaction, assertOpen });
  const protectedDataFaces = createPayswapDurableProtectedDataFaces({ db, transaction, assertOpen });
  const plannedOperationFaces = createPayswapDurablePlannedOperationFaces({ db, transaction, assertOpen });
  const customerActionFaces = createPayswapDurableCustomerActionFaces({ db, transaction, assertOpen });
  const installedReleaseFaces = createPayswapDurableInstalledReleaseFaces({ db, transaction, assertOpen });
  const adapterConsentFaces = createPayswapDurableAdapterConsentFaces({ db, transaction, assertOpen });
  const operationReservations = createPayswapDurableOperationReservations({
    db,
    transaction,
    assertOpen,
    // 缺省 TTL 与内存参考实现同量级（10 分钟）：租约陈旧 = 持有者崩溃，可被同键
    // 重新占用；跨进程互斥在库级事务内成立。
    ttlMs: PAYSWAP_OPERATION_RESERVATION_TTL_MS,
  });
  return {
    ...recipientFaces,
    ...protectedDataFaces,
    ...createPayswapDurableControlSurfaceFaces({
      assertOpen,
      resolveProtectedDataState: protectedDataFaces.resolveProtectedDataState,
      resolveRecipientRecord: recipientFaces.resolveRecipientRecord,
    }),
    ...plannedOperationFaces,
    ...customerActionFaces,
    ...installedReleaseFaces,
    ...adapterConsentFaces,
    claimOperationReservation: operationReservations.claim,
    releaseOperationReservation: operationReservations.release,
    listOperationReservationHoldings: operationReservations.holdings,
    appendEvidence: (input): PayswapEvidenceAppendResult => {
      assertOpen();
      const raw = input as unknown;
      if (typeof raw !== "object" || raw === null) {
        return { status: "refused", code: "evidence_event_kind_unknown" };
      }
      const kindValue = (raw as Record<string, unknown>).kind;
      if (typeof kindValue !== "string" || !EVENT_KINDS.has(kindValue)) {
        return { status: "refused", code: "evidence_event_kind_unknown" };
      }
      const kind = kindValue as PayswapEvidenceEventKind;
      const record = raw as Record<string, unknown>;
      // P7-D 顺序逐字保持：kind → 载荷 → 锚（拒绝零副作用 —— 校验先于任何写）。
      if (!payloadValid(kind, record)) {
        return { status: "refused", code: "evidence_event_payload_invalid" };
      }
      return transaction(() => {
        if (!hasDurableAnchor(kind, record)) {
          return { status: "refused", code: "evidence_anchor_missing" };
        }
        const head = db.prepare("SELECT max(seq) AS head FROM payswap_evidence").get() as
          | { head: number | null }
          | undefined;
        const seq = (head?.head ?? 0) + 1;
        const built = buildEvidenceRecord(record, kind, seq);
        const payloadText = JSON.stringify(built);
        const digest = payswapEvidenceRowDigest(previousRowDigest(seq), payloadText);
        db.prepare(
          "INSERT INTO payswap_evidence (seq, kind, stage, payload, row_digest, operation_id,"
            + " authorization_id, leg_id, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          seq,
          built.kind,
          built.stage,
          payloadText,
          digest,
          typeof record.operationId === "string" ? record.operationId : null,
          typeof record.authorizationId === "string" ? record.authorizationId : null,
          typeof record.legId === "string" ? record.legId : null,
          typeof record.idempotencyKey === "string" ? record.idempotencyKey : null,
        );
        return { status: "appended", record: cloneEvidenceRecord(built) };
      });
    },

    close: (): void => {
      if (closed) return;
      closed = true;
      db.close();
    },

    consumeVerification: (input) => {
      assertOpen();
      const validated = validateVerificationConsumptionInput(input);
      if (validated === null) {
        return { status: "refused", code: "verification_input_invalid" };
      }
      const admissionId = admissionIdFor(validated.verificationRef, validated.admissionKey);
      const existingAdmissionId = transaction(() => {
        const existing = db
          .prepare("SELECT admission_id FROM payswap_verification_consumption WHERE verification_ref = ?")
          .get(validated.verificationRef) as { admission_id: string } | undefined;
        if (existing !== undefined) return existing.admission_id;
        db.prepare(
          "INSERT INTO payswap_verification_consumption"
            + " (verification_ref, admission_key, consumed_at, admission_id) VALUES (?, ?, ?, ?)",
        ).run(validated.verificationRef, validated.admissionKey, validated.consumedAt, admissionId);
        return null;
      });
      if (existingAdmissionId !== null) {
        // durable exactly-once：逐字重放（乃至同 ref 异 key）都拿回**原始** admissionId，
        // 零新授权 —— 调用面不得据此铸造第二个意图。
        return { status: "refused", code: "verification_replayed", admissionId: existingAdmissionId };
      }
      return {
        status: "consumed",
        record: { ...validated, admissionId },
      };
    },

    consumeAdmission: (input) => {
      assertOpen();
      const validated = validateAdmissionConsumptionInput(input);
      if (validated === null) {
        return { status: "refused", code: "verification_input_invalid" };
      }
      const admissionId = waveEAdmissionIdFor(validated.replayIdentity);
      const existing = transaction(() => {
        const row = db
          .prepare(
            "SELECT admission_id, binding_json FROM payswap_admission WHERE replay_identity = ?",
          )
          .get(validated.replayIdentity) as
          | { admission_id: string; binding_json: string }
          | undefined;
        if (row !== undefined) return row;
        db.prepare(
          "INSERT INTO payswap_admission"
            + " (replay_identity, verification_ref, binding_json, consumed_at, admission_id)"
            + " VALUES (?, ?, ?, ?, ?)",
        ).run(
          validated.replayIdentity,
          validated.verificationRef,
          validated.bindingJson,
          validated.consumedAt,
          admissionId,
        );
        return null;
      });
      if (existing !== null) {
        // P8 wave E durable exactly-once：重放交还**原始** admissionId 与原始绑定 ——
        // 门裁决 exact 重试（逐字同绑定）vs 实质差异（fail-closed），绝不发新授权。
        return {
          status: "refused",
          code: "verification_replayed",
          admissionId: existing.admission_id,
          storedBindingJson: existing.binding_json,
        };
      }
      return { status: "consumed", record: { ...validated, admissionId } };
    },

    lookupIntentByAdmission: (input) => {
      assertOpen();
      const admissionId = (input as unknown as Record<string, unknown>).admissionId;
      if (typeof admissionId !== "string" || admissionId === "") {
        return { status: "refused", code: "admission_input_invalid" };
      }
      const bound = db
        .prepare("SELECT intent_id FROM payswap_admission_intent WHERE admission_id = ?")
        .get(admissionId) as { intent_id: string } | undefined;
      return { status: "ok", intentId: bound === undefined ? null : bound.intent_id };
    },

    declareIntent: (input) => {
      assertOpen();
      const verdict = validateIntentInput(input);
      if (verdict.kind !== "ok") {
        // P8 wave F：投影无效 = 独立 typed 拒绝（intent_projection_invalid —— 区别于
        // 基础键位的 intent_input_invalid；CONTRACT「P8 wave F」拒绝码闭集）。
        return {
          status: "refused",
          code: verdict.kind === "invalid_projection" ? "intent_projection_invalid" : "intent_input_invalid",
        };
      }
      const validated = verdict.record;
      return transaction(() => {
        const existing = db
          .prepare(
            "SELECT facts_digest FROM payswap_intents"
              + " WHERE principal_id = ? AND intent_id = ? AND intent_revision = ?",
          )
          .get(validated.principalId, validated.intentId, validated.intentRevision);
        if (existing !== undefined) {
          // 逐字重声明与同键不同 factsDigest 同罪：键唯一即法则 —— 覆盖与漂移都不可表示。
          return { status: "refused", code: "intent_redeclared" };
        }
        if (validated.admissionId !== undefined) {
          // P8 wave E：admission 绑定与意图行在同一事务内检写（原子性半 —— 同生共死；
          // 未知 admissionId fail-closed、已绑另一意图 fail-closed，零第二意图）。
          const admission = db
            .prepare("SELECT 1 FROM payswap_admission WHERE admission_id = ?")
            .get(validated.admissionId);
          if (admission === undefined) {
            return { status: "refused", code: "admission_unknown" };
          }
          const bound = db
            .prepare("SELECT intent_id FROM payswap_admission_intent WHERE admission_id = ?")
            .get(validated.admissionId) as { intent_id: string } | undefined;
          if (bound !== undefined && bound.intent_id !== validated.intentId) {
            return { status: "refused", code: "admission_already_bound" };
          }
        }
        db.prepare(
          "INSERT INTO payswap_intents"
            + " (principal_id, intent_id, intent_revision, facts_digest, declared_at)"
            + " VALUES (?, ?, ?, ?, ?)",
        ).run(
          validated.principalId,
          validated.intentId,
          validated.intentRevision,
          validated.factsDigest,
          validated.declaredAt,
        );
        if (validated.admissionId !== undefined) {
          db.prepare(
            "INSERT INTO payswap_admission_intent"
              + " (admission_id, intent_id, principal_id, bound_at)"
              + " VALUES (?, ?, ?, ?)",
          ).run(
            validated.admissionId,
            validated.intentId,
            validated.principalId,
            validated.declaredAt,
          );
        }
        // P8 wave F（Finding B）：投盛行与意图行/绑定行同一事务检写 —— 同生共死；
        // 任一拒绝零行（单一持久权威永不与内存权威并存漂移）。
        if (validated.projection !== undefined) {
          db.prepare(
            "INSERT INTO payswap_intent_projection"
              + " (intent_id, workspace_id, principal_id, intent_revision, facts_digest,"
              + " declared_at, admission_id, intent_json, query_json, scope_json, provenance_json)"
              + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(
            validated.intentId,
            validated.projection.workspaceId,
            validated.principalId,
            validated.intentRevision,
            validated.factsDigest,
            validated.declaredAt,
            validated.admissionId ?? null,
            validated.projection.intentJson,
            validated.projection.queryJson,
            validated.projection.scopeJson,
            validated.projection.provenanceJson,
          );
        }
        return { status: "declared", record: { ...validated } };
      });
    },

    listIntents: (input) => {
      assertOpen();
      const principalId = input.principalId;
      const rows = db
        .prepare(
          "SELECT principal_id, intent_id, intent_revision, facts_digest, declared_at"
            + " FROM payswap_intents WHERE principal_id = ?"
            + " ORDER BY intent_id ASC, intent_revision ASC",
        )
        .all(principalId) as unknown as ReadonlyArray<{
        principal_id: string;
        intent_id: string;
        intent_revision: number;
        facts_digest: string;
        declared_at: string;
      }>;
      // 拷贝语义：逐行新建对象（外部变异永不泄漏进库）。
      return rows.map((row) => ({
        principalId: row.principal_id,
        intentId: row.intent_id,
        intentRevision: row.intent_revision,
        factsDigest: row.facts_digest,
        declaredAt: row.declared_at,
      }));
    },

    listIntentProjections: (input) => {
      assertOpen();
      const workspaceId = (input as unknown as Record<string, unknown>).workspaceId;
      if (typeof workspaceId !== "string" || workspaceId === "") {
        return { status: "refused", code: "projection_input_invalid" };
      }
      const rows = db
        .prepare(
          "SELECT intent_id, workspace_id, principal_id, intent_revision, facts_digest, declared_at,"
            + " admission_id, intent_json, query_json, scope_json, provenance_json"
            + " FROM payswap_intent_projection WHERE workspace_id = ?"
            + " ORDER BY intent_id ASC",
        )
        .all(workspaceId) as unknown as ReadonlyArray<{
        intent_id: string;
        workspace_id: string;
        principal_id: string;
        intent_revision: number;
        facts_digest: string;
        declared_at: string;
        admission_id: string | null;
        intent_json: string;
        query_json: string;
        scope_json: string;
        provenance_json: string;
      }>;
      // fail-closed 全读拒绝：任一行 JSON 不可解析 → 整读拒绝（部分有效数据永不外泄）。
      const records: PayswapDurableIntentProjectionRecord[] = [];
      for (const row of rows) {
        try {
          JSON.parse(row.intent_json) as unknown;
          JSON.parse(row.query_json) as unknown;
          JSON.parse(row.scope_json) as unknown;
          JSON.parse(row.provenance_json) as unknown;
        } catch {
          return { status: "refused", code: "projection_unreadable" };
        }
        // 拷贝语义：逐行新建对象（外部变异永不泄漏进库）。
        records.push({
          intentId: row.intent_id,
          principalId: row.principal_id,
          workspaceId: row.workspace_id,
          intentRevision: row.intent_revision,
          factsDigest: row.facts_digest,
          declaredAt: row.declared_at,
          admissionId: row.admission_id,
          intentJson: row.intent_json,
          queryJson: row.query_json,
          scopeJson: row.scope_json,
          provenanceJson: row.provenance_json,
        });
      }
      return { status: "ok", records };
    },

    recordsEvidence: (): PayswapDurableEvidenceRecordsResult => {
      assertOpen();
      const rows = db
        .prepare("SELECT seq, payload, row_digest FROM payswap_evidence ORDER BY seq ASC")
        .all() as unknown as ReadonlyArray<EvidenceRow>;
      // 读取面验链：逐步重算 row_digest 并与落库摘要比对；任何篡改 → typed 拒绝。
      let previous = EVIDENCE_GENESIS_DIGEST;
      const records: PayswapEvidenceEventRecord[] = [];
      for (const row of rows) {
        const expected = payswapEvidenceRowDigest(previous, row.payload);
        if (expected !== row.row_digest) {
          return { status: "refused", code: "evidence_chain_tampered" };
        }
        previous = row.row_digest;
        records.push(JSON.parse(row.payload) as PayswapEvidenceEventRecord);
      }
      return { status: "ok", records };
    },
  };
}

/** 数据根内约定路径（CONTRACT：<dataRoot>/payswap/payswap-state.sqlite）。 */
export const PAYSWAP_DURABLE_STATE_DATABASE_FILE_NAME = "payswap-state.sqlite" as const;

export function payswapDurableStateDatabasePath(dataRoot: string): string {
  return join(dataRoot, "payswap", PAYSWAP_DURABLE_STATE_DATABASE_FILE_NAME);
}
