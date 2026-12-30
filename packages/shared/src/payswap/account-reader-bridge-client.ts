/**
 * PaySwap reader 桥 stub 半（P2.2 ADR-P2-2 Decision 3 / P5 wave A / P6 wave W2；
 * 从 account-reader-bridge.ts 抽出以严守 architecture-policy maxFileLines ≤ 800；
 * 法则全文住 account-reader-bridge.ts —— 本文件只是 stub 实现切片）。
 */

import { randomUUID } from "node:crypto";
import type { PayswapConnectionStatusProjection } from "./account-connection.js";
import type { PayswapAccountOverviewDetail } from "./account-data.js";
import type { PayswapOpportunityDiscoveryWireData } from "./opportunity.js";
import type { PayswapWorkspaceOverviewWire } from "./workspace-overview.js";
import type { PayswapControlSurfaceAssembleResultWire } from "./control-surface.js";
import type { PayswapSubmitProviderWriteParams } from "./operation-contract.js";
import type { PayswapWriteOutcomeWire } from "./write-outcome.js";
import type { PayswapAdapterLookupInput, PayswapAdapterLookupValue } from "./adapter-read.js";
import type {
  PayswapIntentCheckData,
  PayswapIntentCompileData,
  PayswapIntentCompileParams,
  PayswapIntentUnknownData,
  PayswapRouteDiscoveryWireData,
} from "./operations.js";
import {
  PAYSWAP_READER_BRIDGE_DEFAULT_ADAPTER_LOOKUP_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_CONTROL_SURFACE_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_INTENT_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_DEFAULT_WRITE_TIMEOUT_MS,
  PAYSWAP_READER_BRIDGE_REQUEST_KIND,
  PayswapReaderBridgeError,
  payswapReaderBridgeResponseEnvelopeSchema,
  payswapReaderBridgeValueSchemaFor,
  type PayswapReaderBridgePort,
  type PayswapReaderBridgeRequest,
  type PayswapResolvedIntentScope,
} from "./account-reader-bridge.js";

export interface PayswapReaderBridgeClientOptions {
  port: PayswapReaderBridgePort;
  /** 每呼叫时限（ms；缺省按 op 缩放 —— overview/intent =
   * PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS，detail =
   * PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS；显式设置对全部 op 全局覆盖）。 */
  timeoutMs?: number;
  /** callId 铸造（缺省 randomUUID；测试注入）。 */
  mintCallId?: () => string;
}

