/**
 * P8 wave I-b —— 统一资金移动控制面的 **native Windows 桌面旅程**（shared
 * CONTRACT「P8 wave I-b」；plugin CONTRACT「P8 wave I-b」）。
 *
 * 证明的路径（真实 app boot → 真实设置 UI 启用/opt-in → 真实 open-ui → 真实
 * plugin-ui 沙箱页面 → 真实 MCP 工具链 → 真实 durable 装配）：
 *
 * 1. **门第一**：durable 受保护数据从未 opt-in 时，控制面读取整体 typed 拒绝
 *    `protected_data_never_opted_in` —— 拒绝替换整个视图（零 item）。
 * 2. **空聚合 = not_connected**：opt-in 后、零已声明意图 = 业务拒绝（空 view 不是
 *    数据）；面板如实呈现，不渲染空列表。
 * 3. **证据行 / 候选行**：durable 意图投影 + recipient registry 种入两个候选工作区
 *    （默认工作区 / 隐藏 plugin-workspace）—— 成功视图恰好呈现**其中一个**工作区的
 *    两条意图（rendered intent identity 即真实 workspaceKey 的证据）；验证行 =
 *    `evidence-backed`（九域 basis 全在场），未验证行 = `candidate-route` 且
 *    `recipientRefusalCode=recipient_unverified`；grant/route 诚实缺席，永不
 *    authorized。
 * 4. **opt-out / revoke 整视图替换**：门拒绝替换整个视图 —— 零 item、无陈旧行。
 * 5. **重启存活**：真实 Electron 重启后同一 durable 库重新装配；重开面板读取仍
 *    呈现同两条意图与同一九域 basis；`resolveProtectedDataState` 仍 = allowed。
 *
 * 边界：本 spec 不激活 live gate、不触达任何真实 provider/凭据；durable 种子只经
 * 进程内 E2E 桥（生产装配 `runtime.durableState`）写入测试库。
 */

import { join } from "node:path";
import { PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID } from "@zcode/shared/payswap";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  getE2EAppDataPaths,
  waitForDefaultWorkspaceReady,
} from "./helpers/desktop-app.js";
import {
  openPluginCard,
  openPluginManagementSettings,
  openPluginSettings,
  restartPluginLifecycleApp,
  selectPluginSettingsScope,
  setPluginEnabledThroughUi,
  waitForPluginCard,
  waitForPluginControl,
} from "./helpers/plugin-management-lifecycle.js";
import {
  PAYSWAP_CONTROL_SURFACE_TOOL_WIRE_NAME,
  PAYSWAP_OVERVIEW_TOOL_WIRE_NAME,
  PAYSWAP_PLUGIN_ID,
  backToStoreList,
  issuePanelRead,
  openSidePaneMarket,
  openWorkspacePanelThroughRealUi,
  setFinancialWorkspaceThroughRealSwitch,
  setPayswapEnabledThroughSwitch,
  waitForPayswapConfigEntry,
  waitForPayswapPanelView,
  waitForWorkspacePanelRendered,
  type PayswapGuestPanelItem,
  type PayswapGuestPanelView,
  type PayswapPanelPage,
} from "./helpers/payswap-workspace-panel.js";

// 一次真实设置导航 + 逐次读取（含宿主权限确认应答）的宽裕上限；与 lifecycle 臂
// 同族的原生证据节奏（面板读取链路的冷启/确认/往返可占数分钟）。
const JOURNEY_TIMEOUT_MS = 2_700_000;
const PANEL_READ_TIMEOUT_MS = 420_000;

const PRINCIPAL_ID = PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID;
const DECLARED_AT = "2026-12-11T00:00:00.000Z";
const VERIFIED_AT = "2026-12-11T00:00:01.000Z";
const DISCLOSED_AT = "2026-12-11T00:00:02.000Z";
const OPT_IN_AT = "2026-12-11T00:00:03.000Z";
const OPT_OUT_AT = "2026-12-11T00:00:04.000Z";
const REVOKE_AT = "2026-12-11T00:00:05.000Z";
const REOPT_IN_AT = "2026-12-11T00:00:06.000Z";

