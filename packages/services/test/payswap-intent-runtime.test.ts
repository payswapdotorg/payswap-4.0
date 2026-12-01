/**
 * PaySwap P5 wave A2 —— intent 运行时的法则证明（shared CONTRACT「P5 wave A」
 * 的 runtime 半 + services CONTRACT「P5 wave A2」；spec RED 矩阵 W7）。
 *
 * 被测法则（intentRuntime.ts 文件头 1-6）：
 * 1. **compile → declare → check 全链**：host 作用域解析、证据解析、编译、
 *    注册表不可变 declare、no-secrets wire 投影（principalId / capability
 *    revision / registry revision 永不出现在 wire 面）。
 * 2. **typed 拒绝/澄清映射**：sender / recipient 证据缺席与 stale → 编译器
 *    七枚闭集；材料缺口 → clarification（逐字段）—— 运行时只映射臂，永不
 *    复制裁决语义。
 * 3. **scope 法则（absence is not disclosure）**：未知 intentId / 跨 principal /
 *    跨 workspace / 会话不可解析 → 同答 intent_unknown（不区分，不泄露存在性）。
 * 4. **check 时刻新鲜证据**：check 现取最新能力记录（不是编译时刻快照）+
 *    stalenessMs → eligibility_evidence_stale；record 缺席 →
 *    eligibility_evidence_unavailable（业务答，不是 intent_unknown）。
 * 5. **宿主装配错误抛出**：compile 侧 principal 解析失败抛出；重复 intentId
 *    （host 铸造缺陷）→ 注册表 re-declaration 拒绝抛出 —— 不吞、不降级。
 *
 * 装配：全部依赖注入（固定时钟、固定 id 序列、闭包双 resolver）；无 IO。
 *
 * **实测仓库法则（2026-11-29 RED 测量 @ af54f5c2，测量值非推导值）**：能力
 * restriction 的 kind 闭集（PAYSWAP_CAPABILITY_RESTRICTION_KINDS，16 枚）不含
 * `recipientKind`，而编译器派生的 query 恒携 `recipientKind` 约束（intentCompiler
 * L396-400）—— 引擎的 unknown ≠ ineligible 法则（eligibilityEngine unevidenced
 * 臂）因此对编译派生 intent 的 check 恒答 `eligibility_constraint_unevidenced`
 * （消息点名 recipientKind）。这是连贯法则不是缺陷：接收方问题在 **compile 时刻**
 * 由 recipient 证据拒绝臂把关（intentCompiler L272-287），check 面的 sender 记录
 * 从不携带接收方证据 —— 引擎诚实答「无法从发送方证据回答」。本套件钉住该实测
 * 行为；recipientKind 词汇是否入闭集属 P4 证据词汇表演化，归 P5 gate 裁决。
 */

import { describe, expect, it } from "vitest";
import {
  createPayswapIntentRegistry,
  createPayswapIntentRuntime,
  payswapCapabilityRecordSchema,
} from "@zcode/services/node";
import { PAYSWAP_PARTY_EVIDENCE_SOURCES } from "@zcode/shared/payswap";

const T0 = "2026-11-29T12:00:00.000Z";
const T0_PLUS_2H = "2026-11-29T14:00:00.000Z";

/** host 端 UUIDv7 序列（形状法则由编译器的 UUIDV7_REGEX 把关 —— v7 变体位）。 */
const INTENT_IDS = [
  "0192b1e0-7c3a-7def-9abc-0123456789ab",
  "0192b1e0-7c3a-7def-9abc-0123456789ac",
];

function freshCapabilityRecord(declaredAt: string = T0) {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId: "stripe:conn-1",
    schemaVersion: 1,
    revision: 1,
    declaredAt,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "acct_1QxWiring",
      hasCapabilityEvidence: true,
    },
    operations: [
      {
        operation: "collections.read",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["family_support"] },
        ],
      },
    ],
  });
}

function freshRecipientEvidence(verifiedAt: string = T0) {
  return {
    kind: "verified-recipient" as const,
    recipientId: "party-1",
    identity: {
      evidenceRef: "evd-1",
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0],
      verifiedAt,
    },
    acceptances: [{ rail: { class: "card" as const } }],
    freshnessBoundMs: 3_600_000,
  };
}

function sendDraft() {
  return {
    description: "wire 100 USD to party-1",
    kind: "send",
    amount: "100.00",
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId: "party-1",
    purpose: { code: "family_support" },
  };
}

interface ScopeEntry {
  principalId: string;
  workspaceKey: string;
}

