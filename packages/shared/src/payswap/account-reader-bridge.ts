/**
 * PaySwap P2.2 —— 账户 reader 桥法则（ADR-P2-2 Decision 3：desktop main 持有账户
 * 运行时，host 进程〔utilityProcess〕里 broker 的两个 reader 面经类型化跨进程桥
 * 触达同一实例）。P5 wave A 起，intent 编译/裁决两面（compile /
 * check_eligibility）以同一法则与同一条桥跨进程触达 desktop main 的 intent
 * 运行时（同源不另立：无第二桥、无第二法则）。
 *
 * 通道形态：app 私有 MessagePort（main↔utilityProcess，spawn 时转移 —— 非网络面，
 * 无签名层；进程边界即信任边界，与 bridge-client 的 UDS 签名信封不同源也不同责）。
 * 本模块是**两端共享的单一法则实现**（stub 与 server 各自的漂移即违约 —— 与
 * envelope/replay 的唯一实现纪律同款）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **消息闭集**（strict zod）：request 恰四 op（overview/detail + P5 wave A 的
 *    compile_intent/check_intent_eligibility）；response 恰 `ok:true`（value 经
 *    per-op 法则 schema 校验）或 `ok:false`（恰 `reader_error` —— 服务端 face
 *    抛出或产出畸形值；message 操作员可读、零凭据材料）。intent 请求携带
 *    `sessionId`（§8 已解析 hint 的透传 —— 与 dispatch 的
 *    `PayswapRequestContext` 同一纪律：解析-not-声明，桥不改写不裁决）。
 * 2. **typed refusal 作数据透传**：detail 联合（detail/expired/revoked/refused）
 *    与投影行是**值**—— 桥不吞、不改、不改写语义（ADR-P2-1 的 refusal 值语义
 *    原样跨进程；broker dispatch 的三码法则照常先于 reader）。intent 响应的
 *    clarification/refused（intent 拒绝闭集）/intent_unknown 同为**值** —— 桥
 *    不吞 intent 语义（compile/check 的拒绝永不是 reader_error）。
 * 3. **桥失败 = reader throw**：stub 的一切失败（`timeout` / `port_closed` /
 *    `malformed_response` / `reader_error` 中继）以 `PayswapReaderBridgeError`
 *    抛出 —— broker dispatch §7.3 把 throwing reader 归 internal_error
 *    （liveStateReader 同款类）。**桥缺席 = reader 缺席**（fail-closed 缺省：
 *    概览不答数据）与桥故障在法则层有别，桥不模糊这个区别。
 * 4. **服务端 fail-closed 校验**：face 产出经 per-op schema 校验后才可上端口
 *    （畸形值 → `reader_error` 响应，畸形值本体永不外发）；畸形请求静默忽略
 *    （不答、不抛 —— 非请求消息不产生任何面）。服务端 intent face 缺席（未
 *    接线）对已过形状校验的 intent 请求答 `reader_error`（"intent face not
 *    wired"）—— 桥在活而 op 未接线是**配置事实**，不是缺席语义：静默忽略会让
 *    stub 挂到 timeout，把配置缺口伪装成时限故障 —— 不诚实，禁止。
 * 5. **服务端串行**：请求按到达序逐个处理（响应序 = 请求序；相关性由 callId
 *    承载 —— 单写者纪律的桥级落地）。stub 侧允许多呼叫并发（pending map）。
 * 6. **每呼叫有界时限**（缺省 15 s）：到期未答 = `timeout` 抛出（挂起清理）。
 *    `dispose()` = 端口终结：全部挂起以 `port_closed` 拒绝；后续呼叫立即拒绝。
 * 7. **IO 全注入**：port（结构面 —— post + subscribe）、callId 铸造、时限全部
 *    可注入；法则级测试无 Electron、无真实 MessagePort。
 *
 * ADR-P2-2 Addendum B 的传输形态（本模块同时是传输法则的单一事实源）：
 * - 第 1 跳 main ↔ 窗口 host：spawn 时 `MessageChannelMain` 转移（main 侧 serve
 *   端口适配 + host 侧中继端口适配 —— 两端适配都只做结构面映射，零语义）。
 * - 第 2 跳 窗口 host ↔ agent：既有 stdio 协议（NDJSON 帧）上的透明中继 —— 桥
 *   消息作为**不透明载荷**装在通知帧（`PAYSWAP_READER_BRIDGE_NOTIFICATION_METHOD`）
 *   的 params 里双向转发；中继**不校验、不改写、不解释语义**（zod 校验只住真正
 *   的两端 —— 本模块的 stub 与 server；「两端共享单一实现」纪律不因中继而稀释）。
 *   中继唯一的读取面是 callId（路由键 —— `readPayswapReaderBridgeCallId`，恰一
 *   字段，不作任何合法性裁决）。
 * - 缺席判据：spawn env 标记 `ZCODE_PAYSWAP_READER_BRIDGE`（`ZCODE_PAYSWAP_READER_BRIDGE_ENV`）
 *   是窗口 host 对中继在活的 spawn 时快照断言 —— 标记缺席（headless CLI / 桥未建）
 *   = reader 缺席 = fail-closed 缺省；标记在活后的中继故障 = 桥法则 3 的 throw 语义。
 *
 * P8 wave A2（shared CONTRACT「P8 wave A2」）：`workspace_overview` op 以同一法则与同一条桥
 * 触达 desktop main 的统一工作区概览 face —— 它是**首个携带 host 解析 scope 的账户读
 * 面**（resolved-not-asserted：desktop main 没有会话 oracle，scope 由 agent host 解析后
 * 跨桥；桥不改写不裁决）；值法则 = `payswapWorkspaceOverviewSchema`（wave A wire 逐字）。
 *
 * P8 §6（handoff TL 设计 —— New Task 写管线）：`submit_provider_write` 是本桥的**唯一写
 * 面**（读操作留在既有读 op；写操作恰一个 op + 恰一个服务端 face —— 「服务端永不接受
 * 第二个写面」的闭集实现）：请求 deep 校验 = P8 请求契约本体（`payswapOperationRequestSchema`
 * —— closed strict；无 raw endpoint 参数、无凭据），响应值法则 = `payswapWriteOutcomeValueSchema`
 * （shared write-outcome.ts 五臂）。写面可选：缺席时对已过形状校验的写请求答诚实
 * `reader_error`（法则 4 同款 —— 配置事实，不伪装 timeout）。桥不裁决写路径的任何业务门
 * （三码/审批/规划）—— 它们住 dispatch 与 desktop host 链；桥只做形状校验与值透传。
 */

