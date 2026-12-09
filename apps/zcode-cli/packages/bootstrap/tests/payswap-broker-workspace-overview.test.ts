/**
 * PaySwap P8 wave A2 —— 统一工作区概览的生产接线的法则证明（shared CONTRACT「P8 wave A2」；
 * formal TL1 handoff §3 P8-A2 / §2 Finding D）：params 输入法则 + reader 桥 workspace op +
 * broker dispatch 的 workspace 臂（闭集 op `get_account_overview` 的 additive 版本化臂）。
 *
 * 被测法则（normative）：
 * 1. **闭集不扩（N21）**：工作区概览骑在既有闭集 op 上 —— 概览臂不新增 op（op 表的
 *    版本化扩展随 2026-12-08/09 的 submit_provider_write/get_control_surface 立法；
 *    params v2 = v1 键不动 + additive 可选键 `workspace`。
 * 2. **输入法则（单一事实源 `payswapAccountOverviewParamsSchema`）**：`workspace` 与
 *    `connectionId` 互斥；`connectionIds` 每项非空、长度 ≤ 32、重复即拒；模型永不在 params
 *    里命名 principal / workspace / scope（未知键 = request_invalid）。
 * 3. **三码法则优先**：workspace reader 只在 live 状态实读为 enabled + opted-in 时被咨询；
 *    无解析 workspace（disable 撤销臂）→ reader 永不被咨询。
 * 4. **wire 形状**：`{kind:"overview", connections, workspace}` —— workspace 逐字透传；
 *    connections = 携带投影的行按行序；workspace 臂永不附带 `account`。
 * 5. **broker 层 S2 保持**：无 ID 聚合且 rows 为空 → `not_connected`；显式 ID 模式照答 wire。
 * 6. **v1 不变**：`workspace` 缺席时 v1 形状逐字不变、workspace reader 永不被咨询。
 * 7. **桥法则**：face 缺席 / 抛出 / 畸形值 → `reader_error`（畸形值本体永不上端口）；stub 再校
 *    一次；`workspace_overview` 请求必须携带 host 解析 scope（strict）；每呼叫有界时限。
 *
 * RED 形状注记（playbook §4.2 RED-first；base `94655db5`）：A2-1/A2-4a/A2-4b 以「导出缺席」
 * 呈现（`payswapAccountOverviewParamsSchema` / `PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_
 * CONNECTIONS` / `PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS` 未导出；op union 无
 * `workspace_overview`）；A2-3 以断言失败呈现（dispatch 把 `workspace` 当未知键 →
 * request_invalid，或 reader 未定义 → not_connected）；桥行以
 * `workspaceOverview is not a function` 呈现。全部为诚实 RED 证据。
 *
 * 套件形状：法则级 —— 纯 dispatch 表（无 broker，全平台运行）+ 内存配对端口（P5 wave A
 * 套件同款），无 Electron、无真实 MessagePort、无 socket。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@zcode/contracts";
import {
  PAYSWAP_BROKER_OPS,
  PAYSWAP_OPERATION_PARAMS_SCHEMAS,
  PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS,
  PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_CONNECTIONS,
  PAYSWAP_READER_BRIDGE_REQUEST_KIND,
  createPayswapReaderBridgeClient,
  payswapAccountOverviewParamsSchema,
  payswapReaderBridgeRequestSchema,
  payswapReaderBridgeValueSchemaFor,
  payswapWorkspaceOverviewSchema,
  servePayswapReaderBridge,
  type PayswapConnectionStatusProjection,
  type PayswapReaderBridgePort,
  type PayswapResolvedIntentScope,
  type PayswapWorkspaceOverviewWire,
} from "@zcode/shared/payswap";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapBrokerCoordinator,
  createPayswapBrokerDispatch,
  type PayswapBrokerBootOptions,
  type PayswapBrokerCoordinator,
  type PayswapBrokerLiveState,
  type PayswapWorkspaceOverviewReader,
} from "../src/payswap-broker/index.js";

// ---------------------------------------------------------------------------
// 内存配对端口（法则 7 的测试面：side.post → microtask 投递对端 listeners）
// ---------------------------------------------------------------------------

interface ListenerSets {
  server: Set<(m: unknown) => void>;
  client: Set<(m: unknown) => void>;
}

function makePort(
  listeners: ListenerSets,
  self: "server" | "client",
  tap?: (message: unknown) => void,
): PayswapReaderBridgePort {
  const peer = self === "server" ? "client" : "server";
  return {
    post(message) {
      const payload = structuredClone(message);
      tap?.(payload);
      queueMicrotask(() => {
        for (const listener of listeners[peer]) listener(payload);
      });
    },
    subscribe(listener) {
      listeners[self].add(listener);
      return () => listeners[self].delete(listener);
    },
  };
}

/** 响应信封 kind 的 wire 字面量（shared 不导出该常量 —— 替身/敌意远端 fixture 直接写 wire 值）。 */
const RESPONSE_KIND = "payswap-account-reader-response";

