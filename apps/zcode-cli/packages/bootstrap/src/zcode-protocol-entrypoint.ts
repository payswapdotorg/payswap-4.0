import { createMcpTransportFetch } from "@zcode/adapters";
import { createConfig, resolvePath } from "@zcode/adapters/config";
import type { McpElicitationPort, McpNotificationPort } from "@zcode/contracts";
import { createNodeModelSelectionFacade } from "@zcode/provider-node";
import { createNodeLoggerFactory } from "@zcode/adapters/logging";
import {
  PAYSWAP_BROKER_HOST_SESSION_IDLE_TIMEOUT_MS,
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapBrokerCoordinator,
  createPayswapStdioBridgePort,
  readPayswapLiveStateFromConfig,
} from "./payswap-broker/index.js";
import {
  createPayswapReaderBridgeClient,
  PAYSWAP_READER_BRIDGE_NOTIFICATION_METHOD,
  ZCODE_PAYSWAP_READER_BRIDGE_ENV,
  payswapIntentUnknown,
  PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION,
} from "@zcode/shared/payswap";
import {
  createMcpAdapterConnectionPool,
  createMcpTelemetryTracker,
  type McpConnectionPool,
  type McpTelemetryTracker,
} from "@zcode/adapters/mcp";
import {
  zcodeProtocolNotifications,
  type ZCodeMcpResourceSample,
  type ZCodeMcpTelemetryEvent,
  type ZCodeProtocolNotification,
} from "@zcode/shared";
import { createNodeSessionDataFiles, type SqliteSessionStore } from "@zcode/adapters/storage";
import { traceContextToLogContext, createRootTraceContext } from "@zcode/contracts";
import type { McpPort, ModelSelection } from "@zcode/contracts";
import type { PresentationSurface } from "@zcode/core";
import type { RunZCodeProtocolAgentOptions, ZCodeAppOptions } from "./app/types.js";
import { createZCodeApp } from "./app/create-app.js";
import {
  createNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./app/node-repl-browser-broker.js";
import {
  openProtocolStartupStorage,
  prepareProtocolStartupStorage,
} from "./zcode-protocol/storage-startup.js";
import { closeSessionStore, getSessionDbPath } from "./app/session-store.js";
import { resolveMcpNodeFallbackProvider } from "./app/mcp-node-fallback.js";
import { getCliStorageRoot, getProjectMemoryRoot } from "./app/paths.js";
import { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
import { scheduleStartupLogRetentionCleanup } from "./log-retention.js";
import { resolveProcessProviderEndpointRoutingPort } from "./provider-endpoint-routing.js";
import { StartupTimer, startupNow } from "./startup-logging.js";
import { installZCodeProtocolAiSdkWarningLogger } from "./zcode-protocol/ai-sdk-warning-logger.js";
import {
  createOfficialCommandAuthHeadersPort,
  createOfficialMcpAuthHeadersPort,
  type OfficialMcpAuthRequestContext,
} from "./zcode-protocol/official-mcp-auth-port.js";
import {
  createOfficialCommandEndpoint,
  type OfficialCommandEndpoint,
} from "./official-command-endpoint/index.js";
import {
  createOfficialMcpTrustedOriginRegistry,
  OFFICIAL_MCP_DEV_TRUSTED_ORIGINS_ENV,
  ZCODE_WORKSPACE_IDENTITY_ENV,
  resolveRuntimeZCodeEndpointOrigin,
} from "@zcode/shared";
import { ZCodeProtocolAgentServer } from "./zcode-protocol/server.js";
import { ZCodeProtocolNdjsonConnection } from "./zcode-protocol/transport.js";
import { cleanupProtocolRuntime } from "./zcode-protocol/runtime-cleanup.js";
import { startProtocolResourceSampler } from "./zcode-protocol/resource-sampler.js";
import { acquireProtocolStartupResource } from "./zcode-protocol/startup-resource.js";
import { prepareZCodeTelemetryEnv, shutdownZCodeTelemetry } from "./telemetry-bootstrap.js";
import type { ZCodeProcessResourceSampler } from "./process-resource-sampler.js";

export function applyProtocolPresentationSurface(
  options: Omit<ZCodeAppOptions, "providerRegistry">,
  presentationSurface: PresentationSurface,
): Omit<ZCodeAppOptions, "providerRegistry"> {
  return {
    ...options,
    runtimeConfig: {
      ...options.runtimeConfig,
      presentationSurface,
    },
  };
}

/**
 * 进程级 Registry 已就绪后，它就是当前 Environment 的模型事实源。
 *
 * 旧 workspace snapshot 不再参与 Provider 和 Model 执行。
 */
export function applyProtocolProviderRegistry(
  options: Omit<ZCodeAppOptions, "providerRegistry">,
  providerRegistry: ZCodeAppOptions["providerRegistry"],
  configuredDefaultModelSelection?: ModelSelection,
): ZCodeAppOptions {
  return {
    ...options,
    providerRegistry,
    ...(configuredDefaultModelSelection ? { configuredDefaultModelSelection } : {}),
  };
}

export async function runZCodeProtocolAgent(
  options: RunZCodeProtocolAgentOptions = {},
): Promise<void> {
  if (options.prepareStorageOnly) {
    const config = createConfig({ env: options.env });
    await prepareProtocolStartupStorage({
      dbPath: getSessionDbPath(config, options.cwd),
      input: options.input ?? process.stdin,
      output: options.output ?? process.stdout,
    });
    return;
  }
  const startupStartedAt = startupNow();
  const presentationSurface = options.presentationSurface ?? "terminal";
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const loggerFactory = createNodeLoggerFactory({ env: options.env });
  const traceContext = createRootTraceContext({
    attributes: {
      entrypoint: "zcode_protocol",
    },
  });
  const logger = loggerFactory.createLogger("zcode").child({
    ...traceContextToLogContext(traceContext),
    module: "bootstrap.zcode_protocol",
  });
  installZCodeProtocolAiSdkWarningLogger(logger);
  const startupTimer = new StartupTimer(
    logger,
    {
      ...traceContextToLogContext(traceContext),
      module: "bootstrap.zcode_protocol",
      startupKind: "zcode_protocol_agent",
    },
    startupStartedAt,
  );
  startupTimer.start("ZCode Protocol agent startup started", {
    context: { version: options.version },
    event: "zcode_protocol.startup.started",
    stage: "start",
  });

  let sessionStore: SqliteSessionStore | undefined;
  let serverForCleanup: ZCodeProtocolAgentServer | undefined;
  // P2.2 slice 9（ADR-P2-2 Addendum B）：reader 桥的 agent 侧半 —— 与上面各 owner 同款
  // 「try 外声明、try 内赋值」纪律（finally 收口需要跨块可见）。
  let payswapStdioBridge: ReturnType<typeof createPayswapStdioBridgePort> | undefined;
  let payswapReaderBridgeClient: ReturnType<typeof createPayswapReaderBridgeClient> | undefined;
  let nodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let officialCommandEndpoint: OfficialCommandEndpoint | undefined;
  let mcpConnectionPool: McpConnectionPool | undefined;
  let mcpPort: McpPort | undefined;
  let mcpTelemetryTracker: McpTelemetryTracker | undefined;
  let mcpResourceSink: ((samples: ZCodeMcpResourceSample[]) => void) | undefined;
  let mcpTelemetrySink: ((event: ZCodeMcpTelemetryEvent) => void) | undefined;
  let processResourceSampler: ZCodeProcessResourceSampler | undefined;
  let providerRegistryRuntime:
    | Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>
    | undefined;
  try {
    // 数据库准备先于账号、Registry 和遥测，不把远端材料等待混进迁移门禁。
    const configResult = createConfig({ env: options.env });
    sessionStore = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: (store) => closeSessionStore(store),
      create: () =>
        openProtocolStartupStorage({
          dbPath: getSessionDbPath(configResult),
          output,
          onProgress: (progress) =>
            logger.info("SQLite startup state", {
              event: "zcode_protocol.startup.storage_state",
              ...progress,
            }),
        }),
    });
    const runtimeEnv = options.env ?? process.env;
    options.lifecycle?.signal.throwIfAborted();
    providerRegistryRuntime = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      create: () => startProcessProviderRegistryRuntime(runtimeEnv),
      disposeLate: (runtime) => runtime.dispose(),
    });
    options.lifecycle?.signal.throwIfAborted();
    logger.info("Worker Provider Registry 已就绪", {
      accountRevision: providerRegistryRuntime.snapshot.sourceRevisions.account,
      configRevision: providerRegistryRuntime.snapshot.sourceRevisions.config,
      event: "zcode_protocol.provider_registry.ready",
      module: "bootstrap.zcode_protocol",
      providerCount: providerRegistryRuntime.snapshot.registry.providers.length,
    });
    const runtimeSurface = resolveProtocolRuntimeSurface(runtimeEnv);
    const telemetryEnv = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: () => shutdownZCodeTelemetry(),
      create: () =>
        prepareZCodeTelemetryEnv(runtimeEnv, {
          cliVersion: options.version,
          productVersion: options.env?.ZCODE_APP_VERSION,
          runtimeSurface,
        }),
    });
    const telemetryDeviceMid = telemetryEnv.ZCODE_TELEMETRY_DEVICE_MID;
    mcpTelemetryTracker =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpTelemetryTracker({
            idSalt: telemetryDeviceMid ?? traceContext.traceId,
            onEvent: (event) => mcpTelemetrySink?.(event),
            onResourceSamples: (samples) => mcpResourceSink?.(samples),
          });
    const providerEndpointRoutingPort =
      options.providerEndpointRoutingPort ??
      resolveProcessProviderEndpointRoutingPort({
        appVersion: options.version,
        env: options.env,
        logger,
        network: configResult.config.network,
        sourceTitle: "electron",
      });
    // 官方 MCP 身份头端口（spec §7.1/§7.2）：连接池构造早于 server，故用惰性 holder 回填。
    // server 就绪前该端口返回 official_auth_unavailable；HTTP tools/call 会匿名交给服务端
    // 返回结构化权限错误，stdio 则把 reason 下发给插件。连接与工具发现都不受影响。
    let officialMcpAuthContext: OfficialMcpAuthRequestContext | undefined;
    // stdio 官方 MCP 没有 url 可供校验，targetOrigin 只能由宿主给出。
    // 与下面 trustedOrigins 的 resolveZCodeApiOrigin 必须是同一个表达式，否则两侧判定分叉。
    const resolveZCodeApiOrigin = (): string =>
      resolveRuntimeZCodeEndpointOrigin(options.env ?? process.env);
    const workspaceIdentity = (options.env ?? process.env)[ZCODE_WORKSPACE_IDENTITY_ENV]?.trim();
    const officialMcpAuth = {
      authHeadersPort: createOfficialMcpAuthHeadersPort({
        resolveContext: () => officialMcpAuthContext,
        // workspaceKey 必须遵守仓库约定 `workspaceIdentity?.trim() || workspacePath`，
        // 否则同路径不同 identity 的远端 workspace 在审计上下文里无法区分。
        // 注意：agent 进程当前没有 identity 来源，因此实际多为 undefined，key 退化为 path；
        // 详见 official-mcp-auth-port.ts 的"剩余缺口"说明。
        resolveWorkspace: ({ workspaceIdentity, workspacePath }) => {
          const path = workspacePath ?? options.cwd;
          if (!path) return undefined;
          const identity = workspaceIdentity?.trim();
          return {
            ...(identity ? { workspaceIdentity: identity } : {}),
            workspaceKey: identity || path,
            workspacePath: path,
          };
        },
      }),
      resolveZCodeApiOrigin,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      // 信任判定只看一条：目标 origin 等于当前 ZCode API origin（https）。pluginId 不参与。
      // origin 运行时解析（跟随 production/test 与自建环境），不硬编码域名。
      trustedOrigins: createOfficialMcpTrustedOriginRegistry({
        devTrustedOriginsRaw: (options.env ?? process.env)[OFFICIAL_MCP_DEV_TRUSTED_ORIGINS_ENV],
        resolveZCodeApiOrigin,
      }),
    };
    // 官方插件命令进程的代理端点（技术方案 5.8）：CLI 不持有凭证，端点每个请求向 host 现取
    // 身份头后转发给 zcode-server。和官方 MCP 用同一个 origin 表达式与网络配置。
    const endpointEnv = options.env ?? process.env;
    officialCommandEndpoint = createOfficialCommandEndpoint({
      resolveHeaders: createOfficialCommandAuthHeadersPort({
        resolveContext: () => officialMcpAuthContext,
        logger,
      }).resolveHeaders,
      resolveZCodeApiOrigin,
      appVersion: endpointEnv.ZCODE_APP_VERSION?.trim() || options.version,
      fetch: createMcpTransportFetch({ env: endpointEnv, network: configResult.config.network }),
      logger,
    });
    const activeOfficialCommandEndpoint = officialCommandEndpoint;
    // MCP elicitation 归属到协议 server 的会话；pool 先于 server 创建，端口延迟绑定。
    let elicitationServer: {
      requestMcpElicitation: McpElicitationPort["requestElicitation"];
      handleMcpNotification: McpNotificationPort["onNotification"];
    } | null = null;
    // PaySwap broker 协调器（进程级，Step 4）：lazy boot（首个受信 server 出现时）；
    // 观察者随 pool 的 adapter 工厂注入 —— 设置面 lease 与 session 工厂共享同一 pool。
    //
    // P2.2 slice 9（ADR-P2-2 Addendum B —— 桥入口接线的 agent 侧半）：spawn env 标记
    // `ZCODE_PAYSWAP_READER_BRIDGE` 在活 → 构造 stdio 帧适配器 + reader 桥 stub，两个
    // reader 面进协调器 options（桥法则 3：stub 的一切失败 = throw → §7.3 internal_error）；
    // 标记缺席（headless CLI / 桥未建）→ reader 缺席 = 既有 fail-closed 缺省，拓扑不变。
    // 出站 send 经 connection 晚绑定（协调器先于 connection 构造；stub 只在 dispatch 时
    // 发帧，绑定完成前无消费者）。
    const payswapBridgeSend: { send?: (notification: ZCodeProtocolNotification) => void } = {};
    if ((options.env ?? process.env)[ZCODE_PAYSWAP_READER_BRIDGE_ENV] === "1") {
      payswapStdioBridge = createPayswapStdioBridgePort({
        send: (payload) =>
          payswapBridgeSend.send?.({
            method: PAYSWAP_READER_BRIDGE_NOTIFICATION_METHOD,
            params: payload,
          }),
      });
      payswapReaderBridgeClient = createPayswapReaderBridgeClient({
        port: payswapStdioBridge.port,
      });
    }
    const activePayswapReaderBridgeClient = payswapReaderBridgeClient;
    const activePayswapStdioBridge = payswapStdioBridge;
    const payswapBrokerCoordinator = createPayswapBrokerCoordinator({
      env: options.env,
      workingDirectory: options.cwd,
      ...(activePayswapReaderBridgeClient
        ? {
            accountOverviewReader: () => activePayswapReaderBridgeClient.accountOverviewReader(),
            accountDetailReader: (connectionId: string) =>
              activePayswapReaderBridgeClient.accountDetailReader(connectionId),
            // P5 wave A2（意图双缝，shared CONTRACT「P5 wave A」+ 桥法则 3）：
            // compile_intent / check_intent_eligibility 的桥形绑定 —— sessionId 是
            // §8 已解析 hint 的透传（桥不裁决；stub 一切失败 = throw → §7.3
            // internal_error，与两 reader 同门）。标记缺席 → 双缝不绑定 =
            // 既有 fail-closed 缺省（拓扑不变）。
            // P5 wave W（shared CONTRACT「P5 wave F」法则 A 的 agent host 半）：
            // 解析在 agent host 侧发生、**结果跨桥** —— resolvedScope = { principalId:
            // host 铸造的本地主体（PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID）, workspaceKey:
            // §8 步 (4.5) 的解析 outcome }。workspace outcome 缺席（disable 撤销臂等
            // 不可解析情形）→ 不发桥请求、直接答 intent_unknown / null（absence is
            // not disclosure —— 永不从 hint 猜 principal；desktop 没有会话 oracle）。
            intentCompiler: (draft, context) =>
              context.workspaceKey === undefined
                ? Promise.resolve(payswapIntentUnknown())
                : activePayswapReaderBridgeClient.compileIntent(draft, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            intentEligibilityReader: (intentId, context) =>
              // coordinator seam 法则（A1）：null = intent_unknown（dispatch 组
              // payswapIntentUnknown() 上 wire）；client 的 typed refused 臂恰是
              // unknown —— 适配在此，不在桥。
              context.workspaceKey === undefined
                ? Promise.resolve(null)
                : activePayswapReaderBridgeClient.checkIntentEligibility(intentId, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }).then((data) => (data.kind === "refused" ? null : data)),
            // P5 wave E: discover_routes bridge binding (composer + evaluator joint outcome).
            routeDiscovery: (intentId, context) =>
              context.workspaceKey === undefined
                ? Promise.resolve(payswapIntentUnknown())
                : activePayswapReaderBridgeClient.discoverRoutes(intentId, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            // P6 wave 3A: additive multi-intent opportunity discovery on the same discover_routes op.
            opportunityDiscovery: (intentId, context) =>
              context.workspaceKey === undefined
                ? Promise.resolve(payswapIntentUnknown())
                : activePayswapReaderBridgeClient.discoverOpportunities(intentId, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            // P8 wave A2（shared CONTRACT「P8 wave A2」scope 法则的 agent host 半）：
            // 统一工作区概览的桥形绑定 —— 同上：host 解析、结果跨桥。dispatch 在
            // workspaceKey 缺席时已先行拒绝（workspace 臂不可达），此处的 reject 是
            // 皮带扣（永不在无 scope 时发桥请求）。
            workspaceOverviewReader: (input, context) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap workspace overview: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient.workspaceOverview(input.connectionIds, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            // P8.3（shared CONTRACT「P8.3 · The wire law of a read」的 agent host 半）：查支付
            // 的桥形绑定 —— 同上：host 解析、结果跨桥（属主门在 desktop face）。dispatch 在
            // workspaceKey 缺席时已先行拒绝（lookup 臂不可达），此处的 reject 是皮带扣
            //（永不在无 scope 时发桥请求）。read / refused 都是 typed 值透传。
            adapterLookupReader: (input, context) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap adapter lookup: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient.adapterLookup(input, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            // P8 wave I-b（shared CONTRACT「P8 wave I-b」scope 法则的 agent host 半）：
            // 控制面读缝的桥形绑定 —— 同上：host 解析、结果跨桥。dispatch 在
            // workspaceKey 缺席时已先行拒绝（三码终态），此处的 reject 是皮带扣（永不
            // 在无 scope 时发桥请求）。assemble 结果的 refused 臂（门拒绝/溢出）= typed
            // 值透传；input_invalid（装配缺陷）= 抛出 → dispatch internal_error。
            controlSurfaceReader: (input, context) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap control surface: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient
                    .controlSurface({
                      sessionId: context.sessionId,
                      resolvedScope: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey },
                      ...(input.intentIds === undefined ? {} : { intentIds: input.intentIds }),
                    })
                    .then((result) => {
                      if (result.status === "refused") {
                        if (result.code === "control_surface_input_invalid") {
                          throw new Error("payswap control surface: host assembly produced an invalid input");
                        }
                        return { kind: "refused", code: result.code };
                      }
                      // no-secrets 投影（I-b 输出法则）：wire view 恰 { schemaVersion,
                      // generatedAt, workspaceId, items } —— principalId 永不上 wire。
                      return {
                        kind: "surface",
                        view: {
                          schemaVersion: PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION,
                          generatedAt: result.surface.generatedAt,
                          workspaceId: result.surface.workspaceId,
                          items: result.surface.items,
                        },
                      };
                    }),
            // P8 §6（New Task 写管线）：provider 写 seam 的桥形绑定 —— 同上（host 解析、
            // 结果跨桥）。dispatch 在 workspaceKey 缺席时已先行拒绝（写臂不可达），此处
            // 的 reject 是皮带扣（永不在无 scope 时发桥请求）。stub 一切失败 = throw →
            // §7.3 internal_error，与读 seams 同门。
            // J-FIX-19（§1）：授权请求 + 执行状态读 —— 与写 seam 同形绑定（host 解析、
            // 结果跨桥）。workspaceKey 缺席 = 拒绝（皮带扣 —— 永不在无 scope 时发桥请求）。
            requestAuthorizationExecutor: (
              intentId: string,
              context: { sessionId: string; workspaceKey?: string },
              original?: { readonly originalPaymentReference?: string },
            ) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap request authorization: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient.requestAuthorization(
                    intentId,
                    context.sessionId,
                    { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey },
                    original?.originalPaymentReference,
                  ),
            executionStatusReader: (params: import("@zcode/shared/payswap").PayswapExecutionStatusParams, context: { sessionId: string; workspaceKey?: string }) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap execution status: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient.getExecutionStatus(params, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            providerWriteExecutor: (request, context) =>
              context.workspaceKey === undefined
                ? Promise.reject(new Error("payswap provider write: the host resolved no workspace scope"))
                : activePayswapReaderBridgeClient.submitProviderWrite(request, context.sessionId, { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: context.workspaceKey }),
            // P5 wave E: liveStateReader — per-dispatch read of the CLI config plugin opt-in state.
            liveStateReader: () =>
              readPayswapLiveStateFromConfig(
                // 每次派发现读配置（§7.3 law 原意）：configResult.config 是进程启动时的
                // 快照 —— T1 enable / financialWorkspace opt-in 落盘发生在启动之后，快照
                // 永远看不见后续层写（CI 47528854882/47541665653 实证：enable 已在
                // user-cli 层，broker 仍如实答 financial_mode_disabled）。workingDirectory
                
                // 与 coordinator 一致 —— workspace 层照常参与合并。
                createConfig({ env: options.env, workingDirectory: options.cwd }).config,
              ),
          }
        : {}),
      // 长会话宿主：同 create-app —— broker 存活期 = 进程存活期（idle 轮换 = 元组过期）。
  idleTimeoutMs: PAYSWAP_BROKER_HOST_SESSION_IDLE_TIMEOUT_MS,
  // §11(3) 操作员可见：boot 裁决与 ingress 审计进宿主日志（桌面协议面 —— 与 create-app 同款）。
  auditSink: (event) => {
    logger.info("[payswap-broker-audit]", { event: "payswap_broker.audit", ...event });
  },
  onWiringError: (wiringError) => {
    logger.error(
      "[payswap-broker] wiring error (fail-safe degraded):",
      wiringError instanceof Error ? wiringError : new Error(String(wiringError)),
    );
  },
});
    mcpConnectionPool =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpAdapterConnectionPool({
            elicitation: {
              requestElicitation: (request, elicitationOptions) =>
                elicitationServer
                  ? elicitationServer.requestMcpElicitation(request, elicitationOptions)
                  : Promise.resolve({ action: "decline" as const }),
            },
            // server 通知同样延迟绑定到协议 server。
            notifications: {
              onNotification: (notification) =>
                elicitationServer?.handleMcpNotification(notification),
            },
            clientVersion: options.version ?? "0.0.0",
            env: options.env,
            logger,
            network: {
              httpProxy: configResult.config.network.httpProxy,
              noProxy: configResult.config.network.noProxy,
              caCertFile: configResult.config.network.caCertFile,
            },
            nodeFallback: resolveMcpNodeFallbackProvider({
              cliStorageRoot: getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
              logger,
            }),
            officialMcpAuth,
            stdioProcessObserver: payswapBrokerCoordinator.processObserver,
            telemetry: mcpTelemetryTracker,
            workingDirectory: options.cwd,
          });
    mcpPort = mcpConnectionPool?.acquireLease({ leaseId: "protocol-settings" });
    const activeProviderRegistryRuntime = providerRegistryRuntime;
    const protocolCliStorageRoot = getCliStorageRoot(resolvePath(configResult.config.storage.dir));
    const modelSelectionFacade = createNodeModelSelectionFacade(
      activeProviderRegistryRuntime.runtime.registryService,
    );
    options.lifecycle?.signal.throwIfAborted();
    const server = (serverForCleanup = new ZCodeProtocolAgentServer({
      createZCodeApp: (appOptions = {}) =>
        createZCodeApp({
          ...applyProtocolProviderRegistry(
            applyProtocolPresentationSurface(appOptions, presentationSurface),
            activeProviderRegistryRuntime.runtime.registryService,
            activeProviderRegistryRuntime.configuredDefaultModelSelection,
          ),
          // 只读同进程已应用快照；不为子任务另发 Host RPC，也不在 ModelFactory 偷换模型。
          resolveEffectiveModelSelection: (selection) => {
            const view = modelSelectionFacade.getView(undefined, undefined, { selection });
            return {
              effectiveSelection: view.effectiveSelection ?? null,
              selectionIssue: view.selectionIssue,
            };
          },
          env: {
            ...telemetryEnv,
            ...appOptions.env,
            ...(telemetryDeviceMid ? { ZCODE_TELEMETRY_DEVICE_MID: telemetryDeviceMid } : {}),
          },
          ...(nodeReplBrowserBroker ? { nodeReplBrowserBroker } : {}),
          ...(configResult.config.features.mcp !== false ? { payswapBroker: payswapBrokerCoordinator } : {}),
          ...(mcpConnectionPool
            ? {
                mcpPortFactory: () =>
                  mcpConnectionPool!.acquireLease({
                    leaseId: appOptions.sessionId,
                    sessionId: appOptions.sessionId,
                  }),
              }
            : {}),
          providerEndpointRoutingPort,
          officialCommandEnv: (sessionId, workspace) =>
            activeOfficialCommandEndpoint.envForSession(sessionId, workspace),
          sourceTitle: "electron",
          onToolExecResource: (params) =>
            connection.send({ method: zcodeProtocolNotifications.toolExecResource, params }),
        }),
      cwd: options.cwd,
      env: options.env,
      loggerFactory,
      ...(configResult.config.features.mcp !== false
        ? { payswapBroker: payswapBrokerCoordinator }
        : {}),
      mcpPort,
      mcpTelemetry: mcpTelemetryTracker,
      sessionStore,
      sessionDataFiles: createNodeSessionDataFiles({
        cliStorageRoot: protocolCliStorageRoot,
        // 与会话运行时的记忆解析同一函数，删除的正是 CLI 读写的那个目录。
        memoryRoot: ({ workspacePath, workspaceIdentity }) =>
          getProjectMemoryRoot(protocolCliStorageRoot, workspacePath, workspaceIdentity),
      }),
      syncAccountProviderConfig: activeProviderRegistryRuntime.syncAccountProviderConfig,
      refreshProviderRegistry: async (reason) => {
        await activeProviderRegistryRuntime.runtime.registryService.refresh(reason);
      },
      version: options.version,
    }));
    officialMcpAuthContext = server.officialMcpAuthRequestContext;
    // PaySwap §8.1 会话 resolver 延迟绑定（契约 w2-01 §8；Step 5，ADR-8 D8.6）：server
    // 构造晚于协调器 —— 在此把 requireSession 模式的窄端口绑进进程级 broker。解析发生在
    // 每次请求（facade 现读槽位），lazy boot 尚未发生也安全；未绑定的窗口内一切 live
    // 请求 fail-closed session_unresolvable（§8.1 resolved-not-asserted）。
    if (configResult.config.features.mcp !== false) {
      payswapBrokerCoordinator.bindSessionScopeResolver(server.payswapSessionScopeResolver);
    }
    elicitationServer = server;
    if (configResult.config.features.mcp !== false) {
      nodeReplBrowserBroker = createNodeReplBrowserBroker({
        browserControlPort: server.browserControlPort,
        logger,
        platform: process.platform,
      });
      const broker = nodeReplBrowserBroker;
      await acquireProtocolStartupResource({
        signal: options.lifecycle?.signal,
        logger,
        create: () => broker.ready,
      });
    }
    const connection = new ZCodeProtocolNdjsonConnection({
      signal: options.lifecycle?.signal,
      clearPostResponseMessages: () => server.clearPostResponseMessages(),
      handleMessage: (message) => server.handleMessage(message),
      input,
      logger,
      onTransportClosed: (error) => server.disconnectClient(error),
      output,
      // P2.2 slice 9：reader 桥的 stdio 载波帧旁路串行队列（见 transport.ts 选项注 ——
      // 生成请求 handler 内的工具执行等待桥响应，排队 = 死锁）。
      ...(activePayswapStdioBridge
        ? {
            consumeNotification: (message) =>
              activePayswapStdioBridge.consumeNotification(message),
          }
        : {}),
      takePostResponseBatch: (requestId) => server.takePostResponseBatch(requestId),
    });
    // 晚绑定桥出站（见上方 payswapStdioBridge 构造注）：此刻起 stub 的 post 面向 connection。
    if (activePayswapStdioBridge) {
      payswapBridgeSend.send = (notification) => connection.send(notification);
    }
    server.setNotificationSink((notification) => connection.send(notification));
    mcpResourceSink = (samples) =>
      connection.send({
        method: zcodeProtocolNotifications.mcpResourceSamples,
        params: samples,
      });
    mcpTelemetrySink = (event) => {
      // 五分钟资源通知取代旧内存通知；tracker 内部孤儿事实仍保留原判据。
      if (event.kind === "memory") return;
      connection.send({
        method: zcodeProtocolNotifications.mcpTelemetry,
        params: event,
      });
    };
    connection.start();
    mcpTelemetryTracker?.start();
    processResourceSampler = startProtocolResourceSampler(
      server,
      (message) => connection.send(message),
      logger,
    );
    startupTimer.complete("ZCode Protocol agent startup completed", {
      event: "zcode_protocol.startup.completed",
      stage: "total",
    });
    scheduleStartupLogRetentionCleanup(loggerFactory, logger);
    await connection.waitForClose();
  } catch (error) {
    options.lifecycle?.requestShutdown(
      error instanceof Error ? error : new Error("Protocol runtime failed", { cause: error }),
    );
    startupTimer.fail("ZCode Protocol agent startup failed", error, {
      event: "zcode_protocol.startup.failed",
      stage: "total",
    });
    throw error;
  } finally {
    options.lifecycle?.requestShutdown();
    // P2.2 slice 9：reader 桥收口（幂等）—— stub 的 port_closed 拒绝在途呼叫，适配器
    // 停止投递；桥法则 3/6 的入口侧落地。
    payswapReaderBridgeClient?.dispose();
    payswapStdioBridge?.dispose();
    await officialCommandEndpoint?.close().catch((error: unknown) => {
      logger.warn("Official command endpoint close failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.official_command_endpoint.close_failed",
      });
    });
    await cleanupProtocolRuntime({
      logger,
      deadlineAt: options.lifecycle?.deadlineAt,
      server: serverForCleanup,
      processResourceSampler,
      mcpTelemetryTracker,
      nodeReplBrowserBroker,
      mcpPort,
      mcpConnectionPool,
      sessionStore,
      providerRegistryRuntime,
    });
    logger.info("ZCode Protocol agent shutdown completed", {
      ...traceContextToLogContext(traceContext),
      event: "zcode_protocol.shutdown.completed",
      module: "bootstrap.zcode_protocol",
      status: "completed",
    });
  }
}

function resolveProtocolRuntimeSurface(
  env: NodeJS.ProcessEnv,
): "desktop_local_host" | "remote_workspace_host" {
  // Bug 根因：入口曾无条件覆盖 Host 注入值，远程 SSH/WSL/容器 Trace 被归入本地 Desktop。
  return env.ZCODE_TELEMETRY_RUNTIME_SURFACE?.trim() === "remote_workspace_host"
    ? "remote_workspace_host"
    : "desktop_local_host";
}