import { z } from "zod";
import {
  payswapConnectionStatusProjectionSchema,
  type PayswapConnectionStatusProjection,
} from "./account-connection.js";
import {
  payswapAccountOverviewDetailSchema,
  type PayswapAccountOverviewDetail,
} from "./account-data.js";
import { payswapEligibilityAnswerSchema } from "./eligibility-answer.js";
import { payswapEligibilityQuerySchema } from "./eligibility-query.js";
import { PAYSWAP_INTENT_REFUSAL_CODES } from "./intent-codes.js";
import {
  payswapOpportunityDiscoverySchema,
  type PayswapOpportunityDiscoveryWireData,
} from "./opportunity.js";
import {
  payswapIntentCompileParamsSchema,
  type PayswapIntentCheckData,
  type PayswapIntentCompileData,
  type PayswapIntentCompileParams,
  type PayswapIntentUnknownData,
  type PayswapRouteDiscoveryWireData,
} from "./operations.js";
import {
  payswapWorkspaceConnectionIdsSchema,
  payswapWorkspaceOverviewSchema,
  type PayswapWorkspaceOverviewWire,
} from "./workspace-overview.js";
import {
  payswapControlSurfaceAssembleResultSchema,
  payswapControlSurfaceParamsSchema,
  type PayswapControlSurfaceAssembleResultWire,
} from "./control-surface.js";
import { payswapOperationRequestSchema, type PayswapOperationRequest } from "./operation-contract.js";
import { payswapWriteOutcomeValueSchema, type PayswapWriteOutcomeWire } from "./write-outcome.js";

// ---------------------------------------------------------------------------
// 消息闭集（法则 1）
// ---------------------------------------------------------------------------

export const PAYSWAP_READER_BRIDGE_REQUEST_KIND = "payswap-account-reader-request";
const PAYSWAP_READER_BRIDGE_RESPONSE_KIND = "payswap-account-reader-response";

