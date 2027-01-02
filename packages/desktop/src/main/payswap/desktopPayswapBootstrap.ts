import type { PayswapWindowChannel } from "./paymentWindows.js";
/**
 * PaySwap 桌面 main 入口装配（ADR-12 D12.7 ——「the real IPC mapping, the production
 * trusted-origin value … arrive with the surface work」；playbook P1.8 desktop Browser
 * E2E run 携带的注册半；P2.2 slice 7 增补连接通道半 —— ADR-P2-2 Decision 4）。
 *
 * 批准通道装配内容（法则住 shared-payswap；desktop-payswap 模块是装配 owner）：
 * - `installPayswapDesktopApprovalIpc`：真实 ipcMain.handle 注册（通道无条件注册
 *   是安全的 —— 无 pending proposal 的事件 typed proposal_unknown，fail-closed）。
 * - **生产受信 origin 来源**：主窗口 webContents 的当前 URL（host 每次解析事件前
 *   现读 —— 三检第 3 检不吃构造期快照；无窗口/空 URL = 空集 = 全拒）。
 * - **T3 financialMode live reader**：真实 `~/.zcode/cli/config.json` fresh 读
 *   （financialModeReader —— 与 agent 同一配置文件的 S2 投影）。
 * - **卡面推送**：withPayswapCardPush 绑定 webContents 定向发送 + 全窗口广播。
 * - **E2E 观察桥**（shouldEnableE2ETestBridge 同款门）：测试进程内发卡/撤销/观察
 *   —— P2+ 的 request_authorization 接线落地前的发卡调用方（D12.6：issuance 是
 *   in-process host API；E2E 桥是它在测试环境的入口，不新增任何网络面）。
 *
 * 连接通道装配内容（P2.2 slice 7 —— installDesktopPayswapConnections）：
 * - 键 store（safeStorage 包裹；路径 pin = CLI 数据根的 app 配置目录 —— ADR-P2-2
 *   附录 C）+ 受监督账户运行时（slice 6 accountRuntimeWiring）+ 连接 IPC 注册
 *   （approvalIpc 模式；受信 origin 同一现读来源）。
 * - 入口接线（main 入口的真实调用 + app-ready 预热）随连接 UI 与其 desktop
 *   Browser E2E 臂落地（D12.7 纪律）。
 */

