/**
 * PaySwap 插件契约（Wave 1 骨架）。
 *
 * 纪律（P0 附录 §9，normative）：MCP server 进程不持有任何金融状态、凭据或账本访问。
 * 七个 `payswap_*` 工具是 thin proxy；真实数据与拒绝判定属于 host 侧 broker（附录 §3.2）。
 * Wave 1 没有 broker：refusal 判定基于启动时的 `PAYSWAP_FINANCIAL_WORKSPACE` env 快照
 * （来自 manifest `${user_config.financialWorkspace}` 解析），live-flip 语义（T2/T3）由
 * Wave 2 的 broker 实现——本文件的行为与 broker 语义结构等价（相同的 typed codes）。
 */

export const SERVER_NAME = "payswap";
export const PLUGIN_VERSION = "0.1.0";

/** `ui://` 资源的 MIME（mcp-app 契约，packages/shared/src/mcp-apps/contract.ts:10）。 */
export const PANEL_MIME_TYPE = "text/html;profile=mcp-app";

/** manifest `userConfig.financialWorkspace` 经 `${user_config.financialWorkspace}` 注入的 env 键。 */
export const FINANCIAL_WORKSPACE_ENV = "PAYSWAP_FINANCIAL_WORKSPACE";

/** 六读工具 + P8 §I-b 控制面工具（第七）+ P8 §6 写工具（第八，唯一非只读）（交付物 05 §9）；顺序即注册顺序。 */
export const TOOL_NAMES = [
  "payswap_compile_intent",
  "payswap_check_eligibility",
  "payswap_discover_routes",
  "payswap_request_authorization",
  "payswap_get_execution_status",
  "payswap_get_account_overview",
  // P8 wave I-b（2026-12-09）：闭集第八 op 的工具面（payswap_ 前缀 1:1 ——§7.1）。
  "payswap_get_control_surface",
  // P8 §6（New Task 写管线）：闭集第七 op 的工具面 —— 唯一非只读工具（payswap_ 前缀 1:1 ——§7.1）。
  "payswap_submit_provider_write",
] as const;
export type PayswapToolName = (typeof TOOL_NAMES)[number];

/**
 * 状态拒绝码（附录 §2.1，三个 typed code 不得混淆）：
 * - `not_opted_in`            S1：插件启用、用户未 opt-in（financialWorkspace=false）
 * - `not_connected`           S2：已 opt-in、尚无已连接账户
 * - `financial_mode_disabled` 残留调用：禁用/卸载前的旧会话（Wave 1 不可达——需要 broker
 *   绑定撤销；Wave 2+ 实现。此处仅定义类型保持三个 code 的单一事实源）
 */
export type PayswapRefusalCode = "not_opted_in" | "not_connected" | "financial_mode_disabled";

export interface PayswapRefusal {
  code: PayswapRefusalCode;
  message: string;
}

/**
 * bridge 失败（契约 w2-01 §6.2/§6.3 + ADR-10）：已验签的 §6.3 桥接错误与 child 侧
 * typed 失败（验签整封拒绝/无 hint/超限/连接失败/预算耗尽/取消）。`code` 的闭集单一
 * 事实源在 `@zcode/shared/payswap`（`PayswapBrokerErrorCode | PayswapBridgeClientFailureCode`）；
 * 桥接码与三码业务拒绝**永不混淆**（§6.2）。
 */
export interface PayswapBridgeFailure {
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * 所有 `payswap_*` 工具的统一响应信封：业务数据、typed refusal 或 typed bridge 失败，
 * 永不裸错误。`bridge_failure` 是 Wave-2 Step 7 起的第三种面（ADR-10）。
 */
export type PayswapToolEnvelope<T = unknown> =
  | { kind: "ok"; data: T }
  | { kind: "refused"; refusal: PayswapRefusal }
  | { kind: "bridge_failure"; failure: PayswapBridgeFailure };

/** Class A 信息性表面（附录 §1.6.0）：全部为 informational；authorization 卡是 Class B，
 * 由 host 渲染，永不声明在 `ui.surfaces[]`（N25）。 */
export const SURFACES = [
  {
    id: "workspace",
    resourceUri: "ui://payswap/workspace.html",
    title: { "en-US": "PaySwap Workspace", "zh-CN": "PaySwap 金融工作区" },
    icon: "wallet",
  },
  {
    id: "route-plan",
    resourceUri: "ui://payswap/route-plan.html",
    title: { "en-US": "Route Plan", "zh-CN": "路线计划" },
    icon: "route",
  },
  {
    id: "evidence",
    resourceUri: "ui://payswap/evidence.html",
    title: { "en-US": "Evidence", "zh-CN": "凭据与证据" },
    icon: "receipt",
  },
] as const;
export type PayswapSurfaceId = (typeof SURFACES)[number]["id"];

/** Wave 1 的快照式金融模式状态（env 解析结果）。 */
export function readFinancialWorkspaceSnapshot(env: NodeJS.ProcessEnv): boolean {
  return env[FINANCIAL_WORKSPACE_ENV] === "true";
}

/** Wave 1 的统一拒绝：未 opt-in → `not_opted_in`；已 opt-in 无账户 → `not_connected`。 */
export function snapshotRefusal(financialWorkspace: boolean): PayswapRefusal {
  return financialWorkspace
    ? {
        code: "not_connected",
        message:
          "PaySwap financial workspace is enabled, but no account is connected yet. " +
          "Connect a provider account before using financial tools.",
      }
    : {
        code: "not_opted_in",
        message:
          "PaySwap financial workspace is not enabled. Turn on the 'Financial workspace' " +
          "option in the PaySwap plugin settings, then try again.",
      };
}

/** 信封序列化（工具返回的 JSON 文本）。 */
export function envelopeText<T>(envelope: PayswapToolEnvelope<T>): string {
  return JSON.stringify(envelope);
}