/** 闭包 resolver 双（可编程 —— 每行按需置缺席/陈旧态）。 */
function resolversWith(overrides: {
  record?: ReturnType<typeof freshCapabilityRecord> | null;
  evidence?: ReturnType<typeof freshRecipientEvidence> | null;
  scopes?: Record<string, ScopeEntry | null>;
}) {
  const scopes: Record<string, ScopeEntry | null> = overrides.scopes ?? {
    "sess-a2": { principalId: "principal-a2", workspaceKey: "ws-a2" },
    "sess-other-principal": { principalId: "principal-b", workspaceKey: "ws-a2" },
    "sess-other-workspace": { principalId: "principal-a2", workspaceKey: "ws-b" },
    "sess-unresolvable": null,
  };
  return {
    resolvePrincipal: (sessionId: string) => scopes[sessionId] ?? null,
    resolveSenderCapability: (_senderConnectionId: string) =>
      overrides.record === undefined ? freshCapabilityRecord() : overrides.record,
    resolveRecipientEvidence: (recipientId: string) => {
      if (overrides.evidence !== undefined) return overrides.evidence;
      const evidence = freshRecipientEvidence();
      return evidence.recipientId === recipientId ? evidence : null;
    },
  };
}

function runtimeWith(
  overrides: Parameters<typeof resolversWith>[0] & {
    now?: () => string;
    stalenessMs?: number;
    idSequence?: string[];
    registry?: ReturnType<typeof createPayswapIntentRegistry>;
  },
) {
  let minted = 0;
  const ids = overrides.idSequence ?? INTENT_IDS;
  return createPayswapIntentRuntime({
    ...resolversWith(overrides),
    now: overrides.now ?? (() => T0),
    idMinter: () => ids[Math.min(minted++, ids.length - 1)],
    ...(overrides.stalenessMs !== undefined ? { stalenessMs: overrides.stalenessMs } : {}),
    ...(overrides.registry !== undefined ? { registry: overrides.registry } : {}),
  });
}

