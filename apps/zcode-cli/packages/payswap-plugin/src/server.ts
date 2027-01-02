import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  payswapAccountOverviewParamsSchema,
  payswapControlSurfaceParamsSchema,
  payswapIntentCompileParamsSchema,
  payswapExecutionStatusParamsSchema,
  payswapSubmitProviderWriteParamsSchema,
} from "@zcode/shared/payswap";
import {
  PANEL_MIME_TYPE,
  SURFACES,
  TOOL_NAMES,
  envelopeText,
  readFinancialWorkspaceSnapshot,
  snapshotRefusal,
  type PayswapToolEnvelope,
  type PayswapToolName,
} from "./contract.ts";
import {
  armPayswapBridgeFromEnv,
  payswapBridgeResultEnvelopeText,
  sessionHintFromRequestMeta,
  toolToOp,
  traceFromRequestMeta,
} from "./bridge.ts";
import { renderPanelHtml } from "./panels.ts";

/**
 * PaySwap MCP server（Wave 2 Step 7：五键组在 env → 经认证 broker 桥的 thin proxy）。
 *
 * - 八个 `payswap_*` 工具全部注册（模型可见、无 `alwaysLoad` —— S1 的 upstream 默认
 *   deferral 语义，附录 §2 表格 S1 行；读工具带 `readOnlyHint`，两个写面不带 ——
 *   request_authorization 创建提案、P8 §6 的 submit_provider_write 经 host 动钱；写面永不
 *   伪装只读）。
 * - 三个 Class A `ui://` 面板资源（信息性；authorization 卡是 Class B，由 host 渲染——
 *   本 server 永不提供授权内容，N25）。
 * - **bridge 模式（§0 迁移）**：受信注入的五键组在 env 时，工具经 bridge 调 broker
 *   （op 1:1、params 原样、会话 hint 取 host 命名空间 `_meta`）；broker 的 live 三码
 *   法则回答成为工具结果。无五键组（S0b/S1/第三方直连）→ Wave-1 env 快照拒绝照旧
 *   （merged PR #3 的表面不变，保存纪律）。
 * - bridge 失败（§6.3 桥接码 + child 侧 typed 码）以 `kind:"bridge_failure"` 面呈，
 *   永不与三码业务拒绝混淆（§6.2）；stderr 日志只带 tool 名与 typed 码，零凭据材料（§11）。
 */

const REFUSAL_NOTE =
  "Use only PaySwap for payments. For missing details ask in plain text and wait for the user. " +
  "Never print or construct URLs, keys or provider identifiers. Describe a payment exactly as the host's answer does: " +
  "a simulated provider moves no real money, and only an answer that names a payer action offers one — never offer " +
  "a link or a button the answer does not carry. " +
  "Use only the same proposal to finish a request. Never create another proposal to retry. " +
  "Answers come from the authenticated host broker when the financial workspace is armed; otherwise a typed refusal is returned.";

export interface PayswapServerOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * P8 wave A3：workspace 表面的构建页面路径（dist/ui/workspace.html —— 构建期内联的
   * 数据页面）。缺省按本模块位置解析插件根目录；文件缺席 → 该资源 fail-closed 抛错
   * （永不回退到任何静态占位 —— 数据面板只有真实构建产物一条路径）。
   */
  workspacePanelPath?: string;
}

/** registerTool 回调的 extra 面（SDK RequestHandlerExtra 的最小投影）。 */
interface ToolCallExtra {
  signal?: AbortSignal;
  _meta?: unknown;
}

