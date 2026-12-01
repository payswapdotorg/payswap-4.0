/**
 * PaySwap P5 wave A —— reader 桥意图 ops（compile_intent / check_intent_eligibility）
 * 与意图 wire schema 法则的证明（`packages/shared/src/payswap/account-reader-bridge.ts`
 * + `intent-codes.ts` + `eligibility-query.ts` + `operations.ts` 的 compile wire union）。
 *
 * 被测法则（shared CONTRACT「P5 wave A」，normative）：
 * - request 消息闭集恰四 op（overview/detail + 本 wave 的 compile_intent/
 *   check_intent_eligibility；strict zod —— 越集静默忽略）；intent 请求携带
 *   `sessionId`（§8 已解析 hint 透传 —— 桥不改写不裁决）与 compile 的 `draft`
 *   （深度校验 = `payswapIntentCompileParamsSchema` 内嵌，单一事实源永不复制）；
 * - intent 语义是**值**不是桥失败：clarification / refused / intent_unknown 原样
 *   透传（compile/check 的拒绝永不是 reader_error）；服务端 intent face 缺席
 *   → 诚实 `reader_error`（配置事实可见，不伪装 timeout）；face 抛错 →
 *   `reader_error`；face 产出畸形值 → `reader_error` 且值本体永不外发；
 * - intent 拒绝码闭集七枚（`PAYSWAP_INTENT_REFUSAL_CODES` —— services 单一来源
 *   迁入 shared，成员资格永不复制）；compile 值面无宿主内部标识（**no-secrets
 *   投影**：summary 永不带 principalId / capabilityRevision / registry revision）；
 * - `payswapEligibilityQuerySchema` 严格 `{operation, connectionId, constraints}`
 *   （compile 响应携带的派生查询）。
 *
 * RED 形状注记（playbook §4.2 RED-first；base `ee084dbc`）：W4/W6 行在 RED 态以
 * 断言失败 / TypeError 呈现 —— base 的 op union 只有三 op、intent 值 schema 与
 * intent-codes/eligibility-query 导出缺席、client 无 compileIntent/
 * checkIntentEligibility 面。全部为诚实 RED 证据（「模块缺失无法链接」同款纪律）。
 *
 * 套件形状：法则级 —— 内存配对端口（side.post → microtask 投递对端 listeners，
 * structuredClone 过界），无 Electron、无真实 MessagePort（P2.2 slice 6 套件同款）。
 */

import {
  PAYSWAP_INTENT_REFUSAL_CODES,
  PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_INTENT_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS,
  createPayswapReaderBridgeClient,
  payswapEligibilityQuerySchema,
  payswapIntentCompileParamsSchema,
  payswapReaderBridgeIntentCheckValueSchema,
  payswapReaderBridgeIntentCompileValueSchema,
  payswapReaderBridgeRequestSchema,
  servePayswapReaderBridge,
  type PayswapIntentCheckData,
  type PayswapIntentCompileData,
  type PayswapIntentCompiledData,
  type PayswapIntentUnknownData,
  type PayswapReaderBridgePort,
  type PayswapReaderBridgeServerOptions,
} from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// 内存配对端口（法则 7 的测试面：side.post → microtask 投递对端 listeners）
// ---------------------------------------------------------------------------

function createPairedPorts(): [PayswapReaderBridgePort, PayswapReaderBridgePort] {
  const listeners: [Set<(m: unknown) => void>, Set<(m: unknown) => void>] = [
    new Set(),
    new Set(),
  ];
  function makeSide(self: 0 | 1): PayswapReaderBridgePort {
    return {
      post(message) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[self === 0 ? 1 : 0]) listener(payload);
        });
      },
      subscribe(listener) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return [makeSide(0), makeSide(1)];
}

// ---------------------------------------------------------------------------
// fixtures（形状过 GREEN 法则 schema —— 值过 schema 即 fixtures 合法）
// ---------------------------------------------------------------------------

const COMPILE_DRAFT = {
  description: "Pay the tutor for November",
  amount: "100.00",
  currency: "USD",
  recipientId: "vr-0001",
  senderConnectionId: "11111111-1111-4111-8111-111111111111",
  operation: "send",
  purpose: { code: "family_support" },
} as const;

