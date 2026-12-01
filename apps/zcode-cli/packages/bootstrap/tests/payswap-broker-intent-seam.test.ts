/**
 * PaySwap P5 wave A —— intent seam 接线半（compile_intent 数据路径 + 双缝注入 +
 * boot/server/spawn-wiring 转发链）的法则级证明（`apps/zcode-cli/packages/bootstrap/
 * src/payswap-broker/dispatch.ts` + `boot.ts` + `server.ts` + `spawn-wiring.ts`）。
 *
 * 被测法则（shared CONTRACT「P5 wave A」+ dispatch.ts 文件头，normative）：
 * - compile_intent 数据半与 check_eligibility 同门：仅当三码法则已判定 enabled +
 *   opted-in（not_connected 终态且状态**实读**）时被咨询 —— 数据永不绕过 opt-in 门；
 * - 双缝输入 = 已过 per-op strict schema 的解析 draft / intentId + **请求 context**
 *   `PayswapRequestContext { sessionId }`（§8 已解析 hint 的透传 —— 解析-not-声明；
 *   dispatch 永不把 context 当身份断言）；
 * - compile seam 缺省 → 三码拒绝（诚实 fail-closed；本 wave 前的拒绝行为一字不变）；
 *   seam 抛错 → internal_error（§6.3）；compile 的 refused 永不是三码法则（三臂
 *   union 原样透传）；reader null → typed `intent_unknown`（不复用三码法则）；
 * - boot/server/spawn-wiring 三个 options 面正式声明并同名转发 `intentCompiler` +
 *   `intentEligibilityReader`（conditional-spread 纪律：给了才转发，不给键缺席）。
 *
 * RED 形状注记（playbook §4.2 RED-first；base `ee084dbc`）：W1/W3/W5 行在 RED 态
 * 以**断言失败**呈现 —— base 的 compile_intent 走三码拒绝（无数据路径）、reader 收
 * 1 个参数、coordinator/boot 链把双缝丢在 boot→server 一跳。W2 行是回归 pin（base
 * 与 GREEN 都必须绿 —— wave 6 教训：passing-at-base 逐行显式标注；W3 的 non-null
 * 行同样 base 即绿）。行内注释逐条标注 RED / pin。
 *
 * 平台纪律（P1.5 套件同款）：真实 UDS + 真实子进程对端的 broker 集成臂只跑 Linux
 * （`describe.skipIf(process.platform !== "linux")`）；纯 dispatch 臂与 coordinator
 * 探针臂全平台跑。
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@zcode/contracts";
import {
  exportPublicKeyBase64,
  mintBrokerBootState,
  verifyResponseEnvelope,
  type PayswapBrokerAttemptContext,
  type PayswapBrokerBootState,
  type PayswapInstanceRegistryEntry,
} from "@zcode/shared/payswap";
import type {
  PayswapIntentCheckData,
  PayswapIntentCompileData,
  PayswapIntentCompiledData,
} from "@zcode/shared/payswap";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootPayswapBroker,
  createPayswapBrokerCoordinator,
  createPayswapBrokerDispatch,
  type PayswapBrokerAuditEvent,
  type PayswapBrokerBootOptions,
  type PayswapBrokerCoordinator,
  type PayswapBrokerHandle,
  type PayswapIntentEligibilityReader,
  type PayswapIntentCompiler,
  type PayswapRequestContext,
  type PayswapRouteDiscovery,
  type PayswapSessionScopeResolver,
} from "../src/payswap-broker/index.js";

// ---------------------------------------------------------------------------
// 子进程客户端（真实对端：连接 + 写一行 —— P1.5 会话套件同款纪律）
// ---------------------------------------------------------------------------

const CHILD_SCRIPT = `
const net = require("node:net");
const path = process.env.PB_TEST_PATH;
const lineArg = process.env.PB_TEST_LINE || "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
// 生产链路：host 的观察注册先于子进程首个 broker 请求 —— 测试模拟该顺序（延迟连接，
// 留出 onStarted 注册窗口；spawn-wiring 套件同款）。
const connect = () => {
  const s = net.connect(path, () => {
    send({ t: "connected" });
    s.write(lineArg + "\\n");
  });
  let acc = "";
  s.on("data", (d) => {
    acc += d.toString("utf8");
    let i;
    while ((i = acc.indexOf("\\n")) >= 0) {
      send({ t: "response", line: acc.slice(0, i) });
      acc = acc.slice(i + 1);
    }
  });
  s.on("close", () => { send({ t: "close" }); process.exit(0); });
  s.on("error", (e) => { send({ t: "error", code: e.code }); process.exit(0); });
};
setTimeout(connect, Number(process.env.PB_TEST_CONNECT_DELAY_MS || 0));
setTimeout(() => process.exit(0), 20000);
`;

interface ChildEvent {
  t: "connected" | "response" | "close" | "error";
  line?: string;
  code?: string;
}

interface ChildHandle {
  readonly pid: number;
  readonly events: ChildEvent[];
  waitFor(predicate: (event: ChildEvent) => boolean, timeoutMs?: number): Promise<ChildEvent>;
  kill(): void;
}

function spawnClientChild(options: { path: string; line: string; connectDelayMs?: number }): ChildHandle {
  const child = spawn(process.execPath, ["-e", CHILD_SCRIPT], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      PB_TEST_PATH: options.path,
      PB_TEST_LINE: options.line,
      PB_TEST_CONNECT_DELAY_MS: String(options.connectDelayMs ?? 0),
    },
  });
  const events: ChildEvent[] = [];
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (raw.trim().length === 0) continue;
      try {
        events.push(JSON.parse(raw) as ChildEvent);
      } catch {
        /* 子进程非 JSON 输出忽略 */
      }
    }
  });
  child.stderr.on("data", () => {
    /* 测试子进程的 stderr 不影响判定 */
  });
  const handle: ChildHandle = {
    pid: child.pid ?? -1,
    events,
    waitFor(predicate, timeoutMs = 10000) {
      const start = Date.now();
      return new Promise<ChildEvent>((resolve, reject) => {
        const tick = () => {
          const found = events.find(predicate);
          if (found) {
            resolve(found);
            return;
          }
          if (Date.now() - start > timeoutMs) {
            reject(new Error(`waitFor timed out after ${timeoutMs}ms; events: ${JSON.stringify(events)}`));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
  activeChildren.push(child);
  return handle;
}

// ---------------------------------------------------------------------------
// broker / 实例 / resolver / coordinator harness（P1.5 + P1.4 套件同款）
// ---------------------------------------------------------------------------

const activeBrokers: PayswapBrokerHandle[] = [];
const activeChildren: ReturnType<typeof spawn>[] = [];
const activeCoordinators: PayswapBrokerCoordinator[] = [];

/** §8.1 resolver 的会话表形状：sessionId → 该会话权威归属的工作区键。 */
function sessionMapResolver(map: Record<string, string>): PayswapSessionScopeResolver {
  return (hint) => (hint in map ? { workspaceKey: map[hint] } : null);
}

function mintEntry(overrides: Partial<PayswapInstanceRegistryEntry> = {}): PayswapInstanceRegistryEntry {
  return {
    instanceId: randomUUID(),
    token: randomBytes(32).toString("hex"),
    childPid: -1,
    pluginRegistrationIdentity: "payswap@zcode-plugins-official",
    // 生产形状：sessionScope 即实例可解析 scope（Wave 2 = 工作区键，spawn-wiring 铸造）。
    workspace: "ws-alpha",
    sessionScope: "ws-alpha",
    spawnedAt: Date.now(),
    ...overrides,
  };
}

function requestLine(
  entry: { instanceId: string; token: string },
  overrides: { seq?: number; op?: string; params?: unknown; extra?: Record<string, unknown>; token?: string; sessionId?: string } = {},
): string {
  const request: Record<string, unknown> = {
    instanceId: entry.instanceId,
    seq: overrides.seq ?? 1,
    op: overrides.op ?? "get_account_overview",
    params: overrides.params ?? {},
    token: overrides.token ?? entry.token,
    sessionId: overrides.sessionId ?? "sess-a1",
    ...overrides.extra,
  };
  return JSON.stringify(request);
}

async function startBroker(
  overrides: Partial<PayswapBrokerBootOptions> & { bootState?: PayswapBrokerBootState } = {},
): Promise<{
  handle: PayswapBrokerHandle;
  bootState: PayswapBrokerBootState;
  audit: PayswapBrokerAuditEvent[];
}> {
  const bootState = overrides.bootState ?? mintBrokerBootState();
  const audit: PayswapBrokerAuditEvent[] = [];
  const handle = await bootPayswapBroker({
    bootState,
    auditSink: (event) => audit.push(event),
    // 缺省 resolver（生产形状的会话表）：sess-a1 解析进 ws-alpha（§8.2 hint 可收窄）。
    sessionScopeResolver: sessionMapResolver({ "sess-a1": "ws-alpha", "sess-a2": "ws-alpha" }),
    ...overrides,
  });
  activeBrokers.push(handle);
  return { handle, bootState, audit };
}

function oracleMaterial(bootState: PayswapBrokerBootState) {
  return {
    hostId: bootState.hostId,
    verifyKeyBase64: exportPublicKeyBase64(bootState.keyPair.publicKey),
  };
}

function attemptFor(entry: { instanceId: string }, requestLineSent: string, op = "get_account_overview", seq = 1): PayswapBrokerAttemptContext {
  return { instanceId: entry.instanceId, seq, op, sentLine: requestLineSent };
}

function officialPayswapServerConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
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
    ...overrides,
  } as McpServerConfig;
}

function makeSurfaces() {
  const pluginServers: Record<string, McpServerConfig> = {
    "plugin:payswap:gateway": officialPayswapServerConfig(),
  };
  const configuredServers: Record<string, McpServerConfig> = {
    ...pluginServers,
    "some-other-server": {
      type: "stdio",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: { ZCODE_PLUGIN_ID: "another@zcode-plugins-official" },
    } as McpServerConfig,
  };
  return { pluginServers, configuredServers };
}

const liveStateOptedIn = () => ({ pluginEnabled: true, financialWorkspace: true });

afterEach(async () => {
  for (const child of activeChildren.splice(0)) {
    child.kill("SIGKILL");
  }
  await Promise.allSettled(activeBrokers.splice(0).map((broker) => broker.close()));
  await Promise.allSettled(activeCoordinators.splice(0).map((coordinator) => coordinator.close()));
});

// ---------------------------------------------------------------------------
// fixtures（compile 三臂 union + eligibility answer；形状过 GREEN 法则 schema）
// ---------------------------------------------------------------------------

// compile_intent 的 per-op params schema 在 base（v2 承 v1：description 必填，可选字段
// 不含 amount/currency —— 那是 P5 wave A 增补）与 GREEN 下同构：最小合法 draft 让
// W1/W2 行在 base 走到三码门（而非 request_invalid），同一请求在 GREEN 依旧合法。
const COMPILE_DRAFT = {
  description: "send 100 USD to the verified recipient",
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
  requests: [{ field: "recipientId", reason: "no verified recipient evidence was resolved for the stated beneficiary" }],
};

const REFUSED_INTENT: PayswapIntentCompileData = {
  kind: "refused",
  refusal: { code: "intent_recipient_unverified", message: "recipient is not a verified-recipient record" },
};

const ELIGIBILITY_ANSWER: PayswapIntentCheckData = {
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

interface CompileCall {
  draft: unknown;
  context: PayswapRequestContext | undefined;
}

// ---------------------------------------------------------------------------
// W1 —— compile_intent 数据半（纯 dispatch，全平台）
// ---------------------------------------------------------------------------

describe("P5 wave A — compile_intent data path (pure dispatch, all platforms)", () => {
  it(
    "W1 (RED at base: three-code refusal body ≠ compiled) — a wired compiler behind an enabled + opted-in live read answers the compiled arm with the parsed draft and the {sessionId} context",
    async () => {
      const calls: CompileCall[] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
          calls.push({ draft, context });
          return COMPILED;
        },
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 7,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(result.kind).toBe("dispatched");
      if (result.kind !== "dispatched") throw new Error("unreachable");
      expect(result.body.ok).toBe(true);
      expect(result.body.seq).toBe(7);
      const data = result.body.data as { kind: string };
      expect(data.kind).toBe("compiled");
      expect(result.body.data).toEqual(COMPILED);
      // 双缝输入 = 解析后的 draft + 请求 context（{sessionId} 透传 —— 解析-not-声明）。
      expect(calls).toHaveLength(1);
      expect(calls[0]?.draft).toEqual({ ...COMPILE_DRAFT });
      expect(calls[0]?.context).toEqual({ sessionId: "sess-a1" });
    },
  );

  it(
    "W1 (RED at base: refusal body is the three-code law) — compile's clarification and refused arms pass through verbatim (compile refusals are never the three-code law)",
    async () => {
      const dispatchClarification = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async () => CLARIFICATION,
      });
      const clarified = await dispatchClarification.resolveRequest({
        instanceId: "inst-1",
        seq: 1,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(clarified.kind).toBe("dispatched");
      if (clarified.kind !== "dispatched") throw new Error("unreachable");
      expect(clarified.body.data).toEqual(CLARIFICATION);
      expect((clarified.body.data as { kind: string }).kind).toBe("clarification");

      const dispatchRefused = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async () => REFUSED_INTENT,
      });
      const refused = await dispatchRefused.resolveRequest({
        instanceId: "inst-1",
        seq: 2,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(refused.kind).toBe("dispatched");
      if (refused.kind !== "dispatched") throw new Error("unreachable");
      expect(refused.body.data).toEqual(REFUSED_INTENT);
      // compile 的 refused 臂是 intent 拒绝码闭集 —— 永不是三码连接/模式法则。
      expect(
        (refused.body.data as { refusal?: { code: string } }).refusal?.code,
      ).toBe("intent_recipient_unverified");
    },
  );

  it(
    "W1 (pin at GREEN; RED at base: the no-data-path fall-through answers the door refusal instead) — a throwing seam answers typed internal_error with no detail (§6.3)",
    async () => {
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async () => {
          throw new Error("host-side seam failure detail");
        },
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 1,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(result).toEqual({ kind: "refused", code: "internal_error", retryable: false });
    },
  );
});

// ---------------------------------------------------------------------------
// W2 —— 三码门回归 pin（base 与 GREEN 都必须绿：compile/eligibility 在门后永不触缝）
// ---------------------------------------------------------------------------

describe("P5 wave A — three-code door regression pin (compile/eligibility never bypass opt-in)", () => {
  it(
    "W2 (pin: passes at base) — plugin disabled answers financial_mode_disabled and never consults either seam",
    async () => {
      const compileCalls: CompileCall[] = [];
      const readerCalls: unknown[][] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: () => ({ pluginEnabled: false, financialWorkspace: true }),
        intentCompiler: async (draft, context) => {
          compileCalls.push({ draft, context });
          return COMPILED;
        },
        intentEligibilityReader: ((intentId: string, context: PayswapRequestContext) => {
          readerCalls.push([intentId, context]);
          return ELIGIBILITY_ANSWER;
        }) as PayswapIntentEligibilityReader,
      });
      for (const op of ["compile_intent", "check_eligibility"] as const) {
        const result = await dispatch.resolveRequest({
          instanceId: "inst-1",
          seq: 1,
          op,
          params: op === "compile_intent" ? { ...COMPILE_DRAFT } : { intentId: "intent-1" },
          sessionId: "sess-a1",
        });
        expect(result.kind).toBe("dispatched");
        if (result.kind !== "dispatched") throw new Error("unreachable");
        expect(result.body.data).toMatchObject({ kind: "refused", refusal: { code: "financial_mode_disabled" } });
      }
      expect(compileCalls).toHaveLength(0);
      expect(readerCalls).toHaveLength(0);
    },
  );

  it(
    "W2 (pin: passes at base) — enabled but not opted in answers not_opted_in and never consults either seam",
    async () => {
      const compileCalls: CompileCall[] = [];
      const readerCalls: unknown[][] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: () => ({ pluginEnabled: true, financialWorkspace: false }),
        intentCompiler: async (draft, context) => {
          compileCalls.push({ draft, context });
          return COMPILED;
        },
        intentEligibilityReader: ((intentId: string, context: PayswapRequestContext) => {
          readerCalls.push([intentId, context]);
          return ELIGIBILITY_ANSWER;
        }) as PayswapIntentEligibilityReader,
      });
      for (const op of ["compile_intent", "check_eligibility"] as const) {
        const result = await dispatch.resolveRequest({
          instanceId: "inst-1",
          seq: 1,
          op,
          params: op === "compile_intent" ? { ...COMPILE_DRAFT } : { intentId: "intent-1" },
          sessionId: "sess-a1",
        });
        expect(result.kind).toBe("dispatched");
        if (result.kind !== "dispatched") throw new Error("unreachable");
        expect(result.body.data).toMatchObject({ kind: "refused", refusal: { code: "not_opted_in" } });
      }
      expect(compileCalls).toHaveLength(0);
      expect(readerCalls).toHaveLength(0);
    },
  );

  it(
    "W2 (pin: passes at base) — with no liveStateReader the S2 default answers not_connected without any state read, and a state-read + opted-in dispatch with NO seam wired keeps the honest three-code refusal (compile seam absence is fail-closed)",
    async () => {
      const compileCalls: CompileCall[] = [];
      const stateReads: number[] = [];
      const noStateDispatch = createPayswapBrokerDispatch({
        intentCompiler: async (draft, context) => {
          compileCalls.push({ draft, context });
          return COMPILED;
        },
      });
      const result = await noStateDispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 1,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(result.kind).toBe("dispatched");
      if (result.kind !== "dispatched") throw new Error("unreachable");
      expect(result.body.data).toMatchObject({ kind: "refused", refusal: { code: "not_connected" } });
      expect(compileCalls).toHaveLength(0);
      expect(stateReads).toHaveLength(0);

      const seamless = createPayswapBrokerDispatch({ liveStateReader: liveStateOptedIn });
      const refused = await seamless.resolveRequest({
        instanceId: "inst-1",
        seq: 2,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(refused.kind).toBe("dispatched");
      if (refused.kind !== "dispatched") throw new Error("unreachable");
      expect(refused.body.data).toMatchObject({ kind: "refused", refusal: { code: "not_connected" } });
    },
  );
});

// ---------------------------------------------------------------------------
// W3 —— reader context 法则（纯 dispatch，全平台）
// ---------------------------------------------------------------------------

describe("P5 wave A — intent reader context law (pure dispatch, all platforms)", () => {
  it(
    "W3 (RED at base: the reader receives 1 arg) — check_eligibility consults the eligibility reader with (intentId, {sessionId}) and the null answer becomes the typed intent_unknown refusal",
    async () => {
      const calls: unknown[][] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentEligibilityReader: ((intentId: string, context: PayswapRequestContext) => {
          calls.push([intentId, context]);
          return null;
        }) as PayswapIntentEligibilityReader,
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 3,
        op: "check_eligibility",
        params: { intentId: "intent-1" },
        sessionId: "sess-a1",
      });
      expect(result.kind).toBe("dispatched");
      if (result.kind !== "dispatched") throw new Error("unreachable");
      // reader null → typed intent_unknown（独立 typed 码，不复用三码法则）。
      expect(result.body.data).toMatchObject({ kind: "refused", refusal: { code: "intent_unknown" } });
      // context 法则：第二参数是 { sessionId } 透传（RED at base —— base 只传 1 个参数）。
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe("intent-1");
      expect(calls[0]?.[1]).toEqual({ sessionId: "sess-a1" });
    },
  );

  it(
    "W3 (pin: passes at base and GREEN) — a non-null eligibility answer rides the data path verbatim (P4 wave 4 W11 law unchanged)",
    async () => {
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentEligibilityReader: (async (): Promise<PayswapIntentCheckData> => ELIGIBILITY_ANSWER) as PayswapIntentEligibilityReader,
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 1,
        op: "check_eligibility",
        params: { intentId: "intent-1" },
        sessionId: "sess-a1",
      });
      expect(result.kind).toBe("dispatched");
      if (result.kind !== "dispatched") throw new Error("unreachable");
      expect(result.body.data).toEqual(ELIGIBILITY_ANSWER);
    },
  );
});

