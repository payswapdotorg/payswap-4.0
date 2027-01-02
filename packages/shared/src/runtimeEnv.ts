import {
  hasAnyPayswapBrokerEnvKey,
  PAYSWAP_BROKER_HELPER_PATH_ENV_KEY,
  PAYSWAP_BROKER_HELPER_SHA256_ENV_KEY,
  PAYSWAP_BROKER_HOST_ID_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
  PAYSWAP_BROKER_INSTANCE_ID_ENV_KEY,
  PAYSWAP_BROKER_SOCKET_ENV_KEY,
  PAYSWAP_BROKER_TOKEN_ENV_KEY,
  PAYSWAP_BROKER_VERIFY_KEY_ENV_KEY,
  capturePayswapChainToolsBridgeCredentialsFromEnv,
  capturePayswapChainToolsBridgeCredentialsAtStartup,
  clearCapturedPayswapChainToolsBridgeCredentials,
  isPayswapChainToolsBridgeCaptureSealed,
  readCapturedPayswapChainToolsBridgeCredentials,
  readCapturedPayswapChainToolsBridgeEnv,
  readPayswapBrokerCredentialTupleFromEnv,
  resetCapturedPayswapChainToolsBridgeCredentialsForTest,
  type PayswapBrokerCredentialTuple,
} from "./payswap/broker-env.js";

export const ZCODE_RUNTIME_ENV_KEY = "ZCODE_RUNTIME_ENV";
export const ZCODE_HTTP_PROXY_ENV_KEY = "ZCODE_HTTP_PROXY";
export const ZCODE_NO_PROXY_ENV_KEY = "ZCODE_NO_PROXY";
/** Desktop Host 只向 desktop-attached remote server 传递一次的网络配置。 */
export const ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY =
  "ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY";
export const ZCODE_REMOTE_HTTP_PROXY_ENV_KEY = "ZCODE_REMOTE_HTTP_PROXY";
export const ZCODE_REMOTE_NO_PROXY_ENV_KEY = "ZCODE_REMOTE_NO_PROXY";
export const ZCODE_AGENT_CA_CERT_ENV_KEY = "ZCODE_AGENT_CA_CERT";
export const ZCODE_TOOL_ENV_PASSTHROUGH_ENV_KEY = "ZCODE_TOOL_ENV_PASSTHROUGH_JSON";
/** Desktop Main 将服务端裁决的单功能灰度结果传给 Local/Remote Host。 */
export const ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV = "ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED";
export const ZCODE_CUA_PRODUCT_HELPER_ENV_KEY = "ZCODE_CUA_PRODUCT_HELPER";
export const ZCODE_CUA_BROKER_SOCKET_ENV_KEY = "ZCODE_CUA_PERMISSION_BROKER_SOCKET";
// 官方命令端点（agent 侧代理，技术方案 5.8）：地址与 session token 只由 agent 按 session 注入
// Bash/tool 子进程，不随 agent 全局 env 继承。
export const ZCODE_OFFICIAL_ENDPOINT_ENV_KEY = "ZCODE_OFFICIAL_ENDPOINT";
export const ZCODE_OFFICIAL_ENDPOINT_TOKEN_ENV_KEY = "ZCODE_OFFICIAL_ENDPOINT_TOKEN";
/** Shared node_repl host marker; unlike the broker bearer values it is not a secret. */
export const ZCODE_CUA_NODE_REPL_HOST_ENV_KEY = "ZCODE_CUA_NODE_REPL_HOST";
// One-knob local-development bundle. Setting ZCODE_CUA_DEV_MODE implies the internal feature
// flag (below) plus the local-helper relaxations wired in packages/services (unsigned/
// unauthenticated local helper, dev install variant, "Dev.app" naming). It exists so a developer
// can launch the full local CUA loop with a single env var instead of the historical four-var
// incantation. 这些开关只在未打包本地构建生效；正式 desktop/Helper bundle 会在编译期关闭并在
// main→host 边界删除，不能用于 signed release 的 runtime override。
export const ZCODE_CUA_DEV_MODE_ENV_KEY = "ZCODE_CUA_DEV_MODE";

export type ZCodeRuntimeEnv = "development" | "production" | "test";

