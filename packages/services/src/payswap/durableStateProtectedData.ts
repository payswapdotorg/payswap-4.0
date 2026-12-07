/**
 * PaySwap P8 wave H —— protected-data 生命周期持久化面（shared CONTRACT
 * 「P8 wave H」2026-12-07 立法块；handoff §7 服务半；GREEN 实现）。
 *
 * 法则（normative）：
 * - 两表全 INSERT-only（无 UPDATE/DELETE 面）；全部读取返回新建拷贝。
 * - 首次披露标记幂等派生 —— 标记 = 存在任一行（§2.3 has-ever-received-protected-
 *   data）；重复披露只追加审计行。
 * - 门裁决 = state 纯派生（永不产 IO、永不伪造允许）—— 语义权威在 host：连接
 *   状态/凭据权威仍在账户服务（revoked/auth-failed 短路原样），门组合在 host 装配。
 * - 最新迁移制胜（store 机械记录；迁移枚举闭集 {opted-in, opted-out, revoked}）。
 * - 秘密纪律：行只携带键与时刻 —— 秘密与未脱敏 provider 载荷永不入表、永不入 UI 状态。
 * - IO 全注入（时间由 caller 供）—— 纯确定性输出；校验先于事务（fail-closed 零副作用）。
 */

import { DatabaseSync } from "node:sqlite";
import { payswapIsoDateTimeSchema } from "@zcode/shared/payswap";

/** 门状态迁移枚举（闭集 —— 枚举外 = protected_data_input_invalid）。 */
export const PROTECTED_DATA_TRANSITIONS = ["opted-in", "opted-out", "revoked"] as const;

export type PayswapProtectedDataTransition = (typeof PROTECTED_DATA_TRANSITIONS)[number];

export type PayswapProtectedDataStateKind = "never-opted-in" | "opted-in" | "opted-out" | "revoked";

export type PayswapProtectedDataAccess =
  | "allowed"
  | "protected_data_never_opted_in"
  | "protected_data_opted_out"
  | "protected_data_revoked";

// ---------------------------------------------------------------------------
// 输入 / 记录 / 结局类型（wire 面单一事实源 —— 全部经 handle 面消费）
// ---------------------------------------------------------------------------

export interface PayswapProtectedDataDisclosureInput {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly subject: string;
  readonly disclosedAt: string;
}

export type PayswapProtectedDataDisclosureRecord = PayswapProtectedDataDisclosureInput & {
  readonly id: number;
};

export type PayswapProtectedDataDisclosureResult =
  | {
      readonly status: "recorded";
      readonly record: PayswapProtectedDataDisclosureRecord;
      readonly firstDisclosure: boolean;
    }
  | { readonly status: "refused"; readonly code: "protected_data_input_invalid" };

export interface PayswapProtectedDataTransitionInput {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly transition: PayswapProtectedDataTransition;
  readonly at: string;
  readonly reason: string;
}

export type PayswapProtectedDataTransitionRecord = PayswapProtectedDataTransitionInput & {
  readonly id: number;
};

export type PayswapProtectedDataTransitionResult =
  | { readonly status: "recorded"; readonly record: PayswapProtectedDataTransitionRecord }
  | { readonly status: "refused"; readonly code: "protected_data_input_invalid" };

/** resolve 面：门状态视图（transitions 为蒸馏视图 —— 恰 {transition, at, reason}）。 */
export interface PayswapProtectedDataStateView {
  readonly state: PayswapProtectedDataStateKind;
  readonly access: PayswapProtectedDataAccess;
  readonly firstDisclosedAt: string | null;
  readonly disclosureCount: number;
  readonly transitions: readonly {
    readonly transition: PayswapProtectedDataTransition;
    readonly at: string;
    readonly reason: string;
  }[];
}

export type PayswapProtectedDataStateResult =
  | { readonly status: "ok"; readonly record: PayswapProtectedDataStateView }
  | { readonly status: "refused"; readonly code: "protected_data_input_invalid" };

/** audit 面：granted-then-revoked 审计链（全行 —— id + workspace + principal 在列）。 */
export type PayswapProtectedDataAuditResult =
  | {
      readonly status: "ok";
      readonly disclosures: readonly PayswapProtectedDataDisclosureRecord[];
      readonly transitions: readonly PayswapProtectedDataTransitionRecord[];
    }
  | { readonly status: "refused"; readonly code: "protected_data_input_invalid" };

