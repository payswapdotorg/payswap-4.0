import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  payswapLegIdempotencyKey,
  payswapOperationRequestSchema,
} from "@zcode/shared/payswap";
import { FINANCIAL_WORKSPACE_ENV, SURFACES, TOOL_NAMES } from "./contract.ts";
import { renderPanelHtml } from "./panels.ts";
import { createPayswapServer } from "./server.ts";

/**
 * P8 §6 写工具的 **schema 合法**请求（契约闭集内；引用全为 host 铸造事实的占位）。
 * 用途：证明「合法的写在门后仍被 typed 拒绝」。不过契约的调用在工具面即被 SDK 以协议
 * 错误拒收 —— 那条路径证明不了任何门；门法则只能用过了形状门的请求来钉。
 */
function validWriteRequest(): Record<string, unknown> {
  const intent = {
    intentId: "01926f1a-7c3b-7e21-8a9b-4c1d2e3f4a5b",
    intentRevision: 1,
    routeId: "rt-standalone",
    legId: "leg-standalone",
    factsDigest: "facts-standalone",
  };
  return {
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    operation: "transfers.create",
    provider: "stripe",
    environment: "sandbox",
    principal: { principalId: "prn-standalone", workspaceId: "ws-standalone" },
    account: { connectionId: "conn-standalone", providerAccountId: "acct_1", capabilityRevision: 3 },
    subject: {
      kind: "outbound",
      money: { value: "60.00", currency: "USD" },
      beneficiary: { beneficiaryId: "party-w2", revision: 2 },
    },
    fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: "2026-12-11T12:00:00.000Z" },
    intent,
    authorization: { authorizationId: "auth-standalone", grantId: "auth-standalone", grantSequence: 1 },
    approval: { approvalId: "apv-standalone", cardDigest: "0".repeat(64) },
    idempotency: {
      key: payswapLegIdempotencyKey({ intentId: intent.intentId, intentRevision: 1 }, intent.legId),
      derivationVersion: 1,
    },
    requestedAt: "2026-12-11T12:00:00.000Z",
  };
}

/**
 * Wave 1 工程测试：六工具注册 + typed refusal 语义（S1 `not_opted_in` / S2 `not_connected`）
 * + Class A 面板资源的可读性与信息性纪律。经 SDK 的 InMemoryTransport 走完整
 * client↔server 协议路径（与 stdio 等价的传输语义，无需子进程）。
 *
 * P8 wave A3：workspace 资源 = 构建期打包的数据页面（dist/ui/workspace.html）——
 * 断言前保证构建产物新鲜（与 bootstrap 的 ensurePayswapPluginDist 同一纪律：
 * 已新鲜 → 零写入；缺失/过期 → 锁内重建由该 helper 负责，这里以同语义最小实现）。
 */

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_PANEL_DIST = join(PLUGIN_ROOT, "dist", "ui", "workspace.html");

function ensureWorkspacePanelDist(): void {
  const newestInput = (): number => {
    let newest = 0;
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) visit(path);
        else newest = Math.max(newest, statSync(path).mtimeMs);
      }
    };
    visit(join(PLUGIN_ROOT, "src"));
    for (const file of [join(".zcode-plugin", "plugin.json"), "package.json"]) {
      newest = Math.max(newest, statSync(join(PLUGIN_ROOT, file)).mtimeMs);
    }
    return newest;
  };
  const fresh = (() => {
    try {
      return statSync(WORKSPACE_PANEL_DIST).mtimeMs >= newestInput();
    } catch {
      return false;
    }
  })();
  if (fresh) return;
  execFileSync(process.execPath, [join(PLUGIN_ROOT, "scripts", "build.mjs")], {
    cwd: PLUGIN_ROOT,
    stdio: "pipe",
  });
}

