/**
 * PaySwap P8 wave J continuation **J-FIX-2**（TL handoff 2026-12-13 §4）—— Stripe
 * 交易对象证据端口（`PayswapTransactionEvidencePort` 的 Stripe 落地）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **端口实现（全部只读 GET —— 绝不用真实退款请求探权限，handoff 纪律）**：
 *    `GET /v1/charges/{id}`（对象面：`id`/`status`/`captured`/`amount`/`amount_captured`/
 *    `amount_refunded`/`currency`/`payment_intent`，docs.stripe.com/api/charges/object，
 *    accessed 2026-12-13）+ `GET /v1/refunds?charge={id}`（pending 退款合计：
 *    `data[].status === "pending"` 的 amount 求和 —— provider 已收单未决，占用剩余
 *    可退额度）。两个面都在**本连接账户**的认证语境下读：跨账户 id 在该账户答 404
 *    —— 所有权由此诚实成立（owned = 读回可达）。
 * 2. **结局映射**：200 + faces 齐全 → `bound`（宿主投影）；404 → `unbound`
 *    （not-owned-or-unknown —— 无存在性泄露：不区分「别家的」与「不存在」）；
 *    **401 → `auth-failed`**（唯一凭据拒绝证据，语义与读回半一致）；403 →
 *    `unbound`（restricted key 无 charge 读权限 —— typed `insufficient-permission`
 *    语义，证据面如实缺席）；其余一切 → `unavailable`（unknown ≠ failed）。
 * 3. **faces strict 全有或全无**：对象面任一字段缺失/形状不符 → `unavailable`
 *    （永不带病采信）。金额字段 = minor-unit 整数 → decimal Money（host 的已验证
 *    minor-unit 表外币种 = `unavailable`）。
 * 4. **剩余可退 = captured − refunded − pending**（宿主侧算术在本端口完成 —— 门只
 *    比较）。未捕获（captured=false / amount_captured=0）→ `lifecyclePermitsRefund
 *    = false`（auth 类未结算对象不可退）。
 * 5. **装配防线（先于任何网络触达）**：providerId ≠ "stripe" / secretKind ≠
 *    "api-key" = 装配错误 → 抛出；模式错配 → `unavailable` 不触网（与读回半同款）。
 *    （J-FIX-9 修订：canonicalKind ∉ {charge} 的抛出已废除 —— collection 目标改由
 *    法则 8 的受信解析段受理。）
 * 6. **零秘密外泄**：秘密只进 Authorization 头；detail 零凭据材料；不日志不持久化。
 * 7. **IO 全注入**：transport 缺省 = globalThis.fetch + AbortController（10s）；
 *    API 基址可注入。
 * 8. **J-FIX-9 受信退款目标解析（TL handoff 2026-12-14）**：collection 目标在本端口
 *    内解析 —— `GET /v1/payment_intents/{id}` 现读 → 严格面（id/currency/
 *    `latest_charge`；docs.stripe.com/api/payment_intents/object，accessed
 *    2026-12-14：「ID of the latest Charge object created by this PaymentIntent.
 *    This property is `null` until PaymentIntent confirmation is attempted.」；旧
 *    `charges` 列表字段已不在对象面 —— latest_charge 是唯一受信解析面）→ 有指针 =
 *    以该 charge id 走法则 1 的 charge 路径（同段严格校验 + 退款会计）；null =
 *    `bound` 且 lifecyclePermitsRefund=false（款项未动，门答 binding_invalid）。
 *    目标 charge id 绝不采信请求断言 —— 只来自本连接凭据下的权威读回；PI/charge
 *    两段的 id 回显逐字比对（J-FIX-10 同源）。
 */

import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  derivePayswapSecretKeyMode,
  PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS,
  PAYSWAP_STRIPE_AUTH_SPEC,
  type PayswapResolvedTransaction,
} from "@zcode/shared/payswap";

/** 生产 API 基 URL（doc 04 §1.1；test/live 同基 —— 模式由键前缀区分）。 */
const DEFAULT_STRIPE_API_BASE = "https://api.stripe.com";