const COMPILED: PayswapIntentCompiledData = {
  kind: "compiled",
  intentId: "018f6c3e-7b1a-7c6e-9f2a-3b4c5d6e7f80",
  summary: {
    kind: "send",
    amount: { value: "100.00", currency: "USD" },
    purpose: "family_support",
    operation: "send",
    recipientId: "vr-0001",
    sender: { providerId: "stripe", connectionId: "11111111-1111-4111-8111-111111111111" },
  },
  eligibilityQuery: {
    operation: "send",
    connectionId: "11111111-1111-4111-8111-111111111111",
    constraints: { currency: "USD", purpose: "family_support", recipientKind: "verified-recipient" },
  },
};

const CLARIFICATION: PayswapIntentCompileData = {
  kind: "clarification",
  requests: [{ field: "amount", reason: "the draft carries no amount" }],
};

const REFUSED_INTENT: PayswapIntentCompileData = {
  kind: "refused",
  refusal: { code: "intent_rail_unsupported", message: "the requested rail is not in the sender's evidenced rails" },
};

const INTENT_UNKNOWN: PayswapIntentUnknownData = {
  kind: "refused",
  refusal: {
    code: "intent_unknown",
    message:
      "The requested intentId does not resolve to any intent declared in this broker scope; intent resolution failure is its own typed refusal (not a connection or financial-mode state).",
  },
};

const ELIGIBILITY: PayswapIntentCheckData = {
  kind: "eligibility",
  answer: {
    kind: "answer",
    eligible: true,
    basis: "evidence",
    evidenceRef: {
      kind: "capability-record",
      providerId: "stripe",
      connectionId: "11111111-1111-4111-8111-111111111111",
      revision: 1,
      declaredAt: "2026-11-28T00:00:00.000Z",
    },
    checkedAt: "2026-11-28T00:00:00.000Z",
    blockers: [],
  },
};

interface IntentCall {
  arg: unknown;
  context: { sessionId: string } | undefined;
}

/** 配桥 helper：client 在 side0，server 在 side1（可选 intent faces）。 */
function wireIntentBridge(overrides: {
  intentCompiler?: PayswapReaderBridgeServerOptions["intentCompiler"];
  intentEligibilityReader?: PayswapReaderBridgeServerOptions["intentEligibilityReader"];
}) {
  const [clientSide, serverSide] = createPairedPorts();
  const server = servePayswapReaderBridge({
    port: serverSide,
    accountOverviewReader: async () => [],
    accountDetailReader: async () => {
      throw new Error("unused in intent tests");
    },
    ...overrides,
  });
  const client = createPayswapReaderBridgeClient({ port: clientSide });
  return { client, server };
}

const tick = (ms = 60) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// W4 —— 桥意图 ops（request 闭集恰四 op + 值透传 + 诚实失败面）
// ---------------------------------------------------------------------------

