/**
 * PaySwap 插件 workspace 面板的共享 E2E 辅助面（P1.8 lifecycle 臂 + P8 wave I-b
 * 控制面臂共用；从 payswap-plugin-lifecycle.test.ts 的私有实现原样抽出，行为不变）。
 *
 * 组成：
 * - 真实 CLI 配置层读取/等待（enable / financialWorkspace 的持久化事实）。
 * - 真实 plugin-ui 沙箱 guest 的定位与结构化探针（面板页内两个容器各自独立：
 *   `[data-payswap-panel]` = 账户概览；`[data-payswap-control-surface]` = 控制面）。
 * - 真实宿主工具权限确认卡的读取与代批（只批准本页声明的工具 wire 名）。
 * - 真实 open-ui 路径打开 workspace 面板 + 真实设置开关翻转 financialWorkspace。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TID_SIDE_PANE_TOGGLE } from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, getE2EAppDataPaths } from "./desktop-app.js";
import {
  clickPluginControl,
  getPluginList,
  hasPluginControl,
  openManageView,
  openPluginCard,
  openPluginSettings,
  waitForPluginControl,
} from "./plugin-management-lifecycle.js";
import { approveV4Permission } from "./v4-conversation.js";

/** 官方 PaySwap 插件的规范化 id（官方 seed 的 marketplace id 固定）。 */
export const PAYSWAP_PLUGIN_ID = "payswap@zcode-plugins-official";
/** workspace 面板页的静态标题（沙箱 guest 内 h1 —— 面板已挂载的就绪标记）。 */
export const PAYSWAP_WORKSPACE_PANEL_HEADING = "PaySwap Financial Workspace";
/**
 * 宿主权限确认卡上，面板读取的完整 wire 名（plugin server → mcp__plugin_<server>__<tool>）。
 * 账户概览与控制面是同一页面的两次独立读取 —— 各有自己的确认卡。
 */
export const PAYSWAP_OVERVIEW_TOOL_WIRE_NAME =
  "mcp__plugin_payswap_gateway__payswap_get_account_overview";
export const PAYSWAP_CONTROL_SURFACE_TOOL_WIRE_NAME =
  "mcp__plugin_payswap_gateway__payswap_get_control_surface";

/** 传输重试（≤3）各自可能再触发一张确认卡 —— 上限之外视为链路异常，不再代批。 */
export const PANEL_MAX_PERMISSION_PROMPTS = 8;

interface PayswapCliConfig {
  plugins?: {
    enabledPlugins?: Record<string, boolean>;
    options?: Record<string, Record<string, unknown>>;
  };
}

/**
 * 修复原因（CI run 43174278149 —— lifecycle spec 历史上首次在 desktop-capable 环境
 * 真正跑过 enable 步）：插件的 enabled/options 持久化由 CLI 分层写入 workspace 层
 * （<home>/ZCodeProject/.zcode/config.json；分层优先级见 apps/zcode-cli plugins-command
 * 的 user/workspace 注释），旧 reader 只读用户层 <home>/.zcode/cli/config.json（workspace
 * 会话下该文件 absent）→ T1 的落盘断言永远超时。改为读取两级真实 config.json 的并集
 * （workspace 层后读、覆盖 user 层，与 CLI 的 effective 语义一致）。
 */
async function readCliConfigs(): Promise<PayswapCliConfig[]> {
  const { homeDir } = getE2EAppDataPaths();
  const candidates = [
    join(homeDir, ".zcode", "cli", "config.json"),
    join(DEFAULT_WORKSPACE, ".zcode", "config.json"),
    join(homeDir, ".zcode", "config.json"),
  ];
  const configs: PayswapCliConfig[] = [];
  for (const configPath of candidates) {
    try {
      configs.push(JSON.parse(await readFile(configPath, "utf8")) as PayswapCliConfig);
    } catch {
      /* 该层 absent 是合法状态：分层落盘只写实际发生变更的层。 */
    }
  }
  return configs;
}