/** 配对端口 + 服务端出站消息的观察面（畸形值本体永不上端口的断言用）。 */
function createTappedPairedPorts(): {
  server: PayswapReaderBridgePort;
  client: PayswapReaderBridgePort;
  postedByServer: unknown[];
} {
  const listeners: ListenerSets = { server: new Set(), client: new Set() };
  const postedByServer: unknown[] = [];
  return {
    server: makePort(listeners, "server", (message) => postedByServer.push(message)),
    client: makePort(listeners, "client"),
    postedByServer,
  };
}

// ---------------------------------------------------------------------------
// fixtures（形状过 GREEN 法则 schema —— 值过 schema 即 fixtures 合法）
// ---------------------------------------------------------------------------

function projection(
  connectionId: string,
  status: "connected" | "expired" | "revoked",
): PayswapConnectionStatusProjection {
  return {
    connectionId,
    providerId: "stripe",
    mode: "test",
    displayName: `Stripe ${connectionId} (test)`,
    status,
  };
}

const WORKSPACE_WIRE: PayswapWorkspaceOverviewWire = {
  schemaVersion: 1,
  generatedAt: "2026-12-04T15:20:00.000Z",
  rows: [
    {
      outcome: "detail",
      connection: projection("conn-a", "connected"),
      capability: { kind: "evidence" },
      data: {
        balance: {
          status: "ok",
          data: { available: [{ amount: "700", currency: "usd" }], pending: [] },
        },
        payment_objects: { status: "ok", data: [] },
        customers: { status: "ok", data: [] },
        disputes: { status: "unavailable", detail: "provider records lack required fields" },
      },
    },
    { outcome: "expired", connection: projection("conn-b", "expired") },
    {
      outcome: "refused",
      connectionId: "conn-unknown",
      refusal: {
        code: "unknown_connection",
        message: "No PaySwap connection exists with id 'conn-unknown'.",
      },
    },
    {
      outcome: "failed",
      connectionId: "conn-c",
      code: "workspace_overview_row_failed",
      message:
        "the connection overview read failed fail-closed (error text is never placed on the wire)",
    },
  ],
};

const EMPTY_WIRE: PayswapWorkspaceOverviewWire = {
  schemaVersion: 1,
  generatedAt: "2026-12-04T15:20:00.000Z",
  rows: [],
};

const OPTED_IN: PayswapBrokerLiveState = { pluginEnabled: true, financialWorkspace: true };
const SCOPE: PayswapResolvedIntentScope = {
  principalId: "payswap:principal:local-operator",
  workspaceKey: "ws-a2",
};
const REFUSED_WIRE: PayswapWorkspaceOverviewWire = {
  schemaVersion: 1,
  generatedAt: "2026-12-04T15:20:00.000Z",
  rows: [WORKSPACE_WIRE.rows[2]!],
};

const notConnected = {
  kind: "dispatched" as const,
  body: {
    ok: true as const,
    seq: 1,
    data: { kind: "refused", refusal: { code: "not_connected", message: expect.any(String) } },
  },
};

// ---------------------------------------------------------------------------
// A2-1 —— params 输入法则 + 闭集不扩（纯 schema，全平台）
// ---------------------------------------------------------------------------

