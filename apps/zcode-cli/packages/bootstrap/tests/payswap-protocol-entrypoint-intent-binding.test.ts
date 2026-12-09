/**
 * PaySwap P5 wave A2 —— 协议入口意图双缝绑定的**调用点结构法则**（spec RED
 * 矩阵 W8；shared CONTRACT「P5 wave A」bridge-client 双缝 + broker CONTRACT
 * 「P5 wave A 落地」）。
 *
 * 被测法则（zcode-protocol-entrypoint.ts，P5 wave A2 段）：bridge env 标记
 * `ZCODE_PAYSWAP_READER_BRIDGE` 在活且桥 client 在位 → 协调器 options 的
 * 条件 spread 携带意图双缝 —— `intentCompiler` / `intentEligibilityReader`
 * 绑定到 `client.compileIntent(draft, context.sessionId)` /
 * `client.checkIntentEligibility(intentId, context.sessionId)`（sessionId 是
 * §8 已解析 hint 的透传）；标记缺席 → 双缝不绑定 = 既有 fail-closed 缺省。
 *
 * 2026-11-18 live 缺陷教训（payswapReaderBridgeCallSite.test.ts 同款纪律）：
 * 类型面在场不等于运行面在场（字段曾被写进错误的实参对象而被静默丢弃）。
 * 本 battery 用 TypeScript AST 钉住**调用点结构**：双缝必须落在
 * createPayswapBrokerCoordinator 的条件 spread（activePayswapReaderBridgeClient
 * 真值守卫）内，且委托形状恰为 client 的双意图方法 + context.sessionId。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const testsDir = dirname(fileURLToPath(import.meta.url));
const entrypointPath = join(testsDir, "..", "src", "zcode-protocol-entrypoint.ts");
const source = readFileSync(entrypointPath, "utf8");
const sourceFile = ts.createSourceFile(entrypointPath, source, ts.ScriptTarget.Latest, true);

function findCoordinatorCall(): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "createPayswapBrokerCoordinator") {
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

/** 条件 spread 元素：`...(activePayswapReaderBridgeClient ? { ...faces } : {})`。 */
function findBridgeConditionalSpread(): ts.SpreadElement | undefined {
  const call = findCoordinatorCall();
  if (!call) return undefined;
  const optionsArg = call.arguments[0];
  if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) return undefined;
  for (const prop of optionsArg.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const text = prop.getText(sourceFile);
      if (text.includes("activePayswapReaderBridgeClient")) return prop;
    }
  }
  return undefined;
}

/**
 * 条件表达式在源里可带括号 —— TS AST 保留为 ParenthesizedExpression
 * （实测 2026-11-29 testfix 3：入口文件的条件 spread 写作
 * `...(guard ? {...} : {})`，isConditionalExpression 对括号节点答 false），
 * 结构断言前逐层剥开。
 */
function unwrapParen(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function faceInitializer(name: string): string | undefined {
  const spread = findBridgeConditionalSpread();
  if (!spread) return undefined;
  const inner: ts.Expression = unwrapParen((spread as ts.SpreadAssignment).expression);
  if (!inner || !ts.isConditionalExpression(inner)) return undefined;
  const whenTrue = inner.whenTrue;
  if (!ts.isObjectLiteralExpression(whenTrue)) return undefined;
  for (const prop of whenTrue.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText(sourceFile) === name) {
      return prop.initializer.getText(sourceFile).replace(/\r\n/g, "\n");
    }
  }
  return undefined;
}

describe("protocol entrypoint intent-seam binding call-site contract (P5 wave A2, source law)", () => {
  const call = findCoordinatorCall();
  const spread = findBridgeConditionalSpread();

  it("the createPayswapBrokerCoordinator call site exists with an options object literal", () => {
    expect(call).toBeDefined();
    expect(call?.arguments.length).toBeGreaterThanOrEqual(1);
    expect(ts.isObjectLiteralExpression(call!.arguments[0])).toBe(true);
  });

  it("the bridge-client conditional spread exists and keeps the fail-closed empty else branch", () => {
    expect(spread).toBeDefined();
    if (!spread) return;
    const text = spread.getText(sourceFile).replace(/\r\n/g, "\n");
    expect(text).toContain("activePayswapReaderBridgeClient");
    const inner: ts.Expression = unwrapParen((spread as ts.SpreadAssignment).expression);
    expect(ts.isConditionalExpression(inner)).toBe(true);
    if (ts.isConditionalExpression(inner)) {
      expect(ts.isObjectLiteralExpression(inner.whenFalse)).toBe(true);
      expect(inner.whenFalse.getText(sourceFile).replace(/\r\n/g, "\n").trim()).toBe("{}");
    }
  });

  it("the conditional spread binds the intentCompiler seam to client.compileIntent with the sessionId hint", () => {
    const text = faceInitializer("intentCompiler");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("activePayswapReaderBridgeClient.compileIntent(");
    expect(text).toContain("context.sessionId");
  });

  it("the conditional spread binds the intentEligibilityReader seam to client.checkIntentEligibility with the sessionId hint", () => {
    const text = faceInitializer("intentEligibilityReader");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("activePayswapReaderBridgeClient.checkIntentEligibility(");
    expect(text).toContain("context.sessionId");
  });

  it("both intent seams live inside the same bridge-client conditional as the two account readers", () => {
    expect(spread).toBeDefined();
    if (!spread) return;
    const text = spread.getText(sourceFile).replace(/\r\n/g, "\n");
    expect(text).toContain("accountOverviewReader:");
    expect(text).toContain("accountDetailReader:");
    expect(text).toContain("intentCompiler:");
    expect(text).toContain("intentEligibilityReader:");
  });
});