type EnvRecord = Record<string, string | undefined>;

export function isCuaDevModeRequested(env: EnvRecord = process.env): boolean {
  const explicit = env[ZCODE_CUA_DEV_MODE_ENV_KEY]?.trim().toLowerCase();
  return explicit === "1" || explicit === "true" || explicit === "on";
}

export function isZCodeCuaInternalFeatureEnabled(env: EnvRecord = process.env): boolean {
  // CUA 现已默认打包进正式版（plugin staged + Helper enabled），不再需要显式 env flag。
  // DEV_MODE 仍然 implied（开发一键），PRODUCT_HELPER=0/off/false 可显式关闭。
  if (isCuaDevModeRequested(env)) return true;
  const explicit = env[ZCODE_CUA_PRODUCT_HELPER_ENV_KEY]?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false" || explicit === "off") return false;
  return true;
}

const SANITIZED_RUNTIME_ENV_KEYS = [
  "NODE_ENV",
  "ELECTRON_RUN_AS_NODE",
  "NODE_NO_WARNINGS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  ZCODE_REMOTE_HTTP_PROXY_ENV_KEY,
  ZCODE_REMOTE_NO_PROXY_ENV_KEY,
  // CUA broker socket 是只该给目标 zcode-cua MCP server 的连接材料（由 desktop/CLI 在
  // 解析该 server 时定向注入其 env）。绝不能随 agent 全局 env 泄漏给其它 MCP server / Bash / tool
  // 子进程 —— 否则同 agent 内的恶意 MCP 或被 prompt-injection 触发的命令能直接驱动
  // 已授权 Helper（confused-deputy）。这里统一从所有子进程 env 剔除；zcode-cua server 的定向
  // env 注入在 buildMcpStdioEnv 之后 spread，因此仍能拿到（见 adapters/mcp StdioClientTransport）。
  ZCODE_CUA_BROKER_SOCKET_ENV_KEY,
  // 遗留 bearer token：当前 broker 是 identity 模式（socket + authority，无口令，见
  // captureZCodeCuaBrokerCredentials），本进程不再产生也不再消费它。仍然剔除，因为用户机上
  // 可能装着旧版 Helper —— 那些版本认 bearer token，一旦这个变量随 agent 全局 env 漏给别的
  // MCP server / Bash 子进程，同一个 confused-deputy 又成立。剔除一个已不用的键是零成本的。
  "ZCODE_CUA_PERMISSION_BROKER_TOKEN",
  "ZCODE_CUA_PERMISSION_BROKER_REFRESH_MARKER",
  "ZCODE_CUA_PLUGIN_AUTHORITY",
  // 官方命令端点的地址与 token 属于某一个 session，由 agent 定向注入；从父进程继承来的
  // 值（例如嵌套运行的 agent）一律剔除，避免一个 session 拿着另一个 session 的 token。
  ZCODE_OFFICIAL_ENDPOINT_ENV_KEY,
  ZCODE_OFFICIAL_ENDPOINT_TOKEN_ENV_KEY,
  // PaySwap broker 五键凭据组（契约 w2-01 §4.3(1)）：只该给官方 PaySwap MCP 子进程的连接/
  // 响应验证材料（由 bootstrap 的受信注入路径定向注入其 env，reference-identity 门）。绝不能
  // 随 agent 全局 env 泄漏给其它 MCP server / Bash / tool 子进程 —— 同 agent 内的恶意 MCP 或
  // 被 prompt-injection 触发的命令能据此驱动已授权 broker / 冒充 endpoint（confused-deputy）。
  // 两个 rev-2 新键同样剔除：公钥与 host id 不秘密，但拿到它们的兄弟至少能对真子进程尝试
  // endpoint 冒充 —— 剔除使凭据组的交付面恰好一个进程。注入在剔除之后落地（§4.3(2)）。
  PAYSWAP_BROKER_SOCKET_ENV_KEY,
  PAYSWAP_BROKER_TOKEN_ENV_KEY,
  PAYSWAP_BROKER_INSTANCE_ID_ENV_KEY,
  PAYSWAP_BROKER_HOST_ID_ENV_KEY,
  PAYSWAP_BROKER_VERIFY_KEY_ENV_KEY,
  // ADR-13 D13.9：helper 供给键是 host-only 运维面（二进制位置 + 期望 SHA-256），与五键
  // 同款剔除 —— 不得随子进程 env 传播（子进程对 helper 的存在/位置无任何合法需求）。
  PAYSWAP_BROKER_HELPER_PATH_ENV_KEY,
  PAYSWAP_BROKER_HELPER_SHA256_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
  // Agent OTLP Endpoint/Auth/Identity 只属于 CLI telemetry bootstrap，不能继续泄漏给
  // Bash、MCP 或模型工具子进程。sanitize 前会捕获到本进程私有 Map，供 Agent 启动边界读取。
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_EXPORTER_OTLP_COMPRESSION",
  "ZCODE_MODEL_TELEMETRY_ENABLED",
  "ZCODE_TELEMETRY_DEVICE_MID",
  // 历史身份变量不再受支持，但仍须从所有子进程环境剔除，避免旧配置把原始账号
  // 或可伪造 hash 泄漏给 Host、Bash 与 MCP。
  "ZCODE_TELEMETRY_USER_ID",
  "ZCODE_TELEMETRY_USER_ID_HASH",
  "ZCODE_TELEMETRY_USER_SUBJECT_ID",
  "ZCODE_TELEMETRY_IDENTITY_STATE",
  "ZCODE_TELEMETRY_RUNTIME_SURFACE",
  "ZCODE_TELEMETRY_RUNTIME_DISTRIBUTION",
] as const;

