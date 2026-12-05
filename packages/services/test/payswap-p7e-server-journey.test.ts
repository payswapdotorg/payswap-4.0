/**
 * PaySwap P7 wave E —— §6 服务端多主体旅程 + 参与方 grant 正向路径的法则证明
 * （formal handoff §6「two independently authenticated principals through a
 * host-owned server context; per-principal intent storage + provenance; host
 * aggregation supplies only permitted intents; genuine multi-party opportunity
 * with per-party outcomes and per-party outstanding offers/consents/
 * authorizations; independent per-principal grants; zero provider writes;
 * desktop-supplied principal IDs cannot impersonate」+ §7 发行/授权法则；
 * shared CONTRACT「P7 wave E」；P7 kickoff P7-E；C13 参与方 fail-closed 的正向孪生）。
 *
 * 被测法则：
 * 1. **单一 host 侧旅程组合面**：createPayswapMultiPrincipalJourney 返回面恰
 *    { declareIntent, discoverJointOpportunities, issueGrants } —— 结构无端口、
 *    无执行/授权面（零 provider 写；§10 原样；执行只属注入端口的 saga）。
 * 2. **主体永远 host 解析 + 不可冒充**：declareIntent 先过连接所有权
 *    （resolvePrincipalConnections host 闭集）—— 草稿的 senderConnectionId 不属于
 *    会话解析主体 → typed journey_connection_not_owned（不编译、不落库、零残留）；
 *    编译产物的 principalId 恒等于会话解析主体 —— 草稿永不供主体身份。
 * 3. **逐主体存储 + provenance**：每个已声明 intent 记录 principalId + scope +
 *    sessionId（provenance 索引只由 declareIntent 供给 —— 聚合永不携带任意外部
 *    数据）；V7 过滤法则（同主体忽略 / 非 send 忽略 / 逐 intentId 去重）在组合面
 *    原样成立。
 * 4. **§6 阶梯与逐方投影**：resolveParticipants/resolveParticipantOffers 注入后，
 *    outstanding 阶梯（awaiting_participant_offer → awaiting_participant_consent →
 *    feasible）与逐方行（桥参与方 projectedCompensation）在旅程面逐级可见
 *    （V8/V9/T-B1 法则不变；executable: false 锁全程不变）。
 * 5. **consent ≠ authorization（发行门）**：issueGrants 先过发行门 —— 非 feasible
 *    或任一 party consentSatisfied false → typed journey_consent_outstanding、
 *    零铸造（§7 阶段非蕴含：同意不铸授权）。
 * 6. **独立逐主体 grant**：feasible 后对每个有结算腿的 payer 经 P7-A 装配面铸造
 *    其净结算腿 grant —— workspaceId = 服务端 workspace 身份（gate workspace 过滤
 *    的消费面）、每个 tuple 绑定其自己的意图（永不绑定另一主体的意图）。
 * 7. **参与方 grant 正向路径（C13 正向孪生）**：新装配面
 *    assemblePayswapParticipantGrantMint —— participantId 必填、tuple 无 intent
 *    绑定（补偿 grant 永不是意图授权）、腿幂等键由同一派生法则按路由作用域伪绑定
 *    派生（重试稳定、跨路由/腿不碰撞）；持自己 grant 的 bridge 参与方其腿被懒惰
 *    授权并提交（授权身份 = 参与方自己的 authorizationId）；覆盖错腿的 grant
 *    fail-closed halt（腿不尝试、grant 不燃烧）。
 *
 * 全部经公开面驱动：旅程组合面 → 真实 fixture 链（compile → 聚合发现 → 路由裁决
 * → P7-A/参与方装配 + 配对 minter → P7-B gate（workspace 过滤）→ P7-C saga +
 * 内存假端口）。拓扑变异（payer kind / legId）是 fixture 层（C13 先例）。RED =
 * 特征缺席：createPayswapMultiPrincipalJourney / assemblePayswapParticipantGrantMint
 * 尚未导出 → 每行 not-a-function 失败。
 */

