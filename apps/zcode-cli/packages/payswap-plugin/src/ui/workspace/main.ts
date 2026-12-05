/**
 * PaySwap 工作区面板页面胶水（P8 wave A3）—— 官方 MCP Apps `App` 连接 → 调用
 * `payswap_get_account_overview`（workspace 视图）→ 视图模型渲染 → 刷新按钮。
 *
 * 法则边界（plugin CONTRACT「P8 wave A3」）：本文件只做 connect/调用/渲染——全部
 * 判定（法则校验、三码呈现、转义、逐字金额）在纯视图模型 model.ts；「当前视图」
 * 状态机在纯控制器 controller.ts（宿主上下文变化只重渲染当前视图）；零持久化
 * （不写 widgetState / storage）；唯一交互是手动 Refresh（无轮询、无自动重试）。
 * 工具调用沿 MCP Apps 规范走宿主桥（页面只调自己插件的 server —— 宿主侧 scope
 * 绑定；上游法则「UI 调用复用工具授权路径」—— 默认权限模式下宿主先向用户发起
 * 工具权限确认，批准前本页拿不到任何回答，loading 态照实呈现），工具回答的
 * 错误/畸形由模型 typed 化，本文件永不解析工具回答。
 */

import { App } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import {
  WORKSPACE_TOOL_ARGUMENTS,
  WORKSPACE_TOOL_NAME,
  localeFromHostContext,
} from "./model.js";
import { createWorkspacePanelController } from "./controller.js";
import type { WorkspacePanelView } from "./model.js";

declare global {
  interface Window {
    renderPayswapWorkspaceForTest?: (view: WorkspacePanelView) => void;
  }
}

function requirePanelContainer(): HTMLElement {
  const found = document.querySelector<HTMLElement>("[data-payswap-panel]");
  if (!found) throw new Error("payswap workspace page: panel container is missing");
  return found;
}

const container: HTMLElement = requirePanelContainer();
// 模板里的静态启动错误钩子只对「首次渲染前」的崩溃负责；这里先标记启动成功。
container.setAttribute("data-payswap-started", "true");

const app = new App({ name: "payswap-workspace-panel", version: "0.1.0" }, {}, { autoResize: false });
const controller = createWorkspacePanelController({
  callTool: () =>
    app.callServerTool({ name: WORKSPACE_TOOL_NAME, arguments: { ...WORKSPACE_TOOL_ARGUMENTS } }),
  render: (html) => {
    container.innerHTML = html;
  },
});

// 宿主上下文变化（locale / display mode / 布局等）由控制器以最新 locale 重渲染
// **当前视图** —— 永不回退 loading、永不自动重读。
app.onhostcontextchanged = (context: McpUiHostContext) =>
  controller.hostContextChanged(localeFromHostContext(context));

// 测试钩子（E2E/单测可注入视图状态而不走宿主握手；生产路径永不触达）。
window.renderPayswapWorkspaceForTest = (view) => controller.show(view);

container.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest<HTMLElement>('[data-payswap-action="refresh"]')) void controller.read();
});

// 首帧（胶水负责）；握手完成后以真实宿主 locale 重渲染当前视图。
controller.show({ state: "loading" });
void app
  .connect()
  .then(() => {
    controller.hostContextChanged(localeFromHostContext(app.getHostContext()));
  })
  .catch(() => {
    /* 握手失败保持 loading —— 宿主重载页面时会重新连接。 */
  });
void controller.read();