// ---------------------------------------------------------------------------
// P5 wave W —— 入口 seam 的 resolvedScope 构造法则（shared CONTRACT「P5 wave F」
// 法则 A 的 agent host 半）：解析在 agent host 侧发生、结果跨桥。三个意图 seam
// 必须 (1) 从请求 context 的 §8 已解析 workspace outcome + host 铸造的本地主体
// 构造 resolvedScope（模型陈述永不是 principal）；(2) workspace outcome 缺席
// （disable 撤销臂等不可解析情形）→ 不发桥请求、直接答 intent_unknown /
// null（absence is not disclosure）；(3) routeDiscovery 同法绑定。
// -----------------------------------------------------------------------

describe("protocol entrypoint resolved-scope construction law (P5 wave W, source law)", () => {
  it("WW3 (RED at base: the compile seam sends no resolved scope) — the compile seam guards on the §8 workspace outcome, answers intent_unknown without a bridge call when absent, and constructs the host-resolved scope when present", () => {
    const text = faceInitializer("intentCompiler");
    expect(text).toBeDefined();
    if (!text) return;
    // workspace outcome 缺席 → 不发桥请求、直接答 typed intent_unknown。
    expect(text).toContain("context.workspaceKey");
    expect(text).toContain("payswapIntentUnknown()");
    // present → host 铸造的本地主体 + 已解析工作区键构造 resolvedScope 跨桥。
    expect(text).toContain("activePayswapReaderBridgeClient.compileIntent(");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(text).toContain("workspaceKey: context.workspaceKey");
  });

  it("WW3 — the eligibility seam carries the same resolved-scope law (absent → null; present → host principal + resolved workspace)", () => {
    const text = faceInitializer("intentEligibilityReader");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("context.workspaceKey");
    expect(text).toContain("activePayswapReaderBridgeClient.checkIntentEligibility(");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(text).toContain("workspaceKey: context.workspaceKey");
  });

  it("WW3 (RED at base: discover_routes rides no resolved scope) — the routeDiscovery seam carries the same resolved-scope law", () => {
    const text = faceInitializer("routeDiscovery");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("activePayswapReaderBridgeClient.discoverRoutes(");
    expect(text).toContain("context.workspaceKey");
    expect(text).toContain("payswapIntentUnknown()");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(text).toContain("workspaceKey: context.workspaceKey");
  });

  it("WW4 (pin at GREEN; RED at base) — the entrypoint imports the host-minted local principal constant and payswapIntentUnknown from the broker module", () => {
    expect(source).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");
    expect(source).toContain("payswapIntentUnknown");
  });

  it("P6 wave 3A — the opportunityDiscovery seam carries the exact resolved-scope law and surfaces additively through broker discover_routes without expanding the closed 6-op set", async () => {
    const text = faceInitializer("opportunityDiscovery");
    expect(text).toBeDefined();
    if (!text) return;
    expect(text).toContain("activePayswapReaderBridgeClient.discoverOpportunities(");
    expect(text).toContain("context.workspaceKey");
    expect(text).toContain("payswapIntentUnknown()");
    expect(text).toContain("PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID");

    const { createPayswapBrokerDispatch } = await import("../src/payswap-broker/dispatch.js");
    const { PAYSWAP_BROKER_OPS } = await import("@zcode/shared/payswap");
    // 版本化闭集扩展（2026-12-08 七 submit_provider_write；2026-12-09 八
    // get_control_surface —— P8 wave I-b 立法）。
expect(PAYSWAP_BROKER_OPS).toHaveLength(8);
expect(PAYSWAP_BROKER_OPS).toContain("submit_provider_write");
expect(PAYSWAP_BROKER_OPS).toContain("get_control_surface");

    const dispatch = createPayswapBrokerDispatch({
      liveStateReader: () => ({ pluginEnabled: true, financialWorkspace: true }),
      routeDiscovery: async () => ({
        kind: "routes",
        candidates: [{ routeId: "direct:abc" }],
        evaluation: { verdicts: [] },
      }),
      opportunityDiscovery: async (intentId) => ({
        kind: "opportunities",
        primaryIntentId: intentId,
        consideredIntentIds: [intentId],
        opportunities: [],
      }),
    });
    const res = await dispatch.resolveRequest({
      op: "discover_routes",
      seq: 1,
      sessionId: "sess-p6",
      workspaceKey: "ws-p6",
      params: { intentId: "intent-p6-1" },
    });
    expect(res.kind).toBe("dispatched");
    if (res.kind !== "dispatched") return;
    expect(res.body.data).toMatchObject({
      kind: "routes",
      candidates: [{ routeId: "direct:abc" }],
      opportunities: {
        kind: "opportunities",
        primaryIntentId: "intent-p6-1",
        consideredIntentIds: ["intent-p6-1"],
        opportunities: [],
      },
    });
  });
});