async function connectClient(env: NodeJS.ProcessEnv) {
  const server = createPayswapServer({ env });
  const client = new Client({ name: "payswap-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

let closer: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closer?.();
  closer = undefined;
});

describe("tool registration (S1 upstream default shape)", () => {
  it("registers exactly the eight payswap_* tools; only the two write faces are not readOnly-hinted", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect([...names].sort()).toEqual([...TOOL_NAMES].sort());
    expect(names).toHaveLength(8);
    // 非 read-only 的闭集：request_authorization（S1 纪律的既有例外 —— 它创建提案、
    // 修改环境）与 P8 §6 的 submit_provider_write（唯一能经 host 执行权威动钱的工具
    // —— 写面永不伪装只读）。其余一切工具必须带 readOnlyHint。
    const writeFaces = new Set(["payswap_request_authorization", "payswap_submit_provider_write"]);
    for (const name of writeFaces) expect(names, `${name} is registered`).toContain(name);
    for (const tool of tools.tools) {
      if (writeFaces.has(tool.name)) {
        expect(tool.annotations?.readOnlyHint, `${tool.name} must not pretend to be read-only`).not.toBe(true);
      } else {
        expect(tool.annotations?.readOnlyHint, `${tool.name} should be readOnlyHint`).toBe(true);
      }
    }
  });

  it("the write tool's test request is contract-valid, so the gate tests below prove the gate and not the shape", () => {
    // 缺陷修复回归钉（#181 CI）：typed-refusal 表曾没有写工具的行 —— 工具被以空参数
    // 调用，在工具面即被 SDK 以协议错误拒收，「每个工具都 typed 拒绝」对写工具从未被证明。
    const parsed = payswapOperationRequestSchema.safeParse(validWriteRequest());
    expect(parsed.success, parsed.success ? undefined : parsed.error.message).toBe(true);
  });

  // P3（ADR-P2-1 修订 2026-11-24）：detail 原样透传给模型 —— 能力缺口的语义只能在
  // 工具描述里讲清。描述必须明示：capabilityRefusal = 能力未知，不得推断、不得当作
  // 操作可用的证据；refused/unavailable 的类别不是零。
  it("the account overview description tells the model how to read capabilityRefusal and unread categories", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tool = (await client.listTools()).tools.find((entry) => entry.name === "payswap_get_account_overview");
    expect(tool?.description).toBeDefined();
    const description = tool?.description ?? "";
    expect(description).toMatch(/`capabilityRefusal`/);
    expect(description).toMatch(/UNKNOWN|unknown/);
    expect(description).toMatch(/never\s+infer them from balances, payment objects, customers or disputes/);
    expect(description).toMatch(/never\s+treat them as evidence that any operation is available/);
    expect(description).toMatch(/`refused` or `unavailable` was not read — never report it as zero or empty/);
    // 仍然只读、仍然经 broker（描述不承诺任何写面）。
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(description).toMatch(/Read-only\./);
  });

  // 2026-12-29，装好的应用：商户问 "Did booking AC-43 get paid in Example Pay?"，模型两次都去读
  // 账户详情（已安装 adapter 的账户在那里恒 read_back_unavailable），从不走 lookup 视图。
  it("the descriptions send a plain 'was this booking paid in <provider>' question to that adapter's lookup view", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tools = (await client.listTools()).tools;
    const overview = tools.find((entry) => entry.name === "payswap_get_account_overview")?.description ?? "";
    const status = tools.find((entry) => entry.name === "payswap_get_execution_status")?.description ?? "";
    // The detail view is refused for an adapter's account; the lookup view is the one that reads it.
    expect(overview).toMatch(/An installed adapter's account keeps no secret and answers `read_back_unavailable` there/);
    expect(overview).toMatch(/use the `lookup` view with that booking as the `paymentReference`, never the detail view/);
    // And the adapter is named by its id, not by the provider's display name (seen live: "Example Pay").
    expect(overview).toMatch(/name the adapter by the `providerId` its connected account carries/);
    expect(status).toMatch(/not the provider's display name/);
    // No record in PaySwap is not no payment at the provider.
    expect(status).toMatch(/look the booking number up through that provider's installed adapter with the `lookup` view/);
    expect(status).toMatch(/no visible receipt/);
    expect(status).toMatch(/history='outstanding'/);
    expect(status).toMatch(/merchantReference first, even in a fresh task/);
  });

  // 2027-01-02，装好的 Preview：plain 问题问一笔 Flutterwave 支付，模型为找 providerId 读了 workspace
  // 视图 —— 逐账户实读约 60 s，超过 bridge 读时限，同 seq 重试被 replay 守卫拒为 sequence_duplicate。
  // 发现账户必须走无参的脱敏连接清单（零 provider 读，携带 providerId）。
  it("the account overview description sends account discovery to the no-argument list, never the workspace view", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const overview = (await client.listTools()).tools.find((entry) => entry.name === "payswap_get_account_overview")?.description ?? "";
    // The no-argument call is the sanitized list: no provider read, and it carries the adapter's providerId.
    expect(overview).toMatch(/call this tool with no arguments first: the sanitized connection list \(connectionId, providerId, displayName, mode, status\) reads nothing from any provider/);
    expect(overview).toMatch(/the merchant never needs to know that id/);
    // The workspace view reads every connected account: comparison only, never discovery.
    expect(overview).toMatch(/Do not use the `workspace` view \(`workspace: \{\}`\) to find an account/);
    expect(overview).toMatch(/only when the merchant asks to compare several accounts at once/);
    expect(overview).not.toMatch(/For several accounts pass the `workspace` view instead/);
  });

  // 2026-12-29，装好的应用：十二次回答里七次让商户去 "Copy payment link"，而模拟的 adapter 没有这个
  // 动作；批准卡之后模型还要商户回来说 "I approved the card"。
  it("the descriptions offer no link the answer does not carry, and never ask the merchant to report an approval", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tools = (await client.listTools()).tools;
    for (const tool of tools) expect(tool.description ?? "").not.toMatch(/Copy payment link/i);
    const authorization = tools.find((entry) => entry.name === "payswap_request_authorization")?.description ?? "";
    const submit = tools.find((entry) => entry.name === "payswap_submit_provider_write")?.description ?? "";
    // Approval continues the request; the model reports it by waiting, never by asking.
    expect(authorization).toMatch(/the host continues the approved request by itself/);
    expect(authorization).toMatch(/never ask the merchant to report the approval/);
    expect(submit).toMatch(/waits for the merchant's decision/);
    expect(submit).toMatch(/never ask the merchant to report the approval/);
    // A payment is described as the host's answer describes it: simulated is said, actions are not invented.
    for (const description of [authorization, submit]) {
      expect(description).toMatch(/a simulated provider moves no real money/);
      expect(description).toMatch(/never offer a link or a button the answer does not carry/);
    }
    // The host's wait for a card's decision is bounded at 120 s; the agent's MCP client would
    // cut the call at its 30 s default unless the server entry carries a longer timeout.
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".zcode-plugin", "plugin.json"), "utf8")) as {
      mcpServers: { gateway: { timeoutMs?: number } };
    };
    expect(manifest.mcpServers.gateway.timeoutMs).toBeGreaterThanOrEqual(150_000);
  });
});

