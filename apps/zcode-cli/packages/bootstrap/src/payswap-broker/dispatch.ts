/**
 * PaySwap 闭集六操作 dispatch 表（契约 w2-01 §7；Step 4 落地，P2.2 slice 3 扩展
 * account-overview 真数据半）。
 *
 * §7.2（N21，normative）：dispatch 是**代码里的闭集 enum → handler map**，不是可注册
 * 的 registry —— 无 ServiceChannels 通路、无任意 host-service 调用、无反射、无
 * passthrough、无"raw service"逃生门、无把 service/channel 名当数据的操作。闭集表即
 * `PAYSWAP_OPERATION_PARAMS_SCHEMAS`（op → per-op schema 的字面 map，§7.1 六操作，
 * 无第七个）。op 越枚举先死在 §6.1 schema（request_invalid）；表查找未命中是 schema
 * 后面的皮带扣（operation_not_found，§6.3），dispatches nothing。
 *
 * §7.3 三码法则：每个操作按 broker 观察到的 live 状态回答业务拒绝 —— 插件禁用/卸载
 * → financial_mode_disabled；enabled + 未 opt-in（S1）→ not_opted_in；enabled +
 * opted-in + 无账户（S2）→ not_connected。live 状态经注入的 reader **每次 dispatch
 * 现读**（非 boot 快照 —— T2/T3 live-flip 的基础，§10.2(3)）。reader 缺省 →
 * not_connected（S2 默认：所有码都是拒绝）；reader 抛错 → internal_error（§6.3，无细节
 * 外泄）。
 *
 * P2.2 slice 3（§7.3「Read-only account data arrives with P2's Gate E2」的兑现）：
 * `get_account_overview` 在 **live 状态实读为 enabled + opted-in** 且注入的
 * `accountOverviewReader` 读回非空时回答真数据 `{kind:"overview", connections}`
 * （shared `PayswapAccountOverviewData` —— 五字段状态投影，schema 级无秘密）。
 * 法则序：三码法则优先于数据路径（disable 撤销 / 未 opt-in 永不触 overview
 * reader）；live 状态未实读（reader 缺席的 S2 默认）同样不触 —— 数据永不绕过
 * opt-in 门。空清单 / 未知 connectionId → `not_connected`（该工作区的已连接集合
 * 之为空/不含所求 —— S2 唯一真话，永不是空概览）；`connectionId` 收窄所求行。
 * reader 抛错 → internal_error（§6.3，与 liveStateReader 同类）。闭表保持：其余
 * 五操作维持 §7.3 拒绝语义（各自领域 —— intent/eligibility/routing/grant/
 * execution —— 随其切片落地，届时 not_connected 的 S2 前置由各领域自身证据驱动）。
 *
 * P5 wave A（compile-face 数据半；shared CONTRACT「P5 wave A」）：`compile_intent`
 * 与 `check_eligibility` 的 intent seam 同门 —— 仅当三码法则已判定 enabled +
 * opted-in（not_connected 终态且状态**实读**）时被咨询。两臂都携带
 * `PayswapRequestContext { sessionId }`：sessionId 是**已过 §8 权威解析的 hint 透传**
 * （§8.1：会话被解析而非被声明 —— 本 context 只作 host 侧 scope 解析的输入，永不
 * 回传为身份断言）；seam 缺省语义不变（compile 无 seam → 三码拒绝 —— 诚实
 * fail-closed 保持；本 wave 前 compile 无数据路径的拒绝行为一字不变）。compile 的
 * seam 故障与 eligibility reader 同类 → internal_error。
 *
 * §7.4 dormant grant hook：`request_authorization` 的 dispatch 层预留 grant 校验步骤，
 * Wave 2 **休眠** —— 不铸造、不校验、不存储任何 grant；`authorizationId` 不是 Wave 1
 * 已知 params 键（§6.1(3) 1:1），schema 层即拒（Step 7 套件断言其永不到达 grant 逻辑）。
 *
 * §10.2 + ADR-5 D5.6：disable 撤销（注册表 tombstone reason "disabled"）的实例不走
 * instance_unknown 桥接错误 —— 绑定完成后按 financial_mode_disabled 业务拒绝回答
 * （注册表撤销是权威，无需 reader 佐证）；exit/superseded tombstone 仍走
 * instance_unknown（server.ts §5.5 步 (4)）。
 *
 * P8 wave A2（shared CONTRACT「P8 wave A2」）：`get_account_overview` 的 **workspace 臂**
 * —— additive 可选键 `workspace` 选中统一工作区概览（闭集不扩：无第七个 op；`workspace`
 * 缺席 = v1 行为逐字不变）。三码法则优先原样；臂要求 host 解析的 workspaceKey 跨桥
 * （无解析 outcome → 臂不可达，答三码终态拒绝）；无 ID 聚合且 rows 为空 → `not_connected`
 * （S2 唯一真话原样）；显式 ID 模式照答 wire。响应 `{kind:"overview", connections,
 * workspace}` —— workspace 逐字、connections = 携带投影的行、永不附带 `account`。
 *
 * P8.3（shared CONTRACT「P8.3 · The wire law of a read」）：`get_account_overview` 的
 * **lookup 臂** —— additive 可选键 `lookup`（provider + paymentReference + 可选
 * connectionId；shared `payswapAdapterLookupInputSchema` 三键，调用方永不选择操作 /
 * profile / 字段 / 目的地）。闭集不扩：无第九个 op；`lookup` 缺席 = 既有两视图逐字不变，
 * 三者互斥（per-op schema 已先拒为 request_invalid）。三码法则优先原样；臂要求 seam
 * 在位 + host 解析的 workspaceKey（无解析 outcome → 臂不可达）。响应 = 查支付 wire 的
 * broker 形态（`payswapAdapterLookupData`）：read → `{kind:"lookup", …}`；reader 的
 * refused → `{kind:"refused", refusal:{code, message}}`（查支付拒绝码闭集 + 每码一句
 * 真话 —— 永不是三码、永不 internal_error）。read-only 恰一：零写入。
 */