const VERIFIED_RECIPIENT_ID = "recipient-p8ib-e2e-verified";
const UNVERIFIED_RECIPIENT_ID = "recipient-p8ib-e2e-unverified";

/** 控制面容器（十一态视图 + 九域 basis 的机器可读渲染面）。 */
const CONTROL_SURFACE_PAGE: PayswapPanelPage = {
  containerSelector: "[data-payswap-control-surface]",
  // 同一页面并列读取账户概览与控制面 —— 两张确认卡都是本页自己的读取；
  // 代批只认这两个 wire 名，别的权限请求一律拒绝代批。
  acceptedWireNames: [PAYSWAP_OVERVIEW_TOOL_WIRE_NAME, PAYSWAP_CONTROL_SURFACE_TOOL_WIRE_NAME],
  targetWireNames: [PAYSWAP_CONTROL_SURFACE_TOOL_WIRE_NAME],
  isAnswered: (view: PayswapGuestPanelView): boolean =>
    view.kind === "state" &&
    (view.state === "refused" || view.state === "control-surface" || view.state === "unavailable"),
};

/** 九域 basis 的机器可读属性名（面板渲染契约的闭集）。 */
const BASIS_DOMAINS = [
  "route",
  "recipient",
  "grant",
  "consent",
  "consent-refused",
  "offer",
  "execution",
  "reconciliation",
  "recipient-refusal",
] as const;

interface DurableStoreSurface {
  declareIntent(input: unknown): unknown;
  declareRecipient(input: unknown): unknown;
  verifyRecipient(input: unknown): unknown;
  recordProtectedDataDisclosure(input: unknown): unknown;
  recordProtectedDataTransition(input: unknown): unknown;
  listIntentProjections(input: unknown): unknown;
  resolveProtectedDataState(input: unknown): unknown;
}

interface DurableStateE2EBridge {
  getDurableState(): { readonly store: DurableStoreSurface };
}

/**
 * 进程内桥调用（与 D3 counterpart 同款）：回调只做 command 分派 —— 模块作用域
 * 常量不会被序列化进 main，参数一律经 execute 的 args 传递。
 */
async function durableBridge<T>(command: string, payload?: unknown): Promise<T> {
  return browser.electron.execute(
    async (_electron, cmd: string, arg: unknown): Promise<unknown> => {
      const bridge = (
        globalThis as { __zcodePayswapDesktopDurableStateE2E?: DurableStateE2EBridge }
      ).__zcodePayswapDesktopDurableStateE2E;
      if (bridge === undefined) {
        throw new Error("payswap desktop durable-state E2E bridge not installed");
      }
      const store = bridge.getDurableState().store;
      switch (cmd) {
        case "declareIntent":
          return store.declareIntent(arg);
        case "declareRecipient":
          return store.declareRecipient(arg);
        case "verifyRecipient":
          return store.verifyRecipient(arg);
        case "recordProtectedDataDisclosure":
          return store.recordProtectedDataDisclosure(arg);
        case "recordProtectedDataTransition":
          return store.recordProtectedDataTransition(arg);
        case "listIntentProjections":
          return store.listIntentProjections(arg);
        case "resolveProtectedDataState":
          return store.resolveProtectedDataState(arg);
        default:
          throw new Error(`unknown payswap control-surface bridge command: ${cmd}`);
      }
    },
    command,
    payload,
  ) as Promise<T>;
}

interface WorkspaceCandidate {
  readonly workspaceId: string;
  readonly prefix: string;
}

function intentIdsOf(candidate: WorkspaceCandidate): string[] {
  return [`${candidate.prefix}-verified`, `${candidate.prefix}-unverified`].sort();
}

/** 本臂的拒绝断言：typed 码完全相等，且整个视图被替换为零 item。 */
function refusalMatches(code: string) {
  return (view: PayswapGuestPanelView): boolean =>
    view.kind === "state" &&
    view.state === "refused" &&
    view.refusal === code &&
    view.items.length === 0;
}