describe("typed refusals (P0 addendum §2.1 taxonomy)", () => {
  const cases: Array<{ env: NodeJS.ProcessEnv; code: "not_opted_in" | "not_connected" }> = [
    { env: {}, code: "not_opted_in" },
    { env: { [FINANCIAL_WORKSPACE_ENV]: "false" }, code: "not_opted_in" },
    { env: { [FINANCIAL_WORKSPACE_ENV]: "true" }, code: "not_connected" },
  ];
  for (const { env, code } of cases) {
    it(`every tool refuses ${code} when env is ${JSON.stringify(env)}`, async () => {
      const { client, server } = await connectClient(env);
      closer = async () => {
        await client.close();
        await server.close();
      };
      const inputs: Record<string, Record<string, unknown>> = {
        payswap_compile_intent: { description: "pay invoice INV-1" },
        payswap_check_eligibility: { intentId: "intent_1" },
        payswap_discover_routes: { intentId: "intent_1" },
        payswap_request_authorization: { intentId: "intent_1" },
        payswap_get_execution_status: { executionId: "exec_1" },
        payswap_get_account_overview: {},
        // P8 wave I-b：聚合模式（intentIds 缺席）是合法参数 —— 波 I-b seam 缺席
        // 时仍答快照三码终态拒绝（信封形状同款）。
        payswap_get_control_surface: {},
        // P8 §6：写工具带 **schema 合法**的请求 —— 未 opt-in / 未连接时，一笔形状合法的写
        // 同样被 typed 拒绝（门先于任何写面；写面永不因输入合法而越过门）。
        payswap_submit_provider_write: validWriteRequest(),
      };
      for (const tool of TOOL_NAMES) {
        const result = await client.callTool({ name: tool, arguments: inputs[tool] });
        expect(result.isError, `${tool} should not be a protocol error`).toBeFalsy();
        const text = (result.content as Array<{ type: string; text?: string }>).find(
          (entry) => entry.type === "text",
        )?.text;
        expect(text, `${tool} should return text content`).toBeTruthy();
        const envelope = JSON.parse(text as string);
        expect(envelope, `${tool} envelope shape`).toEqual({
          kind: "refused",
          refusal: { code, message: expect.any(String) },
        });
        expect(envelope.refusal.message.length, "refusal message is non-empty").toBeGreaterThan(0);
      }
    });
  }

  it("never conflates the two reachable codes", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "true" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const result = await client.callTool({
      name: "payswap_get_account_overview",
      arguments: {},
    });
    const envelope = JSON.parse(
      (result.content as Array<{ type: string; text?: string }>)[0].text as string,
    );
    expect(envelope.refusal.code).toBe("not_connected");
    expect(envelope.refusal.code).not.toBe("not_opted_in");
  });
});

