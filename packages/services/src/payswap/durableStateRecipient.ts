/**
 * PaySwap P8 wave G —— recipient/beneficiary registry 持久化面（shared CONTRACT
 * 「P8 wave G」2026-12-06 立法块；handoff §6 / P8-C 服务半；GREEN 实现）。
 *
 * 法则（normative）：
 * - 三表全 INSERT-only（无 UPDATE/DELETE 面）；全部读取返回新建拷贝。
 * - 声明与验证结构分离 —— 物主声明（material）单独永不成 verified 记录。
 * - 验证恰钉当前修订（≠ 当前修订 → recipient_revision_superseded）；
 *   **material 修订失效（§6）**：新修订声明的那一刻旧修订验证即不再满足解析
 *   （resolve 只认当前修订的验证）。
 * - 撤销终局：墓碑在场 → declare/verify/resolve 永久拒绝（recipient_revoked，
 *   撤销压倒一切 —— 含已验证修订）。
 * - provider 客户号单独永不 verified —— acceptance 集（≥1，parties schema 校验）
 *   是已验证目的地 material 的唯一载体。
 * - 保留伪标识令牌永不解析为真实引用（PR #148 键空间分离原样）。
 * - IO 全注入（时间由 caller 供）—— 纯确定性输出；校验先于事务（fail-closed 零副作用）。
 * - 读取面 fail-closed：任一行 material_json / acceptances_json 不可解析或
 *   schema-invalid → recipient_unreadable（list 全读拒绝；resolve 拒读该 recipient）。
 */

import { DatabaseSync } from "node:sqlite";
import {
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  payswapIsoDateTimeSchema,
  payswapRecipientAcceptanceSchema,
  type PayswapRecipientAcceptance,
} from "@zcode/shared/payswap";

/** 保留参与者伪标识令牌（grantAssembly 伪绑定 factsDigest —— PR #148 键空间分离）。 */
const RESERVED_PARTICIPANT_PSEUDO_TOKEN = "participant-compensation-bridge";

// ---------------------------------------------------------------------------
// 输入 / 记录 / 结局类型（wire 面单一事实源 —— 全部经 handle 面消费）
// ---------------------------------------------------------------------------

export interface PayswapDurableRecipientDeclarationInput {
  readonly workspaceId: string;
  readonly recipientId: string;
  readonly principalId: string;
  readonly materialJson: string;
  readonly declaredAt: string;
}

export type PayswapDurableRecipientDeclarationRecord = PayswapDurableRecipientDeclarationInput & {
  readonly revision: number;
};

export type PayswapDurableRecipientDeclarationResult =
  | { readonly status: "declared"; readonly record: PayswapDurableRecipientDeclarationRecord }
  | {
      readonly status: "refused";
      readonly code: "recipient_input_invalid" | "recipient_pseudo_ref_refused" | "recipient_revoked";
    };

export interface PayswapDurableRecipientVerificationInput {
  readonly workspaceId: string;
  readonly recipientId: string;
  readonly revision: number;
  readonly verificationId: string;
  readonly evidenceRef: string;
  readonly source: string;
  readonly verifiedAt: string;
  readonly acceptancesJson: string;
  readonly freshnessBoundMs: number;
  readonly verifiedBy: string;
}

export type PayswapDurableRecipientVerificationRecord = PayswapDurableRecipientVerificationInput;

export type PayswapDurableRecipientVerificationResult =
  | { readonly status: "verified"; readonly record: PayswapDurableRecipientVerificationRecord }
  | {
      readonly status: "refused";
      readonly code:
        | "recipient_input_invalid"
        | "recipient_pseudo_ref_refused"
        | "recipient_absent"
        | "recipient_revoked"
        | "recipient_revision_superseded"
        | "recipient_verification_refused"
        | "recipient_verification_duplicate";
    };

export interface PayswapDurableRecipientRevocationInput {
  readonly workspaceId: string;
  readonly recipientId: string;
  readonly revocationId: string;
  readonly revokedAt: string;
  readonly reason: string;
}

export type PayswapDurableRecipientRevocationRecord = PayswapDurableRecipientRevocationInput;

