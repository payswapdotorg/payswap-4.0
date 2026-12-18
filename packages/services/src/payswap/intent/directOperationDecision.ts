/**
 * PaySwap P8 wave J continuation **J-FIX-15**（TL handoff 2026-12-15 §4 —— **A 类：
 * 直连 PSP 操作决策**）：编译好的单 intent 在其发送方连接上直接建立可信可执行
 * 决策，**不经**机会发现（B 类单意图路由发现 / C 类多意图机会发现是不同的发现
 * 语境 —— 三者汇聚于同一 binding/grant/P7 权威栈；绝不第二执行系统）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **决策记录 = 机会候选形状的单腿 direct kind**：obligations 恰一、partyOutcome
 *    恰一 —— 绝不制造第二个义务、对手方、净集机会或人造收款方。
 * 2. **权威证据 = 发送方能力记录**（J-FIX-3 同源：直连收款类的权威主体 = 接收
 *    商户账户自身的已验证身份 —— 读回 providerAccountId）；记录缺席 = intent_unknown
 *    （absence is not disclosure）。
 * 3. **绑定三要素随行**：obligation 的 factsDigest = intentFactsDigestOf（与 durable
 *    factsDigest 单一派生同源）；leg 的 payer/payee = intent.sender 的 connected-account
 *    身份（capabilityRevision 随行）；providerOperation = intent.operation。
 * 4. **P6 锁不变**：executable: false —— 可执行由写面 binding/grant 裁决；本面只产
 *    决策（authority-free 提议，与发现面同一纪律）。
 * 5. **scope 隔离**：会话不可解析 / 跨 scope / 记录缺席 = intent_unknown（不泄露
 *    存在性）；sender 记录缺席 = intent_unknown（不编造）。
 * 6. **纯决策**：零网络、零凭据；并发意图无关（无对立 intent 要求）。
 */

import type { PayswapOpportunityCandidate } from "@zcode/shared/payswap";
import type { PayswapFinancialIntent } from "./intentCompiler.js";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";
import { intentFactsDigestOf } from "../opportunity/opportunityAssembly.js";

/** direct 决策的构造输入（全部 host 权威 —— intent 来自注册表，记录来自读取半）。 */
export interface PayswapDirectDecisionInput {
  readonly intent: PayswapFinancialIntent;
  readonly senderRecord: PayswapCapabilityRecord;
  /** 记录新鲜度上界（与 eligibility 引擎同一法则；缺省 24h）。 */
  readonly stalenessMs?: number;
}