const callIdSchema = z.string().min(1);
const opSchema = z.enum([
  "overview",
  "detail",
  "compile_intent",
  "check_intent_eligibility",
  "discover_routes",
  "discover_opportunities",
  "workspace_overview",
  // P8 wave I-b-1：控制面读缝 op（additive 版本化臂 —— workspace_overview 同款）。
  "control_surface",
  "submit_provider_write",
]);
const sessionIdSchema = z.string().min(1);

/**
 * P5 wave W —— resolved scope 跨桥（shared CONTRACT「P5 wave F」法则 A 的落地）：
 * §8.1 权威会话 oracle 住 agent host，desktop main 没有会话 oracle —— 解析在
 * agent host 侧发生、**结果跨桥**。三个意图桥请求必须携带 host 解析出的
 * `resolvedScope {principalId, workspaceKey}`（agent host 的 seam 绑定处构造：
 * §8 已解析 workspace outcome + host 铸造的本地主体；模型陈述永不是 principal）。
 * desktop 的 intent runtime 以该已解析 scope 为 principal 来源 —— 永不从
 * sessionId hint 猜 principal（absence is not disclosure）。
 */
export const payswapResolvedIntentScopeSchema = z
  .object({
    principalId: z.string().min(1),
    workspaceKey: z.string().min(1),
  })
  .strict();
export type PayswapResolvedIntentScope = z.infer<typeof payswapResolvedIntentScopeSchema>;

export type PayswapReaderBridgeRequest =
  | {
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "overview";
    }
  | {
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "detail";
      readonly connectionId: string;
    }
  | {
      /** P5 wave A：compile 请求 —— sessionId 是 §8 已解析 hint 的透传（法则 1）。 */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "compile_intent";
      readonly sessionId: string;
      /** P5 wave W：host 解析出的 scope 跨桥（wave F 法则 A —— desktop 永不猜 principal）。 */
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly draft: PayswapIntentCompileParams;
    }
  | {
      /** P5 wave A：intent 裁决请求 —— 同上（sessionId hint 透传，桥不裁决）。 */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "check_intent_eligibility";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly intentId: string;
    }
  | {
      /** P5 wave E：route 发现请求 —— 同上（sessionId hint 透传，桥不裁决）。 */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "discover_routes";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly intentId: string;
    }
  | {
      /**
       * P6 wave O/O2：multi-intent 机会发现请求 —— 同上（sessionId hint 透传，
       * 桥不裁决）。机会恒 `executable: false`（P6 只发现与评估，不执行）。
       */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "discover_opportunities";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly intentId: string;
    }
  | {
      /**
       * P8 wave A2：统一工作区概览请求 —— sessionId hint 透传 + host 解析 scope 跨桥
       * （桥不裁决）；`connectionIds` 缺席 = 聚合模式（全部连接），在场 = 显式模式
       * （法则单一事实源 `payswapWorkspaceConnectionIdsSchema`）。
       */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "workspace_overview";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly connectionIds?: readonly string[];
    }
  | {
      /** P8 wave I-b-1：控制面读缝请求 —— 法则全文住 control-surface.ts「P8 wave I-b-1」。 */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "control_surface";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly intentIds?: readonly string[];
    }
  | {
      /**
       * P8 §6（New Task 写管线）：provider 写请求 —— 本桥的**唯一写面**。`request`
       * 深校验 = P8 请求契约本体（closed strict —— dispatch 已先过同一 schema，
       * 生产通路永不见此分支）；写路径的业务门（三码/审批/规划/租约）住 dispatch
       * 与 desktop host 链，桥零裁决。
       */
      readonly kind: typeof PAYSWAP_READER_BRIDGE_REQUEST_KIND;
      readonly callId: string;
      readonly op: "submit_provider_write";
      readonly sessionId: string;
      readonly resolvedScope: PayswapResolvedIntentScope;
      readonly request: PayswapOperationRequest;
    };

/** 响应信封携带的 op 闭集（与请求 op 同集 —— 中继不读，两端各校）。 */
type PayswapReaderBridgeOp =
  | "overview"
  | "detail"
  | "compile_intent"
  | "check_intent_eligibility"
  | "discover_routes"
  | "discover_opportunities"
  | "workspace_overview"
  | "control_surface"
  | "submit_provider_write";