import { describe, expect, it } from "vitest";
import type {
  PayswapParticipantCapabilityEvidence,
  PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";
import {
  assemblePayswapParticipantGrantMint,
  createPayswapExecutionAuthority,
  createPayswapExecutionEvidenceLedger,
  createPayswapExecutionSaga,
  createPayswapMultiPrincipalJourney,
  evaluatePayswapRoutes,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityRecord,
  type PayswapExecutionLegOutcome,
  type PayswapExecutionLegPort,
  type PayswapExecutionLegSubmission,
  type PayswapOpportunityCandidate,
  type PayswapRouteVerdict,
} from "@zcode/services/node";
import { createPayswapGrantLedger } from "@zcode/shared/payswap";

const NOW = "2026-12-02T14:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const WORKSPACE = "ws-p7e";
const OPERATION_ID = "op-p7e-1";

const SCOPE_1 = { principalId: "principal-1", workspaceKey: WORKSPACE };
const SCOPE_2 = { principalId: "principal-2", workspaceKey: WORKSPACE };
const SCOPE_3 = { principalId: "principal-3", workspaceKey: WORKSPACE };

const OWN_CONNECTIONS: Record<string, readonly string[]> = {
  "principal-1": ["stripe:conn-1"],
  "principal-2": ["stripe:conn-2"],
  "principal-3": ["stripe:conn-3"],
};

function eligibleAnswer() {
  return {
    kind: "answer" as const,
    eligible: true,
    basis: "evidence" as const,
    evidenceRef: { kind: "capability-record" as const, providerId: "stripe", connectionId: "c-1", revision: 1, declaredAt: NOW },
    checkedAt: NOW,
    blockers: [],
  };
}

function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: "acct_p7e", hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
          { kind: "recipientKind", allow: ["verified-recipient"] },
        ],
      },
    ],
  });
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

