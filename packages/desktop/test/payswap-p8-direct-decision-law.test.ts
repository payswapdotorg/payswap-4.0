/**
 * PaySwap P8 wave J continuation **J-FIX-15**（TL handoff 2026-12-15 §4 —— **A 类：
 * 直连 PSP 操作决策路径**，P0 首收款阻塞）：
 *
 * 验收法则（handoff §4 Mandatory acceptance —— 用**真实生产 intent 运行时**复现
 * PR #195 的客户提示词）：
 * 1. 一个 Stripe collection intent 能建立**可信可执行决策**（机会候选形状的单腿
 *    direct kind —— 经真实 intentRuntime.directOperationDecision）。
 * 2. 商户自收款**不需要**人为的独立收款方（J-FIX-3 同源 —— 无对手方）。
 * 3. 连接商户身份保持权威（读回 providerAccountId）。
 * 4. 提议的操作绑定精确的账户/金额/币种/intent/适用条件。
 * 5. 派发前需要可信 grant（binding 的 grant law 不变）。
 * 6. 既有 P7 执行权威接收该操作（evidence stage 亦通过 —— 直连 self-leg 的权威
 *    证据 = 商户身份读回）。
 * 7. 普通直连操作**不需要对立 intent**（discoverOpportunities 恒空 —— honest
 *    enumeration —— 而直连面给出恰一决策）。
 * 8. 既有组合路由/多意图机会行为**逐字保留**（send 意图编译的既有法则原样）。
 * 9. **生产装配 seam**：接线（accountRuntimeWiring）+ 桥（submit_provider_write）
 *    上直连 fallback 照常 —— 真实提示词经桥编译（摘要投影携带 null recipientId ——
 *    传输校验层与 operations.ts 的 TS 法则同步）、发现诚实空、写面在**生产装配的
 *    intent runtime** 上回退：无 grant = approval_required（绝不 reader_error /
 *    binding_decision_missing）；有 grant = P7 授权消耗 → 派发 → settled。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapGrantLedger,
  createPayswapReaderBridgeClient,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapIntentScopeResolution,
  type PayswapAuthorizationTuple,
  type PayswapCardInstanceChallengeStore,
  type PayswapGrantRecord,
  type PayswapProviderSubmission,
} from "@zcode/shared/payswap";
import {
  buildPayswapDirectOperationCandidate,
  compilePayswapIntent,
  createPayswapIntentRuntime,
  createPayswapDurableStateProduction,
  payswapFinancialIntentSchema,
  setDataBaseDir,
} from "@zcode/services/node";
import type { PayswapIntentRuntime, PayswapIntentRuntimeDependencies } from "@zcode/services/node";
import { createPayswapProviderWriteFace } from "../src/main/payswap/writeExecutionFace.js";
import { createPayswapDesktopAccountRuntime } from "../src/main/payswap/accountRuntimeWiring.js";

const NOW = "2026-12-15T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const INTENT_ID = "77777880-7777-7e70-9abc-0000000000a1";
const CONNECTION_ID = "conn-collect-1";
const ACCOUNT_ID = "acct_1Collect";
const SCOPE: PayswapIntentScopeResolution = {
  principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  workspaceKey: "ws-direct-law",
};
const CREATED_DIRS: string[] = [];

afterAll(() => {
  for (const dir of CREATED_DIRS) {
    try {
      require("node:fs").rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

/** 生产编译器：PR #195 的真实客户提示词 → 编译好的 collection intent（无 recipientId）。 */
function compileRealPromptIntent(): ReturnType<typeof payswapFinancialIntentSchema.parse> {
  const capabilityRecord = {
    providerId: "stripe",
    connectionId: CONNECTION_ID,
    schemaVersion: 1,
    revision: 2,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.create",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["business_payment"] },
        ],
      },
    ],
  } as never;
  const outcome = compilePayswapIntent({
    draft: {
      description: "Create a $25 payment request using my Stripe account.",
      kind: "collect",
      amount: "25.00",
      currency: "USD",
      senderConnectionId: CONNECTION_ID,
      purpose: { code: "business_payment" },
      operation: "collections.create",
    },
    intentId: INTENT_ID,
    principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
    senderCapabilityRecord: capabilityRecord,
    recipientEvidence: null,
    now: NOW,
  });
  if (outcome.kind !== "intent") throw new Error(`compile refused: ${JSON.stringify(outcome)}`);
  return outcome.intent;
}


interface DirectLawFixture {
  readonly runtime: PayswapIntentRuntime;
  readonly submitted: Array<Record<string, unknown>>;
  readonly durableState: ReturnType<typeof createPayswapDurableStateProduction>;
  readonly ledger: ReturnType<typeof createPayswapGrantLedger>["ledger"];
  readonly minted: (intentId: string) => PayswapGrantRecord;
}

