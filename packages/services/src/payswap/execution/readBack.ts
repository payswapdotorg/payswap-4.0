/**
 * PaySwap P7 wave D —— 权威 provider 读回端口 + 对账（§7 stage 9-10；
 * shared CONTRACT「P7 wave D」）。
 *
 * 法则（normative）：
 * - **端口 host 拥有**：PayswapExecutionReadBackPort 由 host 注入 —— P7 无生产实现
 *   （operator 受控 live gate，§10）。端口缺席 → typed `evidence_readback_unavailable`
 *   拒绝、零追加（无 adapter 即无读回，不猜 —— P2.2 读回缺席面同款纪律）。
 * - **对账 closes against provider evidence**：对每个有 leg-submitted 且无终结裁决
 *   （settled / failed / no-provider-record）的幂等键恰问一次读回端口；裁决闭集
 *   settled / failed / no-provider-record / open-pending / indeterminate +
 *   contradiction 位；裁决事件引用在册 read-back 事件（readBackEventId = 其 seq）。
 * - **对账是纯读侧 + 追加**：永不提交、永不写 provider；端口异常 = unknown 证据
 *   （绝不伪装失败/成功）。
 * - **unknown ≠ failed ≠ settled**：只有权威 provider 终局证据才关闭一条腿；
 *   open-pending / indeterminate 保持开放可再对账（append-only 演进：新事件追加，
 *   旧事件永不改写）。
 */

import {
  isPayswapEvidenceChainTamperedError,
  type PayswapEvidenceEventRecord,
  type PayswapExecutionEvidenceLedger,
  type PayswapReconciliationVerdict,
} from "./evidenceLedger.js";

export type PayswapReadBackOutcome =
  | { readonly kind: "settled"; readonly providerRef: string; readonly settledAt: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "no-record" }
  | { readonly kind: "pending"; readonly note?: string }
  | { readonly kind: "unknown"; readonly note?: string };

export interface PayswapExecutionReadBackPort {
  readonly readBackLeg: (params: { readonly idempotencyKey: string }) => Promise<PayswapReadBackOutcome>;
}

export interface PayswapReconciledLeg {
  readonly legId: string;
  readonly idempotencyKey: string;
  readonly verdict: PayswapReconciliationVerdict;
  readonly contradiction: boolean;
  readonly localOutcome: "submitted" | "failed" | "unknown" | "unobserved";
  readonly readBackEventId: number;
}

export type PayswapReconciliationOutcome =
  | { readonly kind: "reconciled"; readonly legs: readonly PayswapReconciledLeg[] }
  | {
      readonly kind: "refused";
      readonly code: "evidence_readback_unavailable" | "evidence_chain_tampered";
    };

/** 终结裁决：关闭该键（同键不再重问）；open-pending / indeterminate 保持开放。 */
const CLOSING_VERDICTS: ReadonlySet<PayswapReconciliationVerdict> = new Set([
  "settled",
  "failed",
  "no-provider-record",
]);

type LegOutcomeRecord = Extract<PayswapEvidenceEventRecord, { kind: "leg-outcome" }>;
type LegSubmittedRecord = Extract<PayswapEvidenceEventRecord, { kind: "leg-submitted" }>;
type VerdictRecord = Extract<PayswapEvidenceEventRecord, { kind: "reconciliation-verdict" }>;