import { BrowserWindow, ipcMain, safeStorage, webContents, type IpcMain, type MessagePortMain } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  computeAbiDigest,
  createPayswapDesktopApprovalHost,
  isPayswapExtensionProviderId,
  parsePayswapAdapterBinding,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
  clearCapturedPayswapChainToolsBridgeCredentials,
  PAYSWAP_DESKTOP_CARD_CHANNEL,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  type PayswapAdapterBindingV2,
  type PayswapChainToolsBridgeCredentials,
  type PayswapDesktopApprovalHost,
} from "@zcode/shared/payswap";
import {
  createFetchContractHttpClient,
  createGuardedJsonRpcClient,
  createPayswapAdapterInstaller,
  createPayswapEvmNetworkRegistry,
  fetchVerifiedContractAbi,
  getAppConfigDir,
  resolveManagedPrivyOnboardingClient,
  type PayswapContractRpcClient,
  type RpcDnsLookupFn,
} from "@zcode/services/node";
import type { Abi } from "viem";
import { installAdapterIpc } from "./adapterInstallIpc.js";
import { installContractAdapterDraftIpc } from "./contractAdapterDraftIpc.js";
import { createPrivyCredentialStore } from "./privyCredentialStore.js";
import { createPayswapDesktopChainRuntime, type PayswapDesktopChainRuntime } from "./chainRuntimeWiring.js";
import { readPayswapProtocolReleases } from "./protocolInstalledReleases.js";
import { startPayswapChainToolsBridgeServer, type PayswapChainToolsBridgeHandle } from "./chainToolsBridgeServer.js";
import {
  createPayswapNetworkRegistryKeyProvider,
  PAYSWAP_NETWORK_REGISTRY_KEY_FILE_NAME,
} from "./networkRegistryKeyStore.js";
import { provisionDesktopCustodianBridge } from "./custodianClient.js";
import type { PayswapAdapterDestination, PayswapCardSettlement, PayswapReleaseTrustAnchor } from "@zcode/shared/payswap";
import { shouldEnableE2ETestBridge } from "@zcode/shared";
import {
  installPayswapDesktopApprovalIpc,
  PAYSWAP_DESKTOP_APPROVAL_IPC_CHANNEL,
  type PayswapDesktopApprovalIpcRegistration,
} from "./approvalIpc.js";
import { withPayswapCardPush } from "./cardPush.js";
import { createDesktopPayswapFinancialModeReader } from "./financialModeReader.js";
import {
  installPayswapDesktopConnectionIpc,
  type PayswapDesktopConnectionIpcRegistration,
} from "./accountConnectionIpc.js";
import {
  createPayswapDesktopAccountRuntime,
  type PayswapDesktopAccountRuntime,
  type PayswapDesktopIntentResolvers,
  type PayswapDesktopIntentRuntimeOptions,
} from "./accountRuntimeWiring.js";
import type { PayswapDesktopWriteExecutionDependencies } from "./writeExecutionFace.js";
import { createPayswapReaderBridgePortMinter } from "./accountReaderBridgeEntry.js";
import {
  createPayswapPspKeyStore,
  PAYSWAP_PSP_KEY_STORE_FILE_NAME,
  type PayswapPspKeyStoreDependencies,
  type PayswapPspSafeStoragePort,
} from "./pspCredentialKeyStore.js";
import type { PayswapProtocolTrustContext } from "@zcode/shared/payswap";
import type {
  PayswapAccountRuntimeDependencies,
  PayswapDurableStateProduction,
  PayswapInstalledServiceAccounts,
  PayswapProfileReadTransport,
  PayswapProfileWriteTransport,
} from "@zcode/services/node";

/** E2E 观察桥的进程内挂点（仅 shouldEnableE2ETestBridge 为真时存在）。 */
export interface PayswapDesktopApprovalE2EBridge {
  host: ReturnType<typeof withPayswapCardPush>;
  registration: PayswapDesktopApprovalIpcRegistration;
  channel: typeof PAYSWAP_DESKTOP_APPROVAL_IPC_CHANNEL;
}

/** globalThis 挂点（结构化访问面 —— 测试进程内读取；未挂 = undefined）。 */
type PayswapE2EBridgeGlobal = typeof globalThis & {
  __zcodePayswapDesktopApprovalE2E?: PayswapDesktopApprovalE2EBridge;
};

/**
 * P8 wave D3 —— native e2e 的 durable 装配挂点（仅 shouldEnableE2ETestBridge
 * 双门禁为真时存在）。只暴露生产装配 getter：无 IPC/网络面、无凭据或 provider
 * 写端口；首次访问仍按 `getZCodeDataRootDir()` 惰性解析数据根。
 */
export interface PayswapDesktopDurableStateE2EBridge {
  readonly getDurableState: () => PayswapDurableStateProduction;
}

type PayswapDurableStateE2EGlobal = typeof globalThis & {
  __zcodePayswapDesktopDurableStateE2E?: PayswapDesktopDurableStateE2EBridge;
};

export interface InstallDesktopPayswapApprovalOptions {
  /** 主窗口 URL 的现读来源（生产受信 origin；空/无窗口 = fail-closed 全拒）。 */
  getMainWindowFrameUrl: () => string;
  /** T3 金融模式 live reader（缺省 = 真实 config fresh 读）。 */
  financialMode?: () => { active: boolean };
  /** E2E 观察桥开关（缺省 = shouldEnableE2ETestBridge(process.env)）。 */
  e2eBridgeEnabled?: boolean;
  /**
   * The merchant's decision on a card, as the host recorded it (desktop CONTRACT, "Approval
   * continues the request"): approval continues the request where it was asked, a decline
   * sends nothing. Absent = the card only disappears.
   */
  onDecided?: (proposalId: string, decision: "approve" | "deny") => void;
}