export async function readPayswapConfigEntry(): Promise<{
  enabled: boolean | undefined;
  financialWorkspace: unknown;
}> {
  let enabled: boolean | undefined;
  let financialWorkspace: unknown;
  // 候选顺序即优先级：后面的层（workspace）覆盖前面的层（user），与 CLI 的
  // effective 读取语义一致；两级都无条目时保持 undefined（清理断言的事实）。
  for (const config of await readCliConfigs()) {
    const layerEnabled = config.plugins?.enabledPlugins?.[PAYSWAP_PLUGIN_ID];
    if (layerEnabled !== undefined) enabled = layerEnabled;
    const layerFinancialWorkspace =
      config.plugins?.options?.[PAYSWAP_PLUGIN_ID]?.financialWorkspace;
    if (layerFinancialWorkspace !== undefined) financialWorkspace = layerFinancialWorkspace;
  }
  return { enabled, financialWorkspace };
}

/**
 * 有界等待 config.json 中 payswap 条目达到预期 —— 持久化事实，而非 universe 内存镜像。
 * 修复原因（CI run 43161767622）：universe 翻转后立即读盘与配置落盘存在竞态；超时时
 * 倾倒候选配置路径的存在性与内容，供 CI 日志定位真实写入位置。
 */
export async function waitForPayswapConfigEntry(
  predicate: (entry: { enabled: boolean | undefined; financialWorkspace: unknown }) => boolean,
  message: string,
  timeoutMs = 30_000,
): Promise<void> {
  try {
    await browser.waitUntil(async () => predicate(await readPayswapConfigEntry()), {
      timeout: timeoutMs,
      timeoutMsg: message,
    });
  } catch (error) {
    await dumpPayswapConfigCandidates();
    throw error;
  }
}

export async function dumpPayswapConfigCandidates(): Promise<void> {
  const homeDir = getE2EAppDataPaths().homeDir;
  const candidates = [
    join(homeDir, ".zcode", "cli", "config.json"),
    join(homeDir, "ZCodeProject", ".zcode", "config.json"),
    join(homeDir, ".zcode", "config.json"),
  ];
  for (const path of candidates) {
    try {
      const content = await readFile(path, "utf8");
      console.log(`[payswap-panel] config candidate ${path}:\n${content}`);
    } catch {
      console.log(`[payswap-panel] config candidate ${path}: <absent>`);
    }
  }
}

/** 插件宇宙（listPlugins）里的 payswap enabled 态 —— S 状态的运行时事实。 */
export async function payswapUniverseEnabled(): Promise<boolean | undefined> {
  return (await getPluginList()).plugins.find((plugin) => plugin.id === PAYSWAP_PLUGIN_ID)?.enabled;
}

/**
 * 诊断：逐层报告 payswap enable 实际落在哪个配置层（与 readCliConfigs 同一候选顺序：
 * user-cli / workspace / user-root）。面板读取由隐藏 plugin-workspace agent 承载时，
 * 用户层 enable 是其合并配置的唯一来源（CI run 47528854882 的启用层证据）。
 */
export async function reportPayswapEnableLayers(label: string): Promise<void> {
  const names = [
    "user-cli(<home>/.zcode/cli/config.json)",
    "workspace(.zcode/config.json)",
    "user-root(<home>/.zcode/config.json)",
  ];
  const configs = await readCliConfigs();
  const homeDir = getE2EAppDataPaths().homeDir;
  for (const [index, name] of names.entries()) {
    const present = configs[index] !== undefined;
    const enabled = present
      ? configs[index]?.plugins?.enabledPlugins?.[PAYSWAP_PLUGIN_ID]
      : "<absent>";
    console.log(`[payswap-panel] ${label} enable层[${index}] ${name}: ${String(enabled)}`);
  }
  for (const candidate of [
    join(homeDir, ".zcode", "cli", "config.json"),
    join(DEFAULT_WORKSPACE, ".zcode", "config.json"),
    join(homeDir, ".zcode", "config.json"),
    join(homeDir, ".zcode", "plugin-workspace", ".zcode", "config.json"),
  ]) {
    console.log(
      `[payswap-panel] ${label} 路径 ${candidate}: ${existsSync(candidate) ? "存在" : "<absent>"}`,
    );
  }
}

/**
 * 在真实 plugin-ui 沙箱 guest 中寻找 PaySwap Class A 面板内容。
 * 与 PLM-UI-001 的 waitForSandboxReady 同款遍历：zcode-sandbox:// guest 的
 * main frame 与子 frame 里查询 h1 文本（面板是静态骨架，heading 即就绪标记）。
 */
