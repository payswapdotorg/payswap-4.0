/**
 * PaySwap P8 wave J **J-FIX-20**（handoff 2026-12-17 §1 —— 授权/执行状态双缝的
 * **生产转发链修复**）：J-FIX-19 的两个新 op（request_authorization /
 * get_execution_status）在入口（zcode-protocol-entrypoint）、boot、dispatch 三处
 * 已接线，但协调器 → boot 与 server → dispatch 的两次中转把双缝丢在半路 ——
 * 生产链恒答 not_connected（TL1 焦点重放实证：直接调 dispatch 的测试 handler 答
 * proposal_issued/execution_status，同 handler 走生产链答 not_connected）。
 *
 * 本电池钉住三层（删除任一转发即红 —— W9 同款漏转发不再发生）：
 *
 * 1. **纯 dispatch 臂（全平台）**：双缝在场 + 三码门通过 + workspaceKey 在场 →
 *    executor/reader 被咨询且值原样回流；seam 缺席 = not_connected（诚实
 *    fail-closed）；workspaceKey 缺席 = seam 永不被咨询（皮带扣与入口面同门）。
 * 2. **转发点结构法则（全平台，源码法则）**：spawn-wiring 的 `ensureBooted()` boot
 *    调用携带两个条件展开（`options.requestAuthorizationExecutor` /
 *    `options.executionStatusReader` —— 与 providerWriteExecutor 同款纪律）；
 *    server 构造 dispatch 时同名透传两缝。2026-11-18 live 缺陷教训
 *    （payswap-protocol-entrypoint-intent-binding 同款纪律）：类型面在场不等于
 *    运行面在场 —— 字段曾被写进错误的实参对象而被静默丢弃。
 * 3. **协调器链臂（Linux —— P1.3 纪律，spawn-wiring 电池同款实弹子进程）**：
 *    真实协调器携带测试双缝 → 真实 boot/server/dispatch → 子进程 wire 请求 →
 *    签名响应携带 executor/reader 的值；无双缝的协调器 → not_connected（对照臂）。
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@zcode/contracts";
import {
  readPayswapBrokerCredentialTupleFromEnv,
  verifyResponseEnvelope,
} from "@zcode/shared/payswap";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPayswapBrokerCoordinator,
  createPayswapBrokerDispatch,
  type PayswapBrokerCoordinator,
  type PayswapBrokerHandle,
} from "../src/payswap-broker/index.js";

// ---------------------------------------------------------------------------
// 纯 dispatch 臂（全平台）
// ---------------------------------------------------------------------------

const optedIn = () => ({ pluginEnabled: true, financialWorkspace: true });

describe("J-FIX-20 — the two J-FIX-19 seams flow through createPayswapBrokerDispatch (pure, all platforms)", () => {
  it("request_authorization consults the executor and returns its wire value when the three-code gate passes", async () => {
    const observed: Array<{ intentId: string; context: { sessionId: string; workspaceKey?: string } }> = [];
    const dispatch = createPayswapBrokerDispatch({
      liveStateReader: optedIn,
      requestAuthorizationExecutor: async (intentId, context) => {
        observed.push({ intentId, context });
        return {
          kind: "proposal_issued",
          proposalId: "apv-seam",
          intentId,
          operationKey: "op-key-seam",
          digest: "digest-seam",
          amount: { value: "25.00", currency: "USD" },
          purpose: "business_payment",
          provider: "stripe",
          environment: "sandbox",
        };
      },
    });
    const result = await dispatch.resolveRequest({
      instanceId: randomUUID(),
      seq: 1,
      op: "request_authorization",
      params: { intentId: "intent-seam" },
      sessionId: "sess-seam",
      workspaceKey: "ws-seam",
    });
    expect(result.kind).toBe("dispatched");
    if (result.kind !== "dispatched") return;
    expect(result.body.ok).toBe(true);
    expect(observed).toEqual([
      { intentId: "intent-seam", context: { sessionId: "sess-seam", workspaceKey: "ws-seam" } },
    ]);
    const data = result.body.data as { kind?: string; operationKey?: string };
    expect(data.kind).toBe("proposal_issued");
    expect(data.operationKey).toBe("op-key-seam");
  });

  it("get_execution_status consults the reader and returns its projection when the three-code gate passes", async () => {
    const observed: Array<{
      params: { executionId?: string; intentId?: string };
      context: { sessionId: string; workspaceKey?: string };
    }> = [];
    const dispatch = createPayswapBrokerDispatch({
      liveStateReader: optedIn,
      executionStatusReader: async (params, context) => {
        observed.push({ params, context });
        return {
          kind: "execution_status",
          items: [{ idempotencyKey: "op-key-seam", operationId: "op-seam", legId: "leg-seam", status: "settled" }],
        };
      },
    });
    const result = await dispatch.resolveRequest({
      instanceId: randomUUID(),
      seq: 1,
      op: "get_execution_status",
      params: { executionId: "op-seam", intentId: "intent-seam" },
      sessionId: "sess-seam",
      workspaceKey: "ws-seam",
    });
    expect(result.kind).toBe("dispatched");
    if (result.kind !== "dispatched") return;
    expect(result.body.ok).toBe(true);
    expect(observed).toEqual([
      {
        params: { executionId: "op-seam", intentId: "intent-seam" },
        context: { sessionId: "sess-seam", workspaceKey: "ws-seam" },
      },
    ]);
    const data = result.body.data as { kind?: string; items?: unknown[] };
    expect(data.kind).toBe("execution_status");
    expect(data.items).toHaveLength(1);
  });

  it("a request without a resolved workspaceKey never reaches the seams (belt-and-suspenders — same gate as the entrypoint guard)", async () => {
    let consulted = 0;
    const dispatch = createPayswapBrokerDispatch({
      liveStateReader: optedIn,
      requestAuthorizationExecutor: async () => {
        consulted += 1;
        return { kind: "proposal_issued" };
      },
      executionStatusReader: async () => {
        consulted += 1;
        return { kind: "execution_status", items: [] };
      },
    });
    for (const op of ["request_authorization", "get_execution_status"] as const) {
      const result = await dispatch.resolveRequest({
        instanceId: randomUUID(),
        seq: 1,
        op,
        params: op === "request_authorization" ? { intentId: "intent-seam" } : { intentId: "intent-seam" },
        sessionId: "sess-seam",
        // workspaceKey 缺席 = disable 撤销臂等未解析情形 —— 双缝永不被咨询。
      });
      expect(result.kind, `op ${op} must dispatch`).toBe("dispatched");
      if (result.kind !== "dispatched") return;
      const data = result.body.data as { refusal?: { code?: string } };
      expect(data.refusal?.code).toBe("not_connected");
    }
    expect(consulted).toBe(0);
  });

  it("the fail-closed default is unchanged: without the seams both ops answer not_connected (J-FIX-19 law)", async () => {
    const dispatch = createPayswapBrokerDispatch({ liveStateReader: optedIn });
    for (const op of ["request_authorization", "get_execution_status"] as const) {
      const result = await dispatch.resolveRequest({
        instanceId: randomUUID(),
        seq: 1,
        op,
        params: { intentId: "intent-seam" },
        sessionId: "sess-seam",
        workspaceKey: "ws-seam",
      });
      expect(result.kind, `op ${op} must dispatch`).toBe("dispatched");
      if (result.kind !== "dispatched") return;
      const data = result.body.data as { refusal?: { code?: string } };
      expect(data.refusal?.code).toBe("not_connected");
    }
  });
});

// ---------------------------------------------------------------------------
// 转发点结构法则（全平台 —— 源码法则；删除任一转发即红）
// ---------------------------------------------------------------------------

describe("J-FIX-20 — the forwarding call sites carry both seams (source law, all platforms)", () => {
  const testsDir = dirname(fileURLToPath(import.meta.url));

  function sourceOf(relativePath: string): string {
    return readFileSync(join(testsDir, "..", "src", "payswap-broker", relativePath), "utf8");
  }

  /** 条件展开的精确形状（ensureBooted 的 boot 调用纪律 —— providerWriteExecutor 同款）。 */
  function conditionalSpreadOf(source: string, seam: string): RegExp {
    return new RegExp(
      `\\.\\.\\.\\(options\\.${seam} !== undefined\\s*\\?\\s*\\{ ${seam}: options\\.${seam} \\}\\s*:\\s*\\{\\}\\)`,
    );
  }

  it("spawn-wiring's ensureBooted forwards both seams to boot with the same conditional-spread discipline as providerWriteExecutor", () => {
    const source = sourceOf("spawn-wiring.ts");
    expect(source).toMatch(conditionalSpreadOf(source, "requestAuthorizationExecutor"));
    expect(source).toMatch(conditionalSpreadOf(source, "executionStatusReader"));
    // 协调器选项面必须声明两缝（漏声明 = 入口注入即类型错误；漏转发 = 恒 not_connected）。
    expect(source).toMatch(/requestAuthorizationExecutor\?: PayswapRequestAuthorizationExecutor;/);
    expect(source).toMatch(/executionStatusReader\?: PayswapExecutionStatusReader;/);
  });

  it("server.ts destructures both seams from its options and passes both into createPayswapBrokerDispatch", () => {
    const source = sourceOf("server.ts");
    // 构造器解构（缺一行 = dispatch 永远看不到该缝）。
    expect(source).toMatch(/const \{[^}]*requestAuthorizationExecutor,\s*executionStatusReader,[^}]*\} = options;/);
    // dispatch 构造的同名透传（紧随 providerWriteExecutor —— 同门纪律）。
    expect(source).toMatch(
      /providerWriteExecutor,\s*(?:\/\/[^\n]*\n\s*)*requestAuthorizationExecutor,\s*executionStatusReader,/,
    );
  });
});