describe("P8 wave A2 — the account-overview params law (shared single source of truth)", () => {
  it("A2-1a: the closed op table — the workspace view is an arm, never its own op (N21)", () => {
    // 版本化闭集扩展（2026-12-08 七 submit_provider_write；2026-12-09 八
    // get_control_surface —— P8 wave I-b 立法）。本 battery 的论点不变：工作区概览
    // 是既有 op 的臂，从不自占 op 位。
expect(PAYSWAP_BROKER_OPS).toHaveLength(8);
expect(PAYSWAP_BROKER_OPS).toContain("submit_provider_write");
expect(PAYSWAP_BROKER_OPS).toContain("get_control_surface");
    expect(PAYSWAP_OPERATION_PARAMS_SCHEMAS.get_account_overview).toBe(payswapAccountOverviewParamsSchema);
  });

  it("A2-1b: v1 keys stay valid and the additive workspace key parses in both modes", () => {
    expect(payswapAccountOverviewParamsSchema.parse({})).toEqual({});
    expect(payswapAccountOverviewParamsSchema.parse({ connectionId: "conn-a" })).toEqual({
      connectionId: "conn-a",
    });
    expect(payswapAccountOverviewParamsSchema.parse({ workspace: {} })).toEqual({ workspace: {} });
    expect(
      payswapAccountOverviewParamsSchema.parse({ workspace: { connectionIds: ["conn-a", "conn-b"] } }),
    ).toEqual({ workspace: { connectionIds: ["conn-a", "conn-b"] } });
  });

  it("A2-1c: workspace and connectionId are mutually exclusive — both at once is request_invalid, never silently one of them", () => {
    expect(
      payswapAccountOverviewParamsSchema.safeParse({ connectionId: "conn-a", workspace: {} }).success,
    ).toBe(false);
  });

  it("A2-1d: duplicate ids are request_invalid (rows are 1:1 with listed ids; never silently deduped)", () => {
    expect(
      payswapAccountOverviewParamsSchema.safeParse({
        workspace: { connectionIds: ["conn-a", "conn-b", "conn-a"] },
      }).success,
    ).toBe(false);
  });

  it("A2-1e: the explicit id list is bounded to the shared contract limit", () => {
    expect(PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_CONNECTIONS).toBe(32);
    const atLimit = Array.from({ length: 32 }, (_, index) => `conn-${index}`);
    expect(
      payswapAccountOverviewParamsSchema.safeParse({ workspace: { connectionIds: atLimit } }).success,
    ).toBe(true);
    expect(
      payswapAccountOverviewParamsSchema.safeParse({
        workspace: { connectionIds: [...atLimit, "conn-32"] },
      }).success,
    ).toBe(false);
  });

  it("A2-1f: malformed ids are request_invalid — empty strings, non-strings, a non-array list, an empty list", () => {
    for (const params of [
      { workspace: { connectionIds: [""] } },
      { workspace: { connectionIds: ["conn-a", 7] } },
      { workspace: { connectionIds: "conn-a" } },
      { workspace: { connectionIds: [null] } },
      { workspace: { connectionIds: [] } },
    ]) {
      expect(payswapAccountOverviewParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(
        false,
      );
    }
  });

  it("A2-1g: the model can never name its own access scope — principal / workspace / scope keys are unknown keys (request_invalid)", () => {
    for (const params of [
      { workspace: { principalId: "p-1" } },
      { workspace: { workspaceKey: "ws-1" } },
      { workspace: { resolvedScope: { principalId: "p-1", workspaceKey: "ws-1" } } },
      { workspace: {}, principalId: "p-1" },
      { workspace: {}, workspaceKey: "ws-1" },
      { workspace: {}, sessionId: "sess-other" },
    ]) {
      expect(payswapAccountOverviewParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(
        false,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// A2-3 —— 纯 dispatch 的 workspace 臂（无 broker —— 全平台运行）
// ---------------------------------------------------------------------------

const V1_CONNECTIONS = [projection("conn-a", "connected"), projection("conn-b", "expired")];

function dispatchWith(
  options: Partial<Parameters<typeof createPayswapBrokerDispatch>[0]> & {
    liveState?: PayswapBrokerLiveState;
  } = {},
) {
  const { liveState, ...dispatchOptions } = options;
  return createPayswapBrokerDispatch({
    ...(liveState === undefined ? {} : { liveStateReader: () => liveState }),
    accountOverviewReader: () => V1_CONNECTIONS,
    ...dispatchOptions,
  });
}

function workspaceRequest(
  params: unknown,
  overrides: { workspaceKey?: string; sessionId?: string } = {},
) {
  return {
    instanceId: "11111111-1111-4111-8111-111111111111",
    seq: 1,
    op: "get_account_overview" as const,
    params,
    sessionId: overrides.sessionId ?? "sess-a2",
    ...(overrides.workspaceKey === undefined ? {} : { workspaceKey: overrides.workspaceKey }),
  };
}

type ReaderCall = [
  { connectionIds?: readonly string[] },
  { sessionId: string; workspaceKey: string },
];

describe("P8 wave A2 — the workspace arm of get_account_overview (pure dispatch, all platforms)", () => {
  it("A2-3a: the opted-in live read consults the workspace reader with the host-resolved scope and answers {kind:overview, connections, workspace}", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(outcome.kind).toBe("dispatched");
    if (outcome.kind !== "dispatched") return;
    expect(outcome.body.ok).toBe(true);
    const data = outcome.body.data as Record<string, unknown>;
    expect(data.kind).toBe("overview");
    // workspace 逐字透传（零重整形）+ 过 wire schema。
    expect(data.workspace).toEqual(WORKSPACE_WIRE);
    expect(payswapWorkspaceOverviewSchema.parse(data.workspace)).toEqual(WORKSPACE_WIRE);
    // connections = 携带投影的行按行序（refused/failed 行无投影 —— 不列）。
    expect(data.connections).toEqual(V1_CONNECTIONS);
    // workspace 臂永不附带 account。
    expect("account" in data).toBe(false);
    // reader 收到恰两个位置参数：input + host 解析 scope context。
    expect(workspaceOverviewReader).toHaveBeenCalledTimes(1);
    const [input, context] = workspaceOverviewReader.mock.calls[0] as ReaderCall;
    expect(input.connectionIds).toBeUndefined();
    expect(context).toEqual({ sessionId: "sess-a2", workspaceKey: "ws-a2" });
  });

  it("A2-3b: explicit ids pass through verbatim in listed order", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => REFUSED_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    await dispatch.resolveRequest(
      workspaceRequest(
        { workspace: { connectionIds: ["conn-z", "conn-a", "conn-unknown"] } },
        { workspaceKey: "ws-a2" },
      ),
    );
    const [input] = workspaceOverviewReader.mock.calls[0] as ReaderCall;
    expect(input.connectionIds).toEqual(["conn-z", "conn-a", "conn-unknown"]);
  });

  it("A2-3c: an empty no-id aggregate is S2's truth — not_connected, never an empty workspace", async () => {
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader: async () => EMPTY_WIRE });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(outcome).toEqual(notConnected);
  });

  it("A2-3d: explicit ids answer the wire even when every row is a typed refusal — the refused rows are the truth for the requested ids", async () => {
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader: async () => REFUSED_WIRE });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: { connectionIds: ["conn-unknown"] } }, { workspaceKey: "ws-a2" }),
    );
    expect(outcome.kind).toBe("dispatched");
    if (outcome.kind !== "dispatched") return;
    const data = outcome.body.data as Record<string, unknown>;
    expect(data.kind).toBe("overview");
    expect(data.workspace).toEqual(REFUSED_WIRE);
    // 调用方未请求的连接永不被列出（absence is not disclosure）。
    expect(data.connections).toEqual([]);
    expect("account" in data).toBe(false);
  });

  it("A2-3e: the three-code law outranks the workspace arm — not opted in never reaches the workspace reader", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({
      liveState: { pluginEnabled: true, financialWorkspace: false },
      workspaceOverviewReader,
    });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      kind: "dispatched",
      body: {
        ok: true,
        seq: 1,
        data: { kind: "refused", refusal: { code: "not_opted_in", message: expect.any(String) } },
      },
    });
  });

  it("A2-3f: a disabled-revocation binding answers financial_mode_disabled without consulting the workspace reader (§10.2(2)/D5.6)", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
      { instanceBinding: "disabled_revocation" },
    );
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      kind: "dispatched",
      body: {
        ok: true,
        seq: 1,
        data: {
          kind: "refused",
          refusal: { code: "financial_mode_disabled", message: expect.any(String) },
        },
      },
    });
  });

  it("A2-3g: without a live state read (reader-absent default) the workspace reader is never consulted — and a workspace request is never answered by the v1 list path", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    // v1 概览 reader 在位（会答清单）—— workspace 请求仍不得落入 v1 路径被另一视图顶替。
    const dispatch = dispatchWith({ workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual(notConnected);
  });

  it("A2-3h: no resolved workspace (disable-revocation arm / unresolvable scope) → the workspace reader is never consulted and no data path opens", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(workspaceRequest({ workspace: {} }));
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual(notConnected);
  });

  it("A2-3i: no workspace reader wired (headless CLI / bridge absent) → the honest fail-closed default not_connected", async () => {
    const dispatch = dispatchWith({ liveState: OPTED_IN });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(outcome).toEqual(notConnected);
  });

  it("A2-3j: a throwing workspace reader is an internal_error bridge failure (no detail leaked; §6.3)", async () => {
    const dispatch = dispatchWith({
      liveState: OPTED_IN,
      workspaceOverviewReader: async () => {
        throw new Error("host-side secret detail sk_live_do_not_leak");
      },
    });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-a2" }),
    );
    expect(outcome).toEqual({ kind: "refused", code: "internal_error", retryable: false });
    expect(JSON.stringify(outcome)).not.toContain("sk_live_do_not_leak");
  });

  it("A2-3k: the params law holds at the dispatch boundary — every violation is request_invalid and the workspace reader is never consulted", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    for (const params of [
      { connectionId: "conn-a", workspace: {} },
      { workspace: { connectionIds: ["conn-a", "conn-a"] } },
      { workspace: { connectionIds: Array.from({ length: 33 }, (_, index) => `conn-${index}`) } },
      { workspace: { connectionIds: [""] } },
      { workspace: { principalId: "p-1" } },
      { workspace: { workspaceKey: "ws-other" } },
      { workspace: {}, workspaceKey: "ws-other" },
    ]) {
      const outcome = await dispatch.resolveRequest(
        workspaceRequest(params, { workspaceKey: "ws-a2" }),
      );
      expect(outcome, JSON.stringify(params)).toEqual({
        kind: "refused",
        code: "request_invalid",
        retryable: false,
      });
    }
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
  });

  it("A2-3l: v1 is unchanged — without the workspace key the v1 shape holds and the workspace reader is never consulted", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(
      workspaceRequest({}, { workspaceKey: "ws-a2" }),
    );
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      kind: "dispatched",
      body: { ok: true, seq: 1, data: { kind: "overview", connections: V1_CONNECTIONS } },
    });
  });

  it("A2-3m: the reader receives the host-resolved workspace of the request context — a params-supplied workspace can never reach it", async () => {
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>(async () => WORKSPACE_WIRE);
    const dispatch = dispatchWith({ liveState: OPTED_IN, workspaceOverviewReader });
    await dispatch.resolveRequest(
      workspaceRequest({ workspace: {} }, { workspaceKey: "ws-host-resolved", sessionId: "sess-host" }),
    );
    const [, context] = workspaceOverviewReader.mock.calls[0] as ReaderCall;
    expect(context).toEqual({ sessionId: "sess-host", workspaceKey: "ws-host-resolved" });
  });
});

