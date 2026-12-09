/**
 * PaySwap P8 wave D —— append-only 证据账本的纯函数半（payload 规格 / 校验 /
 * 记录构建 / 逐行 prev-digest 哈希链；shared CONTRACT「P8 wave D」）。
 *
 * 法则（normative）：
 * - **行为逐字保持 P7-D**：同五 kind、同逐 kind 闭合载荷键集、同拒绝码
 *   （evidence_event_kind_unknown / evidence_event_payload_invalid）、stage 由
 *   kind 派生（caller 不可供）。`payloadValid` / `buildRecord` / `cloneEvidenceRecord`
 *   与 execution/evidenceLedger.ts（P7-D 内存账本）逐字孪生 —— 该文件未导出这些
 *   纯函数，按 GREEN 裁决忠实重实现（孪生源；改动必须两侧同步）。
 * - **锚定强化**：从单字段 idempotencyKey 存在性探测升级为多重匹配（leg-outcome ←
 *   leg-submitted: idempotencyKey+legId+operationId；read-back ← leg-submitted:
 *   idempotencyKey+legId；reconciliation-verdict ← read-back:
 *   readBackEventId(seq)+idempotencyKey+legId）。匹配本体重 IO，住 durableState.ts
 *   的 SQL 面；本文件只声明锚字段集（ANCHOR_FIELDS）供拒绝语义与文档对齐。
 * - **哈希链**：row_digest(i) = SHA-256(row_digest(i-1) + "\n" + 行规范化载荷文本)，
 *   创世行 prev = ""；链随行落库，篡改在读取面可检（evidence_chain_tampered）。
 * - **纯确定性**：无 IO、无时钟（at 由 caller 供）、无随机；digest 只吃输入字节。
 */

import { createHash } from "node:crypto";
import type {
  PayswapEvidenceAppendInput,
  PayswapEvidenceEventKind,
  PayswapEvidenceEventRecord,
  PayswapEvidenceStage,
  PayswapReconciliationVerdict,
} from "./execution/evidenceLedger.js";

export const PAYSWAP_EVIDENCE_EVENT_KINDS = [
  "authorization-consumed",
  "leg-submitted",
  "leg-outcome",
  "read-back",
  "reconciliation-verdict",
] as const;

export const EVENT_KINDS: ReadonlySet<string> = new Set(PAYSWAP_EVIDENCE_EVENT_KINDS);

/** stage 标记由 kind 派生（caller 不可供）—— 事件 → 权威分离阶段。 */
const STAGE_BY_KIND: Readonly<Record<PayswapEvidenceEventKind, PayswapEvidenceStage>> = {
  "authorization-consumed": "user-authorization",
  "leg-submitted": "execution",
  "leg-outcome": "execution",
  "read-back": "provider-read-back",
  "reconciliation-verdict": "reconciliation",
};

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

/** 每 kind 的闭合载荷键集 + 必需/可选字符串域（P7-D 孪生）。 */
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

/** P7-D 孪生载荷校验：键集闭合 + 字段类型 + 敌对枚举不可表示（caller 不可供 stage）。 */
export function payloadValid(kind: PayswapEvidenceEventKind, record: Record<string, unknown>): boolean {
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
  // P8 §2B 孪生同步：settledAmount（在场时）与 leg-submitted 的 amount 同一形状闭合。
  if (kind === "read-back" && record.settledAmount !== undefined && !moneyShapeValid(record.settledAmount)) {
    return false;
  }
  return true;
}

/** 嵌套金额形状（P7-D 孪生）：恰 {value, currency}，二者均为字符串。 */
function moneyShapeValid(amount: unknown): boolean {
  if (typeof amount !== "object" || amount === null) return false;
  const amountKeys = Object.keys(amount as Record<string, unknown>);
  if (amountKeys.length !== 2 || !amountKeys.includes("value") || !amountKeys.includes("currency")) {
    return false;
  }
  const amountRecord = amount as Record<string, unknown>;
  return typeof amountRecord.value === "string" && typeof amountRecord.currency === "string";
}

/** 由已验证载荷构建恰闭合键集的记录（嵌套 amount 深拷贝 —— 与 caller 脱键）。 */
export function buildEvidenceRecord(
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
        // P8 §2B 孪生同步：嵌套 settledAmount 深拷贝（同 leg-submitted amount）。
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

/** 拷贝语义：append 返回的也是拷贝（嵌套 amount/settledAmount 一并拷贝）。 */
export function cloneEvidenceRecord(record: PayswapEvidenceEventRecord): PayswapEvidenceEventRecord {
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

export const EVIDENCE_GENESIS_DIGEST = "";

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * 逐行 prev-digest 哈希链：row_digest(i) = SHA-256(row_digest(i-1) + "\n" + 行规范化
 * 载荷文本)，创世行 prev = ""。链权威 = 落库字节（payload 文本随行存），读取面
 * 逐步重算比对 —— 任何行内容或摘要被绕过 append 面改写都在下一步读取即拒。
 */
export function payswapEvidenceRowDigest(prevDigest: string, payloadText: string): string {
  return sha256Hex(`${prevDigest}\n${payloadText}`);
}

/** 追加输入的类型面（电池面钉五 kind 闭集；实现借用 P7-D 的判别联合）。 */
export type PayswapDurableEvidenceAppendInput = PayswapEvidenceAppendInput;
