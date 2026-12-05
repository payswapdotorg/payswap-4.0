/**
 * PaySwap P8 wave A3 —— 工作区面板页面胶水接线电池（plugin CONTRACT「P8 wave A3」）。
 *
 * 被测对象是真实的 main.ts（DOM 容器与官方 App 以最小替身注入 —— node 环境，无
 * jsdom）：胶水只做「宿主事件 → 控制器 → 容器」的接线，判定全在 model/controller。
 * - W1 挂载：首帧 loading、data-payswap-started 标记、恰一次读取（工具名与参数逐字）。
 * - W2 宿主上下文变化（回归）：回答渲染后宿主推送 host-context-changed，页面仍是
 *   该回答 —— 不回退 loading、不重读。修复原因见 controller.test.ts C2（旧胶水自持
 *   一份不随读取更新的「last 视图」，宿主事件把回答重绘回 loading）。
 * - W3 手动 Refresh：点击刷新控件 = 一次新的读取（同步回到 loading）。
 * - W4 握手完成：以真实宿主 locale 重渲染当前视图（zh 宿主 → 中文首帧之后的视图）。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWorkspacePanel } from "./model.js";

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

/** 让挂载期间排入微任务（握手 then / 读取结果）全部落地。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 挂载真实页面胶水（每个用例独立模块实例）；返回真实容器与「宿主推送」入口。 */
async function mountPage(
  options: { answer?: () => Promise<unknown>; hostContext?: unknown } = {},
): Promise<{
  container: FakeContainer;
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
  const container: FakeContainer = {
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
  vi.stubGlobal(
    "document",
    {
      querySelector: (selector: string) =>
        selector === "[data-payswap-panel]" ? container : null,
    },
  );
  vi.stubGlobal("window", {});
  await import("./main.js");
  await settle();
  return {
    container,
    pushHostContext: (context) => fake.onhostcontextchanged?.(context),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("P8 wave A3 workspace panel page glue", () => {
  it("W1: mount paints loading, marks the page started and issues exactly one read of the PaySwap tool", async () => {
    const { container } = await mountPage();
    expect(container.attributes["data-payswap-started"]).toBe("true");
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "en"));
    expect(fake.callServerTool).toHaveBeenCalledTimes(1);
    expect(fake.callServerTool).toHaveBeenCalledWith({
      name: "payswap_get_account_overview",
      arguments: { workspace: {} },
    });
  });

  it("W2 (regression): a host-context change after the answer keeps the rendered answer — no loading, no re-read", async () => {
    const { container, pushHostContext } = await mountPage({
      answer: () => Promise.resolve(refusalResult("not_connected")),
    });
    const answerHtml = container.innerHTML;
    expect(answerHtml).toContain('data-payswap-refusal="not_connected"');
    pushHostContext({ locale: "en-US" });
    expect(container.innerHTML).toBe(answerHtml);
    pushHostContext({ displayMode: "fullscreen" });
    expect(container.innerHTML).toBe(answerHtml);
    expect(fake.callServerTool).toHaveBeenCalledTimes(1);
  });

  it("W3: the Refresh control issues a new read and paints loading synchronously", async () => {
    const { container } = await mountPage({
      answer: () => Promise.resolve(refusalResult("not_connected")),
    });
    expect(container.innerHTML).toContain('data-payswap-refusal="not_connected"');
    const click = container.clickListeners[0];
    expect(click).toBeTypeOf("function");
    click?.({
      target: {
        closest: (selector: string) =>
          selector === '[data-payswap-action="refresh"]' ? ({} as HTMLElement) : null,
      },
    });
    expect(fake.callServerTool).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "en"));
  });

  it("W4: once the handshake completes the current view is re-rendered in the real host locale", async () => {
    const { container } = await mountPage({ hostContext: { locale: "zh-CN" } });
    expect(container.innerHTML).toBe(renderWorkspacePanel({ state: "loading" }, "zh"));
    expect(fake.callServerTool).toHaveBeenCalledTimes(1);
  });

  it("W5: a non-refresh click inside the panel never issues a read", async () => {
    const { container } = await mountPage();
    const click = container.clickListeners[0];
    click?.({ target: { closest: () => null } });
    expect(fake.callServerTool).toHaveBeenCalledTimes(1);
  });

  it("W6: while the read is unanswered (host permission pending) the page stays on loading — no answer is ever fabricated", async () => {
    const { container, pushHostContext } = await mountPage();
    const loadingHtml = container.innerHTML;
    expect(loadingHtml).toContain('data-payswap-state="loading"');
    pushHostContext({ locale: "en-US" });
    expect(container.innerHTML).toBe(loadingHtml);
    await settle();
    expect(container.innerHTML).toBe(loadingHtml);
    expect(fake.callServerTool).toHaveBeenCalledTimes(1);
  });
});