import {
  PAYSWAP_CONTROL_SURFACE_REFUSAL_MESSAGES,
  PAYSWAP_OPERATION_PARAMS_SCHEMAS,
  payswapAdapterLookupData,
  payswapBusinessRefusal,
  payswapControlSurfaceViewSchema,
  payswapIntentUnknown,
  type PayswapAccountOverviewData,
  type PayswapAccountOverviewDetail,
  type PayswapAdapterLookupInput,
  type PayswapAdapterLookupValue,
  type PayswapBrokerOp,
  type PayswapBrokerResponseBody,
  type PayswapConnectionStatusProjection,
  type PayswapControlSurfaceReadOutcome,
  type PayswapIntentCheckData,
  type PayswapOperationRequest,
  type PayswapOpportunityDiscoveryWireData,
  type PayswapRouteDiscoveryWireData,
  type PayswapWorkspaceOverviewWire,
  type PayswapIntentCompileData,
  type PayswapIntentCompileParams,
  type PayswapWriteOutcomeWire,
} from "@zcode/shared/payswap";

/** broker 观察到的 live 金融模式状态（§7.3 live 读，非子进程 env 快照）。 */
export interface PayswapBrokerLiveState {
  /** 官方 PaySwap 插件当前是否启用（enabled map；禁用/卸载 = false）。 */
  pluginEnabled: boolean;
  /** userConfig.financialWorkspace 当前 opt-in 状态。 */
  financialWorkspace: boolean;
}

/** live 状态 reader：每次 dispatch 现读；抛错 → internal_error（§6.3）。 */
export type PayswapLiveStateReader = () => PayswapBrokerLiveState | Promise<PayswapBrokerLiveState>;

/**
 * account-overview reader（P2.2 slice 3）：本 broker 绑定作用域（工作区）的连接
 * 状态投影清单 —— host 装配侧把它接到账户服务的 listConnections（每次 dispatch
 * 现读，非 boot 快照）。返回的投影由 shared 法则投影面保证无秘密。抛错 →
 * internal_error（§6.3，与 liveStateReader 同类）。
 */
export type PayswapAccountOverviewReader =
  () => readonly PayswapConnectionStatusProjection[] | Promise<readonly PayswapConnectionStatusProjection[]>;

/**
 * account-detail reader（ADR-P2-1）：`get_account_overview` 的 `connectionId` 收窄
 * 数据源 —— host 装配侧把它接到账户服务的 getOverviewData（每次 dispatch 现读：
 * 验证读状态机 + 能力证据 + 四类别只读数据，法则住 shared account-data.ts）。
 * 抛错 → internal_error（§6.3）；typed detail 联合（detail/expired/revoked/refused）
 * 原样入 `PayswapAccountOverviewData.account`。仅当三码法则已判定 enabled +
 * opted-in 且状态**实读**时被咨询（与 overview reader 同门 —— 数据永不绕过 opt-in）。
 */
export type PayswapAccountDetailReader =
  (connectionId: string) => PayswapAccountOverviewDetail | Promise<PayswapAccountOverviewDetail>;

/**
 * intent seam 的请求 context（P5 wave A；P5 wave W 增补 §8 解析 outcome）：
 * **sessionId 透传 hint + workspaceKey = §8 步 (4.5) 的解析 outcome**。§8.1 已把
 * 会话权威解析为注册条目的 sessionScope（workspace 绑定）；本 context 把已过 §8 的
 * sessionId 与解析出的 workspace 键交给 host 侧 intent seam 做 resolvedScope 构造
 * （principal/workspace 装配在 host，模型陈述永不是 principal —— 见 intentCompiler
 * 法则）。dispatch 永不用本字段做任何身份断言；reader 侧把它当解析输入，不当声明。
 */
