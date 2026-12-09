/**
 * PaySwap provider authSpec pins（从 account-connection.ts 拆出；architecture
 * max-file-lines 800 上限 —— 拆分而非策略例外，2026-12-08）。
 *
 * 法则（normative，与拆出前逐字一致）：operator-supplied-secret（key-prefix
 * 模式）与 client-credentials 两种 authSpec 形态；per-provider 官方事实 pin
 * （检索日期在案）；derivePayswapSecretKeyMode 无前缀匹配 = null（fail-closed）。
 * 秘密种类闭集（PayswapPspSecretKind）本模块持有 —— 单向依赖。
 */

/** 秘密种类闭集（doc 05 §5；wire 类型随 authSpec 搬入本模块 —— 拆分去环）。 */
export const PAYSWAP_PSP_SECRET_KINDS = [
  "api-key",
  "client-id",
  "client-secret",
  "refresh-token",
  "webhook-secret",
  "webhook-id",
] as const;

export type PayswapPspSecretKind = (typeof PAYSWAP_PSP_SECRET_KINDS)[number];
// ---------------------------------------------------------------------------
// authSpec（doc 05 §5 的 P2 子集：operator-supplied-secret + key-prefix）
// ---------------------------------------------------------------------------

/** key-prefix 模式区分的前缀表（证据源自 doc 04 的 per-provider 事实）。 */
export interface PayswapSecretModePrefix {
  readonly prefix: string;
  readonly mode: "test" | "live";
}

export interface PayswapOperatorSecretAuthSpec {
  readonly providerId: string;
  readonly acquisition: {
    readonly kind: "operator-supplied-secret";
    readonly label: string;
    /** 永远是占位符形态（doc 04 §0：never a real key）。 */
    readonly placeholder: string;
    /** 防御性模式；最终权威是 provider read-back。 */
    readonly formatCheck: RegExp;
    readonly modeDistinguishable: "key-prefix";
    readonly modePrefixes: readonly PayswapSecretModePrefix[];
  };
  readonly secretKinds: readonly PayswapPspSecretKind[];
  readonly revoke: "delete-local-only" | "delete-and-provider-deauthorize";
}

/**
 * Stripe authSpec（doc 04 §1 的事实，检索日期在案）：operator-supplied secret
 * key；sk（secret）/rk（restricted）× test/live 前缀区分模式；revoke =
 * delete-local-only。restricted key 优先（doc 04 §4 最小权限）。
 */
export const PAYSWAP_STRIPE_AUTH_SPEC: PayswapOperatorSecretAuthSpec = {
  providerId: "stripe",
  acquisition: {
    kind: "operator-supplied-secret",
    label: "Stripe secret key (restricted key preferred)",
    placeholder: "sk_live_<placeholder>",
    formatCheck: /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{16,}$/,
    modeDistinguishable: "key-prefix",
    modePrefixes: [
      { prefix: "sk_test_", mode: "test" },
      { prefix: "rk_test_", mode: "test" },
      { prefix: "sk_live_", mode: "live" },
      { prefix: "rk_live_", mode: "live" },
    ],
  },
  secretKinds: ["api-key"],
  revoke: "delete-local-only",
};

/**
 * P3 provider-facts pin 的形态（doc 04 §5 dated-evidence discipline 的 provider
 * 面 —— 与 protocols/ 的协议 pin 同纪律：每个编码事实都有官方 URL、检索日期与
 * 再验证清单；未证实的事实绝不入实现）。
 */
export interface PayswapProviderEvidencePin {
  readonly providerId: string;
  /** 官方证据面（全部 https；逐条对应 verifiedBoundaryFacts 的来源）。 */
  readonly officialSourceUrls: readonly string[];
  /** 全部事实的检索日期（ISO 8601 — 重检索时整体翻新并记录新日期）。 */
  readonly factsRetrievedAt: string;
  /** 已验证的边界事实（实现只允许编码这里列出的面）。 */
  readonly verifiedBoundaryFacts: readonly string[];
  /** 再验证清单（非空 = 有在案的关注面；适配器使用的前置条件）。 */
  readonly reverifyBeforeAdapterUse: readonly string[];
}

