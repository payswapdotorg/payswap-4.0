/**
 * PaySwap account reader bridge —— **服务端半**（desktop main 侧的绑定面装配 +
 * serve 派发链）。从 account-reader-bridge.ts 拆出（J-FIX-19 两 op 接线后再次
 * 越过 800 行架构上限 —— 拆分不改公开导出面：同名再导出）。
 *
 * 法则原样：face 缺席 = 诚实 reader_error（法则 4）；串行队列（响应序 = 请求序）；
 * per-op 值法则两端各校一次；零 Electron 依赖（IO 全注入）。
 */

import { PAYSWAP_READER_BRIDGE_RESPONSE_KIND } from "./account-reader-bridge.js";
import type { PayswapAdapterLookupInput, PayswapAdapterLookupValue } from "./adapter-read.js";
import { payswapReaderBridgeRequestSchema, payswapReaderBridgeValueSchemaFor, type PayswapReaderBridgePort,
  type PayswapReaderBridgeResponse } from "./account-reader-bridge.js";
import { payswapControlSurfaceAssembleResultSchema, payswapControlSurfaceParamsSchema, type PayswapControlSurfaceAssembleResultWire } from "./control-surface.js";
import { type PayswapSubmitProviderWriteParams } from "./operation-contract.js";
import { payswapWriteOutcomeValueSchema, type PayswapWriteOutcomeWire } from "./write-outcome.js";
import { payswapWorkspaceOverviewSchema, type PayswapWorkspaceOverviewWire } from "./workspace-overview.js";
import { type PayswapAccountOverviewDetail } from "./account-data.js";
import { type PayswapConnectionStatusProjection } from "./account-connection.js";
import { type PayswapIntentCompileData, type PayswapIntentCompileParams } from "./operations.js";
import { payswapResolvedIntentScopeSchema, type PayswapResolvedIntentScope } from "./account-reader-bridge.js";
import { type PayswapIntentCheckData, type PayswapIntentUnknownData, type PayswapRouteDiscoveryWireData } from "./operations.js";
import { type PayswapOpportunityDiscoveryWireData } from "./opportunity.js";
import { payswapReaderBridgeExecutionStatusValueSchema, payswapReaderBridgeOpportunityValueSchema, payswapReaderBridgeRequestAuthorizationValueSchema } from "./account-reader-bridge-intent-values.js";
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
    request: PayswapSubmitProviderWriteParams,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapWriteOutcomeWire>;
  /**
   * J-FIX-19（handoff §1）：**request_authorization face** —— host 在呈现卡片之前
   * 派生 direct 决策/route/leg/账户/material terms/digest/稳定操作键，经既有
   * approval host 发 proposal 并推卡（D12.6 生产发卡路径）。缺席 = 诚实 reader_error
   * （配置事实 —— 与其它可选 face 同门）。属主门在 face 内（context 携带跨桥 scope）。
   */
  requestAuthorization?(
    intentId: string,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
    original?: { readonly originalPaymentReference?: string },
  ): Promise<unknown>;
  /**
   * J-FIX-19：**get_execution_status face** —— durable 证据史/规划表的执行状态投影
   * （read-only 恰一：零写入、零 provider 触达、零授权副作用）。缺席 = reader_error。
   */
  executionStatusReader?(
    params: import("./operations.js").PayswapExecutionStatusParams,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<unknown>;
  /**
   * P8.3：经已安装 adapter 按引用查一笔支付的面（生产装配 = desktop main 把受监督账户运行时
   * 的 `installedAdapterReader.lookup` 绑到桥；缺席 = 诚实 reader_error —— 配置事实，法则 4）。
   * context 携带跨桥的 host 解析 scope —— face 自己做属主门（desktop-payswap CONTRACT 法则 8
   * 同款）。read / refused 两臂都是 typed 值原样上网（reader 的拒绝永不是 reader_error）。
   */
  adapterLookupReader?(
    input: PayswapAdapterLookupInput,
    context: { sessionId: string; resolvedScope: PayswapResolvedIntentScope },
  ): Promise<PayswapAdapterLookupValue>;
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
          } else if (parsed.op === "request_authorization") {
            if (options.requestAuthorization === undefined) {
              // J-FIX-19：授权 face 未接线是配置事实 —— 诚实 reader_error（法则 4 同款）。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "request authorization face is not wired on this bridge server",
              });
              return;
            }
            value = await options.requestAuthorization(
              parsed.intentId,
              {
                sessionId: parsed.sessionId,
                resolvedScope: parsed.resolvedScope,
              },
              parsed.originalPaymentReference === undefined
                ? undefined
                : { originalPaymentReference: parsed.originalPaymentReference },
            );
          } else if (parsed.op === "get_execution_status") {
            if (options.executionStatusReader === undefined) {
              // J-FIX-19：执行状态 face 未接线是配置事实 —— 诚实 reader_error。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "execution status face is not wired on this bridge server",
              });
              return;
            }
            value = await options.executionStatusReader(
              {
                ...(parsed.executionId === undefined ? {} : { executionId: parsed.executionId }),
                ...(parsed.merchantReference === undefined ? {} : { merchantReference: parsed.merchantReference }),
                ...(parsed.history === undefined ? {} : { history: parsed.history }),
                ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
                ...(parsed.intentId === undefined ? {} : { intentId: parsed.intentId }),
              },
              { sessionId: parsed.sessionId, resolvedScope: parsed.resolvedScope },
            );
          } else if (parsed.op === "adapter_lookup") {
            if (options.adapterLookupReader === undefined) {
              // P8.3：查支付面未接线是配置事实 —— 诚实 reader_error（法则 4 同款）。
              options.port.post({
                kind: PAYSWAP_READER_BRIDGE_RESPONSE_KIND,
                callId: parsed.callId,
                op: parsed.op,
                ok: false,
                code: "reader_error",
                message: "adapter lookup face is not wired on this bridge server",
              });
              return;
            }
            value = await options.adapterLookupReader(
              {
                providerId: parsed.providerId,
                paymentReference: parsed.paymentReference,
                ...(parsed.connectionId === undefined ? {} : { connectionId: parsed.connectionId }),
              },
              { sessionId: parsed.sessionId, resolvedScope: parsed.resolvedScope },
            );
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