export interface PayswapRequestContext {
  sessionId: string;
  /** §8 步 (4.5) 的解析 outcome（P5 wave W）；缺席 = 未过 live 臂解析。 */
  workspaceKey?: string;
}

/**
 * intent-eligibility reader（P4 wave 4 PR(b)；P5 wave A 起签名携带请求 context）：
 * `check_eligibility` 的 intentId 解析半 —— 仅当三码法则已判定 enabled +
 * opted-in 且状态**实读**时被咨询（三码法则优先于数据路径 —— 数据永不绕过
 * opt-in 门）；抛错 → internal_error（§6.3）。reader null → typed
 * `intent_unknown`（intent 解析失败是独立 typed 码，不复用三码法则）。
 * P5 wave A：context.sessionId 是 §8 已解析 hint 的透传 —— scope 裁决住 host
 * 装配侧（intent runtime），broker 只透传（解析-not-声明纪律）。
 */
/**
 * route-discovery seam（P5 wave E）：discover_routes 的 host 侧数据源 —— 输入是
 * host 铸造的 intentId + §8 已解析 sessionId hint（透传）；输出是 composer+evaluator
 * 的联合 outcome（candidates + evaluation）。缺省 → discover_routes 无数据路径
 * （三码拒绝语义不变，诚实 fail-closed）。
 */
export type PayswapRouteDiscovery = (
  intentId: string,
  context: PayswapRequestContext,
) => Promise<PayswapRouteDiscoveryWireData>;

/**
 * opportunity-discovery seam（P6 wave 3A）：在既有闭集六操作 `discover_routes`
 * 上加性浮出 multi-intent 机会发现（闭集不扩；缺席 = 仅返回既有单意图路由）。
 */
export type PayswapOpportunityDiscovery = (
  intentId: string,
  context: PayswapRequestContext,
) => Promise<PayswapOpportunityDiscoveryWireData>;

/**
 * workspace-overview seam（P8 wave A2）：`get_account_overview` 的 workspace 臂的 host
 * 侧数据源 —— 输入 = 显式 id 清单（缺省 = 聚合模式）+ §8 已解析 context（透传；
 * scope 裁决住 desktop face —— 那里做属主门）；输出 = wave A wire 逐字。仅当三码
 * 法则已判定 enabled + opted-in 且状态**实读**时被咨询；seam 缺席 = 无数据路径
 * （三码终态拒绝，诚实 fail-closed）；抛错 → internal_error（§6.3）。
 */
export type PayswapWorkspaceOverviewReader = (
  input: { connectionIds?: readonly string[] },
  context: PayswapRequestContext,
) => Promise<PayswapWorkspaceOverviewWire>;

/**
 * adapter-lookup seam（P8.3）：`get_account_overview` 的 lookup 臂的 host 侧数据源 ——
 * 输入 = provider + paymentReference（+ 可选 connectionId；shared 输入法则三键，调用方
 * 永不选择操作 / profile / 字段 / 目的地）+ §8 已解析 context（透传；scope 裁决住
 * desktop face —— 那里做属主门）；输出 = 查支付 wire（read / refused 两臂 typed 值）。
 * **read-only 恰一**：零写入。仅当三码法则已判定 enabled + opted-in 且状态**实读**时被
 * 咨询；seam 缺席 = 无数据路径（三码终态拒绝，诚实 fail-closed）；抛错 → internal_error
 *（§6.3）。生产绑定经 reader 桥客户端到 desktop main 的查支付 face。
 */
export type PayswapAdapterLookupReader = (
  input: PayswapAdapterLookupInput,
  context: PayswapRequestContext,
) => Promise<PayswapAdapterLookupValue>;

/**
 * control-surface seam（P8 wave I-b）：`get_control_surface` 的 host 侧数据源 ——
 * 输入 = 显式 intentIds（缺省 = 聚合模式）+ §8 已解析 context（透传；scope 裁决住
 * desktop face 属主门原样）；输出 = typed 联合（surface view / broker 拒绝码闭集）。
 * **read-only 恰一法则**：seam 零写入、零 provider 触达、零授权副作用。仅当三码
 * 法则已判定 enabled + opted-in 且状态**实读**时被咨询；seam 缺席 = 无数据路径
 * （三码终态拒绝，诚实 fail-closed）；抛错 → internal_error（§6.3）。
 */
export type PayswapControlSurfaceReader = (
  input: { intentIds?: readonly string[] },
  context: PayswapRequestContext,
) => Promise<PayswapControlSurfaceReadOutcome>;
/**
 * P8 §6（New Task 写管线）：`submit_provider_write` 的宿主写 seam —— 本 broker 的唯一
 * 写路径。输入是**已过 per-op strict schema 的解析请求**（P8 请求契约本体 —— dispatch
 * 表已先拒形状违例；无 raw endpoint 参数、无凭据键），输出是写结局五臂 wire
 * （shared write-outcome.ts）。与 reader seams 同门：仅当三码法则已判定 enabled +
 * opted-in（not_connected 终态且状态**实读**）时被咨询；缺省（seam 缺席）→ 三码拒绝
 * （诚实 fail-closed —— 写路径永不因 seam 缺席而伪装其它语义）；抛错 → internal_error
 * （§6.3，无细节外泄）。写路径的业务门（审批/绑定/规划/租约）全部住 desktop host 链
 * —— dispatch 只做准入（三码）与委托。
 */
