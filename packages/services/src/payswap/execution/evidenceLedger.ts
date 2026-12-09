/**
 * PaySwap P7 wave D —— 单一 append-only 阶段标记资金证据账本（§7 stage 9-11；
 * shared CONTRACT「P7 wave D」）。
 *
 * 法则（normative）：
 * - **append-only**：返回面恰 { append, records } —— 结构无 update/delete 面；
 *   追加与 records() 都返回拷贝（外部变异永不泄漏进库）；seq 单调（1 起），
 *   插入序即权威序。
 * - **闭集事件词表**：五个 kind；未知 kind → typed `evidence_event_kind_unknown`；
 *   每 kind 载荷键集闭合（缺/多字段、敌对枚举 → `evidence_event_payload_invalid`，
 *   零副作用）；stage 标记由 kind 派生，caller 不可供 stage。
 * - **阶段锚定 = 结构化的阶段非蕴含**：后阶段事件必须锚定前阶段事件
 *   （`evidence_anchor_missing`）；反向零暗示 —— 消费无提交、提交无结局都是
 *   合法权威状态。
 * - **不是第二个账本**：无余额、无头寸、无客户资金面 —— 只记事实事件。
 * - 纯确定性：无 IO、无时钟（at 由 caller 供）、无随机。
 */

export type PayswapEvidenceEventKind =
  | "authorization-consumed"
  | "leg-submitted"
  | "leg-outcome"
  | "read-back"
  | "reconciliation-verdict";

export type PayswapEvidenceStage =
  | "user-authorization"
  | "execution"
  | "provider-read-back"
  | "reconciliation";

/** stage 标记由 kind 派生（caller 不可供）—— 事件 → 权威分离阶段。 */
const STAGE_BY_KIND: Readonly<Record<PayswapEvidenceEventKind, PayswapEvidenceStage>> = {
  "authorization-consumed": "user-authorization",
  "leg-submitted": "execution",
  "leg-outcome": "execution",
  "read-back": "provider-read-back",
  "reconciliation-verdict": "reconciliation",
};

const EVENT_KINDS: ReadonlySet<string> = new Set([
  "authorization-consumed",
  "leg-submitted",
  "leg-outcome",
  "read-back",
  "reconciliation-verdict",
]);

/** leg-outcome 的闭集 —— 结算词汇（settled）在执行结局里不可表示。 */
const LEG_OUTCOME_KINDS: ReadonlySet<string> = new Set(["submitted", "failed", "unknown"]);

/** read-back 的闭集 —— 权威 provider 终局证据的五值词表。 */
const READ_BACK_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  "settled",
  "failed",
  "no-record",
  "pending",
  "unknown",
]);

export type PayswapReconciliationVerdict =
  | "settled"
  | "failed"
  | "no-provider-record"
  | "open-pending"
  | "indeterminate";

const VERDICT_KINDS: ReadonlySet<string> = new Set<string>([
  "settled",
  "failed",
  "no-provider-record",
  "open-pending",
  "indeterminate",
]);

const LOCAL_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  "submitted",
  "failed",
  "unknown",
  "unobserved",
]);

export type PayswapEvidenceAppendInput =
  | {
      readonly kind: "authorization-consumed";
      readonly at: string;
      readonly operationId: string;
      readonly authorizationId: string;
      readonly payerPartyKey: string;
    }
  | {
      readonly kind: "leg-submitted";
      readonly at: string;
      readonly operationId: string;
      readonly legId: string;
      readonly idempotencyKey: string;
      readonly authorizationId: string;
      readonly payerPartyKey: string;
      readonly providerOperation: string;
      readonly amount: { readonly value: string; readonly currency: string };
    }
  | {
      readonly kind: "leg-outcome";
      readonly at: string;
      readonly operationId: string;
      readonly legId: string;
      readonly idempotencyKey: string;
      readonly authorizationId: string;
      readonly outcome: "submitted" | "failed" | "unknown";
      readonly providerRef?: string;
      readonly reason?: string;
      readonly note?: string;
    }
  | {
      readonly kind: "read-back";
      readonly at: string;
      readonly legId: string;
      readonly idempotencyKey: string;
      readonly outcome: "settled" | "failed" | "no-record" | "pending" | "unknown";
      readonly providerRef?: string;
      readonly settledAt?: string;
      /**
       * P8 §2B —— provider 实际结算金额与币种（settled 读回时携带；对账据此与
       * authoritative route leg 的期望金额比对，缺位 = 不可判定的结算主张）。
       */
      readonly settledAmount?: { readonly value: string; readonly currency: string };
      readonly reason?: string;
      readonly note?: string;
    }
  | {
      readonly kind: "reconciliation-verdict";
      readonly at: string;
      readonly legId: string;
      readonly idempotencyKey: string;
      readonly verdict: PayswapReconciliationVerdict;
      readonly contradiction: boolean;
      readonly localOutcome: "submitted" | "failed" | "unknown" | "unobserved";
      readonly readBackEventId: number;
    };