describe("Class A informational surfaces (P0 addendum §1.6.0)", () => {
  it("serves every declared ui:// resource with the mcp-app mime", async () => {
    ensureWorkspacePanelDist();
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    for (const surface of SURFACES) {
      const resource = await client.readResource({ uri: surface.resourceUri });
      expect(resource.contents).toHaveLength(1);
      const entry = resource.contents[0];
      expect(entry.mimeType).toBe("text/html;profile=mcp-app");
      expect(entry, `${surface.id} serves text content`).toHaveProperty("text");
      expect(String((entry as { text?: string }).text)).toContain("PaySwap");
    }
  });

  it("P8 wave A3: the workspace resource is the built data page — skeleton anchors, no inlined financial data", async () => {
    ensureWorkspacePanelDist();
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const resource = await client.readResource({
      uri: SURFACES.find((s) => s.id === "workspace")!.resourceUri,
    });
    const html = String((resource.contents[0] as { text?: string }).text);
    // 页面骨架锚点（E2E 与宿主脚本都按这些锚点寻址）。
    expect(html).toContain("<h1>PaySwap Financial Workspace</h1>");
    expect(html).toContain("data-payswap-panel");
    expect(html).toContain("data-payswap-control-surface");
    expect(html).toContain('data-payswap-action="refresh"');
    // 构建期页面内联的是脚本（数据只在运行时经工具到达）—— **script 外**的静态 HTML
    // 永不携带任何回答/占位数据形状（内联 bundle 里的同名标识符是页面自身代码）。
    const markupOutsideScripts = html.replace(/<script>[\s\S]*?<\/script>/g, "<script></script>");
    expect(markupOutsideScripts).not.toMatch(
      /data-payswap-row-outcome|data-amount=|balance:\s*\$|amount:\s*\$|usd 0\.00/i,
    );
    // Class A 脚注原样（信息性纪律的文字面）。
    expect(html).toContain("informational only (Class A)");
  });

  it("panels stay informational: no authorization semantics, no financial data placeholders", () => {
    // route-plan / evidence 仍是静态骨架；workspace 自 A3 起由构建页面承载（上一行）。
    for (const surface of SURFACES.filter((entry) => entry.id !== "workspace")) {
      const html = renderPanelHtml(surface.id);
      const lowered = html.toLowerCase();
      // 信息性纪律（§1.6.0 Class A）：面板文案不携带授权动作语义。
      for (const forbidden of ["approve", "authorization card", "grant proposal", "confirm payment"]) {
        expect(lowered.includes(forbidden), `${surface.id} must not mention "${forbidden}"`).toBe(
          false,
        );
      }
      // 静态面不渲染任何占位金融数据。
      for (const forbidden of ["balance: $", "amount: $", "usd 0.00"]) {
        expect(lowered.includes(forbidden), `${surface.id} must not render placeholder data`).toBe(
          false,
        );
      }
      // 零外部依赖：无外链脚本/样式/图片。
      for (const forbidden of ["<script src", '<link rel="stylesheet"', "<img src=\"http"]) {
        expect(html.includes(forbidden), `${surface.id} must stay dependency-free`).toBe(false);
      }
    }
    // 静态渲染面对 workspace 永不回退（fail-closed —— 数据页面只有构建产物一条路径）。
    expect(() => renderPanelHtml("workspace")).toThrow(/built page/);
  });
});