// ---------------------------------------------------------------------------
// A2-4 —— reader 桥的 workspace_overview op（法则 1–7 原样）
// ---------------------------------------------------------------------------

describe("P8 wave A2 — the workspace_overview reader-bridge op (law level)", () => {
  it("A2-4a: the request set admits workspace_overview only with a host-resolved scope; malformed variants fail the strict schema", () => {
    const base = {
      kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
      callId: "call-1",
      op: "workspace_overview",
      sessionId: "sess-a2",
      resolvedScope: SCOPE,
    };
    expect(payswapReaderBridgeRequestSchema.safeParse(base).success).toBe(true);
    expect(
      payswapReaderBridgeRequestSchema.safeParse({ ...base, connectionIds: ["conn-a", "conn-b"] })
        .success,
    ).toBe(true);
    for (const malformed of [
      { ...base, resolvedScope: undefined },
      { ...base, sessionId: undefined },
      { ...base, connectionIds: ["conn-a", "conn-a"] },
      { ...base, connectionIds: [""] },
      { ...base, connectionIds: [] },
      { ...base, connectionIds: Array.from({ length: 33 }, (_, index) => `conn-${index}`) },
      { ...base, principalId: "p-1" },
    ]) {
      expect(
        payswapReaderBridgeRequestSchema.safeParse(malformed).success,
        JSON.stringify(malformed),
      ).toBe(false);
    }
  });

  it("A2-4b: the per-op value law is the workspace overview wire schema, and the op carries its own bounded budget", () => {
    expect(payswapReaderBridgeValueSchemaFor("workspace_overview")).toBe(payswapWorkspaceOverviewSchema);
    expect(PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS,
    );
  });

  it("A2-4c: a wired face receives the ids, the hint and the resolved scope, and its wire is answered verbatim", async () => {
    const { server, client } = createTappedPairedPorts();
    const serverHandle = servePayswapReaderBridge({
      port: server,
      accountOverviewReader: async () => [],
      accountDetailReader: async () => {
        throw new Error("the detail face is never consulted by the workspace op");
      },
      workspaceOverviewReader: async (input, context) => {
        expect(input).toEqual({ connectionIds: ["conn-a"] });
        expect(context).toEqual({ sessionId: "sess-a2", resolvedScope: SCOPE });
        return WORKSPACE_WIRE;
      },
    });
    const stub = createPayswapReaderBridgeClient({ port: client, mintCallId: () => "call-1" });
    try {
      await expect(stub.workspaceOverview(["conn-a"], "sess-a2", SCOPE)).resolves.toEqual(
        WORKSPACE_WIRE,
      );
    } finally {
      stub.dispose();
      serverHandle.stop();
    }
  });

  it("A2-4d: an unwired face is an honest reader_error (a configuration fact, never a disguised timeout)", async () => {
    const { server, client } = createTappedPairedPorts();
    const serverHandle = servePayswapReaderBridge({
      port: server,
      accountOverviewReader: async () => [],
      accountDetailReader: async () => {
        throw new Error("never");
      },
    });
    const stub = createPayswapReaderBridgeClient({
      port: client,
      mintCallId: () => "call-1",
      timeoutMs: 2_000,
    });
    try {
      await expect(stub.workspaceOverview(undefined, "sess-a2", SCOPE)).rejects.toMatchObject({
        code: "reader_error",
        message: expect.stringContaining("not wired"),
      });
    } finally {
      stub.dispose();
      serverHandle.stop();
    }
  });

  it("A2-4e: a throwing face is a reader_error; a malformed value becomes a reader_error and its body is never posted", async () => {
    // 抛出臂。
    const throwing = createTappedPairedPorts();
    const throwingServer = servePayswapReaderBridge({
      port: throwing.server,
      accountOverviewReader: async () => [],
      accountDetailReader: async () => {
        throw new Error("never");
      },
      workspaceOverviewReader: async () => {
        throw new Error("the supervised account runtime failed");
      },
    });
    const throwingStub = createPayswapReaderBridgeClient({
      port: throwing.client,
      mintCallId: () => "call-throw",
      timeoutMs: 2_000,
    });
    await expect(throwingStub.workspaceOverview(undefined, "sess-a2", SCOPE)).rejects.toMatchObject({
      code: "reader_error",
    });
    throwingStub.dispose();
    throwingServer.stop();

    // 畸形值臂。
    const malformed = createTappedPairedPorts();
    const malformedServer = servePayswapReaderBridge({
      port: malformed.server,
      accountOverviewReader: async () => [],
      accountDetailReader: async () => {
        throw new Error("never");
      },
      workspaceOverviewReader: async () =>
        ({
          schemaVersion: 1,
          generatedAt: "2026-12-04T15:20:00.000Z",
          rows: [{ outcome: "bogus-row-outcome" }],
        }) as never,
    });
    const malformedStub = createPayswapReaderBridgeClient({
      port: malformed.client,
      mintCallId: () => "call-malformed",
      timeoutMs: 2_000,
    });
    await expect(malformedStub.workspaceOverview(undefined, "sess-a2", SCOPE)).rejects.toMatchObject({
      code: "reader_error",
    });
    malformedStub.dispose();
    malformedServer.stop();

    // 端口上只有恰一条 reader_error 响应；畸形行本体永不上端口。
    expect(malformed.postedByServer).toHaveLength(1);
    expect(malformed.postedByServer[0]).toMatchObject({
      kind: RESPONSE_KIND,
      callId: "call-malformed",
      op: "workspace_overview",
      ok: false,
      code: "reader_error",
    });
    expect(JSON.stringify(malformed.postedByServer)).not.toContain("bogus-row-outcome");
  });

  it("A2-4f: the stub re-validates — a law-violating value from the far end is malformed_response (defence in depth)", async () => {
    const listeners: ListenerSets = { server: new Set(), client: new Set() };
    const serverPort = makePort(listeners, "server");
    const clientPort = makePort(listeners, "client");
    // 漂移/敌意的远端：对 workspace_overview 回一个信封合法但值不合法的 body。
    serverPort.subscribe((message) => {
      const request = message as { callId?: string; op?: string };
      if (request.op !== "workspace_overview") return;
      serverPort.post({
        kind: RESPONSE_KIND,
        callId: request.callId,
        op: "workspace_overview",
        ok: true,
        value: { schemaVersion: 99, generatedAt: "2026-12-04T15:20:00.000Z", rows: [] },
      });
    });
    const stub = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 2_000 });
    try {
      await expect(stub.workspaceOverview(undefined, "sess-a2", SCOPE)).rejects.toMatchObject({
        code: "malformed_response",
      });
    } finally {
      stub.dispose();
    }
  });

  it("A2-4g: the stub sends exactly the hint + resolved scope (+ ids when given), and the op's bounded deadline fires as an honest timeout", async () => {
    const posted: unknown[] = [];
    const silent: PayswapReaderBridgePort = {
      post: (message) => {
        posted.push(structuredClone(message));
      },
      subscribe: () => () => undefined,
    };
    const stub = createPayswapReaderBridgeClient({
      port: silent,
      mintCallId: () => "call-1",
      timeoutMs: 40,
    });
    try {
      await expect(stub.workspaceOverview(undefined, "sess-a2", SCOPE)).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringContaining("workspace_overview"),
      });
      await expect(stub.workspaceOverview(["conn-a"], "sess-a2", SCOPE)).rejects.toMatchObject({
        code: "timeout",
      });
    } finally {
      stub.dispose();
    }
    // 聚合模式：无 connectionIds 键（absent = 全部连接）。
    expect(posted[0]).toEqual({
      kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
      callId: "call-1",
      op: "workspace_overview",
      sessionId: "sess-a2",
      resolvedScope: SCOPE,
    });
    // 显式模式：connectionIds 逐字。
    expect(posted[1]).toEqual({
      kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
      callId: "call-1",
      op: "workspace_overview",
      sessionId: "sess-a2",
      resolvedScope: SCOPE,
      connectionIds: ["conn-a"],
    });
  });
});