export type PayswapReaderBridgeResponse =
  | {
      readonly kind: typeof PAYSWAP_READER_BRIDGE_RESPONSE_KIND;
      readonly callId: string;
      readonly op: PayswapReaderBridgeOp;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly kind: typeof PAYSWAP_READER_BRIDGE_RESPONSE_KIND;
      readonly callId: string;
      readonly op: PayswapReaderBridgeOp;
      readonly ok: false;
      readonly code: "reader_error";
      readonly message: string;
    };

export type PayswapReaderBridgeMessage = PayswapReaderBridgeRequest | PayswapReaderBridgeResponse;

/**
 * Addendum B 第 2 跳的 stdio 载波方法：桥消息作为不透明载荷装在通知帧的 params 里
 * 双向转发（agent→host = 桥请求；host→agent = 桥响应）。窗口 host 中继与 agent 侧
 * 适配器都只认这个方法名，不触碰 params 语义。
 */
export const PAYSWAP_READER_BRIDGE_NOTIFICATION_METHOD = "payswap/accountReaderBridge";

/**
 * spawn env 可用性标记（Addendum B 缺席判据）：窗口 host 在中继 main 端口在活时
 * 把 `ZCODE_PAYSWAP_READER_BRIDGE=1` 注入 agent spawn env（spawn 时快照）。agent
 * 侧见到标记才构造 stdio 适配器 + stub；标记缺席 = reader 缺席 = fail-closed 缺省
 * （headless CLI 拓扑不变）。标记在活后的中继/端口故障 = 桥法则 3 的 throw 语义，
 * 与缺席有别。
 */
export const ZCODE_PAYSWAP_READER_BRIDGE_ENV = "ZCODE_PAYSWAP_READER_BRIDGE";

/**
 * 中继路由读（Addendum B：中继不是端 —— 本函数是中继唯一的读取面）：恰读
 * `callId` 字段作路由键，非空字符串才返回，其余一律 null。**不作任何合法性裁决**
 * （zod 校验只住真正的两端）；callId 缺席的帧对中继不可路由但仍被透明转发/由端
 * 法则静默忽略。
 */
export function readPayswapReaderBridgeCallId(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null;
  const callId = (message as { callId?: unknown }).callId;
  return typeof callId === "string" && callId.length > 0 ? callId : null;
}

/** 请求 strict 校验器（法则 1：畸形请求在服务端静默忽略的判定面）。 */
export const payswapReaderBridgeRequestSchema = z.discriminatedUnion("op", [
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("overview"),
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("detail"),
      connectionId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("compile_intent"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      // draft 深校验 = per-op 法则 schema 直接内嵌（§6.1 单一事实源复用，永不复制）；
      // 违例 → 请求非法 → 服务端静默忽略（法则 4 同款 —— dispatch 已先过同一 schema，
      // 生产通路永不见此分支）。
      draft: payswapIntentCompileParamsSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("check_intent_eligibility"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      intentId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("discover_routes"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      intentId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("discover_opportunities"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      intentId: z.string().min(1),
    })
    .strict(),
  // P8 wave A2：ids 法则单一事实源内嵌（dispatch 已先过同一 schema；违例 = 请求非法 →
  // 服务端静默忽略 —— 法则 4 同款，生产通路永不见此分支）。
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("workspace_overview"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      connectionIds: payswapWorkspaceConnectionIdsSchema.optional(),
    })
    .strict(),
  // P8 wave I-b-1：intentIds 法则单一事实源内嵌（违例 → 静默忽略，法则 4 同款）。
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("control_surface"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      intentIds: payswapControlSurfaceParamsSchema.shape.intentIds,
    })
    .strict(),
  // P8 §6：写请求 —— request 深校验 = P8 请求契约本体（单一事实源内嵌，永不复制）。
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_REQUEST_KIND),
      callId: callIdSchema,
      op: z.literal("submit_provider_write"),
      sessionId: sessionIdSchema,
      resolvedScope: payswapResolvedIntentScopeSchema,
      request: payswapOperationRequestSchema,
    })
    .strict(),
]);

