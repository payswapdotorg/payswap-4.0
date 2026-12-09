/**
 * PaySwap P7 wave D —— 权威 provider 读回 + 对账 + 单一 append-only 阶段标记资金
 * 证据账本的法则证明（formal handoff §7 stage 9-11「provider read-back /
 * reconciliation / final evidence」；execution-safety checklist「read-back and
 * reconciliation use authoritative provider evidence; financial records are
 * append-only and traceable」；shared CONTRACT「P7 wave D」；P7 kickoff P7-D）。
 *
 * 被测法则：
 * 1. **单一 append-only 证据账本**：createPayswapExecutionEvidenceLedger 返回面恰
 *    { append, records } —— 结构无 update/delete 面；追加与 records() 都返回拷贝
 *    （外部变异永不泄漏进库）；seq 单调（1 起），插入序即权威序。
 * 2. **闭集事件词表**：authorization-consumed / leg-submitted / leg-outcome /
 *    read-back / reconciliation-verdict；未知 kind → evidence_event_kind_unknown；
 *    每 kind 载荷键集闭合（缺/多字段、敌对枚举 → evidence_event_payload_invalid，
 *    零副作用）；stage 标记由 kind 派生，caller 不可供 stage。
 * 3. **阶段锚定 = 结构化的阶段非蕴含**：后阶段事件必须锚定前阶段事件
 *    （evidence_anchor_missing）；反向零暗示 —— 消费无提交、提交无结局都是合法
 *    权威状态。
 * 4. **saga 可选证据布线**：消费 → 提交 → 结局按序追加；evidence 缺席时行为与
 *    P7-C 完全一致（B/C 电池全绿保护）；拒绝/未发生的事零事件。
 * 5. **provider response ≠ settlement**：纯执行后零 read-back / 零 verdict 事件
 *    —— 账本内无任何 settlement 主张。
 * 6. **对账 closes against provider evidence**：readBackPort（host 拥有，P7 无
 *    生产实现）按幂等键恰问一次；裁决闭集 settled / failed / no-provider-record /
 *    open-pending / indeterminate + contradiction 位；unknown ≠ failed ≠ settled；
 *    provider pending/unknown/端口异常/缺席 → 开放或 typed 拒绝，绝不伪装。
 * 7. **append-only 演进**：open-pending → 再对账 closed 为新事件；旧事件永不
 *    改写；终结裁决后同键不再重问。
 *
 * 全部经公开面驱动：证据账本面（append/records）+ 真实 fixture 链（发现 → 路由
 * 裁决 → P7-A 装配 + 配对 minter → P7-B gate → P7-C saga + 内存假端口）→ 对账面
 * （reconcilePayswapExecution + 内存 read-back double）。double 定义在本电池内。
 * RED = 特征缺席：createPayswapExecutionEvidenceLedger / reconcilePayswapExecution
 * 尚未导出 → 每行 not-a-function 失败。
 */

import { describe, expect, it } from "vitest";
import {
  assemblePayswapIntentGrantMint,
  createPayswapExecutionAuthority,
  createPayswapExecutionEvidenceLedger,
  createPayswapExecutionSaga,
  discoverPayswapOpportunities,
  evaluatePayswapRoutes,
  reconcilePayswapExecution,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
  type PayswapEvidenceEventRecord,
  type PayswapExecutionLegOutcome,
  type PayswapExecutionLegPort,
  type PayswapExecutionLegSubmission,
  type PayswapExecutionReadBackPort,
  type PayswapReadBackOutcome,
  type PayswapRouteVerdict,
} from "@zcode/services/node";
import {
  createPayswapGrantLedger,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";

const NOW = "2026-12-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p7d";
const OPERATION_ID = "op-p7d-1";

function eligibleAnswer(eligible = true): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [],
  };
}

function senderRecord(connectionId: string) {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p7d", hasCapabilityEvidence: true },
    operations: [{ operation: "collections.read", status: "enabled", restrictions: [] }],
  } as PayswapCapabilityRecord;
}

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendIntent(parts: { intentId: string; principalId: string; recipientId: string; value: string }) {
  return {
    schemaVersion: 1,
    revision: 1,
    intentId: parts.intentId,
    createdAt: NOW,
    principalId: parts.principalId,
    kind: "send" as const,
    amount: { value: parts.value, currency: "USD" },
    purpose: { code: "family_support" },
    sender: {
      principalId: parts.principalId,
      connectionId: `${parts.principalId}:conn-1`,
      providerId: "stripe",
      capabilityRevision: 1,
    },
    recipient: {
      kind: "verified-recipient-ref" as const,
      recipientId: parts.recipientId,
      evidenceRef: `ev-${parts.recipientId}`,
      verifiedAt: NOW,
    },
    operation: "collections.read",
    rail: { class: "card" as const },
    privacy: "standard" as const,
  };
}

function obligation(intent: ReturnType<typeof sendIntent>, baselineCost: string) {
  return {
    intent,
    senderRecord: senderRecord(intent.sender.connectionId),
    recipientEvidence: recipientEvidence(intent.recipient.recipientId),
    baseline: { routeId: `direct:${intent.intentId}`, totalIncrementalCost: baselineCost },
  };
}