// ---------------------------------------------------------------------------
// A2-5 —— 转发链（coordinator → boot → server → dispatch + 协议入口绑定；全平台）
//
// 2026-11-18 live 缺陷教训（payswapReaderBridgeCallSite / W9 同款纪律）：类型面在场
// 不等于运行面在场 —— seam 曾在 options 面声明却在某一跳被静默丢弃。A2-5 逐跳钉住。
// ---------------------------------------------------------------------------

const activeCoordinators: PayswapBrokerCoordinator[] = [];

afterEach(async () => {
  await Promise.allSettled(activeCoordinators.splice(0).map((coordinator) => coordinator.close()));
});

function officialPayswapServerConfig(): McpServerConfig {
  return {
    type: "stdio",
    command: process.execPath,
    args: ["/opt/zcode/zcode.cjs", "__zcode-plugin-host", "/cache/payswap/dist/server.mjs"],
    env: {
      ZCODE_PLUGIN_ID: "payswap@zcode-plugins-official",
      PAYSWAP_FINANCIAL_WORKSPACE: "true",
      ELECTRON_RUN_AS_NODE: "1",
    },
    isolation: "workspace",
    source: { kind: "builtin" },
  } as McpServerConfig;
}

function makeSurfaces() {
  const pluginServers: Record<string, McpServerConfig> = {
    "plugin:payswap:gateway": officialPayswapServerConfig(),
  };
  return { pluginServers, configuredServers: { ...pluginServers } };
}

