/**
 * PaySwap broker server 公开类型面 —— audit 事件（§11）、mode、默认常量（§3.3(4)/ADR-6）、
 * handle（§5.2/§10.1）、options（ADR-13/§7.3/§8/§9 + P5 wave A intent 双 seam）、
 * server 接口。自 server.ts 抽出（P5 wave A 架构法则：max-file-lines ≤ 800）；
 * 纯类型模块（type-only imports，无运行时依赖 → 无 import 环）。server.ts re-export
 * 全部符号 —— boot / spawn-wiring / 各测试的 `from "./server.js"` 消费面一字不变。
 */

import type {
  PayswapBrokerBootState,
  PayswapInstanceRegistry,
  PayswapInstanceRegistryEntry,
  PayswapSeenRecords,
} from "@zcode/shared/payswap";
import type {
  PayswapAccountDetailReader,
  PayswapAccountOverviewReader,
  PayswapAdapterLookupReader,
  PayswapControlSurfaceReader,
  PayswapIntentCompiler,
  PayswapOpportunityDiscovery,
  PayswapProviderWriteExecutor,
  PayswapRequestAuthorizationExecutor,
  PayswapExecutionStatusReader,
  PayswapRouteDiscovery,
  PayswapWorkspaceOverviewReader,
  PayswapIntentEligibilityReader,
  PayswapLiveStateReader,
} from "./dispatch.js";
import type { PeerCredentialReader } from "./peer-credentials.js";
import type { PayswapBrokerRelayTransport } from "./peer-relay.js";
import type {
  PayswapEntityWorkspaceResolver,
  PayswapSessionScopeResolver,
} from "./session-scope.js";

/** 审计 ingress 事件（§11 —— Wave 2 形状：结构化本地审计，P7 ledger 的前芽）。 */
export interface PayswapBrokerAuditEvent {
  ts: number;
  outcome: "boot" | "dispatched" | "refused" | "retired" | "shutdown";
  /** 拒绝码（typed，闭集）/ degraded 原因 / 退役效果（Step 6：resolved_missing | ignored_already_accepted | ignored_nonsensical）；dispatched 时缺省。 */
  code?: string;
  instanceId: string | null;
  /** dispatched/refused：请求 seq；retired：被声明的条目 seq（§9.3(6) 逐条带效果）。 */
  seq: number | null;
  op: string | null;
  /** §5.2 已验证的对端 pid（验证失败前为 null）。 */
  peerPid: number | null;
  /** boot 行专用（optional）：degraded 原因 + 供给键在场性二分（2026-11-17 live 诊断）。
   *  其它行不带 —— optional 保证既有 sink 消费者形状不变。 */
  reason?: string;
  helperSupplyPresent?: { path: boolean; sha256: boolean };
}

export type PayswapBrokerMode = "peer_verified" | "degraded_refusing";

/** §3.3(4)：空闲上限 SHOULD ≥ 30s（慢组装的合法调用永不竞速它）。 */
export const PAYSWAP_BROKER_DEFAULT_IDLE_TIMEOUT_MS = 30_000;
/** ADR-6：close() 对 stuck live 连接的兜底宽限。 */
export const PAYSWAP_BROKER_DEFAULT_CLOSE_GRACE_MS = 250;

export interface PayswapBrokerHandle {
  readonly mode: PayswapBrokerMode;
  readonly degradedReason: string | null;
  readonly endpointPath: string;
  readonly probe: { verified: boolean; pid: number | null; uid: number | null };
  /** 当前 live 连接数（ADR-6 live count 的只读面）。 */
  readonly liveConnectionCount: number;
  /** spawn 表注册（§5.2/§10.1）：同一 live instanceId 的重复注册被忽略（append-only）。 */
  registerInstance(entry: PayswapInstanceRegistryEntry): void;
  readonly closed: boolean;
  close(): Promise<void>;
}