describe("payswap intent runtime (P5 wave A2 law battery, W7)", () => {
  it("compile -> declare -> check round trip answers the no-secrets projection and the engine's unevidenced verdict on the derived recipientKind constraint", async () => {
    const registry = createPayswapIntentRegistry();
    const runtime = runtimeWith({ registry });
    const compiled = await runtime.compile(sendDraft(), "sess-a2");
    expect(compiled.kind).toBe("compiled");
    if (compiled.kind !== "compiled") return;
    expect(compiled.intentId).toBe(INTENT_IDS[0]);
    expect(compiled.summary).toEqual({
      kind: "send",
      amount: { value: "100.00", currency: "USD" },
      purpose: "family_support",
      operation: "collections.read",
      recipientId: "party-1",
      sender: { providerId: "stripe", connectionId: "stripe:conn-1" },
    });
    // no-secrets：principalId 与宿主 revision 标识永不上 wire。
    const wireText = JSON.stringify(compiled);
    expect(wireText).not.toContain("principalId");
    expect(wireText).not.toContain("capabilityRevision");
    // declare 恰一次：注册表里存在该 intent（immutable 权威面）。
    const declared = registry.latest(compiled.intentId);
    expect(declared).not.toBeNull();
    expect(declared?.principalId).toBe("principal-a2");
    expect(declared?.revision).toBe(1);
    // check 时刻：query.connectionId 现取记录 → 引擎裁决。编译派生 query 恒携
    // recipientKind 约束，而能力 restriction 闭集（16 枚）无 recipientKind 维度 →
    // unknown ≠ ineligible 法则诚实答 unevidenced（实测仓库法则，见文件头）。
    const check = await runtime.checkEligibility(compiled.intentId, "sess-a2");
    expect(check.kind).toBe("eligibility");
    if (check.kind !== "eligibility") return;
    expect(check.answer.kind).toBe("refused");
    if (check.answer.kind !== "refused") return;
    expect(check.answer.refused.code).toBe("eligibility_constraint_unevidenced");
    expect(check.answer.refused.message).toContain("recipientKind");
  });

  it("compile with missing sender evidence refuses intent_sender_evidence_unavailable and declares nothing", async () => {
    const registry = createPayswapIntentRegistry();
    const runtime = runtimeWith({ registry, record: null });
    const refused = await runtime.compile(sendDraft(), "sess-a2");
    expect(refused.kind).toBe("refused");
    if (refused.kind !== "refused") return;
    expect(refused.refusal.code).toBe("intent_sender_evidence_unavailable");
    expect(registry.latest(INTENT_IDS[0])).toBeNull();
  });

  it("compile with missing recipient evidence refuses intent_recipient_unverified", async () => {
    const runtime = runtimeWith({ evidence: null });
    const refused = await runtime.compile(sendDraft(), "sess-a2");
    expect(refused.kind).toBe("refused");
    if (refused.kind !== "refused") return;
    expect(refused.refusal.code).toBe("intent_recipient_unverified");
  });

  it("compile with stale recipient evidence refuses intent_recipient_unverified with the refresh message", async () => {
    const runtime = runtimeWith({
      evidence: freshRecipientEvidence("2026-11-29T05:00:00.000Z"),
      now: () => T0_PLUS_2H,
    });
    const refused = await runtime.compile(sendDraft(), "sess-a2");
    expect(refused.kind).toBe("refused");
    if (refused.kind !== "refused") return;
    expect(refused.refusal.code).toBe("intent_recipient_unverified");
    expect(refused.refusal.message).toContain("stale");
  });

  it("compile with material field gaps answers the compiler clarification arm verbatim", async () => {
    const runtime = runtimeWith({});
    const draft = sendDraft();
    const clarification = await runtime.compile({ ...draft, amount: undefined }, "sess-a2");
    expect(clarification.kind).toBe("clarification");
    if (clarification.kind !== "clarification") return;
    expect(clarification.requests).toEqual([
      { field: "amount", reason: "the intent amount is required (decimal string Money value)" },
    ]);
  });

  it("a repeated host intentId surfaces the registry re-declaration refusal as an assembly error", async () => {
    const runtime = runtimeWith({ idSequence: [INTENT_IDS[0], INTENT_IDS[0]] });
    await expect(runtime.compile(sendDraft(), "sess-a2")).resolves.toMatchObject({
      kind: "compiled",
    });
    await expect(runtime.compile(sendDraft(), "sess-a2")).rejects.toThrow(/re-declaration/i);
  });

  it("compile with an unresolvable session answers intent_unknown (absence is not disclosure — wave F: the production resolver legitimately returns null for unknown sessions)", async () => {
    const runtime = runtimeWith({});
    const outcome = await runtime.compile(sendDraft(), "sess-missing");
    expect(outcome).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
  });

  it("check with an unknown intentId answers intent_unknown (absence is not disclosure)", async () => {
    const runtime = runtimeWith({});
    const check = await runtime.checkEligibility(
      "0192b1e0-7c3a-7def-9abc-0123456789ff",
      "sess-a2",
    );
    expect(check).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
  });

  it("check across principals, across workspaces and with an unresolvable session all answer intent_unknown without disclosing existence", async () => {
    const runtime = runtimeWith({});
    const compiled = await runtime.compile(sendDraft(), "sess-a2");
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    for (const sessionId of ["sess-other-principal", "sess-other-workspace", "sess-unresolvable"]) {
      const check = await runtime.checkEligibility(compiled.intentId, sessionId);
      expect(check.kind).toBe("refused");
      if (check.kind !== "refused") continue;
      expect(check.refusal.code).toBe("intent_unknown");
    }
  });

  it("check re-resolves the capability record at check time and answers eligibility_evidence_stale under the freshness law", async () => {
    const staleDeclaredAt = "2026-11-29T06:00:00.000Z";
    // recipient 证据必须对 compile 时刻的时钟新鲜（verifiedAt 13:30 + 1h bound
    // ≥ 14:00）—— compile 时刻的 recipient 把关先于 check 的记录新鲜度。
    const runtime = runtimeWith({
      record: freshCapabilityRecord(staleDeclaredAt),
      evidence: freshRecipientEvidence("2026-11-29T13:30:00.000Z"),
      now: () => T0_PLUS_2H,
      stalenessMs: 1_000,
    });
    const compiled = await runtime.compile(sendDraft(), "sess-a2");
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    const check = await runtime.checkEligibility(compiled.intentId, "sess-a2");
    expect(check.kind).toBe("eligibility");
    if (check.kind !== "eligibility") return;
    expect(check.answer.kind).toBe("refused");
    if (check.answer.kind !== "refused") return;
    expect(check.answer.refused.code).toBe("eligibility_evidence_stale");
    expect(check.answer.refused.message).toContain(staleDeclaredAt);
  });

  it("check with no capability record at check time answers eligibility_evidence_unavailable (business answer, not intent_unknown)", async () => {
    // 同一 runtime 实例、同一 scope（同 principal 同 workspace）—— check 时刻把
    // resolver 翻转为 null：拒绝来自引擎的证据缺席业务答，不是 scope 缺席。
    let record: ReturnType<typeof freshCapabilityRecord> | null = freshCapabilityRecord();
    const base = resolversWith({});
    const runtime = createPayswapIntentRuntime({
      resolvePrincipal: base.resolvePrincipal,
      resolveSenderCapability: () => record,
      resolveRecipientEvidence: base.resolveRecipientEvidence,
      now: () => T0,
      idMinter: () => INTENT_IDS[0],
    });
    const compiled = await runtime.compile(sendDraft(), "sess-a2");
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    record = null;
    const check = await runtime.checkEligibility(compiled.intentId, "sess-a2");
    expect(check.kind).toBe("eligibility");
    if (check.kind !== "eligibility") return;
    expect(check.answer.kind).toBe("refused");
    if (check.answer.kind !== "refused") return;
    expect(check.answer.refused.code).toBe("eligibility_evidence_unavailable");
    expect(check.answer.refused.message).toContain("stripe:conn-1");
  });
});