const NON_TOOL_PASSTHROUGH_RUNTIME_ENV_KEYS = [
  "NODE_ENV",
  "ELECTRON_RUN_AS_NODE",
  "NODE_NO_WARNINGS",
  // CUA broker 凭据不得经 tool-env-passthrough 恢复到 Bash/tool 子进程（否则等于绕过上面的剔除）。
  ZCODE_CUA_BROKER_SOCKET_ENV_KEY,
  "ZCODE_CUA_PERMISSION_BROKER_REFRESH_MARKER",
  "ZCODE_CUA_PLUGIN_AUTHORITY",
  ZCODE_OFFICIAL_ENDPOINT_ENV_KEY,
  ZCODE_OFFICIAL_ENDPOINT_TOKEN_ENV_KEY,
  ZCODE_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  ZCODE_REMOTE_HTTP_PROXY_ENV_KEY,
  ZCODE_REMOTE_NO_PROXY_ENV_KEY,
  // PaySwap 五键同款双表纪律（契约 §4.3(1) rev 2a，F5）：只进 strip list 不进 blocklist
  // 会重新打开上游注释警告的 confused-deputy 旁路 —— Bash/tool 子进程不得经 passthrough
  // 恢复任何 PAYSWAP_BROKER_* 键。
  PAYSWAP_BROKER_SOCKET_ENV_KEY,
  PAYSWAP_BROKER_TOKEN_ENV_KEY,
  PAYSWAP_BROKER_INSTANCE_ID_ENV_KEY,
  PAYSWAP_BROKER_HOST_ID_ENV_KEY,
  PAYSWAP_BROKER_VERIFY_KEY_ENV_KEY,
  // ADR-13 D13.9：helper 供给键同款双表纪律 —— tool-env-passthrough 亦不得恢复。
  PAYSWAP_BROKER_HELPER_PATH_ENV_KEY,
  PAYSWAP_BROKER_HELPER_SHA256_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
] as const;

const SANITIZED_PACKAGE_MANAGER_ENV_PATTERN =
  /^(npm_config|yarn|pnpm)_(http_proxy|https_proxy|proxy|all_proxy|no_proxy|cafile|ca)$/i;

export function normalizeZCodeRuntimeEnv(value: string | undefined): ZCodeRuntimeEnv | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "development" || normalized === "production" || normalized === "test") {
    return normalized;
  }
  return undefined;
}

export function resolveZCodeRuntimeEnv(
  env: Record<string, string | undefined>,
  fallback: ZCodeRuntimeEnv = "production",
): ZCodeRuntimeEnv {
  return normalizeZCodeRuntimeEnv(env[ZCODE_RUNTIME_ENV_KEY]) ?? fallback;
}

