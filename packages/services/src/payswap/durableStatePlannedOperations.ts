/**
 * PaySwap P8 handoff §2C —— 计划操作/派发事实/关闭墓碑/操作租约的持久化面
 * （GREEN 实现；与 durableStateRecipient/ProtectedData 同一 face 模式）。
 *
 * 法则（normative）：
 * - **重启存活**：已批准规划与派发收悉的 provider 对象引用落库 —— 重启后腿端口
 *   仍能取回规划（`plan_missing_for_leg` 不再是重启的宿命），读回桥仍能定位对象
 *   （P8 §2A 的 durable 事实源）。
 * - **INSERT-only**：四表无 UPDATE/DELETE 面；全部读取返回新建拷贝。规划不删除
 *   —— 关闭用墓碑表（closeout），lookup 对已关闭键返回 null（append-only 纪律）。
 * - **同键法则**：同键同指纹的重声明 = 幂等（崩溃后重复 put 合法）；同键异指纹
 *   = `plan_replayed` typed 拒绝（与 decidePayswapRecovery 同一条重放法则）。
 *   载荷摘要（SHA-256 over plan_json）在读取面复核 —— 落库字节被绕过 append 面
 *   改写 = `PayswapPlannedOperationTamperedError`（fail-closed，绝不静默回放篡改
 *   后的规划）。
 * - **派发事实只增不改**：首次收悉的完整 providerRef 保留（后续同键收悉忽略）
 *   —— 读回定位永不漂移到第二次响应上。
 * - **租约 journal**：claim/release/reclaim 全部是追加行；持有状态 = 每 key 最后
 *   一行的投影。陈旧租约（TTL 由 caller 供）可被重新占用 —— 跨进程互斥与崩溃
 *   恢复都在 durable 半成立；指纹复核归恢复决策层（decidePayswapRecovery）。
 * - **IO 全注入**（时间由 caller 供）—— 纯确定性输出；校验先于事务（fail-closed
 *   零副作用）。
 */

import { DatabaseSync } from "node:sqlite";
import {
  isPayswapInstallationBarrier,
  parsePayswapExtensionReleaseRef,
  parsePayswapProviderId,
} from "@zcode/shared/payswap";
import type { PayswapProviderObjectRef, PayswapProviderSubmission } from "@zcode/shared/payswap";
import type { PayswapOperationReservationPort } from "@zcode/shared/payswap";
import { sha256Hex } from "./durableStateEvidence.js";
import type { PayswapDispatchOutcomeRecord } from "./execution/p8ProviderLegPort.js";

// ---------------------------------------------------------------------------
// 输入 / 记录 / 结局类型（wire 面单一事实源 —— 全部经 handle 面消费）
// ---------------------------------------------------------------------------

export interface PayswapDurablePlannedOperationDeclarationInput {
  readonly submission: PayswapProviderSubmission;
  /** decidePayswapRecovery 的重放锚（同键异指纹 = 重放拒绝）。 */
  readonly fingerprint: string;
  readonly declaredAt: string;
}

export type PayswapDurablePlannedOperationDeclarationResult =
  | { readonly status: "declared" }
  | { readonly status: "refused"; readonly code: "plan_input_invalid" | "plan_replayed" };

export interface PayswapDurablePlannedOperationRecord {
  readonly idempotencyKey: string;
  readonly submission: PayswapProviderSubmission;
  readonly fingerprint: string;
  readonly declaredAt: string;
}

export interface PayswapDurablePlannedDispatchInput extends PayswapDispatchOutcomeRecord {
  readonly idempotencyKey: string;
}

export type PayswapDurablePlannedDispatchResult =
  | { readonly status: "recorded" }
  | { readonly status: "refused"; readonly code: "dispatch_input_invalid" | "plan_unknown" };

export interface PayswapDurablePlannedDispatchRecord extends PayswapDispatchOutcomeRecord {
  readonly idempotencyKey: string;
  readonly seq: number;
}

