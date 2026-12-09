/**
 * PaySwap 工作区面板页面胶水（P8 wave A3；P8 wave I-b 增补控制面视图）——
 * 官方 MCP Apps `App` 连接 → 调用 `payswap_get_account_overview`（workspace 视图）
 * 与 `payswap_get_control_surface`（control-surface 视图）——**并列、独立读取** →
 * 各自的视图模型渲染 → 各自的刷新按钮。
 *
 * 法则边界（plugin CONTRACT「P8 wave A3」+「P8 wave I-b」）：本文件只做
 * connect/调用/渲染——全部判定（法则校验、typed 呈现、十一态与九域 basis 呈现、
 * 转义）在纯视图模型 model.ts / controlSurfaceModel.ts；「当前视图」状态机在纯控制器
 * controller.ts（宿主上下文变化只重渲染当前视图；两份视图各有独立 newest-read
 * guard）；零持久化（不写 widgetState / storage）；唯一交互是手动 Refresh
 * （无轮询、无自动重试）。工具调用沿 MCP Apps 规范走宿主桥（页面只调自己插件的
 * server —— 宿主侧 scope 绑定；上游法则「UI 调用复用工具授权路径」—— 默认权限
 * 模式下宿主先向用户发起工具权限确认，批准前本页拿不到任何回答，loading 态照实
 * 呈现），工具回答的错误/畸形由模型 typed 化，本文件永不解析工具回答。
 */

import { App } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import {
  WORKSPACE_TOOL_ARGUMENTS,
  WORKSPACE_TOOL_NAME,
  localeFromHostContext,
  type WorkspacePanelView,
} from "./model.js";
import {
  CONTROL_SURFACE_TOOL_ARGUMENTS,
  CONTROL_SURFACE_TOOL_NAME,
  type ControlSurfacePanelView,
} from "./controlSurfaceModel.js";
import {
  createControlSurfacePanelController,
  createWorkspacePanelController,
} from "./controller.js";

declare global {
  interface Window {
    renderPayswapWorkspaceForTest?: (view: WorkspacePanelView) => void;
    renderPayswapControlSurfaceForTest?: (view: ControlSurfacePanelView) => void;
  }
}

function requirePanelContainer(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`payswap workspace page: panel container is missing (${selector})`);
  return found;
}

const container: HTMLElement = requirePanelContainer("[data-payswap-panel]");
const controlSurfaceContainer: HTMLElement = requirePanelContainer(
  "[data-payswap-control-surface]",
);
// 模板里的静态启动错误钩子只对「首次渲染前」的崩溃负责；这里先标记启动成功。
container.setAttribute("data-payswap-started", "true");
controlSurfaceContainer.setAttribute("data-payswap-started", "true");

const app = new App({ name: "payswap-workspace-panel", version: "0.1.0" }, {}, { autoResize: false });
const controller = createWorkspacePanelController({
  callTool: () =>
    app.callServerTool({ name: WORKSPACE_TOOL_NAME, arguments: { ...WORKSPACE_TOOL_ARGUMENTS } }),
  render: (html) => {
    container.innerHTML = html;
  },
});
// I-b：控制面是独立读取（独立手动刷新、独立 newest-read guard）—— 与 workspace
// 视图并列呈现，拒绝态只替换自己的容器（items 归零），互不覆盖。
const controlSurfaceController = createControlSurfacePanelController({
  callTool: () =>
    app.callServerTool({
      name: CONTROL_SURFACE_TOOL_NAME,
      arguments: { ...CONTROL_SURFACE_TOOL_ARGUMENTS },
    }),
  render: (html) => {
    controlSurfaceContainer.innerHTML = html;
  },
});

// 宿主上下文变化（locale / display mode / 布局等）由控制器以最新 locale 重渲染
// **当前视图** —— 永不回退 loading、永不自动重读（两份视图各自重渲染）。
app.onhostcontextchanged = (context: McpUiHostContext) => {
  const locale = localeFromHostContext(context);
  controller.hostContextChanged(locale);
  controlSurfaceController.hostContextChanged(locale);
};

// 测试钩子（E2E/单测可注入视图状态而不走宿主握手；生产路径永不触达）。
window.renderPayswapWorkspaceForTest = (view) => controller.show(view);
window.renderPayswapControlSurfaceForTest = (view) => controlSurfaceController.show(view);

container.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest<HTMLElement>('[data-payswap-action="refresh"]')) void controller.read();
});
controlSurfaceContainer.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest<HTMLElement>('[data-payswap-action="refresh"]')) {
    void controlSurfaceController.read();
  }
});

// 首帧（胶水负责）；握手完成后以真实宿主 locale 重渲染当前视图。
controller.show({ state: "loading" });
controlSurfaceController.show({ state: "loading" });
void app
  .connect()
  .then(() => {
    const locale = localeFromHostContext(app.getHostContext());
    controller.hostContextChanged(locale);
    controlSurfaceController.hostContextChanged(locale);
  })
  .catch(() => {
    /* 握手失败保持 loading —— 宿主重载页面时会重新连接。 */
  });
void controller.read();
void controlSurfaceController.read();