/** 三方有向环（50/40/30，min 30 → 两条 residual 腿：p-1 20、p-2 10；p-3 全抵消）。 */
function cycleTrio() {
  return [
    obligation(sendIntent({ intentId: "p7d-a", principalId: "p-1", recipientId: "p-2", value: "50.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p7d-b", principalId: "p-2", recipientId: "p-3", value: "40.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p7d-c", principalId: "p-3", recipientId: "p-1", value: "30.00" }), "5.00"),
  ];
}

function discoverCycleCandidate(): PayswapOpportunityCandidate {
  const outcome = discoverPayswapOpportunities({
    obligations: cycleTrio(),
    offers: [],
    resolveSettlementEligibility: () => eligibleAnswer(),
    now: NOW,
  });
  expect(outcome.kind).toBe("discovered");
  if (outcome.kind !== "discovered") throw new Error("discovery refused");
  const candidate = outcome.opportunities.find((o) => o.kind === "cycle_clearing");
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no cycle_clearing candidate");
  expect(candidate.settlementMode).toBe("route_legs");
  expect(candidate.settlementRoute).not.toBeNull();
  expect(candidate.settlementRoute?.legs.length).toBe(2);
  return candidate;
}

function routeVerdictFor(candidate: PayswapOpportunityCandidate): PayswapRouteVerdict {
  const route = candidate.settlementRoute;
  expect(route).not.toBeNull();
  if (route === null) throw new Error("no settlement route");
  const evaluation = evaluatePayswapRoutes({
    candidates: [route],
    offers: [],
    eligibilityAnswers: route.legs.map((leg) => ({ legId: leg.legId, answer: eligibleAnswer() })),
    now: NOW,
  });
  const verdict = evaluation.verdicts.find((v) => v.routeId === route.routeId);
  expect(verdict).toBeDefined();
  if (verdict === undefined) throw new Error("no verdict for settlement route");
  expect(verdict.feasible).toBe(true);
  return verdict;
}