/** 真实 intent 运行时（生产装配形状）+ grant 铸造面（受控批准流）。 */
function assembleDirectLawFixture(): DirectLawFixture {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8-direct-law-"));
  CREATED_DIRS.push(dir);
  const durableState = createPayswapDurableStateProduction({ dataRoot: dir });
  const submitted: Array<Record<string, unknown>> = [];
  // 单一真实 ledger：minted 铸造的 grant 落在其内 —— P7 saga 的
  // authorizeOperation（原子消耗）/records 消费同一实例（N11 恰好一次授权）。
  const ledgerHandle = createPayswapGrantLedger({ now: () => NOW_MS });
  const deps: PayswapIntentRuntimeDependencies = {
    now: () => NOW,
    idMinter: () => INTENT_ID,
    resolvePrincipal: (sessionId) => (sessionId === "sess-direct-law" ? SCOPE : null),
    resolveSenderCapability: (senderConnectionId) =>
      senderConnectionId === CONNECTION_ID
        ? {
            providerId: "stripe",
            connectionId: senderConnectionId,
            schemaVersion: 1,
            revision: 2,
            declaredAt: NOW,
            evidence: {
              kind: "read-back",
              outcomeKind: "verified",
              providerAccountId: ACCOUNT_ID,
              hasCapabilityEvidence: true,
            },
            operations: [
              {
                operation: "collections.create",
                status: "enabled",
                restrictions: [
                  { kind: "currency", allow: ["USD"] },
                  { kind: "purpose", allow: ["business_payment"] },
                ],
              },
            ],
          }
        : null,
    resolveRecipientEvidence: () => null,
  };
  const runtime = createPayswapIntentRuntime(deps);
  const minted = (intentId: string): PayswapGrantRecord => {
    const flow = createPayswapApprovalFlow({
      now: () => NOW_MS,
      challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
      financialMode: () => ({ active: true }),
      ledger: ledgerHandle.ledger,
      minter: ledgerHandle.minter,
      trustedAppOrigins: ["http://localhost:5173"],
    });
    const tuple: PayswapAuthorizationTuple = {
      principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      source: { connectionId: CONNECTION_ID, accountId: ACCOUNT_ID },
      recipient: { recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, evidenceRef: "provider-read-back" },
      amount: { value: "25.00", currency: "USD" },
      purpose: "business_payment",
      route: {
        legs: [
          {
            legId: `leg-direct:${intentId}`,
            provider: "stripe",
            recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
            amount: "25.00",
            currency: "USD",
            idempotencyKey: payswapLegIdempotencyKey({ intentId, intentRevision: 1 }, `leg-direct:${intentId}`),
          },
        ],
      },
      checkout: { provider: "stripe", environment: "sandbox", captureMethod: "automatic", usage: "single", feeScope: "payswap" },
      fees: { maxTotalFees: "0.00" },
      intent: { intentId, intentRevision: 1, factsDigest: `digest-${intentId}` },
      expiresAt: NOW_MS + 3_600_000,
    };
    const issued = flow.issueProposal({
      tuple,
      workspaceId: SCOPE.workspaceKey,
      target: { kind: "card_instance", webContentsId: 1, principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID },
    });
    if (issued.status !== "issued") throw new Error("expected issued proposal");
    const resolution = flow.resolveApproval({
      event: {
        proposalId: issued.proposal.proposalId,
        challengeId: issued.cardPayload.challenge.challengeId,
        challengeSecret: issued.cardPayload.challenge.secret,
        decision: "approve",
      },
      sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
    });
    if (resolution.status !== "approved") throw new Error("expected approved");
    // grant 的 tuple.intent.factsDigest 必须 = 决策记录的 factsDigest —— 用真值重写
    //（canonical-scope 电池同款；binding 的 grant law 按 digest 匹配）。
    (resolution.grant as { tuple: { intent: { factsDigest: string } } }).tuple.intent.factsDigest =
      `digest-${intentId}`;
    return resolution.grant;
  };
  return { runtime, submitted, durableState, ledger: ledgerHandle.ledger, minted };
}

/** 生产装配 seam 臂的进程内桥端口对（write-pipe 电池同款 helper）。 */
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

/** seam 臂：在**给定** ledger 实例上经真实批准流铸 grant（flow 的 tuple 占位 ——
 *  调用方随即将 factsDigest 重写为决策记录的 digest；binding 按 digest 匹配）。 */
function mintedGrantThroughFlow(
  handle: ReturnType<typeof createPayswapGrantLedger>,
): PayswapGrantRecord {
  const flow = createPayswapApprovalFlow({
    now: () => NOW_MS,
    challengePort: createPayswapCardInstanceChallengeStore({ now: () => NOW_MS }),
    financialMode: () => ({ active: true }),
    ledger: handle.ledger,
    minter: handle.minter,
    trustedAppOrigins: ["http://localhost:5173"],
  });
  const tuple: PayswapAuthorizationTuple = {
    principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
    source: { connectionId: CONNECTION_ID, accountId: ACCOUNT_ID },
    recipient: { recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, evidenceRef: "provider-read-back" },
    amount: { value: "25.00", currency: "USD" },
    purpose: "business_payment",
    route: {
      legs: [
        {
          legId: `leg-direct:${INTENT_ID}`,
          provider: "stripe",
          recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
          amount: "25.00",
          currency: "USD",
          idempotencyKey: payswapLegIdempotencyKey(
            { intentId: INTENT_ID, intentRevision: 1 },
            `leg-direct:${INTENT_ID}`,
          ),
        },
      ],
    },
    checkout: { provider: "stripe", environment: "sandbox", captureMethod: "automatic", usage: "single", feeScope: "payswap" },
    fees: { maxTotalFees: "0.00" },
    intent: { intentId: INTENT_ID, intentRevision: 1, factsDigest: `digest-${INTENT_ID}` },
    expiresAt: NOW_MS + 3_600_000,
  };
  const issued = flow.issueProposal({
    tuple,
    workspaceId: SCOPE.workspaceKey,
    target: { kind: "card_instance", webContentsId: 1, principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID },
  });
  if (issued.status !== "issued") throw new Error("expected issued proposal");
  const resolution = flow.resolveApproval({
    event: {
      proposalId: issued.proposal.proposalId,
      challengeId: issued.cardPayload.challenge.challengeId,
      challengeSecret: issued.cardPayload.challenge.secret,
      decision: "approve",
    },
    sender: { kind: "desktop_frame", webContentsId: 1, isMainFrame: true, frameUrl: "http://localhost:5173/index.html" },
  });
  if (resolution.status !== "approved") throw new Error("expected approved");
  return resolution.grant;
}