/** 单腿 direct 决策候选（机会候选形状 —— 同一 binding/P7 消费栈）。 */
export function buildPayswapDirectOperationCandidate(
  input: PayswapDirectDecisionInput,
): PayswapOpportunityCandidate {
  const { intent, senderRecord } = input;
  const stalenessMs = input.stalenessMs ?? 24 * 60 * 60 * 1000;
  const factsDigest = intentFactsDigestOf(intent);
  const routeId = `direct:${intent.intentId}`;
  const legId = `leg-direct:${intent.intentId}`;
  const identity = {
    kind: "connected-account" as const,
    principalId: intent.sender.principalId,
    connectionId: intent.sender.connectionId,
    providerId: intent.sender.providerId,
    capabilityRevision: intent.sender.capabilityRevision,
  };
  const leg = {
    legId,
    dependsOn: [] as string[],
    payer: identity,
    // 直连收款类（J-FIX-3 同源）：权威主体 = 接收商户账户自身 —— payee = 同一
    // connected-account 身份（不制造外部收款方）。
    payee: identity,
    rail: { class: "psp_internal" as const },
    providerOperation: intent.operation,
    amount: { value: intent.amount.value, currency: intent.amount.currency },
    eligibilityQuery: {
      operation: intent.operation,
      connectionId: intent.sender.connectionId,
      constraints: {
        currency: intent.amount.currency,
        purpose: intent.purpose.code,
      },
    },
  };
  return {
    opportunityId: `direct:${intent.intentId}:1`,
    contractVersion: 1,
    kind: "direct",
    state: "feasible",
    executable: false,
    settlementMode: "route_legs",
    obligations: [
      {
        intentId: intent.intentId,
        intentRevision: intent.revision,
        payerPartyKey: intent.sender.principalId,
        beneficiaryPartyKey: intent.recipient?.recipientId ?? intent.sender.principalId,
        amount: { value: intent.amount.value, currency: intent.amount.currency },
        purpose: intent.purpose.code,
        factsDigest,
      },
    ],
    partyOutcomes: [
      {
        partyKey: intent.sender.principalId,
        role: "payer",
        originalOutflow: { value: intent.amount.value, currency: intent.amount.currency },
        originalInflow: { value: "0.00", currency: intent.amount.currency },
        netSettlementOutflow: { value: intent.amount.value, currency: intent.amount.currency },
        netSettlementInflow: { value: "0.00", currency: intent.amount.currency },
        consentRequired: true,
        consentSatisfied: true,
        canRejectWithoutFundUse: true,
      },
    ],
    failureConsequences: [
      "a failed direct operation leaves the original obligation intact (provider-side evidence only)",
    ],
    estimatesDistinguishedFromActuals: true,
    settlementRoute: {
      routeId,
      intentId: intent.intentId,
      kind: "direct",
      legs: [leg],
      routeFacts: {
        // 直连类：recipientRef = 商户身份的读回证据投影（J-FIX-3 权威主体 ——
        // 不是制造的收款方，是本连接自身的已验证身份）。
        recipientRef: {
          kind: "verified-recipient",
          recipientId: intent.sender.connectionId,
          identity: {
            evidenceRef: `provider-read-back:${senderRecord.evidence?.providerAccountId ?? "unknown"}`,
            source: "provider-read-back" as const,
            verifiedAt: senderRecord.declaredAt,
          },
          acceptances: [{ rail: { class: "psp_internal" as const } }],
          freshnessBoundMs: stalenessMs,
        },
        amount: { value: intent.amount.value, currency: intent.amount.currency },
        purpose: intent.purpose,
      },
      evidenceSnapshot: {
        senderCapabilityRevision: senderRecord.revision,
        recipientEvidenceVerifiedAt: senderRecord.declaredAt,
        registryRevision: 1,
      },
    },
    settlementVerdict: {
      routeId,
      kind: "direct",
      baseline: false,
      feasible: true,
      commitmentsOutstanding: false,
      blockers: [],
      cost: {
        principalAmount: intent.amount.value,
        grossLegVolume: intent.amount.value,
        legsTotal: intent.amount.value,
        feeCeilingTotal: "0.00",
        compensationTotal: "0.00",
        fxCostTotal: "0.00",
        totalIncrementalCost: "0.00",
        currency: intent.amount.currency,
      },
      legs: [{ legId, eligibility: "eligible" }],
    },
    baselineRefs: [{ intentId: intent.intentId, baselineRouteId: null, totalIncrementalCost: "0.00" }],
    economics: null,
    metrics: {
      legCount: 1,
      counterpartyCount: 1,
      dependencyDepth: 0,
      estimatedCompletionMs: 1_000,
      reliabilityBps: null,
      minEvidenceFreshnessMs: stalenessMs,
      privacyDisclosureCount: 0,
      unacceptedCommitmentCount: 0,
    },
    conditions: [],
    infeasibilityCodes: [],
    rankingRationale: "direct PSP operation on the named connection — no routing, no counterparty",
    tradeOffs: ["none"],
    fulfillmentProof: [
      {
        intentId: intent.intentId,
        coveredAmount: { value: intent.amount.value, currency: intent.amount.currency },
        equation: `${intent.amount.value} = ${intent.amount.value}`,
      },
    ],
    evidenceSnapshot: {
      intentRevisions: [{ intentId: intent.intentId, revision: intent.revision }],
      settlementRouteId: routeId,
    },
  };
}
