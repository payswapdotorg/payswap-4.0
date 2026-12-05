import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TID_SIDE_PANE_TOGGLE } from "@zcode/shared/test-ids";
import {
  clearAppData,
  DEFAULT_WORKSPACE,
  getE2EAppDataPaths,
  waitForDefaultWorkspaceReady,
} from "./helpers/desktop-app.js";
import {
  clickPluginControl,
  getPluginList,
  hasPluginControl,
  openManageView,
  openPluginManagementSettings,
  selectPluginSettingsScope,
  setPluginEnabledThroughUi,
  openPluginCard,
  openPluginSettings,
  uninstallPluginThroughUi,
  waitForPluginCard,
  waitForPluginControl,
  waitUntilPluginList,
  waitUntilPluginOverview,
} from "./helpers/plugin-management-lifecycle.js";
import { approveV4Permission } from "./helpers/v4-conversation.js";

/**
 * P1.8 plugin-lifecycle browser-verified arms —— 官方 PaySwap 插件走既有
 * marketplace + 设置 + 生命周期 UI（roadmap P1 验收：「plugin installs/enables/
 * disables through the EXISTING plugin lifecycle end-to-end (browser-verified)」）。
 *
 * 前置（本分支已落）：official plugin seed 携带已构建的 dist/server.mjs
 * （24d9b777）—— 否则官方插件以残缺 runtime 被 seed/恢复，MCP 启动即失败。
 *
 * 官方插件的安装语义（与 PLM-LC-006 builtin 流同构）：seed 即随包安装（S0b
 * 基线 —— 已发现、未启用），uninstall → suppressed/restorable，恢复经商店
 * install 按钮走 marketplace 管线。本 spec 覆盖：
 * 1. S0b 基线：插件宇宙含 payswap 且 enabled=false；overview 既不在
 *    installedPlugins 也不在 restorableBuiltins；config 无任何 payswap 条目。
 * 2. T1 enable（S0b→S1）：商店卡真实开关；enabled 持久化进真实 config.json；
 *    mcp 组件目录可见。
 * 3. S1 表面：主导航设置详情的 open-ui（draft 入口，PLM-UI-001 同款）打开
 *    Class A workspace 面板 —— 真实 plugin-ui 沙箱 guest 渲染信息性内容
 *    （spawn server → uiCallTool → 沙箱）。修复原因（CI run 43415362076）：
 *    side-pane 市场的 onOpenUi 在无绑定会话时被 useMarketPluginUi 的 needsSession
 *    守卫以 toast 拒开（本 spec 不发首轮消息），沙箱永不 spawn。
 * 4. T6：设置详情高级区按声明渲染 financialWorkspace 布尔开关（既有
 *    PluginConfigControls Switch，零设置页改动）。
 * 5. T2 opt-in（S1→S2）：翻转开关；userConfig 经真实 config.json 持久化。
 * 6. T4 disable（→S0b）：enabled=false，仍在插件宇宙。
 * 7. T5 uninstall（→S0a 抑制态）：确认卸载 → suppressed（restorable 投影）；
 *    既有卸载流移除 enabledPlugins 与 options 条目（addendum §2.2 T5 行）。
 * 8. 恢复（marketplace install 管线）：restorable 卡的 install 点击 → 回到
 *    已安装（S0b），config 保持默认关。
 */

const PAYSWAP_PLUGIN_ID = "payswap@zcode-plugins-official";
// P8 wave A3：新增三臂（S1 链路回答 / S2 翻转 / opt-out 翻转）。每臂 = 一次真实设置
// 导航 + 面板重开 + 宽裕的「宿主权限确认 + 链路回答」窗口 —— 修复原因（native run23/24，
// 操作者在场证据）：确认卡逐次应答 + 慢链路往返可以把 150s 烧完，旧预算在旅程
// 仍在推进时把用例杀死（面板回答从未到达断言）。dev 机实测链路全程可达。
const LIFECYCLE_TIMEOUT_MS = 1_500_000;
const WORKSPACE_PANEL_HEADING = "PaySwap Financial Workspace";
const PANEL_READ_TIMEOUT_MS = 420_000;
// 传输重试（≤3）各自可能再触发一张确认卡 —— 上限之外视为链路异常，不再代批。
const PANEL_MAX_PERMISSION_PROMPTS = 8;
// 宿主权限确认卡上面板读取的完整 wire 名（plugin server → mcp__plugin_<server>__<tool>）。
const PAYSWAP_OVERVIEW_TOOL_WIRE_NAME =
  "mcp__plugin_payswap_gateway__payswap_get_account_overview";

