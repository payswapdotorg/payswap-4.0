/**
 * PaySwap 工作区面板页面控制器（P8 wave A3；P8 wave I-b 泛化）—— 纯状态机、
 * 零 DOM、零 IO：「当前视图」的唯一 owner。页面胶水（main.ts）只负责把宿主事件
 * 接到这里、把渲染结果写进容器。
 *
 * 法则（plugin CONTRACT「P8 wave A3」+「P8 wave I-b」）：
 *  - 读取：同步进入 loading → 调用工具 → 工具回答经注入的 typed 化器转成视图后
 *    渲染；调用抛错 = typed unavailable（transport）—— 永不裸错误、永不部分数据。
 *  - 宿主上下文变化（locale 等）只以新 locale 重渲染**当前视图** —— 永不回退
 *    loading、永不自动重读（面板法则「仅手动刷新」）。
 *  - 仅最新一次读取可呈现（较早发起、较晚返回的调用不得覆盖更新的回答）。
 *  - 零持久化：视图只存在于本控制器实例。
 *
 * 泛化原因（I-b）：workspace 视图与 control-surface 视图**并列但独立读取** ——
 * 两份控制器共享同一状态机法则（含 newest-read guard），只是解析器与渲染器不同。
 * workspace 工厂保持 A3 的既有 API 不变；控制面工厂是 I-b 的第二个实例。
 */

import {
  renderWorkspacePanel,
  workspaceViewFromToolResult,
  type WorkspacePanelLocale,
  type WorkspacePanelView,
} from "./model.js";
import {
  controlSurfaceViewFromToolResult,
  renderControlSurfacePanel,
  type ControlSurfacePanelView,
} from "./controlSurfaceModel.js";

export interface PanelControllerDependencies<V> {
  /** 调用对应视图的工具；返回原始工具回答。 */
  callTool: () => Promise<unknown>;
  /** 工具回答 → 视图（typed 化；实现必须永不抛出）。 */
  viewFromToolResult: (result: unknown) => V;
  /** 视图 + locale → HTML。 */
  renderView: (view: V, locale: WorkspacePanelLocale) => string;
  /** 把渲染结果写进容器（DOM 写入是胶水的职责）。 */
  render: (html: string) => void;
  /** 构造后的当前视图（首帧由胶水负责 —— 构造零渲染副作用）。 */
  initialView: V;
  /** 每次读取同步进入的 loading 视图。 */
  loadingView: V;
  /** 调用抛错时的 typed transport 视图。 */
  viewFromError: (detail: string) => V;
}

export interface PanelController<V> {
  /** 发起一次读取（页面挂载 / 用户 Refresh）。 */
  read(): Promise<void>;
  /** 宿主上下文变化：以最新 locale 重渲染当前视图。 */
  hostContextChanged(locale: WorkspacePanelLocale): void;
  /** 当前视图（只读探测）。 */
  view(): V;
  /** 直接呈现一个视图（测试钩子 —— 不经工具调用）。 */
  show(view: V): void;
}

export type WorkspacePanelController = PanelController<WorkspacePanelView>;
export type ControlSurfacePanelController = PanelController<ControlSurfacePanelView>;

export function createPanelController<V>(
  deps: PanelControllerDependencies<V>,
): PanelController<V> {
  let locale: WorkspacePanelLocale = "en";
  // 「当前视图」只有这一份：首帧 loading、工具回答、typed unavailable 与测试钩子
  // 注入的视图都经 present() 写入 —— 宿主上下文变化重渲染的就是它（不存在第二份
  // 不随读取更新的「last」）。拒绝态同样整体替换（I-b：items 归零，零数据副本）。
  let current: V = deps.initialView;
  let readSequence = 0;
  const paint = (): void => deps.render(deps.renderView(current, locale));
  const present = (view: V): void => {
    current = view;
    paint();
  };
  return {
    show: present,
    view() {
      return current;
    },
    hostContextChanged(next) {
      locale = next;
      paint();
    },
    async read() {
      // 仅最新一次读取可呈现：较早发起、较晚返回的调用不得覆盖更新的回答。
      const sequence = ++readSequence;
      present(deps.loadingView);
      try {
        const answer = await deps.callTool();
        if (sequence === readSequence) present(deps.viewFromToolResult(answer));
      } catch (error) {
        // 传输/宿主拒绝等异常路径同样是 typed「无法读取」态（永不裸错误、永不部分数据）。
        if (sequence === readSequence) {
          present(deps.viewFromError(error instanceof Error ? error.message : String(error)));
        }
      }
    },
  };
}

/** A3 既有工厂（API 不变）：workspace 视图的解析 / 渲染。 */
export function createWorkspacePanelController(deps: {
  callTool: () => Promise<unknown>;
  render: (html: string) => void;
}): WorkspacePanelController {
  return createPanelController<WorkspacePanelView>({
    ...deps,
    viewFromToolResult: workspaceViewFromToolResult,
    renderView: renderWorkspacePanel,
    initialView: { state: "loading" },
    loadingView: { state: "loading" },
    viewFromError: (detail) => ({ state: "unavailable", reason: "transport", detail }),
  });
}

/** I-b 工厂：control-surface 视图的解析 / 渲染（与 workspace 独立读取）。 */
export function createControlSurfacePanelController(deps: {
  callTool: () => Promise<unknown>;
  render: (html: string) => void;
}): ControlSurfacePanelController {
  return createPanelController<ControlSurfacePanelView>({
    ...deps,
    viewFromToolResult: controlSurfaceViewFromToolResult,
    renderView: renderControlSurfacePanel,
    initialView: { state: "loading" },
    loadingView: { state: "loading" },
    viewFromError: (detail) => ({ state: "unavailable", reason: "transport", detail }),
  });
}
