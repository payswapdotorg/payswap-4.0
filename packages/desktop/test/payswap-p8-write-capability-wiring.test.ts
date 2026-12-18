/**
 * PaySwap P8 wave J GAP-1 —— 生产 resolver 工厂的写能力供图半 + New Task 写管线
 * 的生产接线法则（零 fixture 能力记录；零绕过装配；无 Electron）。
 *
 * 缺陷史：§6 电池（payswap-p8-newtask-write-pipe.test.ts）经真实桥 + 真实 intent
 * 运行时 + 真实 durable 装配走通了写宿主链，但 `intentResolvers` 与
 * `resolveConnectionFacts` 的能力记录都是测试手写的 fixture —— 生产
 * `resolveSenderCapability`（intentEvidenceResolvers.ts）只从读回推导读操作，六个
 * 写操作从不进记录。本电池把那份 fixture 换成**生产工厂**。
 *
 * transport 替身镜像 **2026-12-12 真实 /v1/account 观测形状**（13 个能力旗名 ——
 * 大部分在词汇表之外、payouts_enabled=false、requirements 整体缺席、default_currency
 * 小写 "usd"）：能力证据推导的是真实 wire 形状，不是测试便利形状。
 *
 * 被测法则：
 * 1. **供图半**：工厂拿到运行时的写能力证据读取半 → sender 记录携带由证据派生的
 *    写操作条目（经真实账户服务读回 + 真实证据端口 + 真实推导），账户身份是读回
 *    的真值而非占位串；读半推导照旧。
 * 2. **fail-closed**：读取半缺席 → 写半 unknown（记录无写条目）；读取半降级 → 读半
 *    照常、写半 unknown、可见上报（绝不静默）；连接撤销 → null。
 * 3. **写管线全链**（真实桥 → 真实 intent 运行时 → 真实写宿主链）：生产工厂下的
 *    New Task 写路径到达 `approval_required`（零派发、零证据行、零规划行）；批准
 *    后规划门（含写能力门）在证据派生记录上放行并恰一次派发到记录型替身；没有
 *    读取半时连写意图都编译不了；受限键 / 异币种在规划门 typed 拒绝、零派发。
 * 4. **生产接线（源法）**：真实 main 入口把运行时的 `writeCapabilityEvidence`
 *    读取半供给生产工厂（P5 wave W 的 WW5 缺陷类 —— 交付了工厂但从未接线）。
 *
 * KNOWN RESIDUAL（既有读半缺陷，TL 裁决项 —— 本 PR 不修）：P4 注册表把词汇表外的
 * 能力旗名「锚定」到 collections.read 时以 unavailable 建锚，真实形状下
 * `bancontact_payments` 等字母序排在 `card_payments` 之前 → 保守序把
 * collections.read 压成 unavailable。本电池如实按真实形状断言该读半条目（tripwire
 * —— TL 修复后此处变红即提醒同步），并证明写半不受其影响。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiClient } from "@zcode/shared";
import {
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapGrantLedger,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapCapabilityRecord,
  type PayswapFinancialIntent,
  type PayswapGrantRecord,
  type PayswapOperationRequest,
} from "@zcode/shared/payswap";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPayswapProductionIntentResolvers } from "../src/main/payswap/intentEvidenceResolvers.js";
import {
  PIPE_COUNTERPARTY,
  PIPE_NOW,
  PIPE_NOW_MS,
  PIPE_PURPOSE,
  PIPE_RECIPIENT,
  PIPE_SCOPE,
  PIPE_SESSION,
  assembleWriteCapabilityPipe,
  sequentialConnectionIdMinter,
  sequentialIntentIdMinter,
  type WriteCapabilityPipeFixture,
} from "./helpers/payswapWriteCapabilityPipe.js";

const FIXTURE_ACCOUNT = "acct_1W1FixtureAccount0";
const SK = `sk_test_${"a1b2c3d4".repeat(6)}`;
const RK = `rk_test_${"a1b2c3d4".repeat(6)}`;

const fixtures: WriteCapabilityPipeFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

// ---------------------------------------------------------------------------
// 单元臂 transport：镜像 2026-12-12 真实 /v1/account 观测形状的替身
// ---------------------------------------------------------------------------

function stripeAccountBody(): Record<string, unknown> {
  return {
    id: FIXTURE_ACCOUNT,
    object: "account",
    business_type: null,
    capabilities: {
      bancontact_payments: "active",
      blik_payments: "active",
      card_payments: "active",
      cartes_bancaires_payments: "pending",
      eps_payments: "active",
      giropay_payments: "active",
      ideal_payments: "active",
      klarna_payments: "active",
      link_payments: "active",
      p24_payments: "active",
      sepa_debit_payments: "inactive",
      sofort_payments: "active",
      transfers: "active",
    },
    charges_enabled: true,
    country: "FR",
    created: 1700000000,
    default_currency: "usd",
    details_submitted: true,
    payouts_enabled: false,
    settings: {},
    type: "standard",
  };
}

function stripeTransport(): { readonly apiClient: ApiClient; readonly urls: string[] } {
  const urls: string[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  return {
    urls,
    apiClient: {
      async request(input) {
        const url = String(input);
        urls.push(url);
        if (url.includes("/v1/account")) return json(stripeAccountBody());
        if (url.includes("/v1/balance")) return json({ object: "balance", available: [], pending: [] });
        return json({ object: "list", data: [], has_more: false });
      },
    },
  };
}

function assemble(options: { withWriteCapabilityEvidence?: boolean } = {}) {
  const transport = stripeTransport();
  const fixture = assembleWriteCapabilityPipe({
    now: () => PIPE_NOW,
    idMinter: sequentialIntentIdMinter(),
    apiClient: transport.apiClient,
    mintConnectionId: sequentialConnectionIdMinter(),
    withWriteCapabilityEvidence: options.withWriteCapabilityEvidence ?? true,
    resolveBeneficiary: (input) =>
      input.recipientId === PIPE_RECIPIENT
        ? {
            beneficiaryId: PIPE_RECIPIENT,
            revision: input.revision,
            verified: true,
            payoutEligible: true,
            destinationKind: "connect_account",
            providerDestinationId: "acct_connected_9",
          }
        : null,
  });
  fixtures.push(fixture);
  return { fixture, transport };
}

const entryOf = (record: PayswapCapabilityRecord, operation: string) =>
  record.operations.find((candidate) => candidate.operation === operation);

const writeEntries = (record: PayswapCapabilityRecord) =>
  record.operations.filter((candidate) => candidate.operation.endsWith(".create"));

interface World {
  readonly local: string;
  readonly counterparty: string;
  readonly localRecord: PayswapCapabilityRecord;
}

/**
 * 两次真实连接（本地主体 + 对手方连接 —— 发现引擎要求两条相向 send 意图，对手方的
 * 记录同样经生产工厂从真实读回推导）+ 两条已验证接收方 + 对手方 send 意图（40 <
 * 100：本地主体是净额腿的 survivor；对手方意图同样显式提名 transfers.create ——
 * 证据派生记录佐证该提名）。
 */