interface PayswapCliConfig {
  plugins?: {
    enabledPlugins?: Record<string, boolean>;
    options?: Record<string, Record<string, unknown>>;
  };
}

/**
 * 修复原因（CI run 43174278149 —— 该 spec 历史上首次在 desktop-capable 环境真正
 * 跑过 enable 步）：插件的 enabled/options 持久化由 CLI 分层写入 workspace 层
 * （<home>/ZCodeProject/.zcode/config.json，见该 run 的候选倾倒证据；分层优先级
 * 见 apps/zcode-cli plugins-command 的 user/workspace 注释），旧 reader 只读用户层
 * <home>/.zcode/cli/config.json（workspace 会话下该文件 absent）→ T1 的落盘断言
 * 永远超时。改为读取两级真实 config.json 的并集（workspace 层后读、覆盖 user 层，
 * 与 CLI 的 effective 语义一致）；T5 清理断言因此要求两级都没有 payswap 条目
 * —— 比旧断言更强，不足削弱。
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

async function readPayswapConfigEntry(): Promise<{
  enabled: boolean | undefined;
  financialWorkspace: unknown;
}> {
  let enabled: boolean | undefined;
  let financialWorkspace: unknown;
  // 候选顺序即优先级：后面的层（workspace）覆盖前面的层（user），与 CLI 的
  // effective 读取语义一致；两级都无条目时保持 undefined（T5 清理断言的事实）。
  for (const config of await readCliConfigs()) {
    const layerEnabled = config.plugins?.enabledPlugins?.[PAYSWAP_PLUGIN_ID];
    if (layerEnabled !== undefined) enabled = layerEnabled;
    const layerFinancialWorkspace =
      config.plugins?.options?.[PAYSWAP_PLUGIN_ID]?.financialWorkspace;
    if (layerFinancialWorkspace !== undefined) financialWorkspace = layerFinancialWorkspace;
  }
  return { enabled, financialWorkspace };
}

/** 插件宇宙（listPlugins）里的 payswap enabled 态 —— S 状态的运行时事实。 */
async function payswapUniverseEnabled(): Promise<boolean | undefined> {
  return (await getPluginList()).plugins.find((plugin) => plugin.id === PAYSWAP_PLUGIN_ID)?.enabled;
}

/**
 * 有界等待 config.json 中 payswap 条目达到预期 —— 持久化事实，而非 universe 内存镜像。
 * 修复原因（CI run 43161767622，该 spec 历史上首次跑过 enable 步）：universe 翻转后
 * 立即读盘与配置落盘存在竞态；改为有界等待。超时时倾倒候选配置路径的存在性与内容，
 * 供 CI 日志定位真实写入位置（用户配置 / workspace 配置 / data-base 变体）。
 */