// The registration with its full card-push host (settle/hideAll) — the base IPC
// registration only promises the plain approval host.
export type DesktopPayswapApprovalInstallation = Omit<
  PayswapDesktopApprovalIpcRegistration,
  "host"
> & {
  host: ReturnType<typeof withPayswapCardPush>;
  settle(settlement: PayswapCardSettlement): void;
};

/**
 * desktop main 入口的单一装配调用：注册批准 IPC 通道 + 卡面推送 + （测试模式）
 * E2E 观察桥。幂等（重复调用先注销旧注册）。
 */
export function installDesktopPayswapApproval(
  options: InstallDesktopPayswapApprovalOptions,
): DesktopPayswapApprovalInstallation {
  const financialMode = options.financialMode ?? createDesktopPayswapFinancialModeReader();
  const baseHost = createPayswapDesktopApprovalHost({
    getMainWindowFrameUrl: options.getMainWindowFrameUrl,
    financialMode,
  });
  const host = withPayswapCardPush(baseHost, {
    sendTo(webContentsId, event) {
      const target = webContents.fromId(webContentsId);
      if (target && !target.isDestroyed()) {
        target.send(PAYSWAP_DESKTOP_CARD_CHANNEL, event);
      }
    },
    broadcast(event) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
          win.webContents.send(PAYSWAP_DESKTOP_CARD_CHANNEL, event);
        }
      }
    },
    ...(options.onDecided ? { decided: options.onDecided } : {}),
  });
  const registration = installPayswapDesktopApprovalIpc({
    ipcMain,
    getMainWindowFrameUrl: options.getMainWindowFrameUrl,
    financialMode,
    host,
  });
  if (options.e2eBridgeEnabled ?? shouldEnableE2ETestBridge(process.env)) {
    (globalThis as PayswapE2EBridgeGlobal).__zcodePayswapDesktopApprovalE2E = {
      host,
      registration,
      channel: PAYSWAP_DESKTOP_APPROVAL_IPC_CHANNEL,
    };
  }
  // `host` is re-exposed with its full card-push type (settle/hideAll) — the
  // registration type only promises the base approval host.
  return { ...registration, host, settle: (settlement) => host.settle(settlement) };
}

// ---------------------------------------------------------------------------
// P2.2 连接通道装配（ADR-P2-2 Decision 4 —— 受理面在 main；slice 7）
// ---------------------------------------------------------------------------