const testsDir = dirname(fileURLToPath(import.meta.url));
const brokerSrc = join(testsDir, "..", "src", "payswap-broker");

/** AST：某源文件里 `callee(...)` 首个调用点的首个对象字面量实参的属性名集合。 */
function objectArgPropertyNames(sourcePath: string, callee: string): string[] {
  const text = readFileSync(sourcePath, "utf8");
  const sourceFile = ts.createSourceFile(sourcePath, text, ts.ScriptTarget.Latest, true);
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(sourceFile) === callee &&
      found === undefined
    ) {
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  const optionsArg = found?.arguments[0];
  if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) return [];
  return optionsArg.properties.map((prop) => prop.name?.getText(sourceFile) ?? "");
}

/** AST：协议入口里 bridge-client 条件 spread 内某个 seam 属性的初始化式源码。 */
function entrypointFaceInitializer(name: string): string | undefined {
  const entrypointPath = join(testsDir, "..", "src", "zcode-protocol-entrypoint.ts");
  const text = readFileSync(entrypointPath, "utf8");
  const sourceFile = ts.createSourceFile(entrypointPath, text, ts.ScriptTarget.Latest, true);
  let call: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(sourceFile) === "createPayswapBrokerCoordinator" &&
      call === undefined
    ) {
      call = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  const optionsArg = call?.arguments[0];
  if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) return undefined;
  const unwrap = (node: ts.Expression): ts.Expression => {
    let current = node;
    while (ts.isParenthesizedExpression(current)) current = current.expression;
    return current;
  };
  for (const prop of optionsArg.properties) {
    if (!ts.isSpreadAssignment(prop)) continue;
    if (!prop.getText(sourceFile).includes("activePayswapReaderBridgeClient")) continue;
    const inner = unwrap(prop.expression);
    if (!ts.isConditionalExpression(inner)) continue;
    if (!ts.isObjectLiteralExpression(inner.whenTrue)) continue;
    for (const face of inner.whenTrue.properties) {
      if (ts.isPropertyAssignment(face) && face.name.getText(sourceFile) === name) {
        return face.initializer.getText(sourceFile).replace(/\r\n/g, "\n");
      }
    }
  }
  return undefined;
}