/**
 * 响应信封 strict 校验器（法则 1）。`value` 在信封层是 `unknown` —— **值的校验是
 * per-op 的第二层**（两端各校一次：服务端法则 4 上端口前、stub 收到后），畸形值
 * 在 stub 侧落 `malformed_response`（信封合法 + 值不合法 ≠ 非响应消息）。
 */
export const payswapReaderBridgeResponseEnvelopeSchema = z.discriminatedUnion("ok", [
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_RESPONSE_KIND),
      callId: callIdSchema,
      op: opSchema,
      ok: z.literal(true),
      value: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal(PAYSWAP_READER_BRIDGE_RESPONSE_KIND),
      callId: callIdSchema,
      op: opSchema,
      ok: z.literal(false),
      code: z.literal("reader_error"),
      message: z.string().min(1),
    })
    .strict(),
]);

/** per-op 值法则（投影行清单 / detail 联合 —— 叶子 schema 全部单一事实源复用）。 */
export const payswapReaderBridgeOverviewValueSchema = z.array(
  payswapConnectionStatusProjectionSchema,
);
export const payswapReaderBridgeDetailValueSchema = payswapAccountOverviewDetailSchema;

// ---------------------------------------------------------------------------
// P5 wave A —— intent 值法则（叶子 schema 单一事实源复用；形状的 TS 单一事实源是
// shared operations.ts 的接口 —— 本节只是传输校验层，永不改写语义）
// ---------------------------------------------------------------------------

const clarificationRequestsValueSchema = z.array(
  z.object({ field: z.string().min(1), reason: z.string().min(1) }).strict(),
);

const intentRefusalValueSchema = z
  .object({
    code: z.enum(PAYSWAP_INTENT_REFUSAL_CODES),
    message: z.string().min(1),
  })
  .strict();

const intentCompiledSummaryValueSchema = z
  .object({
    kind: z.string().min(1),
    amount: z.object({ value: z.string().min(1), currency: z.string().min(3).max(3) }).strict(),
    purpose: z.string().min(1),
    operation: z.string().min(1),
    recipientId: z.string().min(1),
    sender: z.object({ providerId: z.string().min(1), connectionId: z.string().min(1) }).strict(),
    rail: z.string().min(1).optional(),
    deadline: z.string().min(1).optional(),
    maxTotalCost: z
      .object({ value: z.string().min(1), currency: z.string().min(3).max(3) })
      .strict()
      .optional(),
  })
  .strict();

/** compile 响应值法则（三臂 union —— 与 dispatch seam 输出同形，法则 2 透传）。 */
export const payswapReaderBridgeIntentCompileValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("compiled"),
      intentId: z.string().min(1),
      summary: intentCompiledSummaryValueSchema,
      eligibilityQuery: payswapEligibilityQuerySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("clarification"),
      requests: clarificationRequestsValueSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.union([
        intentRefusalValueSchema,
        z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
      ]),
    })
    .strict(),
]);

/** check_eligibility 响应值法则（含 intent_unknown 拒绝值 —— 法则 2 透传）。 */
export const payswapReaderBridgeIntentCheckValueSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("eligibility"),
      answer: payswapEligibilityAnswerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("clarification"),
      requests: clarificationRequestsValueSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
    })
    .strict(),
]);

/**
 * P6 wave O/O2 —— discover_opportunities 响应值法则（叶子 schema 单一事实源复用
 * = shared opportunity.ts 的 `payswapOpportunityDiscoverySchema`；refused 臂 =
 * intent_unknown —— 与 route 面同款透传）。
 */
export const payswapReaderBridgeOpportunityValueSchema = z.discriminatedUnion("kind", [
  payswapOpportunityDiscoverySchema,
  z
    .object({
      kind: z.literal("refused"),
      refusal: z.object({ code: z.literal("intent_unknown"), message: z.string().min(1) }).strict(),
    })
    .strict(),
]);

// ---------------------------------------------------------------------------
// 端口结构面（法则 7：IO 全注入 —— Electron MessagePortMain / MessagePort 由装配
// 侧适配；法则与测试零 Electron 依赖）
// ---------------------------------------------------------------------------

export interface PayswapReaderBridgePort {
  /** 发送一条桥消息（纯 JSON 对象 —— 结构化克隆安全）。 */
  post(message: PayswapReaderBridgeMessage): void;
  /** 订阅入站消息；返回退订函数。 */
  subscribe(listener: (message: unknown) => void): () => void;
}