/** 缺省读超时（悬挂端点必须被切断）。 */
const DEFAULT_TIMEOUT_MS = 10_000;

export interface PayswapStripeTransactionEvidenceDependencies {
  /** HTTP transport（缺省 = globalThis.fetch + AbortController 超时执行）。 */
  apiClient?: ApiClient;
  /** 读超时（缺省 10s）。 */
  timeoutMs?: number;
  /** API 基 URL（缺省 = 生产 URL；真连线可指向本地服务）。 */
  apiBase?: string;
}

export interface PayswapTransactionEvidenceInput {
  readonly providerId: string;
  readonly secretKind: string;
  readonly secret: string;
  readonly mode: "test" | "live";
  /**
   * 退款目标的规范类别。J-FIX-9：collection 目标在本端口内**受信解析** ——
   * payment_intent 现读 → `latest_charge`（文档锚：PI 上最新 Charge 的 id；null =
   * 未尝试 confirmation，款项未动）→ charge 现读。目标 charge id 绝不采信请求
   * 断言 —— 只来自本连接凭据下的权威读回。
   */
  readonly canonicalKind: "charge" | "collection";
  readonly providerObjectId: string;
}

export type PayswapTransactionEvidenceOutcome =
  | { readonly kind: "bound"; readonly transaction: PayswapResolvedTransaction }
  | { readonly kind: "unbound"; readonly reason: string }
  | { readonly kind: "auth-failed"; readonly detail: string }
  | { readonly kind: "unavailable"; readonly detail: string };