export type PayswapProviderWriteExecutor = (
  request: PayswapOperationRequest,
  context: PayswapRequestContext,
) => Promise<PayswapWriteOutcomeWire>;

/**
 * J-FIX-19（handoff 2026-12-16 §1）：授权请求 seam —— host 派生 direct 决策并经既有
 * approval host 发卡（D12.6）；调用方永不自供绑定字段。context = §8 hint 透传。
 * P8 M3：原支付点名（provider reference）是**查找键**，不是绑定字段 —— face 在宿主
 * 证据账本里解析它，unknown = typed 拒绝（shared CONTRACT "A refund names the
 * payment it returns"）。
 */
export type PayswapRequestAuthorizationExecutor = (
  intentId: string,
  context: PayswapRequestContext,
  original?: { readonly originalPaymentReference?: string },
) => Promise<unknown>;

/** J-FIX-19：执行状态读 seam —— durable 证据投影（read-only 恰一）。 */
export type PayswapExecutionStatusReader = (
  params: import("@zcode/shared/payswap").PayswapExecutionStatusParams,
  context: PayswapRequestContext,
) => Promise<unknown>;

/**
 * P5 wave A：context.sessionId 是 §8 已解析 hint 的透传 —— scope 裁决住 host
 * 装配侧（intent runtime），broker 只透传（解析-not-声明纪律）。
 */
export type PayswapIntentEligibilityReader = (
  intentId: string,
  context: PayswapRequestContext,
) => PayswapIntentCheckData | null | Promise<PayswapIntentCheckData | null>;

/**
 * intent-compiler seam（P5 wave A，compile-face 数据半）：`compile_intent` 的
 * host 侧数据源 —— 输入是**已过 per-op strict schema 的解析 draft**（§6.1(4)
 * pre-binding 已拒形状违例；schema 单一事实源 = shared
 * `payswapIntentCompileParamsSchema`），输出是 shared `PayswapIntentCompileData`
 * 三臂 union（compiled/clarification/refused —— intent 拒绝闭集，永不是三码
 * 法则）。与兄弟 reader 同门：仅当三码法则已判定 enabled + opted-in 且状态
 * **实读**时被咨询；缺省（seam 缺席）→ 三码拒绝（诚实 fail-closed）；抛错 →
 * internal_error（§6.3）。intentId 铸造、principal 解析、证据解析全部住 host
 * 装配侧 —— 本 seam 永不返回模型铸造的身份。
 */
export type PayswapIntentCompiler = (
  draft: PayswapIntentCompileParams,
  context: PayswapRequestContext,
) => PayswapIntentCompileData | Promise<PayswapIntentCompileData>;

/** §5.5 步 (4) 之后的实例绑定状态：live，或 disable 撤销（D5.6 流通到三码法则）。 */
export type PayswapInstanceBinding = "live" | "disabled_revocation";

export interface PayswapDispatchRequest {
  instanceId: string;
  seq: number;
  op: PayswapBrokerOp;
  /** per-op schema 校验前的原始 params（unknown，§6.1 params record）。 */
  params: unknown;
  /**
   * 请求会话 id（P5 wave A）：§6.1 请求信封字段的透传（server 构造 dispatch 请求
   * 时携带）—— 已过 §8.1 权威解析的 hint，intent seam 的 scope 输入（见
   * `PayswapRequestContext` 法则注释）。dispatch 自身永不做身份断言。
   */
  sessionId: string;
  /**
   * §8 步 (4.5) 的**解析 outcome**（P5 wave W）：resolvedSession.workspaceKey ——
   * server 在 live 臂完成 §8.1/§8.2 权威解析后随请求下传。intent seam 的
   * resolvedScope 构造输入（agent host 侧的 principal/workspace 来源；模型陈述
   * 永不是 principal）。缺席 = 未经 live 臂解析（disable 撤销臂 —— 三码法则先行，
   * intent seam 永不被咨询）。
   */
  workspaceKey?: string;
}

export type PayswapDispatchResult =
  | { kind: "dispatched"; body: PayswapBrokerResponseBody }
  | { kind: "refused"; code: "operation_not_found" | "request_invalid" | "internal_error"; retryable: false };