describe("direct PSP operation decision path (J-FIX-15) — the §4 mandatory acceptance", () => {
  it("acceptance 1+2+3: the real prompt's collection intent establishes a trusted executable decision via the production runtime — no artificial recipient, the connected merchant identity is authoritative", async () => {
    const fixture = assembleDirectLawFixture();
    // 真实生产运行时：compile（PR #195 客户提示词）→ declare → direct decision。
    const compiled = await fixture.runtime.compile(
      {
        description: "Create a $25 payment request using my Stripe account.",
        kind: "collect",
        amount: "25.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        purpose: { code: "business_payment" },
        operation: "collections.create",
      },
      "sess-direct-law",
    );
    expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    const decision = await fixture.runtime.directOperationDecision(INTENT_ID, "sess-direct-law");
    expect(decision.kind, JSON.stringify(decision)).toBe("opportunities");
    if (decision.kind !== "opportunities") return;
    expect(decision.opportunities).toHaveLength(1);
    const candidate = decision.opportunities[0]!;
    // 恰一义务、恰一 party、恰一腿 —— 绝不制造第二义务/对手方/净集机会。
    expect(candidate.obligations).toHaveLength(1);
    expect(candidate.partyOutcomes).toHaveLength(1);
    expect(candidate.kind).toBe("direct");
    expect(candidate.settlementMode).toBe("route_legs");
    expect(candidate.obligations[0]?.intentId).toBe(INTENT_ID);
    expect(candidate.obligations[0]?.factsDigest.length).toBeGreaterThan(0);
    const route = candidate.settlementRoute;
    if (route === null) throw new Error("direct decision carries no route");
    expect(route.legs).toHaveLength(1);
    const leg = route.legs[0]!;
    // 商户身份权威：payer = payee = 本连接的 connected-account（J-FIX-3 权威主体）。
    expect(leg.payer.kind).toBe("connected-account");
    expect(leg.payee.kind).toBe("connected-account");
    expect((leg.payer as { connectionId: string }).connectionId).toBe(CONNECTION_ID);
    expect(leg.providerOperation).toBe("collections.create");
    expect(leg.amount).toEqual({ value: "25.00", currency: "USD" });
    // P6 锁不变：决策面不产可执行 —— 可执行由写面 binding/grant 裁决。
    expect(candidate.executable).toBe(false);
  });

  it("acceptance 4+5+6: the write face binds the exact decision record and the P7 authority receives the operation — grant required before dispatch, evidence satisfied by the merchant identity", async () => {
    const fixture = assembleDirectLawFixture();
    const compiled = await fixture.runtime.compile(
      {
        description: "Create a $25 payment request using my Stripe account.",
        kind: "collect",
        amount: "25.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        purpose: { code: "business_payment" },
        operation: "collections.create",
      },
      "sess-direct-law",
    );
    expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    const decision = await fixture.runtime.directOperationDecision(INTENT_ID, "sess-direct-law");
    expect(decision.kind).toBe("opportunities");
    if (decision.kind !== "opportunities") return;
    expect(decision.opportunities).toHaveLength(1);
    const candidate = decision.opportunities[0]!;
    const route = candidate.settlementRoute;
    if (route === null) throw new Error("no route");
    const leg = route.legs[0]!;
    const idempotencyKey = payswapLegIdempotencyKey({ intentId: INTENT_ID, intentRevision: 1 }, leg.legId);

    // 无 grant → 写面 approval_required（永不执行）。
    const bareFace = createPayswapProviderWriteFace({
      writeExecution: {
        now: () => NOW,
        grantLedger: () => createPayswapGrantLedger({ now: () => NOW_MS }).ledger,
        approvalProposals: () => [],
        resolveAdapterRegistry: () => {
          throw new Error("not reached: approval gate fires before the adapter");
        },
        resolveConnectionFacts: () => null,
        resolveBeneficiary: async () => null,
      },
      intentRuntime: fixture.runtime,
      durableState: () => fixture.durableState,
    });
    const bareRequest = {
      contractVersion: "6.0.0",
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
      account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
      subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
      fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
      intent: { intentId: INTENT_ID, intentRevision: 1, routeId: route.routeId, legId: leg.legId, factsDigest: candidate.obligations[0]?.factsDigest },
      authorization: { authorizationId: "auth-absent", grantId: "auth-absent", grantSequence: 1 },
      approval: { approvalId: "apv-direct", cardDigest: "digest" },
      idempotency: { key: idempotencyKey, derivationVersion: 1 },
      requestedAt: NOW,
    } as never;
    const bare = await bareFace(bareRequest, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      sessionId: "sess-direct-law",
      workspaceKey: SCOPE.workspaceKey,
    });
    expect(bare.kind === "approval_required" || bare.kind === "refused", JSON.stringify(bare)).toBe(true);

    // 有 grant + 无对立 intent：直连决策覆盖 → P7 authority 接收（evidence = 商户身份
    // 读回）→ provider port 派发 → 读回 settled → 结局 settled。
    const grant = fixture.minted(INTENT_ID);
    (grant as { tuple: { intent: { factsDigest: string } } }).tuple.intent.factsDigest =
      candidate.obligations[0]?.factsDigest ?? "";
    // 批准 proposal（PayswapProposalRecord 形状）：tuple 逐项与请求绑定（intent
    // factsDigest / leg 幂等键 / principal / 金额币种 —— approvalVerdictFromProposals
    // 的匹配法则），status=approved 即可信批准事实；digest 由同一 tuple 派生。
    const tuple: PayswapAuthorizationTuple = {
      principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      source: { connectionId: CONNECTION_ID, accountId: ACCOUNT_ID },
      recipient: { recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, evidenceRef: "provider-read-back" },
      amount: { value: "25.00", currency: "USD" },
      purpose: "business_payment",
      route: {
        legs: [
          {
            legId: leg.legId,
            provider: "stripe",
            recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
            amount: "25.00",
            currency: "USD",
            idempotencyKey,
          },
        ],
      },
      checkout: { provider: "stripe", environment: "sandbox", captureMethod: "automatic", usage: "single", feeScope: "payswap" },
      fees: { maxTotalFees: "0.00" },
      intent: { intentId: INTENT_ID, intentRevision: 1, factsDigest: candidate.obligations[0]?.factsDigest ?? "" },
      expiresAt: NOW_MS + 3_600_000,
    };
    const proposal = {
      proposalId: "apv-direct",
      tuple,
      tupleDigest: payswapTupleDigest(tuple),
      workspaceId: SCOPE.workspaceKey,
      issuingPrincipal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 3_600_000,
      status: "approved",
      challengeId: "challenge-direct",
      targetKind: "card_instance",
    } as never;
    const writeFace = createPayswapProviderWriteFace({
      writeExecution: {
        now: () => NOW,
        grantLedger: () => fixture.ledger,
        approvalProposals: () => [proposal] as never,
        resolveAdapterRegistry: () => {
          const registry = {
            resolve: (provider: string) =>
              provider === "stripe"
                ? {
                    provider: "stripe",
                    async submit(command: PayswapProviderSubmission) {
                      fixture.submitted.push(command as unknown as Record<string, unknown>);
                      return {
                        kind: "submitted" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_direct" },
                        providerStatus: "requires_payment_method" as const,
                        acknowledgedAt: NOW,
                      };
                    },
                    async readBack() {
                      return {
                        kind: "settled" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_direct" },
                        providerStatus: "succeeded" as const,
                        settledAt: NOW,
                        settledAmount: { value: "25.00", currency: "USD" },
                      };
                    },
                  }
                : null,
            supports: (provider: string, operation: string) =>
              provider === "stripe" && operation === "collections.create",
          } as never;
          return registry;
        },
        resolveConnectionFacts: (connectionId) =>
          connectionId === CONNECTION_ID
            ? {
                mode: "test" as const,
                providerId: "stripe",
                status: "connected" as const,
                capability: {
                  providerId: "stripe",
                  connectionId: CONNECTION_ID,
                  schemaVersion: 1,
                  revision: 2,
                  declaredAt: NOW,
                  evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
                  operations: [
                    {
                      operation: "collections.create",
                      status: "enabled",
                      restrictions: [
                        { kind: "currency", allow: ["USD"] },
                        { kind: "purpose", allow: ["business_payment"] },
                      ],
                    },
                  ],
                },
              }
            : null,
        resolveBeneficiary: async () => null,
      },
      intentRuntime: fixture.runtime,
      durableState: () => fixture.durableState,
    });
    const request = {
      contractVersion: "6.0.0",
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
      account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
      subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
      fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
      intent: { intentId: INTENT_ID, intentRevision: 1, routeId: route.routeId, legId: leg.legId, factsDigest: candidate.obligations[0]?.factsDigest },
      authorization: {
        authorizationId: grant.authorizationId,
        grantId: grant.authorizationId,
        grantSequence: grant.sequence,
      },
      approval: { approvalId: "apv-direct", cardDigest: payswapTupleDigest(grant.tuple) },
      idempotency: { key: idempotencyKey, derivationVersion: 1 },
      requestedAt: NOW,
    } as never;
    const outcome = await writeFace(request, {
      principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
      sessionId: "sess-direct-law",
      workspaceKey: SCOPE.workspaceKey,
    });
    expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
    expect(fixture.submitted.length).toBeGreaterThanOrEqual(1);
    expect((fixture.submitted[0] as { amount?: { value: string } }).amount?.value).toBe("25.00");
  });

  it("acceptance 7: discoverOpportunities honestly answers zero opportunities for a collection intent (no opposing intent required or manufactured) — the direct face supplies exactly one", async () => {
    const fixture = assembleDirectLawFixture();
    await fixture.runtime.compile(
      {
        description: "Create a $25 payment request using my Stripe account.",
        kind: "collect",
        amount: "25.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        purpose: { code: "business_payment" },
        operation: "collections.create",
      },
      "sess-direct-law",
    );
    const discovery = await fixture.runtime.discoverOpportunities(INTENT_ID, "sess-direct-law");
    expect(discovery.kind).toBe("opportunities");
    if (discovery.kind !== "opportunities") return;
    expect(discovery.opportunities).toHaveLength(0);
    const direct = await fixture.runtime.directOperationDecision(INTENT_ID, "sess-direct-law");
    expect(direct.kind).toBe("opportunities");
    if (direct.kind !== "opportunities") return;
    expect(direct.opportunities).toHaveLength(1);
  });

  it("acceptance 8: the existing send-intent laws are preserved — send compile still requires recipient evidence (typed refusal unchanged)", async () => {
    const fixture = assembleDirectLawFixture();
    const sendCompiled = await fixture.runtime.compile(
      {
        description: "send 10 USD",
        kind: "send",
        amount: "10.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        recipientId: "party-unknown",
        purpose: { code: "family_support" },
      },
      "sess-direct-law",
    );
    // send 编译需要 recipient 证据 —— 缺席 = typed 拒绝（既有法则，未改）。
    expect(sendCompiled.kind).toBe("refused");
    if (sendCompiled.kind !== "refused") return;
    expect(sendCompiled.refusal.code).toBe("intent_recipient_unverified");
  });

  it("acceptance 9 (production seam): the wired assembly + bridge serves the direct path — compile → honest empty discovery → the write face's fallback runs on the PRODUCTION-assembled intent runtime (no grant = approval_required, never a reader_error or binding_decision_missing; grant = dispatch + settled)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-p8-direct-seam-"));
    CREATED_DIRS.push(dir);
    setDataBaseDir(dir);
    const ledgerHandle = createPayswapGrantLedger({ now: () => NOW_MS });
    const senderRecord = {
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      schemaVersion: 1,
      revision: 2,
      declaredAt: NOW,
      evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
      operations: [
        {
          operation: "collections.create",
          status: "enabled",
          restrictions: [
            { kind: "currency", allow: ["USD"] },
            { kind: "purpose", allow: ["business_payment"] },
          ],
        },
      ],
    } as never;
    const submitted: Array<Record<string, unknown>> = [];
    // 宿主 proposal 面随批准备间增长（生产形态）—— 同一 runtime/同一 client 上翻转。
    const mutableProposals: { list: unknown[] } = { list: [] };
    const runtime = createPayswapDesktopAccountRuntime({
      keyStore: { ensureUnwrappedKey: async () => "k" },
      runtimeDependencies: {
        resolveStorePath: () => join(dir, "payswap-connections.json"),
        apiClient: {
          async request() {
            throw new Error("unexpected provider transport call: the direct decision path is pure");
          },
        },
        mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
      },
      intentRuntimeOptions: { now: () => NOW, idMinter: () => INTENT_ID },
      intentResolvers: {
        resolvePrincipal: (sessionId: string) => (sessionId === "sess-direct-law" ? SCOPE : null),
        resolveSenderCapability: (senderConnectionId: string) =>
          senderConnectionId === CONNECTION_ID ? senderRecord : null,
        resolveRecipientEvidence: () => null,
      },
      writeExecution: {
        now: () => NOW,
        grantLedger: () => ledgerHandle.ledger,
        approvalProposals: () => mutableProposals.list as never,
        resolveAdapterRegistry: () => {
          const registry = {
            resolve: (provider: string) =>
              provider === "stripe"
                ? {
                    provider: "stripe",
                    async submit(command: PayswapProviderSubmission) {
                      submitted.push(command as unknown as Record<string, unknown>);
                      return {
                        kind: "submitted" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_direct" },
                        providerStatus: "requires_payment_method" as const,
                        acknowledgedAt: NOW,
                      };
                    },
                    async readBack() {
                      return {
                        kind: "settled" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_direct" },
                        providerStatus: "succeeded" as const,
                        settledAt: NOW,
                        settledAmount: { value: "25.00", currency: "USD" },
                      };
                    },
                  }
                : null,
            supports: (provider: string, operation: string) =>
              provider === "stripe" && operation === "collections.create",
          } as never;
          return registry;
        },
        resolveConnectionFacts: (connectionId: string) =>
          connectionId === CONNECTION_ID
            ? {
                mode: "test" as const,
                providerId: "stripe",
                status: "connected" as const,
                capability: senderRecord,
              }
            : null,
        resolveBeneficiary: async () => null,
      },
    });
    const [serverPort, clientPort] = pairedPorts();
    const server = runtime.serve(serverPort);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
    try {
      // 真实提示词经桥编译（生产装配的 intentCompiler face）。
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      // 桥的发现面诚实空（honest enumeration —— B/C 类发现不覆盖 collect）。
      const discovery = await client.discoverOpportunities(compiled.intentId, "sess-direct-law", SCOPE);
      expect(discovery.kind).toBe("opportunities");
      if (discovery.kind !== "opportunities") return;
      expect(discovery.opportunities).toHaveLength(0);

      // 请求事实 = 生产 builder 纯重算（单一派生 —— 与运行时同一函数、同一输入）；
      // 测试只取其 legId/routeId/factsDigest 构造合法请求，绝不绕过被测路径
      //（被测决策记录由写面 fallback 经生产装配的 intentRuntime 自行取得）。
      const oracle = buildPayswapDirectOperationCandidate({
        intent: compileRealPromptIntent() as never,
        senderRecord,
      });
      const oracleRoute = oracle.settlementRoute;
      if (oracleRoute === null) throw new Error("oracle carries no route");
      const oracleLegId = oracleRoute.legs[0]?.legId ?? "";
      const idempotencyKey = payswapLegIdempotencyKey(
        { intentId: INTENT_ID, intentRevision: 1 },
        oracleLegId,
      );
      const baseRequest = {
        contractVersion: "6.0.0",
        operation: "collections.create",
        provider: "stripe",
        environment: "sandbox",
        principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
        account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
        subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
        fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
        intent: {
          intentId: compiled.intentId,
          intentRevision: 1,
          routeId: oracleRoute.routeId,
          legId: oracleLegId,
          factsDigest: oracle.obligations[0]?.factsDigest,
        },
        authorization: { authorizationId: "auth-absent", grantId: "auth-absent", grantSequence: 1 },
        approval: { approvalId: "apv-direct", cardDigest: "0".repeat(64) },
        idempotency: { key: idempotencyKey, derivationVersion: 1 },
        requestedAt: NOW,
      } as never;

      // 无 grant：桥的写面 → 直连 fallback（生产装配的 intentRuntime）→ binding 在
      // 权威记录上逐项通过、只差授权事实 → approval_required。接线断裂（face 拿不到
      // intentRuntime）= binding_decision_missing —— 本臂正是捕获那类回归。
      const bare = await client.submitProviderWrite(baseRequest, "sess-direct-law", SCOPE);
      expect(bare.kind, JSON.stringify(bare)).toBe("approval_required");
      expect(submitted).toHaveLength(0);

      // 有 grant：同一批准流铸造（tuple factsDigest 重写为决策记录 digest —— 与验收
      // 臂同法），proposal 同 tuple 派生 digest；写面 → P7 授权消耗 → 派发 → settled。
      const grant = mintedGrantThroughFlow(ledgerHandle);
      (grant as { tuple: { intent: { factsDigest: string } } }).tuple.intent.factsDigest =
        oracle.obligations[0]?.factsDigest ?? "";
      const tuple: PayswapAuthorizationTuple = {
        principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        source: { connectionId: CONNECTION_ID, accountId: ACCOUNT_ID },
        recipient: { recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, evidenceRef: "provider-read-back" },
        amount: { value: "25.00", currency: "USD" },
        purpose: "business_payment",
        route: {
          legs: [
            {
              legId: oracleLegId,
              provider: "stripe",
              recipientId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
              amount: "25.00",
              currency: "USD",
              idempotencyKey,
            },
          ],
        },
        checkout: { provider: "stripe", environment: "sandbox", captureMethod: "automatic", usage: "single", feeScope: "payswap" },
        fees: { maxTotalFees: "0.00" },
        intent: { intentId: INTENT_ID, intentRevision: 1, factsDigest: oracle.obligations[0]?.factsDigest ?? "" },
        expiresAt: NOW_MS + 3_600_000,
      };
      const proposal = {
        proposalId: "apv-direct",
        tuple,
        tupleDigest: payswapTupleDigest(tuple),
        workspaceId: SCOPE.workspaceKey,
        issuingPrincipal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
        issuedAt: NOW_MS,
        expiresAt: NOW_MS + 3_600_000,
        status: "approved",
        challengeId: "challenge-direct",
        targetKind: "card_instance",
      } as never;
      // 授权事实补充：同一批准流铸造的真实 grant（tuple factsDigest 已重写为决策
      // 记录 digest）+ 同 tuple 派生 digest 的已批准 proposal —— 宿主 proposal 面
      // 翻转后重问：同一 runtime（intent 注册表在册）、同一 client、同一 durable 根。
      const grantedRequest = {
        ...baseRequest,
        authorization: {
          authorizationId: grant.authorizationId,
          grantId: grant.authorizationId,
          grantSequence: grant.sequence,
        },
        approval: { approvalId: "apv-direct", cardDigest: payswapTupleDigest(grant.tuple) },
      } as never;
      mutableProposals.list = [proposal];
      const outcome = await client.submitProviderWrite(grantedRequest, "sess-direct-law", SCOPE);
      expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
      expect(submitted.length).toBeGreaterThanOrEqual(1);
      expect((submitted[0] as { amount?: { value: string } }).amount?.value).toBe("25.00");
    } finally {
      client.dispose();
      server.stop();
      runtime.dispose();
    }
  });

  it("acceptance 10 (§1 checkpoint): the registered tool flow — request_authorization through the production wiring derives every binding fact on the host and shows one real card; no caller-computed fields; deny = zero writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-p8-direct-tool-"));
    CREATED_DIRS.push(dir);
    setDataBaseDir(dir);
    const senderRecord = {
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      schemaVersion: 1,
      revision: 2,
      declaredAt: NOW,
      evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
      operations: [
        {
          operation: "collections.create",
          status: "enabled",
          restrictions: [
            { kind: "currency", allow: ["USD"] },
            { kind: "purpose", allow: ["business_payment"] },
          ],
        },
      ],
    } as never;
    const submitted: Array<Record<string, unknown>> = [];
    // 既有 approval host（D12.6 —— 发卡 + 卡推送住 host；电池用无 Electron 底座，
    // issueProposal/handleApprovalResolution/grantLedger/proposals 全真实）。
    const approvalHost = createPayswapDesktopApprovalHost({
      getMainWindowFrameUrl: () => "http://localhost:5173/index.html",
      financialMode: () => ({ active: true }),
      now: () => NOW_MS,
    });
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
      intentRuntimeOptions: { now: () => NOW, idMinter: () => INTENT_ID },
      intentResolvers: {
        resolvePrincipal: (sessionId: string) => (sessionId === "sess-direct-law" ? SCOPE : null),
        resolveSenderCapability: (senderConnectionId: string) =>
          senderConnectionId === CONNECTION_ID ? senderRecord : null,
        resolveRecipientEvidence: () => null,
      },
      requestAuthorizationIssuer: approvalHost,
      // J-FIX-20（§2）：受信卡目标解析（测试单窗口面 —— 卡绑定到解析出的 webContentsId）。
      resolveCardTarget: () => 1,
      writeExecution: {
        now: () => NOW,
        grantLedger: () => approvalHost.grantLedger(),
        approvalProposals: () => approvalHost.proposals(),
        resolveAdapterRegistry: () => {
          const registry = {
            resolve: (provider: string) =>
              provider === "stripe"
                ? {
                    provider: "stripe",
                    async submit(command: PayswapProviderSubmission) {
                      submitted.push(command as unknown as Record<string, unknown>);
                      return {
                        kind: "submitted" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_tool" },
                        providerStatus: "requires_payment_method" as const,
                        acknowledgedAt: NOW,
                      };
                    },
                    async readBack() {
                      return {
                        kind: "settled" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_tool" },
                        providerStatus: "succeeded" as const,
                        settledAt: NOW,
                        settledAmount: { value: "25.00", currency: "USD" },
                      };
                    },
                  }
                : null,
            supports: (provider: string, operation: string) =>
              provider === "stripe" && operation === "collections.create",
          } as never;
          return registry;
        },
        resolveConnectionFacts: (connectionId: string) =>
          connectionId === CONNECTION_ID
            ? {
                mode: "test" as const,
                providerId: "stripe",
                status: "connected" as const,
                capability: senderRecord,
              }
            : null,
        resolveBeneficiary: async () => null,
      },
    });
    const [serverPort, clientPort] = pairedPorts();
    const server = runtime.serve(serverPort);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
    try {
      // 真实提示词经桥编译（registered tool 流程起点 —— 无测试预置 proposal/grant）。
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      // registered tool：request_authorization —— host 派生全部绑定事实并发卡。
      const issued = await client.requestAuthorization(INTENT_ID, "sess-direct-law", SCOPE);
      expect((issued as { kind?: string }).kind, JSON.stringify(issued)).toBe("proposal_issued");
      const wire = issued as {
        kind: "proposal_issued";
        proposalId: string;
        operationKey: string;
        digest: string;
      };
      // 一张真实卡（恰一 proposal —— 无测试预置；无调用方自供字段 —— wire 的
      // 操作键/digest 都是 host 派生值）。
      expect(approvalHost.proposals()).toHaveLength(1);
      expect(wire.operationKey.length).toBeGreaterThan(0);
      expect(wire.digest.length).toBeGreaterThan(0);
      const legId = `leg-direct:${INTENT_ID}`;
      const routeId = `direct:${INTENT_ID}`;

      // ---- deny 等价臂（未获批准的解析 = 零 grant 铸造；零写）----
      const proposalsBefore = approvalHost.proposals();
      const wrongChallenge = approvalHost.handleApprovalResolution({
        ipcEvent: { sender: { id: 1, mainFrame: null }, senderFrame: { url: "http://localhost:5173/index.html" } },
        payload: {
          proposalId: wire.proposalId,
          challengeId: proposalsBefore[0]?.challengeId,
          challengeSecret: "not-the-issued-challenge",
          decision: "approve",
        },
      });
      // fail-closed 解析面：任何未批准结局（typed 拒绝族）都不铸 grant。
      expect(wrongChallenge.status !== "approved", JSON.stringify(wrongChallenge)).toBe(true);
      const writeAfterDeny = await client.submitProviderWrite(
        {
          contractVersion: "6.0.0",
          operation: "collections.create",
          provider: "stripe",
          environment: "sandbox",
          principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
          account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
          subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
          fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
          intent: { intentId: INTENT_ID, intentRevision: 1, routeId, legId, factsDigest: wire.digest },
          authorization: { authorizationId: "auth-absent", grantId: "auth-absent", grantSequence: 1 },
          approval: { approvalId: "apv-direct", cardDigest: wire.digest },
          idempotency: { key: wire.operationKey, derivationVersion: 1 },
          requestedAt: NOW,
        },
        "sess-direct-law",
        SCOPE,
      );
      // 无已批准 proposal = approval_required（永不执行；零派发）。
      expect(
        writeAfterDeny.kind === "approval_required" || writeAfterDeny.kind === "refused",
        JSON.stringify(writeAfterDeny),
      ).toBe(true);
      expect(submitted).toHaveLength(0);
      // grant 仍在册但零铸造（deny/失败解析从不铸 grant —— 单一铸造路径）。
      expect(approvalHost.grants()).toHaveLength(0);
      void legId;
      void routeId;
    } finally {
      client.dispose();
      server.stop();
      runtime.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // J-FIX-20（handoff 2026-12-17 §1）—— 渲染卡面的**真实** deny / approve 两臂。
  // acceptance 10 的 invalid-challenge 负臂原样保留（fail-closed 解析面）；本节补上
  // 携带**真实挑战**的卡面解析：deny → proposal=denied、零 grant、写面 approval_denied、
  // 零写入；approve → 真实 grant 铸造 → 同一批准流生成的授权事实直接驱动写面 →
  // P7 授权消耗 → 派发 → 读回 → reconciled $25.00，且执行状态投影恰一。
  // challenge 取自卡实例存储的签发面（= 受信 renderer 卡面持有的同一对
  // {challengeId, secret} —— 测试扮演卡实例；生产代码零改动、零测试专用旁路）。
  // ---------------------------------------------------------------------------

  /** 卡实例 challenge 的受信 renderer 侧登记面（§1.6.2 item 1 —— challenge 骑卡）：
   *  原样转发到真实卡实例存储，并留存签发结果供卡面解析臂使用。 */
  function challengeCapturingStore(): {
    store: PayswapCardInstanceChallengeStore;
    issued: Array<{ proposalId: string; challengeId: string; secret: string }>;
  } {
    const inner = createPayswapCardInstanceChallengeStore({ now: () => NOW_MS });
    const issued: Array<{ proposalId: string; challengeId: string; secret: string }> = [];
    const store: PayswapCardInstanceChallengeStore = {
      issue(input) {
        const challenge = inner.issue(input);
        if (challenge !== null) {
          issued.push({ proposalId: input.proposalId, challengeId: challenge.challengeId, secret: challenge.secret });
        }
        return challenge;
      },
      resolve(input) {
        return inner.resolve(input);
      },
      invalidateProposal(proposalId: string) {
        inner.invalidateProposal(proposalId);
      },
      pendingCount() {
        return inner.pendingCount();
      },
    };
    return { store, issued };
  }

  /** 真实卡面解析的 IPC 事件形状（senderFrame 与 sender.mainFrame 引用同一对象 ——
   *  Electron 语义的主框架判定；acceptance 10 的 invalid 事件缺此主框架同一性）。 */
  function trustedCardFrameEvent() {
    const mainFrame = { url: "http://localhost:5173/index.html" };
    return { sender: { id: 1, mainFrame }, senderFrame: mainFrame };
  }

  /** acceptance 11/12 的共享装配：真实批准 host（challenge 捕获）+ 受监督运行时 + 桥
   *  （与 acceptance 10 同形；唯一差异 = host 注入 challenge 捕获存储）。 */
  function assembleCardJourney() {
    const dir = mkdtempSync(join(tmpdir(), "payswap-p8-card-journey-"));
    CREATED_DIRS.push(dir);
    setDataBaseDir(dir);
    const senderRecord = {
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      schemaVersion: 1,
      revision: 2,
      declaredAt: NOW,
      evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
      operations: [
        {
          operation: "collections.create",
          status: "enabled",
          restrictions: [
            { kind: "currency", allow: ["USD"] },
            { kind: "purpose", allow: ["business_payment"] },
          ],
        },
      ],
    } as never;
    const submitted: Array<Record<string, unknown>> = [];
    const { store: challengeStore, issued: issuedChallenges } = challengeCapturingStore();
    const approvalHost = createPayswapDesktopApprovalHost({
      getMainWindowFrameUrl: () => "http://localhost:5173/index.html",
      financialMode: () => ({ active: true }),
      now: () => NOW_MS,
      challengeStore,
    });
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
      intentRuntimeOptions: { now: () => NOW, idMinter: () => INTENT_ID },
      intentResolvers: {
        resolvePrincipal: (sessionId: string) => (sessionId === "sess-direct-law" ? SCOPE : null),
        resolveSenderCapability: (senderConnectionId: string) =>
          senderConnectionId === CONNECTION_ID ? senderRecord : null,
        resolveRecipientEvidence: () => null,
      },
      requestAuthorizationIssuer: approvalHost,
      // An agent's call waits for an undecided card; this bridge client's budget is 5 s.
      decisionWaitMs: 200,
      // J-FIX-20（§2）：受信卡目标解析（测试单窗口面 —— 卡绑定到解析出的 webContentsId）。
      resolveCardTarget: () => 1,
      writeExecution: {
        now: () => NOW,
        grantLedger: () => approvalHost.grantLedger(),
        approvalProposals: () => approvalHost.proposals(),
        resolveAdapterRegistry: () => {
          const registry = {
            resolve: (provider: string) =>
              provider === "stripe"
                ? {
                    provider: "stripe",
                    async submit(command: PayswapProviderSubmission) {
                      submitted.push(command as unknown as Record<string, unknown>);
                      return {
                        kind: "submitted" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_card" },
                        providerStatus: "requires_payment_method" as const,
                        acknowledgedAt: NOW,
                      };
                    },
                    async readBack() {
                      return {
                        kind: "settled" as const,
                        providerRef: { canonicalKind: "collection" as const, providerObjectId: "pi_card" },
                        providerStatus: "succeeded" as const,
                        settledAt: NOW,
                        settledAmount: { value: "25.00", currency: "USD" },
                      };
                    },
                  }
                : null,
            supports: (provider: string, operation: string) =>
              provider === "stripe" && operation === "collections.create",
          } as never;
          return registry;
        },
        resolveConnectionFacts: (connectionId: string) =>
          connectionId === CONNECTION_ID
            ? {
                mode: "test" as const,
                providerId: "stripe",
                status: "connected" as const,
                capability: senderRecord,
              }
            : null,
        resolveBeneficiary: async () => null,
      },
    });
    const [serverPort, clientPort] = pairedPorts();
    const server = runtime.serve(serverPort);
    const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
    return { submitted, approvalHost, issuedChallenges, runtime, server, client };
  }

  it("acceptance 11 (J-FIX-20 §1): a real denial through the rendered card — correct challenge + decision deny → proposal denied, zero grants, zero writes, the write face answers approval_denied", async () => {
    const { submitted, approvalHost, issuedChallenges, runtime, server, client } = assembleCardJourney();
    try {
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE);
      expect((issued as { kind?: string }).kind, JSON.stringify(issued)).toBe("proposal_issued");
      const wire = issued as { kind: "proposal_issued"; proposalId: string; operationKey: string; digest: string };
      expect(approvalHost.proposals()).toHaveLength(1);
      // 真实卡面挑战恰一（challenge 骑卡 —— 与 renderer 卡面持有的 {challengeId, secret} 同一对）。
      expect(issuedChallenges).toHaveLength(1);
      const challenge = issuedChallenges[0]!;
      expect(challenge.proposalId).toBe(wire.proposalId);
      expect(approvalHost.proposals()[0]?.challengeId).toBe(challenge.challengeId);

      // ---- 真实拒绝（渲染卡面的 deny 按钮：正确 challenge + decision deny）----
      const verdict = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(),
        payload: {
          proposalId: wire.proposalId,
          challengeId: challenge.challengeId,
          challengeSecret: challenge.secret,
          decision: "deny",
        },
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("denied");
      expect(approvalHost.proposals()[0]?.status).toBe("denied");
      expect(approvalHost.grants()).toHaveLength(0);

      // 拒绝后的写面重问：引用全部合法（wire 派生），但授权事实永不成立 → approval_denied。
      const writeAfterDenial = await client.submitProviderWrite(
        {
          contractVersion: "6.0.0",
          operation: "collections.create",
          provider: "stripe",
          environment: "sandbox",
          principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
          account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
          subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
          fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
          intent: {
            intentId: compiled.intentId,
            intentRevision: 1,
            routeId: `direct:${compiled.intentId}`,
            legId: `leg-direct:${compiled.intentId}`,
            factsDigest: wire.digest,
          },
          authorization: { authorizationId: "auth-absent", grantId: "auth-absent", grantSequence: 1 },
          approval: { approvalId: wire.proposalId, cardDigest: wire.digest },
          idempotency: { key: wire.operationKey, derivationVersion: 1 },
          requestedAt: NOW,
        } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(writeAfterDenial.kind, JSON.stringify(writeAfterDenial)).toBe("refused");
      if (writeAfterDenial.kind === "refused") {
        expect(writeAfterDenial.refusal.code).toBe("approval_denied");
      }
      expect(submitted).toHaveLength(0);
      expect(approvalHost.grants()).toHaveLength(0);
    } finally {
      client.dispose();
      server.stop();
      runtime.dispose();
    }
  });

  it("acceptance 12 (J-FIX-20 §1): a successful approval through the rendered card — correct challenge + decision approve → real grant minted → the same flow's authorization facts drive the write face → dispatched → reconciled $25.00, and get_execution_status shows exactly one projection", async () => {
    const { submitted, approvalHost, issuedChallenges, runtime, server, client } = assembleCardJourney();
    try {
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE);
      expect((issued as { kind?: string }).kind, JSON.stringify(issued)).toBe("proposal_issued");
      const wire = issued as { kind: "proposal_issued"; proposalId: string; operationKey: string; digest: string };
      expect(approvalHost.proposals()).toHaveLength(1);
      expect(issuedChallenges).toHaveLength(1);
      const challenge = issuedChallenges[0]!;
      expect(challenge.proposalId).toBe(wire.proposalId);

      // ---- 真实批准（渲染卡面的 approve 按钮：正确 challenge + decision approve）----
      const verdict = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(),
        payload: {
          proposalId: wire.proposalId,
          challengeId: challenge.challengeId,
          challengeSecret: challenge.secret,
          decision: "approve",
        },
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("approved");
      expect(approvalHost.proposals()[0]?.status).toBe("approved");
      const grants = approvalHost.grants();
      expect(grants).toHaveLength(1);
      const grant = grants[0]!;

      // 同一批准流铸造的授权事实驱动的写请求 —— 无任何改写/占位。
      const grantedRequest = {
        contractVersion: "6.0.0",
        operation: "collections.create",
        provider: "stripe",
        environment: "sandbox",
        principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
        account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
        subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
        fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
        intent: {
          intentId: compiled.intentId,
          intentRevision: 1,
          routeId: `direct:${compiled.intentId}`,
          legId: `leg-direct:${compiled.intentId}`,
          factsDigest: wire.digest,
        },
        authorization: {
          authorizationId: grant.authorizationId,
          grantId: grant.authorizationId,
          grantSequence: grant.sequence,
        },
        approval: { approvalId: wire.proposalId, cardDigest: payswapTupleDigest(grant.tuple) },
        idempotency: { key: wire.operationKey, derivationVersion: 1 },
        requestedAt: NOW,
      } as never;
      const outcome = await client.submitProviderWrite(grantedRequest, "sess-direct-law", SCOPE);
      expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
      expect(submitted).toHaveLength(1);
      expect((submitted[0] as { amount?: { value: string } }).amount?.value).toBe("25.00");

      // 执行状态投影：同一 runtime 的 get_execution_status face 恰一（leg-submitted →
      // read-back 已对账）；read-only 重问不改变证据、不产生第二次派发。
      const status = (await client.getExecutionStatus(
        { intentId: compiled.intentId },
        "sess-direct-law",
        SCOPE,
      )) as { kind?: string; items?: Array<{ idempotencyKey?: string; operationId?: string; legId?: string; status?: string }> };
      expect(status.kind, JSON.stringify(status)).toBe("execution_status");
      expect(status.items).toHaveLength(1);
      expect(status.items?.[0]?.idempotencyKey).toBe(wire.operationKey);
      expect(status.items?.[0]?.legId).toBe(`leg-direct:${compiled.intentId}`);
      const statusAgain = await client.getExecutionStatus(
        { intentId: compiled.intentId },
        "sess-direct-law",
        SCOPE,
      );
      expect(statusAgain).toEqual(status);
      expect(submitted).toHaveLength(1);
    } finally {
      client.dispose();
      server.stop();
      runtime.dispose();
    }
  });

  it("acceptance 13 (J-MVP-1 proposal continuation): the agent carries only the approved proposalId — unknown/pending/denied continuations never touch the provider; after a real approval the host derives every binding fact and dispatches exactly once ($25.00); a repeated continuation replays the stored outcome without a second submission", async () => {
    const { submitted, approvalHost, issuedChallenges, runtime, server, client } =
      assembleCardJourney();
    try {
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE);
      expect((issued as { kind?: string }).kind, JSON.stringify(issued)).toBe("proposal_issued");
      const wire = issued as { kind: "proposal_issued"; proposalId: string };
      expect(issuedChallenges).toHaveLength(1);

      // ---- 否定臂 1：猜测的 proposalId = typed 拒绝，零 provider 触达 ----
      const unknownContinuation = await client.submitProviderWrite(
        { contractVersion: "6.0.0", proposalId: "psp_does-not-exist" } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(unknownContinuation.kind, JSON.stringify(unknownContinuation)).toBe("refused");
      if (unknownContinuation.kind === "refused") {
        expect(unknownContinuation.refusal.code).toBe("continuation_proposal_unknown");
      }
      expect(submitted).toHaveLength(0);

      // ---- 否定臂 2：pending proposal（人还没批）= approval_required 结局，零执行 ----
      const pendingContinuation = await client.submitProviderWrite(
        { contractVersion: "6.0.0", proposalId: wire.proposalId } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(pendingContinuation.kind, JSON.stringify(pendingContinuation)).toBe(
        "approval_required",
      );
      expect(submitted).toHaveLength(0);
      expect(approvalHost.grants()).toHaveLength(0);

      // ---- 否定臂 3：deny 之后续接同一 proposal = typed approval_denied ----
      const challenge = issuedChallenges[0]!;
      const denyVerdict = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(),
        payload: {
          proposalId: wire.proposalId,
          challengeId: challenge.challengeId,
          challengeSecret: challenge.secret,
          decision: "deny",
        },
      });
      expect(denyVerdict.status, JSON.stringify(denyVerdict)).toBe("denied");
      const deniedContinuation = await client.submitProviderWrite(
        { contractVersion: "6.0.0", proposalId: wire.proposalId } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(deniedContinuation.kind, JSON.stringify(deniedContinuation)).toBe("refused");
      if (deniedContinuation.kind === "refused") {
        expect(deniedContinuation.refusal.code).toBe("approval_denied");
      }
      expect(submitted).toHaveLength(0);

      // ---- 批准（新 proposal —— deny 已消耗该卡的 challenge）----
      const issued2 = await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE);
      expect((issued2 as { kind?: string }).kind, JSON.stringify(issued2)).toBe("proposal_issued");
      const wire2 = issued2 as { kind: "proposal_issued"; proposalId: string };
      const challenge2 = issuedChallenges.at(-1)!;
      expect(challenge2.proposalId).toBe(wire2.proposalId);

      // ---- 正臂：agent 的调用在卡未决时就开始等待；商户批准后 host 派生全部绑定事实并
      // 恰好派发一次（等待期间零派发 —— desktop CONTRACT "Approval continues the request"）----
      const waiting = client.submitProviderWrite(
        { contractVersion: "6.0.0", proposalId: wire2.proposalId } as never,
        "sess-direct-law",
        SCOPE,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(submitted).toHaveLength(0);
      const approveVerdict = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(),
        payload: {
          proposalId: wire2.proposalId,
          challengeId: challenge2.challengeId,
          challengeSecret: challenge2.secret,
          decision: "approve",
        },
      });
      expect(approveVerdict.status, JSON.stringify(approveVerdict)).toBe("approved");
      expect(approvalHost.grants()).toHaveLength(1);

      const outcome = await waiting;
      expect(
        outcome.kind === "reconciled" || outcome.kind === "executed",
        JSON.stringify(outcome),
      ).toBe(true);
      expect(submitted).toHaveLength(1);
      expect((submitted[0] as { amount?: { value: string } }).amount?.value).toBe("25.00");
      expect((submitted[0] as { idempotencyKey?: string }).idempotencyKey).toBe(wire2.operationKey);

      // ---- 恰一次：同一续接重问 = 在册结局重放（零新派发）----
      const repeatOutcome = await client.submitProviderWrite(
        { contractVersion: "6.0.0", proposalId: wire2.proposalId } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(
        repeatOutcome.kind === "executed" || repeatOutcome.kind === "reconciled",
        JSON.stringify(repeatOutcome),
      ).toBe(true);
      expect(submitted).toHaveLength(1);
    } finally {
      client.dispose();
      server.stop();
      runtime.dispose();
    }
  });
});