describe("P5 wave A — bridge intent ops round-trip (law level, all platforms)", () => {
  it(
    "W4 (RED at base: the op union rejects the new ops) — the wire request schema admits compile_intent and check_intent_eligibility with sessionId + deep-validated draft / intentId, and still rejects unknown ops",
    () => {
      const compileRequest = {
        kind: "payswap-account-reader-request",
        callId: "call-1",
        op: "compile_intent",
        sessionId: "sess-a1",
        resolvedScope: W_SCOPE,
        draft: { ...COMPILE_DRAFT },
      };
      expect(payswapReaderBridgeRequestSchema.safeParse(compileRequest).success).toBe(true);
      const checkRequest = {
        kind: "payswap-account-reader-request",
        callId: "call-2",
        op: "check_intent_eligibility",
        sessionId: "sess-a1",
        resolvedScope: W_SCOPE,
        intentId: "intent-1",
      };
      expect(payswapReaderBridgeRequestSchema.safeParse(checkRequest).success).toBe(true);
      // draft 深度校验内嵌（per-op 法则 schema 单一事实源复用）：空 description 违例。
      const badDraft = { ...compileRequest, draft: { description: "" } };
      expect(payswapReaderBridgeRequestSchema.safeParse(badDraft).success).toBe(false);
      // scope 形状违例（缺 principalId）→ 拒（P5 wave W）。
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          ...checkRequest,
          resolvedScope: { workspaceKey: "ws-a1" },
        }).success,
      ).toBe(false);
      // 未知 op 越闭集即拒（overview/detail/intent 四 op 之外无第五 op）。
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "call-3",
          op: "intent_chaos",
        }).success,
      ).toBe(false);
    },
  );

  it(
    "W4 (RED at base: client has no intent faces) — compile_intent round-trips the compiled arm through the paired ports; the compile face receives the draft and the {sessionId} context",
    async () => {
      const calls: IntentCall[] = [];
      const { client, server } = wireIntentBridge({
        intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
          calls.push({ arg: draft, context });
          return COMPILED;
        },
      });
      const value = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
      expect(value).toEqual(COMPILED);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.arg).toEqual({ ...COMPILE_DRAFT });
      expect(calls[0]?.context).toEqual({ sessionId: "sess-a1", resolvedScope: W_SCOPE });
      server.stop();
      client.dispose();
    },
  );

  it(
    "W4 (pin at GREEN) — compile's clarification and refused arms ride as values (compile refusals are never reader_error)",
    async () => {
      for (const arm of [CLARIFICATION, REFUSED_INTENT] as const) {
        const { client, server } = wireIntentBridge({
          intentCompiler: async (): Promise<PayswapIntentCompileData> => arm,
        });
        const value = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
        expect(value).toEqual(arm);
        server.stop();
        client.dispose();
      }
    },
  );

  it(
    "W4 (RED at base: client has no intent faces) — check_intent_eligibility round-trips the eligibility answer and the intent_unknown refusal as values (typed intent_unknown is a value, not a bridge failure)",
    async () => {
      const { client: eligibilityClient, server: eligibilityServer } = wireIntentBridge({
        intentEligibilityReader: async (): Promise<PayswapIntentCheckData> => ELIGIBILITY,
      });
      const eligible = await eligibilityClient.checkIntentEligibility("intent-1", "sess-a1", W_SCOPE);
      expect(eligible).toEqual(ELIGIBILITY);
      eligibilityServer.stop();
      eligibilityClient.dispose();

      const unknownCalls: IntentCall[] = [];
      const { client, server } = wireIntentBridge({
        intentEligibilityReader: async (intentId, context): Promise<PayswapIntentCheckData | PayswapIntentUnknownData> => {
          unknownCalls.push({ arg: intentId, context });
          return INTENT_UNKNOWN;
        },
      });
      const value = await client.checkIntentEligibility("intent-404", "sess-a1", W_SCOPE);
      expect(value).toEqual(INTENT_UNKNOWN);
      expect(unknownCalls).toHaveLength(1);
      expect(unknownCalls[0]?.arg).toBe("intent-404");
      expect(unknownCalls[0]?.context).toEqual({ sessionId: "sess-a1", resolvedScope: W_SCOPE });
      server.stop();
      client.dispose();
    },
  );

  it(
    "W4 (RED at base: no intent faces exist to omit) — an absent intent face answers the honest reader_error naming the configuration fact (never a fake timeout)",
    async () => {
      const { client, server } = wireIntentBridge({});
      await expect(client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE)).rejects.toMatchObject({
        name: "PayswapReaderBridgeError",
        code: "reader_error",
        message: "[reader_error] intent compile face is not wired on this bridge server",
      });
      await expect(client.checkIntentEligibility("intent-1", "sess-a1", W_SCOPE)).rejects.toMatchObject({
        code: "reader_error",
        message: "[reader_error] intent eligibility face is not wired on this bridge server",
      });
      server.stop();
      client.dispose();
    },
  );

  it(
    "W4 (pin at GREEN) — a throwing face becomes reader_error with the operator-readable message; the serial queue keeps serving later calls",
    async () => {
      let calls = 0;
      const { client, server } = wireIntentBridge({
        intentCompiler: async (): Promise<PayswapIntentCompileData> => {
          calls += 1;
          if (calls === 1) throw new Error("host-side intent runtime hiccup");
          return COMPILED;
        },
      });
      await expect(client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE)).rejects.toMatchObject({
        code: "reader_error",
        message: "[reader_error] host-side intent runtime hiccup",
      });
      const second = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
      expect(second).toEqual(COMPILED);
      server.stop();
      client.dispose();
    },
  );

  it(
    "W4 (pin at GREEN) — a face value failing the per-op law schema is refused as reader_error and the raw value never crosses the wire",
    async () => {
      const { client, server } = wireIntentBridge({
        intentCompiler: async (): Promise<PayswapIntentCompileData> =>
          // 畸形值：compiled 臂缺 intentId/summary —— 值 schema 拒绝。
          ({ kind: "compiled" } as unknown as PayswapIntentCompileData),
      });
      await expect(client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE)).rejects.toMatchObject({
        code: "reader_error",
        message: "[reader_error] reader produced a value that failed the per-op law schema",
      });
      server.stop();
      client.dispose();
    },
  );

  it(
    "W4 (RED at base: client has no intent faces — the final valid call cannot link) — malformed intent requests are silently ignored (no response, no crash) and the server stays live for valid calls",
    async () => {
      const [clientSide, serverSide] = createPairedPorts();
      const seen: unknown[] = [];
      clientSide.subscribe((m) => seen.push(m));
      const server = servePayswapReaderBridge({
        port: serverSide,
        accountOverviewReader: async () => [],
        accountDetailReader: async () => {
          throw new Error("unused in intent tests");
        },
        intentCompiler: async (): Promise<PayswapIntentCompileData> => COMPILED,
      });
      // 闭集外的 op → 静默忽略（法则 4）。
      clientSide.post({
        kind: "payswap-account-reader-request",
        callId: "probe-1",
        op: "intent_chaos",
        sessionId: "sess-a1",
      });
      await tick();
      expect(seen).toHaveLength(0);
      // 形状合法 op + 违例 draft（空 description）→ request schema 拒 → 静默忽略。
      clientSide.post({
        kind: "payswap-account-reader-request",
        callId: "probe-2",
        op: "compile_intent",
        sessionId: "sess-a1",
        draft: { description: "" },
      });
      await tick();
      expect(seen).toHaveLength(0);
      // 服务端仍在：合法请求照常回答（排队不因畸形消息受损）。
      const client = createPayswapReaderBridgeClient({ port: clientSide });
      const value = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
      expect(value).toEqual(COMPILED);
      server.stop();
      client.dispose();
    },
  );
});

