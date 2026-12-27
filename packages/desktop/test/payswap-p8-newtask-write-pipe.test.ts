/**
 * PaySwap P8 §6 —— New Task 写管线的桌面端到端装配旅程（handoff TL 设计；
 * payswap-p8d3-production-journey.test.ts 同族装配风格）。
 *
 * 证明的路径（零绕过装配；无 Electron —— 本 battery 只装配受监督运行时）：
 * `createPayswapDesktopAccountRuntime`（writeExecution 注入面）→ 桥 serve →
 * `submit_provider_write` op → 桥 face → host 链（权威决策记录 → 绑定 → 规划 → 恢复
 * → 租约 → durable put → saga → 权威读回对账）→ 五臂 typed 结局 → durable 事实。
 *
 * 被测法则：
 * 1. **端到端执行**：桥调用到达 saga（fake adapter 收到规划派生的提交命令 —— 幂等键
 *    = tuple 腿键、金额 = 规划金额、零凭据零 raw endpoint 面），plan → dispatch →
 *    evidence（authorization-consumed → leg-submitted → leg-outcome）→ read-back →
 *    reconciliation-verdict 全序入册，结局 = reconciled + settled。
 * 2. **审批前置**：无已批准 proposal 覆盖 = approval_required（零 adapter 调用、零
 *    证据行、零规划行 —— 永不执行）。
 * 3. **绑定拒绝**：引用不绑定权威记录 = typed 拒绝、零 provider 触达。
 * 4. **租约互斥**：他方持有租约 = operation_in_flight typed 拒绝、零 provider 触达。
 * 5. **exactly-once 重放**：同一请求重问 = 在册终局 + 在册腿投影；adapter 恰一次
 *    提交 —— 第二问零 provider 触达。
 * 6. **服务端永不接受第二个写面**：writeExecution 缺席 → 写面不接线（诚实
 *    reader_error）；桥请求闭集恰一个写 op（第二个写名字在判别联合层即死）。
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  PAYSWAP_READER_BRIDGE_REQUEST_KIND,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapGrantLedger,
  createPayswapProviderAdapterRegistry,
  payswapLegIdempotencyKey,
  payswapReaderBridgeRequestSchema,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapCapabilityRecord,
  type PayswapFinancialIntent,
  type PayswapGrantRecord,
  type PayswapOperationRequest,
} from "@zcode/shared/payswap";
import { createPayswapReaderBridgeClient } from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import type {
  PayswapDesktopAccountRuntime,
} from "../src/main/payswap/accountRuntimeWiring.js";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";
import type { PayswapDesktopWriteExecutionDependencies } from "../src/main/payswap/writeExecutionFace.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-12-08T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-write" };
const PRIMARY_INTENT_ID = "77777771-7777-7e71-9abc-0123456789ab";

const createdDirs: string[] = [];
const disposals: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setDataBaseDir(null);
  const pending = disposals.splice(0);
  for (const dispose of pending.reverse()) {
    await dispose();
  }
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// 装配（真实桥服务端 + 真实 intent 运行时 + 真实 durable 装配 + 注入面）
// ---------------------------------------------------------------------------

function pairedPorts() {
  const listeners: [Set<(m: unknown) => void>, Set<(m: unknown) => void>] = [new Set(), new Set()];
  function makeSide(self: 0 | 1) {
    return {
      post(message: unknown) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[self === 0 ? 1 : 0]) listener(payload);
        });
      },
      subscribe(listener: (m: unknown) => void) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return [makeSide(0), makeSide(1)] as const;
}

/**
 * 已佐证的能力条目：结算腿的每个约束维度（currency / purpose / recipientKind）都必须
 * 由**结构化同维度 restriction** 作答 —— 能力记录是 provider read-back 的证据，某维度
 * 无 restriction = eligibility_constraint_unevidenced（unknown = unavailable，不乐观
 * 默认），腿永不绿、P7 执行权威 stage 5 拒绝。allow 名单 = 本 battery 的事实。
 */