export async function findPayswapPanelGuestHeading(): Promise<string | null> {
  return browser.electron.execute(async (electron) => {
    for (const guest of electron.webContents.getAllWebContents()) {
      if (!guest.getURL().startsWith("zcode-sandbox://")) continue;
      const frames = [guest.mainFrame, ...guest.mainFrame.frames];
      for (const frame of frames) {
        const text = await frame
          .executeJavaScript('document.querySelector("h1")?.textContent ?? null')
          .catch(() => null);
        if (typeof text === "string" && text.length > 0) return text;
      }
    }
    return null;
  });
}

/** 面板 guest 的结构化视图（两容器共用同一探针形状）。 */
export interface PayswapGuestPanelItem {
  readonly intentId: string;
  readonly displayState: string;
  readonly basis: Readonly<Record<string, string | null>>;
}

export type PayswapGuestPanelView =
  | { readonly kind: "missing"; readonly href: string; readonly heading: string }
  | { readonly kind: "idle"; readonly started: boolean }
  | {
      readonly kind: "state";
      readonly state: string;
      readonly refusal: string | null;
      readonly reason: string | null;
      readonly detail: string | null;
      readonly itemCount: number | null;
      readonly items: readonly PayswapGuestPanelItem[];
    }
  | { readonly kind: "probe-error"; readonly message: string };

/**
 * 读取 PaySwap workspace 面板 guest 中**指定容器**的当前视图。主进程回调只把
 * 选择器经 execute 参数带进来（模块作用域变量不会被序列化进主进程）；探针脚本
 * 在主进程回调内用字符串拼接构造（与既有实现同款，避免模板字面量的序列化风险）。
 *
 * 返回 null = 还没有任何 zcode-sandbox:// guest（面板未挂载）；`missing` = 扫描到
 * 的 guest 里没有该容器（例如 relay shell 或别的插件页面），继续扫描。
 */
export async function payswapPanelGuestView(
  containerSelector: string,
): Promise<PayswapGuestPanelView | null> {
  return browser.electron.execute(async (electron, selector: string): Promise<unknown> => {
    const probeScript =
      '"use strict"; (function () { try {' +
      "var panel = document.querySelector(" +
      JSON.stringify(selector) +
      ");" +
      "if (!panel) { return { kind: 'missing', href: String(location.href).slice(0, 120), heading: String((document.querySelector('h1') || {}).textContent || 'none') }; }" +
      "var stateNode = panel.querySelector('[data-payswap-state]');" +
      "if (!stateNode) { return { kind: 'idle', started: panel.hasAttribute('data-payswap-started') }; }" +
      "var detailNode = panel.querySelector('.detail, .host-says');" +
      "var countAttr = stateNode.getAttribute('data-payswap-items');" +
      "var names = ['route','recipient','grant','consent','consent-refused','offer','execution','reconciliation','recipient-refusal'];" +
      "var items = [];" +
      "var nodes = panel.querySelectorAll('article[data-payswap-intent-id]');" +
      "for (var i = 0; i < nodes.length; i += 1) {" +
      "  var node = nodes[i];" +
      "  var basisNode = node.querySelector('dl.basis');" +
      "  var basis = {};" +
      "  if (basisNode) { for (var j = 0; j < names.length; j += 1) { basis[names[j]] = basisNode.getAttribute('data-payswap-' + names[j]); } }" +
      "  items.push({ intentId: node.getAttribute('data-payswap-intent-id'), displayState: node.getAttribute('data-payswap-display-state'), basis: basis });" +
      "}" +
      "return { kind: 'state', state: stateNode.getAttribute('data-payswap-state'), refusal: stateNode.getAttribute('data-payswap-refusal'), reason: stateNode.getAttribute('data-payswap-reason'), detail: detailNode ? String(detailNode.textContent).slice(0, 200) : null, itemCount: countAttr === null ? null : Number(countAttr), items: items };" +
      "} catch (error) { return { kind: 'probe-error', message: String(error).slice(0, 160) }; } })()";
    let fallback: unknown = null;
    for (const guest of electron.webContents.getAllWebContents()) {
      if (!guest.getURL().startsWith("zcode-sandbox://")) continue;
      const frames = [guest.mainFrame, ...guest.mainFrame.frames];
      for (const frame of frames) {
        const result = await frame.executeJavaScript(probeScript).catch((error) => ({
          kind: "probe-error",
          message: "exec-error: " + String(error).slice(0, 120),
        }));
        if (typeof result !== "object" || result === null) continue;
        if ((result as { kind?: unknown }).kind === "missing") {
          fallback ??= result;
          continue;
        }
        return result;
      }
    }
    return fallback;
  }, containerSelector) as unknown as Promise<PayswapGuestPanelView | null>;
}