export interface PayswapDurablePlannedCloseoutInput {
  readonly idempotencyKey: string;
  readonly closedAt: string;
}

export type PayswapDurablePlannedCloseoutResult =
  | { readonly status: "closed" }
  | { readonly status: "refused"; readonly code: "closeout_input_invalid" };

/** 落库规划载荷被绕过 append 面改写（摘要失配）= fail-closed typed 错误。 */
export class PayswapPlannedOperationTamperedError extends Error {
  readonly code = "plan_state_tampered" as const;

  constructor(idempotencyKey: string) {
    super(`PaySwap planned operation payload for ${idempotencyKey} failed digest verification`);
    this.name = "PayswapPlannedOperationTamperedError";
  }
}

/** 依赖注入面（与 recipient/protected-data faces 同款：db/事务/开闭断言）。 */
export interface PayswapDurablePlannedOperationFacesDependencies {
  readonly db: DatabaseSync;
  /** 库级写事务（durableState.ts 持有 —— busy_timeout 管跨连接争用）。 */
  readonly transaction: <T>(work: () => T) => T;
  readonly assertOpen: () => void;
}

export interface PayswapDurablePlannedOperationFaces {
  readonly declarePlannedOperation: (
    input: PayswapDurablePlannedOperationDeclarationInput,
  ) => PayswapDurablePlannedOperationDeclarationResult;
  /** 已关闭（墓碑）= null；摘要失配 = throw（fail-closed，绝不回放篡改载荷）。 */
  readonly lookupPlannedOperation: (idempotencyKey: string) => PayswapDurablePlannedOperationRecord | null;
  readonly recordPlannedDispatch: (input: PayswapDurablePlannedDispatchInput) => PayswapDurablePlannedDispatchResult;
  readonly latestPlannedDispatch: (idempotencyKey: string) => PayswapDurablePlannedDispatchRecord | null;
  readonly closePlannedOperation: (input: PayswapDurablePlannedCloseoutInput) => PayswapDurablePlannedCloseoutResult;
  readonly countLivePlannedOperations: () => number;
}

/** 输入校验（fail-closed，零副作用 —— 校验先于任何事务）。 */
function validateSubmission(value: unknown): PayswapProviderSubmission | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const stringFields = [
    "contractVersion",
    "operation",
    "provider",
    "environment",
    "idempotencyKey",
    "connectedAccountId",
    "providerAccountId",
    "principalId",
    // J-FIX-20（handoff 2026-12-17 §2）：durable 属主证据必填 —— 缺 workspaceId 的规划
    // 自本修复起不再落库（执行状态投影据此圈定属主；缺席 = 不可见）。
    "workspaceId",
    "legId",
    "operationId",
    "authorizationId",
  ] as const;
  for (const field of stringFields) {
    if (typeof record[field] !== "string" || (record[field] as string).length === 0) return null;
  }
  // P8.3：已安装 provider 的规划必带 release —— 形状合规且与 provider 同 id（它批准时所依
  // 的那一个）；内置三家的规划不得带。落库前在这里判一次，腿端口在派发前再判一次。
  const identity = parsePayswapProviderId(record.provider);
  if (record.receiptOwner !== undefined && (record.operation !== "collections.create" ||
      typeof record.receiptOwner !== "string" || !/^[a-f0-9]{64}$/.test(record.receiptOwner))) return null;
  if (record.merchantReference !== undefined && (
      record.operation !== "collections.create" || typeof record.merchantReference !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(record.merchantReference))) return null;
  if (record.payerContactRef !== undefined && (
      record.operation !== "collections.create" || typeof record.payerContactRef !== "string" ||
      record.payerContactRef.trim().length === 0 || record.payerContactRef.length > 254)) return null;
  if (identity === null) return null;
  if (identity.kind === "extension") {
    const release = parsePayswapExtensionReleaseRef(record.release);
    if (release === null || release.providerId !== record.provider) return null;
  } else if (record.release !== undefined) {
    return null;
  }
  // P8.3：安装屏障 —— 同一字节包移除后再装是另一次安装。规划只在批准前发生过移除/撤销时
  // 携带它（正的安全整数），且只有已安装 provider 的规划可以携带；内置三家的规划不得带。
  // 落库前在这里判一次；腿端口与 adapter 在派发前再判一次。
  if (record.consentBarrier !== undefined) {
    if (identity.kind !== "extension" || !isPayswapInstallationBarrier(record.consentBarrier)) return null;
  }
  if (typeof record.attempt !== "number" || !Number.isInteger(record.attempt) || record.attempt <= 0) {
    return null;
  }
  const route = record.route;
  if (typeof route !== "object" || route === null) return null;
  const routeRecord = route as Record<string, unknown>;
  for (const field of ["intentId", "routeId", "legId"] as const) {
    if (typeof routeRecord[field] !== "string" || (routeRecord[field] as string).length === 0) return null;
  }
  if (typeof routeRecord.intentRevision !== "number" || !Number.isInteger(routeRecord.intentRevision)) {
    return null;
  }
  // amount / beneficiary / object / captureMethod 的深形状由提交前 authority 保证；
  // 持久半只要求可 JSON 化（载荷完整性由 digest 复核承担）。
  return value as PayswapProviderSubmission;
}