/** 经 P7-A 装配面 + 配对 minter 为每个 route payer 铸造其净结算 grant。 */
function appendGrantsForRoutePayers(
  ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"],
  minter: ReturnType<typeof createPayswapGrantLedger>["minter"],
  candidate: PayswapOpportunityCandidate,
): Map<string, ReturnType<typeof ledger.appendApprovedGrant>> {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const records = new Map<string, ReturnType<typeof ledger.appendApprovedGrant>>();
  for (const payerPrincipalId of ["p-1", "p-2", "p-3"]) {
    const payerLegs = route.legs.filter(
      (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === payerPrincipalId,
    );
    if (payerLegs.length === 0) continue;
    const payerObligation = candidate.obligations.find((o) => o.payerPartyKey === payerPrincipalId);
    expect(payerObligation).toBeDefined();
    if (payerObligation === undefined) throw new Error(`no obligation for payer ${payerPrincipalId}`);
    const partyRow = candidate.partyOutcomes.find((p) => p.partyKey === payerPrincipalId);
    expect(partyRow).toBeDefined();
    if (partyRow === undefined) throw new Error(`no party outcome for ${payerPrincipalId}`);
    const firstLeg = payerLegs[0]!;
    const payeeRecipientId =
      firstLeg.payee.kind === "verified-recipient" ? firstLeg.payee.recipientId : `unknown-${payerPrincipalId}`;
    const assembled = assemblePayswapIntentGrantMint({
      intentBinding: {
        intentId: payerObligation.intentId,
        intentRevision: payerObligation.intentRevision,
        factsDigest: payerObligation.factsDigest,
      },
      principal: payerPrincipalId,
      source: { connectionId: `${payerPrincipalId}:conn-1`, accountId: `${payerPrincipalId}:acct-1` },
      recipient: { recipientId: payeeRecipientId, evidenceRef: `ev-${payeeRecipientId}` },
      amount: { value: partyRow.netSettlementOutflow.value, currency: partyRow.netSettlementOutflow.currency },
      purpose: "family_support",
      legs: payerLegs.map((leg) => ({
        legId: leg.legId,
        provider: "stripe",
        recipientId: leg.payee.kind === "verified-recipient" ? leg.payee.recipientId : `unknown-${payerPrincipalId}`,
        amount: leg.amount.value,
        currency: leg.amount.currency,
      })),
      fees: { maxTotalFees: "1.00" },
      workspaceId: WORKSPACE,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 3_600_000,
    });
    expect(assembled.kind).toBe("assembled");
    if (assembled.kind !== "assembled") throw new Error(`assembly refused for ${payerPrincipalId}: ${assembled.code}`);
    records.set(payerPrincipalId, ledger.appendApprovedGrant(minter.mintApprovedGrant(assembled.mint)));
  }
  return records;
}

/** 内存假端口（provider 侧按 idempotencyKey 去重 —— 同键同后果，无第二次资金效果）。 */
function createInMemoryExecutionLegPort(
  program?: (legId: string) => "submitted" | "failed" | "unknown",
): { readonly port: PayswapExecutionLegPort; readonly submissions: PayswapExecutionLegSubmission[] } {
  const submissions: PayswapExecutionLegSubmission[] = [];
  const outcomesByKey = new Map<string, PayswapExecutionLegOutcome>();
  const port: PayswapExecutionLegPort = {
    submitLeg: async (submission) => {
      const existing = outcomesByKey.get(submission.idempotencyKey);
      if (existing !== undefined) return existing;
      const kind = program?.(submission.legId) ?? "submitted";
      const outcome: PayswapExecutionLegOutcome =
        kind === "submitted"
          ? { kind: "submitted", providerRef: `prov-${submission.legId}` }
          : kind === "failed"
            ? { kind: "failed", reason: "provider-declined" }
            : { kind: "unknown", note: "provider-timeout" };
      outcomesByKey.set(submission.idempotencyKey, outcome);
      submissions.push({ ...submission });
      return outcome;
    },
  };
  return { port, submissions };
}

/** 受控延迟端口：提交挂起，测试按序放行 —— 用于钉住「提交 ≠ 结局」的中间态。 */
function createDeferredExecutionLegPort(): {
  readonly port: PayswapExecutionLegPort;
  readonly submissions: PayswapExecutionLegSubmission[];
  readonly releaseNext: (outcome: PayswapExecutionLegOutcome) => void;
} {
  const submissions: PayswapExecutionLegSubmission[] = [];
  const resolvers: Array<(outcome: PayswapExecutionLegOutcome) => void> = [];
  const port: PayswapExecutionLegPort = {
    submitLeg: (submission) =>
      new Promise<PayswapExecutionLegOutcome>((resolve) => {
        submissions.push({ ...submission });
        resolvers.push(resolve);
      }),
  };
  return {
    port,
    submissions,
    releaseNext: (outcome) => {
      const resolve = resolvers.shift();
      expect(resolve).toBeDefined();
      resolve!(outcome);
    },
  };
}

/** 内存 read-back double：按幂等键编程的权威 provider 证据 + 调用记录。 */
function createReadBackDouble(program: (idempotencyKey: string) => PayswapReadBackOutcome): {
  readonly port: PayswapExecutionReadBackPort;
  readonly calls: string[];
} {
  const calls: string[] = [];
  const port: PayswapExecutionReadBackPort = {
    readBackLeg: async (params) => {
      calls.push(params.idempotencyKey);
      return program(params.idempotencyKey);
    },
  };
  return { port, calls };
}

function sagaInput(candidate: PayswapOpportunityCandidate, verdict: PayswapRouteVerdict) {
  return {
    now: NOW,
    attemptedIntent: { intentId: "p7d-a", intentRevision: 1 },
    decisionRecord: candidate,
    evidence: [{ evidenceRef: "ev-p-2", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
    routeVerdict: verdict,
    operationId: OPERATION_ID,
  };
}

function freshSagaFixture(portHandle: {
  readonly port: PayswapExecutionLegPort;
  readonly submissions: PayswapExecutionLegSubmission[];
  readonly releaseNext?: (outcome: PayswapExecutionLegOutcome) => void;
}) {
  const evidence = createPayswapExecutionEvidenceLedger();
  const candidate = discoverCycleCandidate();
  const verdict = routeVerdictFor(candidate);
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const grantRecords = appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
  const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
  const saga = createPayswapExecutionSaga({ authority, ledger: handle.ledger, port: portHandle.port, evidence });
  return { candidate, verdict, handle, grantRecords, authority, evidence, portHandle, saga };
}

/** 判别式窄化助手（TS18048：filter 谓词不传播 —— 显式收窄）。 */
function asKind<T extends PayswapEvidenceEventRecord["kind"]>(
  records: readonly PayswapEvidenceEventRecord[],
  kind: T,
): Array<Extract<PayswapEvidenceEventRecord, { kind: T }>> {
  return records.filter(
    (record): record is Extract<PayswapEvidenceEventRecord, { kind: T }> => record.kind === kind,
  );
}

/** 经公开 append 面播种一条腿的证据链（消费 → 提交 → 可选结局）。 */
function seedLeg(
  evidence: ReturnType<typeof createPayswapExecutionEvidenceLedger>,
  params: {
    operationId: string;
    authorizationId: string;
    payerPartyKey: string;
    legId: string;
    idempotencyKey: string;
    outcome?:
      | { readonly kind: "submitted"; readonly providerRef: string }
      | { readonly kind: "failed"; readonly reason: string }
      | { readonly kind: "unknown"; readonly note?: string };
  },
): void {
  const consumed = evidence.append({
    kind: "authorization-consumed",
    at: NOW,
    operationId: params.operationId,
    authorizationId: params.authorizationId,
    payerPartyKey: params.payerPartyKey,
  });
  expect(consumed.status).toBe("appended");
  const submitted = evidence.append({
    kind: "leg-submitted",
    at: NOW,
    operationId: params.operationId,
    legId: params.legId,
    idempotencyKey: params.idempotencyKey,
    authorizationId: params.authorizationId,
    payerPartyKey: params.payerPartyKey,
    providerOperation: "psp.transfer",
    amount: { value: "10.00", currency: "USD" },
  });
  expect(submitted.status).toBe("appended");
  if (params.outcome === undefined) return;
  const outcome = evidence.append({
    kind: "leg-outcome",
    at: NOW,
    operationId: params.operationId,
    legId: params.legId,
    idempotencyKey: params.idempotencyKey,
    authorizationId: params.authorizationId,
    outcome: params.outcome.kind,
    ...(params.outcome.kind === "submitted" ? { providerRef: params.outcome.providerRef } : {}),
    ...(params.outcome.kind === "failed" ? { reason: params.outcome.reason } : {}),
    ...(params.outcome.kind === "unknown" && params.outcome.note !== undefined ? { note: params.outcome.note } : {}),
  });
  expect(outcome.status).toBe("appended");
}

describe("P7 wave D — authoritative read-back, reconciliation and the append-only stage-tagged evidence ledger", () => {
  it("D1: the evidence ledger is structurally append-only — exactly {append, records}, monotonic seq, copy-on-read", () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    expect(Object.keys(evidence).sort()).toEqual(["append", "records"]);
    const first = evidence.append({
      kind: "authorization-consumed",
      at: NOW,
      operationId: OPERATION_ID,
      authorizationId: "auth-d1",
      payerPartyKey: "p-1",
    });
    expect(first).toMatchObject({ status: "appended" });
    const second = evidence.append({
      kind: "leg-submitted",
      at: NOW,
      operationId: OPERATION_ID,
      legId: "leg-d1",
      idempotencyKey: "key-d1",
      authorizationId: "auth-d1",
      payerPartyKey: "p-1",
      providerOperation: "psp.transfer",
      amount: { value: "10.00", currency: "USD" },
    });
    expect(second).toMatchObject({ status: "appended" });
    // seq 单调、插入序即权威序；append 返回带 seq 的记录。
    expect(evidence.records().map((record) => record.seq)).toEqual([1, 2]);
    if (first.status !== "appended") return;
    expect(first.record.seq).toBe(1);
    // 拷贝语义：外部对 records()/append 返回值的变异永不泄漏进库。
    const snapshot = evidence.records();
    snapshot.push({ kind: "custody-balance", seq: 99 } as unknown as PayswapEvidenceEventRecord);
    (snapshot[0] as { seq: number }).seq = 999;
    expect(evidence.records().map((record) => record.seq)).toEqual([1, 2]);
  });

  it("D2: the event vocabulary is closed — unknown kinds and hostile payloads are typed refusals with zero side effects", () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    expect(
      evidence.append({
        kind: "authorization-consumed",
        at: NOW,
        operationId: OPERATION_ID,
        authorizationId: "auth-d2",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    const refusals: Array<{ input: unknown; code: string }> = [
      {
        // 闭集外 kind —— 托管余额面在词表里根本不存在。
        input: { kind: "custody-balance", at: NOW, payerPartyKey: "p-1", balance: "100.00" },
        code: "evidence_event_kind_unknown",
      },
      {
        // 缺必需字段（leg-submitted 缺 authorizationId）。
        input: {
          kind: "leg-submitted",
          at: NOW,
          operationId: OPERATION_ID,
          legId: "leg-d2",
          idempotencyKey: "key-d2",
          payerPartyKey: "p-1",
          providerOperation: "psp.transfer",
          amount: { value: "10.00", currency: "USD" },
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 多余字段。
        input: {
          kind: "leg-outcome",
          at: NOW,
          operationId: OPERATION_ID,
          legId: "leg-d2",
          idempotencyKey: "key-d2",
          authorizationId: "auth-d2",
          outcome: "unknown",
          settled: true,
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— leg-outcome 闭集无 settled（结算词汇进不了执行结局）。
        input: {
          kind: "leg-outcome",
          at: NOW,
          operationId: OPERATION_ID,
          legId: "leg-d2",
          idempotencyKey: "key-d2",
          authorizationId: "auth-d2",
          outcome: "settled",
        },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— read-back 闭集无 submitted。
        input: { kind: "read-back", at: NOW, legId: "leg-d2", idempotencyKey: "key-d2", outcome: "submitted" },
        code: "evidence_event_payload_invalid",
      },
      {
        // 敌对枚举 —— verdict 闭集外。
        input: {
          kind: "reconciliation-verdict",
          at: NOW,
          legId: "leg-d2",
          idempotencyKey: "key-d2",
          verdict: "custody-settled",
          contradiction: false,
          localOutcome: "unknown",
          readBackEventId: 1,
        },
        code: "evidence_event_payload_invalid",
      },
    ];
    for (const refusal of refusals) {
      expect(evidence.append(refusal.input as never)).toMatchObject({ status: "refused", code: refusal.code });
    }
    // 拒绝零副作用：账本仍只有最初那条合法事件。
    expect(evidence.records().length).toBe(1);
    expect(evidence.records()[0]!.kind).toBe("authorization-consumed");
  });

  it("D3: stage tags are derived from the event kind, never caller-supplied", () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    expect(
      evidence.append({
        kind: "authorization-consumed",
        at: NOW,
        operationId: OPERATION_ID,
        authorizationId: "auth-d3",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      evidence.append({
        kind: "leg-submitted",
        at: NOW,
        operationId: OPERATION_ID,
        legId: "leg-d3",
        idempotencyKey: "key-d3",
        authorizationId: "auth-d3",
        payerPartyKey: "p-1",
        providerOperation: "psp.transfer",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      evidence.append({
        kind: "leg-outcome",
        at: NOW,
        operationId: OPERATION_ID,
        legId: "leg-d3",
        idempotencyKey: "key-d3",
        authorizationId: "auth-d3",
        outcome: "submitted",
        providerRef: "prov-d3",
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      evidence.append({
        kind: "read-back",
        at: NOW,
        legId: "leg-d3",
        idempotencyKey: "key-d3",
        outcome: "settled",
        providerRef: "prov-d3",
        settledAt: "2026-12-02T13:00:00.000Z",
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      evidence.append({
        kind: "reconciliation-verdict",
        at: NOW,
        legId: "leg-d3",
        idempotencyKey: "key-d3",
        verdict: "settled",
        contradiction: false,
        localOutcome: "submitted",
        readBackEventId: 4,
      }),
    ).toMatchObject({ status: "appended" });
    expect(evidence.records().map((record) => record.stage)).toEqual([
      "user-authorization",
      "execution",
      "execution",
      "provider-read-back",
      "reconciliation",
    ]);
    // caller 不可供 stage：载荷里多一个 stage 字段 = 载荷非法。
    expect(
      evidence.append({
        kind: "authorization-consumed",
        at: NOW,
        stage: "execution",
        operationId: "op-d3b",
        authorizationId: "auth-d3b",
        payerPartyKey: "p-9",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_event_payload_invalid" });
  });

  it("D4: stage anchoring is structural non-implication — later-stage events cannot exist without their earlier anchor", () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    // 提交无消费锚。
    expect(
      evidence.append({
        kind: "leg-submitted",
        at: NOW,
        operationId: OPERATION_ID,
        legId: "leg-d4",
        idempotencyKey: "key-d4",
        authorizationId: "auth-d4",
        payerPartyKey: "p-1",
        providerOperation: "psp.transfer",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 结局无提交锚。
    expect(
      evidence.append({
        kind: "leg-outcome",
        at: NOW,
        operationId: OPERATION_ID,
        legId: "leg-d4",
        idempotencyKey: "key-d4",
        authorizationId: "auth-d4",
        outcome: "unknown",
        note: "provider-timeout",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 读回无提交锚。
    expect(
      evidence.append({
        kind: "read-back",
        at: NOW,
        legId: "leg-d4",
        idempotencyKey: "key-d4",
        outcome: "settled",
        providerRef: "prov-d4",
        settledAt: "2026-12-02T13:00:00.000Z",
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 裁决引用不在册 read-back。
    expect(
      evidence.append({
        kind: "reconciliation-verdict",
        at: NOW,
        legId: "leg-d4",
        idempotencyKey: "key-d4",
        verdict: "settled",
        contradiction: false,
        localOutcome: "unknown",
        readBackEventId: 42,
      }),
    ).toMatchObject({ status: "refused", code: "evidence_anchor_missing" });
    // 消费入账后提交获得锚 —— 锚定是唯一合法路径。
    expect(
      evidence.append({
        kind: "authorization-consumed",
        at: NOW,
        operationId: OPERATION_ID,
        authorizationId: "auth-d4",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      evidence.append({
        kind: "leg-submitted",
        at: NOW,
        operationId: OPERATION_ID,
        legId: "leg-d4",
        idempotencyKey: "key-d4",
        authorizationId: "auth-d4",
        payerPartyKey: "p-1",
        providerOperation: "psp.transfer",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "appended" });
    expect(evidence.records().map((record) => record.kind)).toEqual(["authorization-consumed", "leg-submitted"]);
  });

  it("D5: submitted without outcome is a legal authoritative state — the saga appends consume < submit < outcome in stage order", async () => {
    const fx = freshSagaFixture(createDeferredExecutionLegPort());
    const pending = fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    // 同步序（首个 await 之前）：leg-1 的消费与提交已入账，结局缺席。
    let events = fx.evidence.records();
    const consumes = asKind(events, "authorization-consumed");
    const submits = asKind(events, "leg-submitted");
    expect(consumes.length).toBe(1);
    expect(submits.length).toBe(1);
    expect(events.some((event) => event.kind === "leg-outcome")).toBe(false);
    expect(consumes[0]!.seq).toBeLessThan(submits[0]!.seq);
    // 放行 leg-1 → 结局入账；leg-2 前进到其提交后 suspension（提交 ≠ 结局仍成立）。
    fx.portHandle.releaseNext!({ kind: "submitted", providerRef: "prov-d5-1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    events = fx.evidence.records();
    expect(asKind(events, "leg-submitted").length).toBe(2);
    expect(asKind(events, "leg-outcome").length).toBe(1);
    fx.portHandle.releaseNext!({ kind: "submitted", providerRef: "prov-d5-2" });
    const outcome = await pending;
    expect(outcome.kind).toBe("executed");
    expect(asKind(fx.evidence.records(), "leg-outcome").length).toBe(2);
  });

  it("D6: provider response is not settlement — a fully green execution appends zero read-back and zero verdict events", async () => {
    const fx = freshSagaFixture(createInMemoryExecutionLegPort());
    const outcome = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(outcome.kind).toBe("executed");
    const events = fx.evidence.records();
    expect(asKind(events, "authorization-consumed").length).toBe(2);
    expect(asKind(events, "leg-submitted").length).toBe(2);
    const outcomes = asKind(events, "leg-outcome");
    expect(outcomes.length).toBe(2);
    for (const record of outcomes) {
      expect(record.outcome).toBe("submitted");
      expect(record.providerRef).toBeDefined();
    }
    // 账本内零 settlement 主张：执行阶段的 providerRef 不是结算 —— read-back /
    // reconciliation 事件只能由对账面追加。
    expect(events.some((event) => event.kind === "read-back")).toBe(false);
    expect(events.some((event) => event.kind === "reconciliation-verdict")).toBe(false);
  });

  it("D7: reconciliation closes a local unknown against authoritative provider evidence — settled, non-contradictory, traceable", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d7",
      payerPartyKey: "p-1",
      legId: "leg-d7",
      idempotencyKey: "key-d7",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    const readBack = createReadBackDouble(() => ({
      kind: "settled",
      providerRef: "prov-d7",
      settledAt: "2026-12-02T13:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    }));
    const reconciliation = await reconcilePayswapExecution({
      evidence,
      readBack: readBack.port,
      now: "2026-12-02T14:00:00.000Z",
    });
    expect(reconciliation.kind).toBe("reconciled");
    if (reconciliation.kind !== "reconciled") return;
    expect(reconciliation.legs.length).toBe(1);
    const leg = reconciliation.legs[0]!;
    expect(leg).toMatchObject({
      legId: "leg-d7",
      idempotencyKey: "key-d7",
      verdict: "settled",
      contradiction: false,
      localOutcome: "unknown",
    });
    const events = evidence.records();
    const readBackEvents = asKind(events, "read-back");
    expect(readBackEvents.length).toBe(1);
    expect(readBackEvents[0]).toMatchObject({
      stage: "provider-read-back",
      legId: "leg-d7",
      idempotencyKey: "key-d7",
      outcome: "settled",
      providerRef: "prov-d7",
      settledAt: "2026-12-02T13:00:00.000Z",
    });
    expect(readBack.calls).toEqual(["key-d7"]);
    const verdicts = asKind(events, "reconciliation-verdict");
    expect(verdicts.length).toBe(1);
    expect(verdicts[0]).toMatchObject({ stage: "reconciliation", verdict: "settled", contradiction: false, localOutcome: "unknown" });
    // 裁决引用在册 read-back 事件（readBackEventId = 其 seq），序：read-back < verdict。
    expect(leg.readBackEventId).toBe(readBackEvents[0]!.seq);
    expect(verdicts[0]!.seq).toBeGreaterThan(readBackEvents[0]!.seq);
  });

  it("D8: provider uncertainty never fabricates closure — unknown, throwing and absent read-back stay open or refuse honestly", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d8a",
      payerPartyKey: "p-1",
      legId: "leg-d8a",
      idempotencyKey: "key-d8a",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d8b",
      payerPartyKey: "p-2",
      legId: "leg-d8b",
      idempotencyKey: "key-d8b",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    const readBack = createReadBackDouble((key) => {
      if (key === "key-d8a") return { kind: "unknown", note: "rpc-disagreement" };
      throw new Error("rpc-disagreement");
    });
    const first = await reconcilePayswapExecution({ evidence, readBack: readBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(first.kind).toBe("reconciled");
    if (first.kind !== "reconciled") return;
    expect(first.legs.map((leg) => leg.verdict)).toEqual(["indeterminate", "indeterminate"]);
    expect(first.legs.every((leg) => leg.contradiction === false)).toBe(true);
    // 端口异常也是 unknown 证据（不伪装失败/成功）—— read-back 事件照常入账。
    expect(asKind(evidence.records(), "read-back").length).toBe(2);
    expect(asKind(evidence.records(), "reconciliation-verdict").length).toBe(2);
    const beforeSecond = evidence.records();
    // 第二次对账：开放键可重问（append-only 演进 —— 旧事件逐字保留）。
    const secondReadBack = createReadBackDouble(() => ({
      kind: "settled",
      providerRef: "prov-d8",
      settledAt: "2026-12-02T15:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    }));
    const second = await reconcilePayswapExecution({ evidence, readBack: secondReadBack.port, now: "2026-12-02T16:00:00.000Z" });
    expect(second.kind).toBe("reconciled");
    expect(evidence.records().slice(0, beforeSecond.length)).toEqual(beforeSecond);
    expect(asKind(evidence.records(), "read-back").length).toBe(4);
    expect(asKind(evidence.records(), "reconciliation-verdict").filter((v) => v.verdict === "settled").length).toBe(2);
    // 端口缺席 = fail-closed typed 拒绝（无 adapter 即无读回，不猜）—— 零追加。
    const freshEvidence = createPayswapExecutionEvidenceLedger();
    seedLeg(freshEvidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d8c",
      payerPartyKey: "p-3",
      legId: "leg-d8c",
      idempotencyKey: "key-d8c",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    const absent = undefined as unknown as PayswapExecutionReadBackPort;
    const refused = await reconcilePayswapExecution({ evidence: freshEvidence, readBack: absent, now: NOW });
    expect(refused).toMatchObject({ kind: "refused", code: "evidence_readback_unavailable" });
    expect(asKind(freshEvidence.records(), "read-back").length).toBe(0);
  });

  it("D9: local failed + provider settled is a typed contradiction — the money effect is never silently ignored, and reconciliation never writes", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d9",
      payerPartyKey: "p-1",
      legId: "leg-d9",
      idempotencyKey: "key-d9",
      outcome: { kind: "failed", reason: "provider-declined" },
    });
    const readBack = createReadBackDouble(() => ({
      kind: "settled",
      providerRef: "prov-d9",
      settledAt: "2026-12-02T13:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    }));
    const reconciliation = await reconcilePayswapExecution({ evidence, readBack: readBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(reconciliation.kind).toBe("reconciled");
    if (reconciliation.kind !== "reconciled") return;
    expect(reconciliation.legs[0]).toMatchObject({ verdict: "settled", contradiction: true, localOutcome: "failed" });
    // 对账是纯读侧 + 追加：恰一次读回、零提交事件追加（永不写 provider）。
    expect(readBack.calls).toEqual(["key-d9"]);
    expect(asKind(evidence.records(), "leg-submitted").length).toBe(1);
  });

  it("D10: a dangling submission with no provider record closes as no-provider-record — honestly absent, not settled, not failed", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    // 提交后崩溃 —— 无结局事件（localOutcome unobserved）。
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d10",
      payerPartyKey: "p-1",
      legId: "leg-d10",
      idempotencyKey: "key-d10",
    });
    const readBack = createReadBackDouble(() => ({ kind: "no-record" }));
    const reconciliation = await reconcilePayswapExecution({ evidence, readBack: readBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(reconciliation.kind).toBe("reconciled");
    if (reconciliation.kind !== "reconciled") return;
    expect(reconciliation.legs[0]).toMatchObject({
      legId: "leg-d10",
      verdict: "no-provider-record",
      contradiction: true,
      localOutcome: "unobserved",
    });
    // 终结裁决关闭该键 —— 重对账零新事件。
    const before = evidence.records();
    const second = await reconcilePayswapExecution({ evidence, readBack: readBack.port, now: "2026-12-02T15:00:00.000Z" });
    expect(second).toMatchObject({ kind: "reconciled", legs: [] });
    expect(evidence.records().length).toBe(before.length);
  });

  it("D11: open-pending stays open and closes later as a new append — old events are never rewritten", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d11",
      payerPartyKey: "p-1",
      legId: "leg-d11",
      idempotencyKey: "key-d11",
      outcome: { kind: "submitted", providerRef: "prov-d11" },
    });
    const firstReadBack = createReadBackDouble(() => ({ kind: "pending", note: "processing" }));
    const first = await reconcilePayswapExecution({ evidence, readBack: firstReadBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(first.kind).toBe("reconciled");
    if (first.kind !== "reconciled") return;
    expect(first.legs[0]).toMatchObject({ verdict: "open-pending", contradiction: false, localOutcome: "submitted" });
    const afterFirst = evidence.records();
    const secondReadBack = createReadBackDouble(() => ({
      kind: "settled",
      providerRef: "prov-d11",
      settledAt: "2026-12-02T15:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    }));
    const second = await reconcilePayswapExecution({ evidence, readBack: secondReadBack.port, now: "2026-12-02T15:30:00.000Z" });
    expect(second.kind).toBe("reconciled");
    if (second.kind !== "reconciled") return;
    expect(second.legs[0]).toMatchObject({ verdict: "settled", contradiction: false });
    // append-only 演进：第一轮事件逐字保留，第二轮事件追加其后。
    expect(evidence.records().slice(0, afterFirst.length)).toEqual(afterFirst);
    const verdicts = asKind(evidence.records(), "reconciliation-verdict");
    expect(verdicts.map((verdict) => verdict.verdict)).toEqual(["open-pending", "settled"]);
    expect(verdicts[0]!.seq).toBeLessThan(verdicts[1]!.seq);
    expect(asKind(evidence.records(), "read-back").length).toBe(2);
  });

  it("D12: one closing verdict per leg — closed keys are never re-asked, open keys still reconcile", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d12a",
      payerPartyKey: "p-1",
      legId: "leg-d12a",
      idempotencyKey: "key-d12a",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    seedLeg(evidence, {
      operationId: OPERATION_ID,
      authorizationId: "auth-d12b",
      payerPartyKey: "p-2",
      legId: "leg-d12b",
      idempotencyKey: "key-d12b",
      outcome: { kind: "unknown", note: "provider-timeout" },
    });
    const closeReadBack = createReadBackDouble((key): PayswapReadBackOutcome =>
      key === "key-d12a"
        ? { kind: "settled", providerRef: "prov-d12a", settledAt: "2026-12-02T13:00:00.000Z", settledAmount: { value: "10.00", currency: "USD" } }
        : { kind: "unknown", note: "still-unclear" },
    );
    const first = await reconcilePayswapExecution({ evidence, readBack: closeReadBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(first.kind).toBe("reconciled");
    if (first.kind !== "reconciled") return;
    expect(first.legs.find((leg) => leg.idempotencyKey === "key-d12a")).toMatchObject({ verdict: "settled" });
    expect(first.legs.find((leg) => leg.idempotencyKey === "key-d12b")).toMatchObject({ verdict: "indeterminate" });
    // 第二轮：d12a 已终结 —— 绝不再问；d12b 开放 —— 重问并关闭。
    const secondReadBack = createReadBackDouble((key): PayswapReadBackOutcome =>
      key === "key-d12a" ? { kind: "pending", note: "must-not-be-asked" } : { kind: "settled", providerRef: "prov-d12b", settledAt: "2026-12-02T15:00:00.000Z", settledAmount: { value: "10.00", currency: "USD" } },
    );
    const second = await reconcilePayswapExecution({ evidence, readBack: secondReadBack.port, now: "2026-12-02T15:30:00.000Z" });
    expect(second.kind).toBe("reconciled");
    if (second.kind !== "reconciled") return;
    expect(second.legs.map((leg) => leg.idempotencyKey)).toEqual(["key-d12b"]);
    expect(secondReadBack.calls).toEqual(["key-d12b"]);
    expect(asKind(evidence.records(), "read-back").filter((record) => record.idempotencyKey === "key-d12a").length).toBe(1);
  });

  it("D13: consumed-but-never-submitted is legal and final — authorization consumption implies nothing about execution", async () => {
    const evidence = createPayswapExecutionEvidenceLedger();
    expect(
      evidence.append({
        kind: "authorization-consumed",
        at: NOW,
        operationId: OPERATION_ID,
        authorizationId: "auth-d13",
        payerPartyKey: "p-1",
      }),
    ).toMatchObject({ status: "appended" });
    const readBack = createReadBackDouble(() => ({
      kind: "settled",
      providerRef: "prov-d13",
      settledAt: "2026-12-02T13:00:00.000Z",
      settledAmount: { value: "10.00", currency: "USD" },
    }));
    const reconciliation = await reconcilePayswapExecution({ evidence, readBack: readBack.port, now: "2026-12-02T14:00:00.000Z" });
    expect(reconciliation).toMatchObject({ kind: "reconciled", legs: [] });
    // 零读回、零追加：没有提交就没有 provider 交互可对账 —— 阶段非蕴含原样成立。
    expect(readBack.calls).toEqual([]);
    expect(evidence.records().map((record) => record.kind)).toEqual(["authorization-consumed"]);
    expect(evidence.records().some((record) => record.kind === "leg-submitted")).toBe(false);
  });

  it("D14: the full chain is traceable — consume, submit, outcome, read-back and verdict share the leg identity in seq order", async () => {
    const fx = freshSagaFixture(
      createInMemoryExecutionLegPort((legId) => (legId.endsWith(":leg-1") ? "unknown" : "submitted")),
    );
    const run = await fx.saga.executeRoute(sagaInput(fx.candidate, fx.verdict));
    expect(run.kind).toBe("halted");
    const events = fx.evidence.records();
    const unknownOutcome = asKind(events, "leg-outcome").find((record) => record.outcome === "unknown");
    expect(unknownOutcome).toBeDefined();
    if (unknownOutcome === undefined) return;
    const legKey = unknownOutcome.idempotencyKey;
    const legId = unknownOutcome.legId;
    const readBack = createReadBackDouble((key): PayswapReadBackOutcome => {
      // P8 §2B：settled 主张必须携带实际结算额 —— 回放该腿自己的期望金额（对账把
      // 两者比对；金额一致才允许 settled 关闭）。
      const submitted = fx.evidence
        .records()
        .find((record) => record.kind === "leg-submitted" && record.idempotencyKey === key);
      return {
        kind: "settled",
        providerRef: "prov-d14",
        settledAt: "2026-12-02T13:00:00.000Z",
        settledAmount:
          submitted === undefined ? { value: "10.00", currency: "USD" } : { ...submitted.amount },
      };
    });
    const reconciliation = await reconcilePayswapExecution({
      evidence: fx.evidence,
      readBack: readBack.port,
      now: "2026-12-02T14:00:00.000Z",
    });
    expect(reconciliation.kind).toBe("reconciled");
    if (reconciliation.kind !== "reconciled") return;
    const legRow = reconciliation.legs.find((leg) => leg.idempotencyKey === legKey);
    expect(legRow).toBeDefined();
    if (legRow === undefined) return;
    expect(legRow).toMatchObject({ legId, verdict: "settled", contradiction: false, localOutcome: "unknown" });
    // 全链事件：consume → submit → outcome → read-back → verdict，seq 严格递增；
    // 非消费事件共享 idempotencyKey；提交/结局共享消费的 (operationId, authorizationId)。
    const consume = asKind(fx.evidence.records(), "authorization-consumed").find(
      (record) => record.authorizationId === unknownOutcome.authorizationId,
    );
    expect(consume).toBeDefined();
    if (consume === undefined) return;
    const chain = fx.evidence
      .records()
      .filter((record) => record.kind !== "authorization-consumed")
      .filter((record): record is Extract<PayswapEvidenceEventRecord, { kind: "leg-submitted" | "leg-outcome" | "read-back" | "reconciliation-verdict" }> => record.idempotencyKey === legKey);
    expect(chain.map((record) => record.kind)).toEqual([
      "leg-submitted",
      "leg-outcome",
      "read-back",
      "reconciliation-verdict",
    ]);
    expect(consume.seq).toBeLessThan(chain[0]!.seq);
    for (let index = 1; index < chain.length; index += 1) {
      expect(chain[index]!.seq).toBeGreaterThan(chain[index - 1]!.seq);
    }
    expect(chain[0]).toMatchObject({ operationId: OPERATION_ID, authorizationId: consume.authorizationId });
    // 裁决引用在册 read-back 事件。
    expect(legRow.readBackEventId).toBe(chain[2]!.seq);
    // 对照腿（local submitted + provider settled）：一致、无矛盾。
    const otherRow = reconciliation.legs.find((leg) => leg.idempotencyKey !== legKey);
    expect(otherRow).toMatchObject({ verdict: "settled", contradiction: false, localOutcome: "submitted" });
  });
});
