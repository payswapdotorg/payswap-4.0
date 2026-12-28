/**
 * PaySwap P8 wave D —— 持久化基座的 schema 迁移半（shared CONTRACT
 * 「P8 wave D —— 持久化基座」；S1 钉住 journal 表 = 框架默认 `schema_migration`）。
 *
 * 法则（normative）：
 * - **迁移走仓库既有 `@zcode/shared/sqlite-migrations` 框架**：本文件不自带任何
 *   应用/记账/checksum 逻辑，全部经框架原语执行 —— `ensureSqliteSchemaMigrationTable`
 *   建账本、`applySqliteSchemaMigration` 逐迁移 apply（已应用 → checksum 校验后跳过，
 *   漂移 → `SqliteSchemaMigrationChecksumError`），与框架自身同步用法
 *   （runSessionDatabaseIdentityMigration）完全同构：调用方持有库级事务。
 *   每个迁移带 touchedTables 清单（async runner 的备份/串行窗口沿用同一清单）。
 * - **同步 admission**：P8-D 公共面是同步工厂（S8 恰六方法 handle；S1 打开即要求
 *   表与 journal 就位）；async `sqliteMigrations.migrate` 的 pending 路径在
 *   `await createMigrationBackup` 处必然挂起，同步工厂内不可完成 —— 故走框架的
 *   同步应用原语（同一条 checksum 算法与账本格式，未来 async 迁移窗可无缝接管）。
 * - **加性演进**：全部 `CREATE TABLE/INDEX IF NOT EXISTS`；已发布 SQL 是 checksum
 *   输入，发布后不可修改（改 SQL = checksum mismatch = 打开即拒）。
 */

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  applySqliteSchemaMigration,
  ensureSqliteSchemaMigrationTable,
  SqliteSchemaMigrationChecksumError,
  type SqliteSchemaMigration,
} from "@zcode/shared/sqlite-migrations";

/** 带 touchedTables 清单的迁移（框架 legacy 应用原语消费 id/sql/appVersion）。 */
export interface PayswapDurableStateMigration extends SqliteSchemaMigration {
  readonly touchedTables: readonly string[];
}

/** 冻结语义版本（tasksDatabase 迁移同款纪律；checksum 只吃 SQL，版本不参与）。 */
const PAYSWAP_DURABLE_STATE_APP_VERSION = "3.17.2";


/** P8 handoff §2C —— 计划操作持久半的四表（0006 迁移的 touchedTables）。 */
export const PAYSWAP_PLANNED_OPERATION_TABLES = [
  "payswap_planned_operations",
  "payswap_operation_dispatch",
  "payswap_operation_closeout",
  "payswap_operation_reservations",
] as const;

/** J-FIX-19/§2 —— customer 动作持久半的一表（0007 迁移的 touchedTables）。 */
export const PAYSWAP_CUSTOMER_ACTION_TABLES = ["payswap_customer_actions"] as const;
/** 0008 迁移的 touchedTables —— customer 动作发起任务的一表。 */
export const PAYSWAP_CUSTOMER_ACTION_ORIGIN_TABLES = ["payswap_customer_action_origins"] as const;
/** P8.3（2026-12-27）—— 已安装 release 事件流的一表（0009 迁移的 touchedTables）。 */
export const PAYSWAP_INSTALLED_RELEASE_TABLES = ["payswap_release_events"] as const;
/** P8.3（2026-12-28）—— adapter 账户许可的一表（0010 迁移的 touchedTables）。 */
export const PAYSWAP_ADAPTER_CONSENT_TABLES = ["payswap_adapter_consents"] as const;
export const PAYSWAP_DURABLE_STATE_TABLES = [
  "payswap_intents",
  "payswap_verification_consumption",
  "payswap_admission",
  "payswap_admission_intent",
  "payswap_evidence",
  "payswap_intent_projection",
] as const;

/**
 * 首个 durable-state 迁移（发布后 SQL 冻结）。三表一次到位：
 * - `payswap_intents`：逐主体隔离键（principal + intentId + revision）唯一；
 * - `payswap_verification_consumption`：verificationRef 唯一约束（durable
 *   exactly-once 消费 —— 同库文件全部 store 实例间恰一）；
 * - `payswap_evidence`：append-only 证据专表 —— `seq` 序号列 + `row_digest`
 *   行摘要列（S7 物理探针面钉住两名），锚定列供多重锚查找（kind + idem + leg + op）。
 */