// ---------------------------------------------------------------------------
// 协调器链臂（Linux —— P1.3 纪律；spawn-wiring 电池同款实弹子进程 harness）
// ---------------------------------------------------------------------------

const CHILD_SCRIPT = `
const net = require("node:net");
const path = process.env.PB_TEST_PATH;
const lineArg = process.env.PB_TEST_LINE || "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
const connect = () => {
  const s = net.connect(path, () => {
    send({ t: "connected" });
    s.write(lineArg + "\\n");
  });
  let acc = "";
  s.on("data", (d) => {
  acc += d.toString("utf8");
  let i;
  while ((i = acc.indexOf("\\n")) >= 0) { send({ t: "response", line: acc.slice(0, i) }); acc = acc.slice(i + 1); }
});
  s.on("close", () => { send({ t: "close" }); process.exit(0); });
  s.on("error", (e) => { send({ t: "error", code: e.code }); process.exit(0); });
};
setTimeout(connect, Number(process.env.PB_TEST_CONNECT_DELAY_MS || 0));
`;

interface ChildEvent {
  t: "connected" | "response" | "close" | "error";
  line?: string;
  code?: string;
}

const activeChildren: ReturnType<typeof spawn>[] = [];
const activeCoordinators: PayswapBrokerCoordinator[] = [];
let pendingResolve: ((line: string) => void) | null = null;