export function createPayswapDurablePlannedOperationFaces(
  dependencies: PayswapDurablePlannedOperationFacesDependencies,
): PayswapDurablePlannedOperationFaces {
  const { db, transaction, assertOpen } = dependencies;

  const selectPlan = db.prepare(
    "SELECT plan_json, plan_digest, fingerprint, declared_at FROM payswap_planned_operations"
      + " WHERE idempotency_key = ? LIMIT 1",
  );
  const selectCloseout = db.prepare(
    "SELECT 1 FROM payswap_operation_closeout WHERE idempotency_key = ? LIMIT 1",
  );
  const selectLatestDispatch = db.prepare(
    "SELECT seq, provider_kind, provider_object_id, provider_status, acknowledged_at"
      + " FROM payswap_operation_dispatch WHERE idempotency_key = ?"
      + " ORDER BY seq DESC LIMIT 1",
  );

  /** 摘要在读取面复核（落库字节 vs append 面记录的 digest）。 */
  function readPlanRow(idempotencyKey: string): PayswapDurablePlannedOperationRecord | null {
    const row = selectPlan.get(idempotencyKey) as
      | { plan_json: string; plan_digest: string; fingerprint: string; declared_at: string }
      | undefined;
    if (row === undefined) return null;
    if (sha256Hex(row.plan_json) !== row.plan_digest) {
      throw new PayswapPlannedOperationTamperedError(idempotencyKey);
    }
    const submission = JSON.parse(row.plan_json) as PayswapProviderSubmission;
    return {
      idempotencyKey,
      submission,
      fingerprint: row.fingerprint,
      declaredAt: row.declared_at,
    };
  }

  return {
    declarePlannedOperation: (input) => {
      assertOpen();
      if (typeof input !== "object" || input === null) {
        return { status: "refused", code: "plan_input_invalid" };
      }
      const { fingerprint, declaredAt } = input as unknown as Record<string, unknown>;
      if (typeof fingerprint !== "string" || fingerprint === "") {
        return { status: "refused", code: "plan_input_invalid" };
      }
      if (typeof declaredAt !== "string" || declaredAt === "") {
        return { status: "refused", code: "plan_input_invalid" };
      }
      const submission = validateSubmission((input as unknown as Record<string, unknown>).submission);
      if (submission === null) {
        return { status: "refused", code: "plan_input_invalid" };
      }
      const key = submission.idempotencyKey;
      return transaction(() => {
        // 已关闭的键 = 终局已入册：同一幂等身份不再接受新规划（先于幂等分支 ——
        // 关闭压倒指纹一致）。
        const closed = selectCloseout.get(key);
        if (closed !== undefined) {
          return { status: "refused", code: "plan_replayed" } as const;
        }
        const existing = selectPlan.get(key) as
          | { plan_digest: string; fingerprint: string }
          | undefined;
        if (existing !== undefined) {
          // 同键异指纹 = 重放（decidePayswapRecovery 同一条法则的持久半）；
          // 同键同指纹 = 幂等重声明（崩溃后重复 put 合法，零新事实）。
          if (existing.fingerprint !== fingerprint) {
            return { status: "refused", code: "plan_replayed" } as const;
          }
          return { status: "declared" } as const;
        }
        const planJson = JSON.stringify(submission);
        db.prepare(
          "INSERT INTO payswap_planned_operations"
            + " (idempotency_key, provider, operation, leg_id, operation_id, authorization_id,"
            + " plan_json, plan_digest, fingerprint, declared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          key,
          submission.provider,
          submission.operation,
          submission.legId,
          submission.operationId,
          submission.authorizationId,
          planJson,
          sha256Hex(planJson),
          fingerprint,
          declaredAt,
        );
        return { status: "declared" } as const;
      });
    },

    lookupPlannedOperation: (idempotencyKey) => {
      assertOpen();
      if (typeof idempotencyKey !== "string" || idempotencyKey === "") {
        throw new PayswapPlannedOperationTamperedError(String(idempotencyKey));
      }
      const record = readPlanRow(idempotencyKey);
      if (record === null) return null;
      // 墓碑在场 = 终局已入册：对上层表现为"无规划"（与内存 forget 语义一致）。
      const closed = selectCloseout.get(idempotencyKey);
      return closed === undefined ? record : null;
    },

    recordPlannedDispatch: (input) => {
      assertOpen();
      if (typeof input !== "object" || input === null) {
        return { status: "refused", code: "dispatch_input_invalid" };
      }
      const { idempotencyKey, providerRef, providerStatus, acknowledgedAt } =
        input as unknown as Record<string, unknown>;
      if (typeof idempotencyKey !== "string" || idempotencyKey === "") {
        return { status: "refused", code: "dispatch_input_invalid" };
      }
      if (
        typeof providerRef !== "object" ||
        providerRef === null ||
        typeof (providerRef as Record<string, unknown>).canonicalKind !== "string" ||
        typeof (providerRef as Record<string, unknown>).providerObjectId !== "string" ||
        ((providerRef as Record<string, unknown>).providerObjectId as string).length === 0
      ) {
        return { status: "refused", code: "dispatch_input_invalid" };
      }
      if (typeof providerStatus !== "string" || typeof acknowledgedAt !== "string" || acknowledgedAt === "") {
        return { status: "refused", code: "dispatch_input_invalid" };
      }
      const objectRef = providerRef as PayswapProviderObjectRef;
      return transaction(() => {
        const plan = selectPlan.get(idempotencyKey);
        if (plan === undefined) {
          return { status: "refused", code: "plan_unknown" } as const;
        }
        // 幂等收悉：同键重复收悉忽略（首见事实保留 —— 读回定位永不漂移）。
        const latest = selectLatestDispatch.get(idempotencyKey) as { seq: number } | undefined;
        if (latest !== undefined) {
          return { status: "recorded" } as const;
        }
        db.prepare(
          "INSERT INTO payswap_operation_dispatch"
            + " (idempotency_key, seq, provider_kind, provider_object_id, provider_status, acknowledged_at)"
            + " VALUES (?, 1, ?, ?, ?, ?)",
        ).run(idempotencyKey, objectRef.canonicalKind, objectRef.providerObjectId, providerStatus, acknowledgedAt);
        return { status: "recorded" } as const;
      });
    },

    latestPlannedDispatch: (idempotencyKey) => {
      assertOpen();
      if (typeof idempotencyKey !== "string" || idempotencyKey === "") return null;
      const row = selectLatestDispatch.get(idempotencyKey) as
        | { seq: number; provider_kind: string; provider_object_id: string; provider_status: string; acknowledged_at: string }
        | undefined;
      if (row === undefined) return null;
      // 拷贝语义：逐行新建对象（外部变异永不泄漏进库）。
      return {
        idempotencyKey,
        seq: row.seq,
        providerRef: { canonicalKind: row.provider_kind as PayswapProviderObjectRef["canonicalKind"], providerObjectId: row.provider_object_id },
        providerStatus: row.provider_status,
        acknowledgedAt: row.acknowledged_at,
      };
    },

    closePlannedOperation: (input) => {
      assertOpen();
      if (typeof input !== "object" || input === null) {
        return { status: "refused", code: "closeout_input_invalid" };
      }
      const { idempotencyKey, closedAt } = input as unknown as Record<string, unknown>;
      if (
        typeof idempotencyKey !== "string" ||
        idempotencyKey === "" ||
        typeof closedAt !== "string" ||
        closedAt === ""
      ) {
        return { status: "refused", code: "closeout_input_invalid" };
      }
      return transaction(() => {
        // 幂等墓碑：重复关闭零新事实；从未规划的键拒绝（无中生有的关闭不可表示）。
        const plan = selectPlan.get(idempotencyKey);
        if (plan === undefined) {
          return { status: "refused", code: "closeout_input_invalid" } as const;
        }
        const closed = selectCloseout.get(idempotencyKey);
        if (closed === undefined) {
          db.prepare("INSERT INTO payswap_operation_closeout (idempotency_key, closed_at) VALUES (?, ?)").run(
            idempotencyKey,
            closedAt,
          );
        }
        return { status: "closed" } as const;
      });
    },

    countLivePlannedOperations: () => {
      assertOpen();
      const row = db
        .prepare(
          "SELECT COUNT(*) AS live FROM payswap_planned_operations p"
            + " WHERE NOT EXISTS (SELECT 1 FROM payswap_operation_closeout c WHERE c.idempotency_key = p.idempotency_key)",
        )
        .get() as { live: number };
      return row.live;
    },
  };
}