// ---------------------------------------------------------------------------
// W5 —— 转发链（coordinator 探针臂：全平台；真实 broker 臂：Linux）
// ---------------------------------------------------------------------------

describe("P5 wave A — intent seam forwarding through the coordinator boot seam (all platforms, pure)", () => {
  it(
    "W5 (RED at base: the coordinator drops intentCompiler) — both intent seams provided on the coordinator reach the boot options by reference (conditional-spread discipline)",
    async () => {
      const bootCalls: PayswapBrokerBootOptions[] = [];
      const compiler: PayswapIntentCompiler = async () => COMPILED;
      const reader: PayswapIntentEligibilityReader = (async (): Promise<PayswapIntentCheckData | null> => null) as PayswapIntentEligibilityReader;
      const coordinator = createPayswapBrokerCoordinator({
        liveStateReader: liveStateOptedIn,
        intentCompiler: compiler,
        intentEligibilityReader: reader,
        boot: async (options) => {
          bootCalls.push(options);
          throw new Error("probe-stop");
        },
        onWiringError: () => {},
      });
      activeCoordinators.push(coordinator);
      const surfaces = makeSurfaces();
      await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, { workspaceKey: "ws-test" });
      expect(bootCalls).toHaveLength(1);
      // 同引用转发（不是复制、不是包装）—— boot 同名透传进 server options。
      expect(bootCalls[0]?.intentCompiler).toBe(compiler);
      expect(bootCalls[0]?.intentEligibilityReader).toBe(reader);
    },
  );

  it(
    "W5 (pin: passes at base and GREEN) — seams absent on the coordinator stay absent on the boot options (exact-keys conditional spread)",
    async () => {
      const bootCalls: PayswapBrokerBootOptions[] = [];
      const coordinator = createPayswapBrokerCoordinator({
        liveStateReader: liveStateOptedIn,
        boot: async (options) => {
          bootCalls.push(options);
          throw new Error("probe-stop");
        },
        onWiringError: () => {},
      });
      activeCoordinators.push(coordinator);
      const surfaces = makeSurfaces();
      await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, { workspaceKey: "ws-test" });
      expect(bootCalls).toHaveLength(1);
      expect("intentCompiler" in (bootCalls[0] as object)).toBe(false);
      expect("intentEligibilityReader" in (bootCalls[0] as object)).toBe(false);
    },
  );
});

