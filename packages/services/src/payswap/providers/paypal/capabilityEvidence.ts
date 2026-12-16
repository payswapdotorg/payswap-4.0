/**
 * PaySwap P8 wave J continuation —— PayPal 写能力证据端口（J-FIX-1 架构的 PayPal
 * 落地；TL handoff 2026-12-13 §6「PayPal production capability evidence」）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **证据源 = 已记载 provider 专属面（绝不发明 Stripe 等价旗）**：
 *    - **scope 列表**（P-5/P-6 已记载：token 应答的 `scope` 字段"shows all
 *      available permissions for your app"，developer.paypal.com/apps-scopes-
 *      and-credentials，accessed 2026-12-13）→ 含 `https://uri.paypal.com/
 *      services/payments/payouts` ⇒ `payouts.create` enabled（documented-fact
 *      reason 引注）；scope 缺席该权限 ⇒ 无条目（unknown = 诚实缺席）。未映射
 *      scope（读面 reporting/disputes 等）不产写条目 —— 读半已由 P3 数据面行使。
 *    - **balances 币种锚**（P-7 已记载：/v1/reporting/balances 应答 per-currency
 *      balance，accessed 2026-12-13）→ 条目级 `currencyAllow`（PayPal 无单值
 *      default_currency —— 币种权威随条目走，schema 5.1.0）。
 *    - **身份**（P-10 已记载：/v1/identity/openidconnect/userinfo 的 `user_id`）
 *      → providerAccountId（读不到 = null，诚实缺席 —— J-FIX-3 入账权威需要它）。
 * 2. **通道 = 既有托管代理（零新增托管面）**：token 铸造走 v1.2 `post` 代理
 *    （Basic 从两命名槽现读；**token 应答体瞬态过桌面 —— 只提取 scope，access_token
 *    即弃**，v1.2 已验收边界）；balances/userinfo 走 v1.3 `tokenGet` 代理
 *    （token+GET 全服务端，token 零出托管）。秘密只存在于托管槽。
 * 3. **结局映射**：401（P-4 已记载形状）→ `auth-failed`；200 + 官方面齐全 →
 *    `evidenced`；非 200 / 非 JSON / 面畸形 → `unavailable`（unknown ≠ failed；
 *    all-or-nothing）。userinfo/balances 读失败降级为 null/无 currencyAllow
 *    （各自独立、不拖垮整体证据 —— 它们是补充面，scope 是主面）。
 * 4. **凭据类别 = unknown（诚实）**：client-credentials 对无 secret/restricted
 *    分类学；操作级权威由 scope 映射承载（unknown 类别在推导中不做保守下压 ——
 *    restricted 的语义专属于「有类别证据而写权限未证」的键）。
 * 5. **零秘密外泄**：slot 名非秘密（provider + 随机连接 id + 种类）；access_token
 *    瞬态、不日志、不持久化、不进证据。
 */

import type { PayswapWriteCapabilityEvidence } from "../../capability/writeCapabilityEvidence.js";

/** P-3：sandbox/live 是不同环境不同基址（token 与数据同基）。 */
function paypalApiBase(mode: "test" | "live"): string {
  return mode === "test" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
}

/** P-5：payouts 的 scope URI（唯一映射到 P8 写操作的 PayPal scope）。 */
/** P-5：payouts 的 scope URI（两种已记载/在野形式 —— LIVE 实证 2026-12-13：真实
 *  sandbox app 的 token 应答携带**短形式** `.../payments/payouts`，文档 scope 表
 *  是**长形式** `.../services/payments/payouts`；两形式同义，都映射）。 */
const PAYOUTS_SCOPES = [
  "https://uri.paypal.com/services/payments/payouts",
  "https://uri.paypal.com/payments/payouts",
] as const;

export interface PayswapPaypalCapabilityEvidenceDependencies {
  /** v1.2 token 铸造代理（Basic 从两槽现读；应答体 = 官方 token JSON）。 */
  readonly post: (url: string, userSlot: string, passSlot: string, body: string) => Promise<{ status: number; body: string }>;
  /** v1.3 token+GET 代理（token 服务端换取并使用 —— 零 token 出托管）。 */
  readonly tokenGet: (tokenUrl: string, userSlot: string, passSlot: string, dataUrl: string) => Promise<{ status: number; body: string }>;
}

export interface PaypalCapabilityEvidenceInput {
  readonly providerId: string;
  readonly mode: "test" | "live";
  readonly clientIdSlot: string;
  readonly clientSecretSlot: string;
}

export type PaypalCapabilityEvidenceOutcome =
  | { readonly kind: "evidenced"; readonly evidence: PayswapWriteCapabilityEvidence }
  | { readonly kind: "auth-failed"; readonly detail: string }
  | { readonly kind: "unavailable"; readonly detail: string };