/** 视图的稳定状态标识（与既有探针的字符串协议同构，供断言/日志使用）。 */
export function payswapPanelStateId(view: PayswapGuestPanelView | null): string {
  if (view === null) return "null";
  if (view.kind === "missing") return `nodoc|h1=${view.heading}|url=${view.href}`;
  if (view.kind === "idle") return view.started ? "started-empty" : "empty";
  if (view.kind === "probe-error") return `probe-error:${view.message}`;
  const refusal =
    view.state === "refused"
      ? (view.refusal ?? "unknown")
      : view.reason !== null
        ? view.reason
        : null;
  const head = refusal === null ? `state:${view.state}` : `state:${view.state}:${refusal}`;
  return view.detail === null ? head : `${head}|${view.detail}`;
}

/** 点击面板 guest 内**指定容器**的 Refresh（页面的唯一交互 —— 重新经真实链路调用工具）。 */
export async function clickPayswapPanelRefresh(containerSelector: string): Promise<void> {
  const clicked = await browser.electron.execute(async (electron, selector: string) => {
    const clickScript =
      '"use strict"; (function () { var button = document.querySelector(' +
      JSON.stringify(selector + ' [data-payswap-action="refresh"]') +
      "); if (!button) return false; button.click(); return true; })()";
    for (const guest of electron.webContents.getAllWebContents()) {
      if (!guest.getURL().startsWith("zcode-sandbox://")) continue;
      const frames = [guest.mainFrame, ...guest.mainFrame.frames];
      for (const frame of frames) {
        const ok = await frame.executeJavaScript(clickScript).catch(() => false);
        if (ok === true) return true;
      }
    }
    return false;
  }, containerSelector);
  if (clicked !== true) throw new Error("PaySwap workspace 面板 guest 中没有 Refresh 按钮");
}

/**
 * 读取宿主就面板读取发起的工具权限确认卡（上游 PermissionDialog —— role=listbox，
 * aria-label「Permission required」/「需要权限」；只挂载在 SessionPane）。
 * 无卡 → null；有卡 → 卡面全文（含被授权工具的完整 wire 名与选项文案）。
 */
export function readToolPermissionPrompt(): Promise<string | null> {
  return browser.execute(() => {
    const normalize = (value: string | null | undefined) =>
      (value ?? "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(
      (element) => {
        const label = normalize(element.getAttribute("aria-label"));
        return label === "Permission required" || label === "需要权限";
      },
    );
    if (!listbox) return null;
    // listbox 只含选项按钮；被授权工具的 wire 名渲染在其上方的卡片体里
    //（McpPermissionBlock —— native run21 证据：listbox 文本只有四个选项文案）。
    const card = listbox.closest(".bg-popover") ?? listbox.parentElement ?? listbox;
    return normalize(card.textContent ?? "");
  });
}

/** 一个面板页面（容器 + 该页会发起的工具读取集合）。 */
export interface PayswapPanelPage {
  readonly containerSelector: string;
  /** 本页允许代批的工具 wire 名（其余权限请求一律拒绝代批）。 */
  readonly acceptedWireNames: readonly string[];
  /** 本容器自己的工具 wire 名（用于「批准前零回答」法则）。 */
  readonly targetWireNames: readonly string[];
  /** 本容器已呈现一次权威回答（typed 拒绝 / 数据视图）—— 不含 loading/unavailable。 */
  readonly isAnswered: (view: PayswapGuestPanelView) => boolean;
}

/**
 * 面板经 mcp/uiCallTool 回调本插件工具，而上游法则规定 UI 调用「复用工具授权路径」。
 * 默认权限模式下宿主就这一次读取向用户发起工具权限确认：用户应答前面板拿不到任何
 * 回答（loading 照实呈现）。本辅助面以真实用户动作应答（Allow once —— 不写任何持久
 * 允许规则），并在应答前钉两条法则：
 *  - 确认卡指名的是本页的工具读取（任何别的权限请求一律拒绝代批）；
 *  - 本容器的读取在批准前零回答（loading / typed unavailable 可；typed 拒绝与数据不可）。
 * 返回是否应答了一张确认卡；无卡（如 Full access 模式）→ false，臂照常成立。
 */