/** P8 wave H —— protected-data 生命周期四面（store handle 经此组合；结构恰四方法）。 */
export interface PayswapDurableProtectedDataFaces {
  readonly recordProtectedDataDisclosure: (
    input: PayswapProtectedDataDisclosureInput,
  ) => PayswapProtectedDataDisclosureResult;
  readonly recordProtectedDataTransition: (
    input: PayswapProtectedDataTransitionInput,
  ) => PayswapProtectedDataTransitionResult;
  readonly resolveProtectedDataState: (input: {
    readonly workspaceId: string;
    readonly principalId: string;
  }) => PayswapProtectedDataStateResult;
  readonly listProtectedDataAudit: (input: {
    readonly workspaceId: string;
  }) => PayswapProtectedDataAuditResult;
}

export interface PayswapDurableProtectedDataFacesDependencies {
  readonly db: DatabaseSync;
  readonly transaction: <T>(work: () => T) => T;
  readonly assertOpen: () => void;
}

// ---------------------------------------------------------------------------
// 行类型（node:sqlite 原始行 → camelCase 记录的拷贝构造）
// ---------------------------------------------------------------------------

interface ProtectedDataStateRow {
  readonly id: number;
  readonly workspace_id: string;
  readonly principal_id: string;
  readonly transition: string;
  readonly at: string;
  readonly reason: string;
}

interface ProtectedDataDisclosureRow {
  readonly id: number;
  readonly workspace_id: string;
  readonly principal_id: string;
  readonly subject: string;
  readonly disclosed_at: string;
}

// ---------------------------------------------------------------------------
// 校验原语（fail-closed —— 校验先于任何事务）
// ---------------------------------------------------------------------------

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && payswapIsoDateTimeSchema.safeParse(value).success;
}

function isTransition(value: unknown): value is PayswapProtectedDataTransition {
  return (
    typeof value === "string" && (PROTECTED_DATA_TRANSITIONS as readonly string[]).includes(value)
  );
}

/**
 * 门裁决 = state 纯函数（永不产 IO、永不伪造允许）：never-opted-in /
 * opted-out / revoked → typed 拒绝码；opted-in → allowed。
 */
function accessForState(state: PayswapProtectedDataStateKind): PayswapProtectedDataAccess {
  switch (state) {
    case "opted-in":
      return "allowed";
    case "opted-out":
      return "protected_data_opted_out";
    case "revoked":
      return "protected_data_revoked";
    case "never-opted-in":
      return "protected_data_never_opted_in";
  }
}

// ---------------------------------------------------------------------------
// 四面工厂（store handle 组合；全 INSERT-only，无 UPDATE/DELETE 面）
// ---------------------------------------------------------------------------