export interface PayswapBrokerDispatchOptions {
  /** live 状态 reader（缺省 → S2 not_connected：所有码都是拒绝，§13 无账户无条件为真）。 */
  liveStateReader?: PayswapLiveStateReader;
  /**
   * account-overview reader（P2.2 slice 3；缺省 → 概览不答数据，`not_connected`
   * 保持唯一真话）。仅当 live 状态**实读**为 enabled + opted-in 时被咨询（三码
   * 法则优先于数据路径 —— 数据永不绕过 opt-in 门）。
   */
  accountOverviewReader?: PayswapAccountOverviewReader;
  /**
   * account-detail reader（ADR-P2-1；缺省 → connectionId 收窄仍只答投影行，
   * detail 数据面诚实缺席）。仅当三码法则已判定 enabled + opted-in 且状态实读
   * 时被咨询（与 overview reader 同门）。
   */
  accountDetailReader?: PayswapAccountDetailReader;
  intentEligibilityReader?: PayswapIntentEligibilityReader;
  /** intent-compiler seam（P5 wave A；缺省 → compile 三码拒绝，诚实 fail-closed）。 */
  intentCompiler?: PayswapIntentCompiler;
  routeDiscovery?: PayswapRouteDiscovery;
  opportunityDiscovery?: PayswapOpportunityDiscovery;
  /** workspace-overview seam（P8 wave A2；缺省 → workspace 臂无数据路径，诚实 fail-closed）。 */
  workspaceOverviewReader?: PayswapWorkspaceOverviewReader;
  /** adapter-lookup seam（P8.3；缺省 → lookup 臂无数据路径，诚实 fail-closed）。 */
  adapterLookupReader?: PayswapAdapterLookupReader;
  /** control-surface seam（P8 wave I-b；缺省 → 三码终态拒绝，诚实 fail-closed）。 */
  controlSurfaceReader?: PayswapControlSurfaceReader;
  /**
   * provider 写 seam（P8 §6；缺省 → submit_provider_write 无执行路径，三码拒绝诚实
   * fail-closed）。仅当三码法则已判定 enabled + opted-in 且状态**实读**时被咨询。
   */
  providerWriteExecutor?: PayswapProviderWriteExecutor;
  /**
   * J-FIX-19（handoff 2026-12-16 §1）：授权请求 seam —— host 派生 direct 决策并经既有
   * approval host 发卡（D12.6 生产发卡路径）；调用方永不自供绑定字段。缺省 = 三码
   * 终态拒绝（诚实 fail-closed —— 与写 seam 同门）。
   */
  requestAuthorizationExecutor?: PayswapRequestAuthorizationExecutor;
  /** J-FIX-19：执行状态读 seam —— durable 证据投影（read-only 恰一）。缺省 = 三码拒绝。 */
  executionStatusReader?: PayswapExecutionStatusReader;
}

export interface PayswapBrokerDispatch {
  /** 解析一个已通过 §5.5 步 (1)-(4) 的请求（peer/token/绑定已过）。 */
  resolveRequest(
    request: PayswapDispatchRequest,
    context?: { instanceBinding?: PayswapInstanceBinding },
  ): Promise<PayswapDispatchResult>;
}

/** §7.3 表第 1 行：插件禁用/卸载（残留调用）→ financial_mode_disabled（§10.2(2)）。 */
const DISABLED_REFUSAL = "financial_mode_disabled" as const;

/**
 * 创建闭集 dispatch 表（§7）。belt：`op` 不在表内（类型系统不可达；schema 被绕过时）
 * → operation_not_found，绝不崩溃、绝不分发（N21）。
 */