export interface PayswapReaderBridgeClient {
  /** broker 概览 reader 面（listConnections 的桥形态）。 */
  accountOverviewReader(): Promise<PayswapConnectionStatusProjection[]>;
  /** broker detail reader 面（getOverviewData 的桥形态）。 */
  accountDetailReader(connectionId: string): Promise<PayswapAccountOverviewDetail>;
  /** P5 wave A：compile seam 的桥形态（draft + sessionId hint 透传 + wave W 的 host-resolved scope）。 */
  compileIntent(
    draft: PayswapIntentCompileParams,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapIntentCompileData>;
  /** P5 wave A：intent-eligibility seam 的桥形态（intentId + sessionId hint + host-resolved scope）。 */
  checkIntentEligibility(
    intentId: string,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapIntentCheckData | PayswapIntentUnknownData>;
  discoverRoutes(
    intentId: string,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapRouteDiscoveryWireData>;
  /**
   * P6 wave O/O2：multi-intent 机会发现的桥形态（intentId + sessionId hint +
   * host-resolved scope）。机会恒 `executable: false`。
   */
  discoverOpportunities(
    intentId: string,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapOpportunityDiscoveryWireData>;
  /**
   * P8 wave A2：统一工作区概览的桥形态（sessionId hint + host-resolved scope；
   * `connectionIds` 缺席 = 聚合模式）。值过 wave A wire schema（再校一次）。
   */
  workspaceOverview(
    connectionIds: readonly string[] | undefined,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapWorkspaceOverviewWire>;
  /**
   * P8 wave I-b-1：统一资金移动控制面的桥形态（sessionId hint + host-resolved
   * scope；`intentIds` 缺席 = 聚合模式）。值过 assemble-result wire schema（再校
   * 一次）—— ok/refused 都是 typed 值（门拒绝/溢出/输入无效永不 reader_error）。
   */
  controlSurface(input: {
    sessionId: string;
    resolvedScope: PayswapResolvedIntentScope;
    intentIds?: readonly string[];
  }): Promise<PayswapControlSurfaceAssembleResultWire>;
  /**
   * P8 §6（New Task 写管线）：provider 写面的桥形态 —— 本桥 stub 的**唯一写方法**（与
   * 服务端恰一写 face 1:1）。request 原样过契约 schema（两端各校一次）；值过写结局
   * 五臂 schema（再校一次）。
   */
  submitProviderWrite(
    request: PayswapSubmitProviderWriteParams,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapWriteOutcomeWire>;
  /**
   * J-FIX-19（handoff §1）：request_authorization 的桥形态 —— host 派生 direct 决策
   * 并发卡（D12.6 生产发卡路径）；wire 零凭据（proposal_issued 三面 / typed refused）。
   */
  requestAuthorization(
    intentId: string,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
    originalPaymentReference?: string,
  ): Promise<unknown>;
  /** J-FIX-19：get_execution_status 的桥形态 —— durable 证据投影（read-only 恰一）。 */
  getExecutionStatus(
    params: import("./operations.js").PayswapExecutionStatusParams,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<unknown>;
  /**
   * P8.3：经已安装 adapter 按引用查一笔支付的桥形态（sessionId hint + host-resolved scope；
   * `connectionId` 缺席 = 该 provider 唯一的已连接账户）。值过查支付 wire schema
   *（再校一次）—— read / refused 都是 typed 值（reader 的拒绝永不 reader_error）。
   */
  adapterLookup(
    input: PayswapAdapterLookupInput,
    sessionId: string,
    resolvedScope: PayswapResolvedIntentScope,
  ): Promise<PayswapAdapterLookupValue>;
  /** 端口终结：全部挂起 port_closed、退订、后续呼叫立即拒绝。 */
  dispose(): void;
}

interface PendingCall {
  readonly op: PayswapReaderBridgeRequest["op"];
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: never) => void;
  readonly reject: (error: PayswapReaderBridgeError) => void;
}

export function createPayswapReaderBridgeClient(
  options: PayswapReaderBridgeClientOptions,
): PayswapReaderBridgeClient {
  const mintCallId = options.mintCallId ?? randomUUID;
  const pending = new Map<string, PendingCall>();
  let disposed = false;

  const unsubscribe = options.port.subscribe((message) => {
    const envelope = payswapReaderBridgeResponseEnvelopeSchema.safeParse(message);
    if (!envelope.success) return; // 非响应消息：静默忽略（法则 4 同款）
    const response = envelope.data;
    const entry = pending.get(response.callId);
    if (!entry) return; // 未知 callId：忽略（迟到的重复响应）
    pending.delete(response.callId);
    clearTimeout(entry.timer);
    if (!response.ok) {
      entry.reject(new PayswapReaderBridgeError("reader_error", response.message));
      return;
    }
    const value = payswapReaderBridgeValueSchemaFor(response.op).safeParse(response.value);
    if (!value.success) {
      entry.reject(
        new PayswapReaderBridgeError(
          "malformed_response",
          "bridge response value failed the per-op law schema",
        ),
      );
      return;
    }
    entry.resolve(value.data as never);
  });

  function call<T>(request: PayswapReaderBridgeRequest): Promise<T> {
    if (disposed) {
      return Promise.reject(new PayswapReaderBridgeError("port_closed", "bridge client disposed"));
    }
    const callId = request.callId;
    // 显式 timeoutMs 对全部 op 全局覆盖；缺省按 op 缩放（detail 与 intent 三面
    // 各自的文档化最坏情形 —— 见常量注释；workspace 面 = 有界缩放缺省）。
    const budgetMs =
      options.timeoutMs ??
      (request.op === "detail"
        ? PAYSWAP_READER_BRIDGE_DEFAULT_DETAIL_TIMEOUT_MS
        : request.op === "workspace_overview"
          ? PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS
          : request.op === "control_surface"
            ? // P8 wave I-b：专用缩放缺省（纯本地 durable 读 —— 60 s）。
              PAYSWAP_READER_BRIDGE_DEFAULT_CONTROL_SURFACE_TIMEOUT_MS
          : request.op === "submit_provider_write"
            ? PAYSWAP_READER_BRIDGE_DEFAULT_WRITE_TIMEOUT_MS
            : // P8.3：查支付面 = release 现验 + 一次 provider 读（60 s —— 与 detail 面同预算）。
              request.op === "adapter_lookup"
              ? PAYSWAP_READER_BRIDGE_DEFAULT_ADAPTER_LOOKUP_TIMEOUT_MS
              : request.op === "compile_intent" ||
                request.op === "check_intent_eligibility" ||
                request.op === "discover_routes" ||
                request.op === "discover_opportunities" ||
                // J-MVP-10（live 2026-12-19 首收款阻断）：request_authorization 在
                // 呈卡前做 live provider IO（验证读 + 写能力证据 ≤ 50s 最坏情形），
                // 15s 缺省预算在真实安装应用上把发卡面打成 internal_error（现场：
                // 面工作 26.4s 后桥超时）。与意图面同预算（60s）。
                request.op === "request_authorization"
              ? PAYSWAP_READER_BRIDGE_DEFAULT_INTENT_TIMEOUT_MS
              : PAYSWAP_READER_BRIDGE_DEFAULT_TIMEOUT_MS);
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(
          new PayswapReaderBridgeError(
            "timeout",
            `bridge call ${request.op} timed out after ${budgetMs}ms`,
          ),
        );
      }, budgetMs);
      pending.set(callId, {
        op: request.op,
        timer,
        resolve: resolve as (value: never) => void,
        reject,
      });
    });
    options.port.post(request);
    return promise;
  }

  return {
    accountOverviewReader: () =>
      call<PayswapConnectionStatusProjection[]>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "overview",
      }),
    accountDetailReader: (connectionId: string) =>
      call<PayswapAccountOverviewDetail>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "detail",
        connectionId,
      }),
    compileIntent: (
      draft: PayswapIntentCompileParams,
      sessionId: string,
      resolvedScope: PayswapResolvedIntentScope,
    ) =>
      call<PayswapIntentCompileData>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "compile_intent",
        sessionId,
        resolvedScope,
        draft,
      }),
    checkIntentEligibility: (
      intentId: string,
      sessionId: string,
      resolvedScope: PayswapResolvedIntentScope,
    ) =>
      call<PayswapIntentCheckData | PayswapIntentUnknownData>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "check_intent_eligibility",
        sessionId,
        resolvedScope,
        intentId,
      }),
    discoverRoutes: (
      intentId: string,
      sessionId: string,
      resolvedScope: PayswapResolvedIntentScope,
    ) =>
      call<PayswapRouteDiscoveryWireData>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "discover_routes",
        sessionId,
        resolvedScope,
        intentId,
      }),
    discoverOpportunities: (
      intentId: string,
      sessionId: string,
      resolvedScope: PayswapResolvedIntentScope,
    ) =>
      call<PayswapOpportunityDiscoveryWireData>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "discover_opportunities",
        sessionId,
        resolvedScope,
        intentId,
      }),
    // 聚合模式不携带 connectionIds 键（absent = 全部连接）—— 与服务端 optional 法则同形。
    workspaceOverview: (connectionIds, sessionId, resolvedScope) =>
      call<PayswapWorkspaceOverviewWire>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "workspace_overview",
        sessionId,
        resolvedScope,
        ...(connectionIds === undefined ? {} : { connectionIds }),
      }),
    // P8 wave I-b-1：聚合模式不携带 intentIds 键（absent = 全部 durable intent 投影）——
    // 与服务端 optional 法则同形（payswapControlSurfaceParamsSchema 单一事实源）。
    controlSurface: ({ sessionId: hintSessionId, resolvedScope, intentIds }) =>
      call<PayswapControlSurfaceAssembleResultWire>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "control_surface",
        sessionId: hintSessionId,
        resolvedScope,
        ...(intentIds === undefined ? {} : { intentIds }),
      }),
    // P8 §6：写面桥形态（唯一写方法）—— request 已是解析后的契约形状（dispatch 侧
    // 先过同一 schema；桥两端 deep 校验是形状纪律，不是业务裁决）。
    submitProviderWrite: (request, sessionId, resolvedScope) =>
      call<PayswapWriteOutcomeWire>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "submit_provider_write",
        sessionId,
        resolvedScope,
        request,
      }),
    // J-FIX-19（handoff §1）：授权请求桥形态 —— host 派生 + 发卡；wire 零凭据。
    requestAuthorization: (intentId, sessionId, resolvedScope, originalPaymentReference) =>
      call<unknown>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "request_authorization",
        sessionId,
        resolvedScope,
        intentId,
        ...(originalPaymentReference === undefined ? {} : { originalPaymentReference }),
      }),
    // J-FIX-19：执行状态读桥形态 —— durable 证据投影（read-only 恰一）。
    getExecutionStatus: (params, sessionId, resolvedScope) =>
      call<unknown>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "get_execution_status",
        sessionId,
        resolvedScope,
        ...(params.executionId === undefined ? {} : { executionId: params.executionId }),
        ...(params.merchantReference === undefined ? {} : { merchantReference: params.merchantReference }),
        ...(params.history === undefined ? {} : { history: params.history }),
        ...(params.offset === undefined ? {} : { offset: params.offset }),
        ...(params.intentId === undefined ? {} : { intentId: params.intentId }),
      }),
    // P8.3：查支付桥形态 —— 输入三键原样（dispatch 已过同一输入法则；桥两端再校形状）。
    adapterLookup: ({ providerId, paymentReference, connectionId }, sessionId, resolvedScope) =>
      call<PayswapAdapterLookupValue>({
        kind: PAYSWAP_READER_BRIDGE_REQUEST_KIND,
        callId: mintCallId(),
        op: "adapter_lookup",
        sessionId,
        resolvedScope,
        providerId,
        paymentReference,
        ...(connectionId === undefined ? {} : { connectionId }),
      }),
    dispose() {
      disposed = true;
      unsubscribe();
      for (const [callId, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new PayswapReaderBridgeError("port_closed", "bridge client disposed"));
        pending.delete(callId);
      }
    },
  };
}

// ---------------------------------------------------------------------------
