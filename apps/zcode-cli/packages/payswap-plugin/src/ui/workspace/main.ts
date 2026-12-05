/**
 * PaySwap 工作区面板页面胶水（P8 wave A3）—— 官方 MCP Apps `App` 连接 → 调用
 * `payswap_get_account_overview`（workspace 视图）→ 视图模型渲染 → 刷新按钮。
 *
 * 法则边界（plugin CONTRACT「P8 wave A3」）：本文件只做 connect/调用/渲染——全部
 * 判定（法则校验、三码呈现、转义、逐字金额）在纯视图模型 model.ts；零持久化
 * （不写 widgetState / storage）；唯一交互是手动 Refresh（无轮询、无自动重试）。
 * 工具调用沿 MCP Apps 规范走宿主桥（页面只调自己插件的 server —— 宿主侧 scope
 * 绑定），工具回答的错误/畸形由模型 typed 化，本文件永不解析工具回答。
 */

import { App } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import {
  WORKSPACE_TOOL_ARGUMENTS,
  WORKSPACE_TOOL_NAME,
  localeFromHostContext,
  renderWorkspacePanel,
  workspaceViewFromToolResult,
  type WorkspacePanelLocale,
  type WorkspacePanelView,
} from "./model.js";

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

let locale: WorkspacePanelLocale = "en";
let refreshBound = false;

function render(view: WorkspacePanelView): void {
  container.innerHTML = renderWorkspacePanel(view, locale);
}

function bindRefresh(): void {
  if (refreshBound) return;
  refreshBound = true;
  container.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest<HTMLElement>('[data-payswap-action="refresh"]')) void read();
  });
}

async function read(): Promise<void> {
  render({ state: "loading" });
  try {
    const result = await app.callServerTool({
      name: WORKSPACE_TOOL_NAME,
      arguments: { ...WORKSPACE_TOOL_ARGUMENTS },
    });
    render(workspaceViewFromToolResult(result));
  } catch (error) {
    // 传输/宿主拒绝等异常路径同样是 typed「无法读取」态（永不裸错误、永不部分数据）。
    render({
      state: "unavailable",
      reason: "transport",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

const app = new App({ name: "payswap-workspace-panel", version: "0.1.0" }, {}, { autoResize: false });
app.onhostcontextchanged = (context: McpUiHostContext) => {
  locale = localeFromHostContext(context);
  renderLast();
};

let last: WorkspacePanelView | null = null;
function renderLast(): void {
  if (last) render(last);
}

// 测试钩子（E2E/单测可注入视图状态而不走宿主握手；生产路径永不触达）。
window.renderPayswapWorkspaceForTest = (view) => {
  last = view;
  render(view);
};

bindRefresh();
render(last = { state: "loading" });
void app
  .connect()
  .then(() => {
    locale = localeFromHostContext(app.getHostContext());
    renderLast();
  })
  .catch(() => {
    /* 握手失败保持 loading —— 宿主重载页面时会重新连接。 */
  });
void read();