// ---------------------------------------------------------------------------
// P5 wave W —— resolved scope 直读（shared CONTRACT「P5 wave F」法则 A 的
// services 半）：§8.1 权威会话 oracle 住 agent host，解析在 agent host 侧发生、
// **结果跨桥**。intentRuntime 以调用点传入的已解析 scope 为 principal 来源
// （resolvePrincipal(sessionId) 退役为 fallback —— 永不从 hint 猜 principal）。
// ---------------------------------------------------------------------------

describe("payswap intent runtime — host-resolved scope is the principal source (P5 wave W, CONTRACT wave F law A)", () => {
  it("WW7 (RED at base: compile consults resolvePrincipal(hint) only) — a host-resolved scope passed on the call is the principal source and the hint resolver is never consulted", async () => {
    const principalCalls: string[] = [];
    const runtime = createPayswapIntentRuntime({
      resolvePrincipal: (sessionId) => {
        principalCalls.push(sessionId);
        return null;
      },
      resolveSenderCapability: () => freshCapabilityRecord(),
      resolveRecipientEvidence: (recipientId) => {
        const evidence = freshRecipientEvidence();
        return evidence.recipientId === recipientId ? evidence : null;
      },
      now: () => T0,
      idMinter: () => INTENT_IDS[0],
    });
    const compiled = await runtime.compile(sendDraft(), "sess-not-in-any-table", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    expect(compiled.kind).toBe("compiled");
    expect(principalCalls).toHaveLength(0);
  });

  it("WW7 — check and discover decide isolation by the passed scope (not the hint): a cross-scope read answers intent_unknown, the in-scope read answers", async () => {
    const runtime = createPayswapIntentRuntime({
      resolvePrincipal: () => null,
      resolveSenderCapability: () => freshCapabilityRecord(),
      resolveRecipientEvidence: (recipientId) => {
        const evidence = freshRecipientEvidence();
        return evidence.recipientId === recipientId ? evidence : null;
      },
      now: () => T0,
      idMinter: () => INTENT_IDS[0],
    });
    const compiled = await runtime.compile(sendDraft(), "sess-ignored", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    // 跨 scope 直读（另一 principal 的工作区）→ intent_unknown（不泄露存在性）。
    const crossScope = await runtime.checkEligibility(compiled.intentId, "sess-ignored", {
      principalId: "principal-y",
      workspaceKey: "ws-x",
    });
    expect(crossScope).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
    // 同 scope 直读 → 引擎裁决（不是 intent_unknown）。
    const inScope = await runtime.checkEligibility(compiled.intentId, "sess-ignored", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    expect(inScope.kind).toBe("eligibility");
    // discover 同法：跨 scope → intent_unknown；同 scope → routes 臂。
    const crossRoutes = await runtime.discoverRoutes(compiled.intentId, "sess-ignored", {
      principalId: "principal-y",
      workspaceKey: "ws-x",
    });
    expect(crossRoutes).toEqual({
      kind: "refused",
      refusal: { code: "intent_unknown", message: expect.any(String) },
    });
    const inRoutes = await runtime.discoverRoutes(compiled.intentId, "sess-ignored", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    expect(inRoutes.kind).toBe("routes");
  });
});

describe("payswap intent runtime — single-dispatch evidence memoization (P5 wave W+)", () => {
  it("WW9 (RED at base: discover re-reads the sender record per leg) — discover consults the sender resolver exactly once per distinct connectionId in one discovery", async () => {
    const senderCalls: string[] = [];
    const seenConnections = new Set<string>();
    const runtime = createPayswapIntentRuntime({
      resolvePrincipal: () => null,
      resolveSenderCapability: (connectionId) => {
        senderCalls.push(connectionId);
        seenConnections.add(connectionId);
        return freshCapabilityRecord();
      },
      resolveRecipientEvidence: (recipientId) => {
        const evidence = freshRecipientEvidence();
        return evidence.recipientId === recipientId ? evidence : null;
      },
      now: () => T0,
      idMinter: () => INTENT_IDS[0],
    });
    const compiled = await runtime.compile(sendDraft(), "sess-x", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    if (compiled.kind !== "compiled") throw new Error("expected compiled");
    const routes = await runtime.discoverRoutes(compiled.intentId, "sess-x", {
      principalId: "principal-x",
      workspaceKey: "ws-x",
    });
    expect(routes.kind).toBe("routes");
    // compile 读一次；discover 的 sender 记录 + 逐腿再引用 = 每个不同连接恰一次。
    const discoverCalls = senderCalls.length - 1;
    expect(discoverCalls).toBe(seenConnections.size);
  });
});