/** wave V11 同款：跨轨接收方证据（mobile_money）—— 桥参与方仅出现在 composed 腿上。 */
function crossRailRecipientEvidence(recipientId: string) {
  return {
    kind: "verified-recipient" as const,
    recipientId,
    identity: { evidenceRef: `ev-${recipientId}`, source: "provider-read-back" as const, verifiedAt: NOW },
    acceptances: [{ rail: { class: "mobile_money" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft(senderConnectionId: string, recipientId: string, amount: string) {
  return {
    description: `wire ${amount} USD to ${recipientId}`,
    kind: "send" as const,
    amount,
    currency: "USD",
    senderConnectionId,
    recipientId,
    purpose: { code: "family_support" },
  };
}

/** 三方有向环草稿（50/40/30 → 两条 residual 腿：p-1 20、p-2 10；p-3 全抵消）。 */
const CYCLE_DRAFTS = {
  d1: sendDraft("stripe:conn-1", "principal-2", "50.00"),
  d2: sendDraft("stripe:conn-2", "principal-3", "40.00"),
  d3: sendDraft("stripe:conn-3", "principal-1", "30.00"),
};

function participantEvidence(participantId: string): PayswapParticipantCapabilityEvidence {
  return {
    kind: "participant-capability",
    participantId,
    financialRole: "rail_bridge",
    verifiedCapability: {
      evidenceRef: `ev-part-${participantId}`,
      source: "provider-read-back" as const,
      verifiedAt: NOW,
    },
    authority: { scope: "route-legs" },
    availability: { status: "available", evidenceRef: `ev-avail-${participantId}`, observedAt: NOW },
    freshnessBoundMs: 3_600_000,
  };
}

function offerFor(
  participantId: string,
  legIds: readonly string[],
  compensation: string,
  status: "proposed" | "accepted" | "declined",
): PayswapRouteParticipantOffer {
  return {
    participant: participantEvidence(participantId),
    legIds: [...legIds],
    compensation: { value: compensation, currency: "USD" },
    evidenceRefs: [`ev-offer-${participantId}`],
    status,
    ...(status === "proposed" ? {} : { decidedAt: NOW }),
  };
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

/** fixture A：三方环旅程（同轨 card；无参与方）。 */
function freshCycleJourney() {
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const journey = createPayswapMultiPrincipalJourney({
    now: () => NOW_MS,
    resolvePrincipal: (sessionId: string) =>
      sessionId === "sess-1" ? SCOPE_1 : sessionId === "sess-2" ? SCOPE_2 : sessionId === "sess-3" ? SCOPE_3 : null,
    resolvePrincipalConnections: (principalId: string) => OWN_CONNECTIONS[principalId] ?? [],
    resolveSenderCapability: (connectionId: string) => capabilityRecord(connectionId),
    resolveRecipientEvidence: (recipientId: string) => recipientEvidence(recipientId),
    // P8 hotfix（Finding E）：参与方 grant 必绑权威能力证据 —— fixture A 的桥参与方证据在此。
    resolveParticipants: () => [participantEvidence("bridge-p7e")],
    grantHandle: handle,
    workspaceId: WORKSPACE,
  });
  const authority = createPayswapExecutionAuthority({ ledger: handle.ledger });
  return { journey, handle, authority };
}

/** fixture B：两主体跨轨净额（桥参与方 + offer 注册表诚实模拟 —— 同一声明只浮出一次）。 */
function freshNettingJourney(participantId: string) {
  const handle = createPayswapGrantLedger({ now: () => NOW_MS });
  const offers: PayswapRouteParticipantOffer[] = [];
  const surfacedOffers = new Set<PayswapRouteParticipantOffer>();
  const journey = createPayswapMultiPrincipalJourney({
    now: () => NOW_MS,
    resolvePrincipal: (sessionId: string) => (sessionId === "sess-1" ? SCOPE_1 : sessionId === "sess-2" ? SCOPE_2 : null),
    resolvePrincipalConnections: (principalId: string) => OWN_CONNECTIONS[principalId] ?? [],
    resolveSenderCapability: (connectionId: string) => capabilityRecord(connectionId),
    resolveRecipientEvidence: (recipientId: string) => crossRailRecipientEvidence(recipientId),
    resolveParticipants: () => [participantEvidence(participantId)],
    resolveParticipantOffers: () =>
      offers.filter((offer) => {
        if (surfacedOffers.has(offer)) return false;
        surfacedOffers.add(offer);
        return true;
      }),
    grantHandle: handle,
    workspaceId: WORKSPACE,
  });
  return { journey, handle, offers };
}

async function declaredCycle(fx: ReturnType<typeof freshCycleJourney>) {
  const d1 = await fx.journey.declareIntent(CYCLE_DRAFTS.d1, "sess-1");
  expect(d1).toMatchObject({ kind: "declared", principalId: "principal-1" });
  const d2 = await fx.journey.declareIntent(CYCLE_DRAFTS.d2, "sess-2");
  expect(d2).toMatchObject({ kind: "declared", principalId: "principal-2" });
  const d3 = await fx.journey.declareIntent(CYCLE_DRAFTS.d3, "sess-3");
  expect(d3).toMatchObject({ kind: "declared", principalId: "principal-3" });
  if (d1.kind !== "declared" || d2.kind !== "declared" || d3.kind !== "declared") {
    throw new Error("expected all three declarations");
  }
  return { d1, d2, d3 };
}

async function cycleOpportunity(
  fx: ReturnType<typeof freshCycleJourney>,
  d1: { intentId: string },
): Promise<PayswapOpportunityCandidate> {
  const wire = await fx.journey.discoverJointOpportunities(d1.intentId, "sess-1");
  if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
  const candidate = wire.opportunities.find(
    (o) => o.kind === "cycle_clearing" && o.settlementMode === "route_legs",
  );
  expect(candidate).toBeDefined();
  if (candidate === undefined) throw new Error("no cycle_clearing candidate");
  return candidate;
}

function routeVerdictFor(candidate: PayswapOpportunityCandidate, offers: readonly PayswapRouteParticipantOffer[]): PayswapRouteVerdict {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const evaluation = evaluatePayswapRoutes({
    candidates: [route],
    offers: [...offers],
    eligibilityAnswers: route.legs.map((leg) => ({ legId: leg.legId, answer: eligibleAnswer() })),
    now: NOW,
  });
  const verdict = evaluation.verdicts.find((v) => v.routeId === route.routeId);
  expect(verdict).toBeDefined();
  if (verdict === undefined) throw new Error("no verdict for settlement route");
  expect(verdict.feasible).toBe(true);
  return verdict;
}

function sagaInput(candidate: PayswapOpportunityCandidate, verdict: PayswapRouteVerdict) {
  return {
    now: NOW,
    attemptedIntent: { intentId: candidate.obligations[0]!.intentId, intentRevision: candidate.obligations[0]!.intentRevision },
    decisionRecord: candidate,
    evidence: [{ evidenceRef: "ev-party", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
    routeVerdict: verdict,
    operationId: OPERATION_ID,
  };
}

/** fixture 层拓扑变异（C13 先例）：把第二条腿的 payer 换成 bridge 参与方。 */
function withParticipantPayer(candidate: PayswapOpportunityCandidate, participantId: string): PayswapOpportunityCandidate {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const legs = route.legs.map((leg, index) =>
    index === 1 ? { ...leg, payer: { kind: "participant-capability" as const, participantId } } : leg,
  );
  return { ...candidate, settlementRoute: { ...route, legs } };
}

/** fixture 层拓扑变异（P2）：改写第二条腿的 legId（覆盖错位形态）。 */
function withMutatedBridgeLegId(candidate: PayswapOpportunityCandidate): PayswapOpportunityCandidate {
  const route = candidate.settlementRoute;
  if (route === null) throw new Error("no settlement route");
  const legs = route.legs.map((leg, index) =>
    index === 1 ? { ...leg, legId: `${leg.legId}-mutated` } : leg,
  );
  return { ...candidate, settlementRoute: { ...route, legs } };
}

describe("P7 wave E — the server-side multi-principal journey and the participant grant positive path", () => {
  it("J1: two (three) independently authenticated principals declare through the host-owned journey — per-principal storage and provenance, principals always host-resolved", async () => {
    const fx = freshCycleJourney();
    const { d1, d2, d3 } = await declaredCycle(fx);
    // provenance：scope + sessionId 逐主体在列（principalId 恒为会话解析主体 —— 草稿
    // 永不供主体身份；草稿 schema 根本没有主体字段）。
    expect(d1.provenance).toMatchObject({ sessionId: "sess-1", scope: SCOPE_1 });
    expect(d2.provenance).toMatchObject({ sessionId: "sess-2", scope: SCOPE_2 });
    expect(d3.provenance).toMatchObject({ sessionId: "sess-3", scope: SCOPE_3 });
  });

  it("J2: desktop-supplied identities cannot impersonate — a draft carrying another principal's sender connection is typed-refused with zero residue", async () => {
    const fx = freshCycleJourney();
    const d1 = await fx.journey.declareIntent(CYCLE_DRAFTS.d1, "sess-1");
    expect(d1).toMatchObject({ kind: "declared", principalId: "principal-1" });
    if (d1.kind !== "declared") return;
    // sess-1（principal-1）提交 principal-2 的发送连接 —— 连接所有权 host 闭集拒绝。
    const hostile = await fx.journey.declareIntent(
      sendDraft("stripe:conn-2", "principal-3", "40.00"),
      "sess-1",
    );
    expect(hostile).toMatchObject({ kind: "refused", code: "journey_connection_not_owned" });
    // 零残留：被拒草稿不编译、不落库 —— 联合发现只考虑合法声明的意图。
    const wire = await fx.journey.discoverJointOpportunities(d1.intentId, "sess-1");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
    expect(wire.consideredIntentIds).toEqual([d1.intentId]);
  });

  it("J3: host aggregation supplies only permitted intents — the genuine cycle opportunity keeps every obligation verbatim with per-party outcomes (authority-free)", async () => {
    const fx = freshCycleJourney();
    const { d1, d2, d3 } = await declaredCycle(fx);
    const candidate = await cycleOpportunity(fx, d1);
    // 三个意图逐字进入义务（50/40/30 原样）。
    const byIntentId = Object.fromEntries(candidate.obligations.map((o) => [o.intentId, o]));
    expect(byIntentId[d1.intentId]?.amount).toEqual({ value: "50.00", currency: "USD" });
    expect(byIntentId[d2.intentId]?.amount).toEqual({ value: "40.00", currency: "USD" });
    expect(byIntentId[d3.intentId]?.amount).toEqual({ value: "30.00", currency: "USD" });
    // 逐方行 + 可执行锁不变（发现是 authority-free 提议）。
    expect(candidate.partyOutcomes.length).toBe(3);
    expect(candidate.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
    expect(candidate.executable).toBe(false);
    expect(candidate.state).toBe("feasible");
    expect(candidate.settlementMode).toBe("route_legs");
    expect(candidate.settlementRoute?.legs.length).toBe(2);
  });

  it("J4: the §6 outstanding ladder walks at the journey face — awaiting_participant_offer → awaiting_participant_consent → feasible with per-party projections (executable false throughout)", async () => {
    const fx = freshNettingJourney("bridge-p7e");
    const d1 = await fx.journey.declareIntent(sendDraft("stripe:conn-1", "principal-2", "100.00"), "sess-1");
    expect(d1).toMatchObject({ kind: "declared", principalId: "principal-1" });
    if (d1.kind !== "declared") return;
    const d2 = await fx.journey.declareIntent(sendDraft("stripe:conn-2", "principal-1", "40.00"), "sess-2");
    expect(d2).toMatchObject({ kind: "declared", principalId: "principal-2" });
    if (d2.kind !== "declared") return;

    const nettingRow = async () => {
      const wire = await fx.journey.discoverJointOpportunities(d1.intentId, "sess-1");
      if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
      const rows = wire.opportunities.filter(
        (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };

    // 阶梯第一级：桥参与方已归因到结算腿但 covering offer 缺席 → awaiting_participant_offer。
    const base = await nettingRow();
    expect(base.state).toBe("awaiting_participant_offer");
    expect(base.executable).toBe(false);
    const route = base.settlementRoute;
    if (route === null) throw new Error("expected a settlement route");
    const legIds = route.legs.map((leg) => leg.legId);
    expect(legIds.length).toBeGreaterThan(0);

    // 阶梯第二级：proposed → awaiting_participant_consent（V8 投影：桥方行在列）。
    fx.offers.push(offerFor("bridge-p7e", legIds, "1.50", "proposed"));
    const proposed = await nettingRow();
    expect(proposed.state).toBe("awaiting_participant_consent");
    expect(proposed.executable).toBe(false);
    const proposedBridge = proposed.partyOutcomes.find((p) => p.partyKey === "bridge-p7e");
    expect(proposedBridge?.role).toBe("participant_bridge");
    expect(proposedBridge?.projectedCompensation).toEqual({ value: "1.50", currency: "USD" });

    // 阶梯第三级：accepted → feasible（逐方 consent 全绿；字面量锁不变）。
    fx.offers.length = 0;
    fx.offers.push(offerFor("bridge-p7e", legIds, "1.50", "accepted"));
    const accepted = await nettingRow();
    expect(accepted.state).toBe("feasible");
    expect(accepted.partyOutcomes.every((p) => p.consentSatisfied)).toBe(true);
    expect(accepted.executable).toBe(false);
  });

  it("J5: consent is not authorization — issuing grants while the ladder is outstanding is typed-refused with zero mints", async () => {
    const fx = freshNettingJourney("bridge-p7e");
    const d1 = await fx.journey.declareIntent(sendDraft("stripe:conn-1", "principal-2", "100.00"), "sess-1");
    expect(d1).toMatchObject({ kind: "declared" });
    if (d1.kind !== "declared") return;
    const d2 = await fx.journey.declareIntent(sendDraft("stripe:conn-2", "principal-1", "40.00"), "sess-2");
    expect(d2).toMatchObject({ kind: "declared" });
    if (d2.kind !== "declared") return;
    const wire = await fx.journey.discoverJointOpportunities(d1.intentId, "sess-1");
    if (wire.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(wire)}`);
    const row = wire.opportunities.find(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(row).toBeDefined();
    if (row === undefined) throw new Error("no netting row");
    const route = row.settlementRoute;
    if (route === null) throw new Error("expected a settlement route");
    // awaiting_participant_consent（proposed 即投影但同意未决）→ 发行门拒绝。
    fx.offers.push(offerFor("bridge-p7e", route.legs.map((leg) => leg.legId), "1.50", "proposed"));
    const proposed = await fx.journey.discoverJointOpportunities(d1.intentId, "sess-1");
    if (proposed.kind !== "opportunities") throw new Error(`expected opportunities, got ${JSON.stringify(proposed)}`);
    const proposedRow = proposed.opportunities.find(
      (o) => (o.kind === "bilateral_netting" || o.kind === "participant_assisted") && o.settlementMode === "route_legs",
    );
    expect(proposedRow).toBeDefined();
    if (proposedRow === undefined) throw new Error("no proposed row");
    expect(proposedRow.state).toBe("awaiting_participant_consent");

    const issuance = await fx.journey.issueGrants({ opportunity: proposedRow, now: NOW });
    expect(issuance).toMatchObject({ kind: "refused", code: "journey_consent_outstanding" });
    // 零铸造：账本原样为空（同意不铸授权 —— §7 阶段非蕴含）。
    expect(fx.handle.ledger.records().length).toBe(0);
  });

  it("J6: independent per-principal grants — post-feasible issuance mints one workspace-stamped grant per obliging principal, each binding its own intent and never another's", async () => {
    const fx = freshCycleJourney();
    const { d1 } = await declaredCycle(fx);
    const candidate = await cycleOpportunity(fx, d1);
    const issuance = await fx.journey.issueGrants({ opportunity: candidate, now: NOW });
    expect(issuance.kind).toBe("issued");
    if (issuance.kind !== "issued") return;
    // 两个 payer 主体（p-1 20 / p-2 10）各得一枚独立 grant；workspace 逐字入账。
    expect(issuance.grants.length).toBe(2);
    const byPrincipal = Object.fromEntries(issuance.grants.map((g) => [g.principalId, g]));
    expect(byPrincipal["principal-1"]).toBeDefined();
    expect(byPrincipal["principal-2"]).toBeDefined();
    expect(byPrincipal["principal-1"]!.workspaceId).toBe(WORKSPACE);
    expect(byPrincipal["principal-2"]!.workspaceId).toBe(WORKSPACE);
    expect(byPrincipal["principal-1"]!.authorizationId).not.toBe(byPrincipal["principal-2"]!.authorizationId);
    // 逐 tuple：每个 grant 绑定其自己的意图（p-1 ↔ 其义务；p-2 ↔ 其义务）——
    // 一主体的 grant 永不绑定另一主体的意图。
    const records = fx.handle.ledger.records();
    expect(records.length).toBe(2);
    const byGrantPrincipal = Object.fromEntries(records.map((r) => [r.principal, r]));
    expect(byGrantPrincipal["principal-1"]?.tuple.intent?.intentId).toBe(d1.intentId);
    expect(byGrantPrincipal["principal-2"]?.tuple.intent?.intentId).toBeDefined();
    expect(byGrantPrincipal["principal-2"]?.tuple.intent?.intentId).not.toBe(d1.intentId);
  });

  it("J7: zero provider writes — the journey face is structurally port-free and the gate answers execution_not_provisioned with all five stages passed", async () => {
    const fx = freshCycleJourney();
    const { d1 } = await declaredCycle(fx);
    // 结构无外溢：旅程面恰三个方法 —— 无 submit/execute/authorize 端口参数。
    expect(Object.keys(fx.journey).sort()).toEqual(["declareIntent", "discoverJointOpportunities", "issueGrants"]);
    const candidate = await cycleOpportunity(fx, d1);
    const issuance = await fx.journey.issueGrants({ opportunity: candidate, now: NOW });
    expect(issuance.kind).toBe("issued");
    if (issuance.kind !== "issued") return;
    // gate（workspace 过滤）全绿链 → execution_not_provisioned（§10 放行信号原样）。
    const verdict = routeVerdictFor(candidate, []);
    const verdict_ = fx.authority.evaluateExecution({
      now: NOW,
      attemptedIntent: { intentId: d1.intentId, intentRevision: 1 },
      decisionRecord: candidate,
      evidence: [{ evidenceRef: "ev-party", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
      routeVerdict: verdict,
      workspaceId: WORKSPACE,
    });
    expect(verdict_).toMatchObject({
      kind: "execution_not_provisioned",
      code: "execution_not_provisioned",
      stagesPassed: ["evidence", "decision", "consent", "grants", "legs"],
    });
  });

  it("P1: the participant grant positive path — the bridge participant's own grant lazily authorizes and submits their compensation leg under their own authorizationId", async () => {
    const fx = freshCycleJourney();
    const { d1 } = await declaredCycle(fx);
    const pristine = await cycleOpportunity(fx, d1);
    const verdict = routeVerdictFor(pristine, []);
    // fixture 层 payer-kind 变异（C13 先例）：leg-2 由 bridge-p7e 承接。
    const candidate = withParticipantPayer(pristine, "bridge-p7e");
    const issuance = await fx.journey.issueGrants({ opportunity: candidate, now: NOW });
    expect(issuance.kind).toBe("issued");
    if (issuance.kind !== "issued") return;
    // p-1 的净结算 grant + bridge-p7e 的参与方 grant（补偿 tuple 无 intent 绑定）。
    const records = fx.handle.ledger.records();
    expect(records.length).toBe(2);
    const bridgeRecord = records.find((r) => r.principal === "bridge-p7e");
    expect(bridgeRecord).toBeDefined();
    if (bridgeRecord === undefined) return;
    expect(bridgeRecord.tuple.intent).toBeUndefined();
    const bridgeTupleLeg = bridgeRecord.tuple.route.legs.find((leg) => leg.legId === pristine.settlementRoute?.legs[1]?.legId);
    expect(bridgeTupleLeg).toBeDefined();
    // gate 全绿（参与方 payer 在 grants 阶段不查 —— 授权在 saga 边界懒惰发生）。
    const gate = fx.authority.evaluateExecution({
      now: NOW,
      attemptedIntent: { intentId: d1.intentId, intentRevision: 1 },
      decisionRecord: candidate,
      evidence: [{ evidenceRef: "ev-party", verifiedAt: NOW, freshnessBoundMs: 3_600_000 }],
      routeVerdict: verdict,
      workspaceId: WORKSPACE,
    });
    expect(gate).toMatchObject({ kind: "execution_not_provisioned" });
    // saga：两条腿都被执行 —— bridge 腿的提交携带参与方自己的 authorizationId
    // 与参与方键（路由作用域派生 —— 与主体键不同源）。
    const portHandle = createInMemoryExecutionLegPort();
    const saga = createPayswapExecutionSaga({
      authority: fx.authority,
      ledger: fx.handle.ledger,
      port: portHandle.port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(candidate, verdict));
    expect(outcome.kind).toBe("executed");
    if (outcome.kind !== "executed") return;
    expect(portHandle.submissions.length).toBe(2);
    const bridgeSubmission = portHandle.submissions.find(
      (s) => s.legId === pristine.settlementRoute?.legs[1]?.legId,
    );
    expect(bridgeSubmission).toBeDefined();
    if (bridgeSubmission === undefined) return;
    expect(bridgeSubmission.authorizationId).toBe(bridgeRecord.authorizationId);
    expect(bridgeSubmission.idempotencyKey).toBe(bridgeTupleLeg?.idempotencyKey);
    // 参与方装配面自身法则：participantId 缺失 = typed 拒绝（fail-closed，不铸造）。
    const hostileAssembly = assemblePayswapParticipantGrantMint({
      capabilityEvidence: {
        evidenceRef: "ev-hostile-capability",
        source: "provider-read-back",
        verifiedAt: NOW,
      },
      participantId: "",
      routeId: pristine.settlementRoute?.routeId ?? "route-p7e",
      legs: [
        { legId: "hostile-leg", provider: "stripe", recipientId: "principal-1", amount: "10.00", currency: "USD" },
      ],
      fees: { maxTotalFees: "0.00" },
      workspaceId: WORKSPACE,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 3_600_000,
    });
    expect(hostileAssembly).toMatchObject({ kind: "refused", code: "grant_assembly_participant_required" });
    const principalRecord = records.find((r) => r.principal === "principal-1");
    const principalSubmission = portHandle.submissions.find(
      (s) => s.authorizationId === principalRecord?.authorizationId,
    );
    expect(principalSubmission).toBeDefined();
    if (principalSubmission === undefined || principalRecord === undefined) return;
    expect(principalSubmission.authorizationId).not.toBe(bridgeRecord.authorizationId);
    // 一主体的 grant 永不提交另一方的腿：principal 提交的键来自其自己的 tuple。
    const principalTupleLeg = principalRecord.tuple.route.legs.find(
      (leg) => leg.legId === principalSubmission.legId,
    );
    expect(principalSubmission.idempotencyKey).toBe(principalTupleLeg?.idempotencyKey);
  });

  it("P2: a participant grant that does not cover the bridge leg fail-closes — the leg is never attempted, the grant is never burned, independent legs continue", async () => {
    const fx = freshCycleJourney();
    const { d1 } = await declaredCycle(fx);
    const pristine = await cycleOpportunity(fx, d1);
    const verdict = routeVerdictFor(pristine, []);
    const candidate = withParticipantPayer(pristine, "bridge-p7e");
    const issuance = await fx.journey.issueGrants({ opportunity: candidate, now: NOW });
    expect(issuance.kind).toBe("issued");
    if (issuance.kind !== "issued") return;
    // fixture 层 legId 变异（覆盖错位形态）：bridge 腿改名 → 既有参与方 grant
    // 不再覆盖该腿。
    const mutated = withMutatedBridgeLegId(candidate);
    const mutatedBridgeLegId = mutated.settlementRoute?.legs[1]?.legId;
    expect(mutatedBridgeLegId).toBeDefined();
    const portHandle = createInMemoryExecutionLegPort();
    const saga = createPayswapExecutionSaga({
      authority: fx.authority,
      ledger: fx.handle.ledger,
      port: portHandle.port,
      evidence: createPayswapExecutionEvidenceLedger(),
    });
    const outcome = await saga.executeRoute(sagaInput(mutated, verdict));
    // fail-closed halt：变异腿不尝试、独立腿继续、参与方 grant 不燃烧。
    expect(outcome.kind).toBe("halted");
    if (outcome.kind !== "halted") return;
    expect(outcome.notAttempted).toContain(mutatedBridgeLegId);
    expect(portHandle.submissions.find((s) => s.legId === mutatedBridgeLegId)).toBeUndefined();
    const bridgeRecord = fx.handle.ledger.records().find((r) => r.principal === "bridge-p7e");
    expect(bridgeRecord?.consumedAt).toBeUndefined();
    // 独立腿（p-1）照常完成（halt 语义 —— 不盲目回滚）。
    expect(portHandle.submissions.length).toBe(1);
    expect(portHandle.submissions[0]!.legId).toBe(pristine.settlementRoute?.legs[0]?.legId);
  });
});