function spawnClientChild(options: { path: string; line: string; onPid: (pid: number) => void }): void {
  const child = spawn(process.execPath, ["-e", CHILD_SCRIPT], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      PB_TEST_PATH: options.path,
      PB_TEST_LINE: options.line,
      PB_TEST_CONNECT_DELAY_MS: "300",
    },
  });
  options.onPid(child.pid ?? -1);
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (raw.trim().length === 0) continue;
      try {
        const event = JSON.parse(raw) as ChildEvent;
        if (event.t === "response") {
          const resolve = pendingResolve;
          pendingResolve = null;
          resolve?.(event.line as string);
        }
      } catch {
        /* 非 JSON 输出忽略 */
      }
    }
  });
  child.stderr.on("data", () => {});
  activeChildren.push(child);
}

function nextResponse(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingResolve = null;
      reject(new Error("timed out waiting for the child's response"));
    }, 10000);
    pendingResolve = (line: string) => {
      clearTimeout(timer);
      resolve(line);
    };
  });
}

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

function tupleOf(config: McpServerConfig | undefined) {
  expect(config).toBeDefined();
  const env = (config as { env?: Record<string, string> }).env ?? {};
  return readPayswapBrokerCredentialTupleFromEnv(env);
}

afterEach(async () => {
  for (const child of activeChildren.splice(0)) {
    child.kill("SIGKILL");
  }
  await Promise.allSettled(activeCoordinators.splice(0).map((coordinator) => coordinator.close()));
  pendingResolve = null;
});