export async function reconcilePayswapExecution(params: {
  readonly evidence: PayswapExecutionEvidenceLedger;
  readonly readBack: PayswapExecutionReadBackPort;
  readonly now: string;
}): Promise<PayswapReconciliationOutcome> {
  const port = params.readBack;
  if (port === undefined || port === null || typeof port.readBackLeg !== "function") {
    // 端口缺席 = fail-closed typed 拒绝 —— 无 adapter 即无读回，不猜，零追加。
    return { kind: "refused", code: "evidence_readback_unavailable" };
  }
  let records: readonly PayswapEvidenceEventRecord[];
  try {
    records = params.evidence.records();
  } catch (error) {
    // P8-D2：durable 账本读面验链失败 = 篡改 → fail-closed typed 拒绝，
    // 零 read-back 端口调用（绝不把篡改当作空账本/无事件）。
    if (isPayswapEvidenceChainTamperedError(error)) {
      return { kind: "refused", code: "evidence_chain_tampered" };
    }
    throw error;
  }
  const closedKeys = new Set(
    records
      .filter(
        (record): record is VerdictRecord =>
          record.kind === "reconciliation-verdict" && CLOSING_VERDICTS.has(record.verdict),
      )
      .map((record) => record.idempotencyKey),
  );
  const openKeys: string[] = [];
  for (const record of records) {
    if (record.kind !== "leg-submitted") continue;
    if (closedKeys.has(record.idempotencyKey)) continue;
    if (!openKeys.includes(record.idempotencyKey)) openKeys.push(record.idempotencyKey);
  }
  const legs: PayswapReconciledLeg[] = [];
  for (const key of openKeys) {
    const submission = records.find(
      (record): record is LegSubmittedRecord =>
        record.kind === "leg-submitted" && record.idempotencyKey === key,
    );
    if (submission === undefined) continue;
    // 最新结局（append-only 序中最后一条）—— 提交后无结局 = unobserved。
    let latestOutcome: LegOutcomeRecord | undefined;
    for (const record of records) {
      if (record.kind === "leg-outcome" && record.idempotencyKey === key) latestOutcome = record;
    }
    const localOutcome: PayswapReconciledLeg["localOutcome"] =
      latestOutcome === undefined ? "unobserved" : latestOutcome.outcome;
    let raw: PayswapReadBackOutcome;
    try {
      raw = await port.readBackLeg({ idempotencyKey: key });
    } catch (error) {
      // 端口异常 = unknown 证据（绝不伪装失败/成功）。
      raw = { kind: "unknown", note: error instanceof Error ? error.message : "read-back-port-threw" };
    }
    const readBackAppend = params.evidence.append({
      kind: "read-back",
      at: params.now,
      legId: submission.legId,
      idempotencyKey: key,
      outcome: raw.kind,
      ...(raw.kind === "settled" ? { providerRef: raw.providerRef, settledAt: raw.settledAt } : {}),
      ...(raw.kind === "failed" ? { reason: raw.reason } : {}),
      ...((raw.kind === "pending" || raw.kind === "unknown") && raw.note !== undefined ? { note: raw.note } : {}),
    });
    if (readBackAppend.status !== "appended") {
      // 构造上不可达（锚与载荷均合法）；防御性诚实：不追加裁决、不伪造引用。
      legs.push({
        legId: submission.legId,
        idempotencyKey: key,
        verdict: "indeterminate",
        contradiction: false,
        localOutcome,
        readBackEventId: 0,
      });
      continue;
    }
    const readBackSeq = readBackAppend.record.seq;
    const verdict: PayswapReconciliationVerdict =
      raw.kind === "settled"
        ? "settled"
        : raw.kind === "failed"
          ? "failed"
          : raw.kind === "no-record"
            ? "no-provider-record"
            : raw.kind === "pending"
              ? "open-pending"
              : "indeterminate";
    // contradiction：local 主张与权威 provider 证据的资金面矛盾 ——
    // local failed + provider settled（本地以为没动钱、provider 说动了）；
    // local 提交主张 + provider no-record（我们持有提交事实、provider 无记录）。
    const contradiction = raw.kind === "settled" ? localOutcome === "failed" : raw.kind === "no-record";
    const verdictAppend = params.evidence.append({
      kind: "reconciliation-verdict",
      at: params.now,
      legId: submission.legId,
      idempotencyKey: key,
      verdict,
      contradiction,
      localOutcome,
      readBackEventId: readBackSeq,
    });
    if (verdictAppend.status !== "appended") {
      // 构造上不可达（read-back 刚入册）；append-only 纪律下只信在册记录。
      legs.push({
        legId: submission.legId,
        idempotencyKey: key,
        verdict: "indeterminate",
        contradiction: false,
        localOutcome,
        readBackEventId: readBackSeq,
      });
      continue;
    }
    legs.push({ legId: submission.legId, idempotencyKey: key, verdict, contradiction, localOutcome, readBackEventId: readBackSeq });
  }
  return { kind: "reconciled", legs };
}