/**
 * Paystack 官方事实 pin（P3 provider half，检索 2026-11-20）：
 * - https://paystack.com/docs/api/authentication/ — Bearer SECRET_KEY；sk_test_/
 *   sk_live_（secret，backend-only）与 pk_test_/pk_live_（public，frontend-only，
 *   绝不作连接秘密）；无效凭据 401 Unauthorized；测试环境不处理结算。
 * - https://paystack.com/docs/api/ — base URL https://api.paystack.co（test/live
 *   同端点，键决定环境）；响应封套 {status: boolean, message, data}；金额为货币
 *   最小单位。
 * - https://paystack.com/docs/api/transfer-control/ — GET /balance「Fetch the
 *   available balance on your integration」→ data: [{currency, balance}]。
 * - https://paystack.com/docs/api/settlement/ — GET /settlement 条目含 integration
 *   数值 id（商户身份的唯一官方踪迹；测试模式不产生结算 —— 见再验证清单）。
 * 结构性缺口（typed 面，见 reverifyBeforeAdapterUse；ADR-P2-1 修订 2026-11-24）：
 * 官方 API 无 merchant/business self-identity 端点 —— `verified` 结局的
 * providerAccountId 对 Paystack 没有官方事实来源；官方 API reference 也无能力读回
 * 面。读回端口把成功的 balance 读回映射为 `verified` + `providerAccountId: null`
 * + `identityGap` + `capabilityGap`（凭据被认证是事实；身份与能力缺席是 typed 缺口
 * —— 401 的 expiry 证据不受影响）。
 */
export const PAYSWAP_PAYSTACK_EVIDENCE_PIN: PayswapProviderEvidencePin = {
  providerId: "paystack",
  officialSourceUrls: [
    "https://paystack.com/docs/api/authentication/",
    "https://paystack.com/docs/api/",
    "https://paystack.com/docs/api/transfer-control/",
    "https://paystack.com/docs/api/settlement/",
  ],
  factsRetrievedAt: "2026-11-20",
  verifiedBoundaryFacts: [
    "Authorization: Bearer SECRET_KEY (secret key, backend API requests only; the public key pk_* is frontend-only and never a connection secret)",
    "Base URL https://api.paystack.co for both test and live environments; the key determines the environment",
    "Secret key prefixes sk_test_ (test) and sk_live_ (live)",
    "Unauthenticated/invalid requests fail with HTTP 401 Unauthorized",
    "JSON response envelope {status: boolean, message: string, data: ...}; amounts in currency subunits",
    "GET /balance fetches the available balance on the integration (data: [{currency, balance}])",
    "GET /settlement items carry an integration numeric id; settlements are not processed in test mode",
    "No merchant/business self-identity endpoint exists in the official API reference (checked 2026-11-20)",
    "No capability/features/permissions/requirements read-back resource exists in the official API reference (https://paystack.com/docs/api/ — all 32 resource groups enumerated; checked 2026-11-24)",
  ],
  reverifyBeforeAdapterUse: [
    "Merchant/integration self-identity endpoint: none in the official API reference as of 2026-11-20 — when officially published, map the balance read-back's verified outcome to the official identifier instead of the typed identity gap",
    "Capability read-back surface: none in the official API reference as of 2026-11-24 — when officially published, capture it as capability evidence instead of declaring capabilityGap",
    "Paystack-Version header / API versioning: not documented on the official authentication page as of 2026-11-20",
    "/balance currency coverage beyond the documented NGN samples",
  ],
};

/**
 * Paystack authSpec（P3 provider half；PAYSWAP_PAYSTACK_EVIDENCE_PIN 的事实，
 * 检索 2026-11-20 在案）：operator-supplied secret key；sk_test_/sk_live_ 前缀
 * 区分模式；public key（pk_*）是 frontend-only —— 绝不是连接秘密（formatCheck
 * 拒绝）；revoke = delete-local-only（官方 deauthorize 面未证实 —— 不发明）。
 */
/** Paystack 官方事实 pin（P3 provider half + P8 §5 修订 2026-12-08）：
 *  - sk_ 系列密钥（test/live 全权）—— facts paystack-write.md §9（检索
 *    2026-12-08）；
 *  - **rk_ 系列受限密钥（test/live + 资源级 read/write scope）**—— 官方
 *    「Restricted API keys」：mode 由 rk_ 前缀承载；scope 由密钥侧的
 *    capability evidence 承担（write 缺位 → provider 403 → typed
 *    provider_permission_denied，零绕过）。P8 §5 lane 请求（Worker 3 报告）
 *    + TL 裁决 2026-12-08。
 */