describe.skipIf(process.platform !== "linux")(
  "J-FIX-20 — the coordinator chain answers the two ops through the real broker (Linux wire arm)",
  () => {
    it(
      "a coordinator carrying the test seams answers request_authorization with the executor's wire and get_execution_status with the reader's projection",
      async () => {
        const coordinator = createPayswapBrokerCoordinator({
          liveStateReader: optedIn,
          sessionScopeResolver: (hint) => (hint === "sess-seam" ? { workspaceKey: "ws-seam" } : null),
          requestAuthorizationExecutor: async (intentId) => ({
            kind: "proposal_issued",
            proposalId: "apv-chain",
            intentId,
            operationKey: "op-key-chain",
            digest: "digest-chain",
            amount: { value: "25.00", currency: "USD" },
            purpose: "business_payment",
            provider: "stripe",
            environment: "sandbox",
          }),
          executionStatusReader: async () => ({
            kind: "execution_status",
            items: [{ idempotencyKey: "op-key-chain", operationId: "op-chain", legId: "leg-chain", status: "settled" }],
          }),
        });
        activeCoordinators.push(coordinator);
        const pluginServers = { "plugin:payswap:gateway": officialPayswapServerConfig() };
        const injected = await coordinator.injectBrokerCredentials(
          { ...pluginServers },
          pluginServers,
          { workspaceKey: "ws-seam" },
        );
        const config = injected["plugin:payswap:gateway"];
        expect(config).toBeDefined();
        const tuple = tupleOf(config);
        expect(tuple).not.toBeNull();
        expect((tuple as { instanceId: string }).instanceId.length).toBeGreaterThan(0);
        expect((tuple as { token: string }).token.length).toBeGreaterThan(0);
        const broker = coordinator.handle as PayswapBrokerHandle;
        expect(broker).not.toBeNull();
        for (const [op, params, expectData] of [
          ["request_authorization", { intentId: "intent-chain" }, { kind: "proposal_issued", operationKey: "op-key-chain" }],
          ["get_execution_status", { intentId: "intent-chain", executionId: "op-chain" }, { kind: "execution_status" }],
        ] as const) {
          const line = JSON.stringify({
            instanceId: (tuple as { instanceId: string }).instanceId,
            seq: 1,
            op,
            params,
            token: (tuple as { token: string }).token,
            sessionId: "sess-seam",
          });
          let childPid = -1;
          const responsePromise = nextResponse();
          spawnClientChild({ path: broker.endpointPath, line, onPid: (pid) => (childPid = pid) });
          await new Promise((resolve) => setTimeout(resolve, 50));
          coordinator.processObserver.onStarted("plugin:payswap:gateway", config!, childPid);
          const responseLine = await responsePromise;
          const verdict = verifyResponseEnvelope(
            responseLine,
            { instanceId: (tuple as { instanceId: string }).instanceId, seq: 1, op, sentLine: line },
            {
              hostId: (tuple as { hostId: string }).hostId,
              verifyKeyBase64: (tuple as { verifyKeyBase64: string }).verifyKeyBase64,
            },
          );
          expect(verdict.ok, `op ${op} must verify`).toBe(true);
          if (verdict.ok) {
            expect(verdict.body.ok).toBe(true);
            const data = verdict.body.data as Record<string, unknown>;
            expect(data, `op ${op} must carry the seam value`).toEqual(expect.objectContaining(expectData));
          }
        }
      },
      20000,
    );

    it(
      "a coordinator without the seams still answers not_connected for both ops (fail-closed control arm)",
      async () => {
        const coordinator = createPayswapBrokerCoordinator({
          liveStateReader: optedIn,
          sessionScopeResolver: (hint) => (hint === "sess-seam" ? { workspaceKey: "ws-seam" } : null),
        });
        activeCoordinators.push(coordinator);
        const pluginServers = { "plugin:payswap:gateway": officialPayswapServerConfig() };
        const injected = await coordinator.injectBrokerCredentials(
          { ...pluginServers },
          pluginServers,
          { workspaceKey: "ws-seam" },
        );
        const config = injected["plugin:payswap:gateway"];
        const tuple = tupleOf(config);
        const broker = coordinator.handle as PayswapBrokerHandle;
        expect(broker).not.toBeNull();
        const line = JSON.stringify({
          instanceId: (tuple as { instanceId: string }).instanceId,
          seq: 1,
          op: "request_authorization",
          params: { intentId: "intent-chain" },
          token: (tuple as { token: string }).token,
          sessionId: "sess-seam",
        });
        let childPid = -1;
        const responsePromise = nextResponse();
        spawnClientChild({ path: broker.endpointPath, line, onPid: (pid) => (childPid = pid) });
        await new Promise((resolve) => setTimeout(resolve, 50));
        coordinator.processObserver.onStarted("plugin:payswap:gateway", config!, childPid);
        const responseLine = await responsePromise;
        const verdict = verifyResponseEnvelope(
          responseLine,
          { instanceId: (tuple as { instanceId: string }).instanceId, seq: 1, op: "request_authorization", sentLine: line },
          {
            hostId: (tuple as { hostId: string }).hostId,
            verifyKeyBase64: (tuple as { verifyKeyBase64: string }).verifyKeyBase64,
          },
        );
        expect(verdict.ok).toBe(true);
        if (verdict.ok) {
          const data = verdict.body.data as { refusal?: { code?: string } };
          expect(data.refusal?.code).toBe("not_connected");
        }
      },
      20000,
    );
  },
);
