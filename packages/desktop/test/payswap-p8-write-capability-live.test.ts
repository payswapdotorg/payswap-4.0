/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据的 **LIVE DoD** 电池（真实 api.stripe.com、
 * 真实 sandbox 账户、真实 sk_test_ 键）。`ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY`
 * 缺席时整组跳过：CI / 电池零网络；键在但非 `sk_test_` 前缀直接红（键值绝不打印、
 * 绝不入日志、绝不入证据 —— 证据只落结局状态形状）。
 *
 * DoD（TL handoff 2026-12-12 §5 Worker 1）：**真实连接的 Stripe sandbox 账户**经
 * 生产 resolver 工厂（真实读回 → 真实证据端口 → 真实推导）走 New Task 写管线：
 * compile（显式提名 transfers.create）→ discover（真实资格引擎裁决可行）→
 * binding（引用逐项绑定权威决策记录）→ 到达**受信授权阶段**（approval_required
 * —— 绑定全过、只差已批准 proposal；零 provider 写请求），且写能力门与资格引擎
 * 在**真实推导记录**上直接放行 transfers.create / 拒绝 payouts.create 与异币种。
 * 派发面是永不派发的哨兵 adapter —— 本电池在真实账户上零写请求（连读回都只走
 * /v1/account 只读面）。
 *
 * 被钉住的验收行（每行都是 GAP-1 的真实 API 证明）：
 * 1. **供图半**：sender 记录携带由真实读回派生的写条目；账户身份 = 读回真值
 *    （acct_*）；单一路径（记录条目 ≡ 运行时证据面再推导）。
 * 2. **两门一致**（I23/I24）：同一条真实记录过资格引擎（结算腿查询可行）且过写
 *    能力门（permitted）—— 两引擎都未被削弱。
 * 3. **诚实边界**：refunds.create 无 /v1/account 读回面 → 记录无条目（unknown =
 *    不支持）；payouts.create 按真实 payouts_enabled 派生（2026-12-12 观测
 *    false → restricted —— 账户状态变化时此行诚实变红）。
 * 4. **到达受信授权阶段**：approval_required 且哨兵零触达、零 durable 事实。
 * 5. **异币种**：资格引擎按真实 currency 限制裁决不可行。
 * 6. **零凭据外泄**：记录 / 结局 / 证据 / 连接 store 落盘字节全不含键材料。
 *
 * 凭据拓扑边界（诚实披露）：本台架不设 `credentialCustody` → legacy（= 非 Windows
 * 生产组合），真键在本进程内可读、可分类。Windows 生产组合是 `custodian-required`
 * （main 进程只见路由占位串，键类别不可读 → 写条目保守 restricted）—— 该边界
 * 归 TL 裁决（键类别证据面，例如连接时记录键类别），不在本波。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createPayswapApprovalFlow,
  createPayswapCardInstanceChallengeStore,
  createPayswapGrantLedger,
  evaluatePayswapOperationCapability,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
  type PayswapFinancialIntent,
  type PayswapGrantRecord,
  type PayswapOperationRequest,
  type PayswapResolvedBeneficiary,
} from "@zcode/shared/payswap";
import {
  derivePayswapWriteOperationCapabilities,
  evaluatePayswapEligibility,
  type PayswapWriteCapabilityEvidence,
} from "@zcode/services/node";
import { describe, expect, it } from "vitest";
import {
  PIPE_COUNTERPARTY,
  PIPE_NOW,
  PIPE_NOW_MS,
  PIPE_PURPOSE,
  PIPE_RECIPIENT,
  PIPE_SCOPE,
  PIPE_SESSION,
  assembleWriteCapabilityPipe,
  neverDispatchAdapter,
  sequentialConnectionIdMinter,
  sequentialIntentIdMinter,
} from "./helpers/payswapWriteCapabilityPipe.js";

const LIVE_SECRET = (process.env.ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY ?? "").trim();
const LIVE_KEY_CLASS_OK = LIVE_SECRET.startsWith("sk_test_");

const fixtureNow = () => PIPE_NOW;

// 缺键 → 整组跳过（CI / 电池零网络）；键在 → 先验类别（非 sk_test_ 直接红）。
const suite = LIVE_SECRET ? describe : describe.skip;