export type PayswapDurableRecipientRevocationResult =
  | { readonly status: "revoked"; readonly record: PayswapDurableRecipientRevocationRecord }
  | {
      readonly status: "refused";
      readonly code: "recipient_input_invalid" | "recipient_pseudo_ref_refused" | "recipient_absent";
    };

/** list 面：每修订行附该修订 verification（null = 未验证）与 revokedAt（null = 未撤销）。 */
export type PayswapDurableRecipientRevisionRecord = {
  readonly workspaceId: string;
  readonly recipientId: string;
  readonly revision: number;
  readonly principalId: string;
  readonly materialJson: string;
  readonly declaredAt: string;
  readonly verification: PayswapDurableRecipientVerificationRecord | null;
  readonly revokedAt: string | null;
};

export type PayswapDurableRecipientRevisionsResult =
  | { readonly status: "ok"; readonly records: readonly PayswapDurableRecipientRevisionRecord[] }
  | {
      readonly status: "refused";
      readonly code: "recipient_input_invalid" | "recipient_pseudo_ref_refused" | "recipient_unreadable";
    };

/** resolve 面 evidence：恰为 payswapVerifiedRecipientEvidenceSchema 形状（编译器读取半的原材料）。 */
export type PayswapDurableRecipientEvidence = {
  readonly kind: "verified-recipient";
  readonly recipientId: string;
  readonly identity: {
    readonly displayName?: string;
    readonly evidenceRef: string;
    readonly source: string;
    readonly verifiedAt: string;
  };
  readonly acceptances: readonly PayswapRecipientAcceptance[];
  readonly freshnessBoundMs: number;
};

export type PayswapDurableRecipientResolvedRecord = {
  readonly workspaceId: string;
  readonly recipientId: string;
  readonly revision: number;
  readonly evidence: PayswapDurableRecipientEvidence;
};

export type PayswapDurableRecipientResolvedResult =
  | { readonly status: "ok"; readonly record: PayswapDurableRecipientResolvedRecord }
  | {
      readonly status: "refused";
      readonly code:
        | "recipient_input_invalid"
        | "recipient_pseudo_ref_refused"
        | "recipient_absent"
        | "recipient_unverified"
        | "recipient_revoked"
        | "recipient_unreadable";
    };

/** P8 wave G —— recipient registry 五面（store handle 经此组合；结构恰五方法）。 */
export interface PayswapDurableRecipientFaces {
  readonly declareRecipient: (
    input: PayswapDurableRecipientDeclarationInput,
  ) => PayswapDurableRecipientDeclarationResult;
  readonly verifyRecipient: (
    input: PayswapDurableRecipientVerificationInput,
  ) => PayswapDurableRecipientVerificationResult;
  readonly revokeRecipient: (
    input: PayswapDurableRecipientRevocationInput,
  ) => PayswapDurableRecipientRevocationResult;
  readonly listRecipientRevisions: (input: {
    readonly workspaceId: string;
    readonly recipientId?: string;
  }) => PayswapDurableRecipientRevisionsResult;
  readonly resolveRecipientRecord: (input: {
    readonly workspaceId: string;
    readonly recipientId: string;
  }) => PayswapDurableRecipientResolvedResult;
}

// ---------------------------------------------------------------------------
// 行类型（node:sqlite 原始行 → camelCase 记录的拷贝构造）
// ---------------------------------------------------------------------------

interface RecipientRow {
  readonly workspace_id: string;
  readonly recipient_id: string;
  readonly revision: number;
  readonly principal_id: string;
  readonly material_json: string;
  readonly declared_at: string;
}

interface VerificationRow {
  readonly workspace_id: string;
  readonly recipient_id: string;
  readonly revision: number;
  readonly verification_id: string;
  readonly evidence_ref: string;
  readonly source: string;
  readonly verified_at: string;
  readonly acceptances_json: string;
  readonly freshness_bound_ms: number;
  readonly verified_by: string;
}

interface TombstoneRow {
  readonly recipient_id: string;
  readonly revoked_at: string;
}

export interface PayswapDurableRecipientFacesDependencies {
  readonly db: DatabaseSync;
  readonly transaction: <T>(work: () => T) => T;
  readonly assertOpen: () => void;
}

