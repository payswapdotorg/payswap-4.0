/**
 * PaySwap P7 wave D —— 权威 provider 读回端口 + 对账（§7 stage 9-10；
 * shared CONTRACT「P7 wave D」）。
 *
 * 法则（normative）：
 * - **端口 host 拥有**：PayswapExecutionReadBackPort 由 host 注入 —— P7 无生产实现
 *   （operator 受控 live gate，§10）。端口缺席 → typed `evidence_readback_unavailable`
 *   拒绝、零追加（无 adapter 即无读回，不猜 —— P2.2 读回缺席面同款纪律）。
 *   P8 起生产实现是 P8 读回桥（execution/p8ReadBackPort.ts）：经 P8 adapter 读回，
 *   账户/对象引用全部取自 host 侧 durable 事实，绝不猜。
 * - **对账 closes against provider evidence**：对每个有 leg-submitted 且无终结裁决
 *   （settled / failed / no-provider-record）的幂等键恰问一次读回端口；裁决闭集
 *   settled / failed / no-provider-record / open-pending / indeterminate +
 *   contradiction 位；裁决事件引用在册 read-back 事件（readBackEventId = 其 seq）。
 * - **金额对账（P8 §2B）**：settled 读回必须携带 provider 实际结算金额与币种
 *   （settledAmount），并与 authoritative route leg 的期望金额（leg-submitted 证据）
 *   比对 —— 不一致 = settled 裁决 + contradiction true（资金动了但金额错位，operator
 *   必须介入）；缺金额/缺币种/无法表达的结算主张 = indeterminate（绝不判 settled）。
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
import { comparePayswapAmount } from "@zcode/shared/payswap";

export interface PayswapSettledAmount {
  readonly value: string;
  readonly currency: string;
}

export type PayswapReadBackOutcome =
  | {
      readonly kind: "settled";
      readonly providerRef: string;
      readonly settledAt: string;
      /** provider 实际结算的金额与币种（P8 §2B —— 没有它就不是可判定的 settled）。 */
      readonly settledAmount?: PayswapSettledAmount;
    }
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
  /** 单次恢复不得触达其它工作区的开放操作。启动对账仍可扫描全部。 */
  readonly onlyKey?: string;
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
    if (params.onlyKey !== undefined && params.onlyKey !== record.idempotencyKey) continue;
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
      ...(raw.kind === "settled"
        ? {
            providerRef: raw.providerRef,
            settledAt: raw.settledAt,
            ...(raw.settledAmount !== undefined ? { settledAmount: raw.settledAmount } : {}),
          }
        : {}),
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
    // P8 §2B 金额对账：settled 主张先过金额/币种门，再谈结算裁决。
    // - 缺 settledAmount 的 settled 主张 = 不可判定的结算（indeterminate，绝不判 settled）；
    // - 金额/币种与 authoritative route leg 不一致 = 资金事实成立但错位（settled +
    //   contradiction true —— 资金动了、金额与批准不符，operator 必须介入）。
    const expected = submission.amount;
    const actual = raw.kind === "settled" ? raw.settledAmount : undefined;
    const amountContradiction =
      actual !== undefined &&
      (actual.currency !== expected.currency ||
        comparePayswapAmount(actual.value, expected.value) !== 0);
    const verdict: PayswapReconciliationVerdict =
      raw.kind === "settled"
        ? actual === undefined
          ? "indeterminate"
          : "settled"
        : raw.kind === "failed"
          ? "failed"
          : raw.kind === "no-record"
            ? "no-provider-record"
            : raw.kind === "pending"
              ? "open-pending"
              : "indeterminate";
    // contradiction：local 主张与权威 provider 证据的资金面矛盾 ——
    // local failed + provider settled（本地以为没动钱、provider 说动了）；
    // local 提交主张 + provider no-record（我们持有提交事实、provider 无记录）；
    // provider settled 但金额/币种与期望错位（P8 §2B —— 错金额也是错，绝不静默）。
    const contradiction =
      raw.kind === "no-record" ||
      (raw.kind === "settled" &&
        (localOutcome === "failed" || (actual !== undefined && amountContradiction)));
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