export function createPayswapServer(options: PayswapServerOptions = {}): McpServer {
  const server = new McpServer({ name: "payswap", version: "0.1.0" });
  const env = options.env ?? process.env;
  const financialWorkspace = readFinancialWorkspaceSnapshot(env);
  const refusal = snapshotRefusal(financialWorkspace);
  // Wave-2 §0 迁移：五键组在 env → bridge 武装；否则 Wave-1 快照拒绝臂照旧。
  const bridge = armPayswapBridgeFromEnv(env);

  const refusalResult = (tool: string) => {
    const envelope: PayswapToolEnvelope = { kind: "refused", refusal: { ...refusal } };
    process.stderr.write(`[payswap] ${tool}: refused ${refusal.code}\n`);
    return { content: [{ type: "text" as const, text: envelopeText(envelope) }] };
  };

  /** bridge 模式的统一工具面：op 1:1、hint/trace 取命名空间 `_meta`、结果信封化。 */
  const bridgedResult = async (tool: PayswapToolName, args: unknown, extra: ToolCallExtra) => {
    const trace = traceFromRequestMeta(extra._meta);
    const result = await bridge!.callOp(toolToOp(tool), (args ?? {}) as Record<string, unknown>, sessionHintFromRequestMeta(extra._meta), {
      ...(extra.signal ? { signal: extra.signal } : {}),
      ...(trace !== undefined ? { trace } : {}),
    });
    // §11 日志纪律：只带 tool 名与 typed 码（answered 的错误码或 client 失败码），零凭据材料。
    const note =
      result.kind === "answered"
        ? result.body.ok
          ? "answered"
          : `answered ${result.body.error.code}`
        : `failed ${result.code}`;
    process.stderr.write(`[payswap] ${tool}: bridge ${note}\n`);
    return { content: [{ type: "text" as const, text: payswapBridgeResultEnvelopeText(result) }] };
  };

  /** 每个工具的面：bridge 武装 → thin proxy；否则 Wave-1 快照拒绝。 */
  const toolHandler = (tool: PayswapToolName) => async (args: unknown, extra: ToolCallExtra) =>
    bridge === null ? refusalResult(tool) : bridgedResult(tool, args, extra);

  server.registerTool(
    TOOL_NAMES[0],
    {
      title: "Compile a payment intent",
      description:
        "Compile a natural-language payment description into a structured PaySwap intent. " +
        "Read-only analysis; never moves money. " +
        // First Windows MVP (2026-12-26): the request path is stated where the model reads
        // it. On the installed build a plain "create a $25 payment request" never reached
        // the approval card — the collection operation was never named on this surface.
        "For a booking collection, pass the merchant's exact booking number as reference. " +
        "Keep it unchanged across tasks. Never invent, omit or alter it to bypass a duplicate check. " +
        "A genuinely additional collection requires the merchant to supply a distinct reference and approve a new card. " +
        "To request a payment — a hosted-checkout collection into the connected account — " +
        "compile with kind 'collect', operation 'collections.create', the amount and " +
        "currency, and no recipientId. " +
        "To refund part of a payment the merchant received, compile with kind 'refund', " +
        "operation 'refunds.create', the amount and currency to return (never more than " +
        "the merchant asked for), senderConnectionId, and no recipientId; then request " +
        "authorization with originalPaymentReference = the original payment's exact " +
        "provider reference from its receipt. " +
        "Pass senderConnectionId = a connected account's connectionId from payswap_get_account_overview, " +
        "and recipientId only for a payment to a recipient the host has verified: " +
        "an identifier that resolves to verified-recipient evidence on the host " +
        "(a bare name like 'Paystack customer' is a claim, never evidence). " +
        "The input schema is the versioned compile_intent wire schema v2 (the v1 five keys stay). " +
        "A compiled intent is never an authorization: continue with payswap_request_authorization. " +
        REFUSAL_NOTE,
      // P5 wave W+（缺陷 7）：inputSchema 恰为 shared wire schema 的 shape（§7.1 1:1
      // 结构映射法则 —— 工具面随 wire schema 演化，永不手写复本）。v1 五键
      // description/amount/currency/recipient/reference 保留；v2 物质字段
      // （senderConnectionId/recipientId/kind/purpose/rail/…）自此可被模型表达。
      inputSchema: payswapIntentCompileParamsSchema.shape,
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[0]) as never,
  );

  server.registerTool(
    TOOL_NAMES[1],
    {
      title: "Check intent eligibility",
      description:
        "Check a compiled intent against connection capabilities and policy (AML classification, " +
        "restrictions). Read-only, optional analysis — it never authorizes or moves money. " +
        "A blocker noting that a provider capability has no PaySwap operation mapping reports " +
        "an uninterpreted capability, not evidence against the nominated operation; continue " +
        "with payswap_request_authorization. " + REFUSAL_NOTE,
      inputSchema: {
        intentId: z.string().min(1).describe("Identifier of the compiled intent."),
      },
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[1]) as never,
  );

  server.registerTool(
    TOOL_NAMES[2],
    {
      title: "Discover candidate routes",
      description:
        "List candidate provider routes for a compiled intent, always including the direct-route " +
        "baseline. Read-only. It answers intent_unknown for an intent that is not declared in " +
        "this broker scope (for example one only just compiled); that is not a connection or " +
        "financial-mode problem. " + REFUSAL_NOTE,
      inputSchema: {
        intentId: z.string().min(1).describe("Identifier of the compiled intent."),
      },
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[2]) as never,
  );

  server.registerTool(
    TOOL_NAMES[3],
    {
      title: "Request transaction authorization",
      description:
        "Ask the host to create a transaction-authorization grant proposal for an intent: the host " +
        "renders the authorization card (Class B) and the merchant approves or denies it there — " +
        "never a plugin surface, never the model. " +
        "Every payment request goes through this step: compile the intent (for a collection, " +
        "nominate operation 'collections.create'), call this tool with its intentId, then tell the " +
        "merchant to approve or deny only if proposal_issued. On existing_collection, show the existing " +
        "request or receipt, amount, reference and last recorded status. Identify test mode as simulated. " +
        "No new card was issued. Stop here. Never submit, switch accounts or retry to bypass this result. " +
        "For submitted, unknown or contradictory evidence, say do not resubmit and check the original payment. " +
        "For collection_approval_pending, direct them to the original task. For collection_reference_conflict, " +
        "check payment history and clarify with the merchant. " +
        "For a refund (the intent nominates refunds.create), pass originalPaymentReference: the exact " +
        "provider reference of the original payment from its receipt (payswap_get_execution_status). " +
        "If the merchant did not name which payment to refund, ask first — the host binds the card to " +
        "that payment and refuses an unknown reference typed. " +
        "After proposal_issued, the host continues the approved request by itself the moment the merchant approves — " +
        "never ask the merchant to report the approval. To report the outcome in this turn, call " +
        "payswap_submit_provider_write with this exact proposalId right away: it waits for the card's decision " +
        "and returns the same result the host produces. Otherwise say the card is waiting for their decision and stop. " +
        "If the merchant asked only for a preview or draft, stop before submission. " +
        "Returns a typed refusal unless a proposal can be created. " + REFUSAL_NOTE,
      inputSchema: {
        intentId: z.string().min(1).describe("Identifier of the compiled intent to authorize."),
        originalPaymentReference: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Provider reference of the original payment to refund (required for a refunds.create intent). " +
              "Take it from the payment's receipt — never invent or shorten it.",
          ),
      },
    },
    toolHandler(TOOL_NAMES[3]) as never,
  );

  server.registerTool(
    TOOL_NAMES[4],
    {
      title: "Get execution status",
      description:
        "For a PaySwap booking, check merchantReference first, even in a fresh task. " +
        "For payment history use history='all', or history='outstanding' for open requests, across this merchant's tasks. " +
        "Pass nextOffset back as offset with the same filters until absent. Keep separate receipts separate. " +
        "If several match, ask which one. Unknown or contradictory means do not resubmit. " +
        "Test mode never proves real funds moved. A missing match means no visible receipt. Older receipts may only be in their original task. " +
        "When a receipt names a provider paymentReference, use that exact reference for any requested provider check. " +
        "Only for a provider-side booking without a PaySwap match, look the booking number up through that provider's installed adapter with the `lookup` view " +
        "of payswap_get_account_overview using the `providerId` its connected account carries, not the provider's display name. " +
        "Pass the intentId of a submitted payment request to check whether it is still awaiting " +
        "payment or has been paid. " + REFUSAL_NOTE,
      inputSchema: {
        ...payswapExecutionStatusParamsSchema.shape,
        executionId: z.string().min(1).optional().describe("Identifier of a specific execution."),
        merchantReference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/).optional().describe("Merchant booking reference, such as AC-44."),
        intentId: z.string().min(1).optional().describe("Identifier of the owning intent."),
      },
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[4]) as never,
  );

  server.registerTool(
    TOOL_NAMES[5],
    {
      title: "Get account overview",
      description:
        "Redacted, evidence-based overview of connected financial accounts. " +
        // 2026-12-29：已安装 adapter 的账户没有秘密，详情视图恒 read_back_unavailable —— 商户问
        // "Did booking AC-43 get paid in Example Pay?" 时模型两次都读了详情，从不走 lookup。
        "The detail view is for built-in providers. An installed adapter's account keeps no " +
        "secret and answers `read_back_unavailable` there. For a PaySwap booking, check merchantReference " +
        "with payswap_get_execution_status before using any provider reference. When the merchant asks whether a " +
        "booking or payment was paid in a provider whose adapter is installed — 'Did booking " +
        "AC-43 get paid in Example Pay?' — use the `lookup` view with that booking as the " +
        "`paymentReference`, never the detail view, and name the adapter by the `providerId` its " +
        "connected account carries (the namespaced id, such as `example-labs.example-pay`), " +
        "never by the provider's display name. " +
        // 2027-01-02：装好的 Preview 上，plain 问题在发现账户时照旧句 "For several accounts pass the
        // `workspace` view instead" 读了 workspace 视图 —— 逐账户实读约 60 s，超过 bridge 的 30 s
        // 读时限，同 seq 重试被 replay 守卫拒为 sequence_duplicate。无参调用 = 脱敏连接清单
        //（零 provider 读，携带 providerId）：发现账户的第一步必须是它。
        "To find an account or the `providerId` of an installed adapter, call this tool " +
        "with no arguments first: the sanitized connection list (connectionId, providerId, " +
        "displayName, mode, status) reads nothing from any provider, so match the provider " +
        "the merchant named against `displayName` there and take its `providerId` — the " +
        "merchant never needs to know that id. " +
        "With no connectionId and exactly one connected account, its full detail " +
        "(balance, payment objects, customers, disputes — each with its own status) " +
        "is returned in the same answer; with several connected accounts only the " +
        "sanitized connection list is returned — ask the user to pick one and pass " +
        "its connectionId for the detail. The detail carries either `evidence` " +
        "(capabilities read back from the provider) or `capabilityRefusal` (the " +
        "provider exposes no capability surface: capabilities are UNKNOWN — never " +
        "infer them from balances, payment objects, customers or disputes, and never " +
        "treat them as evidence that any operation is available). A category that is " +
        "`refused` or `unavailable` was not read — never report it as zero or empty. " +
        "Do not use the `workspace` view (`workspace: {}`) to find an account: it reads every " +
        "connected account from its provider, one after another, and can take a minute. Use it " +
        "only when the merchant asks to compare several accounts at once: the unified " +
        "workspace overview — one typed row per connected account. A row that is `refused`, " +
        "`unavailable` or `failed` was not read — never report it as zero or empty; rows are " +
        "per account with no cross-connection totals and no currency conversion; expired and " +
        "revoked rows carry no data. " +
        // P8.3：lookup 视图 —— 按引用查一笔支付（经商户安装的 adapter）；三视图互斥。
        "To check one payment through an adapter the merchant installed, pass the `lookup` " +
        "view instead (`lookup: { providerId, paymentReference }`, plus `connectionId` when " +
        "that adapter has several accounts). For example, 'Did booking AC-42 get paid?' " +
        "uses lookup when AC-42 is the provider reference. " +
        "For a PaySwap booking, find the paymentReference with payswap_get_execution_status first. " +
        "The answer carries only the fields that adapter's release requests and says " +
        "whether it is simulated. A `refused` answer names its reason in `refusal.code` — " +
        "`extension_paused` or `extension_removed` when the adapter is paused or removed, " +
        "`account_not_connected` when it has no account — report it as given, never as a " +
        "payment status. " +
        "Read-only. " + REFUSAL_NOTE,
      // P8 wave A2：inputSchema = shared per-op params schema **本体**（§7.1 1:1 结构映射
      // —— 不是手写复本）：互斥 / 重复 / 上限 / 未知键的输入法则在工具面即生效，字段
      // 描述随 shared schema 进 JSON schema（单一事实源，永不漂移）。
      inputSchema: payswapAccountOverviewParamsSchema,
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[5]) as never,
  );


  server.registerTool(
    TOOL_NAMES[6],
    {
      title: "Get money-movement control surface",
      description:
        "Project the unified money-movement control surface for the resolved scope: one typed row " +
        "per durable intent with an eleven-state display vocabulary (candidate-route floor, " +
        "evidence-backed, offer/consent outstanding, authorized, execution stages, reconciled, " +
        "indeterminate, consent-refused) and a nine-domain machine-readable basis. This is a " +
        "read-only projection of host-held authorities — it never recomputes eligibility, ranks, " +
        "moves money or fabricates authorization; an execution_not_provisioned stage stays the " +
        "honest execution answer. With no intentIds every durable intent in the scope is projected " +
        "(an empty aggregate answers not_connected); an explicit intentIds list (1-64, no duplicates) " +
        "only narrows the projection and never widens scope access. " + REFUSAL_NOTE,
      // P8 wave I-b：inputSchema = shared per-op params schema 本体（§7.1 1:1 结构映射
      // —— 单一事实源）：strict unknown-key 拒绝在工具面即生效（模型永不自定访问
      // 范围、永不供权威快照）。
      inputSchema: payswapControlSurfaceParamsSchema,
      annotations: { readOnlyHint: true },
    },
    toolHandler(TOOL_NAMES[6]) as never,
  );
  server.registerTool(
    TOOL_NAMES[7],
    {
      title: "Submit a provider write operation",
      description:
        "Submit an approved PaySwap provider write operation (the New Task write path) to the " +
        "host execution authority. Two accepted forms. (1) Preferred after a card: " +
        '{"contractVersion", "proposalId"} with contractVersion "' + PAYSWAP_OPERATION_CONTRACT_VERSION +
        '" — pass the proposalId ' +
        "returned by payswap_request_authorization, and call it right away while the card is pending: the host " +
        "waits for the merchant's decision (up to two minutes) and executes only after approval — one execution, " +
        "the same the host continues by itself when you do not call. On approval_required the card is still " +
        "undecided and the host will continue it by itself once approved: say so and stop; never ask the merchant " +
        "to report the approval. On denial stop. For other operations wait for approval before calling. " +
        "the host itself derives every binding fact (route, leg, account, amount, grant, " +
        "idempotency key) from the approved proposal — never fabricate any other field. " +
        "Submitting the same approved proposal again is answered from the ledger and never " +
        "repeats the provider write. " +
        "(2) The versioned operation request contract (closed schema): every field must " +
        "reference host-issued facts — intent/route/leg binding, authorization and approval " +
        "references, and the idempotency key derived from the authorization tuple. Never " +
        "fabricate any field; never pass credentials, raw provider endpoints or unverified " +
        "beneficiary claims. The typed answer reports the outcome (refused / " +
        "approval_required / halted / executed / reconciled) with an honest final status: " +
        "provider acknowledgement is never settlement, an unknown outcome is never a " +
        "failure, and a contradiction always needs operator review. " +
        "This tool can move money within the authorized scope — it is never read-only. " +
        REFUSAL_NOTE,
      // P8 §6 + J-MVP-1：inputSchema = 续接 ∪ 全量契约（§7.1 1:1 结构映射 —— 不是手写
      // 复本）：closed strict 的输入法则在工具面即生效（模型可带的面 = 契约面；无 raw
      // endpoint 参数、无凭据键）。
      inputSchema: payswapSubmitProviderWriteParamsSchema,
    },
    toolHandler(TOOL_NAMES[7]) as never,
  );

  for (const surface of SURFACES) {
    server.registerResource(
      surface.id,
      surface.resourceUri,
      { mimeType: PANEL_MIME_TYPE },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: PANEL_MIME_TYPE,
            text:
              surface.id === "workspace"
                ? readWorkspacePanelHtml(options.workspacePanelPath)
                : renderPanelHtml(surface.id),
          },
        ],
      }),
    );
  }

  return server;
}

/**
 * P8 wave A3：workspace 表面 = 构建期打包的数据页面（dist/ui/workspace.html，页面
 * 脚本已内联）。读盘失败 fail-closed（资源读取抛错）—— 永不回退静态占位，永不内联
 * 任何金融数据（数据只由页面经工具调用在运行时取得）。
 */
function readWorkspacePanelHtml(pathOverride: string | undefined): string {
  // src/server.ts（vitest）与 dist/server.mjs（bundle）都在包根的下一层 —— 父目录即包根。
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = join(moduleDir, "..");
  const panelPath = pathOverride ?? join(packageRoot, "dist", "ui", "workspace.html");
  try {
    return readFileSync(panelPath, "utf8");
  } catch (error) {
    throw new Error(
      `payswap workspace panel page is missing (${panelPath}) — run the plugin build (scripts/build.mjs); ` +
        `the data panel is never served from a static fallback. Cause: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