describe("P8 wave A2 — the workspace seam rides every hop of the forwarding chain (all platforms, pure + source law)", () => {
  it("A2-5a: the coordinator forwards workspaceOverviewReader to the boot options by reference (conditional-spread discipline)", async () => {
    const bootCalls: PayswapBrokerBootOptions[] = [];
    const workspaceOverviewReader: PayswapWorkspaceOverviewReader = async () => WORKSPACE_WIRE;
    const coordinator = createPayswapBrokerCoordinator({
      liveStateReader: () => OPTED_IN,
      workspaceOverviewReader,
      boot: async (options) => {
        bootCalls.push(options);
        throw new Error("probe-stop");
      },
      onWiringError: () => {},
    });
    activeCoordinators.push(coordinator);
    // 受信名解析要求 configuredServers[name] === pluginServers[name] 同引用 —— 只构造一次。
    const surfaces = makeSurfaces();
    await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, {
      workspaceKey: "ws-test",
    });
    expect(bootCalls).toHaveLength(1);
    // 同引用转发（不是复制、不是包装）—— boot 同名透传进 server options。
    expect(bootCalls[0]?.workspaceOverviewReader).toBe(workspaceOverviewReader);
  });

  it("A2-5b: the seam absent on the coordinator stays absent on the boot options (exact-keys conditional spread)", async () => {
    const bootCalls: PayswapBrokerBootOptions[] = [];
    const coordinator = createPayswapBrokerCoordinator({
      liveStateReader: () => OPTED_IN,
      boot: async (options) => {
        bootCalls.push(options);
        throw new Error("probe-stop");
      },
      onWiringError: () => {},
    });
    activeCoordinators.push(coordinator);
    // 受信名解析要求 configuredServers[name] === pluginServers[name] 同引用 —— 只构造一次。
    const surfaces = makeSurfaces();
    await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, {
      workspaceKey: "ws-test",
    });
    expect(bootCalls).toHaveLength(1);
    expect("workspaceOverviewReader" in (bootCalls[0] as object)).toBe(false);
  });

  it("A2-5c: the boot → server and server → dispatch hops both forward workspaceOverviewReader (source law)", () => {
    expect(
      objectArgPropertyNames(join(brokerSrc, "boot.ts"), "createPayswapBrokerServer"),
    ).toContain("workspaceOverviewReader");
    expect(
      objectArgPropertyNames(join(brokerSrc, "server.ts"), "createPayswapBrokerDispatch"),
    ).toContain("workspaceOverviewReader");
  });

  it("A2-5d: the protocol entrypoint binds the seam inside the bridge-client conditional, delegates to client.workspaceOverview, never sends a bridge request without a resolved scope, and builds the scope from the host-minted principal", () => {
    const text = entrypointFaceInitializer("workspaceOverviewReader");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("context.workspaceKey === undefined");
    expect(text).toContain("Promise.reject(");
    expect(text).toContain("activePayswapReaderBridgeClient.workspaceOverview(");
    expect(text).toContain("input.connectionIds");
    expect(text).toContain("context.sessionId");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(text).toContain("workspaceKey: context.workspaceKey");
  });

  it("A2-5e: the host-minted local principal has exactly one source of truth — shared — and the broker path re-exports it unchanged", async () => {
    const shared = await import("@zcode/shared/payswap");
    const broker = await import("../src/payswap-broker/index.js");
    expect(shared.PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID).toBe("payswap:principal:local-operator");
    expect(broker.PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID).toBe(shared.PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID);
  });
});