function parseJsonBody(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** token 应答的 scope 列表（OAuth 空格分隔；P-5/P-6 已记载面）。 */
function parseScope(body: Record<string, unknown>): string[] | null {
  const scope = body.scope;
  if (typeof scope !== "string" || scope.trim().length === 0) return null;
  return scope.split(/\s+/).filter((entry) => entry.length > 0);
}

/** balances 信封的币种列表（P-7 形状：balances[].currency；畸形 = null）。 */
function parseBalanceCurrencies(body: Record<string, unknown>): string[] | null {
  const envelopes = body.balances;
  if (!Array.isArray(envelopes)) return null;
  const currencies = new Set<string>();
  for (const raw of envelopes) {
    if (typeof raw !== "object" || raw === null) return null;
    const currency = (raw as { currency?: unknown }).currency;
    if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return null;
    currencies.add(currency);
  }
  return [...currencies].sort();
}

/** userinfo 的 user_id（P-10 形状：非空字符串；畸形 = null）。 */
function parseUserId(body: Record<string, unknown>): string | null {
  const userId = body.user_id;
  return typeof userId === "string" && userId.trim().length > 0 ? userId : null;
}

/**
 * 创建 PayPal 写能力证据端口。结局映射与装配防线见文件头法则；access_token 瞬态
 * 即弃；slot 名是唯一的宿主可见凭据引用（非秘密）。
 */
export function createPaypalCapabilityEvidencePort(
  dependencies: PayswapPaypalCapabilityEvidenceDependencies,
): (input: PaypalCapabilityEvidenceInput) => Promise<PaypalCapabilityEvidenceOutcome> {
  return async (input: PaypalCapabilityEvidenceInput): Promise<PaypalCapabilityEvidenceOutcome> => {
    if (input.providerId !== "paypal") {
      throw new Error(
        `The PayPal capability-evidence port received a request for provider '${input.providerId}'; check the host wiring.`,
      );
    }
    const base = paypalApiBase(input.mode);

    // ---- 主面：token 铸造 + scope 列表（P-1/P-4/P-5/P-6）----
    // access_token 瞬态：只提取 scope，token 本体即弃（永不存储/日志/投影）。
    let scopeList: string[];
    try {
      const mint = await dependencies.post(
        `${base}/v1/oauth2/token`,
        input.clientIdSlot,
        input.clientSecretSlot,
        "grant_type=client_credentials",
      );
      if (mint.status === 401) {
        return {
          kind: "auth-failed",
          detail: "PayPal rejected the client credentials (HTTP 401 invalid_client on the token exchange).",
        };
      }
      if (mint.status !== 200) {
        return {
          kind: "unavailable",
          detail: `PayPal answered HTTP ${mint.status} on the token exchange; no capability evidence.`,
        };
      }
      const parsed = parseJsonBody(mint.body);
      if (parsed === null) {
        return {
          kind: "unavailable",
          detail: "The PayPal token exchange returned a malformed (non-JSON) body; no capability evidence.",
        };
      }
      const accessToken =
        typeof parsed.access_token === "string" && parsed.access_token.length > 0 ? parsed.access_token : null;
      if (accessToken === null) {
        return {
          kind: "unavailable",
          detail: "The PayPal token exchange returned no access token; no capability evidence.",
        };
      }
      const scope = parseScope(parsed);
      if (scope === null) {
        return {
          kind: "unavailable",
          detail: "The PayPal token response carries no scope list (documented face absent); no capability evidence.",
        };
      }
      scopeList = scope;
    } catch (error) {
      return {
        kind: "unavailable",
        detail: `The PayPal token-exchange proxy failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const payoutScopePresent = PAYOUTS_SCOPES.some((scope) => scopeList.includes(scope));

    // ---- 补充面：balances 币种锚（P-7，v1.3 代理 —— token 零出托管）----
    let currencyAllow: string[] | undefined;
    try {
      const balances = await dependencies.tokenGet(
        `${base}/v1/oauth2/token`,
        input.clientIdSlot,
        input.clientSecretSlot,
        `${base}/v1/reporting/balances`,
      );
      if (balances.status === 200) {
        const parsed = parseJsonBody(balances.body);
        if (parsed !== null) {
          const currencies = parseBalanceCurrencies(parsed);
          if (currencies !== null && currencies.length > 0) currencyAllow = currencies;
        }
      }
      // 非 200 / 畸形 → currencyAllow 缺席（条目或被 skip —— 诚实缺席，不拖垮主面）。
    } catch {
      // 同上：补充面失败不拖垮主面。
    }

    // ---- 补充面：身份（P-10，v1.3 代理）—— LIVE 实证 2026-12-13：`?schema=openid`
    // 查询参数必需（参考页的样例调用形态）；缺参时端点不产 user_id。
    let providerAccountId: string | null = null;
    try {
      const userinfo = await dependencies.tokenGet(
        `${base}/v1/oauth2/token`,
        input.clientIdSlot,
        input.clientSecretSlot,
        `${base}/v1/identity/openidconnect/userinfo?schema=openid`,
      );
      if (userinfo.status === 200) {
        const parsed = parseJsonBody(userinfo.body);
        if (parsed !== null) providerAccountId = parseUserId(parsed);
      }
    } catch {
      // 身份缺席 = providerAccountId null（诚实）。
    }

    if (!payoutScopePresent && currencyAllow === undefined && providerAccountId === null) {
      // 主面无 payout 权限且两个补充面都缺席 —— 全空证据没有意义，如实 unavailable。
      return {
        kind: "unavailable",
        detail: "The PayPal token scope carries no payouts permission and neither the balances nor the identity face answered; no capability evidence.",
      };
    }

    const operations = payoutScopePresent
      ? [
          {
            operation: "payouts.create" as const,
            status: "enabled" as const,
            reason:
              "documented provider scope (payments/payouts — the docs scope table's services/payments/payouts form and the in-the-wild payments/payouts short form, developer.paypal.com/apps-scopes-and-credentials, accessed 2026-12-13)",
            ...(currencyAllow !== undefined ? { currencyAllow } : {}),
          },
        ]
      : [];

    return {
      kind: "evidenced",
      evidence: {
        providerId: "paypal",
        providerAccountId,
        credential: { class: "unknown" },
        defaultCurrency: null,
        country: null,
        operations,
      },
    };
  };
}