// ---------------------------------------------------------------------------
// P5 wave W+（缺陷 7）：compile 工具的 inputSchema 曾是 v1 旧面（v2 物质字段
// senderConnectionId/recipientId/kind/purpose 不能被模型表达）—— live journey
// 2026-12-01：compile 恒答 sender-evidence 拒绝（空 senderConnectionId）。
// 1:1 结构映射法则（shared operations.ts 单一事实源）要求工具面随 wire schema
// 演化。RED 先行（本行在 base 断言失败）。
// ---------------------------------------------------------------------------

describe("compile tool inputSchema rides the v2 wire schema (P5 wave W+, defect 7)", () => {
  it("WW11 (RED at base: the tool surface is v1) — the compile inputSchema keeps the v1 five keys AND advertises the v2 evidence fields, so the model can express the material fields the compiler consumes", async () => {
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tool = (await client.listTools()).tools.find((entry) => entry.name === "payswap_compile_intent");
    expect(tool).toBeDefined();
    const schema = tool?.inputSchema as { properties?: Record<string, unknown> } | undefined;
    const keys = Object.keys(schema?.properties ?? {});
    // v1 五键不变（additive 版本化法则 —— v1 客户端面不破）。
    for (const v1Key of ["description", "amount", "currency", "recipient", "reference"]) {
      expect(keys, `v1 key '${v1Key}' must stay advertised`).toContain(v1Key);
    }
    // v2 物质字段（编译器消费的证据面 —— 模型必须能表达）。
    for (const v2Key of ["senderConnectionId", "recipientId", "kind", "purpose"]) {
      expect(keys, `v2 key '${v2Key}' must be advertised`).toContain(v2Key);
    }
    // 工具描述引导模型用 connectionId / recipientId 的证据语义。
    const description = tool?.description ?? "";
    expect(description).toMatch(/connectionId/);
    expect(description).toMatch(/verified-recipient|verified recipient evidence/);
  });

  it("first Windows MVP (2026-12-26) — the compile inputSchema describes its fields and the request tools state the path to the approval card", async () => {
    // Installed build `62494a59`: the model saw bare field names, guessed the kind and the
    // operation, and a merchant's plain "Create a $25 payment request" never raised a card.
    const { client, server } = await connectClient({ [FINANCIAL_WORKSPACE_ENV]: "false" });
    closer = async () => {
      await client.close();
      await server.close();
    };
    const tools = (await client.listTools()).tools;
    const compile = tools.find((entry) => entry.name === "payswap_compile_intent");
    const properties = (compile?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined)
      ?.properties;
    expect(properties?.kind?.description).toMatch(/send, collect, refund, convert, sweep, review/);
    expect(properties?.operation?.description).toContain("collections.create");
    expect(properties?.recipientId?.description).toMatch(/Omit it for a collection/);
    expect(properties?.senderConnectionId?.description).toMatch(/connectionId/);
    expect(compile?.description).toMatch(/kind 'collect', operation 'collections\.create'/);
    expect(compile?.description).toMatch(/continue with payswap_request_authorization/);
    const authorize = tools.find((entry) => entry.name === "payswap_request_authorization");
    expect(authorize?.description).toMatch(/payswap_submit_provider_write/);
    expect(authorize?.description).toMatch(/approves or denies/);
    expect(compile?.description).toContain("Never invent, omit or alter");
    expect(compile?.description).toContain("merchant to supply a distinct reference");
    expect(authorize?.description).toContain("existing_collection");
    expect(authorize?.description).toContain("Never submit, switch accounts or retry");
    expect(authorize?.description).toContain("collection_approval_pending");
    const submit = tools.find((entry) => entry.name === "payswap_submit_provider_write");
    expect(submit?.description).toContain(`"${PAYSWAP_OPERATION_CONTRACT_VERSION}"`);
    expect(submit?.description).toMatch(/never\s+repeats the provider write/);
  });
});

// ---------------------------------------------------------------------------
// P8 wave A2（shared CONTRACT「P8 wave A2」MCP tool 法则；§7.1 1:1 结构映射）：
// payswap_get_account_overview 宣告 additive 的 `workspace` 视图键 —— v1 键不动、仍只读、
// 描述讲清 workspace 视图的读法（行是 typed 的 —— refused/unavailable/failed 不是零或空；
// 无跨连接合计、无汇率换算）。工具的 inputSchema 就是 shared per-op params schema 本体
// （不是手写复本）：输入法则（互斥 / 重复 / 上限 / 未知键）在工具面即生效。
// RED（base 94655db5）：T1/T2 以断言失败呈现（无 workspace 键 / 描述不提 workspace）；
// T3 以「非法组合未被工具面拒绝」呈现；T4 是保存钉（base 与 GREEN 都过）。
// ---------------------------------------------------------------------------