export async function approvePanelReadPermissionIfAsked(page: PayswapPanelPage): Promise<boolean> {
  const prompt = await readToolPermissionPrompt();
  if (prompt === null) return false;
  const named = page.acceptedWireNames.filter((wireName) => prompt.includes(wireName));
  if (named.length === 0) {
    throw new Error(`宿主权限确认卡指名的不是 PaySwap 面板读取，拒绝代批：${prompt.slice(0, 240)}`);
  }
  if (named.some((wireName) => page.targetWireNames.includes(wireName))) {
    const before = await payswapPanelGuestView(page.containerSelector);
    if (before !== null && page.isAnswered(before)) {
      throw new Error(
        `用户批准前面板已渲染回答（${payswapPanelStateId(before).slice(0, 120)}）—— 读取未被宿主权限门挡住`,
      );
    }
  }
  if (!(await approveV4Permission())) {
    throw new Error("宿主权限确认卡在真实 Allow once 后未关闭");
  }
  return true;
}

/**
 * 发起本臂的读取。面板法则「无自动读取、仅手动刷新」—— 已呈现过回答的页面必须经
 * 真实 Refresh 重新发起读取（陈旧回答不能充当本臂的证据）；新挂载的页面（loading /
 * 未就绪）自身的挂载读取正在进行，不重复发起。
 */
export async function issuePanelRead(page: PayswapPanelPage): Promise<void> {
  const view = await payswapPanelGuestView(page.containerSelector);
  if (view !== null && page.isAnswered(view)) {
    await clickPayswapPanelRefresh(page.containerSelector);
  }
}

export interface PayswapPanelWaitOptions {
  /** 期望的稳定状态标识（失败诊断用；断言由 matches 决定）。 */
  readonly expected: string;
  readonly timeoutMs: number;
  readonly matches: (view: PayswapGuestPanelView) => boolean;
}

/**
 * 等待面板到达预期视图。两条真实的宿主/链路事实由本循环如实驾驭：
 *  - 宿主权限确认卡（见 approvePanelReadPermissionIfAsked）—— 应答后链路继续；
 *  - 传输臂的诚实重试：页面自身契约是「无自动重试」（三码拒绝永不重试 —— 面板
 *    如实呈现），工具调用链的抖动（页面 typed unavailable）由**测试**经页面自己的
 *    Refresh 交互有界重试（≤3 次；拒绝照实到达即通过 —— 重试永不改写断言语义）。
 * 到达后再读一次确认状态稳定（旧页面胶水在宿主上下文变化时把回答重绘回 loading
 * 的 E2E 投影 —— controller 电池 C2 / 胶水电池 W2）。
 */
export async function waitForPayswapPanelView(
  page: PayswapPanelPage,
  options: PayswapPanelWaitOptions,
): Promise<PayswapGuestPanelView> {
  const deadline = Date.now() + options.timeoutMs;
  let refreshes = 0;
  let approvals = 0;
  let last: PayswapGuestPanelView | null = null;
  while (Date.now() < deadline) {
    last = await payswapPanelGuestView(page.containerSelector);
    if (last !== null && options.matches(last)) {
      await browser.pause(2_500);
      const stable = await payswapPanelGuestView(page.containerSelector);
      if (stable !== null && options.matches(stable)) {
        console.log(
          `[payswap-panel] 面板到达 ${options.expected}（宿主权限确认应答 ${approvals} 次，传输重试 ${refreshes} 次）`,
        );
        return stable;
      }
      last = stable;
    }
    if (await approvePanelReadPermissionIfAsked(page)) {
      approvals += 1;
      if (approvals > PANEL_MAX_PERMISSION_PROMPTS) {
        throw new Error(
          `宿主就面板读取反复发起权限确认（>${PANEL_MAX_PERMISSION_PROMPTS} 次）—— 链路异常，停止代批`,
        );
      }
      await browser.pause(1_000);
      continue;
    }
    if (last !== null && last.kind === "state" && last.state === "unavailable" && refreshes < 3) {
      await clickPayswapPanelRefresh(page.containerSelector);
      refreshes += 1;
    }
    await browser.pause(1_500);
  }
  // 诊断：抛错前扫主窗口 DOM —— 面板调用被宿主审批卡（ask 决策）挡住时在这里现形。
  const approvalDiag = await browser.execute(() => {
    const nodes = [...document.querySelectorAll("[data-testid]")].filter((element) => {
      const id = element.getAttribute("data-testid") ?? "";
      return /approv|permission|consent|confirm|allow|deny/i.test(id);
    });
    return {
      approvalNodes: nodes.slice(0, 8).map((element) => element.getAttribute("data-testid")),
      bodySnippet: document.body.innerText.slice(0, 400),
    };
  });
  const pendingPrompt = await readToolPermissionPrompt();
  throw new Error(
    `面板状态未到达 ${options.expected}（最后： ${payswapPanelStateId(last)}，refreshes=${refreshes}，` +
      `权限确认应答=${approvals}） 待应答的宿主确认卡: ${String(pendingPrompt).slice(0, 240)} ` +
      `主窗口审批面: ${JSON.stringify(approvalDiag).slice(0, 400)}`,
  );
}