export const PAYSWAP_DURABLE_STATE_MIGRATIONS: readonly PayswapDurableStateMigration[] = [
  {
    id: "0001_payswap_durable_state",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_DURABLE_STATE_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_intents (
        principal_id    TEXT    NOT NULL,
        intent_id       TEXT    NOT NULL,
        intent_revision INTEGER NOT NULL,
        facts_digest    TEXT    NOT NULL,
        declared_at     TEXT    NOT NULL,
        PRIMARY KEY (principal_id, intent_id, intent_revision)
      );
      CREATE TABLE IF NOT EXISTS payswap_verification_consumption (
        verification_ref TEXT PRIMARY KEY,
        admission_key    TEXT NOT NULL,
        consumed_at      TEXT NOT NULL,
        admission_id     TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payswap_evidence (
        seq              INTEGER PRIMARY KEY,
        kind             TEXT NOT NULL,
        stage            TEXT NOT NULL,
        payload          TEXT NOT NULL,
        row_digest       TEXT NOT NULL,
        operation_id     TEXT,
        authorization_id TEXT,
        leg_id           TEXT,
        idempotency_key  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_payswap_evidence_anchor
        ON payswap_evidence (kind, idempotency_key, leg_id, operation_id);
    `,
  },
  {
    // P8 wave E（shared CONTRACT「P8 wave E」）：durable exactly-once 准入消费 +
    // admission→intent 绑定（INSERT-only —— 无 UPDATE/DELETE 面）。replay_identity
    // 主键 = 消息级稳定重放身份（跨进程/重启/新 ref 可复现）；绑定专表以
    // admission_id 主键实现恰一意图绑定（与意图行同一事务写入；admissionId 是
    // 调用面持有的稳定准入标识）。
    id: "0002_payswap_admission",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: ["payswap_admission", "payswap_admission_intent"],
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_admission (
        replay_identity  TEXT PRIMARY KEY,
        verification_ref TEXT NOT NULL,
        binding_json     TEXT NOT NULL,
        consumed_at      TEXT NOT NULL,
        admission_id     TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS payswap_admission_intent (
        admission_id TEXT PRIMARY KEY,
        intent_id    TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        bound_at     TEXT NOT NULL
      );
    `,
  },
  {
    // P8 wave F（shared CONTRACT「P8 wave F」，Finding B）：durable intent/provenance
    // 投影 —— 完整编译意图 + eligibilityQuery + scope + provenance 的规范 JSON 投影
    // （INSERT-only —— 无 UPDATE/DELETE 面）。intent_id 主键；admission_id 可空
    // （血统来自 P8 wave E 的 admission 绑定）。已发布 SQL 冻结法则原样
    // （0001/0002 一字不改）。
    id: "0003_payswap_intent_projection",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: ["payswap_intent_projection"],
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_intent_projection (
        intent_id       TEXT    PRIMARY KEY,
        workspace_id    TEXT    NOT NULL,
        principal_id    TEXT    NOT NULL,
        intent_revision INTEGER NOT NULL,
        facts_digest    TEXT    NOT NULL,
        declared_at     TEXT    NOT NULL,
        admission_id    TEXT,
        intent_json     TEXT    NOT NULL,
        query_json      TEXT    NOT NULL,
        scope_json      TEXT    NOT NULL,
        provenance_json TEXT    NOT NULL
      );
    `,
  },
  {
    // P8 wave G（shared CONTRACT「P8 wave G」，handoff §6 服务半）：recipient/
    // beneficiary registry 持久化 —— 声明修订 / 独立验证证据 / 撤销墓碑三表
    // （INSERT-only —— 无 UPDATE/DELETE 面）。声明与验证结构分离（物主声明单独
    // 永不成 verified 记录）；验证恰钉当前修订（material 修订即旧验证失效）；
    // 撤销终局压倒一切。已发布 SQL 冻结法则原样（0001/0002/0003 一字不改）。
    id: "0004_payswap_recipient_registry",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: ["payswap_recipient", "payswap_recipient_verification", "payswap_recipient_revocation"],
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_recipient (
        workspace_id  TEXT    NOT NULL,
        recipient_id  TEXT    NOT NULL,
        revision      INTEGER NOT NULL,
        principal_id  TEXT    NOT NULL,
        material_json TEXT    NOT NULL,
        declared_at   TEXT    NOT NULL,
        PRIMARY KEY (workspace_id, recipient_id, revision)
      );
      CREATE TABLE IF NOT EXISTS payswap_recipient_verification (
        workspace_id       TEXT    NOT NULL,
        recipient_id       TEXT    NOT NULL,
        revision           INTEGER NOT NULL,
        verification_id    TEXT    NOT NULL,
        evidence_ref       TEXT    NOT NULL,
        source             TEXT    NOT NULL,
        verified_at        TEXT    NOT NULL,
        acceptances_json   TEXT    NOT NULL,
        freshness_bound_ms INTEGER NOT NULL,
        verified_by        TEXT    NOT NULL,
        PRIMARY KEY (workspace_id, recipient_id, revision, verification_id)
      );
      CREATE TABLE IF NOT EXISTS payswap_recipient_revocation (
        workspace_id  TEXT NOT NULL,
        recipient_id  TEXT NOT NULL,
        revocation_id TEXT NOT NULL,
        revoked_at    TEXT NOT NULL,
        reason        TEXT NOT NULL,
        PRIMARY KEY (workspace_id, recipient_id, revocation_id)
      );
    `,
  },
  {
    // P8 wave H（shared CONTRACT「P8 wave H」，handoff §7 服务半）：protected-data
    // 生命周期 —— 门状态迁移审计 + 首次披露标记两表（INSERT-only —— 无
    // UPDATE/DELETE 面）。每 (workspace_id, principal_id) 的首披露行 = §2.3
    // has-ever-received-protected-data 标记；门状态 = 最新迁移行。已发布 SQL
    // 冻结法则原样（0001–0004 一字不改）。
    id: "0005_payswap_protected_data",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: ["payswap_protected_data_state", "payswap_protected_data_disclosure"],
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_protected_data_state (
        id           INTEGER PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        transition   TEXT NOT NULL,
        at           TEXT NOT NULL,
        reason       TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payswap_protected_data_disclosure (
        id           INTEGER PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        subject      TEXT NOT NULL,
        disclosed_at TEXT NOT NULL
      );
    `,
  },
  {
    // P8 handoff §2C（2026-12-08）：计划操作 / 派发事实 / 关闭墓碑 / 操作租约的
    // 持久半 —— 重启后腿端口与读回桥仍能取回已批准规划与 provider 对象引用；
    // 幂等键唯一 + INSERT-only（无 UPDATE/DELETE 面），载荷摘要防篡改。
    id: "0006_payswap_planned_operations",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_PLANNED_OPERATION_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_planned_operations (
        idempotency_key  TEXT PRIMARY KEY,
        provider         TEXT NOT NULL,
        operation        TEXT NOT NULL,
        leg_id           TEXT NOT NULL,
        operation_id     TEXT NOT NULL,
        authorization_id TEXT NOT NULL,
        plan_json        TEXT NOT NULL,
        plan_digest      TEXT NOT NULL,
        fingerprint      TEXT NOT NULL,
        declared_at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS payswap_planned_operations_provider_idx
        ON payswap_planned_operations (provider, operation);
      CREATE TABLE IF NOT EXISTS payswap_operation_dispatch (
        idempotency_key    TEXT NOT NULL,
        seq                INTEGER NOT NULL,
        provider_kind      TEXT NOT NULL,
        provider_object_id TEXT NOT NULL,
        provider_status    TEXT NOT NULL,
        acknowledged_at    TEXT NOT NULL,
        PRIMARY KEY (idempotency_key, seq)
      );
      CREATE TABLE IF NOT EXISTS payswap_operation_closeout (
        idempotency_key TEXT PRIMARY KEY,
        closed_at       TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payswap_operation_reservations (
        seq             INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL,
        owner           TEXT NOT NULL,
        fingerprint     TEXT NOT NULL,
        action          TEXT NOT NULL,
        at_ms           INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS payswap_operation_reservations_key_idx
        ON payswap_operation_reservations (idempotency_key, seq);
    `,
  },
  {
    // J-FIX-19/§2（handoff 2026-12-16）：**customer 动作的 durable 持久化半** ——
    // provider 产生的客户 checkout 动作（payswap-checkout URL 三面），按
    // `operationRef.idempotencyKey` 锚定（契约法则原样 —— 重启可恢复；wire 只携带
    // host 铸造的 actionId）。INSERT-only（无 UPDATE/DELETE 面）—— 重问派生新行，
    // 旧行永不改写；payload JSON 为 validate 过的 closed record（零凭据）。
    id: "0007_payswap_customer_actions",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_CUSTOMER_ACTION_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_customer_actions (
        idempotency_key TEXT NOT NULL,
        action_id       TEXT NOT NULL,
        action_json     TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        PRIMARY KEY (idempotency_key, action_id)
      );
      CREATE INDEX IF NOT EXISTS payswap_customer_actions_created_idx
        ON payswap_customer_actions (idempotency_key, created_at);
    `,
  },
  {
    // 2026-12-27（First Windows MVP 复审）：customer 动作的**发起任务**持久半。等待付款的
    // 横幅（复制链接 / 查询付款的入口）只属于发起该请求的任务；重启后内存里没有这份
    // 记忆。动作 record 是 closed record（customer-next-action.ts 键集法则），任务标识
    // 不能入内，故另立一表、按 (idempotency_key, action_id) 锚定；只存任务 id，不存对话
    // 内容。加性演进（CREATE IF NOT EXISTS）；旧行没有来源行 = 未知，维持既有裁决。
    id: "0008_payswap_customer_action_origins",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_CUSTOMER_ACTION_ORIGIN_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_customer_action_origins (
        idempotency_key TEXT    NOT NULL,
        action_id       TEXT    NOT NULL,
        session_id      TEXT    NOT NULL,
        created_at      TEXT    NOT NULL,
        PRIMARY KEY (idempotency_key, action_id)
      );
    `,
  },
  {
    // 2026-12-27（P8.3 用户适配器工作流）：**已安装 release 的事件流** —— 宿主接受过的
    // 用户添加 provider 的生命周期事实（install / pause / resume / revoke / remove /
    // policy-revoked）。现行状态由同一 provider 的事件按 seq 折叠派生，同一事实不存两处；
    // 携带策略的事件另存精确 bundle 字节与其摘要（读回逐行校验，不符 = 全读拒绝）。
    // INSERT-only（无 UPDATE/DELETE 面）；旧行永不改写，历史（含最高 policy revision）
    // 跨越 remove 与重装保留，故回滚在任何生命周期动作之后都被拒。已发布 SQL
    // （0001–0008）一字不改。
    id: "0009_payswap_installed_releases",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_INSTALLED_RELEASE_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_release_events (
        seq             INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id     TEXT    NOT NULL,
        event           TEXT    NOT NULL,
        at              TEXT    NOT NULL,
        policy_revision INTEGER,
        policy_digest   TEXT,
        release_json    TEXT,
        bundle          BLOB,
        bundle_digest   TEXT
      );
      CREATE INDEX IF NOT EXISTS payswap_release_events_provider_idx
        ON payswap_release_events (provider_id, seq);
    `,
  },
  {
    // P8.3（2026-12-28）：一个账户对一个已安装 adapter 的许可 —— 独立于安装的决定。
    // INSERT-only：每次决定追加一行，现行许可 = 该连接的最后一行；行摘要由持久化面计算，
    // 读回逐行校验，不符 = 全读拒绝。已发布 SQL（0001–0009）一字不改。
    id: "0010_payswap_adapter_consents",
    appVersion: PAYSWAP_DURABLE_STATE_APP_VERSION,
    touchedTables: PAYSWAP_ADAPTER_CONSENT_TABLES,
    sql: `
      CREATE TABLE IF NOT EXISTS payswap_adapter_consents (
        seq              INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id    TEXT    NOT NULL,
        provider_id      TEXT    NOT NULL,
        operations_json  TEXT    NOT NULL,
        policy_digest    TEXT    NOT NULL,
        policy_revision  INTEGER NOT NULL,
        at               TEXT    NOT NULL,
        row_digest       TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS payswap_adapter_consents_connection_idx
        ON payswap_adapter_consents (connection_id, seq);
    `,
  },
];


/** 框架已发布的 checksum 公式（sha256(trim(sql))；与 runner/legacy 同式，逐字对齐）。 */
function durableStateChecksum(sql: string): string {
  return createHash("sha256").update(sql.trim()).digest("hex");
}

function isDurableStateMigrationApplied(
  db: DatabaseSync,
  migration: PayswapDurableStateMigration,
): boolean {
  const applied = db.prepare("SELECT checksum FROM schema_migration WHERE id = ?").get(migration.id);
  if (!applied) return false;
  if (applied.checksum !== durableStateChecksum(migration.sql)) {
    throw new SqliteSchemaMigrationChecksumError(migration.id);
  }
  return true;
}

/** 只读预检：账本在且全部迁移已登记且 checksum 逐字匹配 → 不抢写锁（框架同款纪律）。 */
function durableStateMigrationsApplied(
  db: DatabaseSync,
  migrations: readonly PayswapDurableStateMigration[],
): boolean {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migration'")
      .get()
  ) {
    return false;
  }
  return migrations.every((migration) => isDurableStateMigrationApplied(db, migration));
}

/**
 * 同步迁移 admission（幂等；同路径重开不重复执行、漂移即拒）。框架原语持有全部
 * 法则：checksum 守卫、`schema_migration` 记账、库级事务原子性。
 */
export function migratePayswapDurableStateSchema(
  db: DatabaseSync,
  migrations: readonly PayswapDurableStateMigration[] = PAYSWAP_DURABLE_STATE_MIGRATIONS,
): void {
  if (durableStateMigrationsApplied(db, migrations)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    ensureSqliteSchemaMigrationTable(db);
    for (const migration of migrations) applySqliteSchemaMigration(db, migration);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