/** 拒绝视图的 DOM 事实：零 item（无 article 行，亦无 data-payswap-items 计数）。 */
function assertRefusalReplacedView(view: PayswapGuestPanelView, code: string): void {
  expect(view.kind).toBe("state");
  if (view.kind !== "state") return;
  expect(view.state).toBe("refused");
  expect(view.refusal).toBe(code);
  expect(view.itemCount).toBeNull();
  expect(view.items).toHaveLength(0);
}

function assertBasis(
  basis: Readonly<Record<string, string | null>>,
  expected: { readonly recipient: string; readonly recipientRefusal: string },
): void {
  // 九域机器可读 why 全部在场 —— 缺一域即渲染契约破损。
  for (const domain of BASIS_DOMAINS) {
    expect(basis[domain]).not.toBeNull();
  }
  // 生产装配本波只供给 durable 投影；route/grant/consent/offer/execution 的诚实
  // 缺席原样呈现，route 居首而无 grant 永不 authorized。
  expect(basis.route).toBe("absent");
  expect(basis.recipient).toBe(expected.recipient);
  expect(basis.grant).toBe("absent");
  expect(basis.consent).toBe("not-outstanding");
  expect(basis["consent-refused"]).toBe("false");
  expect(basis.offer).toBe("not-outstanding");
  expect(basis.execution).toBe("none");
  expect(basis.reconciliation).toBe("none");
  expect(basis["recipient-refusal"]).toBe(expected.recipientRefusal);
}

/** 成功视图的两行：验证行 = evidence-backed；未验证行 = candidate-route。 */
function assertTwoStateItems(
  items: readonly PayswapGuestPanelItem[],
  candidate: WorkspaceCandidate,
): void {
  expect(items.map((item) => item.intentId).sort()).toEqual(intentIdsOf(candidate));
  const verified = items.find((item) => item.intentId === `${candidate.prefix}-verified`);
  const unverified = items.find((item) => item.intentId === `${candidate.prefix}-unverified`);
  expect(verified).toBeDefined();
  expect(unverified).toBeDefined();
  if (verified === undefined || unverified === undefined) return;
  expect(verified.displayState).toBe("evidence-backed");
  assertBasis(verified.basis, { recipient: "verified", recipientRefusal: "none" });
  expect(unverified.displayState).toBe("candidate-route");
  assertBasis(unverified.basis, {
    recipient: "not-verified",
    recipientRefusal: "recipient_unverified",
  });
}

/** 由渲染出的 intent identity 反推面板真实 workspaceKey（恰命中一个候选）。 */
function resolveRenderedCandidate(
  items: readonly PayswapGuestPanelItem[],
  candidates: readonly WorkspaceCandidate[],
): WorkspaceCandidate {
  const rendered = items.map((item) => item.intentId).sort();
  const matches = candidates.filter(
    (candidate) => JSON.stringify(intentIdsOf(candidate)) === JSON.stringify(rendered),
  );
  if (matches.length !== 1) {
    throw new Error(
      `控制面渲染的 intent identity 未恰命中一个候选工作区：rendered=${JSON.stringify(rendered)}；` +
        `候选=${JSON.stringify(candidates.map((candidate) => ({ workspaceId: candidate.workspaceId, ids: intentIdsOf(candidate) })))}`,
    );
  }
  const [match] = matches;
  if (match === undefined) {
    throw new Error("control surface candidate resolution produced no match");
  }
  return match;
}

function successMatches() {
  return (view: PayswapGuestPanelView): boolean =>
    view.kind === "state" && view.state === "control-surface" && view.items.length === 2;
}

type PayswapGuestPanelStateView = Extract<PayswapGuestPanelView, { readonly kind: "state" }>;

async function expectControlSurfaceSuccess(expected: string): Promise<PayswapGuestPanelStateView> {
  await issuePanelRead(CONTROL_SURFACE_PAGE);
  const view = await waitForPayswapPanelView(CONTROL_SURFACE_PAGE, {
    expected,
    timeoutMs: PANEL_READ_TIMEOUT_MS,
    matches: successMatches(),
  });
  if (view.kind !== "state") {
    throw new Error(`control surface success expectation returned ${view.kind}`);
  }
  return view;
}

