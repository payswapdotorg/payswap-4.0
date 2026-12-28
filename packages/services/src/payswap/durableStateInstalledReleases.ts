/**
 * PaySwap P8.3（2026-12-27）—— 已安装 release 事件流的 durable 持久化面（0009 迁移）。
 *
 * 法则（normative；全文 = shared CONTRACT「P8.3 —— installed releases」）：
 * - **INSERT-only**：无 UPDATE/DELETE 面；旧行永不改写。
 * - **写入先校验后事务**：拒绝零副作用。携带策略的事件（install / policy-revoked）必带
 *   policy revision、策略摘要与 bundle 字节；其余事件不得携带。bundle 摘要由本模块计算
 *   （调用方不供）。
 * - **读取逐行校验** `sha256(bundle) === bundle_digest`，列间一致性同样校验：任一行不符 =
 *   全读拒绝 `release_store_tampered`（绝不部分返回）。读面返回新建拷贝。
 * - IO 全注入；库关闭沿用 store 的 assertOpen 纪律（抛错）。本模块不裁决生命周期
 *   （那是 installedReleaseStore.ts 的事），只保证记下的与读出的一致。
 */

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PAYSWAP_RELEASE_BUNDLE_LIMITS,
  parsePayswapExtensionReleaseRef,
  parsePayswapProviderId,
  payswapIsoTimestampSchema,
  type PayswapExtensionReleaseRef,
} from "@zcode/shared/payswap";

export interface PayswapDurableInstalledReleaseFacesDependencies {
  readonly db: DatabaseSync;
  readonly transaction: <T>(fn: () => T) => T;
  readonly assertOpen: () => void;
}

/** 事件闭集（规范「Events and states」）。 */
export const PAYSWAP_RELEASE_EVENT_KINDS = [
  "install",
  "pause",
  "resume",
  "revoke",
  "remove",
  "policy-revoked",
] as const;
export type PayswapReleaseEventKind = (typeof PAYSWAP_RELEASE_EVENT_KINDS)[number];
const EVENT_KINDS: ReadonlySet<string> = new Set(PAYSWAP_RELEASE_EVENT_KINDS);
/** 携带策略的两个事件：必带 revision / 策略摘要 / bundle。 */
const POLICY_EVENTS: ReadonlySet<string> = new Set(["install", "policy-revoked"]);
const POLICY_COLUMNS: readonly string[] = ["policyRevision", "policyDigest", "releaseRef", "bundle"];

const DIGEST = /^[0-9a-f]{64}$/;

export interface PayswapReleaseEventRecord {
  readonly seq: number;
  readonly providerId: string;
  readonly event: PayswapReleaseEventKind;
  readonly at: string;
  readonly policyRevision: number | null;
  readonly policyDigest: string | null;
  /** install 行的 release 身份；其余事件为 null。 */
  readonly releaseRef: PayswapExtensionReleaseRef | null;
  /** 携带策略的事件的精确 bundle 字节（新建拷贝）；其余事件为 null。 */
  readonly bundle: Uint8Array | null;
}

export type PayswapReleaseEventAppendResult =
  | { readonly status: "recorded"; readonly seq: number }
  | { readonly status: "refused"; readonly code: "release_event_input_invalid" };

export type PayswapReleaseEventListResult =
  | { readonly status: "ok"; readonly events: readonly PayswapReleaseEventRecord[] }
  | { readonly status: "refused"; readonly code: "release_store_tampered" };

export type PayswapReleaseProviderListResult = { readonly status: "ok"; readonly providerIds: readonly string[] };

export interface PayswapDurableInstalledReleaseFaces {
  readonly appendReleaseEvent: (input: unknown) => PayswapReleaseEventAppendResult;
  readonly listReleaseEvents: (providerId: string) => PayswapReleaseEventListResult;
  /** 有过事件的全部 provider（去重、升序）—— 重启后宿主据此找到要恢复的对象。 */
  readonly listReleaseProviders: () => PayswapReleaseProviderListResult;
}

interface ValidatedEvent {
  readonly providerId: string;
  readonly event: PayswapReleaseEventKind;
  readonly at: string;
  readonly policyRevision: number | null;
  readonly policyDigest: string | null;
  readonly releaseRef: PayswapExtensionReleaseRef | null;
  readonly bundle: Uint8Array | null;
}

const REFUSED: PayswapReleaseEventAppendResult = Object.freeze({
  status: "refused",
  code: "release_event_input_invalid",
});

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 一次写入请求的全部形状法则；任何不合 = null（fail-closed，绝不静默修补）。 */
function validateEvent(input: unknown): ValidatedEvent | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const identity = parsePayswapProviderId(record.providerId);
  // 只有命名空间 provider 才有 release；内置三家不经此表。
  if (identity === null || identity.kind !== "extension") return null;
  const event = record.event;
  if (typeof event !== "string" || !EVENT_KINDS.has(event)) return null;
  const at = record.at;
  if (typeof at !== "string" || !payswapIsoTimestampSchema.safeParse(at).success) return null;
  const kind = event as PayswapReleaseEventKind;
  if (!POLICY_EVENTS.has(kind)) {
    // 不携带策略的事件不得夹带任何策略列（一个 pause 行里没有 revision 可言）。
    if (POLICY_COLUMNS.some((column) => record[column] !== undefined && record[column] !== null)) {
      return null;
    }
    return {
      providerId: identity.providerId,
      event: kind,
      at,
      policyRevision: null,
      policyDigest: null,
      releaseRef: null,
      bundle: null,
    };
  }
  const policyRevision = record.policyRevision;
  if (!Number.isSafeInteger(policyRevision) || (policyRevision as number) < 1) return null;
  const policyDigest = record.policyDigest;
  if (typeof policyDigest !== "string" || !DIGEST.test(policyDigest)) return null;
  const bundle = record.bundle;
  if (
    !(bundle instanceof Uint8Array) ||
    bundle.length === 0 ||
    bundle.length > PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBundleBytes
  ) {
    return null;
  }
  if (kind === "install") {
    const releaseRef = parsePayswapExtensionReleaseRef(record.releaseRef);
    if (
      releaseRef === null ||
      releaseRef.providerId !== identity.providerId ||
      releaseRef.policyRevision !== policyRevision
    ) {
      return null;
    }
    return { providerId: identity.providerId, event: kind, at, policyRevision: policyRevision as number, policyDigest, releaseRef, bundle };
  }
  // policy-revoked：携带 bundle 与策略摘要，但没有 release 身份可言。
  if (record.releaseRef !== undefined && record.releaseRef !== null) return null;
  return { providerId: identity.providerId, event: kind, at, policyRevision: policyRevision as number, policyDigest, releaseRef: null, bundle };
}