describe.skipIf(process.platform !== "linux")(
  "P5 wave A — intent seams through the real broker boot/server chain (real UDS + real child peer; Linux)",
  () => {
    it(
      "W5 (RED at base: no compile data path — the door's not_connected fall-through refusal answers the envelope) — compile_intent through a real bootPayswapBroker reaches the wired compiler with the request's sessionId and answers the compiled arm over the signed envelope",
      async () => {
        const compilerCalls: CompileCall[] = [];
        const { handle, bootState } = await startBroker({
          liveStateReader: liveStateOptedIn,
          intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
            compilerCalls.push({ draft, context });
            return COMPILED;
          },
        });
        const entry = mintEntry();
        const line = requestLine(entry, { op: "compile_intent", params: { ...COMPILE_DRAFT } });
        const child = spawnClientChild({ path: handle.endpointPath, line });
        handle.registerInstance({ ...entry, childPid: child.pid });
        const response = await child.waitFor((event) => event.t === "response");
        const verdict = verifyResponseEnvelope(
          response.line as string,
          attemptFor(entry, line, "compile_intent", 1),
          oracleMaterial(bootState),
        );
        expect(verdict.ok, `compile_intent must answer a verifiable envelope, got ${JSON.stringify(verdict)}`).toBe(true);
        if (!verdict.ok) return;
        expect(verdict.body.ok).toBe(true);
        expect((verdict.body.data as { kind: string }).kind).toBe("compiled");
        expect(verdict.body.data).toEqual(COMPILED);
        expect(compilerCalls).toHaveLength(1);
        // P5 wave W：§8 步 (4.5) 的解析 outcome（resolvedSession.workspaceKey）随
        // dispatch 请求进 seam context —— resolvedScope 的 agent host 构造输入。
        expect(compilerCalls[0]?.context).toEqual({ sessionId: "sess-a1", workspaceKey: "ws-alpha" });
        expect(compilerCalls[0]?.draft).toEqual({ ...COMPILE_DRAFT });
      },
      20000,
    );

    it(
      "W3/W5 (RED at base: the reader is consulted with 1 arg) — check_eligibility through the real chain reaches the wired reader with (intentId, {sessionId}) and the null answer becomes typed intent_unknown",
      async () => {
        const readerCalls: unknown[][] = [];
        const { handle, bootState } = await startBroker({
          liveStateReader: liveStateOptedIn,
          intentEligibilityReader: ((intentId: string, context: PayswapRequestContext) => {
            readerCalls.push([intentId, context]);
            return null;
          }) as PayswapIntentEligibilityReader,
        });
        const entry = mintEntry();
        const line = requestLine(entry, { op: "check_eligibility", params: { intentId: "intent-1" } });
        const child = spawnClientChild({ path: handle.endpointPath, line });
        handle.registerInstance({ ...entry, childPid: child.pid });
        const response = await child.waitFor((event) => event.t === "response");
        const verdict = verifyResponseEnvelope(
          response.line as string,
          attemptFor(entry, line, "check_eligibility", 1),
          oracleMaterial(bootState),
        );
        expect(verdict.ok).toBe(true);
        if (!verdict.ok) return;
        expect(verdict.body.ok).toBe(true);
        expect(verdict.body.data).toMatchObject({ kind: "refused", refusal: { code: "intent_unknown" } });
        expect(readerCalls).toHaveLength(1);
        expect(readerCalls[0]?.[0]).toBe("intent-1");
        expect(readerCalls[0]?.[1]).toEqual({ sessionId: "sess-a1", workspaceKey: "ws-alpha" });
      },
      20000,
    );
  },
);