export interface PayswapBrokerServerOptions {
  bootState: PayswapBrokerBootState;
  registry: PayswapInstanceRegistry;
  reader: PeerCredentialReader;
  /**
   * ADR-13 relay 传输（macOS §5.1 臂；Windows 后续 PR 同缝）：存在即 relay 模式 ——
   * 公共端点由 hash 验证的 native helper 持有（§3.1/§3.4 在 helper 内执行），host 采用
   * 已绑定的 ingress listener，对等事实来自认证后的头行（peer-relay-protocol.ts）。
   * 此时 `reader` 不被调用（boot 层传入占位 unavailable reader —— 与既有选项面的兼容）。
   */
  relay?: PayswapBrokerRelayTransport;
  mode: PayswapBrokerMode;
  degradedReason: string | null;
  probe: { verified: boolean; pid: number | null; uid: number | null };
  idleTimeoutMs: number;
  closeGraceMs: number;
  auditSink: (event: PayswapBrokerAuditEvent) => void;
  /** §7.3 live 状态 reader（Step 4；缺省 → S2 not_connected，见 dispatch.ts）。 */
  liveStateReader?: PayswapLiveStateReader;
  /**
   * §7.3/P2.2 slice 3 account-overview reader：get_account_overview 在 enabled +
   * opted-in 时的连接投影数据源（每次 dispatch 现读）。缺省 → 概览不答数据。
   * 仅当 live 状态**实读**为 opted-in 时被咨询（三码法则优先于数据路径）。
   */
  accountOverviewReader?: PayswapAccountOverviewReader;
  /** ADR-P2-1 account-detail reader（boot 同名透传；见 dispatch.ts）。 */
  accountDetailReader?: PayswapAccountDetailReader;
  /**
   * intent-eligibility reader（P5 wave A 正式声明 —— P4 wave 4 PR(b) 协调器传入但此前
   * 本面未声明）：check_eligibility 的 intentId 解析半，boot 同名透传；见 dispatch.ts。
   * 缺省 → typed intent_unknown（诚实 fail-closed）。
   */
  intentEligibilityReader?: PayswapIntentEligibilityReader;
  /**
   * intent-compiler seam（P5 wave A）：compile_intent 的 host 侧数据源，boot 同名透传；
   * 见 dispatch.ts。缺省 → compile 无数据路径（三码拒绝语义不变，诚实 fail-closed）。
   */
  intentCompiler?: PayswapIntentCompiler;
  routeDiscovery?: PayswapRouteDiscovery;
  opportunityDiscovery?: PayswapOpportunityDiscovery;
  /** workspace-overview seam（P8 wave A2；boot 同名透传；见 dispatch.ts）。 */
  workspaceOverviewReader?: PayswapWorkspaceOverviewReader;
  /** adapter-lookup seam（P8.3；boot 同名透传；见 dispatch.ts）。缺省 → lookup 臂无数据路径。 */
  adapterLookupReader?: PayswapAdapterLookupReader;
  /**
   * control-surface seam（P8 wave I-b）：`get_control_surface` 的 host 侧数据源，
   * boot 同名透传；见 dispatch.ts。缺省 → 三码终态拒绝（诚实 fail-closed）。
   */
  controlSurfaceReader?: PayswapControlSurfaceReader;
  /**
   * provider 写 seam（P8 §6；boot 同名透传；见 dispatch.ts）—— 本 broker 的唯一写路径。
   * 缺省 → submit_provider_write 无执行路径（三码拒绝，诚实 fail-closed）。
   */
  providerWriteExecutor?: PayswapProviderWriteExecutor;
  requestAuthorizationExecutor?: PayswapRequestAuthorizationExecutor;
  executionStatusReader?: PayswapExecutionStatusReader;
  /**
   * §8.1 会话 resolver（Step 5，ADR-8 D8.2）：live 实例请求的 sessionId hint 经此权威
   * 下游解析。**缺省 = fail-closed**（无 resolver → 一切 live 请求 session_unresolvable
   * —— 会话被解析而非被声明；与 liveStateReader 的宽松缺省不同：会话是每次 dispatch
   * 的解析根，未解析的请求不得触及业务层）。disable 撤销臂不经此（D5.6 绕过）。
   */
  sessionScopeResolver?: PayswapSessionScopeResolver;
  /**
   * §8.3 实体工作区 resolver（Step 5）：params 命名实体的归属工作区；null = 未命名/未知
   * （落到三码法则）。Wave 2 生产不接线（无实体存储，§13）；端口与法则由注入行证明，
   * P2 接线。抽错 → internal_error（D7.7 同款分类）。
   */
  entityWorkspaceResolver?: PayswapEntityWorkspaceResolver;
  /**
   * §9 seen-record 引擎（Step 6，ADR-9）：dedupe scope = broker 实例（host 进程金融服务
   * 生命周期，§9.2）。缺省 = 内部新建；测试/集成可注入共享实例做状态内省（与
   * liveStateReader/sessionScopeResolver 同一注入面纪律）。
   */
  seenRecords?: PayswapSeenRecords;
}

export interface PayswapBrokerServer {
  handle: PayswapBrokerHandle;
  /** listen 就绪（含 0600 chmod）；失败（端点被占且不可移除等）在此 reject。 */
  listening: Promise<void>;
}
