/**
 * PaySwap P8 wave J **J-FIX-19/§2**（handoff 2026-12-16）—— customer 动作的
 * **durable 持久化半**（customer-next-action.ts 头注四半分工中的 host 持久化半）。
 *
 * 法则（normative）：
 * - **锚定**：按 `operationRef.idempotencyKey` 锚定（契约法则原样）—— 同键重问派生
 *   新行（INSERT-only，无 UPDATE/DELETE 面）；旧行永不改写；`actionId` 唯一定位。
 * - **payload 已 validate**：入表的是 `validatePayswapCustomerNextAction` 通过后的
 *   closed record（零凭据 —— URL 三面 + 操作绑定）；本模块不重复校验（单一校验点
 *   在 shared validate 半），只做形状守门（fail-closed 拒非对象）。
 * - **重启可恢复**：读面按幂等键列出（created_at 升序 —— 最新一行 = 现行动作；
 *   wire 面/控制面消费同一投影）。
 * - IO 全注入（时间由 caller 供）—— 校验先于事务（fail-closed 零副作用）。
 * - **发起任务**（2026-12-27）：发起该请求的任务 id 存在并立的
 *   `payswap_customer_action_origins`（0008 迁移，同一事务入册）—— closed record 不变；
 *   只存任务 id，不存对话内容。旧行 / 来源未知 = null。
 */

import { DatabaseSync } from "node:sqlite";
import type { PayswapCustomerNextAction } from "@zcode/shared/payswap";

export interface PayswapDurableCustomerActionFacesDependencies {
  readonly db: DatabaseSync;
  readonly transaction: <T>(fn: () => T) => T;
  readonly assertOpen: () => void;
}

/** 任务 id 的形状上限（宿主的任务标识；超长 = 非法输入，fail-closed）。 */
const ISSUING_SESSION_ID_MAX_LENGTH = 128;

/** 入表输入 = validate 过的 closed record（zero-credential wire 原样）+ 可选的发起任务。 */
export interface PayswapCustomerActionPutInput {
  readonly action: PayswapCustomerNextAction;
  readonly createdAt: string;
  /** 发起该请求的任务 id（宿主在请求发卡时记下、动作入册时写入）；缺席 = 未知。 */
  readonly issuingSessionId?: string;
}

export type PayswapCustomerActionPutResult =
  | { readonly status: "recorded"; readonly actionId: string }
  | { readonly status: "refused"; readonly code: "customer_action_input_invalid" };

/** 读面投影：按幂等键的全部动作行（created_at 升序；新建拷贝）。 */
export interface PayswapCustomerActionRecord {
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly action: PayswapCustomerNextAction;
  /** 发起该请求的任务；本变更之前入册的动作、或入册时来源未知 = null。 */
  readonly issuingSessionId: string | null;
}

export interface PayswapDurableCustomerActionFaces {
  readonly putCustomerAction: (input: unknown) => PayswapCustomerActionPutResult;
  readonly listCustomerActions: (idempotencyKey: string) => readonly PayswapCustomerActionRecord[];
  readonly lookupCustomerAction: (actionId: string) => PayswapCustomerActionRecord | null;
}

export function createPayswapDurableCustomerActionFaces(
  dependencies: PayswapDurableCustomerActionFacesDependencies,
): PayswapDurableCustomerActionFaces {
  const { db, transaction, assertOpen } = dependencies;

  const insertAction = db.prepare(
    "INSERT INTO payswap_customer_actions (idempotency_key, action_id, action_json, created_at)"
      + " VALUES (?, ?, ?, ?)",
  );
  const selectByKey = db.prepare(
    "SELECT idempotency_key, action_id, action_json, created_at FROM payswap_customer_actions"
      + " WHERE idempotency_key = ? ORDER BY created_at ASC, action_id ASC",
  );
  const selectByActionId = db.prepare(
    "SELECT idempotency_key, action_id, action_json, created_at FROM payswap_customer_actions"
      + " WHERE action_id = ? LIMIT 1",
  );
  const insertOrigin = db.prepare(
    "INSERT INTO payswap_customer_action_origins (idempotency_key, action_id, session_id, created_at)"
      + " VALUES (?, ?, ?, ?)",
  );
  const selectOrigin = db.prepare(
    "SELECT session_id FROM payswap_customer_action_origins WHERE idempotency_key = ? AND action_id = ? LIMIT 1",
  );

  function putCustomerAction(input: unknown): PayswapCustomerActionPutResult {
    assertOpen();
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "customer_action_input_invalid" };
    }
    const record = input as { action?: unknown; createdAt?: unknown; issuingSessionId?: unknown };
    const action = record.action;
    const createdAt = record.createdAt;
    if (
      typeof action !== "object" ||
      action === null ||
      typeof createdAt !== "string" ||
      createdAt.length === 0
    ) {
      return { status: "refused", code: "customer_action_input_invalid" };
    }
    const candidate = action as PayswapCustomerNextAction;
    if (
      typeof candidate.actionId !== "string" ||
      candidate.actionId.length === 0 ||
      candidate.operationRef?.idempotencyKey === undefined ||
      typeof candidate.operationRef.idempotencyKey !== "string" ||
      candidate.operationRef.idempotencyKey.length < 16
    ) {
      return { status: "refused", code: "customer_action_input_invalid" };
    }
    // 发起任务可缺席（= 未知）；在场则必须是形状合法的任务 id（fail-closed，绝不静默改写）。
    const issuingSessionId = record.issuingSessionId;
    if (
      issuingSessionId !== undefined &&
      (typeof issuingSessionId !== "string" || issuingSessionId.length === 0 ||
        issuingSessionId.length > ISSUING_SESSION_ID_MAX_LENGTH)
    ) {
      return { status: "refused", code: "customer_action_input_invalid" };
    }
    return transaction(() => {
      insertAction.run(
        candidate.operationRef.idempotencyKey,
        candidate.actionId,
        JSON.stringify(candidate),
        createdAt,
      );
      if (issuingSessionId !== undefined) {
        insertOrigin.run(candidate.operationRef.idempotencyKey, candidate.actionId, issuingSessionId, createdAt);
      }
      return { status: "recorded", actionId: candidate.actionId };
    });
  }

  function rowToRecord(row: {
    idempotency_key: string;
    action_id: string;
    action_json: string;
    created_at: string;
  }): PayswapCustomerActionRecord | null {
    try {
      const parsed: unknown = JSON.parse(row.action_json);
      if (typeof parsed !== "object" || parsed === null) return null;
      const origin = selectOrigin.get(row.idempotency_key, row.action_id) as { session_id?: unknown } | undefined;
      return {
        actionId: row.action_id,
        idempotencyKey: row.idempotency_key,
        createdAt: row.created_at,
        action: parsed as PayswapCustomerNextAction,
        issuingSessionId: typeof origin?.session_id === "string" && origin.session_id.length > 0
          ? origin.session_id : null,
      };
    } catch {
      return null;
    }
  }

  return {
    putCustomerAction,
    listCustomerActions(idempotencyKey) {
      assertOpen();
      return (
        selectByKey
          .all(idempotencyKey)
          .map((row) => rowToRecord(row as Parameters<typeof rowToRecord>[0]))
          .filter((row): row is PayswapCustomerActionRecord => row !== null)
      );
    },
    lookupCustomerAction(actionId) {
      assertOpen();
      const row = selectByActionId.get(actionId) as
        | Parameters<typeof rowToRecord>[0]
        | undefined;
      return row === undefined ? null : rowToRecord(row);
    },
  };
}