export const PAYSWAP_PAYSTACK_AUTH_SPEC: PayswapOperatorSecretAuthSpec = {
  providerId: "paystack",
  acquisition: {
    kind: "operator-supplied-secret",
    label: "Paystack secret key",
    placeholder: "sk_live_<placeholder>",
    formatCheck: /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{10,}$/,
    modeDistinguishable: "key-prefix",
    modePrefixes: [
      { prefix: "sk_test_", mode: "test" },
      { prefix: "sk_live_", mode: "live" },
      { prefix: "rk_test_", mode: "test" },
      { prefix: "rk_live_", mode: "live" },
    ],
  },
  secretKinds: ["api-key"],
  revoke: "delete-local-only",
};

/**
 * PayPal 官方事实 pin（P3 provider half，检索 2026-11-20）：
 * - https://developer.paypal.com/api/rest/authentication/ — OAuth2 client
 *   credentials：POST /v1/oauth2/token（sandbox 官方示例 base
 *   https://api-m.sandbox.paypal.com），HTTP Basic（CLIENT_ID:CLIENT_SECRET 的
 *   Base64），form body grant_type=client_credentials；token 响应字段
 *   {scope, access_token, token_type: "Bearer", app_id, expires_in, nonce}；
 *   后续调用 Bearer ACCESS-TOKEN；过期则重取。
 * - https://developer.paypal.com/api/rest/ — 凭据经 Developer Dashboard
 *   「Apps & Credentials」取得（「Copy the client ID and client secret」）；
 *   client id 标识 app、client secret 认证 client id；官方不记载凭据字符模式。
 * - https://developer.paypal.com/api/rest/requests/ — 服务 URL 官方直接记载
 *   （检索 2026-11-21）："The URL to the API service is either: Sandbox.
 *   https://api-m.sandbox.paypal.com — Live. https://api-m.paypal.com"。
 * - https://developer.paypal.com/api/rest/test-go-live/ — 官方 go-live 清单：
 *   换基址（sandbox → live host）+ 换 live 凭据。
 * - https://developer.paypal.com/api/identity/v1/ — 官方 identity 面是
 *   OpenID Connect userinfo（/v1/identity/openidconnect/userinfo），其 scopes
 *   绑定 client ID —— client_credentials token 可达性官方未证实，不采用。
 * **身份面决策**：token 响应的 app_id 是官方记载的非秘密 app 标识 —— PayPal
 * 读回 = token 交换本身，verified{providerAccountId: app_id}（与 Paystack 的
 * 结构性身份缺口相反，PayPal 有官方身份面）。
 */
export const PAYSWAP_PAYPAL_EVIDENCE_PIN: PayswapProviderEvidencePin = {
  providerId: "paypal",
  officialSourceUrls: [
    "https://developer.paypal.com/api/rest/authentication/",
    "https://developer.paypal.com/api/rest/",
    "https://developer.paypal.com/api/identity/v1/",
    "https://developer.paypal.com/api/rest/requests/",
    "https://developer.paypal.com/api/rest/test-go-live/",
  ],
  factsRetrievedAt: "2026-11-20",
  verifiedBoundaryFacts: [
    "OAuth2 client credentials: POST /v1/oauth2/token with HTTP Basic auth (CLIENT_ID:CLIENT_SECRET Base64) and form body grant_type=client_credentials",
    "Token response fields: {scope, access_token, token_type: \"Bearer\", app_id, expires_in (seconds), nonce}",
    "Subsequent API calls carry Authorization: Bearer ACCESS-TOKEN; on expiry request a new token",
    "Credentials are created in the Developer Dashboard (Apps & Credentials: client ID identifies the app, client secret authenticates it); no official character-pattern documentation for either value",
    "Service URLs are directly documented on the official API requests page (retrieved 2026-11-21): \"The URL to the API service is either: Sandbox. https://api-m.sandbox.paypal.com — Live. https://api-m.paypal.com\"; the official go-live checklist (developer.paypal.com/api/rest/test-go-live) instructs switching the base URL from the sandbox host to https://api-m.paypal.com",
    "The official identity surface is the OpenID Connect userinfo endpoint (/v1/identity/openidconnect/userinfo) with scopes bound to the client ID — client_credentials reachability is NOT officially evidenced",
    "No capability/features/permissions/requirements read-back endpoint exists in the official REST API documentation (https://developer.paypal.com/api/rest/; checked 2026-11-24) — the token response's scope list is informational and has no officially documented mapping to merchant capabilities",
  ],
  reverifyBeforeAdapterUse: [
    "client_credentials access to identity/userinfo surfaces: not officially evidenced as of 2026-11-20 — do not adopt without official documentation",
    "Capability read-back surface / an official scope-to-capability mapping: none as of 2026-11-24 — do not derive capability evidence from token scopes without official documentation; until then the read-back declares capabilityGap",
    "Client id/secret character patterns: not officially documented — keep formatCheck permissive (non-whitespace) unless PayPal publishes a pattern",
  ],
};