// Exported so services/node.ts can inject the Helper's plugin authority into the agent spawn env
// (mirrors feat; the agent-side plugin host verifies the broker authority via this env var).
export const ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY = "ZCODE_CUA_PLUGIN_AUTHORITY";

interface CapturedCuaBrokerCredentials {
  socket: string;
  pluginAuthority: string;
  refreshMarker?: string;
}

let capturedCuaBrokerCredentials: Readonly<CapturedCuaBrokerCredentials> | undefined;
let capturedPayswapBrokerCredentials: Readonly<PayswapBrokerCredentialTuple> | undefined;
const capturedZCodeAgentTelemetryEnv: Record<string, string> = {};

// CUA broker socket 会被上面的 sanitize 从子进程 env 中剔除（confused-deputy 防护 —— 不能让
// 其它 MCP server / Bash / tool 子进程直接驱动已授权 Helper）。但 CLI 入口在 bootstrap
// 解析全局 ~/.zcode/cli/config.json 里的 `zcode-cua` server 之前就会先 sanitize process.env，导致
// 定向注入时已经读不到凭据 → 全局 zcode-cua 回退 `--backend auto`，让 Python/uvx 成为 TCC 主体
// （fail-open，违反 "Python/uvx must never become the implicit permission owner"）。因此在剔除前把
// 凭据捕获进本进程私有存储，只经 getCapturedZCodeCuaBrokerCredentials() 暴露给 bootstrap 的定向
// 注入路径，绝不写回任何子进程 env。
function captureZCodeCuaBrokerCredentials(env: Record<string, string | undefined>): void {
  const socket = env[ZCODE_CUA_BROKER_SOCKET_ENV_KEY]?.trim();
  const pluginAuthority = env[ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]?.trim();
  const refreshMarker = env["ZCODE_CUA_PERMISSION_BROKER_REFRESH_MARKER"]?.trim();
  // 连接没有口令：socket + authority（config-provenance 随机数）同批出现才构成有效凭据组；
  // 半组说明上游注入不完整或正在轮换。
  if (socket && pluginAuthority) {
    capturedCuaBrokerCredentials = Object.freeze({
      socket,
      pluginAuthority,
      ...(refreshMarker ? { refreshMarker } : {}),
    });
    return;
  }
  if (socket || pluginAuthority) {
    // 发现半组凭据说明上游注入不完整或正在轮换；清掉旧快照并 fail-closed，不能复用另一半。
    capturedCuaBrokerCredentials = undefined;
  }
}

function captureZCodeAgentTelemetryEnv(env: Record<string, string | undefined>): void {
  Object.assign(capturedZCodeAgentTelemetryEnv, readZCodeAgentTelemetryEnv(env));
}

// PaySwap 五键凭据组会被上面的 sanitize 从子进程 env 剔除（§4.3(1) 双表纪律），但
// __zcode-plugin-host 派发链需要在本进程内恢复它们（§4.4(1) capture-before-sanitization，
// CUA 快照模式的五键推广）。all-or-nothing（§4.4(1)）：任何一个 PAYSWAP_BROKER_* 键出现
// 而组不完整/形状非法 → 清空快照并 fail-closed —— 半组凭据永不启动（:171-174 纪律）；
// 一个键都没出现 → 快照不动（与 CUA 捕获一致）。快照只经
// readCapturedPayswapBrokerCredentials() 暴露给受信注入/启动断言路径，绝不写回任何子进程 env。
function capturePayswapBrokerCredentials(env: Record<string, string | undefined>): void {
  if (!hasAnyPayswapBrokerEnvKey(env)) return;
  const tuple = readPayswapBrokerCredentialTupleFromEnv(env);
  capturedPayswapBrokerCredentials = tuple ? Object.freeze({ ...tuple }) : undefined;
}

/**
 * 只提取供 Agent telemetry bootstrap 使用的配置。宿主可在经过通用 env 清洗后，
 * 将这组值定向传给 host/Agent；不得把它并入 Bash/MCP 的 tool env。
 */
export function readZCodeAgentTelemetryEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const telemetryEnv: Record<string, string> = {};
  for (const key of SANITIZED_RUNTIME_ENV_KEYS) {
    if (!isZCodeAgentTelemetryEnvKey(key)) continue;
    const value = env[key]?.trim();
    if (value) telemetryEnv[key] = value;
  }
  return telemetryEnv;
}