/**
 * 经真实 open-ui 路径打开 workspace 面板：插件详情的 open-ui → 表面选择 → workspace
 * → onOpenDraftUi（根草稿会话面板；恒返回 chat 主视图）。它是改完设置后回到面板的
 * 真实用户路径，且权限确认卡只挂载在 SessionPane，读取必须在该视图内发起。
 */
export async function openWorkspacePanelThroughRealUi(): Promise<void> {
  await waitForPluginControl("plugin-store-open-ui", { pluginId: PAYSWAP_PLUGIN_ID }, 30_000);
  // payswap 声明 3 个 surface → open() 必先弹「选择表面」对话框等用户选择（单 surface
  // 的未来变体直接开面板 —— 对话框缺席时以面板已渲染为准）。配置保存后插件 MCP 可能
  // 仍在重启：listSurfaces 未就绪时点 open-ui 只会 toast —— 有界重试同一真实点击。
  let pickerShown = false;
  for (let attempt = 0; attempt < 3 && !pickerShown; attempt += 1) {
    console.log(
      `[payswap-panel] open-ui 第 ${attempt + 1} 次点击（配置保存后的 MCP 冷启可超 20s）`,
    );
    await clickPluginControl("plugin-store-open-ui", { pluginId: PAYSWAP_PLUGIN_ID });
    pickerShown = await browser
      .waitUntil(
        () => hasPluginControl("plugin-store-surface-option", { surfaceId: "workspace" }),
        { timeout: 45_000 },
      )
      .then(
        () => true,
        () => false,
      );
    console.log(
      `[payswap-panel] 表面选择对话框 ${pickerShown ? "出现" : "未出现"}（第 ${attempt + 1} 轮）`,
    );
  }
  if (!pickerShown) {
    if ((await findPayswapPanelGuestHeading()) === PAYSWAP_WORKSPACE_PANEL_HEADING) return;
    throw new Error("open-ui 后既未出现表面选择对话框，也未直接打开 PaySwap 面板");
  }
  // 修复原因（native Windows 反复复现，run3/run6）：对 surface-option 的 wdio
  // elementClick 在面板生成（A3 起 = 625KB 内联数据页面的沙箱挂载）期间从不回包；
  // 应用侧日志证明点击已生效（prepareSandbox 紧随其后）。改走 browser.execute 的
  // 真实 DOM click（本 spec 对 plugin-settings-plugin-row 的既有先例）—— 绕开
  // chromedriver 的 click-ack 死等，断言语义不变。
  await browser.execute((surfaceId) => {
    const option = document.querySelector(
      `[data-testid="plugin-store-surface-option"][data-surface-id="${surfaceId}"]`,
    );
    if (!(option instanceof HTMLElement)) throw new Error("workspace surface option is missing");
    option.click();
  }, "workspace");
}

/** 等待 workspace 面板在真实插件沙箱 guest 中渲染（就绪门）。 */
export async function waitForWorkspacePanelRendered(): Promise<void> {
  await browser.waitUntil(
    async () => (await findPayswapPanelGuestHeading()) === PAYSWAP_WORKSPACE_PANEL_HEADING,
    {
      timeout: 60_000,
      timeoutMsg: "PaySwap workspace 面板未在真实插件沙箱 guest 中渲染",
    },
  );
}