async function expectRefusal(code: string): Promise<PayswapGuestPanelView> {
  await issuePanelRead(CONTROL_SURFACE_PAGE);
  const view = await waitForPayswapPanelView(CONTROL_SURFACE_PAGE, {
    expected: `refused:${code}`,
    timeoutMs: PANEL_READ_TIMEOUT_MS,
    matches: refusalMatches(code),
  });
  assertRefusalReplacedView(view, code);
  return view;
}

async function seedProtectedDataOptIn(workspaceId: string, at: string): Promise<void> {
  const disclosure = await durableBridge<{ status: string }>("recordProtectedDataDisclosure", {
    workspaceId,
    principalId: PRINCIPAL_ID,
    subject: "payswap control surface native e2e",
    disclosedAt: DISCLOSED_AT,
  });
  expect(disclosure.status).toBe("recorded");
  const transition = await durableBridge<{ status: string }>("recordProtectedDataTransition", {
    workspaceId,
    principalId: PRINCIPAL_ID,
    transition: "opted-in",
    at,
    reason: "payswap control surface native e2e opt-in",
  });
  expect(transition.status).toBe("recorded");
}

/** recipient registry：已验证目的地 + 仅声明（未验证）目的地。 */
async function seedRecipients(workspaceId: string): Promise<void> {
  const declaredVerified = await durableBridge<{ status: string }>("declareRecipient", {
    workspaceId,
    recipientId: VERIFIED_RECIPIENT_ID,
    principalId: PRINCIPAL_ID,
    materialJson: JSON.stringify({
      displayName: "P8 I-b verified recipient",
      destinations: [{ rail: { class: "card" }, currency: "USD" }],
    }),
    declaredAt: DECLARED_AT,
  });
  expect(declaredVerified.status).toBe("declared");
  const verified = await durableBridge<{ status: string }>("verifyRecipient", {
    workspaceId,
    recipientId: VERIFIED_RECIPIENT_ID,
    revision: 1,
    verificationId: `verification-${workspaceId}`,
    evidenceRef: `evidence-${workspaceId}`,
    source: "verified-recipient-registry",
    verifiedAt: VERIFIED_AT,
    acceptancesJson: JSON.stringify([{ rail: { class: "card" }, currency: "USD" }]),
    freshnessBoundMs: 86_400_000,
    verifiedBy: "p8ib-native-e2e",
  });
  expect(verified.status).toBe("verified");
  const declaredOnly = await durableBridge<{ status: string }>("declareRecipient", {
    workspaceId,
    recipientId: UNVERIFIED_RECIPIENT_ID,
    principalId: PRINCIPAL_ID,
    materialJson: JSON.stringify({
      displayName: "P8 I-b declared-only recipient",
      destinations: [{ rail: { class: "card" }, currency: "USD" }],
    }),
    declaredAt: DECLARED_AT,
  });
  expect(declaredOnly.status).toBe("declared");
}

/** durable 意图投影（波 F 单一持久权威）：intentJson 行键一致 + kind + recipientId。 */
async function seedIntents(candidate: WorkspaceCandidate): Promise<void> {
  for (const [intentId, recipientId] of [
    [`${candidate.prefix}-verified`, VERIFIED_RECIPIENT_ID],
    [`${candidate.prefix}-unverified`, UNVERIFIED_RECIPIENT_ID],
  ] as const) {
    const result = await durableBridge<{ status: string }>("declareIntent", {
      principalId: PRINCIPAL_ID,
      intentId,
      intentRevision: 1,
      factsDigest: `facts-${intentId}`,
      declaredAt: DECLARED_AT,
      projection: {
        workspaceId: candidate.workspaceId,
        intentJson: JSON.stringify({ intentId, kind: "payment", recipientId }),
        queryJson: JSON.stringify({ intentId }),
        scopeJson: JSON.stringify({ workspaceId: candidate.workspaceId }),
        provenanceJson: JSON.stringify({ source: "p8ib-native-e2e" }),
      },
    });
    expect(result.status).toBe("declared");
  }
}