// ---------------------------------------------------------------------------
// 操作租约（PayswapOperationReservationPort 的 durable 实现）
// ---------------------------------------------------------------------------

export interface PayswapDurableReservationDependencies
  extends PayswapDurablePlannedOperationFacesDependencies {
  /** 陈旧租约阈值（毫秒）：超过即视为持有者崩溃，可被同键重新占用。 */
  readonly ttlMs: number;
}

/**
 * durable 租约：journal 追加行（claim/release/reclaim），持有状态 = 每 key 最后一行。
 * 并发互斥在库级事务内成立（BEGIN IMMEDIATE 串行化写者）；跨实例经同一 DB 文件共享。
 * 指纹复核归恢复决策层（decidePayswapRecovery —— 租约只管互斥与陈旧回收）。
 */
export function createPayswapDurableOperationReservations(
  dependencies: PayswapDurableReservationDependencies,
): PayswapOperationReservationPort {
  const { db, transaction, assertOpen, ttlMs } = dependencies;

  const selectLast = db.prepare(
    "SELECT owner, fingerprint, action, at_ms FROM payswap_operation_reservations"
      + " WHERE idempotency_key = ? ORDER BY seq DESC LIMIT 1",
  );
  const insertRow = db.prepare(
    "INSERT INTO payswap_operation_reservations (idempotency_key, owner, fingerprint, action, at_ms)"
      + " VALUES (?, ?, ?, ?, ?)",
  );
  const selectRows = db.prepare(
    "SELECT idempotency_key, action, at_ms FROM payswap_operation_reservations ORDER BY seq ASC",
  );

  return {
    claim({ idempotencyKey, fingerprint, at }) {
      assertOpen();
      if (typeof idempotencyKey !== "string" || idempotencyKey === "" || typeof fingerprint !== "string") {
        throw new Error("PaySwap durable reservation claim requires a key and fingerprint");
      }
      return transaction(() => {
        const last = selectLast.get(idempotencyKey) as
          | { action: string; at_ms: number; fingerprint: string }
          | undefined;
        if (last !== undefined && last.action !== "release") {
          if (at - last.at_ms < ttlMs) {
            return { status: "held", since: last.at_ms } as const;
          }
          if (last.fingerprint !== fingerprint) {
            // J-FIX-14（handoff 2026-12-15 §7）：**租约过期本身不授权不同效应的
            // 竞争占用** —— 陈旧租约的持有者崩溃了，但未决的金融效应仍受保护；
            // 同指纹（同一计划效应）的恢复重问才可重新占用（下一分支）。
            return { status: "held", since: last.at_ms } as const;
          }
          // 陈旧租约 = 持有者崩溃（或超时未释放）；同指纹（同一计划效应）恢复重问
          // 重新占用。
          insertRow.run(idempotencyKey, "durable", fingerprint, "reclaim", at);
          return { status: "reclaimed_stale", previousSince: last.at_ms } as const;
        }
        insertRow.run(idempotencyKey, "durable", fingerprint, "claim", at);
        return { status: "claimed" } as const;
      });
    },

    release(idempotencyKey) {
      assertOpen();
      if (typeof idempotencyKey !== "string" || idempotencyKey === "") return;
      transaction(() => {
        const last = selectLast.get(idempotencyKey) as { action: string } | undefined;
        if (last === undefined || last.action === "release") return null;
        insertRow.run(idempotencyKey, "durable", "", "release", Date.now());
        return null;
      });
    },

    holdings() {
      assertOpen();
      const held = new Map<string, number>();
      for (const row of selectRows.all() as unknown as ReadonlyArray<{
        idempotency_key: string;
        action: string;
        at_ms: number;
      }>) {
        if (row.action === "release") held.delete(row.idempotency_key);
        else held.set(row.idempotency_key, row.at_ms);
      }
      return held;
    },
  };
}

