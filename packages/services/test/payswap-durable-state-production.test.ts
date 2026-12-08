/**
 * PaySwap P8 wave D3 —— durable 生产装配的法则证明（shared CONTRACT「P8 wave D3」；
 * 2026-12-06 立法；RED 电池先行）。
 *
 * 被测法则：
 * 1. **单一生产装配**：createPayswapDurableStateProduction({ dataRoot }) 打开恰一
 *    durable state store（固定路径 `<dataRoot>/payswap/payswap-state.sqlite`）并
 *    绑定 durable 执行证据账本；生产 saga 构造半只收 authority/ledger/port ——
 *    evidence 恒为装配持有的 durable 适配器（生产调用方没有替代账本参数面）。
 * 2. **重启存活**：close 后重开同库，已入账意图与执行证据（authorization-consumed /
 *    leg-submitted / leg-outcome）原样可读，锚与哈希链完整。
 * 3. **生产对账**：reconcileExecution 消费同一 durable 账本，追加 read-back +
 *    reconciliation-verdict；关闭裁决后同键不再重问；重启后仍可读。
 * 4. **篡改 fail-closed**：裸 sqlite 篡改一行 payload → readEvidence 返回
 *    evidence_chain_tampered；evidence.records() 抛 typed；生产对账返回同名 typed
 *    拒绝且**零 read-back 端口调用**。
 *
 * RED（base 79c9af67）：createPayswapDurableStateProduction 尚未导出 —— 本电池以
 * 模块导入/not-a-function 失败呈现（诚实 RED：特征缺席）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPayswapGrantLedger,
  type PayswapOpportunityCandidate,
} from "@zcode/shared/payswap";
import {
  assemblePayswapIntentGrantMint,
  createPayswapDurableStateProduction,
  createPayswapExecutionAuthority,
  discoverPayswapOpportunities,
  evaluatePayswapRoutes,
  isPayswapEvidenceChainTamperedError,
  type PayswapCapabilityRecord,
  type PayswapEligibilityAnswer,
  type PayswapExecutionLegOutcome,
  type PayswapExecutionLegPort,
  type PayswapExecutionLegSubmission,
  type PayswapRouteVerdict,
} from "@zcode/services/node";

const NOW = "2026-12-06T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p8d3";
const OPERATION_ID = "op-p8d3-1";

const createdDirs: string[] = [];

afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function freshDataRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p8d3-"));
  createdDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 执行 fixture（P7-C 电池同款公开面链：发现 → 裁决 → 装配 grant → gate → saga）
// ---------------------------------------------------------------------------

function eligibleAnswer(): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: true,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [],
  };
}

function senderRecord(connectionId: string): PayswapCapabilityRecord {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p8d3", hasCapabilityEvidence: true },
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

/** 三方有向环（50/40/30 → 两条 residual 腿：p-1 20、p-2 10；p-3 全抵消）。 */
function cycleTrio() {
  return [
    obligation(sendIntent({ intentId: "p8d3-a", principalId: "p-1", recipientId: "p-2", value: "50.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p8d3-b", principalId: "p-2", recipientId: "p-3", value: "40.00" }), "5.00"),
    obligation(sendIntent({ intentId: "p8d3-c", principalId: "p-3", recipientId: "p-1", value: "30.00" }), "5.00"),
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
  expect(candidate.settlementRoute?.legs.length).toBe(2);
  return candidate;
}

function routeVerdictFor(candidate: PayswapOpportunityCandidate): PayswapRouteVerdict {
  const route = candidate.settlementRoute;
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

function appendGrantsForRoutePayers(
  ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"],
  minter: ReturnType<typeof createPayswapGrantLedger>["minter"],
  candidate: PayswapOpportunityCandidate,
): void {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  for (const payerPrincipalId of ["p-1", "p-2", "p-3"]) {
    const payerLegs = route.legs.filter(
      (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === payerPrincipalId,
    );
    if (payerLegs.length === 0) continue;
    const payerObligation = candidate.obligations.find((o) => o.payerPartyKey === payerPrincipalId);
    if (payerObligation === undefined) throw new Error(`no obligation for payer ${payerPrincipalId}`);
    const partyRow = candidate.partyOutcomes.find((p) => p.partyKey === payerPrincipalId);
    if (partyRow === undefined) throw new Error(`no party outcome for payer ${payerPrincipalId}`);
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
    ledger.appendApprovedGrant(minter.mintApprovedGrant(assembled.mint));
  }
}

function createInMemoryExecutionLegPort(): {
  readonly port: PayswapExecutionLegPort;
  readonly submissions: PayswapExecutionLegSubmission[];
} {
  const submissions: PayswapExecutionLegSubmission[] = [];
  const outcomesByKey = new Map<string, PayswapExecutionLegOutcome>();
  const port: PayswapExecutionLegPort = {
    submitLeg: async (submission) => {
      const existing = outcomesByKey.get(submission.idempotencyKey);
      if (existing !== undefined) return existing;
      const outcome: PayswapExecutionLegOutcome = {
        kind: "submitted",
        providerRef: `prov-${submission.legId}`,
      };
      outcomesByKey.set(submission.idempotencyKey, outcome);
      submissions.push({ ...submission });
      return outcome;
    },
  };
  return { port, submissions };
}

function executionFixture(port: PayswapExecutionLegPort) {
  const candidate = discoverCycleCandidate();
  const verdict = routeVerdictFor(candidate);
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  appendGrantsForRoutePayers(handle.ledger, handle.minter, candidate);
  const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
  const sagaInput = {
    now: NOW,
    attemptedIntent: { intentId: "p8d3-a", intentRevision: 1 },
    decisionRecord: candidate,
    evidence: [{ evidenceRef: "ev-p-2", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
    routeVerdict: verdict,
    operationId: OPERATION_ID,
  };
  return { candidate, verdict, handle, authority, port, sagaInput };
}

describe("P8 wave D3 — durable production assembly (store ownership, restart, durable saga, tamper)", () => {
  it("D3-S1: the production assembly opens exactly the fixed `<dataRoot>/payswap/payswap-state.sqlite` store", async () => {
    const dataRoot = await freshDataRoot();
    const production = createPayswapDurableStateProduction({ dataRoot });
    try {
      const expectedPath = join(dataRoot, "payswap", "payswap-state.sqlite");
      expect(production.databasePath).toBe(expectedPath);
      expect(existsSync(expectedPath)).toBe(true);
      // 生产面绑定 same store 的 durable 证据半 —— 构造面没有 evidence 参数。
      expect(production.evidence.read()).toEqual({ status: "ok", records: [] });
    } finally {
      production.close();
    }
  });

  it("D3-S2: state survives restart — declared intents and the production-saga evidence chain are intact after close/reopen", async () => {
    const dataRoot = await freshDataRoot();
    const { authority, handle, port, sagaInput } = executionFixture(createInMemoryExecutionLegPort().port);

    const first = createPayswapDurableStateProduction({ dataRoot });
    expect(
      first.store.declareIntent({
        principalId: "p-1",
        intentId: "p8d3-a",
        intentRevision: 1,
        factsDigest: "facts-p8d3-a",
        declaredAt: NOW,
      }),
    ).toMatchObject({ status: "declared" });
    // 生产 saga 构造半：只收 authority/ledger/port（evidence 恒为 durable 适配器）。
    const saga = first.createExecutionSaga({ authority, ledger: handle.ledger, port });
    const outcome = await saga.executeRoute(sagaInput);
    expect(outcome.kind).toBe("executed");
    const before = first.readEvidence();
    expect(before.status).toBe("ok");
    if (before.status !== "ok") return;
    // 2 条腿 ×（authorization-consumed + leg-submitted + leg-outcome）= 6 条。
    expect(before.records.map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "leg-outcome",
      "authorization-consumed",
      "leg-submitted",
      "leg-outcome",
    ]);
    first.close();

    const reopened = createPayswapDurableStateProduction({ dataRoot });
    try {
      expect(reopened.store.listIntents({ principalId: "p-1" })).toEqual([
        {
          principalId: "p-1",
          intentId: "p8d3-a",
          intentRevision: 1,
          factsDigest: "facts-p8d3-a",
          declaredAt: NOW,
        },
      ]);
      const after = reopened.readEvidence();
      expect(after.status).toBe("ok");
      if (after.status !== "ok") return;
      expect(after.records).toEqual(before.records);
    } finally {
      reopened.close();
    }
  });

  it("D3-S3: the production reconciliation consumes the durable ledger, appends read-back/verdict events and closes keys (restart keeps them)", async () => {
    const dataRoot = await freshDataRoot();
    const { authority, handle, port, sagaInput } = executionFixture(createInMemoryExecutionLegPort().port);
    const production = createPayswapDurableStateProduction({ dataRoot });
    const saga = production.createExecutionSaga({ authority, ledger: handle.ledger, port });
    expect((await saga.executeRoute(sagaInput)).kind).toBe("executed");

    const readBackCalls: string[] = [];
    const readBack = {
      readBackLeg: async ({ idempotencyKey }: { idempotencyKey: string }) => {
        readBackCalls.push(idempotencyKey);
        // P8 §2B：settled 主张必须携带实际结算额 —— 回放该腿自己的期望金额
        // （证据账本里的 leg-submitted；对账把两者比对后才允许 settled 关闭）。
        const submitted = production.readEvidence();
        const submittedRecord =
          submitted.status === "ok"
            ? submitted.records.find(
                (record) =>
                  record.kind === "leg-submitted" && record.idempotencyKey === idempotencyKey,
              )
            : undefined;
        return {
          kind: "settled" as const,
          providerRef: `provider-${idempotencyKey}`,
          settledAt: NOW,
          ...(submittedRecord !== undefined
            ? { settledAmount: { value: submittedRecord.amount.value, currency: submittedRecord.amount.currency } }
            : {}),
        };
      },
    };
    const reconciled = await production.reconcileExecution({ readBack, now: NOW });
    expect(reconciled.kind).toBe("reconciled");
    if (reconciled.kind !== "reconciled") return;
    expect(reconciled.legs).toHaveLength(2);
    expect(reconciled.legs.every((leg) => leg.verdict === "settled")).toBe(true);
    expect(readBackCalls).toHaveLength(2);
    const second = await production.reconcileExecution({ readBack, now: NOW });
    expect(second).toMatchObject({ kind: "reconciled" });
    if (second.kind !== "reconciled") return;
    // 关闭裁决（settled）后同键不再重问。
    expect(second.legs).toHaveLength(0);
    expect(readBackCalls).toHaveLength(2);
    production.close();

    const reopened = createPayswapDurableStateProduction({ dataRoot });
    try {
      const records = reopened.readEvidence();
      expect(records.status).toBe("ok");
      if (records.status !== "ok") return;
      expect(records.records.filter((record) => record.kind === "read-back")).toHaveLength(2);
      expect(records.records.filter((record) => record.kind === "reconciliation-verdict")).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  it("D3-S4: tampering the durable payload fails closed — readEvidence refuses, records() throws, and reconciliation refuses with zero read-back calls", async () => {
    const dataRoot = await freshDataRoot();
    const { authority, handle, port, sagaInput } = executionFixture(createInMemoryExecutionLegPort().port);
    const production = createPayswapDurableStateProduction({ dataRoot });
    const saga = production.createExecutionSaga({ authority, ledger: handle.ledger, port });
    expect((await saga.executeRoute(sagaInput)).kind).toBe("executed");
    production.close();

    const databasePath = join(dataRoot, "payswap", "payswap-state.sqlite");
    const raw = new DatabaseSync(databasePath);
    try {
      const row = raw.prepare("SELECT payload FROM payswap_evidence WHERE seq = 1").get() as
        | { payload: string }
        | undefined;
      expect(row).toBeDefined();
      if (row === undefined) return;
      const tampered = row.payload.replace('"at":"', '"at":"tampered-');
      expect(tampered).not.toBe(row.payload);
      raw.prepare("UPDATE payswap_evidence SET payload = ? WHERE seq = 1").run(tampered);
    } finally {
      raw.close();
    }

    const reopened = createPayswapDurableStateProduction({ dataRoot });
    try {
      expect(reopened.readEvidence()).toEqual({ status: "refused", code: "evidence_chain_tampered" });
      let thrown: unknown;
      try {
        reopened.evidence.records();
      } catch (error) {
        thrown = error;
      }
      expect(isPayswapEvidenceChainTamperedError(thrown)).toBe(true);
      const readBackCalls: string[] = [];
      const refused = await reopened.reconcileExecution({
        readBack: {
          readBackLeg: async ({ idempotencyKey }: { idempotencyKey: string }) => {
            readBackCalls.push(idempotencyKey);
            return { kind: "settled" as const, providerRef: "must-not-be-asked", settledAt: NOW };
          },
        },
        now: NOW,
      });
      expect(refused).toEqual({ kind: "refused", code: "evidence_chain_tampered" });
      expect(readBackCalls).toHaveLength(0);
    } finally {
      reopened.close();
    }
  });
});