suite("payswap P8 write-capability LIVE DoD (real api.stripe.com; env-provisioned sk_test_ key only)", () => {
  it("refuses to run against a key that is not a test-mode secret key (key value never logged)", () => {
    expect(
      LIVE_KEY_CLASS_OK,
      "ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY must be an sk_test_ secret key; live keys and restricted (rk_) keys are refused for this battery.",
    ).toBe(true);
  });

  if (!LIVE_KEY_CLASS_OK) return;

  it("drives the New Task write pipe to the trusted authorization stage on a real Stripe sandbox account", async () => {
    const sentinel = neverDispatchAdapter();
    const fixture = assembleWriteCapabilityPipe({
      now: fixtureNow,
      idMinter: sequentialIntentIdMinter(),
      mintConnectionId: sequentialConnectionIdMinter(),
      withWriteCapabilityEvidence: true,
      adapter: sentinel.adapter,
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
    try {
      // ---- 行 1：两次真实连接（发现引擎要求两条相向 send 意图）----
      const local = await fixture.connectAccount(LIVE_SECRET);
      const counterparty = await fixture.connectAccount(LIVE_SECRET);
      expect(local).not.toBe(counterparty);
      fixture.declareRecipient(PIPE_RECIPIENT);
      fixture.declareRecipient(PIPE_SCOPE.principalId);

      // ---- 行 1b：运行时证据面 = 证据模块的真实读面产物（零凭据材料）----
      const evidence: PayswapWriteCapabilityEvidence | null = await (
        await fixture.runtime.getRuntime()
      ).writeCapabilityEvidence(local);
      expect(evidence, "the runtime evidence face must return read-back evidence for a live stripe connection").not.toBeNull();
      if (evidence === null) return;
      expect(evidence.providerId).toBe("stripe");
      expect(evidence.providerAccountId).toMatch(/^acct_/);
      expect(evidence.defaultCurrency).toMatch(/^[A-Z]{3}$/);
      expect(JSON.stringify(evidence).includes(LIVE_SECRET)).toBe(false);
      // 结算币种 = 账户读回的 default_currency（真实读回事实，不由测试硬编码）。
      const currency = evidence.defaultCurrency!;

      // ---- 行 2：生产工厂的 sender 记录 = 真实读回 + 真实推导 ----
      const record = await fixture.productionResolvers.resolveSenderCapability(local);
      expect(record, "sender record must derive from the live read-back").not.toBeNull();
      if (record === null) return;
      expect(record.providerId).toBe("stripe");
      expect(record.evidence.providerAccountId).toBe(evidence.providerAccountId);
      expect(JSON.stringify(record).includes(LIVE_SECRET)).toBe(false);
      // 单一路径：记录的写条目 ≡ 同一推导对运行时证据面的再推导。
      const derived = derivePayswapWriteOperationCapabilities(evidence);
      for (const entry of derived) {
        const recordEntry = record.operations.find((row) => row.operation === entry.operation);
        expect(recordEntry, `record entry for ${entry.operation}`).toBeDefined();
        expect(recordEntry?.status).toBe(entry.status);
      }
      // transfers capability active（2026-12-12 观测）→ transfers.create enabled +
      // 三维结构化限制（currency allow = 读回 default_currency）。
      const transfer = record.operations.find((row) => row.operation === "transfers.create");
      expect(transfer, "transfers.create must be evidenced (account observed transfers:active)").toBeDefined();
      expect(transfer?.status).toBe("enabled");
      expect(transfer?.restrictions.map((row) => row.kind)).toEqual(["currency", "purpose", "recipientKind"]);
      expect(transfer?.restrictions.find((row) => row.kind === "currency")?.allow).toEqual([currency]);
      // J-FIX-2：refunds.create 账户级支持 = 已记载 API 可用性（无 capability 旗）
      // —— 真实记录条目在场 + 诚实 note；事务级资格归规划门的交易绑定证据。
      const refunds = record.operations.find((row) => row.operation === "refunds.create");
      expect(refunds, "refunds.create must be evidenced at the account level (documented API support)").toBeDefined();
      expect(refunds?.status).toBe("enabled");
      expect(refunds?.restrictions.map((row) => row.kind)).toEqual(["currency", "purpose", "recipientKind"]);

      // ---- 行 3：对手方 send 意图（真实推导记录佐证的显式提名；40 < 100 → 本地 survivor）----
      const counterpartyRecord = await fixture.productionResolvers.resolveSenderCapability(counterparty);
      if (counterpartyRecord === null) throw new Error("counterparty sender record missing");
      const counterpartyIntent: PayswapFinancialIntent = {
        schemaVersion: 1,
        revision: 1,
        intentId: "77777773-7777-7e73-9abc-0123456789ab",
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

      // ---- 行 4：compile（显式提名写操作）→ discover（真实资格引擎裁决可行）----
      const compiled = await fixture.client.compileIntent(
        {
          description: `send 100.00 ${currency} to ${PIPE_RECIPIENT}`,
          kind: "send",
          amount: "100.00",
          currency,
          senderConnectionId: local,
          recipientId: PIPE_RECIPIENT,
          operation: "transfers.create",
          purpose: { code: PIPE_PURPOSE },
        },
        PIPE_SESSION,
        PIPE_SCOPE,
      );
      if (compiled.kind !== "compiled") {
        throw new Error(`expected compiled, got ${JSON.stringify(compiled)}`);
      }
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
        throw new Error(`no route_legs candidate: ${JSON.stringify(discovered.opportunities.map((row) => ({ state: row.state, infeasibility: row.infeasibilityCodes })))}`);
      }
      expect(candidate.state).toBe("feasible");
      expect(candidate.infeasibilityCodes).not.toContain("opportunity_settlement_ineligible");
      const leg = candidate.settlementRoute.legs.find(
        (row) => row.payer.kind === "connected-account" && row.payer.principalId === PIPE_SCOPE.principalId,
      );
      if (leg === undefined || leg.payer.kind !== "connected-account") throw new Error("no local payer leg");
      expect(leg.providerOperation).toBe("transfers.create");
      expect(leg.amount).toEqual({ value: "60.00", currency });
      const obligation = candidate.obligations.find((row) => row.intentId === compiled.intentId);
      if (obligation === undefined) throw new Error("no obligation for the local intent");

      // ---- 行 5（I23/I24 两门一致）：同一条真实记录过资格引擎且过写能力门 ----
      const engineAnswer = evaluatePayswapEligibility({
        query: {
          operation: "transfers.create",
          connectionId: local,
          constraints: { currency, purpose: PIPE_PURPOSE, recipientKind: "verified-recipient" },
        },
        record,
        now: PIPE_NOW,
      });
      expect(engineAnswer.kind).toBe("answer");
      if (engineAnswer.kind === "answer") expect(engineAnswer.eligible).toBe(true);
      const beneficiary: PayswapResolvedBeneficiary = {
        beneficiaryId: PIPE_RECIPIENT,
        revision: 2,
        verified: true,
        payoutEligible: true,
        destinationKind: "connect_account",
        providerDestinationId: "acct_connected_9",
      };
      const gateVerdict = evaluatePayswapOperationCapability({
        environment: "sandbox",
        operation: "transfers.create",
        record,
        expectedConnectionId: local,
        expectedProviderId: "stripe",
        expectedRevision: record.revision,
        money: { value: "60.00", currency },
        purpose: PIPE_PURPOSE,
        beneficiary,
        beneficiaryRequired: true,
      });
      expect(gateVerdict).toEqual({ kind: "permitted" });
      // 资格引擎按真实限制拒绝：payouts.create（2026-12-12 观测 payouts_enabled=false
      // → restricted；账户状态变化时此行诚实变红）与异币种。
      const payoutsAnswer = evaluatePayswapEligibility({
        query: {
          operation: "payouts.create",
          connectionId: local,
          constraints: { currency, purpose: PIPE_PURPOSE, recipientKind: "verified-recipient" },
        },
        record,
        now: PIPE_NOW,
      });
      expect(payoutsAnswer).toMatchObject({ kind: "answer", eligible: false });
      const negativeCurrency = currency === "EUR" ? "GBP" : "EUR";
      const currencyAnswer = evaluatePayswapEligibility({
        query: {
          operation: "transfers.create",
          connectionId: local,
          constraints: { currency: negativeCurrency, purpose: PIPE_PURPOSE, recipientKind: "verified-recipient" },
        },
        record,
        now: PIPE_NOW,
      });
      expect(currencyAnswer).toMatchObject({ kind: "answer", eligible: false });

      // ---- 行 6：授权 tuple（账户身份 = 读回真值）→ 真实批准流发卡（不批准）----
      const tuple: PayswapAuthorizationTuple = {
        principal: PIPE_SCOPE.principalId,
        source: { connectionId: local, accountId: evidence.providerAccountId! },
        recipient: { recipientId: PIPE_RECIPIENT, evidenceRef: `ev-${PIPE_RECIPIENT}` },
        amount: { value: leg.amount.value, currency: leg.amount.currency },
        purpose: PIPE_PURPOSE,
        route: {
          legs: [
            {
              legId: leg.legId,
              provider: "stripe",
              recipientId: PIPE_RECIPIENT,
              amount: leg.amount.value,
              currency: leg.amount.currency,
              idempotencyKey: payswapLegIdempotencyKey({ intentId: compiled.intentId, intentRevision: 1 }, leg.legId),
            },
          ],
        },
        fees: { maxTotalFees: "1.00" },
        intent: { intentId: compiled.intentId, intentRevision: 1, factsDigest: obligation.factsDigest },
        expiresAt: PIPE_NOW_MS + 3_600_000,
      };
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
      const grant: PayswapGrantRecord = {
        authorizationId: "auth-live-unapproved",
        sequence: 1,
        tuple,
        tupleDigest: payswapTupleDigest(tuple),
        principal: PIPE_SCOPE.principalId,
        workspaceId: PIPE_SCOPE.workspaceKey,
        issuedAt: PIPE_NOW_MS,
        expiresAt: PIPE_NOW_MS + 3_600_000,
      } as unknown as PayswapGrantRecord;
      const request: PayswapOperationRequest = {
        contractVersion: "5.1.0",
        operation: "transfers.create",
        provider: "stripe",
        environment: "sandbox",
        principal: { principalId: PIPE_SCOPE.principalId, workspaceId: PIPE_SCOPE.workspaceKey },
        account: { connectionId: local, providerAccountId: evidence.providerAccountId!, capabilityRevision: leg.payer.capabilityRevision },
        subject: {
          kind: "outbound",
          money: { value: leg.amount.value, currency: leg.amount.currency },
          beneficiary: { beneficiaryId: PIPE_RECIPIENT, revision: 2 },
        },
        fees: { basis: "none", amount: { value: "0.00", currency: leg.amount.currency }, disclosedAt: PIPE_NOW },
        intent: {
          intentId: compiled.intentId,
          intentRevision: 1,
          routeId: candidate.settlementRoute.routeId,
          legId: leg.legId,
          factsDigest: obligation.factsDigest,
        },
        authorization: { authorizationId: grant.authorizationId, grantId: grant.authorizationId, grantSequence: grant.sequence },
        approval: { approvalId: "apv-live", cardDigest: payswapTupleDigest(tuple) },
        idempotency: { key: tuple.route.legs[0]!.idempotencyKey, derivationVersion: 1 },
        requestedAt: PIPE_NOW,
      };

      // ---- 行 7：写宿主链（真实重发现 + 绑定）→ 受信授权阶段 ----
      const outcome = await fixture.client.submitProviderWrite(request, PIPE_SESSION, PIPE_SCOPE);
      expect(outcome, JSON.stringify(outcome)).toEqual({
        kind: "approval_required",
        message: expect.stringContaining("The operation was not executed"),
      });
      // 零 provider 写触达（哨兵零调用）；零 durable 事实（永不执行）。
      expect(sentinel.touches()).toBe(0);
      expect(fixture.submitted).toHaveLength(0);
      expect(fixture.runtime.durableState.readEvidence()).toEqual({ status: "ok", records: [] });
      expect(fixture.runtime.durableState.plannedOperations.size()).toBe(0);
      expect(JSON.stringify(outcome).includes(LIVE_SECRET)).toBe(false);

      // ---- 行 8：at-rest（连接 store 落盘字节永不携带键材料）----
      const rawConnections = await readFile(join(fixture.dir, "payswap-connections.json"), "utf-8");
      expect(rawConnections.includes(LIVE_SECRET)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  }, 180_000);
});