export function createPayswapDurableProtectedDataFaces(
  dependencies: PayswapDurableProtectedDataFacesDependencies,
): PayswapDurableProtectedDataFaces {
  const { db, transaction, assertOpen } = dependencies;

  const selectDisclosureExists = db.prepare(
    "SELECT 1 FROM payswap_protected_data_disclosure WHERE workspace_id = ? AND principal_id = ? LIMIT 1",
  );
  const insertDisclosure = db.prepare(
    "INSERT INTO payswap_protected_data_disclosure (workspace_id, principal_id, subject, disclosed_at)"
      + " VALUES (?, ?, ?, ?)",
  );
  const insertTransition = db.prepare(
    "INSERT INTO payswap_protected_data_state (workspace_id, principal_id, transition, at, reason)"
      + " VALUES (?, ?, ?, ?, ?)",
  );

  function recordProtectedDataDisclosure(input: unknown): PayswapProtectedDataDisclosureResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    const candidate = input as PayswapProtectedDataDisclosureInput;
    if (
      !isNonBlankString(candidate.workspaceId) ||
      !isNonBlankString(candidate.principalId) ||
      !isNonBlankString(candidate.subject) ||
      !isIsoTimestamp(candidate.disclosedAt)
    ) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    return transaction(() => {
      // 首次披露标记幂等派生：标记 = 存在任一行 —— 重复披露只追加审计行。
      const firstDisclosure = selectDisclosureExists.get(candidate.workspaceId, candidate.principalId) === undefined;
      const inserted = insertDisclosure.run(
        candidate.workspaceId,
        candidate.principalId,
        candidate.subject,
        candidate.disclosedAt,
      );
      return {
        status: "recorded",
        record: { ...candidate, id: Number(inserted.lastInsertRowid) },
        firstDisclosure,
      };
    });
  }

  function recordProtectedDataTransition(input: unknown): PayswapProtectedDataTransitionResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    const candidate = input as PayswapProtectedDataTransitionInput;
    if (
      !isNonBlankString(candidate.workspaceId) ||
      !isNonBlankString(candidate.principalId) ||
      !isTransition(candidate.transition) ||
      !isIsoTimestamp(candidate.at) ||
      !isNonBlankString(candidate.reason)
    ) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    return transaction(() => {
      // INSERT-only 迁移审计：当前门状态 = 最新迁移行（最新制胜 —— store 机械记录，
      // 语义权威在 host）。
      const inserted = insertTransition.run(
        candidate.workspaceId,
        candidate.principalId,
        candidate.transition,
        candidate.at,
        candidate.reason,
      );
      return { status: "recorded", record: { ...candidate, id: Number(inserted.lastInsertRowid) } };
    });
  }

  function resolveProtectedDataState(input: unknown): PayswapProtectedDataStateResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    const { workspaceId, principalId } = input as { readonly workspaceId?: unknown; readonly principalId?: unknown };
    if (!isNonBlankString(workspaceId) || !isNonBlankString(principalId)) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    return transaction(() => {
      const stateRows = db
        .prepare(
          "SELECT id, workspace_id, principal_id, transition, at, reason"
            + " FROM payswap_protected_data_state WHERE workspace_id = ? AND principal_id = ? ORDER BY id ASC",
        )
        .all(workspaceId, principalId) as unknown as readonly ProtectedDataStateRow[];
      const transitionRows = stateRows[stateRows.length - 1];
      const state: PayswapProtectedDataStateKind = transitionRows === undefined
        ? "never-opted-in"
        : (transitionRows.transition as PayswapProtectedDataTransition);
      const disclosureRows = db
        .prepare(
          "SELECT id, workspace_id, principal_id, subject, disclosed_at"
            + " FROM payswap_protected_data_disclosure WHERE workspace_id = ? AND principal_id = ? ORDER BY id ASC",
        )
        .all(workspaceId, principalId) as unknown as readonly ProtectedDataDisclosureRow[];
      const first = disclosureRows[0];
      return {
        status: "ok",
        record: {
          state,
          access: accessForState(state),
          firstDisclosedAt: first === undefined ? null : first.disclosed_at,
          disclosureCount: disclosureRows.length,
          transitions: stateRows.map((row) => ({
            transition: row.transition as PayswapProtectedDataTransition,
            at: row.at,
            reason: row.reason,
          })),
        },
      };
    });
  }

  function listProtectedDataAudit(input: unknown): PayswapProtectedDataAuditResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    const { workspaceId } = input as { readonly workspaceId?: unknown };
    if (!isNonBlankString(workspaceId)) {
      return { status: "refused", code: "protected_data_input_invalid" };
    }
    return transaction(() => {
      const disclosureRows = db
        .prepare(
          "SELECT id, workspace_id, principal_id, subject, disclosed_at"
            + " FROM payswap_protected_data_disclosure WHERE workspace_id = ? ORDER BY id ASC",
        )
        .all(workspaceId) as unknown as readonly ProtectedDataDisclosureRow[];
      const stateRows = db
        .prepare(
          "SELECT id, workspace_id, principal_id, transition, at, reason"
            + " FROM payswap_protected_data_state WHERE workspace_id = ? ORDER BY id ASC",
        )
        .all(workspaceId) as unknown as readonly ProtectedDataStateRow[];
      return {
        status: "ok",
        disclosures: disclosureRows.map((row) => ({
          id: row.id,
          workspaceId: row.workspace_id,
          principalId: row.principal_id,
          subject: row.subject,
          disclosedAt: row.disclosed_at,
        })),
        transitions: stateRows.map((row) => ({
          id: row.id,
          workspaceId: row.workspace_id,
          principalId: row.principal_id,
          transition: row.transition as PayswapProtectedDataTransition,
          at: row.at,
          reason: row.reason,
        })),
      };
    });
  }

  return {
    recordProtectedDataDisclosure,
    recordProtectedDataTransition,
    resolveProtectedDataState,
    listProtectedDataAudit,
  };
}