// ---------------------------------------------------------------------------
// W6 —— 意图 wire schema 法则（strict + 闭集 + no-secrets 投影）
// ---------------------------------------------------------------------------

describe("P5 wave A — intent wire schema law (strict schemas, closed refusal set, no-secrets projection)", () => {
  it(
    "W6 (RED at base: the closed-set export is absent) — PAYSWAP_INTENT_REFUSAL_CODES is exactly the seven-code closed set in declared order",
    () => {
      expect(PAYSWAP_INTENT_REFUSAL_CODES).toEqual([
        "intent_recipient_unverified",
        "intent_sender_evidence_unavailable",
        "intent_amount_invalid",
        "intent_currency_invalid",
        "intent_kind_unknown",
        "intent_rail_unsupported",
        "intent_operation_unsupported",
      ]);
    },
  );

  it(
    "W6 (RED at base: the schema export is absent) — compile params schema is strict v2: the additive draft parses, unknown keys and an empty description are rejected",
    () => {
      expect(payswapIntentCompileParamsSchema.safeParse({ ...COMPILE_DRAFT }).success).toBe(true);
      expect(
        payswapIntentCompileParamsSchema.safeParse({ ...COMPILE_DRAFT, bogusKey: 1 }).success,
      ).toBe(false);
      expect(
        payswapIntentCompileParamsSchema.safeParse({ description: "" }).success,
      ).toBe(false);
    },
  );

  it(
    "W6 (RED at base: the value schema export is absent) — the compiled wire value admits no host-internal identifiers (projection has no principalId) and only the three arms with the closed refusal enum",
    () => {
      expect(payswapReaderBridgeIntentCompileValueSchema.safeParse(COMPILED).success).toBe(true);
      // no-secrets 投影：summary 带宿主内部标识（principalId）→ strict 拒绝。
      expect(
        payswapReaderBridgeIntentCompileValueSchema.safeParse({
          ...COMPILED,
          summary: { ...COMPILED.summary, principalId: "principal-1" },
        }).success,
      ).toBe(false);
      expect(
        payswapReaderBridgeIntentCompileValueSchema.safeParse({
          ...COMPILED,
          principalId: "principal-1",
        }).success,
      ).toBe(false);
      expect(payswapReaderBridgeIntentCompileValueSchema.safeParse(CLARIFICATION).success).toBe(true);
      expect(payswapReaderBridgeIntentCompileValueSchema.safeParse(REFUSED_INTENT).success).toBe(true);
      // 拒绝臂 code 越七枚闭集即拒。
      expect(
        payswapReaderBridgeIntentCompileValueSchema.safeParse({
          kind: "refused",
          refusal: { code: "intent_chaos", message: "not a member of the closed set" },
        }).success,
      ).toBe(false);
    },
  );

  it(
    "W6 (RED at base: the value schema export is absent) — the check wire value admits the eligibility answer and the intent_unknown refusal only",
    () => {
      expect(payswapReaderBridgeIntentCheckValueSchema.safeParse(ELIGIBILITY).success).toBe(true);
      expect(payswapReaderBridgeIntentCheckValueSchema.safeParse(INTENT_UNKNOWN).success).toBe(true);
      expect(
        payswapReaderBridgeIntentCheckValueSchema.safeParse({ ...ELIGIBILITY, extra: true }).success,
      ).toBe(false);
      // check 面的 refused 臂恰 intent_unknown 一枚 —— compile 的七枚拒绝码不越面。
      expect(
        payswapReaderBridgeIntentCheckValueSchema.safeParse({
          kind: "refused",
          refusal: { code: "intent_amount_invalid", message: "compile-side code on the check face" },
        }).success,
      ).toBe(false);
    },
  );

  it(
    "W6 (RED at base: the schema export is absent) — the derived eligibility query wire schema is strict {operation, connectionId, constraints}",
    () => {
      expect(payswapEligibilityQuerySchema.safeParse(COMPILED.eligibilityQuery).success).toBe(true);
      expect(
        payswapEligibilityQuerySchema.safeParse({ ...COMPILED.eligibilityQuery, extra: 1 }).success,
      ).toBe(false);
      expect(
        payswapEligibilityQuerySchema.safeParse({
          ...COMPILED.eligibilityQuery,
          constraints: { ...COMPILED.eligibilityQuery.constraints, principalId: "principal-1" },
        }).success,
      ).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// P5 wave W —— resolved scope 跨桥（shared CONTRACT「P5 wave F」法则 A 的落地）：
// §8.1 权威会话 oracle 住 agent host，desktop main 没有会话 oracle —— 解析在
// agent host 侧发生、结果跨桥。intent 桥请求必须携带 host 解析出的
// resolvedScope {principalId, workspaceKey}；desktop 永不从 sessionId hint 猜
// principal（absence is not disclosure）。
// ---------------------------------------------------------------------------

const W_SCOPE = { principalId: "principal-a", workspaceKey: "ws-a" } as const;

describe("P5 wave W — resolved scope crosses the bridge (CONTRACT wave F law A, all platforms)", () => {
  it(
    "WW1 (RED at base: intent requests carry sessionId only) — an intent request without a resolved scope fails the strict request schema",
    () => {
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "w-1",
          op: "check_intent_eligibility",
          sessionId: "sess-a1",
          intentId: "intent-1",
        }).success,
      ).toBe(false);
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "w-2",
          op: "compile_intent",
          sessionId: "sess-a1",
          draft: { ...COMPILE_DRAFT },
        }).success,
      ).toBe(false);
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "w-3",
          op: "discover_routes",
          sessionId: "sess-a1",
          intentId: "intent-1",
        }).success,
      ).toBe(false);
    },
  );

  it(
    "WW1 — an intent request carrying the host-resolved scope parses and the scope rides verbatim (strict shape, no extra keys)",
    () => {
      const compile = payswapReaderBridgeRequestSchema.safeParse({
        kind: "payswap-account-reader-request",
        callId: "w-4",
        op: "compile_intent",
        sessionId: "sess-a1",
        resolvedScope: W_SCOPE,
        draft: { ...COMPILE_DRAFT },
      });
      expect(compile.success).toBe(true);
      if (compile.success && compile.data.op === "compile_intent") {
        expect(compile.data.resolvedScope).toEqual(W_SCOPE);
      }
      // 形状违例：缺 principalId / 带 extra 键 → strict 拒。
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "w-5",
          op: "compile_intent",
          sessionId: "sess-a1",
          resolvedScope: { workspaceKey: "ws-a" },
          draft: { ...COMPILE_DRAFT },
        }).success,
      ).toBe(false);
      expect(
        payswapReaderBridgeRequestSchema.safeParse({
          kind: "payswap-account-reader-request",
          callId: "w-6",
          op: "discover_routes",
          sessionId: "sess-a1",
          resolvedScope: { ...W_SCOPE, extra: 1 },
          intentId: "intent-1",
        }).success,
      ).toBe(false);
    },
  );

  it(
    "WW2 (RED at base: the client stub sends no scope) — compileIntent round-trips the host-resolved scope; the compile face receives it as request context",
    async () => {
      const calls: IntentCall[] = [];
      const { client, server } = wireIntentBridge({
        intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
          calls.push({ arg: draft, context });
          return COMPILED;
        },
      });
      const value = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
      expect(value).toEqual(COMPILED);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.context).toEqual({ sessionId: "sess-a1", resolvedScope: W_SCOPE });
      server.stop();
      client.dispose();
    },
  );

  it(
    "WW2 — check and discover faces receive the host-resolved scope as request context (the desktop runtime never resolves a principal from the hint)",
    async () => {
      const checkCalls: IntentCall[] = [];
      const { client: checkClient, server: checkServer } = wireIntentBridge({
        intentEligibilityReader: async (intentId, context): Promise<PayswapIntentCheckData | PayswapIntentUnknownData> => {
          checkCalls.push({ arg: intentId, context });
          return INTENT_UNKNOWN;
        },
      });
      const checkValue = await checkClient.checkIntentEligibility("intent-1", "sess-a1", W_SCOPE);
      expect(checkValue).toEqual(INTENT_UNKNOWN);
      expect(checkCalls[0]?.context).toEqual({ sessionId: "sess-a1", resolvedScope: W_SCOPE });
      checkServer.stop();
      checkClient.dispose();

      const routeCalls: IntentCall[] = [];
      const [routeClientSide, routeServerSide] = createPairedPorts();
      const routeServer = servePayswapReaderBridge({
        port: routeServerSide,
        accountOverviewReader: async () => [],
        accountDetailReader: async () => {
          throw new Error("unused in intent tests");
        },
        routeDiscovery: async (intentId, context) => {
          routeCalls.push({ arg: intentId, context });
          return { kind: "routes", candidates: [], evaluation: {} };
        },
      });
      const routeClient = createPayswapReaderBridgeClient({ port: routeClientSide });
      const routeValue = await routeClient.discoverRoutes("intent-1", "sess-a1", W_SCOPE);
      expect(routeValue).toEqual({ kind: "routes", candidates: [], evaluation: {} });
      expect(routeCalls[0]?.context).toEqual({ sessionId: "sess-a1", resolvedScope: W_SCOPE });
      routeServer.stop();
      routeClient.dispose();
    },
  );
});