// ---------------------------------------------------------------------------
// stub 失败闭集（法则 3：一切失败 = throw）
// ---------------------------------------------------------------------------

export type PayswapReaderBridgeErrorCode =
  | "reader_error" // 服务端 face 抛出/畸形值（ok:false 中继）
  | "timeout" // 每呼叫有界时限到期（法则 6）
  | "port_closed" // 端口终结（dispose 后的挂起与新呼叫）
  | "malformed_response"; // 信封合法但值不过 per-op 法则（防御纵深）

export class PayswapReaderBridgeError extends Error {
  constructor(
    readonly code: PayswapReaderBridgeErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = "PayswapReaderBridgeError";
  }
}

/** 每呼叫有界时限缺省（ms）—— overview 面：单次 listConnections 投影（无 provider
 * 读）+ 余量。 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS = 15_000;

/** detail 面的缩放缺省（ms）—— 覆盖 getOverviewData 的文档化顺序最坏情形：
 * 验证读（≤10 s adapter 时限）+ 四类别读（各 ≤10 s，顺序执行）+ 余量。
 * 15 s 的全-op 预算在该最坏情形下算术上不成立（5 × 10 s = 50 s），会误杀
 * 慢而合法的 detail 流（迟到响应被丢弃，调用方只见 timeout）。显式
 * timeoutMs 覆盖仍对全部 op 全局生效。 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS = 60_000;

/**
 * intent 面的缩放缺省（ms；P5 wave W+ 缺陷 5）—— wave A 的 15 s 预算以「intent
 * 两面是本地注册表/证据内存裁决（无 provider IO）」为前提；wave F 起 compile/
 * check/discover 的 sender 证据解析 = **验证读 + 四类别读**（顺序，各 ≤10 s ——
 * 与 detail 面同一最坏情形），discover 更是逐腿现取。15 s 预算把慢而合法的
 * intent 流误杀成 timeout（迟到响应被丢弃 → dispatch internal_error —— 2026-12-01
 * live journey 实测）。60 s 与 detail 面同一文档化最坏情形；显式 timeoutMs 覆盖
 * 仍对全部 op 全局生效。
 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_INTENT_TIMEOUT_MS = 60_000;

/**
 * workspace 面的缩放缺省（ms；P8 wave A2）—— 该面逐连接顺序读（每连接 = detail 面的
 * 文档化最坏情形 60 s），没有单一的算术上界可覆盖任意连接数；取有界的 5 分钟：覆盖
 * 5 条连接的最坏情形或远多于此的正常时延。更慢的聚合以诚实 `timeout` 收场（只读、
 * 幂等 —— 调用方可经显式 `connectionIds` 收窄重读），永不挂死。
 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS = 300_000;

/** control surface 面的缩放缺省（ms；P8 wave I-b 桥时限 —— 纯本地 durable 读；调整需实测记录）。 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_CONTROL_SURFACE_TIMEOUT_MS = 60_000;

/**
 * 写面的缩放缺省（ms；P8 §6）—— 该面 = 规划/绑定（本地 durable 读，毫秒级）+ provider
 * 提交（adapter 时限 ≤20 s 量级）+ 权威读回（逐腿 ≤20 s）+ 对账（本地追加）。有界的
 * 5 分钟：覆盖多腿提交+读回的最坏情形或远多于此的正常时延。更慢的写以诚实 `timeout`
 * 收场（提交侧幂等键在册 —— 调用方读回重问，绝不重提交），永不挂死。
 */
export const PAYSWAP_READER_BRIDGE_DEFAULT_WRITE_TIMEOUT_MS = 300_000;

export function payswapReaderBridgeValueSchemaFor(op: PayswapReaderBridgeRequest["op"]): z.ZodType {
  switch (op) {
    case "overview":
      return payswapReaderBridgeOverviewValueSchema;
    case "detail":
      return payswapReaderBridgeDetailValueSchema;
    case "compile_intent":
      return payswapReaderBridgeIntentCompileValueSchema;
    case "check_intent_eligibility":
      return payswapReaderBridgeIntentCheckValueSchema;
    case "discover_routes":
      return z.object({}).passthrough();
    case "discover_opportunities":
      return payswapReaderBridgeOpportunityValueSchema;
    case "workspace_overview":
      // P8 wave A2：值法则 = wave A wire（两端口各校一次 —— 法则 4 + stub 再校）。
      return payswapWorkspaceOverviewSchema;
    case "control_surface":
      return payswapControlSurfaceAssembleResultSchema;
    case "submit_provider_write":
      // P8 §6：值法则 = 写结局五臂（dispatch 数据半与 desktop host 链同一份）。
      return payswapWriteOutcomeValueSchema;
  }
}