async function logDurableDiagnostics(
  candidates: readonly WorkspaceCandidate[],
  stage: string,
): Promise<void> {
  for (const candidate of candidates) {
    const projections = await durableBridge<{
      status: string;
      records?: ReadonlyArray<{ intentId: string }>;
    }>("listIntentProjections", { workspaceId: candidate.workspaceId });
    const protectedData = await durableBridge<{
      status: string;
      record?: { access: string; state: string };
    }>("resolveProtectedDataState", {
      workspaceId: candidate.workspaceId,
      principalId: PRINCIPAL_ID,
    });
    console.log(
      `[payswap-control-surface] ${stage} ${candidate.workspaceId}: projections=` +
        `${projections.status} ids=${JSON.stringify(projections.records?.map((row) => row.intentId) ?? [])} ` +
        `protectedData=${protectedData.record?.state ?? protectedData.status}/` +
        `${protectedData.record?.access ?? "n/a"}`,
    );
  }
}

describe("P8 wave I-b：控制面面板 native journey（十一态呈现、拒绝整视图替换、重启存活）", function () {
  this.timeout(JOURNEY_TIMEOUT_MS);

  before(async function () {
    await waitForDefaultWorkspaceReady(120_000);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("真实设置启用（插件 + 金融旗）→ 旗开启即门解锁（opted-in 落账，J-MVP-8 法则）→ not_connected → 两候选工作区种子 → 证据/候选行 → opt-out/revoke 整视图拒绝 → 重启存活", async function () {
    // 面板草稿会话的 workspaceKey 由宿主解析（身份 → 路径 fallback）；本臂以两个
    // 真实候选工作区同时种入不同 intent identity，由渲染结果反推真实 key。
    const workspaceCandidates: readonly WorkspaceCandidate[] = [
      { workspaceId: DEFAULT_WORKSPACE, prefix: "intent-p8ib-default" },
      {
        workspaceId: join(getE2EAppDataPaths().homeDir, ".zcode", "plugin-workspace"),
        prefix: "intent-p8ib-plugin-workspace",
      },
    ];

    // --- 1) 真实设置启用（side-pane 商店卡开关 + 用户层 enable） ---
    // 面板读取由承载草稿会话的 agent 提供 live state；用户层是所有 workspace agent
    // 都合并的层（lifecycle 臂 CI 修复 adaadc26 的同一事实）。T1 的商店卡/组件
    // 断言与 lifecycle spec 同源（真实卡片开关，非直接写配置）。
    await openSidePaneMarket();
    await waitForPluginCard(PAYSWAP_PLUGIN_ID, 60_000);
    await openPluginCard(PAYSWAP_PLUGIN_ID);
    await waitForPluginControl("plugin-store-component-section", { componentKind: "mcp" }, 30_000);
    await backToStoreList();
    await setPayswapEnabledThroughSwitch(true);
    await waitForPayswapConfigEntry(
      (entry) => entry.enabled === true,
      "启用态未写入真实 config.json",
    );
    await openPluginManagementSettings();
    await selectPluginSettingsScope("user");
    await setPluginEnabledThroughUi(PAYSWAP_PLUGIN_ID, true, "manage");

    // --- 2) financialWorkspace 真开关（用户层保存）→ 真实 open-ui 打开面板 ---
    await setFinancialWorkspaceThroughRealSwitch(true);
    await waitForWorkspacePanelRendered();

    // --- 3) 首次读取（J-MVP-8 法则，CI 修复 2026-12-20）：旗现读 active → 门
    // never-opted-in 记录 "opted-in" 迁移（INSERT-only 审计链）→ 已 opt-in 无账户 =
    // not_connected 整视图拒绝。wave I-b 原断言（旗开后再答 never_opted_in）与该
    // 法则冲突 —— never-opted-in 的 fail-closed 覆盖由 p8i/p8h 单元电池持有（无披露
    // = 门拒绝），披露种子（步骤 4）原样保留覆盖披露路径。
    await logDurableDiagnostics(workspaceCandidates, "门拒绝前");
    await expectRefusal("not_connected");

    // --- 4) 两候选工作区 opt-in 披露 + 迁移；零意图 → 聚合空 = not_connected ---
    for (const candidate of workspaceCandidates) {
      await seedProtectedDataOptIn(candidate.workspaceId, OPT_IN_AT);
    }
    await logDurableDiagnostics(workspaceCandidates, "opt-in后");
    await expectRefusal("not_connected");

    // --- 5) recipient registry + durable 意图投影 → 成功视图 ---
    for (const candidate of workspaceCandidates) {
      await seedRecipients(candidate.workspaceId);
      await seedIntents(candidate);
    }
    await logDurableDiagnostics(workspaceCandidates, "意图种子后");
    const seededView = await expectControlSurfaceSuccess("control-surface(2 items)");
    const panelWorkspace = resolveRenderedCandidate(seededView.items, workspaceCandidates);
    console.log(
      `[payswap-control-surface] 面板真实 workspaceKey = ${panelWorkspace.workspaceId}（rendered identity 证据）`,
    );
    assertTwoStateItems(seededView.items, panelWorkspace);

    // --- 6) opt-out：门拒绝替换整个视图（零 item、无陈旧行） ---
    const optOut = await durableBridge<{ status: string }>("recordProtectedDataTransition", {
      workspaceId: panelWorkspace.workspaceId,
      principalId: PRINCIPAL_ID,
      transition: "opted-out",
      at: OPT_OUT_AT,
      reason: "payswap control surface native e2e opt-out",
    });
    expect(optOut.status).toBe("recorded");
    await expectRefusal("protected_data_opted_out");

    // --- 7) revoked：撤销终局同样整体替换 ---
    const revoked = await durableBridge<{ status: string }>("recordProtectedDataTransition", {
      workspaceId: panelWorkspace.workspaceId,
      principalId: PRINCIPAL_ID,
      transition: "revoked",
      at: REVOKE_AT,
      reason: "payswap control surface native e2e revoke",
    });
    expect(revoked.status).toBe("recorded");
    await expectRefusal("protected_data_revoked");

    // --- 8) 显式 re-consent：最新迁移制胜 → 同一成功视图（旧行原样恢复） ---
    const reOptIn = await durableBridge<{ status: string }>("recordProtectedDataTransition", {
      workspaceId: panelWorkspace.workspaceId,
      principalId: PRINCIPAL_ID,
      transition: "opted-in",
      at: REOPT_IN_AT,
      reason: "payswap control surface native e2e re-consent",
    });
    expect(reOptIn.status).toBe("recorded");
    const recovered = await expectControlSurfaceSuccess(
      "control-surface(2 items) after re-consent",
    );
    assertTwoStateItems(recovered.items, panelWorkspace);

    // --- 9) 真实 Electron 重启 → durable 库/投影/门状态存活 → 重开面板同视图 ---
    await restartPluginLifecycleApp();
    await openPluginSettings();
    await openPluginCard(PAYSWAP_PLUGIN_ID);
    await openWorkspacePanelThroughRealUi();
    await waitForWorkspacePanelRendered();
    const afterRestart = await expectControlSurfaceSuccess(
      "control-surface(2 items) after restart",
    );
    assertTwoStateItems(afterRestart.items, panelWorkspace);

    const gateAfterRestart = await durableBridge<{
      status: string;
      record?: { access: string; state: string };
    }>("resolveProtectedDataState", {
      workspaceId: panelWorkspace.workspaceId,
      principalId: PRINCIPAL_ID,
    });
    expect(gateAfterRestart.status).toBe("ok");
    expect(gateAfterRestart.record?.state).toBe("opted-in");
    expect(gateAfterRestart.record?.access).toBe("allowed");
    const projectionsAfterRestart = await durableBridge<{
      status: string;
      records?: ReadonlyArray<{ intentId: string }>;
    }>("listIntentProjections", { workspaceId: panelWorkspace.workspaceId });
    expect(projectionsAfterRestart.status).toBe("ok");
    expect(projectionsAfterRestart.records?.map((row) => row.intentId).sort()).toEqual(
      intentIdsOf(panelWorkspace),
    );
  });
});