// ---------------------------------------------------------------------------
// P5 wave W —— routeDiscovery 生产接线（coordinator→boot 与 server→dispatch 两跳
// 全证明）+ §8 已解析工作区 outcome threading 到 intent seam context。
//
// 缺陷史（2026-11-30 TL 审计，main @ ea65d7c2）：wave E 把 routeDiscovery 写进了
// boot/server/spawn-wiring 三个 options 面，但**两个消费跳都把它丢在地上** ——
// coordinator 的 ensureBooted 条件 spread 漏转发（boot 永远收不到），server 的
// createPayswapBrokerDispatch 构造漏传（dispatch 永远看不到）。与 P4 wave 4 的
// intentEligibilityReader 同款缺陷（缝在 options 面声明 ≠ 缝被消费）。
// ---------------------------------------------------------------------------

const ROUTES_WIRE = { kind: "routes", candidates: [], evaluation: {} };

describe("P5 wave W — routeDiscovery rides the coordinator → boot hop (all platforms, pure)", () => {
  it(
    "W9 (RED at base: the coordinator drops routeDiscovery at the boot hop) — routeDiscovery provided on the coordinator reaches the boot options by reference (conditional-spread discipline)",
    async () => {
      const bootCalls: PayswapBrokerBootOptions[] = [];
      const routeDiscovery: PayswapRouteDiscovery = async () => ROUTES_WIRE;
      const coordinator = createPayswapBrokerCoordinator({
        liveStateReader: liveStateOptedIn,
        routeDiscovery,
        boot: async (options) => {
          bootCalls.push(options);
          throw new Error("probe-stop");
        },
        onWiringError: () => {},
      });
      activeCoordinators.push(coordinator);
      const surfaces = makeSurfaces();
      await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, { workspaceKey: "ws-test" });
      expect(bootCalls).toHaveLength(1);
      // 同引用转发（不是复制、不是包装）—— boot 同名透传进 server options。
      expect(bootCalls[0]?.routeDiscovery).toBe(routeDiscovery);
    },
  );

  it(
    "W9 (pin: passes at base and GREEN) — routeDiscovery absent on the coordinator stays absent on the boot options (exact-keys conditional spread)",
    async () => {
      const bootCalls: PayswapBrokerBootOptions[] = [];
      const coordinator = createPayswapBrokerCoordinator({
        liveStateReader: liveStateOptedIn,
        boot: async (options) => {
          bootCalls.push(options);
          throw new Error("probe-stop");
        },
        onWiringError: () => {},
      });
      activeCoordinators.push(coordinator);
      const surfaces = makeSurfaces();
      await coordinator.injectBrokerCredentials(surfaces.configuredServers, surfaces.pluginServers, { workspaceKey: "ws-test" });
      expect(bootCalls).toHaveLength(1);
      expect("routeDiscovery" in (bootCalls[0] as object)).toBe(false);
    },
  );
});