/**
 * 经真实设置开关翻转 financialWorkspace 并保存（PluginConfigControls：Switch 只写
 * 草稿，持久化必须经真实保存按钮），随后沿真实导航回到商店列表并重开面板（面板
 * 法则「仅手动刷新」—— 翻转不会自动重读，读取由重开/Refresh 发起）。
 *
 * 修复原因（CI run 43442176637，T6 首次真实执行即断在 config-input）：旧步骤走
 * 主导航商店详情——PluginStorePage 的 advanced 注入只有 warnings/rootPath/hooks，
 * 不含 PluginConfigControls（config-input 只在设置管理页详情渲染）。改走
 * PLM-UI-001 的被验证管理页路径（openPluginSettings → openManageView → 行内卡片
 * 进详情）。保持默认 user 作用域——保存落在用户层 config，所有 workspace agent
 * 都合并该层。
 */
export async function setFinancialWorkspaceThroughRealSwitch(value: boolean): Promise<void> {
  await openPluginSettings();
  await openManageView();
  await waitForPluginControl("plugin-settings-plugin-row", { pluginId: PAYSWAP_PLUGIN_ID }, 30_000);
  await browser.execute((pluginId) => {
    const row = document.querySelector(
      `[data-testid="plugin-settings-plugin-row"][data-plugin-id="${pluginId}"] [data-testid="plugin-store-card"]`,
    );
    if (!(row instanceof HTMLElement)) throw new Error("管理页缺少 PaySwap 插件行");
    row.click();
  }, PAYSWAP_PLUGIN_ID);
  await waitForPluginControl("plugin-store-detail", { pluginId: PAYSWAP_PLUGIN_ID }, 30_000);
  await clickPluginControl("plugin-store-advanced");
  await waitForPluginControl(
    "plugin-store-config-input",
    { configKey: "financialWorkspace" },
    30_000,
  );
  await clickPluginControl("plugin-store-config-input", { configKey: "financialWorkspace" });
  await clickPluginControl("plugin-store-config-save", { pluginId: PAYSWAP_PLUGIN_ID });
  await browser.waitUntil(
    async () => (await readPayswapConfigEntry()).financialWorkspace === value,
    {
      timeout: 30_000,
      timeoutMsg: `financialWorkspace=${value} 未写入真实 config.json`,
    },
  );
  // 回到商店列表（真实导航）→ 面板经真实 open-ui 路径重开。
  await clickPluginControl("plugin-store-manage-back");
  await openPluginCard(PAYSWAP_PLUGIN_ID);
  await openWorkspacePanelThroughRealUi();
}

/** 从工作区侧栏打开插件市场（side-pane 市场 —— lifecycle 臂的 T1 enable 入口）。 */
export async function openSidePaneMarket(): Promise<void> {
  const addTab = browser.$("[data-side-pane-add-tab-trigger]");
  if (await addTab.isDisplayed().catch(() => false)) {
    await addTab.click();
    await browser.$('[data-state="active"] [data-testid="side-pane-plugin-market"]').click();
  } else {
    const toggle = await browser.$(`[data-testid="${TID_SIDE_PANE_TOGGLE}"]`);
    await toggle.click();
    await waitForPluginControl("side-pane-ui-recommendations", {}, 30_000);
    await clickPluginControl("side-pane-plugin-market");
  }
  await waitForPluginControl("plugin-store-root", {}, 30_000);
}

/** 商店详情 → 商店列表（不在详情时为幂等 no-op）。 */
export async function backToStoreList(): Promise<void> {
  if (await hasPluginControl("plugin-store-detail-back")) {
    await clickPluginControl("plugin-store-detail-back");
  }
}

/**
 * 经真实商店卡开关翻转启用态（沿用 lifecycle 臂的共用事实：enable 触发 session/
 * agent 重建（含官方插件 MCP 冷启），恢复可超 30s —— 这里用 120s 宽裕窗口等运行时
 * 事实 `listPlugins().enabled`，持久化落盘另由 `waitForPayswapConfigEntry` 观察）。
 */
export async function setPayswapEnabledThroughSwitch(enabled: boolean): Promise<void> {
  const current = await browser.execute((pluginId) => {
    const element = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="plugin-store-enabled-switch"]'),
    ).find((candidate) => candidate.dataset.pluginId === pluginId);
    return element?.getAttribute("data-state") === "checked";
  }, PAYSWAP_PLUGIN_ID);
  if (current !== enabled) {
    await clickPluginControl("plugin-store-enabled-switch", { pluginId: PAYSWAP_PLUGIN_ID });
  }
  await browser.waitUntil(async () => (await payswapUniverseEnabled()) === enabled, {
    timeout: 120_000,
    timeoutMsg: `PaySwap enabled state did not become ${enabled} through the real switch`,
  });
}