export function createPayswapDurableInstalledReleaseFaces(
  dependencies: PayswapDurableInstalledReleaseFacesDependencies,
): PayswapDurableInstalledReleaseFaces {
  const { db, transaction, assertOpen } = dependencies;

  const insert = db.prepare(
    "INSERT INTO payswap_release_events (provider_id, event, at, policy_revision, policy_digest, release_json, bundle, bundle_digest)"
      + " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const selectByProvider = db.prepare(
    "SELECT seq, provider_id, event, at, policy_revision, policy_digest, release_json, bundle, bundle_digest"
      + " FROM payswap_release_events WHERE provider_id = ? ORDER BY seq ASC",
  );
  const selectProviders = db.prepare(
    "SELECT DISTINCT provider_id FROM payswap_release_events ORDER BY provider_id ASC",
  );

  const TAMPERED: PayswapReleaseEventListResult = Object.freeze({
    status: "refused",
    code: "release_store_tampered",
  });

  interface EventRow {
    readonly seq: number;
    readonly provider_id: string;
    readonly event: string;
    readonly at: string;
    readonly policy_revision: number | null;
    readonly policy_digest: string | null;
    readonly release_json: string | null;
    readonly bundle: Uint8Array | null;
    readonly bundle_digest: string | null;
  }

  /** 一行 → 记录；任何列间不一致或摘要不符 = null（调用方据此全读拒绝）。 */
  function rowToEvent(row: EventRow): PayswapReleaseEventRecord | null {
    if (!EVENT_KINDS.has(row.event)) return null;
    const carriesPolicy = POLICY_EVENTS.has(row.event);
    if (!carriesPolicy) {
      if (
        row.policy_revision !== null ||
        row.policy_digest !== null ||
        row.release_json !== null ||
        row.bundle !== null ||
        row.bundle_digest !== null
      ) {
        return null;
      }
      return Object.freeze({
        seq: row.seq,
        providerId: row.provider_id,
        event: row.event as PayswapReleaseEventKind,
        at: row.at,
        policyRevision: null,
        policyDigest: null,
        releaseRef: null,
        bundle: null,
      });
    }
    if (
      row.policy_revision === null ||
      row.policy_digest === null ||
      row.bundle === null ||
      row.bundle_digest === null ||
      !DIGEST.test(row.policy_digest) ||
      row.policy_revision < 1
    ) {
      return null;
    }
    // 读面返回新建拷贝：调用方改不到库里的字节。
    const bundle = new Uint8Array(row.bundle);
    if (sha256Hex(bundle) !== row.bundle_digest) return null;
    let releaseRef: PayswapExtensionReleaseRef | null = null;
    if (row.event === "install") {
      let parsed: unknown = null;
      try {
        parsed = row.release_json === null ? null : JSON.parse(row.release_json);
      } catch {
        return null;
      }
      releaseRef = parsePayswapExtensionReleaseRef(parsed);
      if (releaseRef === null || releaseRef.providerId !== row.provider_id) return null;
    } else if (row.release_json !== null) {
      return null;
    }
    return Object.freeze({
      seq: row.seq,
      providerId: row.provider_id,
      event: row.event as PayswapReleaseEventKind,
      at: row.at,
      policyRevision: row.policy_revision,
      policyDigest: row.policy_digest,
      releaseRef,
      bundle,
    });
  }

  return {
    appendReleaseEvent(input: unknown): PayswapReleaseEventAppendResult {
      assertOpen();
      const validated = validateEvent(input);
      if (validated === null) return REFUSED;
      return transaction(() => {
        const result = insert.run(
          validated.providerId,
          validated.event,
          validated.at,
          validated.policyRevision,
          validated.policyDigest,
          validated.releaseRef === null ? null : JSON.stringify(validated.releaseRef),
          validated.bundle,
          validated.bundle === null ? null : sha256Hex(validated.bundle),
        );
        return { status: "recorded", seq: Number(result.lastInsertRowid) };
      });
    },
    listReleaseEvents(providerId: string): PayswapReleaseEventListResult {
      assertOpen();
      const rows = selectByProvider.all(providerId) as unknown as EventRow[];
      const events: PayswapReleaseEventRecord[] = [];
      for (const row of rows) {
        const event = rowToEvent(row);
        if (event === null) return TAMPERED;
        events.push(event);
      }
      return { status: "ok", events };
    },
    listReleaseProviders(): PayswapReleaseProviderListResult {
      assertOpen();
      const rows = selectProviders.all() as { readonly provider_id: string }[];
      return { status: "ok", providerIds: rows.map((row) => row.provider_id) };
    },
  };
}