describe("P5 wave W — routeDiscovery rides the server → dispatch hop (all platforms, source law)", () => {
  it(
    "W9 (RED at base: server.ts constructs the dispatch table without routeDiscovery) — the createPayswapBrokerDispatch call site forwards routeDiscovery into the closed dispatch table",
    () => {
      const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "payswap-broker", "server.ts");
      const source = readFileSync(serverPath, "utf8");
      const sourceFile = ts.createSourceFile(serverPath, source, ts.ScriptTarget.Latest, true);
      let found: ts.CallExpression | undefined;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "createPayswapBrokerDispatch") {
          found = node;
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sourceFile, visit);
      expect(found).toBeDefined();
      if (!found) return;
      const optionsArg = found.arguments[0];
      expect(optionsArg && ts.isObjectLiteralExpression(optionsArg)).toBe(true);
      if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) return;
      const names = optionsArg.properties.map((prop) => prop.name?.getText(sourceFile));
      expect(names).toContain("routeDiscovery");
    },
  );
});

describe("P5 wave W — §8 resolved workspace threads to the intent seam context (pure dispatch, all platforms)", () => {
  it(
    "W10 (RED at base: the seam context carries sessionId only) — a dispatch request carrying the §8-resolved workspace outcome reaches the compiler as context {sessionId, workspaceKey}",
    async () => {
      const calls: CompileCall[] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
          calls.push({ draft, context });
          return COMPILED;
        },
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 9,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
        workspaceKey: "ws-alpha",
      });
      expect(result.kind).toBe("dispatched");
      if (result.kind !== "dispatched") throw new Error("unreachable");
      expect(result.body.ok).toBe(true);
      // §8 步 (4.5) 的解析 outcome（resolvedSession.workspaceKey）随请求进 seam ——
      // agent host 侧的 resolvedScope 构造输入（模型陈述永不是 principal）。
      expect(calls).toHaveLength(1);
      expect(calls[0]?.context).toEqual({ sessionId: "sess-a1", workspaceKey: "ws-alpha" });
    },
  );

  it(
    "W10 (pin: passes at base and GREEN) — a request without the workspace outcome keeps the {sessionId}-only context",
    async () => {
      const calls: CompileCall[] = [];
      const dispatch = createPayswapBrokerDispatch({
        liveStateReader: liveStateOptedIn,
        intentCompiler: async (draft, context): Promise<PayswapIntentCompileData> => {
          calls.push({ draft, context });
          return COMPILED;
        },
      });
      const result = await dispatch.resolveRequest({
        instanceId: "inst-1",
        seq: 1,
        op: "compile_intent",
        params: { ...COMPILE_DRAFT },
        sessionId: "sess-a1",
      });
      expect(result.kind).toBe("dispatched");
      expect(calls[0]?.context).toEqual({ sessionId: "sess-a1" });
    },
  );
});