export interface InstallDesktopPayswapConnectionsOptions {
  /** Provisioned by the trusted host, never obtained from a renderer or imported file. */
  adapterCatalogue?: {
    trustAnchors: readonly PayswapReleaseTrustAnchor[];
    bindings: readonly PayswapAdapterDestination[];
    contractBindings?: readonly { readonly bindingDigest: string; readonly binding: PayswapAdapterBindingV2 }[];
    /**
     * P8.3：已安装 adapter 的服务账户与 transport（宿主供给；发行版两者皆无 —— 不发明）。
     * bindings 在位即账户路径装配：能安装 adapter 的宿主也能持有其账户（法则 10）。
     */
    services?: readonly PayswapInstalledServiceAccounts[];
    transports?: readonly PayswapProfileReadTransport[];
    /**
     * P8.3：已安装 adapter 的写 transport —— 每个可服务的 service 与写 profile 一枚
     * （宿主供给；发行版不供给 = 不注册任何写 adapter）。
     */
    writeTransports?: readonly PayswapProfileWriteTransport[];
    enableSandboxProviderTransports?: boolean;
    paypalSandboxApiBase?: string;
  };
  /** 主窗口 URL 的现读来源（生产受信 origin；空/无窗口 = fail-closed 全拒）。 */
  getMainWindowFrameUrl: () => string;
  /** safeStorage 端口（缺省 = Electron safeStorage；测试注入面）。 */
  safeStorage?: PayswapPspSafeStoragePort;
  /** 进程平台（缺省 = process.platform；后端政策的裁决维度 —— 测试注入面）。 */
  platform?: string;
  /** 键 store 依赖（缺省 = node fs + CLI 数据根的 app 配置目录 —— ADR-P2-2 附录 C pin）。 */
  keyStoreDependencies?: Pick<
    PayswapPspKeyStoreDependencies,
    "resolveKeyStorePath" | "readFile" | "writeFile"
  >;
  /** runtime 依赖注入（store 路径/transport/时钟/ID 铸造；env 由 wiring 持有）。 */
  runtimeDependencies?: Omit<PayswapAccountRuntimeDependencies, "env">;
  /**
   * 意图运行时的 host 解析半（P5 wave W 缺陷修复 —— PR #114 的生产工厂自此经真实
   * 装配在位）。生产装配（main/index.ts）供给 `createPayswapProductionIntentResolvers`；
   * 缺席 = 意图面不接线（桥的诚实 reader_error —— 桥法则 4）。
   */
  intentResolvers?: PayswapDesktopIntentResolvers;
  /** 意图运行时的时钟/铸造/新鲜度覆盖（全缺省 —— accountRuntimeWiring 法则 7）。 */
  intentRuntimeOptions?: PayswapDesktopIntentRuntimeOptions;
  /**
   * J-MVP-8（Fix B —— protected-data opt-in 落账）：金融工作区 opt-in 的 live 读
   * （desktop financialMode reader —— S2 配置旗现读）。在位 → 同名转发
   * accountRuntimeWiring（缺席 = 门保持 fail-closed 锁定）。
   */
  financialWorkspaceActive?: () => boolean;
  /** Host-only sign-in digest. Never supplied by a tool or session. */
  readReceiptOwner?: () => Promise<string | null>;
  /**
   * P6 wave V2 —— 协议宿主信任上下文（操作员显式 provision）。缺省 = 不传 →
   * 生产缺省 fail-closed 空集（全部验证答 unable-to-verify 直到显式 provision）。
   */
  protocolTrustContext?: PayswapProtocolTrustContext;
  /**
   * P8 §6（New Task 写管线）—— 写宿主链的 host 注入面（同名转发进受监督运行时；
   * 缺席 = 写面不接线 —— 桥的诚实 reader_error）。grant ledger 必须是批准流的
   * 同一实例（单一账本）。
   */
  writeExecution?: PayswapDesktopWriteExecutionDependencies;
  /**
   * J-FIX-19（handoff 2026-12-16 §1）—— request_authorization 的**发卡半**（既有
   * approval host 的 issueProposal —— D12.6 生产发卡路径；同名转发进受监督运行时；
   * 缺席 = 桥的 `requestAuthorization` face 不接线 —— 诚实 reader_error）。
   */
  requestAuthorizationIssuer?: Pick<PayswapDesktopApprovalHost, "issueProposal">;
  /** What became of a decided card, shown where the card was (forwarded to the runtime). */
  cardSettled?: (settlement: PayswapCardSettlement) => void;
  /**
   * J-FIX-20（handoff 2026-12-17 §2）：受信卡目标解析 —— 发卡半的 webContentsId 权威
   * 源（桌面启动按 workspace/session 解析受信窗口；null = 不可解析 → 不发卡）。
   */
  resolveCardTarget?: (
    input: { sessionId: string; workspaceKey: string },
  ) => number | null | Promise<number | null>;
  /** ipcMain（缺省 = Electron ipcMain；测试注入面）。 */
  ipcMain?: Pick<IpcMain, "handle" | "removeHandler">;
  /** 预热/internal 故障观察面（fail-safe 降级不抛出；此处可见）。 */
  onWarmupError?: (error: unknown) => void;
  onInternalError?: (error: unknown) => void;
  /**
   * P8 wave D3 —— native e2e durable 装配挂点开关（缺省 =
   * shouldEnableE2ETestBridge(process.env)，与批准桥同门禁）。普通/生产运行不挂。
   */
  e2eBridgeEnabled?: boolean;
  /** Optional test injection hooks for the P8 chain runtime (never used in production). */
  chainRpcClientFactory?: (rpcUrl: string, allowlistedHosts: readonly string[]) => PayswapContractRpcClient;
  chainDnsLookup?: RpcDnsLookupFn;
}