// ---------------------------------------------------------------------------
// 校验原语（fail-closed —— 校验先于任何事务）
// ---------------------------------------------------------------------------

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && payswapIsoDateTimeSchema.safeParse(value).success;
}

function parseJsonOrNull(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function carriesPseudoToken(recipientId: string): boolean {
  return recipientId.includes(RESERVED_PARTICIPANT_PSEUDO_TOKEN);
}

/**
 * 验证证据形状（fail-closed）：证据三元组完整 + source 枚举内 + acceptance 集
 * （≥1，parties schema 校验）+ positive int freshness —— **provider 客户号单独
 * 永不 verified**（空 acceptance 集在此拒绝）。
 */
function hasValidEvidenceShape(candidate: PayswapDurableRecipientVerificationInput): boolean {
  if (!isNonBlankString(candidate.evidenceRef)) return false;
  if (!(typeof candidate.source === "string" && (PAYSWAP_PARTY_EVIDENCE_SOURCES as readonly string[]).includes(candidate.source))) {
    return false;
  }
  if (!isIsoTimestamp(candidate.verifiedAt)) return false;
  if (typeof candidate.acceptancesJson !== "string") return false;
  const parsed = parseJsonOrNull(candidate.acceptancesJson);
  if (!parsed.ok) return false;
  if (!payswapRecipientAcceptanceSchema.array().min(1).safeParse(parsed.value).success) return false;
  return isPositiveInteger(candidate.freshnessBoundMs);
}

function verificationRecordOf(row: VerificationRow): PayswapDurableRecipientVerificationRecord {
  return {
    workspaceId: row.workspace_id,
    recipientId: row.recipient_id,
    revision: row.revision,
    verificationId: row.verification_id,
    evidenceRef: row.evidence_ref,
    source: row.source,
    verifiedAt: row.verified_at,
    acceptancesJson: row.acceptances_json,
    freshnessBoundMs: row.freshness_bound_ms,
    verifiedBy: row.verified_by,
  };
}

// ---------------------------------------------------------------------------
// 五面工厂（store handle 组合；全 INSERT-only，无 UPDATE/DELETE 面）
// ---------------------------------------------------------------------------

export function createPayswapDurableRecipientFaces(
  dependencies: PayswapDurableRecipientFacesDependencies,
): PayswapDurableRecipientFaces {
  const { db, transaction, assertOpen } = dependencies;

  const selectCurrentRevision = db.prepare(
    "SELECT MAX(revision) AS max_revision FROM payswap_recipient WHERE workspace_id = ? AND recipient_id = ?",
  );
  const selectRevoked = db.prepare(
    "SELECT 1 FROM payswap_recipient_revocation WHERE workspace_id = ? AND recipient_id = ? LIMIT 1",
  );
  const selectDeclared = db.prepare(
    "SELECT 1 FROM payswap_recipient WHERE workspace_id = ? AND recipient_id = ? LIMIT 1",
  );

  function declareRecipient(input: unknown): PayswapDurableRecipientDeclarationResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const candidate = input as PayswapDurableRecipientDeclarationInput;
    if (
      !isNonBlankString(candidate.workspaceId) ||
      !isNonBlankString(candidate.recipientId) ||
      !isNonBlankString(candidate.principalId) ||
      !isNonBlankString(candidate.materialJson) ||
      !isIsoTimestamp(candidate.declaredAt)
    ) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    if (carriesPseudoToken(candidate.recipientId)) {
      return { status: "refused", code: "recipient_pseudo_ref_refused" };
    }
    if (!parseJsonOrNull(candidate.materialJson).ok) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    return transaction(() => {
      // 撤销终局：墓碑在场的 recipientId 永久拒绝声明（新身份 = 新 recipientId）。
      if (selectRevoked.get(candidate.workspaceId, candidate.recipientId)) {
        return { status: "refused", code: "recipient_revoked" };
      }
      const current = selectCurrentRevision.get(candidate.workspaceId, candidate.recipientId) as
        | { readonly max_revision: number | null }
        | undefined;
      const revision = (current?.max_revision ?? 0) + 1;
      db.prepare(
        "INSERT INTO payswap_recipient (workspace_id, recipient_id, revision, principal_id, material_json, declared_at)"
          + " VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        candidate.workspaceId,
        candidate.recipientId,
        revision,
        candidate.principalId,
        candidate.materialJson,
        candidate.declaredAt,
      );
      return { status: "declared", record: { ...candidate, revision } };
    });
  }

  function verifyRecipient(input: unknown): PayswapDurableRecipientVerificationResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const candidate = input as PayswapDurableRecipientVerificationInput;
    if (
      !isNonBlankString(candidate.workspaceId) ||
      !isNonBlankString(candidate.recipientId) ||
      !isNonBlankString(candidate.verificationId) ||
      !isNonBlankString(candidate.verifiedBy) ||
      !isPositiveInteger(candidate.revision)
    ) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    if (carriesPseudoToken(candidate.recipientId)) {
      return { status: "refused", code: "recipient_pseudo_ref_refused" };
    }
    // 证据形状 fail-closed（零 IO）：客户号单独 / 空 acceptance 集 / 枚举外 source /
    // 非 ISO verifiedAt / 非 positive int freshness → recipient_verification_refused。
    if (!hasValidEvidenceShape(candidate)) {
      return { status: "refused", code: "recipient_verification_refused" };
    }
    return transaction(() => {
      if (!selectDeclared.get(candidate.workspaceId, candidate.recipientId)) {
        return { status: "refused", code: "recipient_absent" };
      }
      // 撤销压倒一切（含已验证修订）—— 已撤销 recipient 永不接受新验证。
      if (selectRevoked.get(candidate.workspaceId, candidate.recipientId)) {
        return { status: "refused", code: "recipient_revoked" };
      }
      const current = selectCurrentRevision.get(candidate.workspaceId, candidate.recipientId) as
        | { readonly max_revision: number | null }
        | undefined;
      const currentRevision = current?.max_revision ?? 0;
      // 验证恰钉当前修订 —— material 修订即旧修订验证失效（§6 授权失效）。
      if (candidate.revision !== currentRevision) {
        return { status: "refused", code: "recipient_revision_superseded" };
      }
      const duplicate = db
        .prepare(
          "SELECT 1 FROM payswap_recipient_verification"
            + " WHERE workspace_id = ? AND recipient_id = ? AND revision = ? AND verification_id = ? LIMIT 1",
        )
        .get(candidate.workspaceId, candidate.recipientId, candidate.revision, candidate.verificationId);
      if (duplicate) {
        return { status: "refused", code: "recipient_verification_duplicate" };
      }
      db.prepare(
        "INSERT INTO payswap_recipient_verification"
          + " (workspace_id, recipient_id, revision, verification_id, evidence_ref, source, verified_at,"
          + " acceptances_json, freshness_bound_ms, verified_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        candidate.workspaceId,
        candidate.recipientId,
        candidate.revision,
        candidate.verificationId,
        candidate.evidenceRef,
        candidate.source,
        candidate.verifiedAt,
        candidate.acceptancesJson,
        candidate.freshnessBoundMs,
        candidate.verifiedBy,
      );
      return { status: "verified", record: { ...candidate } };
    });
  }

  function revokeRecipient(input: unknown): PayswapDurableRecipientRevocationResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const candidate = input as PayswapDurableRecipientRevocationInput;
    if (
      !isNonBlankString(candidate.workspaceId) ||
      !isNonBlankString(candidate.recipientId) ||
      !isNonBlankString(candidate.revocationId) ||
      !isNonBlankString(candidate.reason) ||
      !isIsoTimestamp(candidate.revokedAt)
    ) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    if (carriesPseudoToken(candidate.recipientId)) {
      return { status: "refused", code: "recipient_pseudo_ref_refused" };
    }
    return transaction(() => {
      if (!selectDeclared.get(candidate.workspaceId, candidate.recipientId)) {
        return { status: "refused", code: "recipient_absent" };
      }
      const record: PayswapDurableRecipientRevocationRecord = { ...candidate };
      const existing = db
        .prepare(
          "SELECT 1 FROM payswap_recipient_revocation"
            + " WHERE workspace_id = ? AND recipient_id = ? AND revocation_id = ? LIMIT 1",
        )
        .get(candidate.workspaceId, candidate.recipientId, candidate.revocationId);
      if (!existing) {
        // INSERT-only 审计墓碑：不同 revocationId 的重复撤销 = 新墓碑行；
        // 同 revocationId 重放 = 幂等返回（恰一行）。
        db.prepare(
          "INSERT INTO payswap_recipient_revocation (workspace_id, recipient_id, revocation_id, revoked_at, reason)"
            + " VALUES (?, ?, ?, ?, ?)",
        ).run(candidate.workspaceId, candidate.recipientId, candidate.revocationId, candidate.revokedAt, candidate.reason);
      }
      return { status: "revoked", record };
    });
  }

  function listRecipientRevisions(input: unknown): PayswapDurableRecipientRevisionsResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const { workspaceId, recipientId } = input as { readonly workspaceId?: unknown; readonly recipientId?: unknown };
    if (!isNonBlankString(workspaceId)) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    if (recipientId !== undefined && !isNonBlankString(recipientId)) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const filterId = typeof recipientId === "string" ? recipientId : null;
    if (filterId !== null && carriesPseudoToken(filterId)) {
      return { status: "refused", code: "recipient_pseudo_ref_refused" };
    }
    const recipientRows = (
      filterId === null
        ? db
            .prepare(
              "SELECT workspace_id, recipient_id, revision, principal_id, material_json, declared_at"
                + " FROM payswap_recipient WHERE workspace_id = ? ORDER BY recipient_id ASC, revision ASC",
            )
            .all(workspaceId)
        : db
            .prepare(
              "SELECT workspace_id, recipient_id, revision, principal_id, material_json, declared_at"
                + " FROM payswap_recipient WHERE workspace_id = ? AND recipient_id = ?"
                + " ORDER BY recipient_id ASC, revision ASC",
            )
            .all(workspaceId, filterId)
    ) as unknown as readonly RecipientRow[];
    const verificationRows = (
      filterId === null
        ? db
            .prepare(
              "SELECT workspace_id, recipient_id, revision, verification_id, evidence_ref, source, verified_at,"
                + " acceptances_json, freshness_bound_ms, verified_by"
                + " FROM payswap_recipient_verification WHERE workspace_id = ?"
                + " ORDER BY recipient_id ASC, revision ASC, verified_at ASC, verification_id ASC",
            )
            .all(workspaceId)
        : db
            .prepare(
              "SELECT workspace_id, recipient_id, revision, verification_id, evidence_ref, source, verified_at,"
                + " acceptances_json, freshness_bound_ms, verified_by"
                + " FROM payswap_recipient_verification WHERE workspace_id = ? AND recipient_id = ?"
                + " ORDER BY recipient_id ASC, revision ASC, verified_at ASC, verification_id ASC",
            )
            .all(workspaceId, filterId)
    ) as unknown as readonly VerificationRow[];
    const tombstoneRows = (
      filterId === null
        ? db
            .prepare(
              "SELECT recipient_id, MAX(revoked_at) AS revoked_at FROM payswap_recipient_revocation"
                + " WHERE workspace_id = ? GROUP BY recipient_id",
            )
            .all(workspaceId)
        : db
            .prepare(
              "SELECT recipient_id, MAX(revoked_at) AS revoked_at FROM payswap_recipient_revocation"
                + " WHERE workspace_id = ? AND recipient_id = ? GROUP BY recipient_id",
            )
            .all(workspaceId, filterId)
    ) as unknown as readonly TombstoneRow[];
    // 最新验证行 = (verified_at, verification_id) 字典序最大（读取排序 ASC，后写覆盖）。
    const verificationByRevision = new Map<string, VerificationRow>();
    for (const row of verificationRows) {
      if (parseJsonOrNull(row.acceptances_json).ok) {
        verificationByRevision.set(`${row.recipient_id}#${row.revision}`, row);
      } else {
        return { status: "refused", code: "recipient_unreadable" };
      }
    }
    const revokedAtByRecipient = new Map<string, string>();
    for (const row of tombstoneRows) {
      revokedAtByRecipient.set(row.recipient_id, row.revoked_at);
    }
    const records: PayswapDurableRecipientRevisionRecord[] = [];
    for (const row of recipientRows) {
      const material = parseJsonOrNull(row.material_json);
      if (!material.ok) {
        return { status: "refused", code: "recipient_unreadable" };
      }
      const verificationRow = verificationByRevision.get(`${row.recipient_id}#${row.revision}`);
      records.push({
        workspaceId: row.workspace_id,
        recipientId: row.recipient_id,
        revision: row.revision,
        principalId: row.principal_id,
        materialJson: row.material_json,
        declaredAt: row.declared_at,
        verification: verificationRow === undefined ? null : verificationRecordOf(verificationRow),
        revokedAt: revokedAtByRecipient.get(row.recipient_id) ?? null,
      });
    }
    return { status: "ok", records };
  }

  function resolveRecipientRecord(input: unknown): PayswapDurableRecipientResolvedResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    const { workspaceId, recipientId } = input as { readonly workspaceId?: unknown; readonly recipientId?: unknown };
    if (!isNonBlankString(workspaceId) || !isNonBlankString(recipientId)) {
      return { status: "refused", code: "recipient_input_invalid" };
    }
    if (carriesPseudoToken(recipientId)) {
      return { status: "refused", code: "recipient_pseudo_ref_refused" };
    }
    return transaction(() => {
      const rows = db
        .prepare(
          "SELECT workspace_id, recipient_id, revision, principal_id, material_json, declared_at"
            + " FROM payswap_recipient WHERE workspace_id = ? AND recipient_id = ? ORDER BY revision ASC",
        )
        .all(workspaceId, recipientId) as unknown as readonly RecipientRow[];
      if (rows.length === 0) {
        return { status: "refused", code: "recipient_absent" };
      }
      // 撤销压倒一切（含已验证修订）。
      if (selectRevoked.get(workspaceId, recipientId)) {
        return { status: "refused", code: "recipient_revoked" };
      }
      const current = rows[rows.length - 1]!;
      const material = parseJsonOrNull(current.material_json);
      if (!material.ok) {
        return { status: "refused", code: "recipient_unreadable" };
      }
      // material 修订失效（§6）：仅当前修订的验证满足解析。
      const verificationRows = db
        .prepare(
          "SELECT workspace_id, recipient_id, revision, verification_id, evidence_ref, source, verified_at,"
            + " acceptances_json, freshness_bound_ms, verified_by"
            + " FROM payswap_recipient_verification WHERE workspace_id = ? AND recipient_id = ? AND revision = ?"
            + " ORDER BY verified_at ASC, verification_id ASC",
        )
        .all(workspaceId, recipientId, current.revision) as unknown as readonly VerificationRow[];
      const latest = verificationRows.length === 0 ? undefined : verificationRows[verificationRows.length - 1]!;
      if (latest === undefined) {
        return { status: "refused", code: "recipient_unverified" };
      }
      const acceptances = parseJsonOrNull(latest.acceptances_json);
      if (!acceptances.ok) {
        return { status: "refused", code: "recipient_unreadable" };
      }
      const acceptanceParse = payswapRecipientAcceptanceSchema.array().min(1).safeParse(acceptances.value);
      if (!acceptanceParse.success) {
        return { status: "refused", code: "recipient_unreadable" };
      }
      const materialFields = material.value as Record<string, unknown>;
      const displayName = isNonBlankString(materialFields.displayName) ? materialFields.displayName : undefined;
      return {
        status: "ok",
        record: {
          workspaceId: current.workspace_id,
          recipientId: current.recipient_id,
          revision: current.revision,
          evidence: {
            kind: "verified-recipient",
            recipientId: current.recipient_id,
            identity: {
              ...(displayName === undefined ? {} : { displayName }),
              evidenceRef: latest.evidence_ref,
              source: latest.source,
              verifiedAt: latest.verified_at,
            },
            acceptances: acceptanceParse.data,
            freshnessBoundMs: latest.freshness_bound_ms,
          },
        },
      };
    });
  }

  return {
    declareRecipient,
    verifyRecipient,
    revokeRecipient,
    listRecipientRevisions,
    resolveRecipientRecord,
  };
}