type LedgerTagged<T> = T & { readonly seq: number; readonly stage: PayswapEvidenceStage };

export type PayswapEvidenceEventRecord =
  | LedgerTagged<Extract<PayswapEvidenceAppendInput, { kind: "authorization-consumed" }>>
  | LedgerTagged<Extract<PayswapEvidenceAppendInput, { kind: "leg-submitted" }>>
  | LedgerTagged<Extract<PayswapEvidenceAppendInput, { kind: "leg-outcome" }>>
  | LedgerTagged<Extract<PayswapEvidenceAppendInput, { kind: "read-back" }>>
  | LedgerTagged<Extract<PayswapEvidenceAppendInput, { kind: "reconciliation-verdict" }>>;

export type PayswapEvidenceAppendResult =
  | { readonly status: "appended"; readonly record: PayswapEvidenceEventRecord }
  | {
      readonly status: "refused";
      readonly code:
        | "evidence_event_kind_unknown"
        | "evidence_event_payload_invalid"
        | "evidence_anchor_missing";
    };

export interface PayswapExecutionEvidenceLedger {
  readonly append: (input: PayswapEvidenceAppendInput) => PayswapEvidenceAppendResult;
  readonly records: () => readonly PayswapEvidenceEventRecord[];
}

/**
 * P8 wave D2 —— durable 账本读面验链失败（篡改）的 typed 错误。
 *
 * P7-D 内存账本不会抛；durable 适配器在 `records()` 读面验链失败时抛出。
 * 对账捕获后返回 `evidence_chain_tampered`（绝不把篡改当作空账本/无事件）。
 */
export class PayswapEvidenceChainTamperedError extends Error {
  readonly code = "evidence_chain_tampered" as const;

  constructor() {
    super("PaySwap evidence ledger chain failed verification");
    this.name = "PayswapEvidenceChainTamperedError";
  }
}

/** 跨实例/跨 realm 安全的结构化判据（durable 适配器与对账共用）。 */
export function isPayswapEvidenceChainTamperedError(error: unknown): boolean {
  if (error instanceof PayswapEvidenceChainTamperedError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "evidence_chain_tampered"
  );
}

/** 每 kind 的闭合载荷键集 + 必需/可选字符串域。 */
interface PayloadSpec {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly strings: readonly string[];
  readonly optionalStrings: readonly string[];
}

const PAYLOAD_SPEC: Readonly<Record<PayswapEvidenceEventKind, PayloadSpec>> = {
  "authorization-consumed": {
    required: ["kind", "at", "operationId", "authorizationId", "payerPartyKey"],
    optional: [],
    strings: ["at", "operationId", "authorizationId", "payerPartyKey"],
    optionalStrings: [],
  },
  "leg-submitted": {
    required: [
      "kind",
      "at",
      "operationId",
      "legId",
      "idempotencyKey",
      "authorizationId",
      "payerPartyKey",
      "providerOperation",
      "amount",
    ],
    optional: [],
    strings: ["at", "operationId", "legId", "idempotencyKey", "authorizationId", "payerPartyKey", "providerOperation"],
    optionalStrings: [],
  },
  "leg-outcome": {
    required: ["kind", "at", "operationId", "legId", "idempotencyKey", "authorizationId", "outcome"],
    optional: ["providerRef", "reason", "note"],
    strings: ["at", "operationId", "legId", "idempotencyKey", "authorizationId"],
    optionalStrings: ["providerRef", "reason", "note"],
  },
  "read-back": {
    required: ["kind", "at", "legId", "idempotencyKey", "outcome"],
    optional: ["providerRef", "settledAt", "settledAmount", "reason", "note"],
    strings: ["at", "legId", "idempotencyKey"],
    optionalStrings: ["providerRef", "settledAt", "reason", "note"],
  },
  "reconciliation-verdict": {
    required: [
      "kind",
      "at",
      "legId",
      "idempotencyKey",
      "verdict",
      "contradiction",
      "localOutcome",
      "readBackEventId",
    ],
    optional: [],
    strings: ["at", "legId", "idempotencyKey"],
    optionalStrings: [],
  },
};

