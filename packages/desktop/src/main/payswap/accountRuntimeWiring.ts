import type { PayswapWindowChannel } from "./paymentWindows.js";
import { readExecutionStatus } from "./merchantHistory.js";
/**
 * PaySwap P2.2 —— desktop main 账户运行时装配 + reader 桥服务端（ADR-P2-2
 * Decision 1/2/3 的模块半；入口接线〔main 入口装配 + spawn 时的端口转移〕随
 * 连接流切片与其 desktop Browser E2E 臂落地 —— D12.7 同款「法则与模块先行，
 * 入口接线随活的窗口证明」纪律）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **受监督运行时**：每个桥请求先 warmup（现读键 store —— accountWarmup
 *    法则 1 的逐次现读），键可用性**变化**（absent↔present）才重建 runtime ——
 *    credential service 的 PSP 键材料是构造期快照（services 法则的 env 读取
 *    时机），「按需重建」是 fresh-read 的 honest 组合：钥匙串恢复后无需重启
 *    （ADR-P2-2 Decision 2 的端到端兑现 —— 旧 host-env 交付设计做不到的这一条）。
 *    键状态不变 = 同一实例（doc 06 §2.2 单写者；连接 UI 半〔后续切片〕经
 *    getRuntime 共享同一 service 面）。重建只发生在桥服务端的串行点
 *    （account-reader-bridge 法则 5）—— 无 in-flight 竞态。
 * 2. **env 视图 = 恰 warmup 产物**：runtime 的 env 注入恰 `ZCODE_PAYSWAP_PSP_KEY`
 *    （或空集）—— 不携带 process.env 其它键：PSP 键的政策裁决在桌面装配只认
 *    safeStorage 通道或 fail-closed（server 行的 `ZCODE_CREDENTIAL_SECRET` 不
 *    进入桌面拓扑 —— ADR-P2-2 Decision 2/5）。
 * 3. **fail-safe**：warmup 抛出/键缺席 → 空集 env 装配照常 + onWarmupError 上报
 *    （accountWarmup 法则 2 的组装侧复用）；服务面照常应答（readers 诚实，
 *    Gate E2 typed 拒绝留给操作面，不阻断装配）。
 * 4. **serve = shared 桥法则**（zod 双端校验、reader_error 映射、请求串行、
 *    typed refusal 作数据透传 —— account-reader-bridge 法则全文）。
 * 5. **IO 全注入**：keyStore、runtime 依赖（store 路径/transport/时钟/ID 铸造）、
 *    port 全部注入；本模块无 Electron import（入口适配在接线半）。
 * 6. **协议运行时恰装配一次（P3-D）**：协议宿主（services 的
 *    `createPayswapProtocolRuntime`）住本受监督运行时 —— 一个 PaySwap 运行时，
 *    不另起第二个。它在构造时创建（纯内存装配，无 IO、不触键 store），**不随
 *    账户运行时重建而重建**：challenge 注册表是宿主实例状态（challengeRegistry
 *    法则 2），否则一次钥匙串事件就会静默重置重放状态。时钟与账户运行时共用
 *    同一注入的 `now` 时间源（生产 = 真实时钟）。
 * 7. **intent 运行时恰装配一次（P5 wave A2）**：`intentResolvers` 在位 →
 *    services 的 `createPayswapIntentRuntime` 在构造时创建（纯内存装配，无 IO、
 *    不触键 store），`serve()` 恰接线 compile_intent / check_intent_eligibility
 *    双意图面（sessionId hint 透传 —— 桥不裁决）；resolvers 缺席 = 意图面不接线
 *    → 桥的诚实 reader_error（配置事实，account-reader-bridge 法则 4）。
 *    principal 永远 host 解析（D4：resolvePrincipal(sessionId) —— 模型陈述永不
 *    是 principal）；intentId 缺省铸造 = RFC 9562 UUIDv7（48-bit unix-ms +
 *    随机位，满足编译器的 UUIDV7_REGEX 形状法则）；时钟缺省 = 真实时钟（法则 6
 *    同款）；intent 注册表进程本地、不随账户运行时重建而重建（单写者，D3）。
 * 8. **统一工作区概览 face 恰经本运行时（P8 wave A2）**：桥的 `workspace_overview` face
 *    把 services 的 `createPayswapWorkspaceOverview`（wave A 读面，原样）绑到**现行**
 *    受监督账户运行时 —— 每次调用经 ensureRuntime() 现取（键可用性变化后的重建运行
 *    时即被拾取，法则 1 原样）；零凭据逻辑重建，只有 connected 连接触达凭据（wave A
 *    法则原样）。**scope 门**：face 只在 `resolvedScope.principalId` 等于
 *    `PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID` 时应答 —— 它是本地连接仓的唯一属主（原生
 *    桌面拓扑里连接记录是用户级全局的；多主体模型属 server 部署）；其它主体 → face
 *    抛出 → 桥 reader_error → dispatch internal_error（fail-closed、零行、零披露；
 *    账户服务永不被触达）。desktop 永不铸造 principal —— 只比对（P5 wave F 法则 A）。
 * 9. **统一资金移动控制面 face 恰经本运行时（P8 wave I-b-1）**：桥的 `control_surface`
 *    face = 法则 8 属主门**原样**（非属主在触达任何 store/凭据之前抛出）→ 现行
 *    durable 装配的 `createPayswapControlSurfaceAssembly`（services 组装半）消费真实
 *    权威快照：candidates 恒自 durable 投影（`listIntentProjections` —— 波 F 单一持久
 *    权威）；recipient 证据恒经 `store.assembleControlSurface` 的 durable
 *    `resolveRecipientRecord` 当席解析（§1.2 注册表替换）；grant 有效性恒由注入的
 *    P7 grant ledger 绑定推导（caller 布尔结构性不可表达）；consent/offer/execution
 *    快照经注入读取面（缺席 = 诚实空 basis，永不伪造 authorized）；routePresent 恒
 *    false（route 供给 = 后续切片）。受保护读门拒绝与溢出 = assemble 结果 refused 臂
 *    **原值上网**（typed 权威答案，永不吞成 reader_error）；face 时钟 = 运行时时钟
 *    （intentRuntimeOptions.now 原样）。投影自身永不重算 eligibility、永不排名、永不
 *    发明 grant、永不执行转账、永不宣告 settlement（wave I-a 法则原样）。
 * 10. **已安装 adapter 的账户路径与查支付面恰经本运行时（P8.3）**：宿主供给
 *    `installedAdapters`（目录 bindings + 服务账户 + transport）时，ensureRuntime() 把
 *    **同一** durable 装配的 installedReleases / adapterConsents 连同它们交给 services
 *    账户运行时（法则 7 of runtime.ts —— 恰一个账户半绑到同一连接 store；首次请求才
 *    解析 dataRoot，D3 惰性时序不变）；缺席 = 路径不装配（reader 为 null，连接照旧
 *    typed 拒绝 —— 不发明账户 / 服务 / transport）。桥的 `adapter_lookup` face = 法则 8
 *    属主门**原样**（非属主在触达任何 store / provider 之前抛出）→ 现行运行时的
 *    `installedAdapterReader.lookup`（三项决定每次现问）；read / refused 都是 typed 值
 *    原值上网 —— reader 的拒绝永不被吞成 reader_error；路径未装配 = 诚实 reader_error。
 */