// ---------------------------------------------------------------------------
// server（desktop main 侧：账户运行时绑定面 + P5 wave A 的 intent 运行时绑定面
// 的桥服务端 —— ADR-P2-2 Decision 1）
// ---------------------------------------------------------------------------

export interface PayswapReaderBridgeServerOptions {
  port: PayswapReaderBridgePort;
  /** 概览 face（生产装配 = 账户运行时绑定面）。 */
  accountOverviewReader(): Promise<PayswapConnectionStatusProjection[]>;
  /** detail face（生产装配 = 账户运行时绑定面）。 */
  accountDetailReader(connectionId: string): Promise<PayswapAccountOverviewDetail>;
  /**
   * P5 wave A：compile face（生产装配 = intent 运行时绑定面 —— A2 接线）。
   * 可选：缺席时对已过形状校验的 compile 请求答 `reader_error`（法则 4 ——
   * 配置事实诚实可见，不伪装成 timeout）。P5 wave W：context 携带跨桥的
   * host-resolved scope（wave F 法则 A —— desktop runtime 的 principal 来源）。
   */
  intentCompiler?(
    draft: PayswapIntentCompileParams,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapIntentCompileData>;
  /**
   * P5 wave A：intent 裁决 face（同上 —— A2 接线；缺席语义同上）。
   */
  intentEligibilityReader?(
    intentId: string,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapIntentCheckData | PayswapIntentUnknownData>;
  routeDiscovery?(
    intentId: string,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapRouteDiscoveryWireData>;
  /**
   * P6 wave O/O2：multi-intent 机会发现 face（生产装配 = intent 运行时绑定面；
   * 缺席语义同上 —— 诚实 reader_error）。机会恒 `executable: false`。
   */
  intentOpportunityReader?(
    intentId: string,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapOpportunityDiscoveryWireData>;
  /**
   * P8 wave A2：统一工作区概览 face（生产装配 = desktop main 把 wave A 读面绑到受监督
   * 账户运行时；缺席语义同上 —— 诚实 reader_error）。context 携带跨桥的 host 解析
   * scope —— face 自己做属主门（desktop-payswap CONTRACT 法则 8）；`connectionIds`
   * 缺席 = 聚合模式。值过 wave A wire schema 后才上端口（法则 4）。
   */
  workspaceOverviewReader?(
    input: { connectionIds?: readonly string[] },
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapWorkspaceOverviewWire>;
  /** P8 wave I-b-1：控制面 face —— 属主门原样 + refused 臂原值上网（法则全文住 control-surface.ts）。 */
  controlSurfaceReader?(
    input: { intentIds?: readonly string[] },
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapControlSurfaceAssembleResultWire>;
  /**
   * P8 §6（New Task 写管线）：provider 写 face —— 本桥的**唯一写面**（服务端永不接受
   * 第二个写面：请求 op 闭集恰一个写 op，本 options 恰一个写方法 —— 二者 1:1）。缺席
   * 语义同其它可选 face：诚实 `reader_error`（配置事实，法则 4）。context 携带跨桥的
   * host 解析 scope（desktop host 链的 principal/workspace 来源 —— 解析-not-声明）。
   */
  submitProviderWrite?(
    request: PayswapOperationRequest,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapWriteOutcomeWire>;
}

export interface PayswapReaderBridgeServer {
  /** 停止服务（退订；在途请求完成但不再受理新请求）。 */
  stop(): void;
}

export function servePayswapReaderBridge(
  options: PayswapReaderBridgeServerOptions,
): PayswapReaderBridgeServer {
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  const unsubscribe = options.port.subscribe((message) => {
    const request = payswapReaderBridgeRequestSchema.safeParse(message);
    if (!request.success) return; // 法则 4：畸形/非请求消息静默忽略
    const parsed = request.data;
    // 法则 5：串行队列（响应序 = 请求序）；post 失败不摧毁队列。
    queue = queue
      .then(async () => {
        if (stopped) return;
        let response: PayswapReaderBridgeResponse;
        try {
          let value: unknown;
          if (parsed.op === "overview") {
            value = await options.accountOverviewReader();
          } else if (parsed.op === "detail") {
            value = await options.accountDetailReader(parsed.connectionId);
          } else if (parsed.op === "compile_intent") {
            if (options.intentCompiler === undefined) {
              // 法则 4：intent face 未接线是配置事实 —— 诚实 reader_error，不静默
              // 挂起（伪装 timeout 禁止）。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "intent compile face is not wired on this bridge server",
              });
              return;
            }
            value = await options.intentCompiler(parsed.draft, {
              sessionId: parsed.sessionId,
              resolvedScope: parsed.resolvedScope,
            });
          } else if (parsed.op === "check_intent_eligibility") {
            if (options.intentEligibilityReader === undefined) {
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "intent eligibility face is not wired on this bridge server",
              });
              return;
            }
            value = await options.intentEligibilityReader(parsed.intentId, {
              sessionId: parsed.sessionId,
              resolvedScope: parsed.resolvedScope,
            });
          } else if (parsed.op === "discover_routes") {
            if (options.routeDiscovery === undefined) {
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "route discovery face is not wired on this bridge server",
              });
              return;
            }
            value = await options.routeDiscovery(parsed.intentId, {
              sessionId: parsed.sessionId,
              resolvedScope: parsed.resolvedScope,
            });
          } else if (parsed.op === "workspace_overview") {
            if (options.workspaceOverviewReader === undefined) {
              // 法则 4 同款：workspace face 未接线是配置事实 —— 诚实 reader_error。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "workspace overview face is not wired on this bridge server",
              });
              return;
            }
            value = await options.workspaceOverviewReader(
              parsed.connectionIds === undefined ? {} : { connectionIds: parsed.connectionIds },
              {
                sessionId: parsed.sessionId,
                resolvedScope: parsed.resolvedScope,
              },
            );
          } else if (parsed.op === "control_surface") {
            if (options.controlSurfaceReader === undefined) {
              // 法则 4 同款：face 未接线是配置事实 —— 诚实 reader_error。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "control surface face is not wired on this bridge server",
              });
              return;
            }
            // P8 wave I-b-1：refused 臂 = assemble 结果原值上网（typed 权威答案）。
            value = await options.controlSurfaceReader(
              parsed.intentIds === undefined ? {} : { intentIds: parsed.intentIds },
              { sessionId: parsed.sessionId, resolvedScope: parsed.resolvedScope },
            );
          } else if (parsed.op === "submit_provider_write") {
            if (options.submitProviderWrite === undefined) {
              // P8 §6：写 face 未接线是配置事实 —— 诚实 reader_error（法则 4 同款；
              // 不伪装 timeout，让配置缺口操作员可见）。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "provider write face is not wired on this bridge server",
              });
              return;
            }
            value = await options.submitProviderWrite(parsed.request, {
              sessionId: parsed.sessionId,
              resolvedScope: parsed.resolvedScope,
            });
          } else {
            if (options.intentOpportunityReader === undefined) {
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "intent opportunity face is not wired on this bridge server",
              });
              return;
            }
            value = await options.intentOpportunityReader(parsed.intentId, {
              sessionId: parsed.sessionId,
              resolvedScope: parsed.resolvedScope,
            });
          }
          const valueSchema = payswapReaderBridgeValueSchemaFor(parsed.op);
          const validated = valueSchema.safeParse(value);
          if (!validated.success) {
            response = {
              kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
              callId: parsed.callId,
              op: parsed.op,
              ok: false,
              code: "reader_error",
              message: "reader produced a value that failed the per-op law schema",
            };
          } else {
            response = {
              kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
              callId: parsed.callId,
              op: parsed.op,
              ok: true,
              value: validated.data,
            };
          }
        } catch (error) {
          response = {
            kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
            callId: parsed.callId,
            op: parsed.op,
            ok: false,
            code: "reader_error",
            message: error instanceof Error ? error.message : String(error),
          };
        }
        options.port.post(response);
      })
      .catch(() => undefined);
  });

  return {
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}
