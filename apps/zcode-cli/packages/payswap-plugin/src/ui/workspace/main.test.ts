/**
 * PaySwap P8 wave A3 / I-b —— 工作区面板页面胶水接线电池（plugin CONTRACT
 * 「P8 wave A3」+「P8 wave I-b」）。
 *
 * 被测对象是真实的 main.ts（两个 DOM 容器与官方 App 以最小替身注入 —— node
 * 环境，无 jsdom）：胶水只做「宿主事件 → 控制器 → 容器」的接线，判定全在
 * model / controlSurfaceModel / controller。
 * - W1 挂载：两视图首帧 loading、data-payswap-started 标记、各恰一次读取
 *   （工具名与参数逐字 —— workspace 与 control surface 并列、独立读取）。
 * - W2 宿主上下文变化（回归）：回答渲染后宿主推送 host-context-changed，两个
 *   容器仍是各自回答 —— 不回退 loading、不重读。
 * - W3 手动 Refresh：workspace 刷新 = 一次新的 workspace 读取（同步回 loading）；
 *   控制面容器不受影响。
 * - W4 握手完成：以真实宿主 locale 重渲染两个当前视图（zh 宿主 → 中文）。
 * - W5 非刷新点击不触发读取。
 * - W6 未应答（宿主权限待确认）时两视图保持 loading —— 永不伪造回答。
 * - W7 控制面独立 Refresh：只重读 control surface 视图（workspace 不动）。
 * - W8 控制面拒绝整体替换已渲染条目：先经测试钩子注入条目，再读回 protected-data
 *   拒绝 —— 容器里零 item（已渲染条目即刻消失）。
 * - W9 测试钩子呈现的控制面视图同样是「当前视图」，宿主上下文变化重渲染它。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWorkspacePanel } from "./model.js";
import {
  renderControlSurfacePanel,
  type ControlSurfacePanelView,
} from "./controlSurfaceModel.js";
import type { PayswapControlSurfaceWireItem } from "@zcode/shared/payswap-control-surface";

const fake = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  getHostContext: vi.fn((): unknown => ({ locale: "en-US" })),
  callServerTool: vi.fn((): Promise<unknown> => new Promise(() => {})),
  onhostcontextchanged: undefined as ((context: unknown) => void) | undefined,
}));

vi.mock("@modelcontextprotocol/ext-apps", () => {
  class FakeApp {
    connect = fake.connect;
    getHostContext = fake.getHostContext;
    callServerTool = fake.callServerTool;
    set onhostcontextchanged(handler: ((context: unknown) => void) | undefined) {
      fake.onhostcontextchanged = handler;
    }
  }
  return { App: FakeApp };
});

interface FakeContainer {
  innerHTML: string;
  attributes: Record<string, string>;
  clickListeners: Array<(event: unknown) => void>;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

function makeContainer(): FakeContainer {
  return {
    innerHTML: "",
    attributes: {},
    clickListeners: [],
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    addEventListener(type, listener) {
      if (type === "click") this.clickListeners.push(listener);
    },
  };
}

function refusalResult(code: string): unknown {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ kind: "refused", refusal: { code, message: `typed ${code}` } }),
      },
    ],
  };
}

function controlSurfaceBasis(): PayswapControlSurfaceWireItem["basis"] {
  return {
    routePresent: true,
    recipientVerified: true,
    grantPresent: true,
    consentOutstanding: false,
    consentRefused: false,
    offerOutstanding: false,
    executionStage: "none",
    reconciliationVerdict: null,
    recipientRefusalCode: null,
  };
}

/** 让挂载期间排入微任务（握手 then / 读取结果）全部落地。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function refreshClick(container: FakeContainer): void {
  const click = container.clickListeners[0];
  expect(click).toBeTypeOf("function");
  click?.({
    target: {
      closest: (selector: string) =>
        selector === '[data-payswap-action="refresh"]' ? ({} as HTMLElement) : null,
    },
  });
}

/** 挂载真实页面胶水（每个用例独立模块实例）；返回两个真实容器与「宿主推送」入口。 */
async function mountPage(
  options: { answer?: () => Promise<unknown>; hostContext?: unknown } = {},
): Promise<{
  container: FakeContainer;
  controlSurface: FakeContainer;
  pushHostContext: (context: unknown) => void;
}> {
  vi.resetModules();
  // mockReset（而非 mockClear）：实现也逐用例重置 —— 宿主 locale / 工具回答不跨用例泄漏。
  fake.connect.mockReset();
  fake.connect.mockResolvedValue(undefined);
  fake.getHostContext.mockReset();
  fake.getHostContext.mockReturnValue(options.hostContext ?? { locale: "en-US" });
  fake.callServerTool.mockReset();
  // 缺省：工具调用悬置（宿主权限确认未应答时的真实形态）。
  fake.callServerTool.mockImplementation(options.answer ?? (() => new Promise(() => {})));
  fake.onhostcontextchanged = undefined;
  const container = makeContainer();
  const controlSurface = makeContainer();
  vi.stubGlobal("document", {
    querySelector: (selector: string) => {
      if (selector === "[data-payswap-panel]") return container;
      if (selector === "[data-payswap-control-surface]") return controlSurface;
      return null;
    },
  });
  vi.stubGlobal("window", {});
  await import("./main.js");
  await settle();
  return {
    container,
    controlSurface,
    pushHostContext: (context) => fake.onhostcontextchanged?.(context),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("P8 wave A3 / I-b workspace panel page glue", () => {
  it("W1: mount paints both loadings, marks both started and issues one read per view", async () => {
    const { container, controlSurface } = await mountPage();
    expect(container.attributes["data-payswap-started"]).toBe("true");
    expect(controlSurface.attributes["data-payswap-started"]).toBe("true");
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "en"));
    expect(controlSurface.innerHTML).toBe(renderControlSurfacePanel({ state: "loading" }, "en"));
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
    expect(fake.callServerTool).toHaveBeenCalledWith({
      name: "payswap_get_account_overview",
      arguments: { workspace: {} },
    });
    expect(fake.callServerTool).toHaveBeenCalledWith({
      name: "payswap_get_control_surface",
      arguments: {},
    });
  });

  it("W2 (regression): a host-context change after the answers keeps both rendered answers — no loading, no re-read", async () => {
    const { container, controlSurface, pushHostContext } = await mountPage({
      answer: () => Promise.resolve(refusalResult("not_connected")),
    });
    const workspaceHtml = container.innerHTML;
    const surfaceHtml = controlSurface.innerHTML;
    expect(workspaceHtml).toContain('data-payswap-refusal="not_connected"');
    expect(surfaceHtml).toContain('data-payswap-refusal="not_connected"');
    pushHostContext({ locale: "en-US" });
    expect(container.innerHTML).toBe(workspaceHtml);
    expect(controlSurface.innerHTML).toBe(surfaceHtml);
    pushHostContext({ displayMode: "fullscreen" });
    expect(container.innerHTML).toBe(workspaceHtml);
    expect(controlSurface.innerHTML).toBe(surfaceHtml);
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
  });

  it("W3: the workspace Refresh issues a new workspace read and leaves the control surface untouched", async () => {
    const { container, controlSurface } = await mountPage({
      answer: () => Promise.resolve(refusalResult("not_connected")),
    });
    const surfaceHtml = controlSurface.innerHTML;
    refreshClick(container);
    expect(fake.callServerTool).toHaveBeenCalledTimes(3);
    expect(fake.callServerTool).toHaveBeenLastCalledWith({
      name: "payswap_get_account_overview",
      arguments: { workspace: {} },
    });
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "en"));
    expect(controlSurface.innerHTML).toBe(surfaceHtml);
  });

  it("W4: once the handshake completes both current views are re-rendered in the real host locale", async () => {
    const { container, controlSurface } = await mountPage({ hostContext: { locale: "zh-CN" } });
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "zh"));
    expect(controlSurface.innerHTML).toBe(renderControlSurfacePanel({ state: "loading" }, "zh"));
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
  });

  it("W5: a non-refresh click inside either panel never issues a read", async () => {
    const { container, controlSurface } = await mountPage();
    const click = container.clickListeners[0];
    click?.({ target: { closest: () => null } });
    const surfaceClick = controlSurface.clickListeners[0];
    surfaceClick?.({ target: { closest: () => null } });
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
  });

  it("W6: while the reads are unanswered the page stays on loading — no answer is ever fabricated", async () => {
    const { container, controlSurface, pushHostContext } = await mountPage();
    const workspaceHtml = container.innerHTML;
    const surfaceHtml = controlSurface.innerHTML;
    expect(workspaceHtml).toContain('data-payswap-state="loading"');
    expect(surfaceHtml).toContain('data-payswap-state="loading"');
    pushHostContext({ locale: "en-US" });
    expect(container.innerHTML).toBe(workspaceHtml);
    expect(controlSurface.innerHTML).toBe(surfaceHtml);
    await settle();
    expect(container.innerHTML).toBe(workspaceHtml);
    expect(controlSurface.innerHTML).toBe(surfaceHtml);
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
  });

  it("W7: the control-surface Refresh re-reads only the control surface view", async () => {
    const { container, controlSurface } = await mountPage({
      answer: () => Promise.resolve(refusalResult("not_connected")),
    });
    const workspaceHtml = container.innerHTML;
    refreshClick(controlSurface);
    expect(fake.callServerTool).toHaveBeenCalledTimes(3);
    expect(fake.callServerTool).toHaveBeenLastCalledWith({
      name: "payswap_get_control_surface",
      arguments: {},
    });
    expect(controlSurface.innerHTML).toBe(renderControlSurfacePanel({ state: "loading" }, "en"));
    expect(container.innerHTML).toBe(workspaceHtml);
  });

  it("W8: a protected-data refusal replaces the whole rendered surface — zero items remain", async () => {
    const { controlSurface } = await mountPage({
      answer: () =>
        Promise.resolve({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                kind: "refused",
                refusal: {
                  code: "protected_data_revoked",
                  message: "consent revoked for this workspace",
                },
              }),
            },
          ],
        }),
    });
    // 先注入一个带条目的旧视图（模拟已渲染的数据），再手动刷新读回拒绝。
    const injected: ControlSurfacePanelView = {
      state: "control-surface",
      schemaVersion: 1,
      generatedAt: "2026-12-09T12:00:00.000Z",
      items: [
        {
          intentId: "intent-old",
          kind: "send",
          displayState: "authorized",
          basis: controlSurfaceBasis(),
        },
      ],
    };
    const hook = (
      globalThis as {
        window?: {
          renderPayswapControlSurfaceForTest?: (view: ControlSurfacePanelView) => void;
        };
      }
    ).window?.renderPayswapControlSurfaceForTest;
    expect(hook).toBeTypeOf("function");
    hook?.(injected);
    expect(controlSurface.innerHTML).toContain('data-payswap-intent-id="intent-old"');
    refreshClick(controlSurface);
    // 刷新后工具回答在微任务里落地（先同步呈现 loading，再整体替换为拒绝态）。
    await settle();
    expect(controlSurface.innerHTML).toContain('data-payswap-refusal="protected_data_revoked"');
    expect(controlSurface.innerHTML).not.toContain("intent-old");
    expect(controlSurface.innerHTML).not.toContain("data-payswap-intent-id");
  });

  it("W9: a control-surface view injected through the test hook is re-rendered by later host-context changes", async () => {
    const { controlSurface, pushHostContext } = await mountPage();
    const injected: ControlSurfacePanelView = {
      state: "control-surface",
      schemaVersion: 1,
      generatedAt: "2026-12-09T12:00:00.000Z",
      items: [
        {
          intentId: "intent-hook",
          kind: "send",
          displayState: "submitted",
          basis: {
            ...controlSurfaceBasis(),
            executionStage: "submitted",
          },
        },
      ],
    };
    (
      globalThis as {
        window?: {
          renderPayswapControlSurfaceForTest?: (view: ControlSurfacePanelView) => void;
        };
      }
    ).window?.renderPayswapControlSurfaceForTest?.(injected);
    expect(controlSurface.innerHTML).toBe(renderControlSurfacePanel(injected, "en"));
    pushHostContext({ locale: "zh-CN" });
    expect(controlSurface.innerHTML).toBe(renderControlSurfacePanel(injected, "zh"));
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
  });
});
