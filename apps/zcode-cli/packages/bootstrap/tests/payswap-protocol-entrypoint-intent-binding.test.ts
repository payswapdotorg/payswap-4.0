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