describe.skipIf(process.platform !== "linux")(
  "P5 wave W — routeDiscovery through the real broker boot/server chain (real UDS + real child peer; Linux)",
  () => {
    it(
      "W9 (RED at base: server drops routeDiscovery at dispatch — the door's not_connected fall-through answers) — discover_routes through a real bootPayswapBroker reaches the wired routeDiscovery seam and answers the routes arm over the signed envelope",
      async () => {
        const routeCalls: unknown[][] = [];
        const { handle, bootState } = await startBroker({
          liveStateReader: liveStateOptedIn,
          routeDiscovery: (async (intentId: string, context: PayswapRequestContext) => {
            routeCalls.push([intentId, context]);
            return ROUTES_WIRE;
          }) as PayswapRouteDiscovery,
        });
        const entry = mintEntry();
        const line = requestLine(entry, { op: "discover_routes", params: { intentId: "intent-1" } });
        const child = spawnClientChild({ path: handle.endpointPath, line });
        handle.registerInstance({ ...entry, childPid: child.pid });
        const response = await child.waitFor((event) => event.t === "response");
        const verdict = verifyResponseEnvelope(
          response.line as string,
          attemptFor(entry, line, "discover_routes", 1),
          oracleMaterial(bootState),
        );
        expect(verdict.ok, `discover_routes must answer a verifiable envelope, got ${JSON.stringify(verdict)}`).toBe(true);
        if (!verdict.ok) return;
        expect(verdict.body.ok).toBe(true);
        expect(verdict.body.data).toEqual(ROUTES_WIRE);
        expect(routeCalls).toHaveLength(1);
        expect(routeCalls[0]?.[0]).toBe("intent-1");
      },
      20000,
    );
  },
);
