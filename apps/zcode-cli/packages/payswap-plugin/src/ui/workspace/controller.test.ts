/**
 * PaySwap P8 wave A3 —— 工作区面板页面控制器电池（plugin CONTRACT「P8 wave A3」）。
 *
 * 被测法则（纯状态机，无 DOM、无 IO —— 工具调用与渲染均为注入）：
 * - C1 读取：同步进入 loading（调用返回前已呈现）→ 回答经 model typed 化后呈现。
 * - C2 宿主上下文变化（回归）：回答呈现后收到 host-context-changed，只以新 locale
 *   重渲染**当前视图** —— 永不回退 loading、永不自动重读。
 *   修复原因（PR #149 CI 诊断）：旧胶水的 read() 不更新「last 视图」，宿主上下文
 *   变化（display mode 裁决 / locale / 布局 —— 上游在握手后主动推送）把已渲染的回答
 *   重绘回初始 loading 且不重读 —— 一次普通的宿主事件即令面板永久空转。
 * - C3 locale：zh 上下文 → 当前视图以中文重渲染（与 model 的双语渲染逐字节一致）。
 * - C4 传输失败：调用抛错 = typed unavailable（transport）；其后上下文变化保持该态。
 * - C5 仅最新读取可呈现：较早发起、较晚返回的调用不得覆盖更新的回答。
 * - C6 零自动重读：宿主事件永不触发工具调用（仅 read() / 用户 Refresh 触发）。
 * - C7 测试钩子：show() 呈现的视图同样是「当前视图」（其后上下文变化重渲染它）。
 * - C8 构造零副作用：首帧由胶水负责；构造后的当前视图即 loading。
 */

import { describe, expect, it } from "vitest";
import { createWorkspacePanelController } from "./controller.js";
import {
  renderWorkspacePanel,
  type WorkspacePanelView,
} from "./model.js";

interface PendingCall {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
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

function refusalView(code: string): WorkspacePanelView {
  return {
    state: "refused",
    code: code as Extract<WorkspacePanelView, { state: "refused" }>["code"],
    message: `typed ${code}`,
  };
}

function harness() {
  const painted: string[] = [];
  const calls: PendingCall[] = [];
  const controller = createWorkspacePanelController({
    callTool: () => {
      let resolve!: (value: unknown) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      calls.push({ promise, resolve, reject });
      return promise;
    },
    render: (html) => {
      painted.push(html);
    },
  });
  return { controller, calls, last: () => painted.at(-1) ?? "" };
}

/** 读到一个 typed 拒绝回答并返回该回答的渲染结果（en）。 */
async function answered(h: ReturnType<typeof harness>, code: string): Promise<string> {
  const reading = h.controller.read();
  h.calls[0]?.resolve(refusalResult(code));
  await reading;
  return h.last();
}

describe("P8 wave A3 workspace panel controller", () => {
  it("C1: a read paints loading synchronously, then the typed answer", async () => {
    const h = harness();
    const reading = h.controller.read();
    expect(h.last()).toBe(renderWorkspacePanel({ state: "loading" }, "en"));
    expect(h.calls).toHaveLength(1);
    h.calls[0]?.resolve(refusalResult("not_opted_in"));
    await reading;
    expect(h.last()).toBe(renderWorkspacePanel(refusalView("not_opted_in"), "en"));
    expect(h.controller.view()).toEqual(refusalView("not_opted_in"));
  });

  it("C2 (regression): a host-context change after the answer re-renders the answer — never loading, no re-read", async () => {
    const h = harness();
    const answerHtml = await answered(h, "not_connected");
    expect(answerHtml).toContain('data-payswap-refusal="not_connected"');
    // 宿主的部分上下文更新往往连发（display mode 裁决、locale、布局）—— 两次亦然。
    h.controller.hostContextChanged("en");
    expect(h.last()).toBe(answerHtml);
    expect(h.controller.view()).toEqual(refusalView("not_connected"));
    h.controller.hostContextChanged("en");
    expect(h.last()).toBe(answerHtml);
    expect(h.calls).toHaveLength(1);
  });

  it("C3: a zh host context re-renders the current view in Chinese — byte-identical to the model's zh rendering", async () => {
    const h = harness();
    const answerHtml = await answered(h, "not_opted_in");
    h.controller.hostContextChanged("zh");
    expect(h.last()).toBe(renderWorkspacePanel(refusalView("not_opted_in"), "zh"));
    expect(h.last()).not.toBe(answerHtml);
    expect(h.calls).toHaveLength(1);
  });

  it("C4: a throwing call is typed unavailable (transport) and survives later context changes", async () => {
    const h = harness();
    const reading = h.controller.read();
    h.calls[0]?.reject(new Error("Request timed out"));
    await reading;
    expect(h.controller.view()).toEqual({
      state: "unavailable",
      reason: "transport",
      detail: "Request timed out",
    });
    const unavailableHtml = h.last();
    expect(unavailableHtml).toContain('data-payswap-state="unavailable"');
    h.controller.hostContextChanged("en");
    expect(h.last()).toBe(unavailableHtml);
    expect(h.calls).toHaveLength(1);
  });

  it("C5: only the newest read may present — a slower older call never overwrites a newer answer", async () => {
    const h = harness();
    const older = h.controller.read();
    const newer = h.controller.read();
    h.calls[1]?.resolve(refusalResult("not_connected"));
    await newer;
    const newestHtml = h.last();
    expect(newestHtml).toContain('data-payswap-refusal="not_connected"');
    h.calls[0]?.resolve(refusalResult("not_opted_in"));
    await older;
    expect(h.last()).toBe(newestHtml);
    expect(h.controller.view()).toEqual(refusalView("not_connected"));
  });

  it("C6: host events never trigger a read — only read() (mount / user Refresh) does", () => {
    const h = harness();
    h.controller.hostContextChanged("zh");
    h.controller.hostContextChanged("en");
    expect(h.calls).toHaveLength(0);
  });

  it("C7: a view presented through the test hook is the current view and is what later context changes re-render", () => {
    const h = harness();
    const injected: WorkspacePanelView = {
      state: "unavailable",
      reason: "bridge_failure",
      detail: "injected",
    };
    h.controller.show(injected);
    expect(h.controller.view()).toEqual(injected);
    h.controller.hostContextChanged("en");
    expect(h.last()).toBe(renderWorkspacePanel(injected, "en"));
  });

  it("C8: construction has zero side effects — the glue owns the first frame; the current view is loading", () => {
    const h = harness();
    expect(h.last()).toBe("");
    expect(h.controller.view()).toEqual({ state: "loading" });
  });
});