export function getCapturedZCodeAgentTelemetryEnv(): Record<string, string> {
  return { ...capturedZCodeAgentTelemetryEnv };
}

export function getCapturedZCodeCuaBrokerCredentials(): {
  socket: string | undefined;
  pluginAuthority: string | undefined;
  refreshMarker?: string;
} {
  return capturedCuaBrokerCredentials
    ? { ...capturedCuaBrokerCredentials }
    : { socket: undefined, pluginAuthority: undefined };
}

// 仅供测试重置进程内捕获状态。
export function resetCapturedZCodeCuaBrokerCredentialsForTest(): void {
  capturedCuaBrokerCredentials = undefined;
}

/**
 * 从给定 env 读取 PaySwap 五键凭据组（纯函数）：五键齐全且逐键形状合法 → tuple；
 * 部分出现 / 形状非法 / 全缺 → null（§4.4(1) all-or-nothing，fail-closed）。
 */
export function getCapturedPayswapBrokerCredentials(
  env: Record<string, string | undefined>,
): PayswapBrokerCredentialTuple | null {
  return readPayswapBrokerCredentialTupleFromEnv(env);
}

/** 进程内快照（capture-before-sanitization 落下的组）；无有效快照 → null。 */
export function readCapturedPayswapBrokerCredentials(): PayswapBrokerCredentialTuple | null {
  return capturedPayswapBrokerCredentials
    ? { ...capturedPayswapBrokerCredentials }
    : null;
}

// 仅供测试重置进程内捕获状态。
export function resetCapturedPayswapBrokerCredentialsForTest(): void {
  capturedPayswapBrokerCredentials = undefined;
}

// ADR-13 D13.9 helper 供给键（host-only 运维面：二进制位置 + 期望 SHA-256）同款
// capture-before-sanitization。桌面 main 在 host spawn env 里显式下发
// （brokerPeerHelperSupply 的 digest 验证供给）；CLI 入口的 in-place 清洗把两键从
// process.env 剔除（双表纪律 —— 不进任何子进程 env），而进程内 lazy boot 的 relay
// 解析（resolveDefaultPeerRelayHelper 读 process.env）发生在清洗之后：没有本快照，
// dev 桌面链的 helper 供给永远到不了 boot（win32 fallback 自探针结构性缺席 →
// degraded_refusing，2026-11-17 native-Windows live 实测）。SEA 链不经此快照
// （ensureSeaPayswapBrokerPeerHelper 在注入位从 SEA manifest 重注入，operator-wins
// 顺序：本快照展布在 SEA 注入之后）。捕获条件 = 两键齐备且 sha256 形状合法
// （与 resolveDefaultPeerRelayHelper 同门槛）；半供给/非法形状 → 快照清空
// fail-closed；两键全缺 → 快照不动（与五键/CUA 捕获一致）。快照只经
// readCapturedPayswapBrokerHelperSupply() 暴露给宿主启动边界，绝不写回任何子进程 env。
const PAYSWAP_BROKER_HELPER_SHA256_SHAPE = /^[0-9a-f]{64}$/;

let capturedPayswapBrokerHelperSupply: { path: string; sha256: string } | undefined;

function capturePayswapBrokerHelperSupply(env: Record<string, string | undefined>): void {
  const helperPath = env[PAYSWAP_BROKER_HELPER_PATH_ENV_KEY]?.trim();
  const helperSha256 = env[PAYSWAP_BROKER_HELPER_SHA256_ENV_KEY]?.trim();
  if (!helperPath && !helperSha256) return;
  capturedPayswapBrokerHelperSupply =
    helperPath && helperSha256 && PAYSWAP_BROKER_HELPER_SHA256_SHAPE.test(helperSha256)
      ? Object.freeze({ path: helperPath, sha256: helperSha256.toLowerCase() })
      : undefined;
}

