/**
 * PaySwap P8.3（2026-12-28）—— adapter 账户许可的 durable 持久化面（0010 迁移）。
 *
 * 法则（normative；全文 = shared CONTRACT「P8.3 · Account consent」）：
 * - **INSERT-only**：无 UPDATE/DELETE 面；旧行永不改写。一个连接的现行许可 = 其最后一行。
 * - **写入先校验后事务**：拒绝零副作用。摘要由本模块计算（调用方不供）。
 * - **读取逐行校验** `sha256(row) === row_digest`，列间同样校验：任一行不符 = 全读拒绝
 *   `consent_store_tampered`（绝不部分返回）。
 * - IO 全注入；库关闭沿用 store 的 assertOpen 纪律（抛错）。本模块不裁决许可是否覆盖
 *   某个操作（那是 shared adapter-consent.ts 的事），只保证记下的与读出的一致。
 */

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  payswapAdapterConsentSchema,
  type PayswapAdapterConsent,
} from "@zcode/shared/payswap";

export interface PayswapDurableAdapterConsentFacesDependencies {
  readonly db: DatabaseSync;
  readonly transaction: <T>(fn: () => T) => T;
  readonly assertOpen: () => void;
}

export interface PayswapAdapterConsentEventRecord {
  readonly seq: number;
  readonly consent: PayswapAdapterConsent;
}

export type PayswapAdapterConsentEventAppendResult =
  | { readonly status: "recorded"; readonly seq: number }
  | { readonly status: "refused"; readonly code: "consent_event_input_invalid" };

export type PayswapAdapterConsentEventListResult =
  | { readonly status: "ok"; readonly events: readonly PayswapAdapterConsentEventRecord[] }
  | { readonly status: "refused"; readonly code: "consent_store_tampered" };

export interface PayswapDurableAdapterConsentFaces {
  readonly appendAdapterConsentEvent: (input: unknown) => PayswapAdapterConsentEventAppendResult;
  readonly listAdapterConsentEvents: (connectionId: string) => PayswapAdapterConsentEventListResult;
}

interface EventRow {
  readonly seq: number;
  readonly connection_id: string;
  readonly provider_id: string;
  readonly operations_json: string;
  readonly policy_digest: string;
  readonly policy_revision: number;
  readonly at: string;
  readonly row_digest: string;
}

const REFUSED: PayswapAdapterConsentEventAppendResult = Object.freeze({
  status: "refused",
  code: "consent_event_input_invalid",
});

function rowDigest(row: Omit<EventRow, "seq" | "row_digest">): string {
  return createHash("sha256")
    .update(
      [
        row.connection_id,
        row.provider_id,
        row.operations_json,
        row.policy_digest,
        String(row.policy_revision),
        row.at,
      ].join("\n"),
    )
    .digest("hex");
}

/** 一次写入请求经 shared 许可法则校验后的列；任何不合 = null（fail-closed，绝不静默修补）。 */
function columnsOf(input: unknown): Omit<EventRow, "seq" | "row_digest"> | null {
  const parsed = payswapAdapterConsentSchema.safeParse(input);
  if (!parsed.success) return null;
  const consent = parsed.data;
  return {
    connection_id: consent.connectionId,
    provider_id: consent.providerId,
    operations_json: JSON.stringify(
      consent.consentBarrier === undefined
        ? consent.operations
        : { version: 2, consentBarrier: consent.consentBarrier, operations: consent.operations },
    ),
    policy_digest: consent.policyDigest,
    policy_revision: consent.policyRevision,
    at: consent.grantedAt,
  };
}

/** 一行 → 许可；摘要不符、列间不一致或法则不合 = null（调用方据此全读拒绝）。 */
function rowToConsent(row: EventRow): PayswapAdapterConsent | null {
  if (rowDigest(row) !== row.row_digest) return null;
  let operations: unknown;
  try {
    operations = JSON.parse(row.operations_json);
  } catch {
    return null;
  }
  // Old rows contain a bare array. Never treat a malformed newer row as a legacy grant.
  const grant = Array.isArray(operations)
    ? { operations }
    : z.object({
        version: z.literal(2),
        consentBarrier: z.number().int().positive(),
        operations: z.array(z.unknown()),
      }).strict().safeParse(operations).data;
  if (!grant) return null;
  const consent = payswapAdapterConsentSchema.safeParse({
    connectionId: row.connection_id,
    providerId: row.provider_id,
    operations: grant.operations,
    ...("consentBarrier" in grant ? { consentBarrier: grant.consentBarrier } : {}),
    policyDigest: row.policy_digest,
    policyRevision: row.policy_revision,
    grantedAt: row.at,
  });
  return consent.success ? Object.freeze(consent.data) : null;
}

export function createPayswapDurableAdapterConsentFaces(
  dependencies: PayswapDurableAdapterConsentFacesDependencies,
): PayswapDurableAdapterConsentFaces {
  const { db, transaction, assertOpen } = dependencies;

  const insert = db.prepare(
    "INSERT INTO payswap_adapter_consents (connection_id, provider_id, operations_json, policy_digest, policy_revision, at, row_digest)"
      + " VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const selectByConnection = db.prepare(
    "SELECT seq, connection_id, provider_id, operations_json, policy_digest, policy_revision, at, row_digest"
      + " FROM payswap_adapter_consents WHERE connection_id = ? ORDER BY seq ASC",
  );

  const TAMPERED: PayswapAdapterConsentEventListResult = Object.freeze({
    status: "refused",
    code: "consent_store_tampered",
  });

  return {
    appendAdapterConsentEvent(input: unknown): PayswapAdapterConsentEventAppendResult {
      assertOpen();
      const row = columnsOf(input);
      if (row === null) return REFUSED;
      return transaction(() => {
        const result = insert.run(
          row.connection_id,
          row.provider_id,
          row.operations_json,
          row.policy_digest,
          row.policy_revision,
          row.at,
          rowDigest(row),
        );
        return { status: "recorded", seq: Number(result.lastInsertRowid) };
      });
    },
    listAdapterConsentEvents(connectionId: string): PayswapAdapterConsentEventListResult {
      assertOpen();
      const rows = selectByConnection.all(connectionId) as unknown as EventRow[];
      const events: PayswapAdapterConsentEventRecord[] = [];
      for (const row of rows) {
        const consent = rowToConsent(row);
        if (consent === null) return TAMPERED;
        events.push(Object.freeze({ seq: row.seq, consent }));
      }
      return { status: "ok", events };
    },
  };
}