/** 组装：把 durable faces 适配成腿端口/读回桥消费的 `PayswapPlannedOperationStore`。 */
export interface PayswapDurablePlannedOperationStoreAdapterDependencies {
  readonly faces: PayswapDurablePlannedOperationFaces;
  readonly now: () => string;
}

/** 适配 put/lookup/forget 语义（异常面与内存参考实现一致：拒绝 = throw）。 */
export function createPayswapDurablePlannedOperationStoreAdapter(
  dependencies: PayswapDurablePlannedOperationStoreAdapterDependencies,
): import("./execution/p8ProviderLegPort.js").PayswapPlannedOperationStore {
  const { faces, now } = dependencies;
  return {
    put(submission) {
      const verdict = faces.declarePlannedOperation({
        submission,
        fingerprint: planDigestOf(submission),
        declaredAt: now(),
      });
      if (verdict.status === "refused") {
        throw new Error(`p8_planned_operation:${verdict.code}:${submission.idempotencyKey}`);
      }
    },
    lookup(idempotencyKey) {
      const record = faces.lookupPlannedOperation(idempotencyKey);
      return record === null ? null : record.submission;
    },
    recordDispatch(idempotencyKey, outcome) {
      const verdict = faces.recordPlannedDispatch({ idempotencyKey, ...outcome });
      if (verdict.status === "refused") {
        throw new Error(`p8_planned_dispatch:${verdict.code}:${idempotencyKey}`);
      }
    },
    dispatch(idempotencyKey) {
      const record = faces.latestPlannedDispatch(idempotencyKey);
      if (record === null) return null;
      return {
        providerRef: record.providerRef,
        providerStatus: record.providerStatus,
        acknowledgedAt: record.acknowledgedAt,
      };
    },
    forget(idempotencyKey) {
      const verdict = faces.closePlannedOperation({ idempotencyKey, closedAt: now() });
      if (verdict.status === "refused") {
        // 未登记即无操作（与内存 forget 语义一致）—— 静默幂等。
        return;
      }
    },
    size() {
      return faces.countLivePlannedOperations();
    },
  };
}

/** 适配层缺省指纹：载荷摘要（同键异载荷 = 重放；同键同载荷 = 幂等）。 */
export function planDigestOf(submission: PayswapProviderSubmission): string {
  return sha256Hex(JSON.stringify(submission));
}