export interface PayswapDesktopConnectionsInstallation {
  /** 受监督账户运行时（getRuntime 单写者面 + warmup + 桥服务端 —— slice 6）。 */
  runtime: PayswapDesktopAccountRuntime;
  /** 连接 IPC 注册（host + unregister）。 */
  registration: PayswapDesktopConnectionIpcRegistration;
  /** P8 chain/wallet/contract runtime & alerts poller (flag-gated, off by default). */
  chainRuntime: PayswapDesktopChainRuntime;
  /** Awaits loopback chain-tools bridge startup before the host/agent starts (returns null when disabled). */
  waitForChainToolsBridgeReady(): Promise<PayswapChainToolsBridgeCredentials | null>;
  /** Returns targeted env entries for ONLY the host utility process (never written to desktop process.env). */
  getChainToolsBridgeEnv(): Record<string, string>;
  /**
   * P2.2 slice 9（ADR-P2-2 Addendum B）：为窗口 host spawn 铸造 reader 桥端口（每窗口
   * host 一个通道 —— port1 serve、port2 转移；见 accountReaderBridgeEntry.ts）。铸造
   * 失败返回 null（fail-safe，spawn 照常）。调用方：main/index.ts 的 spawnHostProcess
   * 接线（mintPayswapReaderBridgePort 选项）。
   */
  mintReaderBridgePortForUtilityProcess(owner?: PayswapWindowChannel): MessagePortMain | null;
}

/**
 * P2.2 连接通道的 desktop main 装配：键 store（safeStorage 包裹）+ 受监督账户
 * 运行时（slice 6 wiring）+ 连接 IPC 注册（approvalIpc 模式）。幂等性由调用方
 * 持有 registration.unregister 管理（与批准装配同款）。
 *
 * 键文件路径 pin（ADR-P2-2 附录 C）：`getAppConfigDir()`（services paths ——
 * `setDataBaseDir` 钉过的 CLI 数据根）+ `payswap-psp-safe-storage-key` —— 与
 * 连接记录 store（getAppConfigDir() 下 payswap-connections.json）、凭据 store 同一解析
 * 基准，桌面装配不另设路径（单一事实源）。
 *
 * 无 boot 副作用：安装不触键 store、不装配 runtime（首请求/app-ready 预热才触达）。
 */