function evidencedOperation(operation: string): PayswapCapabilityRecord["operations"][number] {
  return {
    operation,
    status: "enabled",
    restrictions: [
      { kind: "currency", allow: ["USD"] },
      { kind: "purpose", allow: ["family_support"] },
      { kind: "recipientKind", allow: ["verified-recipient"] },
    ],
  };
}

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return {
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 3,
    declaredAt: NOW,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "acct_1",
      hasCapabilityEvidence: true,
    },
    operations: [
      evidencedOperation("collections.read"),
      evidencedOperation("transfers.create"),
      evidencedOperation("collections.create"),
    ],
  };
}

function recipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: {
      evidenceRef: `ev-${recipientId}`,
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0]!,
      verifiedAt: NOW,
    },
    acceptances: [{ rail: { class: "psp_internal" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

/** 对手方 send intent（其他主体在其自身 scope 已声明 —— wave V7 聚合读取半的产物）。 */
function counterpartyIntent(): {
  intent: PayswapFinancialIntent;
  scope: { principalId: string; workspaceKey: string };
} {
  return {
    intent: {
      schemaVersion: 1,
      revision: 1,
      intentId: "77777772-7777-7e72-9abc-0123456789ab",
      createdAt: NOW,
      principalId: "party-w2",
      kind: "send",
      amount: { value: "40.00", currency: "USD" },
      purpose: { code: "family_support" },
      sender: {
        principalId: "party-w2",
        connectionId: "conn-w2",
        providerId: "stripe",
        capabilityRevision: 3,
      },
      recipient: {
        kind: "verified-recipient-ref",
        recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        evidenceRef: "ev-local-principal",
        verifiedAt: NOW,
      },
      operation: "collections.read",
      rail: { class: "card" },
      privacy: "standard",
    },
    scope: { principalId: "party-w2", workspaceKey: "ws-write" },
  };
}

interface WritePipeFixture {
  readonly runtime: PayswapDesktopAccountRuntime;
  readonly client: ReturnType<typeof createPayswapReaderBridgeClient>;
  readonly submitted: Array<Record<string, unknown>>;
  /** discovery 之后由测试填充（写宿主链的注入面读这里 —— lazy holder）。 */
  mutable: {
    ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"] | null;
    proposals: ReturnType<typeof createPayswapApprovalFlow>["proposals"] | null;
  };
}

/**
 * 合法的独立写请求（契约 schema 形状合法 —— 仅用于「face 未接线 → 诚实 reader_error」
 * 臂：服务端在 deep 校验之后答 reader_error；畸形请求在法则 4 下被静默忽略）。
 */
function validWriteRequest(): PayswapOperationRequest {
  const intent = { intentId: PRIMARY_INTENT_ID, intentRevision: 1, routeId: "rt-standalone", legId: "leg-standalone", factsDigest: "facts-standalone" };
  return {
    contractVersion: "5.2.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    principal: { principalId: SCOPE.principalId, workspaceId: SCOPE.workspaceKey },
    account: { connectionId: "conn-w1", providerAccountId: "acct_1", capabilityRevision: 3 },
    subject: {
      kind: "outbound",
      money: { value: "60.00", currency: "USD" },
      beneficiary: { beneficiaryId: "party-w2", revision: 2 },
    },
    fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
    intent,
    authorization: { authorizationId: "auth-standalone", grantId: "auth-standalone", grantSequence: 1 },
    approval: { approvalId: "apv-standalone", cardDigest: "0".repeat(64) },
    idempotency: { key: payswapLegIdempotencyKey({ intentId: intent.intentId, intentRevision: 1 }, intent.legId), derivationVersion: 1 },
    requestedAt: NOW,
  };
}

function assembleWritePipe(options: { readonly withWriteFace: boolean; readonly mismatch?: boolean }): WritePipeFixture {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8-newtask-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  const submitted: Array<Record<string, unknown>> = [];
  const fixture: WritePipeFixture = {
    runtime: null as unknown as PayswapDesktopAccountRuntime,
    client: null as unknown as ReturnType<typeof createPayswapReaderBridgeClient>,
    submitted,
    mutable: { ledger: null, proposals: null },
  };
  const writeExecution: PayswapDesktopWriteExecutionDependencies | undefined = options.withWriteFace
    ? {
        now: () => NOW,
        grantLedger: () => {
          if (fixture.mutable.ledger === null) throw new Error("test assembly: ledger not ready");
          return fixture.mutable.ledger;
        },
        approvalProposals: () => {
          if (fixture.mutable.proposals === null) throw new Error("test assembly: proposals not ready");
          return fixture.mutable.proposals();
        },
        resolveAdapterRegistry: () => {
          const registry = createPayswapProviderAdapterRegistry();
          registry.register({
            provider: "stripe",
            supportedOperations: ["transfers.create", "collections.create"],
            async submit(command) {
              submitted.push(command as unknown as Record<string, unknown>);
              return {
                kind: "submitted",
                providerRef: { canonicalKind: "transfer", providerObjectId: "tr_w1" },
                providerStatus: "pending",
                acknowledgedAt: NOW,
              };
            },
            async readBack(ref) {
              // 按幂等键定位的权威读回 —— 返回与提交金额一致的 settled（fake adapter：
              // 金额取自规划派生的提交命令，而非测试硬编码 —— 对账面比的是提交金额）。
              void ref;
              const last = submitted.at(-1) as { amount?: { value: string; currency: string } } | undefined;
              if (last?.amount === undefined) throw new Error("fake adapter: read-back before any submission");
              return {
                kind: "settled",
                providerRef: { canonicalKind: "transfer", providerObjectId: "tr_w1" },
                providerStatus: "paid",
                settledAt: NOW,
                settledAmount: { value: options.mismatch ? "0.01" : last.amount.value, currency: last.amount.currency },
              };
            },
          });
          return registry;
        },
        resolveConnectionFacts: (connectionId) =>
          connectionId === "conn-w1"
            ? {
                mode: "test" as const,
                providerId: "stripe",
                status: "connected" as const,
                capability: capabilityRecord(connectionId),
              }
            : null,
        resolveBeneficiary: (input) =>
          input.recipientId === "party-w2"
            ? {
                beneficiaryId: "party-w2",
                revision: input.revision,
                verified: true,
                payoutEligible: true,
                destinationKind: "connect_account",
                providerDestinationId: "acct_connected_9",
              }
            : null,
      }
    : undefined;
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: {
        async request() {
          throw new Error("unexpected provider transport call");
        },
      },
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentRuntimeOptions: {
      now: () => NOW,
      idMinter: (() => {
        let n = 0;
        return () => `77777770-7777-7e70-9abc-${String(++n).padStart(12, "0")}`;
      })(),
    },
    intentResolvers: {
      resolvePrincipal: (sessionId: string) => (sessionId === "sess-w" ? SCOPE : null),
      resolveSenderCapability: (senderConnectionId: string) => capabilityRecord(senderConnectionId),
      resolveRecipientEvidence: (recipientId: string) =>
        recipientId.startsWith("party-") || recipientId === PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID
          ? recipientEvidence(recipientId)
          : null,
      resolveCounterpartyIntents: () => [counterpartyIntent()],
    },
    ...(writeExecution === undefined ? {} : { writeExecution }),
  });
  const [serverPort, clientPort] = pairedPorts();
  const server = runtime.serve(serverPort);
  disposals.push(() => server.stop());
  disposals.push(() => runtime.dispose());
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  disposals.push(() => client.dispose());
  fixture.runtime = runtime;
  fixture.client = client;
  return fixture;
}

// ---------------------------------------------------------------------------
// discovery → 授权（真实批准流）→ 请求构造
// ---------------------------------------------------------------------------

interface RouteFacts {
  readonly intentId: string;
  readonly routeId: string;
  readonly legId: string;
  readonly factsDigest: string;
  readonly amountValue: string;
  readonly amountCurrency: string;
  readonly providerOperation: string;
  readonly capabilityRevision: number;
}

async function discoverResidualLeg(
  client: ReturnType<typeof createPayswapReaderBridgeClient>,
): Promise<RouteFacts> {
  const compiled = await client.compileIntent(
    {
      description: "send 100.00 USD to party-w2",
      kind: "send",
      amount: "100.00",
      currency: "USD",
      senderConnectionId: "conn-w1",
      recipientId: "party-w2",
      // 写管线法则：权威腿的 providerOperation = survivor intent 的有效操作。映射 v1 的
      // kind→操作全是读半操作（send → collections.read）—— 可执行的腿必须在 compile 时
      // 显式提名写操作，且提名须被 sender 能力记录佐证（否则 compile 答
      // intent_operation_unsupported；未提名的腿对写请求恒答 binding_operation_mismatch）。
      operation: "transfers.create",
      purpose: { code: "family_support" },
    },
    "sess-w",
    SCOPE,
  );
  expect(compiled.kind).toBe("compiled");
  if (compiled.kind !== "compiled") throw new Error("expected compiled");
  const outcome = await client.discoverOpportunities(compiled.intentId, "sess-w", SCOPE);
  expect(outcome.kind).toBe("opportunities");
  if (outcome.kind !== "opportunities") throw new Error("expected opportunities");
  const candidate = outcome.opportunities.find(
    (row) => row.settlementMode === "route_legs" && row.settlementRoute !== null,
  );
  expect(candidate, JSON.stringify(outcome.opportunities.map((row) => ({ state: row.state, kind: row.kind, mode: row.settlementMode, infeasibility: row.infeasibilityCodes })), null, 1)).toBeDefined();
  if (candidate === undefined || candidate.settlementRoute === null) {
    throw new Error("no route_legs candidate");
  }
  const route = candidate.settlementRoute;
  const leg = route.legs.find(
    (row) => row.payer.kind === "connected-account" && row.payer.principalId === SCOPE.principalId,
  );
  expect(leg).toBeDefined();
  if (leg === undefined) throw new Error("no connected-account leg for the primary payer");
  // 前提自证：发现的权威腿必须携带可执行的写操作（否则写请求恒答
  // binding_operation_mismatch —— 绑定法则第 6 项，绝不对读半腿执行写）。
  expect(leg.providerOperation).toBe("transfers.create");
  const obligation = candidate.obligations.find((row) => row.intentId === compiled.intentId);
  if (obligation === undefined) throw new Error("no obligation for the primary intent");
  return {
    intentId: compiled.intentId,
    routeId: route.routeId,
    legId: leg.legId,
    factsDigest: obligation.factsDigest,
    amountValue: leg.amount.value,
    amountCurrency: leg.amount.currency,
    providerOperation: leg.providerOperation,
    capabilityRevision:
      leg.payer.kind === "connected-account" ? leg.payer.capabilityRevision : 3,
  };
}

/** 真实批准流：tuple 发卡 → 一次性 challenge → 验证过的批准事件 → grant 铸造。 */
function approveThroughFlow(tuple: PayswapAuthorizationTuple): {
  grant: PayswapGrantRecord;
  proposalId: string;
  ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"];
  proposals: () => ReturnType<typeof createPayswapApprovalFlow>["proposals"] extends () => infer P ? P : never;
} {
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const flow = createPayswapApprovalFlow({
    now: () => NOW_MS,
    challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
    financialMode: () => ({ active: true }),
    ledger: handle.ledger,
    minter: handle.minter,
    trustedAppOrigins: ["http://localhost:5173"],
  });
  const issued = flow.issueProposal({
    tuple,
    workspaceId: SCOPE.workspaceKey,
    target: { kind: "card_instance", webContentsId: 1, principal: SCOPE.principalId },
  });
  expect(issued.status).toBe("issued");
  if (issued.status !== "issued") throw new Error("expected issued proposal");
  const resolution = flow.resolveApproval({
    event: {
      proposalId: issued.proposal.proposalId,
      challengeId: issued.cardPayload.challenge.challengeId,
      challengeSecret: issued.cardPayload.challenge.secret,
      decision: "approve",
    },
    sender: {
      kind: "desktop_frame",
      webContentsId: 1,
      isMainFrame: true,
      frameUrl: "http://localhost:5173/index.html",
    },
  });
  expect(resolution.status).toBe("approved");
  if (resolution.status !== "approved") throw new Error("expected approved");
  return {
    grant: resolution.grant,
    proposalId: issued.proposal.proposalId,
    ledger: handle.ledger,
    proposals: () => flow.proposals(),
  };
}

/** 结算腿的授权 tuple（与 discoverResidualLeg 的事实同源）。 */
function authorizationTupleFor(facts: RouteFacts): PayswapAuthorizationTuple {
  return {
    principal: SCOPE.principalId,
    source: { connectionId: "conn-w1", accountId: "acct_1" },
    recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
    amount: { value: facts.amountValue, currency: facts.amountCurrency },
    purpose: "family_support",
    route: {
      legs: [
        {
          legId: facts.legId,
          provider: "stripe",
          recipientId: "party-w2",
          amount: facts.amountValue,
          currency: facts.amountCurrency,
          idempotencyKey: payswapLegIdempotencyKey(
            { intentId: facts.intentId, intentRevision: 1 },
            facts.legId,
          ),
        },
      ],
    },
    fees: { maxTotalFees: "1.00" },
    intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
    expiresAt: NOW_MS + 3_600_000,
  };
}

/**
 * 未铸 grant 的引用替身 —— 供「引用逐项绑定权威记录、只差授权事实」的臂使用
 *（authorizationId 任意：grant 缺席本身是该臂的前提）。
 */
function unapprovedGrantRef(tuple: PayswapAuthorizationTuple): PayswapGrantRecord {
  return {
    authorizationId: "auth-unapproved",
    sequence: 1,
    tuple,
    tupleDigest: payswapTupleDigest(tuple),
    principal: SCOPE.principalId,
    workspaceId: SCOPE.workspaceKey,
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 3_600_000,
    status: "approved" as never,
  } as unknown as PayswapGrantRecord;
}

function buildRequest(facts: RouteFacts, tuple: PayswapAuthorizationTuple, grant: PayswapGrantRecord): PayswapOperationRequest {
  const tupleLeg = tuple.route.legs.find((row) => row.legId === facts.legId);
  if (tupleLeg === undefined) throw new Error("tuple does not carry the route leg");
  return {
    contractVersion: "5.2.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    principal: { principalId: SCOPE.principalId, workspaceId: SCOPE.workspaceKey },
    account: {
      connectionId: tuple.source.connectionId,
      providerAccountId: tuple.source.accountId,
      capabilityRevision: facts.capabilityRevision,
    },
    subject: {
      kind: "outbound",
      money: { value: facts.amountValue, currency: facts.amountCurrency },
      beneficiary: { beneficiaryId: "party-w2", revision: 2 },
    },
    fees: { basis: "none", amount: { value: "0.00", currency: facts.amountCurrency }, disclosedAt: NOW },
    intent: {
      intentId: tuple.intent!.intentId,
      intentRevision: tuple.intent!.intentRevision,
      routeId: facts.routeId,
      legId: facts.legId,
      factsDigest: facts.factsDigest,
    },
    authorization: {
      authorizationId: grant.authorizationId,
      grantId: grant.authorizationId,
      grantSequence: grant.sequence,
    },
    approval: { approvalId: "apv-pending", cardDigest: payswapTupleDigest(tuple) },
    idempotency: { key: tupleLeg.idempotencyKey, derivationVersion: 1 },
    requestedAt: NOW,
  };
}

describe("P8 §6 — New Task write pipe through the desktop bridge (end-to-end law battery)", () => {
  it("drives the host chain end to end: plan → dispatch → evidence → read-back → reconciliation (reconciled + settled)", async () => {
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const idempotencyKey = payswapLegIdempotencyKey(
      { intentId: facts.intentId, intentRevision: 1 },
      facts.legId,
    );
    const tuple: PayswapAuthorizationTuple = {
      principal: SCOPE.principalId,
      source: { connectionId: "conn-w1", accountId: "acct_1" },
      recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
      amount: { value: facts.amountValue, currency: facts.amountCurrency },
      purpose: "family_support",
      route: {
        legs: [
          {
            legId: facts.legId,
            provider: "stripe",
            recipientId: "party-w2",
            amount: facts.amountValue,
            currency: facts.amountCurrency,
            idempotencyKey,
          },
        ],
      },
      fees: { maxTotalFees: "1.00" },
      intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
      expiresAt: NOW_MS + 3_600_000,
    };
    const approved = approveThroughFlow(tuple);
    fixture.mutable.ledger = approved.ledger;
    fixture.mutable.proposals = approved.proposals;
    const request = buildRequest(facts, tuple, approved.grant);

    const outcome = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "reconciled" });
    if (outcome.kind !== "reconciled") return;
    expect(outcome.finalStatus.status).toBe("settled");
    expect(outcome.finalStatus.settled).toBe(true);
    expect(outcome.legs).toHaveLength(1);
    expect(outcome.legs[0]).toMatchObject({
      legId: facts.legId,
      idempotencyKey,
      payerPrincipalId: SCOPE.principalId,
      outcome: "submitted",
      providerRef: "tr_w1",
    });
    expect(outcome.reconciledLegs[0]).toMatchObject({
      legId: facts.legId,
      verdict: "settled",
      contradiction: false,
    });

    // fake adapter 收到的提交命令 = 规划派生（幂等键 + 金额；零凭据零 raw endpoint 面）。
    expect(fixture.submitted).toHaveLength(1);
    const command = fixture.submitted[0]!;
    expect(command.idempotencyKey).toBe(idempotencyKey);
    expect(command.amount).toEqual({ value: facts.amountValue, currency: facts.amountCurrency });
    expect(command.operation).toBe("transfers.create");
    expect(command.principalId).toBe(SCOPE.principalId);
    for (const key of Object.keys(command)) {
      expect(key.toLowerCase()).not.toContain("credential");
      expect(key.toLowerCase()).not.toContain("secret");
    }

    // durable 事实：evidence 全序 + 规划与派发收悉 + 租约释放。
    const durable = fixture.runtime.durableState;
    const records = durable.readEvidence();
    expect(records.status).toBe("ok");
    if (records.status !== "ok") return;
    expect(records.records.map((row) => row.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "leg-outcome",
      "read-back",
      "reconciliation-verdict",
    ]);
    expect(durable.plannedOperations.lookup(idempotencyKey)).toMatchObject({
      idempotencyKey,
      operation: "transfers.create",
      provider: "stripe",
    });
    expect(durable.plannedOperations.dispatch(idempotencyKey)).toMatchObject({
      providerRef: { canonicalKind: "transfer", providerObjectId: "tr_w1" },
    });
    expect(durable.reservations.holdings().has(idempotencyKey)).toBe(false);
  });

  it("answers approval_required and never executes when no approved proposal covers the planned operation", async () => {
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const idempotencyKey = payswapLegIdempotencyKey(
      { intentId: facts.intentId, intentRevision: 1 },
      facts.legId,
    );
    const tuple: PayswapAuthorizationTuple = {
      principal: SCOPE.principalId,
      source: { connectionId: "conn-w1", accountId: "acct_1" },
      recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
      amount: { value: facts.amountValue, currency: facts.amountCurrency },
      purpose: "family_support",
      route: {
        legs: [
          {
            legId: facts.legId,
            provider: "stripe",
            recipientId: "party-w2",
            amount: facts.amountValue,
            currency: facts.amountCurrency,
            idempotencyKey,
          },
        ],
      },
      fees: { maxTotalFees: "1.00" },
      intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
      expiresAt: NOW_MS + 3_600_000,
    };
    // 真实批准流发卡但**不批准** —— proposal 保持 pending。
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
    financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    const issued = flow.issueProposal({
      tuple,
      workspaceId: SCOPE.workspaceKey,
      target: { kind: "card_instance", webContentsId: 1, principal: SCOPE.principalId },
    });
    expect(issued.status).toBe("issued");
    fixture.mutable.ledger = handle.ledger;
    fixture.mutable.proposals = () => flow.proposals();
    // 无已铸 grant：引用逐项绑定权威记录，只差授权事实（binding_grant_missing）——
    // grant 只由已批准 proposal 铸造，故此刻「无已批准 proposal」= approval_required。
    const request = buildRequest(facts, tuple, unapprovedGrantRef(tuple));

    const outcome = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);

    expect(outcome).toMatchObject({ kind: "approval_required" });
    // 永不执行：零 adapter 调用、零证据行、零规划行。
    expect(fixture.submitted).toHaveLength(0);
    expect(fixture.runtime.durableState.readEvidence()).toEqual({ status: "ok", records: [] });
    expect(fixture.runtime.durableState.plannedOperations.size()).toBe(0);
  });

  it("refuses (typed approval_denied, never executes) when the covering proposal was denied", async () => {
    // 审批臂次序（缺陷修复回归钉）：否定性裁决是 typed refused —— 不是
    // approval_required，也不是被授权缺席遮蔽的 binding_grant_missing；绝不执行。
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const tuple = authorizationTupleFor(facts);
    const handle = createPayswapGrantLedger({ now: () => NOW_MS });
    const flow = createPayswapApprovalFlow({
      now: () => NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: handle.ledger,
      minter: handle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    const issued = flow.issueProposal({
      tuple,
      workspaceId: SCOPE.workspaceKey,
      target: { kind: "card_instance", webContentsId: 1, principal: SCOPE.principalId },
    });
    expect(issued.status).toBe("issued");
    if (issued.status !== "issued") return;
    const denied = flow.resolveApproval({
      event: {
        proposalId: issued.proposal.proposalId,
        challengeId: issued.cardPayload.challenge.challengeId,
        challengeSecret: issued.cardPayload.challenge.secret,
        decision: "deny",
      },
      sender: {
        kind: "desktop_frame",
        webContentsId: 1,
        isMainFrame: true,
        frameUrl: "http://localhost:5173/index.html",
      },
    });
    expect(denied.status).toBe("denied");
    fixture.mutable.ledger = handle.ledger;
    fixture.mutable.proposals = () => flow.proposals();
    const request = buildRequest(facts, tuple, unapprovedGrantRef(tuple));

    const outcome = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);

    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "approval_denied" } });
    expect(fixture.submitted).toHaveLength(0);
    expect(fixture.runtime.durableState.readEvidence()).toEqual({ status: "ok", records: [] });
    expect(fixture.runtime.durableState.plannedOperations.size()).toBe(0);
  });

  it("never re-executes under a consumed grant: a drifted re-ask is refused and touches nothing", async () => {
    // plannedAlready 放宽的安全补面：重问绑定的是**同一**操作 —— 载荷漂移（同腿异金额）
    // 与权威腿不符，typed 绑定拒绝；已消费的 grant 不能被改头换面再用一次。
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const tuple = authorizationTupleFor(facts);
    const approved = approveThroughFlow(tuple);
    fixture.mutable.ledger = approved.ledger;
    fixture.mutable.proposals = approved.proposals;
    const request = buildRequest(facts, tuple, approved.grant);
    const first = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);
    expect(first.kind).toBe("reconciled");

    const drifted = await fixture.client.submitProviderWrite(
      {
        ...request,
        subject: {
          ...request.subject,
          money: { value: "999.00", currency: facts.amountCurrency },
        },
      },
      "sess-w",
      SCOPE,
    );

    expect(drifted).toMatchObject({ kind: "refused", refusal: { code: "binding_amount_mismatch" } });
    expect(fixture.submitted).toHaveLength(1);
  });

  it("refuses a request whose references do not bind the authoritative decision record (typed, zero provider touch)", async () => {
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const idempotencyKey = payswapLegIdempotencyKey(
      { intentId: facts.intentId, intentRevision: 1 },
      facts.legId,
    );
    const tuple: PayswapAuthorizationTuple = {
      principal: SCOPE.principalId,
      source: { connectionId: "conn-w1", accountId: "acct_1" },
      recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
      amount: { value: facts.amountValue, currency: facts.amountCurrency },
      purpose: "family_support",
      route: {
        legs: [
          {
            legId: facts.legId,
            provider: "stripe",
            recipientId: "party-w2",
            amount: facts.amountValue,
            currency: facts.amountCurrency,
            idempotencyKey,
          },
        ],
      },
      fees: { maxTotalFees: "1.00" },
      intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
      expiresAt: NOW_MS + 3_600_000,
    };
    const approved = approveThroughFlow(tuple);
    fixture.mutable.ledger = approved.ledger;
    fixture.mutable.proposals = approved.proposals;
    const request = buildRequest(facts, tuple, approved.grant);

    const outcome = await fixture.client.submitProviderWrite(
      { ...request, intent: { ...request.intent, factsDigest: "digest-of-another-revision" } },
      "sess-w",
      SCOPE,
    );

    expect(outcome).toMatchObject({
      kind: "refused",
      refusal: { code: "binding_intent_stale" },
    });
    expect(fixture.submitted).toHaveLength(0);
    expect(fixture.runtime.durableState.readEvidence()).toEqual({ status: "ok", records: [] });
  });

  it("refuses with operation_in_flight while another attempt holds the reservation (typed mutex, zero provider touch)", async () => {
    const fixture = assembleWritePipe({ withWriteFace: true });
    const facts = await discoverResidualLeg(fixture.client);
    const idempotencyKey = payswapLegIdempotencyKey(
      { intentId: facts.intentId, intentRevision: 1 },
      facts.legId,
    );
    const tuple: PayswapAuthorizationTuple = {
      principal: SCOPE.principalId,
      source: { connectionId: "conn-w1", accountId: "acct_1" },
      recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
      amount: { value: facts.amountValue, currency: facts.amountCurrency },
      purpose: "family_support",
      route: {
        legs: [
          {
            legId: facts.legId,
            provider: "stripe",
            recipientId: "party-w2",
            amount: facts.amountValue,
            currency: facts.amountCurrency,
            idempotencyKey,
          },
        ],
      },
      fees: { maxTotalFees: "1.00" },
      intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
      expiresAt: NOW_MS + 3_600_000,
    };
    const approved = approveThroughFlow(tuple);
    fixture.mutable.ledger = approved.ledger;
    fixture.mutable.proposals = approved.proposals;
    const request = buildRequest(facts, tuple, approved.grant);
    // 他方（崩溃的持有者）持有租约 —— 同键写必须 typed 拒绝。
    expect(
      fixture.runtime.durableState.reservations.claim({
        idempotencyKey,
        fingerprint: "held-by-another-attempt",
        at: NOW_MS,
      }).status,
    ).toBe("claimed");

    const outcome = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);

    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "operation_in_flight" } });
    expect(fixture.submitted).toHaveLength(0);
    fixture.runtime.durableState.reservations.release(idempotencyKey);
  });

  it.each([false, true])("exactly once across status and replay (amount mismatch %s)", async (mismatch) => {
    const fixture = assembleWritePipe({ withWriteFace: true, mismatch });
    const facts = await discoverResidualLeg(fixture.client);
    const idempotencyKey = payswapLegIdempotencyKey(
      { intentId: facts.intentId, intentRevision: 1 },
      facts.legId,
    );
    const tuple: PayswapAuthorizationTuple = {
      principal: SCOPE.principalId,
      source: { connectionId: "conn-w1", accountId: "acct_1" },
      recipient: { recipientId: "party-w2", evidenceRef: "ev-party-w2" },
      amount: { value: facts.amountValue, currency: facts.amountCurrency },
      purpose: "family_support",
      route: {
        legs: [
          {
            legId: facts.legId,
            provider: "stripe",
            recipientId: "party-w2",
            amount: facts.amountValue,
            currency: facts.amountCurrency,
            idempotencyKey,
          },
        ],
      },
      fees: { maxTotalFees: "1.00" },
      intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
      expiresAt: NOW_MS + 3_600_000,
    };
    const approved = approveThroughFlow(tuple);
    fixture.mutable.ledger = approved.ledger;
    fixture.mutable.proposals = approved.proposals;
    const request = buildRequest(facts, tuple, approved.grant);

    const first = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);
    const expected = mismatch ? "contradiction_needs_operator" : "settled";
    expect(first).toMatchObject({ finalStatus: { status: expected, requiresOperator: mismatch } });
    expect(await fixture.client.getExecutionStatus({ intentId: facts.intentId }, "sess-w", SCOPE))
      .toMatchObject({ kind: "execution_status", items: [{ status: expected }] });
    const second = await fixture.client.submitProviderWrite(request, "sess-w", SCOPE);

    // 恰一次提交：重问零 provider 触达；结局 = 在册终局（settled）+ 在册腿投影。
    expect(fixture.submitted).toHaveLength(1);
    expect(second.kind).toBe("executed");
    if (second.kind !== "executed") return;
    expect(second.finalStatus.status).toBe(expected);
    expect(second.legs).toHaveLength(1);
    expect(second.legs[0]).toMatchObject({ legId: facts.legId, outcome: "submitted" });
  });

  it("never accepts a second write face: writeExecution absent = honest unwired reader_error; a second write op name is unrepresentable", async () => {
    const fixture = assembleWritePipe({ withWriteFace: false });
    await expect(
      fixture.client.submitProviderWrite(validWriteRequest(), "sess-w", SCOPE),
    ).rejects.toThrow("[reader_error] provider write face is not wired on this bridge server");

    const probe = {
      kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
      callId: "probe",
      op: "submit_provider_write_2",
      sessionId: "sess-w",
      resolvedScope: { principalId: SCOPE.principalId, workspaceKey: SCOPE.workspaceKey },
      request: {},
    };
    expect(payswapReaderBridgeRequestSchema.safeParse(probe).success).toBe(false);
  });
});
