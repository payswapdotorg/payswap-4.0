/**
 * PaySwap 工作区面板页面控制器（P8 wave A3）—— 纯状态机、零 DOM、零 IO：
 * 「当前视图」的唯一 owner。页面胶水（main.ts）只负责把宿主事件接到这里、把
 * 渲染结果写进容器。
 *
 * 法则（plugin CONTRACT「P8 wave A3」）：
 *  - 读取：同步进入 loading → 调用工具 → 工具回答经 model typed 化后渲染；调用
 *    抛错 = typed unavailable（transport）—— 永不裸错误、永不部分数据。
 *  - 宿主上下文变化（locale 等）只以新 locale 重渲染**当前视图** —— 永不回退
 *    loading、永不自动重读（面板法则「仅手动刷新」）。
 *  - 零持久化：视图只存在于本控制器实例。
 */

import {
  renderWorkspacePanel,
  workspaceViewFromToolResult,
  type WorkspacePanelLocale,
  type WorkspacePanelView,
} from "./model.js";

export interface WorkspacePanelControllerDependencies {
  /** 调用 payswap_get_account_overview（workspace 视图）；返回原始工具回答。 */
  callTool: () => Promise<unknown>;
  /** 把渲染结果写进容器（DOM 写入是胶水的职责）。 */
  render: (html: string) => void;
}

export interface WorkspacePanelController {
  /** 发起一次读取（页面挂载 / 用户 Refresh）。 */
  read(): Promise<void>;
  /** 宿主上下文变化：以最新 locale 重渲染当前视图。 */
  hostContextChanged(locale: WorkspacePanelLocale): void;
  /** 当前视图（只读探测）。 */
  view(): WorkspacePanelView;
  /** 直接呈现一个视图（测试钩子 —— 不经工具调用）。 */
  show(view: WorkspacePanelView): void;
}

export function createWorkspacePanelController(
  deps: WorkspacePanelControllerDependencies,
): WorkspacePanelController {
  let locale: WorkspacePanelLocale = "en";
  let last: WorkspacePanelView = { state: "loading" };
  const paint = (view: WorkspacePanelView): void =>
    deps.render(renderWorkspacePanel(view, locale));
  const renderLast = (): void => {
    paint(last);
  };
  return {
    show(view) {
      last = view;
      paint(view);
    },
    view() {
      return last;
    },
    hostContextChanged(next) {
      locale = next;
      renderLast();
    },
    async read() {
      paint({ state: "loading" });
      try {
        paint(workspaceViewFromToolResult(await deps.callTool()));
      } catch (error) {
        // 传输/宿主拒绝等异常路径同样是 typed「无法读取」态（永不裸错误、永不部分数据）。
        paint({
          state: "unavailable",
          reason: "transport",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