export function installDesktopPayswapConnections(
  options: InstallDesktopPayswapConnectionsOptions,
): PayswapDesktopConnectionsInstallation {
  const keyStoreDependencies: Pick<
    PayswapPspKeyStoreDependencies,
    "resolveKeyStorePath" | "readFile" | "writeFile"
  > = options.keyStoreDependencies ?? {
    resolveKeyStorePath: () => join(getAppConfigDir(), PAYSWAP_PSP_KEY_STORE_FILE_NAME),
    // 端口契约：ENOENT → null（首次落键的分叉判据），其余错误上抛。
    readFile: async (path) => {
      try {
        return await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    writeFile: (path, data) => writeFile(path, data, { mode: 0o600 }),
  };
  const runtime = createPayswapDesktopAccountRuntime({
    ...(options.readReceiptOwner ? { readReceiptOwner: options.readReceiptOwner } : {}),
    releaseTrustAnchors: options.adapterCatalogue?.trustAnchors ?? [],
    keyStore: createPayswapPspKeyStore({
      safeStorage: options.safeStorage ?? safeStorage,
      platform: options.platform ?? process.platform,
      ...keyStoreDependencies,
    }),
    ...(options.onWarmupError !== undefined ? { onWarmupError: options.onWarmupError } : {}),
    ...(options.runtimeDependencies !== undefined
      ? { runtimeDependencies: options.runtimeDependencies }
      : {}),
    // P5 wave W（WW5）：意图运行时的 host 解析半必须经真实装配供给 —— 缺席 =
    // intentRuntime null = 桥对三个意图面恒答 reader_error（2026-11-30 审计缺陷）。
    ...(options.intentResolvers !== undefined ? { intentResolvers: options.intentResolvers } : {}),
    ...(options.intentRuntimeOptions !== undefined
      ? { intentRuntimeOptions: options.intentRuntimeOptions }
      : {}),
    // J-MVP-8（Fix B）：protected-data opt-in 的 live 读同名转发（缺席 = 门保持
    // fail-closed 锁定 —— 不记录、不降级）。
    ...(options.financialWorkspaceActive !== undefined
      ? { financialWorkspaceActive: options.financialWorkspaceActive }
      : {}),
    // P6 wave V2：协议宿主信任上下文同名转发（缺省不传 = fail-closed 空集）。
    ...(options.protocolTrustContext !== undefined
      ? { protocolTrustContext: options.protocolTrustContext }
      : {}),
    // P8 §6：写宿主链注入面同名转发（缺席 = 写面不接线，桥的诚实 reader_error）。
    ...(options.writeExecution !== undefined ? { writeExecution: options.writeExecution } : {}),
    // J-FIX-20（handoff 2026-12-17 §1）：requestAuthorizationIssuer 同名转发（桌面启动
    // 已供既有 approval host 的发卡半；缺席 = 桥的 requestAuthorization face 不接线 ——
    // 授权 handler 永不装配，诚实 reader_error）。
    ...(options.requestAuthorizationIssuer !== undefined
      ? { requestAuthorizationIssuer: options.requestAuthorizationIssuer }
      : {}),
    ...(options.cardSettled !== undefined ? { cardSettled: options.cardSettled } : {}),
    // J-FIX-20（handoff 2026-12-17 §2）：受信卡目标解析同名转发（缺席 = 发卡半
    // fail-closed —— typed card_target_unresolved，不发卡）。
    ...(options.resolveCardTarget !== undefined
      ? { resolveCardTarget: options.resolveCardTarget }
      : {}),
    // P8.3（accountRuntimeWiring 法则 10）：目录 bindings 在位 = 已安装 adapter 的账户路径
    // 装配（服务账户与 transport 同源转发；durable 半由受监督运行时自己补上）。
    ...(options.adapterCatalogue === undefined
      ? {}
      : {
          installedAdapters: {
            catalogue: options.adapterCatalogue.bindings,
            ...(options.adapterCatalogue.services !== undefined
              ? { services: options.adapterCatalogue.services }
              : {}),
            ...(options.adapterCatalogue.transports !== undefined
              ? { transports: options.adapterCatalogue.transports }
              : {}),
            ...(options.adapterCatalogue.writeTransports !== undefined
              ? { writeTransports: options.adapterCatalogue.writeTransports }
              : {}),
            ...(options.adapterCatalogue.enableSandboxProviderTransports !== undefined
              ? { enableSandboxProviderTransports: options.adapterCatalogue.enableSandboxProviderTransports }
              : {}),
            ...(options.adapterCatalogue.paypalSandboxApiBase !== undefined
              ? { paypalSandboxApiBase: options.adapterCatalogue.paypalSandboxApiBase }
              : {}),
          },
        }),
  });
  const registration = installPayswapDesktopConnectionIpc({
    ipcMain: options.ipcMain ?? ipcMain,
    getMainWindowFrameUrl: options.getMainWindowFrameUrl,
    getAccountService: async () => (await runtime.getRuntime()).accountService,
    ...(options.onInternalError !== undefined
      ? { onInternalError: options.onInternalError }
      : {}),
  });
  let cachedPrivyCustodian: ReturnType<typeof provisionDesktopCustodianBridge> | null = null;
  const managedOnboardingClient = resolveManagedPrivyOnboardingClient();
  const privyCredentialStore = createPrivyCredentialStore({
    configPath: join(getAppConfigDir(), "payswap", "privy-wallet-config.json"),
    getCustodianBridge: () => {
      if (cachedPrivyCustodian?.state === "active") return cachedPrivyCustodian.bridge;
      cachedPrivyCustodian = provisionDesktopCustodianBridge();
      return cachedPrivyCustodian.state === "active" ? cachedPrivyCustodian.bridge : null;
    },
    ...(managedOnboardingClient ? { managedOnboardingClient } : {}),
  });
  const payswapDataDir = join(getAppConfigDir(), "payswap");
  const networkRegistryKeyProvider = createPayswapNetworkRegistryKeyProvider({
    safeStorage: options.safeStorage ?? safeStorage,
    platform: process.platform,
    resolveKeyStorePath: () => join(payswapDataDir, PAYSWAP_NETWORK_REGISTRY_KEY_FILE_NAME),
  });
  const networkRegistry = createPayswapEvmNetworkRegistry({
    filePath: join(payswapDataDir, "evm-networks.json"),
    approvalKeyProvider: networkRegistryKeyProvider,
  });
  const knownAbisByDigest = new Map<string, Abi>();
  for (const abi of Object.values(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS)) {
    knownAbisByDigest.set(computeAbiDigest(abi), abi);
  }

  function resolveInstalledSignedBinding(
    providerId: string,
  ): { readonly binding: PayswapAdapterBindingV2; readonly bindingBytes: Uint8Array } | null {
    if (!isPayswapExtensionProviderId(providerId)) return null;
    const current = runtime.durableState.installedReleases.resolve(providerId);
    if (current.kind !== "active") return null;
    const parsed = parsePayswapAdapterBinding(current.release.binding);
    if (parsed.kind !== "valid" || parsed.binding.schemaVersion !== 2 || !parsed.binding.contract) {
      return null;
    }
    return { binding: parsed.binding, bindingBytes: current.release.binding };
  }

  const chainRuntime = createPayswapDesktopChainRuntime({
    dataDir: payswapDataDir,
    privyCredentialStore,
    readInstalledProtocolReleases: () => readPayswapProtocolReleases(runtime.durableState),
    resolveBindingForAlert: (providerId) => resolveInstalledSignedBinding(providerId)?.binding ?? null,
    resolveInstalledContractBundle: (providerId) => {
      const resolved = resolveInstalledSignedBinding(providerId);
      if (!resolved) return null;
      return {
        bindingBytes: resolved.bindingBytes,
        resolveAbiByDigest: async ({ abiDigest, contractAddress, chainId }) => {
          const cached = knownAbisByDigest.get(abiDigest);
          if (cached) return cached;
          const net = networkRegistry.getNetworkByCaip2(chainId);
          if (!net || !net.enabled || !net.permissions.rpcApproved || !net.permissions.allowReads || net.rpcUrls.length === 0) {
            return null;
          }
          const rpcUrl = net.rpcUrls[0]!;
          const rpcClient = createGuardedJsonRpcClient({
            rpcUrl,
            allowedHosts: [new URL(rpcUrl).hostname.toLowerCase()],
          });
          const fetched = await fetchVerifiedContractAbi({
            chainId,
            contractAddress,
            httpClient: createFetchContractHttpClient(),
            rpcClient,
          });
          if (fetched.kind !== "verified") return null;
          if (computeAbiDigest(fetched.abi) !== abiDigest) return null;
          knownAbisByDigest.set(abiDigest, fetched.abi);
          return fetched.abi;
        },
      };
    },
    ...(options.chainRpcClientFactory ? { rpcClientFactory: options.chainRpcClientFactory } : {}),
    ...(options.chainDnsLookup ? { dnsLookup: options.chainDnsLookup } : {}),
    resolveAllowedRpcUrl: (chainId, purpose = "read") => {
      const net = networkRegistry.getNetworkByCaip2(chainId);
      if (!net || !net.enabled || !net.permissions.rpcApproved || !net.permissions.allowReads || net.rpcUrls.length === 0) {
        return null;
      }
      if (purpose === "write" && !net.permissions.allowContractWrites) {
        return null;
      }
      const rpcUrl = net.rpcUrls[0]!;
      try {
        return { rpcUrl, allowedHosts: [new URL(rpcUrl).hostname.toLowerCase()] };
      } catch {
        return null;
      }
    },
    proposeNetworkAddition: async (req) => {
      const curated = networkRegistry.listNetworks();
      void curated;
      const res = await networkRegistry.proposeNetworkForApproval({
        chainId: req.chainId,
        chainName: req.chainName ?? "",
        nativeCurrency: req.nativeCurrency ?? { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: req.rpcUrls ?? [],
        ...(req.blockExplorerUrls ? { blockExplorerUrls: req.blockExplorerUrls } : {}),
        ...(req.iconUrls ? { iconUrls: req.iconUrls } : {}),
      });
      if (!res.ok) {
        return { ok: false, tool: "network_propose_add", code: res.code, message: res.message };
      }
      return {
        ok: true,
        tool: "network_propose_add",
        approvalRequired: true,
        saved: false,
        policyExtended: false,
        proposal: res.proposal,
        userMessage: `Network ${res.proposal.candidate.chainName} (${res.proposal.candidate.caip2}) passed validation. Merchant approval is required before saving or extending policy.`,
      };
    },
  });
  chainRuntime.startAlertPoller();
  let chainToolsBridge: PayswapChainToolsBridgeHandle | null = null;
  const chainToolsBridgeReadyPromise: Promise<PayswapChainToolsBridgeCredentials | null> =
    chainRuntime.isEnabled()
      ? startPayswapChainToolsBridgeServer(chainRuntime)
          .then((handle) => {
            chainToolsBridge = handle;
            return { url: handle.url, token: handle.token };
          })
          .catch(() => null)
      : Promise.resolve(null);
  const removeContractAdapterDraftIpc = installContractAdapterDraftIpc({
    ipcMain: options.ipcMain ?? ipcMain,
    getMainWindowFrameUrl: options.getMainWindowFrameUrl,
    privyCredentialStore,
    networkRegistry,
    chainRuntime,
  });
  const removeAdapterIpc = installAdapterIpc({
    ipcMain: options.ipcMain ?? ipcMain,
    getMainWindowFrameUrl: options.getMainWindowFrameUrl,
    createInstaller: () => createPayswapAdapterInstaller({
      store: runtime.durableState.store,
      installedReleases: runtime.durableState.installedReleases,
      bindings: options.adapterCatalogue?.bindings ?? [],
    }),
  });
  // P8 wave D3：native e2e 驱动面 —— 同一生产装配的进程内 getter（惰性数据根不变；
  // 无 IPC/网络面、无凭据/provider 写端口）。普通/生产运行不挂。
  if (options.e2eBridgeEnabled ?? shouldEnableE2ETestBridge(process.env)) {
    (globalThis as PayswapDurableStateE2EGlobal).__zcodePayswapDesktopDurableStateE2E = {
      getDurableState: () => runtime.durableState,
    };
  }
  return {
    runtime,
    registration: {
      host: registration.host,
      unregister() {
        clearCapturedPayswapChainToolsBridgeCredentials();
        if (chainToolsBridge) {
          void chainToolsBridge.close();
          chainToolsBridge = null;
        }
        chainRuntime.dispose();
        removeContractAdapterDraftIpc();
        removeAdapterIpc();
        registration.unregister();
      },
    },
    chainRuntime,
    waitForChainToolsBridgeReady: () => chainToolsBridgeReadyPromise,
    getChainToolsBridgeEnv: (): Record<string, string> => {
      if (!chainToolsBridge) return {};
      return {
        [PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]: chainToolsBridge.url,
        [PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]: chainToolsBridge.token,
      };
    },
    mintReaderBridgePortForUtilityProcess: createPayswapReaderBridgePortMinter(runtime),
  };
}