// ---------------------------------------------------------------------------
// P5 wave W+ —— intent 面预算缩放（缺陷 5：wave A 的 15s 预算以「无 provider IO」
// 为前提；wave F 起 compile/check/discover 的 sender 证据解析 = 验证读 + 四类别读
// （顺序，各 ≤10s）—— 15s 预算把慢而合法的 intent 流误杀成 timeout → dispatch
// internal_error。预算法则与 detail 面同一教训：显式缩放 + 文档化最坏情形。
// ---------------------------------------------------------------------------

describe("P5 wave W+ — intent face budget scales with the wave F provider IO reality", () => {
  it(
    "WW8 (RED at base: the intent budget is the 15s overview budget) — a compile face that answers at ~16s is ACCEPTED under the default budget (timeout only past the documented worst case), never the fake timeout error",
    async () => {
      const [clientSide, serverSide] = createPairedPorts();
      const server = servePayswapReaderBridge({
        port: serverSide,
        accountOverviewReader: async () => [],
        accountDetailReader: async () => {
          throw new Error("unused");
        },
        intentCompiler: async (): Promise<PayswapIntentCompileData> => {
          await new Promise((r) => setTimeout(r, 16_000));
          return COMPILED;
        },
      });
      const client = createPayswapReaderBridgeClient({ port: clientSide });
      const value = await client.compileIntent({ ...COMPILE_DRAFT }, "sess-a1", W_SCOPE);
      expect(value).toEqual(COMPILED);
      server.stop();
      client.dispose();
    },
    30000,
  );

  it("WW8 pin — the budget constants export the scaled intent law (60s intent budget alongside the 60s detail budget)", () => {
    expect(PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS).toBe(15_000);
    expect(PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS).toBe(60_000);
    expect(PAYSWAP_READER_BRIDGE_DEFAULT_INTENT_TIMEOUT_MS).toBe(60_000);
  });
});
