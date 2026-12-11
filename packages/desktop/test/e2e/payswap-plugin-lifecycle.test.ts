import { clearAppData, waitForDefaultWorkspaceReady } from "./helpers/desktop-app.js";
import {
  clickPluginControl,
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
import {
  PAYSWAP_OVERVIEW_TOOL_WIRE_NAME,
  PAYSWAP_PLUGIN_ID,
  backToStoreList,
  dumpPayswapConfigCandidates,
  issuePanelRead,
  openSidePaneMarket,
  openWorkspacePanelThroughRealUi,
  payswapPanelStateId,
  payswapUniverseEnabled,
  readPayswapConfigEntry,
  reportPayswapEnableLayers,
  setFinancialWorkspaceThroughRealSwitch,
  setPayswapEnabledThroughSwitch,
  waitForPayswapConfigEntry,
  waitForPayswapPanelView,
  waitForWorkspacePanelRendered,
  type PayswapGuestPanelView,
  type PayswapPanelPage,
} from "./helpers/payswap-workspace-panel.js";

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
 *
 * P8 wave I-b：面板页现在并列渲染账户概览与控制面两个容器。本 spec 只断言
 * `[data-payswap-panel]`（账户概览），控制面臂有自己的 native journey spec。
 */

// P8 wave A3：新增三臂（S1 链路回答 / S2 翻转 / opt-out 翻转）。每臂 = 一次真实设置
// 导航 + 面板重开 + 宽裕的「宿主权限确认 + 链路回答」窗口 —— 修复原因（native run23/24，
// 操作者在场证据）：确认卡逐次应答 + 慢链路往返可以把 150s 烧完，旧预算在旅程
// 仍在推进时把用例杀死（面板回答从未到达断言）。dev 机实测链路全程可达。
const LIFECYCLE_TIMEOUT_MS = 1_500_000;
const PANEL_READ_TIMEOUT_MS = 420_000;

/** 本 spec 的面板容器 = 账户概览；只代批该工具自己的权限确认卡。 */
const OVERVIEW_PANEL: PayswapPanelPage = {
  containerSelector: "[data-payswap-panel]",
  acceptedWireNames: [PAYSWAP_OVERVIEW_TOOL_WIRE_NAME],
  targetWireNames: [PAYSWAP_OVERVIEW_TOOL_WIRE_NAME],
  isAnswered: (view: PayswapGuestPanelView): boolean =>
    view.kind === "state" &&
    (view.state === "refused" || view.state === "overview" || view.state === "unavailable"),
};

/**
 * 等待面板到达预期状态（稳定状态前缀比较；detail 后缀不参与比较）。权限确认与
 * 传输重试的驾驭法则住共享辅助面 `waitForPayswapPanelView`。
 */
async function waitForPayswapPanelState(expected: string, timeoutMs: number): Promise<void> {
  await waitForPayswapPanelView(OVERVIEW_PANEL, {
    expected,
    timeoutMs,
    // 探针返回 "state:<code>|<诊断 detail>" —— 断言只比对 typed 状态前缀
    //（= 码完全相等，永不改写）。
    matches: (view) => (payswapPanelStateId(view).split("|")[0] ?? "") === expected,
  });
}

/** 从工作区侧栏打开插件市场（side-pane 市场 —— onOpenUi 只在此上下文提供）。 */
// （openSidePaneMarket / backToStoreList / setPayswapEnabledThroughSwitch 已迁入
// 共享辅助面 payswap-workspace-panel.ts —— 控制面 spec 复用同一真实路径。）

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
        list.plugins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID && plugin.enabled === false),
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
    await issuePanelRead(OVERVIEW_PANEL);
    await waitForPayswapPanelState("state:refused:not_opted_in", PANEL_READ_TIMEOUT_MS);

    // --- T6 + T2 + P8 wave A3（S2）：真实开关 opt-in → 面板重开读取 → not_connected ---
    // S2 语义的**面板投影**：已 opt-in、无已连接账户 → 拒绝即如实回答；面板不渲染
    // 任何账户数据（一个都不存在）。翻转经真实设置开关与保存按钮，持久化落在真实
    // config.json；随后沿真实导航重开面板发起读取（面板法则「仅手动刷新」——
    // 翻转不会自动重读；权限确认卡只挂载在草稿会话面板所在的 SessionPane）。
    await setFinancialWorkspaceThroughRealSwitch(true);
    await waitForWorkspacePanelRendered();
    await issuePanelRead(OVERVIEW_PANEL);
    await waitForPayswapPanelState("state:refused:not_connected", PANEL_READ_TIMEOUT_MS);

    // --- A3 opt-out 臂：把 financialWorkspace 翻回 false（同一真实开关），面板重开
    // 读取 → not_opted_in —— opt-out 经整条生产链路即时生效（工具语义臂的面板投影）。
    await setFinancialWorkspaceThroughRealSwitch(false);
    await waitForWorkspacePanelRendered();
    await issuePanelRead(OVERVIEW_PANEL);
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
        list.plugins.some((plugin) => plugin.id === PAYSWAP_PLUGIN_ID && plugin.enabled === false),
      "PaySwap did not return to the S0b universe baseline after restore",
    );
    expect((await readPayswapConfigEntry()).financialWorkspace).toBeUndefined();
  });
});