async function waitForPayswapConfigEntry(
  predicate: (entry: {
    enabled: boolean | undefined;
    financialWorkspace: unknown;
  }) => boolean,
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

async function dumpPayswapConfigCandidates(): Promise<void> {
  const homeDir = getE2EAppDataPaths().homeDir;
  const candidates = [
    join(homeDir, ".zcode", "cli", "config.json"),
    join(homeDir, "ZCodeProject", ".zcode", "config.json"),
    join(homeDir, ".zcode", "config.json"),
  ];
  for (const path of candidates) {
    try {
      const content = await readFile(path, "utf8");
      console.log(`[lifecycle-e2e] config candidate ${path}:
${content}`);
    } catch {
      console.log(`[lifecycle-e2e] config candidate ${path}: <absent>`);
    }
  }
}

/**
 * 在真实 plugin-ui 沙箱 guest 中寻找 PaySwap Class A 面板内容。
 * 与 PLM-UI-001 的 waitForSandboxReady 同款遍历：zcode-sandbox:// guest 的
 * main frame 与子 frame 里查询 h1 文本（面板是静态骨架，heading 即就绪标记）。
 */
async function findPayswapPanelGuestHeading(): Promise<string | null> {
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

/**
 * P8 wave A3：读取 PaySwap workspace 面板 guest 的当前视图状态
 * （`data-payswap-state[:refusal]` —— 面板经真实链路（沙箱页面 → 宿主 uiCallTool →
 * 插件 server → bridge → broker）取得的 typed 回答的 DOM 投影）。
 * 与 findPayswapPanelGuestHeading 同款遍历；null = 面板未渲染/未到达回答。
 */
async function payswapPanelGuestState(): Promise<string | null> {
  // 脚本常量必须在回调**内部**：wdio-electron 把回调序列化到主进程重放，闭包变量
  // （模块作用域）在主进程不存在 → ReferenceError → 服务吞成 {}（run3–run11 的
  // 两种失败形态：模板字面量版本挂死 / 闭包版本 {}）。单行、无反引号、零闭包。
  return browser.electron.execute(async (electron) => {
    const probeScript =
      '"use strict"; (function () { try {' +
      "var panel = document.querySelector('[data-payswap-panel]');" +
      "if (!panel) return 'nodoc|h1=' + String((document.querySelector('h1') || {}).textContent || 'none') + '|url=' + String(location.href).slice(0, 80);" +
      "var node = panel.querySelector('[data-payswap-state]');" +
      "if (!node) return panel.hasAttribute('data-payswap-started') ? 'started-empty' : 'empty';" +
      "var refusal = node.getAttribute('data-payswap-refusal');" +
      "var detail = panel.querySelector('.detail, .host-says');" +
      "return 'state:' + node.getAttribute('data-payswap-state') + (refusal ? ':' + refusal : '') + (detail ? '|' + String(detail.textContent).slice(0, 160) : '');" +
      '} catch (error) { return \'probe-error:\' + String(error).slice(0, 120); } })()';
    let shellDoc: string | null = null;
    for (const guest of electron.webContents.getAllWebContents()) {
      if (!guest.getURL().startsWith("zcode-sandbox://")) continue;
      const frames = [guest.mainFrame, ...guest.mainFrame.frames];
      for (const frame of frames) {
        const state = await frame.executeJavaScript(probeScript).catch(
          (error) => "exec-error:" + String(error).slice(0, 120),
        );
        if (typeof state !== "string" || state.length === 0) continue;
        // relay shell 文档（无面板）只留作诊断回退 —— 必须继续扫描插件 iframe。
        if (state.startsWith("nodoc")) { shellDoc ??= state; continue; }
        return state;
      }
    }
    return shellDoc;
  });
}
/** 点击面板 guest 内的 Refresh（页面的唯一交互 —— 重新经真实链路调用工具）。 */
async function clickPayswapPanelRefresh(): Promise<void> {
  // 脚本常量在回调内部（同上：主进程重放无闭包变量）。
  const clicked = await browser.electron.execute(async (electron) => {
    const clickScript =
      '"use strict"; (function () { var button = document.querySelector(\'[data-payswap-panel] [data-payswap-action="refresh"]\'); if (!button) return false; button.click(); return true; })()';
    for (const guest of electron.webContents.getAllWebContents()) {
      if (!guest.getURL().startsWith("zcode-sandbox://")) continue;
      const frames = [guest.mainFrame, ...guest.mainFrame.frames];
      for (const frame of frames) {
        const ok = await frame.executeJavaScript(clickScript).catch(() => false);
        if (ok === true) return true;
      }
    }
    return false;
  });
  if (clicked !== true) throw new Error("PaySwap workspace 面板 guest 中没有 Refresh 按钮");
}
/** 面板已呈现一次回答（typed 拒绝 / 概览 / typed unavailable）—— 区别于 loading 与未挂载。 */
function isPanelAnswer(state: string): boolean {
  return /^state:(refused:|overview|unavailable)/.test(state);
}

/**
 * P8 wave A3：读取宿主就面板读取发起的工具权限确认卡（上游 PermissionDialog ——
 * role=listbox，aria-label「Permission required」/「需要权限」；只挂载在 SessionPane）。
 * 无卡 → null；有卡 → 卡面全文（含被授权工具的完整 wire 名与选项文案）。
 */
function readToolPermissionPrompt(): Promise<string | null> {
  return browser.execute(() => {
    const normalize = (value: string | null | undefined) =>
      (value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    const listbox = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find(
      (element) => {
        const label = normalize(element.getAttribute("aria-label"));
        return label === "Permission required" || label === "需要权限";
      },
    );
    if (!listbox) return null;
    // listbox 只含选项按钮；被授权工具的 wire 名渲染在其上方的卡片体里
    //（McpPermissionBlock —— native run21 证据：listbox 文本只有四个选项文案）。
    // 读整张对话框卡片（含工具名与选项）。
    const card = listbox.closest(".bg-popover") ?? listbox.parentElement ?? listbox;
    return normalize(card.textContent ?? "");
  });
}
/**
 * P8 wave A3：面板经 mcp/uiCallTool 回调本插件工具，而上游法则规定 UI 调用「复用
 * 工具授权路径」（bootstrap mcp-ui/handlers.ts —— 权限仍由现有宿主策略判断）。
 * 默认权限模式下宿主就这一次读取向用户发起工具权限确认：用户应答前面板拿不到
 * 任何回答（loading 照实呈现）。本 spec 以真实用户动作应答（Allow once —— 不写
 * 任何持久允许规则），并在应答前钉两条法则：
 *  - 确认卡指名的工具恰是面板的那一次读取（任何别的权限请求一律拒绝代批）；
 *  - 用户批准前面板零回答（loading / typed unavailable 可；typed 拒绝与数据不可）。
 * 修复原因（PR #149 CI run 47515597576，两腿各 3/3 同点失败）：旧臂假设调用无人
 * 应答即可完成 —— 面板恒 loading；宿主日志 agent.pendingPermissions=1、callTool
 * 挂到会话销毁（"ZCode Protocol client disposed"）。本机旧运行处于 Full access
 * 模式（无确认卡）掩盖了默认模式下的这条真实路径。
 * 返回是否应答了一张确认卡；无卡（如 Full access 模式）→ false，臂照常成立。
 */
async function approvePanelReadPermissionIfAsked(): Promise<boolean> {
  const prompt = await readToolPermissionPrompt();
  if (prompt === null) return false;
  if (!prompt.includes(PAYSWAP_OVERVIEW_TOOL_WIRE_NAME)) {
    throw new Error(
      `宿主权限确认卡指名的不是 PaySwap 面板读取，拒绝代批：${prompt.slice(0, 240)}`,
    );
  }
  const before = await payswapPanelGuestState();
  if (before !== null && /^state:(refused:|overview)/.test(before)) {
    throw new Error(
      `用户批准前面板已渲染回答（${before.slice(0, 120)}）—— 读取未被宿主权限门挡住`,
    );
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
async function issuePanelRead(): Promise<void> {
  const state = await payswapPanelGuestState();
  if (state !== null && isPanelAnswer(state)) await clickPayswapPanelRefresh();
}

/**
 * 诊断：逐层报告 payswap enable 实际落在哪个配置层（与 readCliConfigs 同一候选顺序：
 * user-cli / workspace / user-root）。user-cli 层是 plugin-workspace agent 的配置 reader
 * 实际加载的用户层 —— 面板读取由该 agent 承载（CI run：用户层 enable 后仍答
 * financial_mode_disabled，需要落盘层与加载层的逐层对照）。
 */
async function reportPayswapEnableLayers(label: string): Promise<void> {
  const names = ["user-cli(<home>/.zcode/cli/config.json)", "workspace(.zcode/config.json)", "user-root(<home>/.zcode/config.json)"];
  const configs = await readCliConfigs();
  const homeDir = getE2EAppDataPaths().homeDir;
  for (const [index, name] of names.entries()) {
    const present = configs[index] !== undefined;
    const enabled = present ? configs[index]?.plugins?.enabledPlugins?.[PAYSWAP_PLUGIN_ID] : "<absent>";
    console.log(`[lifecycle-e2e] ${label} enable层[${index}] ${name}: ${String(enabled)}`);
  }
  // 候选路径的存在性（absent 也是事实）。
  for (const candidate of [
    join(homeDir, ".zcode", "cli", "config.json"),
    join(DEFAULT_WORKSPACE, ".zcode", "config.json"),
    join(homeDir, ".zcode", "config.json"),
    join(homeDir, ".zcode", "plugin-workspace", ".zcode", "config.json"),
  ]) {
    console.log(`[lifecycle-e2e] ${label} 路径 ${candidate}: ${existsSync(candidate) ? "存在" : "<absent>"}`);
  }
}
/**
 * 等待面板到达预期状态。两条真实的宿主/链路事实由本循环如实驾驭：
 *  - 宿主权限确认卡（见 approvePanelReadPermissionIfAsked）—— 应答后链路继续；
 *  - 传输臂的诚实重试：页面自身契约是「无自动重试」（三码拒绝永不重试 —— 面板
 *    如实呈现），工具调用链的抖动（页面 typed unavailable）由**测试**经页面自己的
 *    Refresh 交互有界重试（≤3 次；三码拒绝照实到达即通过 —— 重试永不改写断言语义）。
 * 到达后再读一次确认状态稳定（修复原因：旧页面胶水在宿主上下文变化时把回答重绘
 * 回 loading —— plugin controller 电池 C2 / 胶水电池 W2 的 E2E 投影）。
 */
async function waitForPayswapPanelState(expected: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let refreshes = 0;
  let approvals = 0;
  let last: string | null = null;
  // 探针返回 "state:<code>|<诊断 detail>"（detail 供失败诊断）—— 断言只比对 typed
  // 状态前缀（= 码完全相等，永不改写）；detail 后缀不参与比较。
  const matches = (state: string | null): boolean =>
    typeof state === "string" && (state.split("|")[0] ?? "") === expected;
  while (Date.now() < deadline) {
    last = await payswapPanelGuestState();
    if (matches(last)) {
      await browser.pause(2_500);
      if (matches(await payswapPanelGuestState())) {
        console.log(
          `[lifecycle-e2e] 面板到达 ${expected}（宿主权限确认应答 ${approvals} 次，传输重试 ${refreshes} 次）`,
        );
        return;
      }
      last = await payswapPanelGuestState();
    }
    if (await approvePanelReadPermissionIfAsked()) {
      approvals += 1;
      if (approvals > PANEL_MAX_PERMISSION_PROMPTS) {
        throw new Error(`宿主就面板读取反复发起权限确认（>${PANEL_MAX_PERMISSION_PROMPTS} 次）—— 链路异常，停止代批`);
      }
      await browser.pause(1_000);
      continue;
    }
    if (typeof last === "string" && last.startsWith("state:unavailable") && refreshes < 3) {
      await clickPayswapPanelRefresh();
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
      approvalNodes: nodes
        .slice(0, 8)
        .map((element) => element.getAttribute("data-testid")),
      bodySnippet: document.body.innerText.slice(0, 400),
    };
  });
  const pendingPrompt = await readToolPermissionPrompt();
  throw new Error(
    `面板状态未到达 ${expected}（最后： ${String(last)}，refreshes=${refreshes}，` +
    `权限确认应答=${approvals}） 待应答的宿主确认卡: ${String(pendingPrompt).slice(0, 240)} ` +
    `主窗口审批面: ${JSON.stringify(approvalDiag).slice(0, 400)}`
  );
}

/**
 * 经真实 open-ui 路径打开 workspace 面板：插件详情的 open-ui → 表面选择 → workspace
 * → onOpenDraftUi（根草稿会话面板；恒返回 chat 主视图）。三臂共用 —— 它也是改完
 * 设置后回到面板的真实用户路径，且权限确认卡只挂载在 SessionPane，读取必须在
 * 该视图内发起。
 */
async function openWorkspacePanelThroughRealUi(): Promise<void> {
  await waitForPluginControl("plugin-store-open-ui", { pluginId: PAYSWAP_PLUGIN_ID }, 30_000);
  // payswap 声明 3 个 surface → open() 必先弹「选择表面」对话框等用户选择（单 surface
  // 的未来变体直接开面板 —— 对话框缺席时以面板已渲染为准）。配置保存后插件 MCP 可能
  // 仍在重启：listSurfaces 未就绪时点 open-ui 只会 toast —— 有界重试同一真实点击。
  let pickerShown = false;
  for (let attempt = 0; attempt < 3 && !pickerShown; attempt += 1) {
    console.log(`[lifecycle-e2e] open-ui 第 ${attempt + 1} 次点击（配置保存后的 MCP 冷启可超 20s）`);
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
    console.log(`[lifecycle-e2e] 表面选择对话框 ${pickerShown ? "出现" : "未出现"}（第 ${attempt + 1} 轮）`);
  }
  if (!pickerShown) {
    if ((await findPayswapPanelGuestHeading()) === WORKSPACE_PANEL_HEADING) return;
    throw new Error("open-ui 后既未出现表面选择对话框，也未直接打开 PaySwap 面板");
  }
  // 修复原因（native Windows 反复复现，run3/run6）：对 surface-option 的 wdio
  // elementClick 在面板生成（A3 起 = 625KB 内联数据页面的沙箱挂载）期间从不回包，
  // 命令悬挂至会话删除；应用侧日志证明点击已生效（prepareSandbox 紧随其后）。改走
  // browser.execute 的真实 DOM click（本 spec 对 plugin-settings-plugin-row 的既有
  // 先例）—— 绕开 chromedriver 的 click-ack 死等，断言语义不变。
  await browser.execute((surfaceId) => {
    const option = document.querySelector(
      `[data-testid="plugin-store-surface-option"][data-surface-id="${surfaceId}"]`,
    );
    if (!(option instanceof HTMLElement)) throw new Error("workspace surface option is missing");
    option.click();
  }, "workspace");
}

/** 等待 workspace 面板在真实插件沙箱 guest 中渲染（三臂共用的就绪门）。 */
async function waitForWorkspacePanelRendered(): Promise<void> {
  await browser.waitUntil(
    async () => (await findPayswapPanelGuestHeading()) === WORKSPACE_PANEL_HEADING,
    {
      timeout: 60_000,
      timeoutMsg: "PaySwap workspace 面板未在真实插件沙箱 guest 中渲染",
    },
  );
}

/**
 * 经真实设置开关翻转 financialWorkspace 并保存（T6/T2 同源的 PluginConfigControls：
 * Switch 只写草稿，持久化必须经真实保存按钮），随后沿真实导航回到商店列表并重开
 * 面板（面板法则「仅手动刷新」—— 翻转不会自动重读，读取由重开/Refresh 发起）。
 */
async function setFinancialWorkspaceThroughRealSwitch(value: boolean): Promise<void> {
  // 修复原因（CI run 43442176637，T6 首次真实执行即断在 config-input）：旧步骤走
  // 主导航商店详情——PluginStorePage 的 advanced 注入只有 warnings/rootPath/hooks，
  // 不含 PluginConfigControls（config-input 只在设置管理页详情渲染，PluginsSection
  // 的 advanced 注入）。改走 PLM-UI-001 的被验证管理页路径（openPluginSettings →
  // openManageView → 行内卡片进详情）。保持默认 user 作用域——保存落在用户层
  // config，正是 T5 既有卸载流清理的层（uninstall 的 removePluginFromFileConfig
  // 只清 configResult.sources.user.path）。另：Switch 只写草稿，持久化必须经真实
  // 保存按钮（onSetDraft → onSave），旧步骤缺这一步。
  await openPluginSettings();
  await openManageView();
  await waitForPluginControl(
    "plugin-settings-plugin-row",
    { pluginId: PAYSWAP_PLUGIN_ID },
    30_000,
  );
  await browser.execute(
    (pluginId) => {
      const row = document.querySelector(
        `[data-testid="plugin-settings-plugin-row"][data-plugin-id="${pluginId}"] [data-testid="plugin-store-card"]`,
      );
      if (!(row instanceof HTMLElement)) throw new Error("管理页缺少 PaySwap 插件行");
      row.click();
    },
    PAYSWAP_PLUGIN_ID,
  );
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
/** 从工作区侧栏打开插件市场（side-pane 市场 —— onOpenUi 只在此上下文提供）。 */
async function openSidePaneMarket(): Promise<void> {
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
async function backToStoreList(): Promise<void> {
  if (await hasPluginControl("plugin-store-detail-back")) {
    await clickPluginControl("plugin-store-detail-back");
  }
}

/**
 * 经真实开关翻转启用态（不使用 setPluginEnabledThroughUi —— 其内部 30s 轮窗
 * 在本沙盒不够：enable 触发 session/agent 重建（含官方插件 MCP 冷启），恢复
 * 可超 30s；这里自己读开关、点击、并用宽裕窗口等运行时事实）。
 */
async function setPayswapEnabledThroughSwitch(enabled: boolean): Promise<void> {
  const current = await browser.execute(
    (pluginId) => {
      const element = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="plugin-store-enabled-switch"]'),
      ).find((candidate) => candidate.dataset.pluginId === pluginId);
      return element?.getAttribute("data-state") === "checked";
    },
    PAYSWAP_PLUGIN_ID,
  );
  if (current !== enabled) {
    await clickPluginControl("plugin-store-enabled-switch", { pluginId: PAYSWAP_PLUGIN_ID });
  }
  await browser.waitUntil(async () => (await payswapUniverseEnabled()) === enabled, {
    timeout: 120_000,
    timeoutMsg: `PaySwap enabled state did not become ${enabled} through the real switch`,
  });
}

describe("P1.8：官方 PaySwap 插件既有生命周期 browser-verified 臂", function () {
  // 注册期生效（套件级）：wdio 的 mocha 包装器在测试**启动瞬间**捕获 runnable 超时，
  // 测试体内 this.timeout() 对它不生效 —— 修复原因（native run22）：三臂把用例推过
  // 注册期预算，包装器以裸 Error("Timeout") 在 ~128s 杀死用例（S1 执行中途）。
  this.timeout(LIFECYCLE_TIMEOUT_MS);
  before(async function () {
    // 冷启动 + 延迟静态服务下工作区就绪可超过 60s（与 D12.7 真实窗口臂同因）。
    await waitForDefaultWorkspaceReady(120_000);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("S0b 基线→enable→S1（表面打开）→opt-in→S2→disable→S0b→卸载（抑制）→恢复（marketplace install）", async function () {

    // --- S0b 基线：官方 seed 随包安装（已发现、未启用） ---
    await waitUntilPluginOverview(
      (overview) =>
        !overview.installedPlugins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID) &&
        !overview.restorableBuiltins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID),
      "PaySwap was not in the S0b seed baseline (installed-registry or suppressed)",
    );
    await waitUntilPluginList(
      (list) =>
        list.plugins.some(
          (plugin) => plugin.id === PAYSWAP_PLUGIN_ID && plugin.enabled === false,
        ),
      "PaySwap was not discovered by the official seed (S0b universe baseline)",
    );
    expect(await payswapUniverseEnabled()).toBe(false);
    expect((await readPayswapConfigEntry()).financialWorkspace).toBeUndefined();

    // --- T1 enable（S0b→S1）：side-pane 市场卡上的真实开关 ---
    await openSidePaneMarket();
    await waitForPluginCard(PAYSWAP_PLUGIN_ID, 60_000);
    await openPluginCard(PAYSWAP_PLUGIN_ID);
    await waitForPluginControl("plugin-store-component-section", { componentKind: "mcp" }, 30_000);
    await backToStoreList();
    await setPayswapEnabledThroughSwitch(true);
    // 修复原因：见 waitForPayswapConfigEntry —— T1 的持久化事实用有界等待观察，
    // 不再依赖 universe 翻转后的立即读盘（首次 CI 全量运行 line-193 的证据缺口）。
    await waitForPayswapConfigEntry(
      (entry) => entry.enabled === true,
      "T1 enable 后 enabledPlugins[payswap] 未在 30s 内落盘",
    );

    // --- A3 补充（CI run 47528854882 实证）：面板草稿会话由隐藏 plugin-workspace agent
    // 承载 —— 其合并 config 不含 ZCodeProject 工作区层的 enable（T1 写工作区层），law 的
    // live-state reader 依其自身工作区如实答 financial_mode_disabled。经真实设置页
    // （scope=user → manage 开关）补一笔用户层 enable —— 用户层是所有 workspace agent
    // 都合并的层，面板读取由此抵达三码法则（not_opted_in）。
    await openPluginManagementSettings();
    await selectPluginSettingsScope("user");
    await setPluginEnabledThroughUi(PAYSWAP_PLUGIN_ID, true, "manage");
    await reportPayswapEnableLayers("T1+user-scope后");
    await dumpPayswapConfigCandidates();

    // --- S1：Class A 表面经真实 plugin-ui 沙箱打开（主导航设置详情的 open-ui，draft 入口） ---
    // 修复原因（CI run 43415362076，S1 之后为该 spec 首次真实执行）：side-pane 市场详情
    // 的 open-ui 依赖目标会话（useMarketPluginUi 的 needsSession 守卫），本 spec 不发
    // 首轮消息、无绑定会话 → toast 拒开，沙箱永不 spawn（agent/desktop 日志零
    // pluginSandbox/payswap MCP 活动即为证据）。改走 PLM-UI-001 的被验证路径：
    // 主导航设置详情的 open-ui（onOpenDraftUi —— 根草稿上下文），同为真实 plugin-ui
    // 沙箱（spawn server → uiCallTool → 沙箱 guest）。
    await openPluginSettings();
    await openPluginCard(PAYSWAP_PLUGIN_ID);
    await openWorkspacePanelThroughRealUi();
    await waitForWorkspacePanelRendered();

    // --- P8 wave A3（S1）：面板 = 数据页面 —— 页面挂载即经真实链路调用
    // payswap_get_account_overview（workspace 视图），S1（未 opt-in）的 typed 回答
    // not_opted_in 渲染在面板 guest 里（不再是任何静态骨架/占位）。默认权限模式下
    // 宿主先就这次读取发起工具权限确认 —— 由 waitForPayswapPanelState 以真实用户
    // 动作应答（应答前面板零回答）。
    await reportPayswapEnableLayers("S1读取前");
    await issuePanelRead();
    await waitForPayswapPanelState("state:refused:not_opted_in", PANEL_READ_TIMEOUT_MS);

    // --- T6 + T2 + P8 wave A3（S2）：真实开关 opt-in → 面板重开读取 → not_connected ---
    // S2 语义的**面板投影**：已 opt-in、无已连接账户 → 拒绝即如实回答；面板不渲染
    // 任何账户数据（一个都不存在）。翻转经真实设置开关与保存按钮，持久化落在真实
    // config.json；随后沿真实导航重开面板发起读取（面板法则「仅手动刷新」—— 翻转
    // 不会自动重读；权限确认卡只挂载在草稿会话面板所在的 SessionPane）。
    await setFinancialWorkspaceThroughRealSwitch(true);
    await waitForWorkspacePanelRendered();
    await issuePanelRead();
    await waitForPayswapPanelState("state:refused:not_connected", PANEL_READ_TIMEOUT_MS);

    // --- A3 opt-out 臂：把 financialWorkspace 翻回 false（同一真实开关），面板重开
    // 读取 → not_opted_in —— opt-out 经整条生产链路即时生效（工具语义臂的面板投影）。
    await setFinancialWorkspaceThroughRealSwitch(false);
    await waitForWorkspacePanelRendered();
    await issuePanelRead();
    await waitForPayswapPanelState("state:refused:not_opted_in", PANEL_READ_TIMEOUT_MS);

    // --- T4 disable（→S0b）：enabled=false，仍在插件宇宙 ---
    // 修复原因（A3 起）：前三臂之后主窗口停在草稿会话面板（读取在该视图内完成），经
    // 真实设置入口回到商店列表 —— 商店卡真实开关（与 T1 同源，写 workspace 层）。
    await openPluginSettings();
    await setPayswapEnabledThroughSwitch(false);

    // --- T5 uninstall（→S0a 抑制态）：确认卸载 → suppressed（restorable 投影）；
    //     既有卸载流移除 enabledPlugins 与 options 条目 ---
    // 修复原因（T5 首次真实执行前预防）：item-menu/uninstall 在卡片上（列表视图），
    // 旧步骤先 openPluginCard 进详情后点不到卡片菜单；卸载从商店列表卡直接走。
    // 文件断言语义修正：既有卸载流清理的是用户层（uninstall 只清
    // configResult.sources.user.path），T2 的 userConfig 写在用户层 → 断言
    // financialWorkspace 被清；T4 的显式 disable 写在 workspace 层且可持续
    // （scope 配置事实，非卸载泄漏）→ 断言任何层都不再持有 enabled=true。
    await uninstallPluginThroughUi(PAYSWAP_PLUGIN_ID, true);
    await waitUntilPluginOverview(
      (overview) =>
        !overview.installedPlugins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID) &&
        overview.restorableBuiltins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID),
      "PaySwap did not reach the suppressed/restorable state after uninstall",
      120_000,
    );
    await browser.waitUntil(
      async () => {
        const entry = await readPayswapConfigEntry();
        return entry.financialWorkspace === undefined && entry.enabled !== true;
      },
      {
        timeout: 30_000,
        timeoutMsg: "卸载后 userConfig/启用态未被既有卸载流清理（T5）",
      },
    );

    // --- 恢复（marketplace install 管线）：restorable 卡 install 点击 → S0b ---
    // 修复原因（CI run 43447139431）：installPluginThroughUi 的落位断言是 marketplace
    // 安装记录语义（installedPlugins.some）——被抑制内置插件的恢复走去抑制 + 重 seed，
    // 恢复后的 S0b 基线是「available」而非安装记录（与本 spec 开头的 S0b 基线同一事实：
    // installed 与 restorable 两列表都不含 payswap）。旧等待永远为 false，120s 轮询
    // 后超时。改为直接断言恢复语义：不再 restorable（去抑制生效）→ 宇宙 enabled=false
    // → userConfig 清白（后续既有断言）。
    await waitForPluginCard(PAYSWAP_PLUGIN_ID, 60_000);
    await clickPluginControl("plugin-store-install", { pluginId: PAYSWAP_PLUGIN_ID });
    await waitUntilPluginOverview(
      (overview) => !overview.restorableBuiltins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID),
      "PaySwap did not restore cleanly through the marketplace pipeline",
      120_000,
    );
    await waitUntilPluginList(
      (list) =>
        list.plugins.some(
          (plugin) => plugin.id === PAYSWAP_PLUGIN_ID && plugin.enabled === false,
        ),
      "PaySwap did not return to the S0b universe baseline after restore",
    );
    expect((await readPayswapConfigEntry()).financialWorkspace).toBeUndefined();
  });
});