/**
 * PayPal authSpec（P3 provider half；PAYSWAP_PAYPAL_EVIDENCE_PIN 的事实，检索
 * 2026-11-20 在案）：OAuth2 client credentials 凭据对（client-id + client-secret
 * 两个秘密种类，[0] = client-secret 主秘密）；模式 = operator-declared
 * （sandbox/live 各有独立 app 凭据，官方无前缀记载 —— 连接输入显式携带 mode，
 * 不猜）；revoke = delete-local-only（官方未证实 credential 自动撤销面）。
 */
export const PAYSWAP_PAYPAL_AUTH_SPEC: PayswapClientCredentialsAuthSpec = {
  providerId: "paypal",
  acquisition: {
    kind: "oauth-client-credentials",
    label: "PayPal REST API app credentials",
    clientIdLabel: "PayPal client ID",
    clientIdPlaceholder: "<client-id>",
    clientSecretLabel: "PayPal client secret",
    clientSecretPlaceholder: "<client-secret>",
    clientSecretFormatCheck: /^\S{8,}$/,
    apiBaseUrl: {
      test: "https://api-m.sandbox.paypal.com",
      live: "https://api-m.paypal.com",
    },
    tokenPath: "/v1/oauth2/token",
  },
  secretKinds: ["client-secret", "client-id"],
  revoke: "delete-local-only",
};

// ---------------------------------------------------------------------------
// client-credentials authSpec 形态（P3 provider half —— PayPal 首个落地；
// shared 头注释「oauth-authorization-code 与 client-credentials 形态随 P3 的
// provider 评估落地」的兑现）。
// ---------------------------------------------------------------------------

/** PayPal client-credentials 形态的 acquisition（凭据对 + 环境声明的端点面）。 */
export interface PayswapClientCredentialsAcquisition {
  readonly kind: "oauth-client-credentials";
  readonly label: string;
  readonly clientIdLabel: string;
  readonly clientIdPlaceholder: string;
  readonly clientSecretLabel: string;
  readonly clientSecretPlaceholder: string;
  /**
   * 防御性检查（client-secret）；最终权威是 provider read-back（token 交换）。
   * PayPal 官方文档不记载凭据字符模式 —— 本检查刻意宽松（非空、无空白），
   * 绝不编码未证实的格式事实。
   */
  readonly clientSecretFormatCheck: RegExp;
  /** 环境端点面（官方 server URL；token 请求 = base + tokenPath）。 */
  readonly apiBaseUrl: { readonly test: string; readonly live: string };
  readonly tokenPath: string;
}

/**
 * client-credentials authSpec：凭据对（client-id + client-secret，两个秘密种类）
 * 存凭据 store；模式不可由凭据值推导（sandbox/live 各有独立 app 凭据，官方无
 * 前缀记载）—— **operator-declared**：连接输入显式携带 mode，不猜。
 */
export interface PayswapClientCredentialsAuthSpec {
  readonly providerId: string;
  readonly acquisition: PayswapClientCredentialsAcquisition;
  /** 恰两种秘密；[0] = 主秘密（client-secret —— wire 认证的另一半经 clientId）。 */
  readonly secretKinds: readonly ["client-secret", "client-id"];
  readonly revoke: "delete-local-only";
}

export type PayswapAuthSpec = PayswapOperatorSecretAuthSpec | PayswapClientCredentialsAuthSpec;

/** client-credentials 形态的类型守卫（连接流按 acquisition.kind 分派的窄化面）。 */
export function isPayswapClientCredentialsAuthSpec(
  spec: PayswapAuthSpec,
): spec is PayswapClientCredentialsAuthSpec {
  return spec.acquisition.kind === "oauth-client-credentials";
}

/**
 * 按前缀推导连接模式（key-prefix 型规格）。无匹配前缀 → null（fail-closed：
 * 宁可拒绝，不可猜）。推导只是记录元数据；凭据有效性的最终权威是 provider
 * read-back（后续切片）。
 */
export function derivePayswapSecretKeyMode(
  secret: string,
  spec: PayswapOperatorSecretAuthSpec,
): "test" | "live" | null {
  const trimmed = secret.trim();
  const match = spec.acquisition.modePrefixes.find((entry) => trimmed.startsWith(entry.prefix));
  return match?.mode ?? null;
}

