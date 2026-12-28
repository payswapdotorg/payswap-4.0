/**
 * PaySwap P8.3 —— “Did booking AC-42 get paid?” 的 broker 半法则证明（shared CONTRACT
 * 「P8.3 · The wire law of a read」）：params 输入法则 + broker dispatch 的 lookup 臂
 *（闭集 op `get_account_overview` 的 additive 第三视图）+ 转发链逐跳。
 *
 * 被测法则（normative）：
 * 1. **闭集不扩（N21）**：查支付骑在既有闭集 op 上 —— 是臂不是 op；params v3 = v1 / A2 键
 *    不动 + additive 可选键 `lookup`；三视图互斥。
 * 2. **输入法则（单一事实源 `payswapAdapterLookupInputSchema`）**：lookup 恰三键
 *   （providerId + paymentReference + 可选 connectionId）；模型永不在 params 里选择操作 /
 *    profile / 字段 / 目的地，也永不命名 principal / workspace / scope。
 * 3. **三码法则优先**：lookup reader 只在 live 状态实读为 enabled + opted-in 且有 §8 解析
 *    outcome 时被咨询；否则永不被咨询。
 * 4. **响应形状（`payswapAdapterLookupData`）**：read → `{kind:"lookup", adapter,
 *    connectionId, operation, profile, fields}`；reader 的 refused → `{kind:"refused",
 *    refusal:{code, message}}`（查支付拒绝码闭集 + 每码一句真话；操作者细节永不上 wire）
 *    —— 永不是三码、永不 internal_error。
 * 5. **视图不被顶替**：lookup 请求永不落入 v1 清单路径或 workspace 臂；`lookup` 缺席时
 *    既有两视图逐字不变、lookup reader 永不被咨询。
 * 6. **转发链逐跳在场**（2026-11-18 live 缺陷教训 —— W9 同款纪律）：coordinator → boot →
 *    server → dispatch 同名转发；协议入口在 bridge-client 条件内绑定、无 scope 不发桥请求。
 *
 * 桥 op（`adapter_lookup`）自身的法则住 `payswap-account-reader-bridge.test.ts`；桌面 face
 * 的属主门与生产装配住 `packages/desktop/test/payswap-p8-installed-lookup-journey.test.ts`。
 *
 * 套件形状：法则级 —— 纯 dispatch 表（无 broker，全平台运行）+ 源码法则（AST），无 Electron、
 * 无 MessagePort、无 socket。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@zcode/contracts";
import {
  PAYSWAP_BROKER_OPS,
  PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES,
  PAYSWAP_OPERATION_PARAMS_SCHEMAS,
  payswapAccountOverviewParamsSchema,
  type PayswapAdapterLookupInput,
  type PayswapAdapterLookupValue,
  type PayswapConnectionStatusProjection,
} from "@zcode/shared/payswap";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapBrokerCoordinator,
  createPayswapBrokerDispatch,
  type PayswapAdapterLookupReader,
  type PayswapBrokerBootOptions,
  type PayswapBrokerCoordinator,
  type PayswapBrokerLiveState,
  type PayswapWorkspaceOverviewReader,
} from "../src/payswap-broker/index.js";

// ---------------------------------------------------------------------------
// fixtures（形状过 shared wire 法则 —— 值过 schema 即 fixtures 合法）
// ---------------------------------------------------------------------------

const PROVIDER = "example-labs.example-pay";
const LOOKUP: PayswapAdapterLookupInput = { providerId: PROVIDER, paymentReference: "AC-42" };

const READ: PayswapAdapterLookupValue = {
  kind: "read",
  adapter: { providerId: PROVIDER, version: "1.0.0", revision: 1, policyDigest: "a".repeat(64), simulated: true },
  connectionId: "conn-adapter-1",
  operation: "payment_objects.read",
  profile: "payment-lookup-v1",
  fields: { reference: "AC-42", status: "settled", amountMinor: "50000", currency: "GHS" },
};

const OPERATOR_DETAIL = "operator-only detail that never rides the wire";

function refusal(code: "extension_paused" | "extension_removed" | "account_not_connected"): PayswapAdapterLookupValue {
  return { kind: "refused", code, detail: OPERATOR_DETAIL };
}

function projection(connectionId: string, status: "connected" | "expired" | "revoked"): PayswapConnectionStatusProjection {
  return {
    connectionId,
    providerId: "stripe",
    mode: "test",
    displayName: `Stripe ${connectionId} (test)`,
    status,
  };
}

const V1_CONNECTIONS = [projection("conn-a", "connected"), projection("conn-b", "expired")];
const OPTED_IN: PayswapBrokerLiveState = { pluginEnabled: true, financialWorkspace: true };

const businessRefusal = (code: "not_opted_in" | "not_connected" | "financial_mode_disabled") => ({
  kind: "dispatched" as const,
  body: { ok: true as const, seq: 1, data: { kind: "refused", refusal: { code, message: expect.any(String) } } },
});
const notConnected = businessRefusal("not_connected");

// ---------------------------------------------------------------------------
// L1 —— params 输入法则 + 闭集不扩（纯 schema，全平台）
// ---------------------------------------------------------------------------

describe("P8.3 — the account-overview params law for the lookup view (shared single source of truth)", () => {
  it("L1a: the closed op table — the lookup is an arm of get_account_overview, never its own op (N21)", () => {
    expect(PAYSWAP_BROKER_OPS).toHaveLength(8);
    expect(PAYSWAP_OPERATION_PARAMS_SCHEMAS.get_account_overview).toBe(payswapAccountOverviewParamsSchema);
  });

  it("L1b: the v1 and A2 keys stay valid, and the additive lookup key parses with and without an account", () => {
    expect(payswapAccountOverviewParamsSchema.parse({})).toEqual({});
    expect(payswapAccountOverviewParamsSchema.parse({ connectionId: "conn-a" })).toEqual({ connectionId: "conn-a" });
    expect(payswapAccountOverviewParamsSchema.parse({ workspace: {} })).toEqual({ workspace: {} });
    expect(payswapAccountOverviewParamsSchema.parse({ lookup: LOOKUP })).toEqual({ lookup: LOOKUP });
    expect(payswapAccountOverviewParamsSchema.parse({ lookup: { ...LOOKUP, connectionId: "conn-adapter-1" } })).toEqual({
      lookup: { ...LOOKUP, connectionId: "conn-adapter-1" },
    });
  });

  it("L1c: the three views are mutually exclusive — any two at once is request_invalid, never silently one of them", () => {
    for (const params of [
      { connectionId: "conn-a", workspace: {} },
      { connectionId: "conn-a", lookup: LOOKUP },
      { workspace: {}, lookup: LOOKUP },
      { connectionId: "conn-a", workspace: {}, lookup: LOOKUP },
    ]) {
      expect(payswapAccountOverviewParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(false);
    }
  });

  it("L1d: a lookup names a provider, a reference and an account, and nothing else — an operation, a profile or a field is not the model's to choose", () => {
    for (const params of [
      { lookup: { ...LOOKUP, operation: "payouts.read" } },
      { lookup: { ...LOOKUP, profile: "payment-lookup-v1" } },
      { lookup: { ...LOOKUP, fields: { paymentReference: "AC-42" } } },
      { lookup: { ...LOOKUP, destinations: ["Controlled test ledger"] } },
      { lookup: { providerId: PROVIDER } },
      { lookup: { providerId: PROVIDER, paymentReference: "" } },
      { lookup: { paymentReference: "AC-42" } },
      { lookup: { ...LOOKUP, connectionId: "" } },
    ]) {
      expect(payswapAccountOverviewParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(false);
    }
  });

  it("L1e: the model can never name its own access scope — principal / workspace / scope keys are unknown keys at either level", () => {
    for (const params of [
      { lookup: { ...LOOKUP, principalId: "p-1" } },
      { lookup: { ...LOOKUP, workspaceKey: "ws-1" } },
      { lookup: { ...LOOKUP, resolvedScope: { principalId: "p-1", workspaceKey: "ws-1" } } },
      { lookup: LOOKUP, workspaceKey: "ws-other" },
      { lookup: LOOKUP, principalId: "p-1" },
      { lookup: LOOKUP, sessionId: "sess-other" },
    ]) {
      expect(payswapAccountOverviewParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// L2 —— 纯 dispatch 的 lookup 臂（无 broker —— 全平台运行）
// ---------------------------------------------------------------------------

function dispatchWith(
  options: Partial<Parameters<typeof createPayswapBrokerDispatch>[0]> & {
    liveState?: PayswapBrokerLiveState;
  } = {},
) {
  const { liveState, ...dispatchOptions } = options;
  return createPayswapBrokerDispatch({
    ...(liveState === undefined ? {} : { liveStateReader: () => liveState }),
    // v1 清单 reader 在位（会答清单）—— lookup 请求仍不得落入 v1 路径被另一视图顶替。
    accountOverviewReader: () => V1_CONNECTIONS,
    ...dispatchOptions,
  });
}

function lookupRequest(
  params: unknown,
  overrides: { workspaceKey?: string; sessionId?: string } = {},
) {
  return {
    instanceId: "11111111-1111-4111-8111-111111111111",
    seq: 1,
    op: "get_account_overview" as const,
    params,
    sessionId: overrides.sessionId ?? "sess-p83",
    ...(overrides.workspaceKey === undefined ? {} : { workspaceKey: overrides.workspaceKey }),
  };
}

const lookupReader = () => vi.fn<PayswapAdapterLookupReader>(async () => READ);

describe("P8.3 — the lookup arm of get_account_overview (pure dispatch, all platforms)", () => {
  it("L2a: the opted-in live read consults the lookup reader with the host-resolved scope and answers {kind:lookup} with the release's fields", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(outcome).toEqual({
      kind: "dispatched",
      body: {
        ok: true,
        seq: 1,
        data: {
          kind: "lookup",
          adapter: READ.adapter,
          connectionId: READ.connectionId,
          operation: "payment_objects.read",
          profile: "payment-lookup-v1",
          fields: { reference: "AC-42", status: "settled", amountMinor: "50000", currency: "GHS" },
        },
      },
    });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]).toEqual([LOOKUP, { sessionId: "sess-p83", workspaceKey: "ws-p83" }]);
  });

  it("L2b: a named account passes through verbatim, and an unnamed one crosses without the key", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    const named = { providerId: PROVIDER, paymentReference: "AC-42", connectionId: "conn-adapter-2" };
    await dispatch.resolveRequest(lookupRequest({ lookup: named }, { workspaceKey: "ws-p83" }));
    await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(reader.mock.calls.map(([input]) => input)).toEqual([
      named,
      { providerId: PROVIDER, paymentReference: "AC-42" },
    ]);
  });

  it("L2c: a refusal from the reader is the arm's own typed refusal with its one true sentence — never a three-code answer, never an error", async () => {
    for (const code of ["extension_paused", "extension_removed", "account_not_connected"] as const) {
      const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: async () => refusal(code) });
      const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
      expect(outcome, code).toEqual({
        kind: "dispatched",
        body: {
          ok: true,
          seq: 1,
          data: { kind: "refused", refusal: { code, message: PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES[code] } },
        },
      });
      // 操作者细节永不上 wire；拒绝码恰是查支付词表里的那一个 —— 三码词表与之不相混
      //（`account_not_connected` 是查支付码，不是三码的 `not_connected`）。
      expect(JSON.stringify(outcome)).not.toContain(OPERATOR_DETAIL);
      expect(["not_opted_in", "not_connected", "financial_mode_disabled"]).not.toContain(code);
      expect(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES[code]).toMatch(/^[A-Z].+\.$/);
    }
  });

  it("L2d: the three-code law outranks the lookup arm — not opted in never reaches the lookup reader", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: { pluginEnabled: true, financialWorkspace: false }, adapterLookupReader: reader });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(reader).not.toHaveBeenCalled();
    expect(outcome).toEqual(businessRefusal("not_opted_in"));
  });

  it("L2e: a disabled-revocation binding answers financial_mode_disabled without consulting the lookup reader (§10.2(2)/D5.6)", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    const outcome = await dispatch.resolveRequest(
      lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }),
      { instanceBinding: "disabled_revocation" },
    );
    expect(reader).not.toHaveBeenCalled();
    expect(outcome).toEqual(businessRefusal("financial_mode_disabled"));
  });

  it("L2f: without a live state read (reader-absent default) the lookup reader is never consulted — and a lookup is never answered by another view", async () => {
    const reader = lookupReader();
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>();
    const dispatch = dispatchWith({ adapterLookupReader: reader, workspaceOverviewReader });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(reader).not.toHaveBeenCalled();
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
    expect(outcome).toEqual(notConnected);
  });

  it("L2g: no resolved workspace (disable-revocation arm / unresolvable scope) → the lookup reader is never consulted and no data path opens", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }));
    expect(reader).not.toHaveBeenCalled();
    expect(outcome).toEqual(notConnected);
  });

  it("L2h: no lookup reader wired (headless CLI / bridge absent) → the honest fail-closed default not_connected", async () => {
    const dispatch = dispatchWith({ liveState: OPTED_IN });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(outcome).toEqual(notConnected);
  });

  it("L2i: a throwing lookup reader is an internal_error bridge failure (no detail leaked; §6.3)", async () => {
    const dispatch = dispatchWith({
      liveState: OPTED_IN,
      adapterLookupReader: async () => {
        throw new Error("host-side secret detail sk_live_do_not_leak");
      },
    });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(outcome).toEqual({ kind: "refused", code: "internal_error", retryable: false });
    expect(JSON.stringify(outcome)).not.toContain("sk_live_do_not_leak");
  });

  it("L2j: the params law holds at the dispatch boundary — every violation is request_invalid and the lookup reader is never consulted", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    for (const params of [
      { connectionId: "conn-a", lookup: LOOKUP },
      { workspace: {}, lookup: LOOKUP },
      { lookup: { ...LOOKUP, operation: "payouts.read" } },
      { lookup: { ...LOOKUP, profile: "payment-lookup-v1" } },
      { lookup: { ...LOOKUP, workspaceKey: "ws-other" } },
      { lookup: { providerId: PROVIDER, paymentReference: "" } },
      { lookup: LOOKUP, workspaceKey: "ws-other" },
    ]) {
      const outcome = await dispatch.resolveRequest(lookupRequest(params, { workspaceKey: "ws-p83" }));
      expect(outcome, JSON.stringify(params)).toEqual({ kind: "refused", code: "request_invalid", retryable: false });
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it("L2k: a lookup is never answered by the v1 list or the workspace view, even with both of their readers present", async () => {
    const reader = lookupReader();
    const workspaceOverviewReader = vi.fn<PayswapWorkspaceOverviewReader>();
    const dispatch = dispatchWith({
      liveState: OPTED_IN,
      adapterLookupReader: async () => refusal("extension_paused"),
      workspaceOverviewReader,
    });
    const outcome = await dispatch.resolveRequest(lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-p83" }));
    expect(outcome).toEqual({
      kind: "dispatched",
      body: {
        ok: true,
        seq: 1,
        data: {
          kind: "refused",
          refusal: { code: "extension_paused", message: PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES.extension_paused },
        },
      },
    });
    expect(reader).not.toHaveBeenCalled();
    expect(workspaceOverviewReader).not.toHaveBeenCalled();
  });

  it("L2l: the other two views are unchanged — without the lookup key each holds its shape and the lookup reader is never consulted", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    const v1 = await dispatch.resolveRequest(lookupRequest({}, { workspaceKey: "ws-p83" }));
    expect(v1).toEqual({
      kind: "dispatched",
      body: { ok: true, seq: 1, data: { kind: "overview", connections: V1_CONNECTIONS } },
    });
    const byId = await dispatch.resolveRequest(lookupRequest({ connectionId: "conn-a" }, { workspaceKey: "ws-p83" }));
    expect(byId.kind).toBe("dispatched");
    expect(reader).not.toHaveBeenCalled();
  });

  it("L2m: the reader receives the host-resolved workspace of the request context — a params-supplied scope can never reach it", async () => {
    const reader = lookupReader();
    const dispatch = dispatchWith({ liveState: OPTED_IN, adapterLookupReader: reader });
    await dispatch.resolveRequest(
      lookupRequest({ lookup: LOOKUP }, { workspaceKey: "ws-host-resolved", sessionId: "sess-host" }),
    );
    expect(reader.mock.calls[0]).toEqual([LOOKUP, { sessionId: "sess-host", workspaceKey: "ws-host-resolved" }]);
  });
});

// ---------------------------------------------------------------------------
// L3 —— 转发链（coordinator → boot → server → dispatch + 协议入口绑定；全平台）
//
// 2026-11-18 live 缺陷教训（payswapReaderBridgeCallSite / W9 同款纪律）：类型面在场
// 不等于运行面在场 —— seam 曾在 options 面声明却在某一跳被静默丢弃。L3 逐跳钉住。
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

describe("P8.3 — the lookup seam rides every hop of the forwarding chain (all platforms, pure + source law)", () => {
  it("L3a: the coordinator forwards adapterLookupReader to the boot options by reference (conditional-spread discipline)", async () => {
    const bootCalls: PayswapBrokerBootOptions[] = [];
    const adapterLookupReader: PayswapAdapterLookupReader = async () => READ;
    const coordinator = createPayswapBrokerCoordinator({
      liveStateReader: () => OPTED_IN,
      adapterLookupReader,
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
    expect(bootCalls[0]?.adapterLookupReader).toBe(adapterLookupReader);
  });

  it("L3b: the seam absent on the coordinator stays absent on the boot options (exact-keys conditional spread)", async () => {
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
    const surfaces = makeSurfaces();
    await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, {
      workspaceKey: "ws-test",
    });
    expect(bootCalls).toHaveLength(1);
    expect("adapterLookupReader" in (bootCalls[0] as object)).toBe(false);
  });

  it("L3c: the boot → server and server → dispatch hops both forward adapterLookupReader (source law)", () => {
    expect(objectArgPropertyNames(join(brokerSrc, "boot.ts"), "createPayswapBrokerServer")).toContain(
      "adapterLookupReader",
    );
    expect(objectArgPropertyNames(join(brokerSrc, "server.ts"), "createPayswapBrokerDispatch")).toContain(
      "adapterLookupReader",
    );
  });

  it("L3d: the protocol entrypoint binds the seam inside the bridge-client conditional, delegates to client.adapterLookup, never sends a bridge request without a resolved scope, and builds the scope from the host-minted principal", () => {
    const text = entrypointFaceInitializer("adapterLookupReader");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("context.workspaceKey === undefined");
    expect(text).toContain("Promise.reject(");
    expect(text).toContain("activePayswapReaderBridgeClient.adapterLookup(input, context.sessionId");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(text).toContain("workspaceKey: context.workspaceKey");
  });
});