/** 缺省 transport：globalThis.fetch + AbortController 超时执行（读回半同款）。 */
function createDefaultStripeApiClient(defaultTimeoutMs: number): ApiClient {
  return {
    async request(input: string | URL, init?: ApiRequestInit): Promise<Response> {
      const controller = new AbortController();
      const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : defaultTimeoutMs;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const { timeoutMs: _omit, signal: _outerSignal, ...requestInit } = init ?? {};
        return await fetch(input, { ...requestInit, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function transportFailureDetail(error: unknown): string {
  // J-FIX-10 错误净化：只携带错误名 —— Error.message 可能嵌入 URL/头部/凭据材料，
  // 永不进入操作员可读的 detail（语法与 retry 语义归 transport 实现者）。
  const name = error instanceof Error ? error.name : typeof error;
  return `The Stripe transaction-evidence transport failed (${name}).`;
}

function readString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readMinor(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

/** minor-unit → decimal Money value（host 的已验证币种表内才可表达）。 */
function toMoneyValue(minor: string, currency: string): string | null {
  const exponent = PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS[currency.toUpperCase()];
  if (exponent === undefined) return null;
  const scale = 10n ** BigInt(exponent);
  const value = BigInt(minor);
  const whole = value / scale;
  const fraction = value % scale;
  const fractionString = exponent === 0 ? "" : "." + fraction.toString().padStart(exponent, "0");
  return `${whole}${fractionString}`;
}

/** J-FIX-6（TL handoff 2026-12-14 §4）：refunds 列表行的**观察面**严格校验。
 *  剩余可退公式 = `amount_captured − amount_refunded`（**LIVE 锚 2026-12-14**：
 *  pm_card_pendingRefund 实证 —— pending 退款创建即计入 charge 面的
 *  `amount_refunded`，故列表行观察是明细、不参与公式；避免双扣）。每行：status
 *  在文档闭集内（docs.stripe.com/api/refunds/object，accessed 2026-12-14）、
 *  amount 非负安全整数、currency 与 charge 一致（异币种永不相加）、行金额 ≤
 *  charge 总额。矛盾观察（Σ succeeded 行 > charge.amount_refunded）→ failure
 *  （端口答 unavailable，绝不带病采信）。 */
function validateAndSumRefundRows(
  body: unknown,
  chargeCurrency: string,
  chargeAmountMinor: string,
  chargeRefundedMinor: string,
): { pending: string | null; failure: string | null } {
  if (typeof body !== "object" || body === null || !Array.isArray((body as { data?: unknown }).data)) {
    return { pending: null, failure: "the refunds payload is not a list" };
  }
  const rows = (body as { data: unknown[] }).data;
  const DOCUMENTED_REFUND_STATUSES = ["canceled", "failed", "pending", "requires_action", "succeeded"];
  let pendingTotal = 0n;
  let succeededTotal = 0n;
  for (const row of rows) {
    if (typeof row !== "object" || row === null) return { pending: null, failure: "a refunds row is not an object" };
    const record = row as Record<string, unknown>;
    const status = readString(record, "status");
    const amount = readMinor(record, "amount");
    const currency = readString(record, "currency");
    if (status === null || amount === null || currency === null) {
      return { pending: null, failure: "a refunds row lacks a required face (status/amount/currency)" };
    }
    if (!DOCUMENTED_REFUND_STATUSES.includes(status)) {
      return { pending: null, failure: `a refunds row carries an undocumented status ('${status}')` };
    }
    if (currency.toUpperCase() !== chargeCurrency.toUpperCase()) {
      return { pending: null, failure: `a refunds row settles in '${currency}' while the charge settles in '${chargeCurrency}' — currencies are never summed` };
    }
    if (compareByBigInt(amount, chargeAmountMinor) > 0) {
      return { pending: null, failure: "a refunds row exceeds the charge amount (impossible amount relationship)" };
    }
    if (status === "pending" || status === "requires_action") pendingTotal += BigInt(amount);
    if (status === "succeeded") succeededTotal += BigInt(amount);
  }
  // 矛盾观察：Σ(succeeded 行) 是 amount_refunded 的下界组成 —— 超出 = 两面矛盾。
  if (compareByBigInt(succeededTotal.toString(), chargeRefundedMinor) > 0) {
    return { pending: null, failure: "contradictory observations: the refunds list reports more succeeded refunds than the charge's amount_refunded face" };
  }
  return { pending: pendingTotal.toString(), failure: null };
}

function compareByBigInt(a: string, b: string): number {
  const av = BigInt(a);
  const bv = BigInt(b);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

/**
 * 创建 Stripe 交易对象证据端口。结局映射与装配防线见文件头法则；秘密只经参数入、
 * 只进 Authorization 头。J-FIX-2：本端口只产证据，永不裁决（裁决在能力门）。
 */
export function createStripeTransactionEvidencePort(
  dependencies: PayswapStripeTransactionEvidenceDependencies = {},
): (input: PayswapTransactionEvidenceInput) => Promise<PayswapTransactionEvidenceOutcome> {
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiBase = (dependencies.apiBase ?? DEFAULT_STRIPE_API_BASE).replace(/\/+$/, "");
  const apiClient = dependencies.apiClient ?? createDefaultStripeApiClient(timeoutMs);

  return async (input: PayswapTransactionEvidenceInput): Promise<PayswapTransactionEvidenceOutcome> => {
    if (input.providerId !== "stripe") {
      throw new Error(
        `The Stripe transaction-evidence port received a request for provider '${input.providerId}'; check the host wiring.`,
      );
    }
    if (input.secretKind !== "api-key") {
      throw new Error(
        `The Stripe transaction-evidence port received secret kind '${input.secretKind}'; the Stripe contract declares exactly [api-key].`,
      );
    }
    if (input.providerObjectId.trim().length === 0) {
      return { kind: "unbound", reason: "empty provider object id" };
    }
    const derivedMode = derivePayswapSecretKeyMode(input.secret, PAYSWAP_STRIPE_AUTH_SPEC);
    if (derivedMode === null || derivedMode !== input.mode) {
      return {
        kind: "unavailable",
        detail:
          `The stored Stripe key's prefix does not match the connection record's '${input.mode}' mode; ` +
          "revoke and re-connect the account to repair the record.",
      };
    }

    const get = async (path: string): Promise<{ status: number; body: unknown; jsonError: boolean }> => {
      try {
        const response = await apiClient.request(`${apiBase}${path}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${input.secret}` },
          timeoutMs,
        });
        if (response.status !== 200) return { status: response.status, body: null, jsonError: false };
        try {
          return { status: 200, body: (await response.json()) as unknown, jsonError: false };
        } catch {
          return { status: 200, body: null, jsonError: true };
        }
      } catch (error) {
        throw new Error(transportFailureDetail(error));
      }
    };

    // J-FIX-9：collection 目标受信解析段 —— payment_intent 现读（本连接凭据下）
    // → 严格面（id/currency/latest_charge）→ latest_charge = null = 款项未动
    // （owned 在案但生命周期不容退款 —— 门答 transaction_binding_invalid，typed
    // fail-closed）；有指针 → 以该 charge id 走下方既有 charge 路径（同一段严格
    // 校验与退款会计）。404/403 = 对象不存在于本连接账户（跨账户 id 不可达）→
    // unbound。绝不采信请求断言之外的编造 —— 目标只来自权威读回。
    let chargeId = input.providerObjectId;
    if (input.canonicalKind === "collection") {
      let pi: { status: number; body: unknown; jsonError: boolean };
      try {
        pi = await get(`/v1/payment_intents/${encodeURIComponent(input.providerObjectId)}`);
      } catch (error) {
        return { kind: "unavailable", detail: transportFailureDetail(error) };
      }
      if (pi.status === 401) {
        return { kind: "auth-failed", detail: "Stripe rejected the credential (HTTP 401) on the payment-intent read." };
      }
      if (pi.status === 404) {
        return { kind: "unbound", reason: "the payment intent does not exist under this connected account" };
      }
      if (pi.status === 403) {
        return {
          kind: "unbound",
          reason:
            "the credential lacks the payment-intent read permission for this resource (restricted keys carry per-resource permissions)",
        };
      }
      if (pi.status !== 200 || pi.jsonError || typeof pi.body !== "object" || pi.body === null) {
        return {
          kind: "unavailable",
          detail: `Stripe answered HTTP ${pi.status} on the payment-intent read; no transaction evidence.`,
        };
      }
      const piBody = pi.body as Record<string, unknown>;
      const piId = readString(piBody, "id");
      const piCurrency = readString(piBody, "currency");
      const latestCharge = piBody.latest_charge;
      if (piId === null || piCurrency === null || (typeof latestCharge !== "string" && latestCharge !== null)) {
        return {
          kind: "unavailable",
          detail:
            "The Stripe payment-intent read-back lacks a required face (id/currency/latest_charge); no transaction evidence.",
        };
      }
      // J-FIX-10 同源：返回对象身份逐字比对 —— 另一 payment intent 的合法形状不立权威。
      if (piId !== input.providerObjectId) {
        return {
          kind: "unavailable",
          detail:
            "The Stripe payment-intent read-back returned a different payment-intent id than requested; no transaction evidence.",
        };
      }
      if (latestCharge === null) {
        const piMoney = toMoneyValue("0", piCurrency);
        if (piMoney === null) {
          return {
            kind: "unavailable",
            detail: `The Stripe payment-intent read-back carries an unverifiable currency (${piCurrency}); no transaction evidence.`,
          };
        }
        return {
          kind: "bound",
          transaction: {
            providerObjectId: piId,
            canonicalKind: "collection",
            owned: true,
            lifecyclePermitsRefund: false,
            currency: piCurrency.toUpperCase(),
          },
        };
      }
      chargeId = latestCharge;
    }

    let chargeBody: Record<string, unknown>;
    try {
      const charge = await get(`/v1/charges/${encodeURIComponent(chargeId)}`);
      if (charge.status === 401) {
        return { kind: "auth-failed", detail: "Stripe rejected the credential (HTTP 401) on the charge read." };
      }
      if (charge.status === 404) {
        return { kind: "unbound", reason: "the charge does not exist under this connected account" };
      }
      if (charge.status === 403) {
        return {
          kind: "unbound",
          reason: "the credential lacks the charge read permission for this resource (restricted keys carry per-resource permissions)",
        };
      }
      if (charge.status !== 200 || charge.jsonError || typeof charge.body !== "object" || charge.body === null) {
        return {
          kind: "unavailable",
          detail: `Stripe answered HTTP ${charge.status} on the charge read; no transaction evidence.`,
        };
      }
      chargeBody = charge.body as Record<string, unknown>;
    } catch (error) {
      return { kind: "unavailable", detail: transportFailureDetail(error) };
    }

    // faces strict 全有或全无（对象面）。
    const id = readString(chargeBody, "id");
    const status = readString(chargeBody, "status");
    const currency = readString(chargeBody, "currency");
    const captured = readMinor(chargeBody, "amount_captured");
    const refunded = readMinor(chargeBody, "amount_refunded");
    const chargeAmount = readMinor(chargeBody, "amount");
    if (
      id === null || status === null || currency === null || captured === null || refunded === null || chargeAmount === null
    ) {
      return {
        kind: "unavailable",
        detail: "The Stripe charge read-back lacks a required face (id/status/currency/amount_captured/amount_refunded); no transaction evidence.",
      };
    }
    // J-FIX-10：返回对象身份逐字比对 —— 另一 charge 的合法形状不立权威（J-FIX-9：
    // 解析段下行的目标 id 同样受此约束）。
    if (id !== chargeId) {
      return {
        kind: "unavailable",
        detail: "The Stripe charge read-back returned a different charge id than requested; no transaction evidence.",
      };
    }
    // J-FIX-10：status 必须在文档闭集内（failed/pending/succeeded）—— 闭集外状态
    // = 载荷与文档模型不符 → unavailable（绝不当成功或可退）。
    if (status !== "succeeded" && status !== "pending" && status !== "failed") {
      return {
        kind: "unavailable",
        detail: `The Stripe charge read-back carries an undocumented status ('${status}'); no transaction evidence.`,
      };
    }
    // J-FIX-10：captured 必须是 boolean（文档锚：boolean 类型）—— 缺席/畸形 =
    // 面不完整 → unavailable（无旗不证已捕获）。
    const capturedFlag = chargeBody.captured;
    if (typeof capturedFlag !== "boolean") {
      return {
        kind: "unavailable",
        detail: "The Stripe charge read-back carries no boolean captured flag; whether the charge was captured cannot be established.",
      };
    }
    // J-FIX-10：不可能金额关系 → unavailable（文档锚：amount_captured ≤ amount；
    // amount_refunded ≤ amount）。
    if (compareByBigInt(captured, chargeAmount) > 0 || compareByBigInt(refunded, chargeAmount) > 0) {
      return {
        kind: "unavailable",
        detail: "The Stripe charge read-back carries contradictory amounts (captured/refunded exceed the charge amount); no transaction evidence.",
      };
    }
    const lifecyclePermitsRefund = status === "succeeded" && capturedFlag === true;

    let pendingMinor = "0";
    let refundsIncomplete = false;
    let refundsIncompleteStatus: number | null = null;
    try {
      // J-FIX-7（TL handoff 2026-12-14 §4）：refunds 列表**完整分页读取** —— 退款
      // 会计依赖全部行的观察；单页截断 = 不完整证据 → 拒绝授权。法则：信封严格
      // 校验（data/has_more）、游标推进（starting_after = 末行 id）、重复退款 id
      // （跨页重复 = 游标环/重复对象）拒绝、有界页数（超过 = 无法在界内建立完整
      // 证据）。任何页失败 = typed unavailable（缺失的观察不是无害的观察）。
      const MAX_REFUND_PAGES = 10;
      const REFUND_PAGE_LIMIT = 100;
      const allRows: unknown[] = [];
      const seenRefundIds = new Set<string>();
      let cursor: string | null = null;
      let hasMore = true;
      let pages = 0;
      while (hasMore) {
        pages += 1;
        if (pages > MAX_REFUND_PAGES) {
          return {
            kind: "unavailable",
            detail: `The Stripe refunds list exceeds the pagination bound (${MAX_REFUND_PAGES} pages); the complete refund accounting evidence cannot be established within bounds.`,
          };
        }
        const pagePath =
          `/v1/refunds?charge=${encodeURIComponent(chargeId)}&limit=${REFUND_PAGE_LIMIT}` +
          (cursor === null ? "" : `&starting_after=${encodeURIComponent(cursor)}`);
        const page = await get(pagePath);
        if (page.status === 401) {
          return { kind: "auth-failed", detail: "Stripe rejected the credential (HTTP 401) on the refunds-list read." };
        }
        if (page.status !== 200 || page.jsonError) {
          // J-FIX-6：退款会计依赖完整列表观察 —— 列表读不到（非 200/畸形）= 证据
          // 不完整 → unavailable（旧容忍「pending 保守 0」被架构师否决）。
          refundsIncomplete = true;
          refundsIncompleteStatus = page.status;
          break;
        }
        const envelope = typeof page.body === "object" && page.body !== null ? (page.body as Record<string, unknown>) : null;
        const rows = envelope !== null && Array.isArray(envelope.data) ? envelope.data : null;
        const hasMoreFlag = envelope !== null ? envelope.has_more : undefined;
        if (rows === null || typeof hasMoreFlag !== "boolean") {
          return {
            kind: "unavailable",
            detail: "The Stripe refunds list returned a malformed pagination envelope; no transaction evidence.",
          };
        }
        for (const row of rows) {
          const refundId = typeof row === "object" && row !== null ? readString(row as Record<string, unknown>, "id") : null;
          if (refundId === null) {
            return {
              kind: "unavailable",
              detail: "A refunds row carries no id; no transaction evidence.",
            };
          }
          if (seenRefundIds.has(refundId)) {
            return {
              kind: "unavailable",
              detail: "The Stripe refunds list repeats a refund id across pages (cursor regression or duplicated object); no transaction evidence.",
            };
          }
          seenRefundIds.add(refundId);
          allRows.push(row);
        }
        hasMore = hasMoreFlag;
        if (hasMore) {
          const nextCursor = rows.length > 0 ? readString(rows.at(-1) as Record<string, unknown>, "id") : null;
          if (nextCursor === null || nextCursor === cursor) {
            return {
              kind: "unavailable",
              detail: "The Stripe refunds list cannot advance its pagination cursor (empty page or repeated cursor); no transaction evidence.",
            };
          }
          cursor = nextCursor;
        }
      }
      if (!refundsIncomplete) {
        const observation = validateAndSumRefundRows({ data: allRows }, currency, chargeAmount, refunded);
        if (observation.failure !== null || observation.pending === null) {
          return {
            kind: "unavailable",
            detail: `The Stripe refunds list failed strict validation: ${observation.failure ?? "malformed payload"}; no transaction evidence.`,
          };
        }
        pendingMinor = observation.pending;
      }
    } catch (error) {
      refundsIncomplete = true;
      refundsIncompleteStatus = null;
      void error;
    }
    if (refundsIncomplete) {
      return {
        kind: "unavailable",
        detail: `The Stripe refunds-list read did not answer (HTTP ${refundsIncompleteStatus ?? "transport"}); the refund accounting evidence is incomplete, so no transaction evidence.`,
      };
    }

    const money = (minor: string): string | null => toMoneyValue(minor, currency);
    const settledMoney = money(captured);
    const refundedMoney = money(refunded);
    const pendingMoney = money(pendingMinor);
    if (settledMoney === null || refundedMoney === null || pendingMoney === null) {
      return {
        kind: "unavailable",
        detail: `The Stripe charge read-back carries an unverifiable currency (${currency}); no transaction evidence.`,
      };
    }
    // J-FIX-6 剩余公式（LIVE 锚 2026-12-14：amount_refunded 含 pending）——
    // remaining = amount_captured − amount_refunded，**不再减 pending**（旧公式的
    // pending 减项会双扣 = 低授权错误）。钳 ≥ 0。
    const remainingMinorRaw = BigInt(captured) - BigInt(refunded);
    const remainingMinor = remainingMinorRaw >= 0n ? remainingMinorRaw : 0n;
    const remainingMoney = money(remainingMinor.toString()) ?? "0.00";

    const transaction: PayswapResolvedTransaction = {
      providerObjectId: id,
      canonicalKind: "charge",
      owned: true,
      lifecyclePermitsRefund,
      currency: currency.toUpperCase(),
      settledAmount: settledMoney,
      refundedAmount: refundedMoney,
      pendingRefundAmount: pendingMoney,
      remainingRefundable: remainingMoney,
    };
    return { kind: "bound", transaction };
  };
}