async function connectWorld(
  fixture: WriteCapabilityPipeFixture,
  options: { secret?: string; currency?: string } = {},
): Promise<World> {
  const secret = options.secret ?? SK;
  const currency = options.currency ?? "USD";
  const local = await fixture.connectAccount(secret);
  const counterparty = await fixture.connectAccount(secret);
  fixture.declareRecipient(PIPE_RECIPIENT);
  fixture.declareRecipient(PIPE_SCOPE.principalId);
  const localRecord = await fixture.productionResolvers.resolveSenderCapability(local);
  const counterpartyRecord = await fixture.productionResolvers.resolveSenderCapability(counterparty);
  if (localRecord === null || counterpartyRecord === null) throw new Error("sender records missing");
  const counterpartyIntent: PayswapFinancialIntent = {
    schemaVersion: 1,
    revision: 1,
    intentId: "77777772-7777-7e72-9abc-0123456789ab",
    createdAt: PIPE_NOW,
    principalId: PIPE_COUNTERPARTY,
    kind: "send",
    amount: { value: "40.00", currency },
    purpose: { code: PIPE_PURPOSE },
    sender: {
      kind: "connected-account",
      principalId: PIPE_COUNTERPARTY,
      connectionId: counterparty,
      providerId: "stripe",
      capabilityRevision: counterpartyRecord.revision,
    },
    recipient: {
      kind: "verified-recipient-ref",
      recipientId: PIPE_SCOPE.principalId,
      evidenceRef: `ev-${PIPE_SCOPE.principalId}`,
      verifiedAt: PIPE_NOW,
    },
    operation: "transfers.create",
    rail: { class: "card" },
    privacy: "standard",
  };
  fixture.setCounterpartyIntent(counterpartyIntent);
  return { local, counterparty, localRecord };
}