describe("P8 wave A2 — the account overview tool advertises the workspace view (1:1 with the shared per-op params schema)", () => {
  async function overviewTool(env: Record<string, string> = { [FINANCIAL_WORKSPACE_ENV]: "false" }) {
    const { client, server } = await connectClient(env);
    closer = async () => {
      await client.close();
      await server.close();
    };
    return { client, tool: (await client.listTools()).tools.find((entry) => entry.name === "payswap_get_account_overview") };
  }

  it("A2-T1: the inputSchema advertises exactly {connectionId, lookup, workspace} with workspace = {connectionIds}, both closed (additionalProperties:false)", async () => {
    // P8.3：第三视图 `lookup` 加入顶层键集（闭集：恰三视图 —— 第四个视图在工具面不可表达）。
    const { tool } = await overviewTool();
    const schema = tool?.inputSchema as {
      properties?: Record<string, unknown>;
      additionalProperties?: boolean;
    };
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(["connectionId", "lookup", "workspace"]);
    expect(schema?.additionalProperties).toBe(false);
    const workspace = schema?.properties?.workspace as
      | {
          anyOf?: Array<{ properties?: Record<string, unknown>; additionalProperties?: boolean }>;
          properties?: Record<string, unknown>;
          additionalProperties?: boolean;
        }
      | undefined;
    expect(workspace).toBeDefined();
    const workspaceObject =
      workspace?.anyOf?.find((arm) => arm.properties !== undefined) ?? workspace;
    expect(Object.keys(workspaceObject?.properties ?? {})).toEqual(["connectionIds"]);
    expect(workspaceObject?.additionalProperties).toBe(false);
  });

  it("A2-T2: the description teaches the workspace view — the multi-account aggregate, typed rows (refused/unavailable/failed are never zero or empty), and no cross-connection totals or conversion", async () => {
    const { tool } = await overviewTool();
    const description = tool?.description ?? "";
    expect(description).toMatch(/`workspace`/);
    expect(description).toMatch(/workspace/i);
    expect(description).toMatch(/never\s+infer|never infer/i);
    expect(description).toMatch(/failed/);
    expect(description).toMatch(/no (cross-connection )?totals|never (sum|total|add up)/i);
    expect(description).toMatch(/no (currency )?conversion|never convert/i);
    // 既有读法教学原样保留（P3 修订行不回退）。
    expect(description).toMatch(/`refused` or `unavailable` was not read — never report it as zero or empty/);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  it("A2-T3: the tool face enforces the shared params law itself — the exclusive pair, duplicate ids, an over-limit list and scope-naming keys are refused before any broker call", async () => {
    const { client } = await overviewTool();
    const atLimit = Array.from({ length: 32 }, (_, index) => `conn-${index}`);
    for (const arguments_ of [
      { connectionId: "conn-a", workspace: {} },
      { workspace: { connectionIds: ["conn-a", "conn-a"] } },
      { workspace: { connectionIds: [...atLimit, "conn-32"] } },
      { workspace: { connectionIds: [""] } },
      { workspace: { principalId: "p-1" } },
      { workspace: {}, workspaceKey: "ws-other" },
      // P8.3：lookup 与另两视图互斥；lookup 的三键之外任何键（操作 / profile / 字段 / scope）
      // 都不是调用方可选的；空引用不是引用。
      { connectionId: "conn-a", lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42" } },
      { workspace: {}, lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42" } },
      { lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42", operation: "payouts.read" } },
      { lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42", profile: "payment-lookup-v1" } },
      { lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42", workspaceKey: "ws-other" } },
      { lookup: { providerId: "example-labs.example-pay", paymentReference: "" } },
      { lookup: { providerId: "example-labs.example-pay" } },
    ]) {
      const outcome = await client
        .callTool({ name: "payswap_get_account_overview", arguments: arguments_ })
        .then(
          (result) => result,
          (error: unknown) => ({ isError: true as const, validationRefusal: error }),
        );
      expect(outcome.isError, JSON.stringify(arguments_)).toBe(true);
    }
  });

  it("A2-T4 (preservation pin: green at base and GREEN) — a valid workspace request reaches the handler and answers the typed state refusal, never a protocol error", async () => {
    // S2（已 opt-in、无账户）→ not_connected（该视图的 v1 同类状态拒绝）。
    const { client } = await overviewTool({ [FINANCIAL_WORKSPACE_ENV]: "true" });
    for (const arguments_ of [{ workspace: {} }, { workspace: { connectionIds: ["conn-a"] } }]) {
      const result = await client.callTool({ name: "payswap_get_account_overview", arguments: arguments_ });
      expect(result.isError, JSON.stringify(arguments_)).toBeFalsy();
      const text = (result.content as Array<{ type: string; text?: string }>).find((entry) => entry.type === "text")?.text;
      expect(JSON.parse(text as string)).toEqual({
        kind: "refused",
        refusal: { code: "not_connected", message: expect.any(String) },
      });
    }
  });

  // -------------------------------------------------------------------------
  // P8.3（shared CONTRACT「P8.3 · The wire law of a read」）：lookup 视图 —— 按引用查一笔
  // 支付（经已安装 adapter）。工具的 inputSchema 仍是 shared per-op params schema 本体：
  // lookup 的输入法则 = `payswapAdapterLookupInputSchema` 三键（provider + reference +
  // 可选账户 —— 模型永不选择操作 / profile / 字段 / 目的地），在工具面即生效。
  // -------------------------------------------------------------------------

  it("P83-T1: the lookup view advertises exactly {providerId, paymentReference, connectionId}, closed — an operation, a profile or a field is not the model's to choose", async () => {
    const { tool } = await overviewTool();
    const schema = tool?.inputSchema as { properties?: Record<string, unknown> };
    const lookup = schema?.properties?.lookup as
      | {
          anyOf?: Array<{ properties?: Record<string, unknown>; additionalProperties?: boolean }>;
          properties?: Record<string, unknown>;
          additionalProperties?: boolean;
        }
      | undefined;
    expect(lookup).toBeDefined();
    const lookupObject = lookup?.anyOf?.find((arm) => arm.properties !== undefined) ?? lookup;
    expect(Object.keys(lookupObject?.properties ?? {})).toEqual(["providerId", "paymentReference", "connectionId"]);
    expect(lookupObject?.additionalProperties).toBe(false);
  });

  it("P83-T2: the description teaches the lookup — when to use it, that the answer carries only the release's fields, and that a refusal is reported as given", async () => {
    const { tool } = await overviewTool();
    const description = tool?.description ?? "";
    expect(description).toMatch(/`lookup` view instead/);
    expect(description).toMatch(/Did booking AC-42 get paid\?/);
    expect(description).toMatch(/only the fields that adapter's release requests/);
    expect(description).toMatch(/whether it is simulated/);
    // 停掉的 adapter 答不了新请求 —— 描述点名这两个码，并教模型把它照实报告。
    expect(description).toMatch(/`extension_paused` or `extension_removed`/);
    expect(description).toMatch(/`account_not_connected`/);
    expect(description).toMatch(/never as a payment status/);
    // 三视图互斥在描述里可读；既有读法教学原样保留。
    expect(description).toMatch(/Read-only\./);
    expect(description).toMatch(/`refused` or `unavailable` was not read — never report it as zero or empty/);
  });

  it("P83-T3 (preservation pin): a valid lookup request reaches the handler and answers the typed state refusal, never a protocol error", async () => {
    // S2（已 opt-in、无桥 / 无账户）→ not_connected（该视图的三码终态；桥缺席 = reader 缺席）。
    const { client } = await overviewTool({ [FINANCIAL_WORKSPACE_ENV]: "true" });
    const result = await client.callTool({
      name: "payswap_get_account_overview",
      arguments: { lookup: { providerId: "example-labs.example-pay", paymentReference: "AC-42" } },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text?: string }>).find((entry) => entry.type === "text")?.text;
    expect(JSON.parse(text as string)).toEqual({
      kind: "refused",
      refusal: { code: expect.stringMatching(/^not_connected$|^not_opted_in$/), message: expect.any(String) },
    });
  });
});