function payloadValid(kind: PayswapEvidenceEventKind, record: Record<string, unknown>): boolean {
  const spec = PAYLOAD_SPEC[kind];
  for (const key of Object.keys(record)) {
    if (!spec.required.includes(key) && !spec.optional.includes(key)) return false;
  }
  for (const key of spec.required) {
    if (!(key in record)) return false;
  }
  for (const field of spec.strings) {
    if (typeof record[field] !== "string") return false;
  }
  for (const field of spec.optionalStrings) {
    if (record[field] !== undefined && typeof record[field] !== "string") return false;
  }
  if (kind === "leg-outcome" && !LEG_OUTCOME_KINDS.has(record.outcome as string)) return false;
  if (kind === "read-back" && !READ_BACK_OUTCOME_KINDS.has(record.outcome as string)) return false;
  if (kind === "reconciliation-verdict") {
    if (!VERDICT_KINDS.has(record.verdict as string)) return false;
    if (typeof record.contradiction !== "boolean") return false;
    if (!LOCAL_OUTCOME_KINDS.has(record.localOutcome as string)) return false;
    if (
      typeof record.readBackEventId !== "number" ||
      !Number.isInteger(record.readBackEventId) ||
      (record.readBackEventId as number) <= 0
    ) {
      return false;
    }
  }
  if (kind === "leg-submitted" && !moneyShapeValid(record.amount)) return false;
  // P8 §2B：settledAmount（在场时）与 leg-submitted 的 amount 同一形状闭合。
  if (kind === "read-back" && record.settledAmount !== undefined && !moneyShapeValid(record.settledAmount)) {
    return false;
  }
  return true;
}

/** 嵌套金额形状：恰 {value, currency}，二者均为字符串（缺/多字段 = 敌对载荷）。 */
function moneyShapeValid(amount: unknown): boolean {
  if (typeof amount !== "object" || amount === null) return false;
  const amountKeys = Object.keys(amount as Record<string, unknown>);
  if (amountKeys.length !== 2 || !amountKeys.includes("value") || !amountKeys.includes("currency")) {
    return false;
  }
  const amountRecord = amount as Record<string, unknown>;
  return typeof amountRecord.value === "string" && typeof amountRecord.currency === "string";
}

/**
 * 阶段锚定：后阶段事件必须锚定前阶段事件（结构性阶段非蕴含 —— 前阶段事件对
 * 后阶段零暗示；后阶段事件缺席前阶段锚即 typed 拒绝）。
 */
function hasAnchor(
  kind: PayswapEvidenceEventKind,
  raw: Record<string, unknown>,
  store: readonly PayswapEvidenceEventRecord[],
): boolean {
  switch (kind) {
    case "authorization-consumed":
      return true;
    case "leg-submitted":
      return store.some(
        (record) =>
          record.kind === "authorization-consumed" &&
          record.operationId === raw.operationId &&
          record.authorizationId === raw.authorizationId,
      );
    case "leg-outcome":
    case "read-back":
      return store.some(
        (record) => record.kind === "leg-submitted" && record.idempotencyKey === raw.idempotencyKey,
      );
    case "reconciliation-verdict":
      return store.some(
        (record) =>
          record.kind === "read-back" &&
          record.seq === raw.readBackEventId &&
          record.idempotencyKey === raw.idempotencyKey,
      );
  }
}