interface RouteFacts {
  readonly intentId: string;
  readonly routeId: string;
  readonly legId: string;
  readonly factsDigest: string;
  readonly amountValue: string;
  readonly amountCurrency: string;
  readonly capabilityRevision: number;
  readonly state: string;
  readonly infeasibilityCodes: readonly string[];
}

/** compile（显式提名写操作）→ discoverOpportunities（真实桥）→ 本地主体那条腿的事实。 */
async function discover(
  fixture: WriteCapabilityPipeFixture,
  world: World,
  draft: { currency: string },
): Promise<RouteFacts> {
  const compiled = await fixture.client.compileIntent(
    {
      description: `send 100.00 ${draft.currency} to ${PIPE_RECIPIENT}`,
      kind: "send",
      amount: "100.00",
      currency: draft.currency,
      senderConnectionId: world.local,
      recipientId: PIPE_RECIPIENT,
      // 可执行的腿必须在 compile 时提名写操作，且提名须被 sender 证据佐证。
      operation: "transfers.create",
      purpose: { code: PIPE_PURPOSE },
    },
    PIPE_SESSION,
    PIPE_SCOPE,
  );
  if (compiled.kind !== "compiled") throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);
  const discovered = await fixture.client.discoverOpportunities(compiled.intentId, PIPE_SESSION, PIPE_SCOPE);
  if (discovered.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(discovered)}`);
  const candidate = discovered.opportunities.find(
    (row) =>
      row.settlementMode === "route_legs" &&
      row.settlementRoute !== null &&
      row.settlementRoute.legs.some(
        (leg) => leg.payer.kind === "connected-account" && leg.payer.principalId === PIPE_SCOPE.principalId,
      ),
  );
  if (candidate === undefined || candidate.settlementRoute === null) {
    throw new Error(
      `no route_legs candidate covering the local payer leg: ${JSON.stringify(discovered.opportunities.map((row) => ({ state: row.state, mode: row.settlementMode, infeasibility: row.infeasibilityCodes })))}`,
    );
  }
  const leg = candidate.settlementRoute.legs.find(
    (row) => row.payer.kind === "connected-account" && row.payer.principalId === PIPE_SCOPE.principalId,
  );
  if (leg === undefined || leg.payer.kind !== "connected-account") {
    throw new Error("no connected-account leg for the local payer");
  }
  const obligation = candidate.obligations.find((row) => row.intentId === compiled.intentId);
  if (obligation === undefined) throw new Error("no obligation for the local intent");
  return {
    intentId: compiled.intentId,
    routeId: candidate.settlementRoute.routeId,
    legId: leg.legId,
    factsDigest: obligation.factsDigest,
    amountValue: leg.amount.value,
    amountCurrency: leg.amount.currency,
    capabilityRevision: leg.payer.capabilityRevision,
    state: candidate.state,
    infeasibilityCodes: candidate.infeasibilityCodes,
  };
}

function authorizationTuple(facts: RouteFacts, world: World): PayswapAuthorizationTuple {
  // 账户身份 = 读回真值（证据派生记录的 evidence.providerAccountId）—— 缺席即测试
  // 缺陷，绝不以 fixture 值兜底。
  const accountId = world.localRecord.evidence.providerAccountId;
  if (accountId === null) throw new Error("the evidence-derived record carries no provider account id");
  return {
    principal: PIPE_SCOPE.principalId,
    source: { connectionId: world.local, accountId },
    recipient: { recipientId: PIPE_RECIPIENT, evidenceRef: `ev-${PIPE_RECIPIENT}` },
    amount: { value: facts.amountValue, currency: facts.amountCurrency },
    purpose: PIPE_PURPOSE,
    route: {
      legs: [
        {
          legId: facts.legId,
          provider: "stripe",
          recipientId: PIPE_RECIPIENT,
          amount: facts.amountValue,
          currency: facts.amountCurrency,
          idempotencyKey: payswapLegIdempotencyKey({ intentId: facts.intentId, intentRevision: 1 }, facts.legId),
        },
      ],
    },
    fees: { maxTotalFees: "1.00" },
    intent: { intentId: facts.intentId, intentRevision: 1, factsDigest: facts.factsDigest },
    expiresAt: PIPE_NOW_MS + 3_600_000,
  };
}

/** 真实批准流发卡；approve=false 时 proposal 保持 pending（不铸 grant）。 */
function proposalFlow(
  fixture: WriteCapabilityPipeFixture,
  tuple: PayswapAuthorizationTuple,
  approve: boolean,
): PayswapGrantRecord | null {
  const handle = createPayswapGrantLedger({ now: () => PIPE_NOW_MS });
  const flow = createPayswapApprovalFlow({
    now: () => PIPE_NOW_MS,
    challengePort: createPayswapCardInstanceChallengeStore({ now: () => PIPE_NOW_MS }),
    financialMode: () => ({ active: true }),
    ledger: handle.ledger,
    minter: handle.minter,
    trustedAppOrigins: ["http://localhost:5173"],
  });
  const issued = flow.issueProposal({
    tuple,
    workspaceId: PIPE_SCOPE.workspaceKey,
    target: { kind: "card_instance", webContentsId: 1, principal: PIPE_SCOPE.principalId },
  });
  if (issued.status !== "issued") throw new Error(`expected an issued proposal, got ${JSON.stringify(issued)}`);
  fixture.approval.ledger = handle.ledger;
  fixture.approval.proposals = flow.proposals();
  if (!approve) return null;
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
  if (resolution.status !== "approved") throw new Error(`expected approved, got ${JSON.stringify(resolution)}`);
  return resolution.grant;
}

function writeRequest(facts: RouteFacts, tuple: PayswapAuthorizationTuple, grant: PayswapGrantRecord): PayswapOperationRequest {
  const tupleLeg = tuple.route.legs.find((row) => row.legId === facts.legId);
  if (tupleLeg === undefined) throw new Error("tuple does not carry the route leg");
  return {
    contractVersion: "5.2.0",
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    principal: { principalId: PIPE_SCOPE.principalId, workspaceId: PIPE_SCOPE.workspaceKey },
    account: {
      connectionId: tuple.source.connectionId,
      providerAccountId: tuple.source.accountId,
      capabilityRevision: facts.capabilityRevision,
    },
    subject: {
      kind: "outbound",
      money: { value: facts.amountValue, currency: facts.amountCurrency },
      beneficiary: { beneficiaryId: PIPE_RECIPIENT, revision: 2 },
    },
    fees: { basis: "none", amount: { value: "0.00", currency: facts.amountCurrency }, disclosedAt: PIPE_NOW },
    intent: {
      intentId: facts.intentId,
      intentRevision: 1,
      routeId: facts.routeId,
      legId: facts.legId,
      factsDigest: facts.factsDigest,
    },
    authorization: { authorizationId: grant.authorizationId, grantId: grant.authorizationId, grantSequence: grant.sequence },
    approval: { approvalId: "apv-write-capability", cardDigest: payswapTupleDigest(tuple) },
    idempotency: { key: tupleLeg.idempotencyKey, derivationVersion: 1 },
    requestedAt: PIPE_NOW,
  };
}

/** 未铸 grant 的引用替身（「引用逐项绑定权威记录、只差授权事实」臂）。 */
function unapprovedGrantRef(tuple: PayswapAuthorizationTuple): PayswapGrantRecord {
  return {
    authorizationId: "auth-unapproved",
    sequence: 1,
    tuple,
    tupleDigest: payswapTupleDigest(tuple),
    principal: PIPE_SCOPE.principalId,
    workspaceId: PIPE_SCOPE.workspaceKey,
    issuedAt: PIPE_NOW_MS,
    expiresAt: PIPE_NOW_MS + 3_600_000,
  } as unknown as PayswapGrantRecord;
}

const expectZeroDurableEffect = (fixture: WriteCapabilityPipeFixture) => {
  expect(fixture.submitted).toHaveLength(0);
  expect(fixture.runtime.durableState.readEvidence()).toEqual({ status: "ok", records: [] });
  expect(fixture.runtime.durableState.plannedOperations.size()).toBe(0);
};

// ---------------------------------------------------------------------------
// §A 供图半
// ---------------------------------------------------------------------------

describe("production resolver factory derives the write half from provider evidence (P8 wave J GAP-1)", () => {
  it("with the runtime's evidence reader the sender record carries write entries derived through the real account-service read path", async () => {
    const { fixture, transport } = assemble();
    const local = await fixture.connectAccount(SK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("record missing");

    // 写半：真实读回面的诚实推导（charges_enabled=true / payouts_enabled=false /
    // transfers active / refunds 无读回面）。
    const transfer = entryOf(record, "transfers.create");
    expect(transfer?.status).toBe("enabled");
    expect(transfer?.restrictions.map((r) => r.kind)).toEqual(["currency", "purpose", "recipientKind"]);
    expect(transfer?.restrictions[0]?.allow).toEqual(["USD"]);
    expect(entryOf(record, "collections.create")?.status).toBe("enabled");
    expect(entryOf(record, "payouts.create")?.status).toBe("restricted");
    // J-FIX-2：refunds.create 账户级支持 = 已记载 API 可用性（无 capability 旗）
    // —— 条目在场 + 诚实 note；事务级资格归规划门的交易绑定证据。
    expect(entryOf(record, "refunds.create")?.status).toBe("enabled");
    expect(entryOf(record, "refunds.create")?.restrictions.map((r) => r.kind)).toEqual([
      "currency",
      "purpose",
      "recipientKind",
    ]);
    // 账户身份 = 读回真值，不是占位串。
    expect(record.evidence.providerAccountId).toBe(FIXTURE_ACCOUNT);
    // 读半推导照旧（真实形状下的其余条目；见头注 KNOWN RESIDUAL）。
    expect(entryOf(record, "transfers.read")?.status).toBe("enabled");
    expect(entryOf(record, "balances.read")?.status).toBe("available");
    expect(entryOf(record, "payment_objects.read")?.status).toBe("available");
    expect(entryOf(record, "customers.read")?.status).toBe("available");
    expect(entryOf(record, "disputes.read")?.status).toBe("available");
    // KNOWN RESIDUAL（tripwire，TL 裁决项）：词汇表外能力旗名字母序在 card_payments
    // 之前 → collections.read 被既有的 unavailable 锚定压住。写半不受其影响（上方
    // transfers.create = enabled 即证）。
    expect(entryOf(record, "collections.read")?.status).toBe("unavailable");
    // 证据读取走 /v1/account（与读回同一端点），全部经注入的 transport；零凭据外泄。
    expect(transport.urls.filter((url) => url.includes("/v1/account")).length).toBeGreaterThanOrEqual(2);
    for (const url of transport.urls) expect(url).not.toContain(SK);
  });

  it("without the evidence reader the factory yields no write entry — writes stay unknown (fail-closed)", async () => {
    const { fixture } = assemble({ withWriteCapabilityEvidence: false });
    const local = await fixture.connectAccount(SK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("record missing");
    expect(writeEntries(record)).toEqual([]);
    // 读半推导不受影响。
    expect(entryOf(record, "balances.read")?.status).toBe("available");
    expect(entryOf(record, "transfers.read")?.status).toBe("enabled");
  });

  it("a degraded evidence read leaves the read half intact, the write half unknown, and is never silent", async () => {
    const { fixture } = assemble();
    const local = await fixture.connectAccount(SK);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const degraded = createPayswapProductionIntentResolvers({
      getAccountService: async () => (await fixture.runtime.getRuntime()).accountService,
      readWriteCapabilityEvidence: async () => {
        throw new Error("evidence transport failed");
      },
      now: () => PIPE_NOW,
    });
    const record = await degraded.resolveSenderCapability(local);
    if (record === null) throw new Error("record missing");
    expect(writeEntries(record)).toEqual([]);
    expect(entryOf(record, "transfers.read")?.status).toBe("enabled");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("write-capability evidence");
  });

  it("a revoked connection resolves to null and the compile face refuses with sender evidence unavailable", async () => {
    const { fixture } = assemble();
    const local = await fixture.connectAccount(SK);
    const revoked = await (await fixture.runtime.getRuntime()).accountService.revoke({ connectionId: local });
    expect(revoked.kind).toBe("revoked");
    expect(await fixture.productionResolvers.resolveSenderCapability(local)).toBeNull();
    const outcome = await fixture.client.compileIntent(
      {
        description: "send",
        kind: "send",
        amount: "10.00",
        currency: "USD",
        senderConnectionId: local,
        recipientId: PIPE_RECIPIENT,
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "intent_sender_evidence_unavailable" } });
  });

  it("a restricted key (rk_) connects and reads, but its write entries are restricted", async () => {
    const { fixture } = assemble();
    const local = await fixture.connectAccount(RK);
    const record = await fixture.productionResolvers.resolveSenderCapability(local);
    if (record === null) throw new Error("record missing");
    // 读半照常（rk_test_ 是合法 test 模式键 —— 读回与类别读都成功）。
    expect(entryOf(record, "transfers.read")?.status).toBe("enabled");
    // 写半：键类别受限 → 全部写条目保守压成 restricted + entitlement 限制
    // （refunds.create 的账户级条目同压 —— J-FIX-2）。
    const entries = writeEntries(record);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.status).toBe("restricted");
    expect(entryOf(record, "transfers.create")).toMatchObject({
      status: "restricted",
      restrictions: expect.arrayContaining([expect.objectContaining({ kind: "entitlement" })]),
    });
    expect(entryOf(record, "refunds.create")).toMatchObject({
      status: "restricted",
      restrictions: expect.arrayContaining([expect.objectContaining({ kind: "entitlement" })]),
    });
  });
});

// ---------------------------------------------------------------------------
// §B 写管线全链（真实桥 → 真实 intent 运行时 → 真实写宿主链）
// ---------------------------------------------------------------------------

describe("New Task write pipe on the production resolver factory — no fixture capability record", () => {
  it("reaches approval_required and never executes when no approved proposal covers the planned operation", async () => {
    const { fixture } = assemble();
    const world = await connectWorld(fixture);
    const facts = await discover(fixture, world, { currency: "USD" });
    // 决策记录由真实资格引擎在证据派生记录上裁决：结算腿可行（净额 100 − 40）。
    expect(facts.state).toBe("feasible");
    expect(facts.infeasibilityCodes).not.toContain("opportunity_settlement_ineligible");
    expect(facts.amountValue).toBe("60.00");

    const tuple = authorizationTuple(facts, world);
    expect(proposalFlow(fixture, tuple, false)).toBeNull();
    const outcome = await fixture.client.submitProviderWrite(
      writeRequest(facts, tuple, unapprovedGrantRef(tuple)),
      PIPE_SESSION,
      PIPE_SCOPE,
    );

    expect(outcome, JSON.stringify(outcome)).toEqual({
      kind: "approval_required",
      message: expect.stringContaining("The operation was not executed"),
    });
    // 永不执行：零派发、零证据行、零规划行。
    expectZeroDurableEffect(fixture);
  });

  it("with an approved proposal the planning gate passes on the evidence-derived record and dispatches exactly once", async () => {
    const { fixture } = assemble();
    const world = await connectWorld(fixture);
    const facts = await discover(fixture, world, { currency: "USD" });
    const tuple = authorizationTuple(facts, world);
    const grant = proposalFlow(fixture, tuple, true);
    if (grant === null) throw new Error("expected a minted grant");

    const outcome = await fixture.client.submitProviderWrite(writeRequest(facts, tuple, grant), PIPE_SESSION, PIPE_SCOPE);

    // 规划门（身份 → 环境 → 能力门 → 审批 → 幂等 → adapter）在证据派生记录上全过。
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "reconciled",
      finalStatus: { status: "settled", settled: true },
    });
    expect(fixture.submitted).toHaveLength(1);
    const command = fixture.submitted[0]!;
    expect(command.operation).toBe("transfers.create");
    expect(command.amount).toEqual({ value: "60.00", currency: "USD" });
    // 账户身份贯穿全链 = 读回真值（绝不出现占位串）。
    expect(command.providerAccountId).toBe(FIXTURE_ACCOUNT);
    expect(JSON.stringify(command)).not.toContain("resolved-from-overview");
    for (const key of Object.keys(command)) {
      expect(key.toLowerCase()).not.toContain("credential");
      expect(key.toLowerCase()).not.toContain("secret");
    }
    const durable = fixture.runtime.durableState;
    const evidence = durable.readEvidence();
    if (evidence.status === "ok") {
      expect(evidence.records.map((row) => row.kind)).toEqual([
        "authorization-consumed",
        "leg-submitted",
        "leg-outcome",
        "read-back",
        "reconciliation-verdict",
      ]);
    }
    expect(durable.plannedOperations.size()).toBe(1);
    expect(durable.reservations.holdings().size).toBe(0);
  });

  it("without the evidence reader the write pipe cannot even compile a write intent — the wiring is load-bearing", async () => {
    const { fixture } = assemble({ withWriteCapabilityEvidence: false });
    const world = await connectWorld(fixture);
    const compiled = await fixture.client.compileIntent(
      {
        description: "send",
        kind: "send",
        amount: "100.00",
        currency: "USD",
        senderConnectionId: world.local,
        recipientId: PIPE_RECIPIENT,
        operation: "transfers.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(compiled).toMatchObject({ kind: "refused", refusal: { code: "intent_operation_unsupported" } });
    expectZeroDurableEffect(fixture);
  });

  it("an unverified recipient never compiles — no evidence, no intent", async () => {
    const { fixture } = assemble();
    const world = await connectWorld(fixture);
    const compiled = await fixture.client.compileIntent(
      {
        description: "send",
        kind: "send",
        amount: "100.00",
        currency: "USD",
        senderConnectionId: world.local,
        recipientId: "party-unverified",
        operation: "transfers.create",
        purpose: { code: PIPE_PURPOSE },
      },
      PIPE_SESSION,
      PIPE_SCOPE,
    );
    expect(compiled).toMatchObject({ kind: "refused", refusal: { code: "intent_recipient_unverified" } });
  });

  it("a restricted key: the decision record is settlement-ineligible and — even with an approved proposal — the planning gate refuses typed and never dispatches", async () => {
    const { fixture } = assemble();
    const world = await connectWorld(fixture, { secret: RK });
    // 编译面只查提名是否「有证据条目」（presence-only）—— restricted 条目也放行编译；
    // 资格引擎按状态裁决：restricted → 结算腿不可行。
    const facts = await discover(fixture, world, { currency: "USD" });
    expect(facts.state).toBe("unavailable");
    expect(facts.infeasibilityCodes).toContain("opportunity_settlement_ineligible");

    const tuple = authorizationTuple(facts, world);
    const grant = proposalFlow(fixture, tuple, true);
    if (grant === null) throw new Error("expected a minted grant");
    const outcome = await fixture.client.submitProviderWrite(writeRequest(facts, tuple, grant), PIPE_SESSION, PIPE_SCOPE);

    // 规划门能力阶段：entitlement 限制是已声明但不可求值的类别 → typed 拒绝。
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "refused",
      refusal: { code: "capability_restriction_not_evaluated", stage: "capability" },
    });
    expectZeroDurableEffect(fixture);
  });

  it("a currency the account read-back does not evidence: the decision record is settlement-ineligible and the planning gate refuses typed", async () => {
    const { fixture } = assemble();
    const world = await connectWorld(fixture, { currency: "EUR" });
    const facts = await discover(fixture, world, { currency: "EUR" });
    expect(facts.state).toBe("unavailable");
    expect(facts.infeasibilityCodes).toContain("opportunity_settlement_ineligible");

    const tuple = authorizationTuple(facts, world);
    const grant = proposalFlow(fixture, tuple, true);
    if (grant === null) throw new Error("expected a minted grant");
    const outcome = await fixture.client.submitProviderWrite(writeRequest(facts, tuple, grant), PIPE_SESSION, PIPE_SCOPE);

    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      kind: "refused",
      refusal: { code: "capability_currency_not_allowed", stage: "capability" },
    });
    expectZeroDurableEffect(fixture);
  });
});

// ---------------------------------------------------------------------------
// §C 生产接线（源法）
// ---------------------------------------------------------------------------

const testsDir = dirname(fileURLToPath(import.meta.url));

function mainEntrySource(): ts.SourceFile {
  const mainPath = join(testsDir, "..", "src", "main", "index.ts");
  return ts.createSourceFile(mainPath, readFileSync(mainPath, "utf8"), ts.ScriptTarget.Latest, true);
}

function factoryOptionsAtMainEntry(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "createPayswapProductionIntentResolvers") {
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  const optionsArg = found?.arguments[0];
  return optionsArg && ts.isObjectLiteralExpression(optionsArg) ? optionsArg : undefined;
}

describe("production assembly wiring law (source law — the WW5 defect class)", () => {
  it("the real main entry supplies the write-capability evidence reader from the runtime's read face to the production factory", () => {
    const sourceFile = mainEntrySource();
    const options = factoryOptionsAtMainEntry(sourceFile);
    expect(options).toBeDefined();
    if (!options) return;
    const readerProp = options.properties.find((prop) => prop.name?.getText(sourceFile) === "readWriteCapabilityEvidence");
    expect(readerProp).toBeDefined();
    if (!readerProp || !ts.isPropertyAssignment(readerProp)) return;
    // 读取半必须是运行时的只读面（与读回端口同一凭据端口与托管路由 transport）——
    // 手写替身 / 别的来源都红。
    expect(readerProp.initializer.getText(sourceFile)).toContain("writeCapabilityEvidence(");
  });

  it("the real main entry keeps a single sender-capability derivation for both the intent faces and the write connection facts", () => {
    const mainPath = join(testsDir, "..", "src", "main", "index.ts");
    expect(readFileSync(mainPath, "utf8")).toContain(
      "capability: await payswapIntentResolvers.resolveSenderCapability(connectionId)",
    );
  });
});
