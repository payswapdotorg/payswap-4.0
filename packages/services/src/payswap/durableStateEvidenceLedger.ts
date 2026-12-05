/**
 * PaySwap P8 wave D2 —— durable 执行证据账本适配器（shared CONTRACT「P8 wave D2」）。
 *
 * 法则（normative）：
 * - **桥接唯一**：`createPayswapDurableExecutionEvidenceLedger(store)` 把 durable state
 *   store 的证据面适配成 saga/对账消费的 `PayswapExecutionEvidenceLedger`；`append`
 *   直映 `appendEvidence`（P7-D 拒绝码原样透传）。
 * - **读面验链**：`records()` 在读取面验证逐行 prev-digest 哈希链；篡改抛 typed
 *   `PayswapEvidenceChainTamperedError`（绝不把篡改当作空账本/无事件）。
 * - **typed 读结果**：`read()` 返回 durable store 的
 *   `{ status: "ok", records } | { status: "refused", code: "evidence_chain_tampered" }`，
 *   供对账等调用面在抛错边界外消费。
 * - **append-only**：面无 update/delete/rewrite；读取返回拷贝（store 已保证）。
 */
import type {
  PayswapExecutionEvidenceLedger,
  PayswapEvidenceAppendInput,
  PayswapEvidenceAppendResult,
  PayswapEvidenceEventRecord,
} from "./execution/evidenceLedger.js";
import { PayswapEvidenceChainTamperedError } from "./execution/evidenceLedger.js";
import type {
  PayswapDurableEvidenceRecordsResult,
  PayswapDurableStateStore,
} from "./durableState.js";

export interface PayswapDurableExecutionEvidenceLedger extends PayswapExecutionEvidenceLedger {
  /** typed 读面：验链失败返回拒绝，不抛。 */
  readonly read: () => PayswapDurableEvidenceRecordsResult;
}

export function createPayswapDurableExecutionEvidenceLedger(
  store: PayswapDurableStateStore,
): PayswapDurableExecutionEvidenceLedger {
  return {
    append: (input: PayswapEvidenceAppendInput): PayswapEvidenceAppendResult =>
      store.appendEvidence(input),
    records: (): readonly PayswapEvidenceEventRecord[] => {
      const result = store.recordsEvidence();
      if (result.status !== "ok") {
        throw new PayswapEvidenceChainTamperedError();
      }
      return result.records;
    },
    read: (): PayswapDurableEvidenceRecordsResult => store.recordsEvidence(),
  };
}