import {
  servePayswapReaderBridge,
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  type PayswapReaderBridgePort,
  type PayswapReaderBridgeServer,
} from "@zcode/shared/payswap";
import type {
  PayswapAdapterDestination,
  PayswapAdapterLookupInput,
  PayswapCardSettlement,
  PayswapControlSurfaceAssembleResultWire,
  PayswapProtocolTrustContext,
  PayswapResolvedIntentScope,
  PayswapSubmitProviderWriteParams,
  PayswapVerifiedRecipientEvidence,
  PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";
import type {
  PayswapParticipantCapabilityEvidence,
  PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";
import type { PayswapFinancialIntent } from "@zcode/services/node";
import {
  createPayswapAccountRuntime,
  createPayswapControlSurfaceAssembly,
  createPayswapDurableStateProduction,
  createPayswapIntentRuntime,
  createPayswapProtocolRuntime,
  createPayswapWorkspaceOverview,
  type PayswapAccountRuntime,
  type PayswapAccountRuntimeDependencies,
  type PayswapCapabilityRecord,
  type PayswapDurableStateProduction,
  type PayswapInstalledServiceAccounts,
  type PayswapProfileReadTransport,
  type PayswapProfileWriteTransport,
  type PayswapProtocolRuntime,
  type PayswapRouteFxConversionEvidence,
  getZCodeDataRootDir,
  readPayswapInstalledReleaseEnvironment,
} from "@zcode/services/node";
import { randomBytes } from "node:crypto";
import { warmupPayswapPspRuntimeEnv, type PayswapPspWarmupResult } from "./accountWarmup.js";
import type { PayswapPspKeyStore } from "./pspCredentialKeyStore.js";
import {
  createPayswapProviderWriteFace,
  type PayswapDesktopWriteExecutionDependencies,
} from "./writeExecutionFace.js";
// J-FIX-19（handoff §1）：request_authorization 的 host face —— host 在呈卡前派生
// 全部绑定事实（direct 决策/route/leg/账户/material terms/digest/稳定操作键）。
import { createCollectionGuard } from "./collectionGuard.js";
import { createPayswapRequestAuthorizationFace } from "./authorizationRequestFace.js";
import { createPayswapCaptureTargetResolver, createPayswapRefundTargetResolver } from "./refundTarget.js";
import { compilePayswapInstalledRelease, isPayswapExtensionProviderId, type PayswapDesktopApprovalHost } from "@zcode/shared/payswap";
// Approval continues the request: one execution per approved card, and the card's own names.
import {
  createApprovedProposalContinuation,
  type PayswapContinuationScope,
} from "./approvedContinuation.js";
import { presentPayswapCard } from "./cardPresentation.js";

/** host 从已解析会话解析出的意图作用域（D4 —— 永不来自模型输入）。 */
export interface PayswapDesktopIntentScopeResolution {
  readonly principalId: string;
  readonly workspaceKey: string;
}

/**
 * 意图运行时的证据解析半（全部 host 注入 —— 本模块不实现解析）：
 * sender 记录按发送方连接引用现取（compile 传 draft.senderConnectionId、check
 * 传 query.connectionId）；recipient 证据按 recipientId 现取；null = 证据缺席
 * （typed 拒绝 / 引擎 evidence-unavailable —— 由编译器/引擎裁决，永不本模块造）。
 */
export interface PayswapDesktopIntentResolvers {
  resolvePrincipal(sessionId: string): PayswapDesktopIntentScopeResolution | null;
  resolveSenderCapability(
    senderConnectionId: string,
  ): PayswapCapabilityRecord | null | Promise<PayswapCapabilityRecord | null>;
  resolveRecipientEvidence(recipientId: string): PayswapVerifiedRecipientEvidence | null;
  /** wave V4 —— rail-bridge 参与方证据读取半（P4 wave 4）；缺席 = 诚实空。 */
  resolveParticipants?: () => readonly PayswapParticipantCapabilityEvidence[];
  /**
   * wave V4（TL2 finding B）—— 宿主 offer 注册表按 routeId 的读取半（参与方
   * 显式声明的补偿唯一证据源）；缺席 = 诚实空。
   */
  resolveParticipantOffers?: (routeId: string) => readonly PayswapRouteParticipantOffer[];
  /** wave V4 —— FX 换算证据读取半；缺席 = 诚实空。 */
  resolveFxConversions?: () => readonly PayswapRouteFxConversionEvidence[];
  /**
   * P8 §6（New Task 写管线）—— wave V7 跨主体聚合读取半的 desktop 透传：其他主体
   * 在其自身 scope 已声明的 send intent（宿主聚合权威的读取半）。缺席 = 单主体
   * 诚实空（desktop 生产边界维持 —— New Task 写路径经由它看到对手方义务）。
   */
  resolveCounterpartyIntents?: () => readonly {
    readonly intent: PayswapFinancialIntent;
    readonly scope: { readonly principalId: string; readonly workspaceKey: string };
  }[];
}

export interface PayswapDesktopIntentRuntimeOptions {
  resolveCollectionQuotes?: Parameters<typeof createPayswapIntentRuntime>[0]["resolveCollectionQuotes"];
  /** 缺省 = 真实时钟（法则 6/7 同款生产缺省）。 */
  now?: () => string;
  /** 缺省 = 本模块的 RFC 9562 UUIDv7 铸造器（法则 7）。 */
  idMinter?: () => string;
  /** 缺省 = eligibility 引擎的 24h 法则。 */
  stalenessMs?: number;
}

/**
 * P8 wave I-b-1 —— 控制面 host 供图的注入读取半（journey/host 派生快照 —— 全部
 * host 组装，模型陈述永不是证据；缺席 = 诚实空 basis，永不伪造 authorized）。
 */
export interface PayswapDesktopControlSurfaceOptions {
  /** grant 快照（host 从 P7 grant ledger 绑定推导 —— 永不接受 caller 布尔）。 */
  grantSnapshots?: (intent: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly factsDigest: string;
  }) => { readonly grantId: string; readonly valid: boolean } | undefined;
  /** consent 权威快照（consent 权威 = host 所有 —— 快照缺席 ≠ granted）。 */
  consentSnapshots?: (
    intentId: string,
  ) => { readonly state: "outstanding" | "granted" | "refused" } | undefined;
  /** 参与方 offer 注册表快照（缺席 = 诚实空）。 */
  offerSnapshots?: (
    intentId: string,
  ) => { readonly participantId: string; readonly committed: boolean } | undefined;
  /** host 执行权威的逐意图阶段快照（缺席 = 诚实 none）。 */
  executionSnapshots?: (intentId: string) =>
    | {
        readonly eligibilityPassed: boolean;
        readonly provisioned: boolean;
        readonly submittedAt?: string;
        readonly readBackAt?: string;
        readonly reconciliation?: {
          readonly verdict: "settled" | "failed";
          readonly contradiction: boolean;
        };
      }
    | undefined;
}

export interface PayswapDesktopAccountRuntimeOptions {
  releaseTrustAnchors?: readonly import("@zcode/shared/payswap").PayswapReleaseTrustAnchor[];
  /** PSP 键 store（真实装配 = createPayswapPspKeyStore(safeStorage, platform, fs)）。 */
  keyStore: Pick<PayswapPspKeyStore, "ensureUnwrappedKey">;
  /** 预热故障上报（fail-safe 降级不抛出；此处可见）。 */
  onWarmupError?: (error: unknown) => void;
  /** runtime 依赖注入（store 路径/transport/时钟/ID 铸造；env 由本模块持有 —— 法则 2）。 */
  runtimeDependencies?: Omit<PayswapAccountRuntimeDependencies, "env">;
  /**
   * 意图运行时的 host 解析半（P5 wave A2，法则 7）。在位 → compile_intent /
   * check_intent_eligibility 双缝接线（services intent 运行时应答）；缺席 →
   * 意图面不接线（桥的诚实 reader_error —— 桥法则 4）。真实证据源随连接流
   * 切片落地；本切片只装配接线半。
   */
  intentResolvers?: PayswapDesktopIntentResolvers;
  /** 意图运行时的时钟/铸造/新鲜度覆盖（全缺省 —— 法则 7）。 */
  intentRuntimeOptions?: PayswapDesktopIntentRuntimeOptions;
  /**
   * P8 wave I-b-1 —— 控制面 host 供图注入读取半（法则 9）。缺席 = 诚实空 basis。
   */
  controlSurfaceOptions?: PayswapDesktopControlSurfaceOptions;
  /**
   * J-MVP-8（Fix B —— protected-data opt-in 落账）：金融工作区 opt-in 的**live 读**
   * （desktop financialMode reader —— S2 配置旗现读）。在位且 active 时，控制面
   * 首次受读若 durable 门仍为 never-opted-in，则记录 "opted-in" 迁移（用户在
   * Settings 里显式开启的旗 = protected-data opt-in 的 host 权威事实；缺席 =
   * 不记录 —— 门保持 fail-closed）。
   */
  financialWorkspaceActive?: () => boolean;
  /** Host-only sign-in digest. Never supplied by a tool or session. */
  readReceiptOwner?: () => Promise<string | null>;
  /**
   * J-MVP-9 诊断缝：typed 拒绝码落 main 日志（零凭据材料）。缺席 = 不记录。
   */
  onInternalError?: (error: unknown) => void;
  /**
   * P6 wave V2 —— 协议宿主信任上下文（操作员显式 provision：x402 网络 allowlist /
   * AP2 签发者锚 / MPP 通道锚）。缺省 = 不传 → 生产缺省 fail-closed 空集（全部
   * 验证答 unable-to-verify 直到显式 provision）。
   */
  protocolTrustContext?: PayswapProtocolTrustContext;
  /**
   * P8 §6（New Task 写管线）—— 写宿主链的 host 注入面（grant ledger 读取半 = 批准流
   * 的同一实例、批准流 proposal records、写 adapter 注册表、连接/recipient 权威读取半）。
   * 在位 → 桥的 `submitProviderWrite` face 接线（服务端**唯一**写面 —— 永不第二个）；
   * 缺席 → 写面不接线（桥的诚实 reader_error —— 配置事实，桥法则 4）。
   */
  writeExecution?: PayswapDesktopWriteExecutionDependencies;
  /**
   * What became of a decided card, shown where the card was (desktop CONTRACT, "Approval
   * continues the request"). Absent = the card simply disappears after the decision.
   */
  cardSettled?: (settlement: PayswapCardSettlement) => void;
  /**
   * How long an agent's `submit_provider_write` waits for a card nobody has decided yet
   * (default 120 s — inside the plugin's MCP tool timeout and the bridge's write budget).
   */
  decisionWaitMs?: number;
  /**
   * J-FIX-19（handoff 2026-12-16 §1）：request_authorization 的**发卡半** —— 既有
   * approval host 的 issueProposal（D12.6 生产发卡路径：proposal 铸造 + 卡推送住
   * host）。face 的其余派生（direct 决策/route/leg/账户/material terms/digest/操作键）
   * 住本装配（intentRuntime 同源）；连接事实读取半复用 writeExecution 的权威 resolver。
   * 缺席 = 桥的 `requestAuthorization` face 不接线（诚实 reader_error —— 配置事实）。
   */
  requestAuthorizationIssuer?: Pick<PayswapDesktopApprovalHost, "issueProposal">;
  /**
   * J-FIX-20（handoff 2026-12-17 §2）：受信卡目标解析 —— request_authorization 发卡半
   * 的 webContentsId 权威源（桌面启动按 workspace/session 解析受信窗口）。缺席或
   * null = 不可解析 → 不发卡（typed card_target_unresolved —— 固定窗口 id 永不回到
   * 发卡半）。
   */
  resolveCardTarget?: (
    input: { sessionId: string; workspaceKey: string },
  ) => number | null | Promise<number | null>;
  /**
   * P8.3（法则 10）：已安装 adapter 的账户路径的宿主供给半 —— 目录 bindings（与安装面
   * 同一来源）、服务账户、transport。在位 → ensureRuntime() 把**同一** durable 装配的
   * installedReleases / adapterConsents 连同它们交给 services 账户运行时，并接线桥的
   * `adapterLookupReader` face；缺席 = 路径不装配（reader 为 null，连接照旧 typed 拒绝 ——
   * 不发明账户 / 服务 / transport）。
   */
  installedAdapters?: PayswapDesktopInstalledAdapters;
}

/** P8.3：已安装 adapter 的账户路径的宿主供给半（durable 半由受监督运行时自己补上）。 */
export interface PayswapDesktopInstalledAdapters {
  readonly catalogue: readonly PayswapAdapterDestination[];
  readonly services?: readonly PayswapInstalledServiceAccounts[];
  readonly transports?: readonly PayswapProfileReadTransport[];
  readonly writeTransports?: readonly PayswapProfileWriteTransport[];
  readonly enableSandboxProviderTransports?: boolean;
  readonly paypalSandboxApiBase?: string;
}

export interface PayswapDesktopAccountRuntime {
  /**
   * 现行运行时（warmup 现读 + 按需〔再〕装配 —— 法则 1）。连接 UI 半（后续切片）
   * 经此共享同一账户服务实例（单写者）。
   */
  getRuntime(): Promise<PayswapAccountRuntime>;
  /** 重建计数（0 = 尚未装配；键可用性不变则恒定 —— 法则 1 的可观测面）。 */
  readonly runtimeRebuilds: number;
  /** app-ready 预热（现读组装，结果不缓存 —— accountWarmup 法则 1）。 */
  warmup(): Promise<PayswapPspWarmupResult>;
  /** reader 桥服务端（shared 法则；请求串行内嵌 warmup + 按需重建 —— 法则 1/4）。 */
  serve(port: PayswapReaderBridgePort, owner?: PayswapWindowChannel): PayswapReaderBridgeServer;
  /**
   * 协议运行时（P3-D，法则 6）：恰装配一次 —— 只含 `protocolHost` 面（无证据
   * 签发能力）；不随账户运行时重建而重建。
   */
  readonly protocolRuntime: PayswapProtocolRuntime;
  /**
   * P8 wave D3 —— 单一 production durable 装配（durable store + 执行证据适配器 +
   * saga/对账构造半）。首次访问时以 `getZCodeDataRootDir()` 解析 dataRoot（
   * `setDataBaseDir` 之后的 CLI 数据根）；进程退出时 `dispose()` close。
   */
  readonly durableState: PayswapDurableStateProduction;
  /**
   * Approval continues the request (desktop CONTRACT): the host's own continuation of a card
   * the merchant approved, and the notice of one declined. Present when the write face is wired.
   */
  readonly approvals?: {
    continueApproved(proposalId: string): Promise<PayswapWriteOutcomeWire | null>;
    denied(proposalId: string): void;
  };
  /** 关闭 durable 装配（应用退出/测试重启面；幂等）。 */
  dispose(): void;
}

/**
 * 缺省 intentId 铸造（法则 7）：RFC 9562 UUIDv7 —— 48-bit unix-ms（big-endian，
 * bytes 0-5）+ ver 7 + 12-bit rand_a + var 10 + 62-bit rand_b。满足编译器的
 * UUIDV7_REGEX 形状法则（编译器永不产 id —— host 铸造是它的注入前提）。
 */
function mintPayswapIntentId(): string {
  const bytes = randomBytes(16);
  const ms = Date.now();
  bytes.writeUInt8(Math.floor(ms / 2 ** 40) & 0xff, 0);
  bytes.writeUInt8(Math.floor(ms / 2 ** 32) & 0xff, 1);
  bytes.writeUInt8(Math.floor(ms / 2 ** 24) & 0xff, 2);
  bytes.writeUInt8(Math.floor(ms / 2 ** 16) & 0xff, 3);
  bytes.writeUInt8(Math.floor(ms / 2 ** 8) & 0xff, 4);
  bytes.writeUInt8(ms & 0xff, 5);
  bytes.writeUInt8(0x70 | (bytes.readUInt8(6) & 0x0f), 6);
  bytes.writeUInt8(0x80 | (bytes.readUInt8(8) & 0x3f), 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 受监督账户运行时装配（法则 1-7）。除协议运行时（纯内存、构造即装配）与意图
 * 运行时（resolvers 在位时构造，纯内存）外无 boot 副作用 —— 首个请求/预热才触达
 * 键 store；runtime 内部懒装配（store/凭据文件按操作触达）。
 */
export function createPayswapDesktopAccountRuntime(
  options: PayswapDesktopAccountRuntimeOptions,
): PayswapDesktopAccountRuntime {
  let current: { runtime: PayswapAccountRuntime; keyAvailable: boolean } | null = null;
  const collections = options.readReceiptOwner && options.writeExecution
    ? createCollectionGuard(getDurableState, options.writeExecution.approvalProposals,
        options.financialWorkspaceActive ?? (() => false))
    : undefined;
  let rebuilds = 0;
  // ADR-P2-3（A5/F5）：custodian-required 政策下 legacy 键仓预热被跳过 ——
  // safeStorage 解包键永远不会为保管路径物化进 main 内存（refusing port 不读
  // env；预热产物只会是不可达的旧表面）。keyAvailable 恒 false → 运行时恰
  // 装配一次（keyAvailable 不变化，法则 1 的单实例仍然成立）。
  const custodianRequired = options.runtimeDependencies?.credentialCustody === "custodian-required";
  const accountNow = options.runtimeDependencies?.now;
  // 法则 6：协议运行时恰装配一次 —— 与账户运行时的按需重建互不相干。P6 wave V2：
  // 操作员可在装配面显式 provision 信任上下文（缺省不传 = fail-closed 空集）。
  const protocolRuntime = createPayswapProtocolRuntime({
    ...(accountNow === undefined ? {} : { clock: () => new Date(accountNow()) }),
    ...(options.protocolTrustContext === undefined
      ? {}
      : { trustContext: options.protocolTrustContext }),
    // P8 wave E：协议宿主的 durable 准入消费 = 同一生产 durable 装配的 store（惰性
    // 委托端口 —— 首次调用才触达 durableState getter，保持 D3 的 dataRoot 惰性解析
    // 时序与唯一消费权威）。
    durableAdmissionConsumption: {
      consumeAdmission: (input) => getDurableState().store.consumeAdmission(input),
      lookupIntentByAdmission: (input) => getDurableState().store.lookupIntentByAdmission(input),
    },
  });
  // 法则 7/9：face 时钟单一来源（运行时时钟 —— intentRuntimeOptions.now 原样；缺省
  // 真实时钟）。意图运行时与控制面组装共用（法则 9「face 时钟 = 运行时时钟」）。
  const intentNowSource = options.intentRuntimeOptions?.now ?? (() => new Date().toISOString());
  // 法则 7：意图运行时恰装配一次（resolvers 在位时；纯内存构造）。resolvers
  // 缺席 → 意图面不接线（桥的诚实 reader_error）—— 不发明缺省 principal。
  const intentResolvers = options.intentResolvers;
  const intentRuntime =
    intentResolvers === undefined
      ? null
      : createPayswapIntentRuntime({
          resolvePrincipal: (sessionId) => intentResolvers.resolvePrincipal(sessionId),
          requiresPayerEmail: (id) => {
            if (!options.installedAdapters || !isPayswapExtensionProviderId(id)) return false;
            const release = getDurableState().installedReleases.resolve(id);
            if (release.kind !== "active") return false;
            const compiled = compilePayswapInstalledRelease(release.release, options.installedAdapters.catalogue);
            return compiled.kind === "compiled" && !!compiled.adapter.customPsp?.writeEmail;
          },
          resolveSenderCapability: (senderConnectionId) =>
            intentResolvers.resolveSenderCapability(senderConnectionId),
          resolveRecipientEvidence: (recipientId) =>
            intentResolvers.resolveRecipientEvidence(recipientId),
          // wave V4（TL2 finding B）—— 装配透传：参与方/offer 注册表/FX 证据读取半
          // （resolver 面缺席时 = 诚实空 —— 不发明证据）。
          resolveParticipants: () => intentResolvers.resolveParticipants?.() ?? [],
          resolveParticipantOffers: (routeId) =>
            intentResolvers.resolveParticipantOffers?.(routeId) ?? [],
          resolveFxConversions: () => intentResolvers.resolveFxConversions?.() ?? [],
          // P8 §6：wave V7 跨主体聚合读取半透传（缺席 = 单主体诚实空 —— P6 记录边界）。
          ...(intentResolvers.resolveCounterpartyIntents === undefined
            ? {}
            : {
                resolveCounterpartyIntents: () =>
                  intentResolvers.resolveCounterpartyIntents!(),
              }),
          now: intentNowSource,
          idMinter: options.intentRuntimeOptions?.idMinter ?? mintPayswapIntentId,
          ...(options.intentRuntimeOptions?.resolveCollectionQuotes
            ? { resolveCollectionQuotes: options.intentRuntimeOptions.resolveCollectionQuotes } : {}),
          ...(options.intentRuntimeOptions?.stalenessMs !== undefined
            ? { stalenessMs: options.intentRuntimeOptions.stalenessMs }
            : {}),
        });

  // P8 wave D3：单一 production durable 装配 —— 首次访问时解析 CLI 数据根
  // （setDataBaseDir 之后；安装本身无 boot 副作用，不提前固化路径）。
  let durableState: PayswapDurableStateProduction | null = null;
  function getDurableState(): PayswapDurableStateProduction {
    durableState ??= createPayswapDurableStateProduction({
      dataRoot: getZCodeDataRootDir(),
      releaseTrustAnchors: options.releaseTrustAnchors ?? [],
    });
    return durableState;
  }

  async function ensureRuntime(): Promise<PayswapAccountRuntime> {
    const warm = custodianRequired
      ? { env: {}, keyAvailable: false }
      : await warmupPayswapPspRuntimeEnv({
          keyStore: options.keyStore,
          onWarmupError: options.onWarmupError,
        });
    if (current === null || current.keyAvailable !== warm.keyAvailable) {
      // 法则 2：env 视图恰 warmup 产物（快照 —— fresh-read 经法则 1 的按需重建兑现）。
      current = {
        runtime: createPayswapAccountRuntime({
          ...options.runtimeDependencies,
          env: { ...warm.env },
          ...(options.installedAdapters === undefined
            ? {}
            : {
                // 法则 10：durable 半取自本受监督运行时的同一装配（此刻才解析 dataRoot ——
                // D3 惰性时序不变：首请求/预热才触达，安装仍无 boot 副作用）。
                installedAdapters: {
                  ...options.installedAdapters,
                  installedReleases: getDurableState().installedReleases,
                  services: options.installedAdapters.services ?? [],
                  consents: getDurableState().adapterConsents,
                  transports: options.installedAdapters.transports ?? [],
                  writeTransports: options.installedAdapters.writeTransports ?? [],
                },
              }),
        }),
        keyAvailable: warm.keyAvailable,
      };
      rebuilds += 1;
    }
    return current.runtime;
  }

  // The one write face, built per call under the runtime that runs now. Both the agent's
  // `submit_provider_write` and the host's own continuation of an approved card go through it.
  const runWrite = async (
    request: PayswapSubmitProviderWriteParams, scope: PayswapContinuationScope, boundOwner?: PayswapWindowChannel,
  ) => {
    if (scope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
      throw new Error("payswap provider write: the resolved principal does not own the desktop connection store");
    }
    const { installedAdapterWrites } = await ensureRuntime();
    return createPayswapProviderWriteFace({
      writeExecution: options.writeExecution!,
      ...(collections ? { collections } : {}),
      ...(options.readReceiptOwner ? { readReceiptOwner: options.readReceiptOwner } : {}),
      ...(boundOwner ? { windowChannel: boundOwner } : {}),
      intentRuntime,
      durableState: () => getDurableState(),
      ...(installedAdapterWrites === null ? {} : { installedWrites: installedAdapterWrites }),
    })(request, scope).finally(() => boundOwner?.refresh());
  };
  const continuation = options.writeExecution
    ? createApprovedProposalContinuation({
        proposals: options.writeExecution.approvalProposals,
        run: runWrite,
        settled: (settlement) => options.cardSettled?.(settlement),
        ...(options.decisionWaitMs !== undefined ? { waitMs: options.decisionWaitMs } : {}),
      })
    : undefined;

  return {
    protocolRuntime,
    get durableState(): PayswapDurableStateProduction {
      return getDurableState();
    },
    dispose: () => {
      continuation?.dispose();
      durableState?.close();
      durableState = null;
    },
    getRuntime: () => ensureRuntime(),
    ...(continuation
      ? {
          approvals: {
            continueApproved: (proposalId: string) => continuation.approved(proposalId),
            denied: (proposalId: string) => continuation.denied(proposalId),
          },
        }
      : {}),
    get runtimeRebuilds(): number {
      return rebuilds;
    },
    warmup: () =>
      custodianRequired
        ? Promise.resolve({ env: {}, keyAvailable: false })
        : warmupPayswapPspRuntimeEnv({
            keyStore: options.keyStore,
            onWarmupError: options.onWarmupError,
          }),
    serve(port, owner) {
      return servePayswapReaderBridge({
        port,
        accountOverviewReader: async () => {
          const runtime = await ensureRuntime();
          return runtime.accountOverviewReader();
        },
        accountDetailReader: async (connectionId: string) => {
          const runtime = await ensureRuntime();
          return runtime.accountDetailReader(connectionId);
        },
        // 法则 8（P8 wave A2）：统一工作区概览 face —— 先过 scope 门（属主比对；非属主
        // 在触达任何 store/凭据之前抛出），再把 wave A 读面绑到现行运行时（逐调用现取）。
        workspaceOverviewReader: async (input, context) => {
          if (context.resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
            throw new Error(
              "payswap workspace overview: the resolved principal does not own the desktop connection store",
            );
          }
          const runtime = await ensureRuntime();
          return createPayswapWorkspaceOverview({
            listConnections: () => runtime.accountOverviewReader(),
            readOverview: (connectionId) => runtime.accountDetailReader(connectionId),
            now: accountNow ?? (() => new Date().toISOString()),
          }).overview(input);
        },
        // 法则 10（P8.3）：查支付 face —— 属主门原样（非属主在触达任何 store / provider 之前
        // 抛出）→ 现行运行时的 reader（三项决定每次现问；路径未装配 = 诚实 reader_error
        // —— 配置事实）。read / refused 都是 typed 值原值上网（reader 的拒绝永不 reader_error）。
        adapterLookupReader: async (input: PayswapAdapterLookupInput, context) => {
          if (context.resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
            throw new Error(
              "payswap adapter lookup: the resolved principal does not own the desktop connection store",
            );
          }
          const runtime = await ensureRuntime();
          const reader = runtime.installedAdapterReader;
          if (reader === null) {
            throw new Error("payswap adapter lookup: the installed-adapter path is not assembled on this host");
          }
          return reader.lookup(input);
        },
        // 法则 9（P8 wave I-b-1）：控制面 face —— 属主门原样（非属主在触达任何
        // store/凭据之前抛出）→ 现行 durable 装配的控制面组装（services 组装半），
        // candidates 恒自 durable 投影、recipient 恒经 durable 解析、journey/host
        // 快照经注入读取面（缺席 = 诚实空）。refused 臂 = typed 值原值上网。
        controlSurfaceReader: async (input, context) => {
          if (context.resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
            throw new Error(
              "payswap control surface: the resolved principal does not own the desktop connection store",
            );
          }
          // J-MVP-8（Fix B）：protected-data opt-in 落账 —— 用户的金融工作区旗
          //（S2，现读 active）= protected-data opt-in 的权威事实。首次控制面受读
          // 时若门仍 never-opted-in → 记录 "opted-in" 迁移（INSERT-only 审计链；
          // 重复受读不重写）。旗缺席/未开启 = 不记录（门保持 fail-closed 锁定）。
          const durable = getDurableState();
          const gate = durable.store.resolveProtectedDataState({
            workspaceId: context.resolvedScope.workspaceKey,
            principalId: context.resolvedScope.principalId,
          });
          if (
            gate.status === "ok" &&
            gate.record.state === "never-opted-in" &&
            options.financialWorkspaceActive?.() === true
          ) {
            const recorded = durable.store.recordProtectedDataTransition({
              workspaceId: context.resolvedScope.workspaceKey,
              principalId: context.resolvedScope.principalId,
              transition: "opted-in",
              at: intentNowSource(),
              reason: "financial workspace opt-in (config flag live at first protected read)",
            });
            if (recorded.status !== "recorded") {
              throw new Error("payswap control surface: protected-data opt-in transition was refused");
            }
          }
          const assembly = createPayswapControlSurfaceAssembly({
            store: getDurableState().store,
            now: intentNowSource,
            ...(options.controlSurfaceOptions === undefined
              ? {}
              : { readers: options.controlSurfaceOptions }),
          });
          const result = assembly.assemble({
            workspaceId: context.resolvedScope.workspaceKey,
            principalId: context.resolvedScope.principalId,
            ...(input.intentIds === undefined ? {} : { intentIds: input.intentIds }),
          });
          if (result.status === "refused") {
            if (result.code === "control_surface_input_invalid") {
              // I-b law：input_invalid 是 host 装配缺陷的 typed 内部信号 —— 永不上
              // wire（对外 = internal_error 的桥 face 抛出链原样）。
              throw new Error("payswap control surface assembly produced an invalid input");
            }
            return { status: "refused", code: result.code };
          }
          const wireResult: PayswapControlSurfaceAssembleResultWire = {
            status: "ok",
            surface: {
              workspaceId: result.surface.workspaceId,
              principalId: result.surface.principalId,
              generatedAt: result.surface.generatedAt,
              items: result.surface.items.map((item) => ({
                intentId: item.intentId,
                kind: item.kind,
                displayState: item.displayState,
                basis: {
                  routePresent: item.basis.routePresent,
                  recipientVerified: item.basis.recipientVerified,
                  grantPresent: item.basis.grantPresent,
                  consentOutstanding: item.basis.consentOutstanding,
                  consentRefused: item.basis.consentRefused,
                  offerOutstanding: item.basis.offerOutstanding,
                  executionStage: item.basis.executionStage,
                  reconciliationVerdict: item.basis.reconciliationVerdict,
                  recipientRefusalCode: item.basis.recipientRefusalCode,
                },
              })),
            },
          };
          return wireResult;
        },
        // P8 §6（New Task 写管线）：submitProviderWrite face —— 本桥服务端的**唯一**写面
        // （桥请求闭集恰一个写 op 1:1；服务端永不接受第二个写面）。writeExecution 缺席 =
        // 写面不接线（桥的诚实 reader_error）。face 内先过属主门，再按 host 链组合
        // （绑定 → 规划 → 恢复 → 租约 → durable put → saga → 读回对账 → 五臂结局）。
        ...(options.writeExecution === undefined || continuation === undefined
          ? {}
          : {
              // A proposal continuation is the one execution of an approved card — the host's
              // continuation and the agent's call share it; anything else is the face's own.
              submitProviderWrite: async (request, context) => {
                if (context.resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
                  throw new Error(
                    "payswap provider write: the resolved principal does not own the desktop connection store",
                  );
                }
                return continuation.submit(request, {
                  sessionId: context.sessionId,
                  principalId: context.resolvedScope.principalId,
                  workspaceKey: context.resolvedScope.workspaceKey,
                }, owner);
              },
              // J-FIX-19（handoff 2026-12-16 §1）：request_authorization face —— host
              // 派生 direct 决策并经既有 approval host 发卡（D12.6 生产发卡路径）；face
              // 内属主门先于一切（与写 face 同门）。缺席 = 诚实 reader_error（配置事实）。
              ...(options.requestAuthorizationIssuer === undefined
                ? {}
                : {
                    // P8.3：发卡面携现行运行时的已安装 adapter 写路径（发卡前对命名空间
                    // provider 先问账户许可）。属主门在 ensureRuntime 之前（与写面同序）。
                    requestAuthorization: async (
                      intentId: string,
                      context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
                      original?: { readonly originalPaymentReference?: string },
                    ) => {
                      if (context.resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
                        throw new Error(
                          "payswap request authorization: the resolved principal does not own the desktop workspace",
                        );
                      }
                      const { installedAdapterWrites, stripeRefundCapacity } = await ensureRuntime();
                      return createPayswapRequestAuthorizationFace({
                        intentRuntime: intentRuntime!,
                        issueProposal: options.requestAuthorizationIssuer!.issueProposal,
                        bindWindow: continuation.bindWindow,
                        ...(collections ? { collections } : {}),
                        ...(options.readReceiptOwner ? { readReceiptOwner: options.readReceiptOwner } : {}),
                        resolveConnectionFacts:
                          options.writeExecution?.resolveConnectionFacts ?? null,
                        resolveCardTarget: owner?.resolve ?? options.resolveCardTarget ?? null,
                        ...(owner ? { windowChannel: owner } : {}),
                        ...(installedAdapterWrites === null ? {} : { installedWrites: installedAdapterWrites }),
                        // P8 M3/M4: capture and refund targets are bound from the host ledger.
                        resolveCaptureTarget: createPayswapCaptureTargetResolver(getDurableState),
                        resolveRefundTarget: createPayswapRefundTargetResolver(getDurableState, stripeRefundCapacity),
                        // The card's names: the account's own, the provider's made readable,
                        // and how the release reaches its provider.
                        present: async (input) =>
                          presentPayswapCard(input, {
                            accounts: async () => (await ensureRuntime()).accountOverviewReader(),
                            environmentOf: (providerId, mode) =>
                              installedAdapterWrites === null
                                ? mode === "live" ? "live" : "test"
                                : readPayswapInstalledReleaseEnvironment(installedAdapterWrites, providerId) ?? "test",
                          }),
                      })(intentId, {
                        sessionId: context.sessionId,
                        principalId: context.resolvedScope.principalId,
                        workspaceKey: context.resolvedScope.workspaceKey,
                      }, original);
                    },
                  }),
            }),
        // Payment summaries may follow a signed-in merchant. Execution handles remain task-local.
        executionStatusReader: async (params, { resolvedScope }) => {
          if (resolvedScope.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
            throw new Error("payswap execution status: the principal does not own the desktop store");
          }
          return readExecutionStatus(getDurableState(), params, resolvedScope, {
            currentOwner: options.readReceiptOwner ?? (async () => null),
            financialActive: options.financialWorkspaceActive ?? (() => false),
            accounts: async () => (await ensureRuntime()).accountOverviewReader(),
          });
        },
        ...(intentRuntime === null
          ? {}
          : {
              // P5 wave W：桥 face context 的 resolvedScope（agent host 侧 §8.1 解析
              // 结果跨桥 —— wave F 法则 A）直读为 intent 运行时的 principal 来源；
              // sessionId hint 仅透传（fallback 臂 —— 生产桥请求恒携 resolvedScope）。
              // J-MVP-9 诊断：typed 拒绝码落 main 日志（零凭据材料 —— 码与 intentId
              // 而已），否则 collapsed 工具面把死因藏进模型转述里不可诊断。
              intentCompiler: (draft, context) =>
                intentRuntime.compile(draft, context.sessionId, context.resolvedScope).then(
                  (result) => {
                    if (result.kind === "refused") {
                      options.onInternalError?.(
                        new Error(
                          `payswap compile_intent refused: ${result.refusal.code} (description=${String(draft.description ?? "").slice(0, 60)})`,
                        ),
                      );
                    }
                    return result;
                  },
                ),
              intentEligibilityReader: (intentId, context) =>
                intentRuntime.checkEligibility(intentId, context.sessionId, context.resolvedScope),
              routeDiscovery: (intentId, context) =>
                intentRuntime.discoverRoutes(intentId, context.sessionId, context.resolvedScope).then(
                  (result) => {
                    if (result.kind === "refused") {
                      options.onInternalError?.(
                        new Error(`payswap discover_routes refused: ${result.refusal.code} (intentId=${intentId})`),
                      );
                    }
                    return result;
                  },
                ),
              // P6 wave O/O2：multi-intent 机会发现 face（同一 intent 运行时 ——
              // 单注册表；机会恒 executable:false）。
              intentOpportunityReader: (intentId, context) =>
                intentRuntime.discoverOpportunities(
                  intentId,
                  context.sessionId,
                  context.resolvedScope,
                ),
            }),
      });
    },
  };
}
