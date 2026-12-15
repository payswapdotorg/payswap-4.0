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
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapGrantLedger,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapIntentScopeResolution,
  type PayswapAuthorizationTuple,
  type PayswapGrantRecord,
} from "@zcode/shared/payswap";
import {
  buildPayswapDirectOperationCandidate,
  compilePayswapIntent,
  createPayswapIntentRuntime,
  createPayswapDurableStateProduction,
  payswapFinancialIntentSchema,
} from "@zcode/services/node";
import type { PayswapIntentRuntime, PayswapIntentRuntimeDependencies } from "@zcode/services/node";
import { createPayswapProviderWriteFace } from "../src/main/payswap/writeExecutionFace.js";
import type { PayswapDesktopWriteExecutionDependencies } from "../src/main/payswap/writeExecutionFace.js";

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
      contractVersion: "5.2.0",
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
      account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
      subject: { kind: "existing_object", money: { value: "25.00", currency: "USD" } },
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
      contractVersion: "5.2.0",
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
      account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
      subject: { kind: "existing_object", money: { value: "25.00", currency: "USD" } },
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
});