export function createPayswapBrokerDispatch(
  options: PayswapBrokerDispatchOptions = {},
): PayswapBrokerDispatch {
  const liveStateReader = options.liveStateReader;
  const accountOverviewReader = options.accountOverviewReader;
  const accountDetailReader = options.accountDetailReader;
  const intentEligibilityReader = options.intentEligibilityReader;
  const intentCompiler = options.intentCompiler;
  const routeDiscovery = options.routeDiscovery;
  const opportunityDiscovery = options.opportunityDiscovery;
  const workspaceOverviewReader = options.workspaceOverviewReader;
  const adapterLookupReader = options.adapterLookupReader;
  const controlSurfaceReader = options.controlSurfaceReader;
  const providerWriteExecutor = options.providerWriteExecutor;
  const requestAuthorizationExecutor = options.requestAuthorizationExecutor;
  const executionStatusReader = options.executionStatusReader;
  return {
    async resolveRequest(request, context) {
      const schema = PAYSWAP_OPERATION_PARAMS_SCHEMAS[request.op as PayswapBrokerOp];
      if (schema === undefined) {
        // N21 皮带扣：schema 枚举之后的第二道闭集防线。
        return { kind: "refused", code: "operation_not_found", retryable: false };
      }
      const params = schema.safeParse(request.params);
      if (!params.success) {
        // §6.1(3)：per-op schema 违例 → request_invalid（绑定后的桥接拒绝，请求归属信封）。
        return { kind: "refused", code: "request_invalid", retryable: false };
      }
      // 三码法则（§7.3）。disable 撤销（D5.6）优先于 reader —— 注册表 tombstone 是权威。
      let code: "not_opted_in" | "not_connected" | "financial_mode_disabled";
      let stateWasRead = false;
      if (context?.instanceBinding === "disabled_revocation") {
        code = DISABLED_REFUSAL;
      } else if (liveStateReader === undefined) {
        // 缺省：S2 not_connected —— 所有码都是拒绝；无账户数据接线（§13）。
        code = "not_connected";
      } else {
        let state: PayswapBrokerLiveState;
        try {
          state = await liveStateReader();
        } catch {
          // reader 故障 = 未预期的 host 侧失败：typed internal_error，无细节外泄（§6.3）。
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        stateWasRead = true;
        code = !state.pluginEnabled
          ? DISABLED_REFUSAL
          : !state.financialWorkspace
            ? "not_opted_in"
            : "not_connected";
      }
      // P8 §6（New Task 写管线）：写路径的自有准入臂 —— **在 reader fallbacks 之前**，
      // 不进入三码 reader 臂结构。准入 = 三码法则原样（disabled_revocation →
      // financial_mode_disabled；未实读 → not_connected 缺省；未 opt-in → not_opted_in），
      // 拒绝时按惯例答三码业务拒绝。数据路径前提（与 intent seams 同门）：三码终态
      // not_connected 且状态实读 + seam 在位 + §8 解析 outcome 在位（无解析 outcome =
      // 臂不可达 —— 永不从 params 采纳 scope；答三码终态拒绝，workspace 臂同款）。
      if (request.op === "submit_provider_write") {
        if (
          code !== "not_connected" ||
          !stateWasRead ||
          providerWriteExecutor === undefined ||
          request.workspaceKey === undefined
        ) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        let data: PayswapWriteOutcomeWire;
        try {
          data = await providerWriteExecutor(params.data as PayswapOperationRequest, {
            sessionId: request.sessionId,
            workspaceKey: request.workspaceKey,
          });
        } catch {
          // 写 seam 故障 = 未预期的 host 侧失败：typed internal_error，无细节外泄（§6.3）。
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      // J-FIX-19（handoff 2026-12-16 §1）：`request_authorization` 臂 —— 与写 seam
      // 同门（三码法则原样 + seam 在位 + §8 解析 outcome；scope 裁决在 host）。host
      // 在**呈现卡片之前**派生 direct 决策/route/leg/账户/material terms/digest/
      // 稳定操作键，再经既有 approval host 发 proposal 并推卡 —— 调用方永不自供
      // 绑定字段（§1 checkpoint 的「caller-computed binding fields」禁止项）。
      if (request.op === "request_authorization") {
        if (
          code !== "not_connected" ||
          !stateWasRead ||
          requestAuthorizationExecutor === undefined ||
          request.workspaceKey === undefined
        ) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        let data: unknown;
        const refundReference = (params.data as { originalPaymentReference?: string })
          .originalPaymentReference;
        try {
          data = await requestAuthorizationExecutor(
            (params.data as { intentId: string }).intentId,
            {
              sessionId: request.sessionId,
              workspaceKey: request.workspaceKey,
            },
            refundReference === undefined
              ? undefined
              : { originalPaymentReference: refundReference },
          );
        } catch {
          // 授权 seam 故障 = 未预期的 host 侧失败：typed internal_error，无细节外泄。
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      // J-FIX-19：`get_execution_status` 臂 —— durable 证据投影（read-only 恰一：
      // 零写入、零 provider 触达、零授权副作用）；同门准入。
      if (request.op === "get_execution_status") {
        if (
          code !== "not_connected" ||
          !stateWasRead ||
          executionStatusReader === undefined ||
          request.workspaceKey === undefined
        ) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        let data: unknown;
        try {
          data = await executionStatusReader(
            params.data as import("@zcode/shared/payswap").PayswapExecutionStatusParams,
            {
              sessionId: request.sessionId,
              workspaceKey: request.workspaceKey,
            },
          );
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      // P8.3：lookup 臂 —— params 已过 per-op strict schema（三视图互斥 / 越界键都已在此前
      // 拒为 request_invalid）。与 workspace 臂同门：seam 在位 + host 解析的 workspaceKey
      //（无解析 outcome = 臂不可达 —— 永不从 params 采纳 scope）。所求视图**永不落入**
      // 下方的 workspace / v1 清单路径；任一前提缺席 = 无数据路径，答三码终态拒绝。
      const requestedLookup = (params.data as { lookup?: PayswapAdapterLookupInput }).lookup;
      if (requestedLookup !== undefined) {
        if (
          code !== "not_connected" ||
          !stateWasRead ||
          adapterLookupReader === undefined ||
          request.workspaceKey === undefined
        ) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        let lookup: PayswapAdapterLookupValue;
        try {
          lookup = await adapterLookupReader(requestedLookup, {
            sessionId: request.sessionId,
            workspaceKey: request.workspaceKey,
          });
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        // read → {kind:"lookup"}；reader 的 refused → 查支付拒绝码闭集 + 每码一句真话
        //（typed 权威答案原样 —— 永不吞成三码或 internal_error）。
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data: payswapAdapterLookupData(lookup) },
        };
      }
      // P8 wave A2：workspace 臂 —— params 已过 per-op strict schema（互斥 / 重复 / 上限
      // 都已在此前拒为 request_invalid）。臂要求 seam 在位 + host 解析的 workspaceKey
      // （无解析 outcome = 臂不可达 —— 永不从 params 采纳 scope）。workspace 请求
      // **永不落入下方的 v1 清单路径**（所求视图不可被另一个视图顶替）：任一前提缺席
      // = 无数据路径，答三码终态拒绝。
      const requestedWorkspace = (params.data as { workspace?: { connectionIds?: string[] } })
        .workspace;
      if (requestedWorkspace !== undefined) {
        if (
          code !== "not_connected" ||
          !stateWasRead ||
          workspaceOverviewReader === undefined ||
          request.workspaceKey === undefined
        ) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        const connectionIds = requestedWorkspace.connectionIds;
        let workspace: PayswapWorkspaceOverviewWire;
        try {
          workspace = await workspaceOverviewReader(
            connectionIds === undefined ? {} : { connectionIds },
            {
              sessionId: request.sessionId,
              workspaceKey: request.workspaceKey,
            },
          );
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        // S2 保持：无 ID 聚合而 rows 为空 = 本作用域无已连接账户（唯一真话）。
        if (connectionIds === undefined && workspace.rows.length === 0) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        // connections = 携带投影的行按行序（refused/failed 行无投影；显式模式永不
        // 列出调用方未请求的连接）。workspace 臂永不附带 account。
        const data: PayswapAccountOverviewData = {
          kind: "overview",
          connections: workspace.rows.flatMap((row) =>
            "connection" in row ? [row.connection] : [],
          ),
          workspace,
        };
        return { kind: "dispatched", body: { ok: true, seq: request.seq, data } };
      }
      // P8 wave I-b：`get_control_surface` 的数据半 —— 与兄弟 seam 同门（三码法则已
      // 判定 enabled + opted-in 且状态实读）。**read-only 恰一法则**：零写入、零
      // provider 触达、零授权副作用 —— 永不铸造/不消费/不校验 grant、不推进 saga、
      // 不写任何表、不改任何门状态。workspaceKey 缺席（disable 撤销臂等未经 live 臂
      // 解析）= 无数据路径（三码终态拒绝 —— scope 裁决在 host，永不从 params 采纳）。
      if (
        code === "not_connected" &&
        stateWasRead &&
        request.op === "get_control_surface" &&
        controlSurfaceReader !== undefined &&
        request.workspaceKey !== undefined
      ) {
        const intentIds = (params.data as { intentIds?: string[] }).intentIds;
        let outcome: PayswapControlSurfaceReadOutcome;
        try {
          outcome = await controlSurfaceReader(
            intentIds === undefined ? {} : { intentIds },
            {
              sessionId: request.sessionId,
              workspaceKey: request.workspaceKey,
            },
          );
        } catch {
          // seam 故障（含投影全读拒绝/装配缺陷）= 未预期的 host 侧失败：typed
          // internal_error，无细节外泄（§6.3）。
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        if (outcome.kind === "refused") {
          // 拒绝码闭集 = { protected_data_* 三门原词, control_surface_scope_overflow }
          //（I-b 拒绝码闭集；input_invalid 永不到此 —— seam 契约面无此键）。
          return {
            kind: "dispatched",
            body: {
              ok: true,
              seq: request.seq,
              data: {
                kind: "refused",
                refusal: {
                  code: outcome.code,
                  message: PAYSWAP_CONTROL_SURFACE_REFUSAL_MESSAGES[outcome.code],
                },
              },
            },
          };
        }
        // 输出法则（strict wire view）—— seam 产出经 shared strict schema 校验后才
        // 可上网（畸形 = host 侧失败 → internal_error，值本体永不外泄）。
        const view = payswapControlSurfaceViewSchema.safeParse(outcome.view);
        if (!view.success) {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        // 聚合空集 = `not_connected`（无 durable intent 即无投影 —— 空 view 不是数据，
        // S2 唯一真话原样）；显式 intentIds 模式照答 wire（空集 = 诚实收窄结果）。
        if (intentIds === undefined && view.data.items.length === 0) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
          };
        }
        return {
          kind: "dispatched",
          body: {
            ok: true,
            seq: request.seq,
            data: { kind: "control_surface", view: view.data },
          },
        };
      }
      // P2.2 slice 3 数据路径：三码法则已判定 enabled + opted-in（not_connected 终态
      // 且状态**实读**）时，get_account_overview 咨询注入的概览 reader。数据永不
      // 绕过 opt-in 门 —— live 状态未实读（reader 缺席默认）不触。
      if (
        code === "not_connected" &&
        stateWasRead &&
        request.op === "get_account_overview" &&
        accountOverviewReader !== undefined
      ) {
        let connections: readonly PayswapConnectionStatusProjection[];
        try {
          connections = await accountOverviewReader();
        } catch {
          // 概览 reader 故障 = 未预期的 host 侧失败（§6.3，与 liveStateReader 同类）。
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        // connectionId 收窄（params 已过 per-op strict schema）：所求行不在本作用域的
        // 已连接集合 → not_connected（S2 对该所求为真；跨工作区不可证，§8.3 不越权
        // 声称）。全清单非空才答概览 —— 空清单是 S2 的唯一真话。
        const requestedConnectionId = (params.data as { connectionId?: string }).connectionId;
        const narrowed =
          requestedConnectionId === undefined
            ? connections
            : connections.filter((connection) => connection.connectionId === requestedConnectionId);
        if (narrowed.length > 0) {
          const data: PayswapAccountOverviewData = { kind: "overview", connections: narrowed };
          // ADR-P2-1 detail 半：connectionId 收窄且 detail reader 在场 → 现读 detail
          // （验证读状态机 + 能力证据 + 四类别只读数据）。抛错 → internal_error
          //（§6.3，与 reader 同类）；typed detail 联合原样入 `account`。
          // 确定性单账户消歧（2026-11-18 review §5；TL review §C 修正）：省略
          // connectionId 时只有 status "connected" 的行参与消歧 —— 恰一行 → 对它现读
          // detail（四类别同答）；零行或多行 → 无 detail（清单仍是选择面）。revoked /
          // expired 行永远保留在清单投影里（状态可见面，不因消歧被隐藏）。
          const connectedRows = connections.filter(
            (connection) => connection.status === "connected",
          );
          const detailTargetId =
            requestedConnectionId ??
            (connectedRows.length === 1 ? connectedRows[0]?.connectionId : undefined);
          if (detailTargetId !== undefined && accountDetailReader !== undefined) {
            try {
              data.account = await accountDetailReader(detailTargetId);
            } catch {
              return { kind: "refused", code: "internal_error", retryable: false };
            }
          }
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data },
          };
        }
      }
      if (
        code === "not_connected" &&
        stateWasRead &&
        request.op === "check_eligibility" &&
        intentEligibilityReader !== undefined
      ) {
        let data: PayswapIntentCheckData | null;
        try {
          // P5 wave A：context.sessionId 透传（§8 已解析 hint —— 解析-not-声明）。
          // P5 wave W：§8 解析 outcome（workspaceKey）随请求下传 —— seam 的
          // resolvedScope 构造输入。
          data = await intentEligibilityReader((params.data as { intentId: string }).intentId, {
            sessionId: request.sessionId,
            ...(request.workspaceKey !== undefined ? { workspaceKey: request.workspaceKey } : {}),
          });
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        if (data === null) {
          return {
            kind: "dispatched",
            body: { ok: true, seq: request.seq, data: payswapIntentUnknown() },
          };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      // P5 wave A：compile_intent 的数据半 —— 与 check_eligibility 同门（enabled +
      // opted-in 且状态实读）。seam 输入是已过 per-op strict schema 的解析 draft；
      // 输出三臂 union 原样入 data（compile 的 refused 永不是三码法则 —— 见
      // shared operations.ts 分界法则）。seam 缺席（缺省）不触 —— 三码拒绝是
      // 唯一真话（诚实 fail-closed；本 wave 前的拒绝行为一字不变）。
      if (
        code === "not_connected" &&
        stateWasRead &&
        request.op === "discover_routes" &&
        routeDiscovery !== undefined
      ) {
        let data: PayswapRouteDiscoveryWireData;
        const intentId = (params.data as { intentId: string }).intentId;
        const reqContext: PayswapRequestContext = {
          sessionId: request.sessionId,
          ...(request.workspaceKey !== undefined ? { workspaceKey: request.workspaceKey } : {}),
        };
        try {
          data = await routeDiscovery(intentId, reqContext);
          if (data.kind === "routes" && opportunityDiscovery !== undefined) {
            const opp = await opportunityDiscovery(intentId, reqContext);
            if (opp.kind === "opportunities") {
              data = { ...data, opportunities: opp };
            }
          }
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      if (
        code === "not_connected" &&
        stateWasRead &&
        request.op === "compile_intent" &&
        intentCompiler !== undefined
      ) {
        let data: PayswapIntentCompileData;
        try {
          data = await intentCompiler(params.data as PayswapIntentCompileParams, {
            sessionId: request.sessionId,
            ...(request.workspaceKey !== undefined ? { workspaceKey: request.workspaceKey } : {}),
          });
        } catch {
          return { kind: "refused", code: "internal_error", retryable: false };
        }
        return {
          kind: "dispatched",
          body: { ok: true, seq: request.seq, data },
        };
      }
      return {
        kind: "dispatched",
        body: { ok: true, seq: request.seq, data: payswapBusinessRefusal(code) },
      };
    },
  };
}