/** 由已验证载荷构建恰闭合键集的记录（嵌套 amount 深拷贝 —— 与 caller 脱钩）。 */
function buildRecord(
  raw: Record<string, unknown>,
  kind: PayswapEvidenceEventKind,
  seq: number,
): PayswapEvidenceEventRecord {
  const stage = STAGE_BY_KIND[kind];
  switch (kind) {
    case "authorization-consumed":
      return {
        kind,
        seq,
        stage,
        at: raw.at as string,
        operationId: raw.operationId as string,
        authorizationId: raw.authorizationId as string,
        payerPartyKey: raw.payerPartyKey as string,
      };
    case "leg-submitted": {
      const amount = raw.amount as { value: string; currency: string };
      return {
        kind,
        seq,
        stage,
        at: raw.at as string,
        operationId: raw.operationId as string,
        legId: raw.legId as string,
        idempotencyKey: raw.idempotencyKey as string,
        authorizationId: raw.authorizationId as string,
        payerPartyKey: raw.payerPartyKey as string,
        providerOperation: raw.providerOperation as string,
        amount: { value: amount.value, currency: amount.currency },
      };
    }
    case "leg-outcome": {
      const base = {
        kind,
        seq,
        stage,
        at: raw.at as string,
        operationId: raw.operationId as string,
        legId: raw.legId as string,
        idempotencyKey: raw.idempotencyKey as string,
        authorizationId: raw.authorizationId as string,
        outcome: raw.outcome as "submitted" | "failed" | "unknown",
      };
      return {
        ...base,
        ...(typeof raw.providerRef === "string" ? { providerRef: raw.providerRef } : {}),
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
        ...(typeof raw.note === "string" ? { note: raw.note } : {}),
      };
    }
    case "read-back": {
      const base = {
        kind,
        seq,
        stage,
        at: raw.at as string,
        legId: raw.legId as string,
        idempotencyKey: raw.idempotencyKey as string,
        outcome: raw.outcome as "settled" | "failed" | "no-record" | "pending" | "unknown",
      };
      const settledAmount = raw.settledAmount as { value: string; currency: string } | undefined;
      return {
        ...base,
        ...(typeof raw.providerRef === "string" ? { providerRef: raw.providerRef } : {}),
        ...(typeof raw.settledAt === "string" ? { settledAt: raw.settledAt } : {}),
        // P8 §2B：嵌套 settledAmount 深拷贝 —— 与 caller 脱钩（同 leg-submitted amount）。
        ...(settledAmount !== undefined
          ? { settledAmount: { value: settledAmount.value, currency: settledAmount.currency } }
          : {}),
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
        ...(typeof raw.note === "string" ? { note: raw.note } : {}),
      };
    }
    case "reconciliation-verdict":
      return {
        kind,
        seq,
        stage,
        at: raw.at as string,
        legId: raw.legId as string,
        idempotencyKey: raw.idempotencyKey as string,
        verdict: raw.verdict as PayswapReconciliationVerdict,
        contradiction: raw.contradiction as boolean,
        localOutcome: raw.localOutcome as "submitted" | "failed" | "unknown" | "unobserved",
        readBackEventId: raw.readBackEventId as number,
      };
  }
}

/** 拷贝语义：records()/append 返回的都是拷贝（嵌套 amount/settledAmount 一并拷贝）。 */
function cloneEvidenceRecord(record: PayswapEvidenceEventRecord): PayswapEvidenceEventRecord {
  if (record.kind === "leg-submitted") {
    return { ...record, amount: { value: record.amount.value, currency: record.amount.currency } };
  }
  if (record.kind === "read-back" && record.settledAmount !== undefined) {
    return {
      ...record,
      settledAmount: { value: record.settledAmount.value, currency: record.settledAmount.currency },
    };
  }
  return { ...record };
}

export function createPayswapExecutionEvidenceLedger(): PayswapExecutionEvidenceLedger {
  const store: PayswapEvidenceEventRecord[] = [];
  return {
    append: (input): PayswapEvidenceAppendResult => {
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
      if (!payloadValid(kind, record)) {
        return { status: "refused", code: "evidence_event_payload_invalid" };
      }
      if (!hasAnchor(kind, record, store)) {
        return { status: "refused", code: "evidence_anchor_missing" };
      }
      const built = buildRecord(record, kind, store.length + 1);
      store.push(built);
      return { status: "appended", record: cloneEvidenceRecord(built) };
    },
    records: () => store.map((record) => cloneEvidenceRecord(record)),
  };
}