/** 宿主启动边界读取（lazy boot 的 relay 供给）；无有效快照 → null。 */
export function readCapturedPayswapBrokerHelperSupply(): Record<string, string> | null {
  return capturedPayswapBrokerHelperSupply
    ? {
        [PAYSWAP_BROKER_HELPER_PATH_ENV_KEY]: capturedPayswapBrokerHelperSupply.path,
        [PAYSWAP_BROKER_HELPER_SHA256_ENV_KEY]: capturedPayswapBrokerHelperSupply.sha256,
      }
    : null;
}

// 仅供测试重置进程内捕获状态。
export function resetCapturedPayswapBrokerHelperSupplyForTest(): void {
  capturedPayswapBrokerHelperSupply = undefined;
}

export {
  capturePayswapChainToolsBridgeCredentialsAtStartup,
  clearCapturedPayswapChainToolsBridgeCredentials,
  isPayswapChainToolsBridgeCaptureSealed,
  readCapturedPayswapChainToolsBridgeCredentials,
  readCapturedPayswapChainToolsBridgeEnv,
  resetCapturedPayswapChainToolsBridgeCredentialsForTest,
};

export function resetCapturedZCodeAgentTelemetryEnvForTest(): void {
  for (const key of Object.keys(capturedZCodeAgentTelemetryEnv)) {
    delete capturedZCodeAgentTelemetryEnv[key];
  }
}

export function sanitizeZCodeRuntimeEnv<T extends Record<string, string | undefined>>(
  env: T,
): Record<string, string> {
  captureZCodeCuaBrokerCredentials(env);
  captureZCodeAgentTelemetryEnv(env);
  capturePayswapBrokerCredentials(env);
  capturePayswapBrokerHelperSupply(env);
  capturePayswapChainToolsBridgeCredentialsFromEnv(env);
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || shouldSanitizeZCodeRuntimeEnvKey(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function buildZCodeToolEnvPassthroughEnv(env: EnvRecord): Record<string, string> {
  const captured = readZCodeToolEnvPassthroughEnv(env);

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !shouldCaptureZCodeToolEnvPassthroughKey(key)) {
      continue;
    }
    captured[key] = value;
  }

  return stringifyZCodeToolEnvPassthroughEnv(captured);
}

export function readZCodeToolEnvPassthroughEnv(env: EnvRecord): Record<string, string> {
  const raw = env[ZCODE_TOOL_ENV_PASSTHROUGH_ENV_KEY];
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    const captured: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
        shouldCaptureZCodeToolEnvPassthroughKey(key)
      ) {
        captured[key] = value;
      }
    }
    return captured;
  } catch {
    return {};
  }
}

export function sanitizeZCodeRuntimeEnvInPlace(env: Record<string, string | undefined>): void {
  captureZCodeCuaBrokerCredentials(env);
  captureZCodeAgentTelemetryEnv(env);
  capturePayswapBrokerCredentials(env);
  capturePayswapBrokerHelperSupply(env);
  capturePayswapChainToolsBridgeCredentialsFromEnv(env);
  for (const key of Object.keys(env)) {
    if (shouldSanitizeZCodeRuntimeEnvKey(key)) {
      delete env[key];
    }
  }
}

function isZCodeAgentTelemetryEnvKey(key: string): boolean {
  return (
    key.startsWith("OTEL_") ||
    key.startsWith("ZCODE_TELEMETRY_") ||
    key === "ZCODE_MODEL_TELEMETRY_ENABLED"
  );
}

export function shouldSanitizeZCodeRuntimeEnvKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  return (
    SANITIZED_RUNTIME_ENV_KEYS.some((candidate) => candidate === upperKey) ||
    SANITIZED_PACKAGE_MANAGER_ENV_PATTERN.test(key)
  );
}

export function shouldCaptureZCodeToolEnvPassthroughKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  if (isZCodeAgentTelemetryEnvKey(upperKey)) {
    return false;
  }
  if (NON_TOOL_PASSTHROUGH_RUNTIME_ENV_KEYS.some((candidate) => candidate === upperKey)) {
    return false;
  }
  return shouldSanitizeZCodeRuntimeEnvKey(key);
}

function stringifyZCodeToolEnvPassthroughEnv(
  captured: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(captured).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) {
    return {};
  }
  return {
    [ZCODE_TOOL_ENV_PASSTHROUGH_ENV_KEY]: JSON.stringify(Object.fromEntries(entries)),
  };
}
