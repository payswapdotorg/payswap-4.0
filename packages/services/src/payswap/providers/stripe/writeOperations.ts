/**
 * PaySwap P8 — Stripe 写适配层（`PayswapProviderAdapter` 的 Stripe 落地）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **只做映射**：契约操作 → Stripe HTTP。不选账户、不核收款方、不判能力、不审批、
 *    不去重、不重试、不判结算 —— 那些都在 host 侧 authority。本模块只把**已批准**的
 *    提交命令翻成一次 POST，并把 Stripe 的回答翻回类型化结局。
 * 2. **一次提交 = 一次 POST**：`submit` 内部零重试。重试必须由 host 用同一
 *    `Idempotency-Key` 重新提交（Stripe 的键保留 ≥24h）。
 * 3. **金额换算 fail-closed**：十进制主单位字符串 → 整数最小单位，经
 *    `payswapToMinorUnits`（ISO 4217 指数表，单一实现）。表外货币、精度超出货币位数、
 *    超出安全整数范围一律拒绝，**绝不取整、绝不默认 2 位**。
 * 4. **环境由秘密前缀判定**：`sk_test_`/`rk_test_` ↔ `sandbox`，`sk_live_`/`rk_live_` ↔
 *    `live`；前缀与提交命令声明的环境不一致 = `environment_mismatch`，**零网络**。
 * 5. **unknown ≠ failed**：409（同键请求在途）、429、5xx、传输异常一律 `unknown` ——
 *    这些情况下本轮请求可能已生效，报失败会诱发第二次资金效果。只有能证明**未生效**
 *    的答复（400 参数错、401、403、404、402 拒付）才映射 `failed`/`declined`。
 * 6. **秘密零外泄**：秘密只经参数入、只进 `Authorization` 头；不日志、不持久化、不投影。
 *
 * 账户定位（占位选择，已在 docs 声明）：
 * - `transfers.create`：平台侧转账，`destination` = 收款方目的地，**不**带
 *   `Stripe-Account`（带它反而变成「从该账户转账」，语义相反）。
 * - `payouts.create` / `collections.*` / `refunds.create`：作用于该连接账户，
 *   带 `Stripe-Account: <providerAccountId>`。
 *
 * 读回：Stripe **没有**按 `Idempotency-Key` 反查的端点。因此读回只能按对象引用
 * （`providerRef`）定位；无引用时返回 `unknown` 并明说原因，**不猜、不列举猜测**。
 *
 * 目的地状态诚实性（handoff §4）：`transfers.create` 把资金划入连接账户的
 * **余额**（destination balance），不是该账户的银行提现 —— transfer 读回的
 * `settled` 指余额到账，**不是** payout 到银行卡；提现状态必须另读 payout 对象
 * （provider facts 2026-12-08）。工作区面板展示目的地状态时必须区分这两者，
 * 绝不把「已划入连接账户余额」呈现成「已到银行卡」。
 */

import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_STRIPE_AUTH_SPEC,
  derivePayswapSecretKeyMode,
  payswapFromMinorUnits,
  payswapToMinorUnits,
} from "@zcode/shared/payswap";
import type {
  PayswapMoney,
  PayswapOperationEnvironment,
  PayswapProviderAdapter,
  PayswapProviderObjectRef,
  PayswapProviderReadBackRef,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
  PayswapReadBackOutcome,
} from "@zcode/shared/payswap";

const DEFAULT_API_BASE = "https://api.stripe.com";
const DEFAULT_TIMEOUT_MS = 20_000;

/** Stripe 的写操作全集（本 adapter 声明实现的面）。 */
export const PAYSWAP_STRIPE_WRITE_OPERATIONS = [
  "collections.create",
  "collections.confirm",
  "collections.capture",
  "refunds.create",
  "transfers.create",
  "payouts.create",
] as const;

export const PAYSWAP_STRIPE_WRITE_REFUSAL_CODES = [
  "adapter_operation_not_supported",
  "credential_unavailable",
  "environment_mismatch",
  "amount_required",
  "amount_refused",
  "amount_exceeds_stripe_integer_range",
  "capture_method_missing",
  "beneficiary_destination_missing",
  "object_reference_missing",
  "provider_reference_kind_mismatch",
  // J-FIX-13（§8 机制选择）：automatic 捕获的客户托管页路径需要 host 决策的
  // 支付成功落地面 —— 缺席即 typed 拒绝（绝不发明 URL）。
  "customer_checkout_landing_unprovisioned",
] as const;
export type PayswapStripeWriteRefusalCode = (typeof PAYSWAP_STRIPE_WRITE_REFUSAL_CODES)[number];

/** 凭据槽标识：适配层只需要「哪个连接账户、哪个环境」。 */
export interface PayswapStripeCredentialSlot {
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly environment: PayswapOperationEnvironment;
}

export interface PayswapStripeWriteDependencies {
  /** HTTP transport（缺省 = globalThis.fetch + AbortController 超时执行）。 */
  readonly apiClient?: ApiClient;
  /** 端点基 URL（缺省官方 `https://api.stripe.com`；本地真连线测试可注入）。 */
  readonly apiBase?: string;
  readonly timeoutMs?: number;
  /**
   * 凭据解析。host 从 credential store 取；缺省 = 无凭据（typed 拒绝，零网络）。
   * 只收到槽标识（不是整个命令）—— 秘密解析不需要知道金额或收款方。
   */
  readonly resolveCredential?: (slot: PayswapStripeCredentialSlot) => Promise<string | null>;
  /**
   * 按幂等键定位账户槽（读回用）。提交命令里有账户，读回的 ref 没有 ——
   * Stripe 必须知道 `Stripe-Account` 才能查对账户。缺省 = 不知道 = 读回 `unknown`。
   */
  readonly resolveAccount?: (idempotencyKey: string) => PayswapStripeCredentialSlot | null;
  /**
   * J-FIX-13（§8 机制选择）：`collections.create`（automatic 捕获）把客户路由到
   * Stripe Checkout 托管页 —— 支付完成后客户浏览器落地的 `success_url` 是 **host
   * 决策**（应用侧回跳面）。缺席 = 该路径 typed 拒绝（`customer_checkout_landing_
   * unprovisioned`，零网络）—— 绝不发明 URL。manual 捕获路径不受影响。
   */
  readonly collectionSuccessUrl?: string;
}

interface StripeHttpRequest {
  readonly method: "POST" | "GET";
  readonly path: string;
  readonly body: string | null;
  /** 该请求是否代连接账户执行（`Stripe-Account`）。 */
  readonly onConnectedAccount: boolean;
}

type BuildResult =
  | { readonly ok: true; readonly request: StripeHttpRequest }
  | { readonly ok: false; readonly code: PayswapStripeWriteRefusalCode; readonly detail: string };

/** 缺省 transport：globalThis.fetch + AbortController 超时执行（ApiClient 契约）。 */
function createDefaultApiClient(defaultTimeoutMs: number): ApiClient {
  return {
    async request(input: string | URL, init?: ApiRequestInit): Promise<Response> {
      const controller = new AbortController();
      const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : defaultTimeoutMs;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const { timeoutMs: _omit, signal: _outer, ...requestInit } = init ?? {};
        return await fetch(input, { ...requestInit, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },
  } as ApiClient;
}

function refusal(
  code: PayswapStripeWriteRefusalCode,
  message: string,
): { readonly kind: "failed"; readonly code: string; readonly message: string } {
  return { kind: "failed", code, message };
}

/** 十进制金额 → Stripe 整数最小单位（拒绝即返回 typed code）。 */
function minorUnitsFor(
  money: PayswapMoney,
): { ok: true; value: number } | { ok: false; code: PayswapStripeWriteRefusalCode } {
  const converted = payswapToMinorUnits(money);
  if (!converted.ok) {
    // 换算拒绝码进 message 前先转成适配层码：契约拒绝码不是 Stripe 的词汇。
    return { ok: false, code: "amount_refused" };
  }
  const value = Number(converted.value);
  // Stripe 的 amount 是 JSON 整数；超出安全整数范围时 Number 会静默丢精度。
  if (!Number.isSafeInteger(value)) {
    return { ok: false, code: "amount_exceeds_stripe_integer_range" };
  }
  return { ok: true, value };
}

function metadataFor(command: PayswapProviderSubmission): Record<string, string> {
  // 只放**引用与标识**，不放金额/收款方 —— 金额以 provider 字段为唯一事实源，
  // 元数据里的副本会让对账出现两个金额。
  return {
    "metadata[payswap_operation_id]": command.operationId,
    "metadata[payswap_leg_id]": command.legId,
    "metadata[payswap_authorization_id]": command.authorizationId,
    "metadata[payswap_intent_id]": command.route.intentId,
    "metadata[payswap_idempotency_key]": command.idempotencyKey,
  };
}

function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

function requireObject(
  command: PayswapProviderSubmission,
  kind: "collection",
): { ok: true; id: string } | { ok: false; code: PayswapStripeWriteRefusalCode; detail: string } {
  if (command.object === null) {
    return { ok: false, code: "object_reference_missing", detail: `${command.operation} needs an object` };
  }
  if (command.object.canonicalKind !== kind) {
    return {
      ok: false,
      code: "provider_reference_kind_mismatch",
      detail: `${command.operation} cannot target '${command.object.canonicalKind}'`,
    };
  }
  return { ok: true, id: command.object.providerObjectId };
}

/** 契约操作 → 一次 Stripe POST（纯函数；网络前完成全部拒绝判定）。
 *  J-FIX-13（§8 机制选择）：`collections.create` + automatic 捕获走 **Checkout
 *  Session** 托管页（§2 客户交互面 —— PaymentIntent 无支付完成不是结算；§8 一机制
 *  原则）。`success_url` = 客户支付后浏览器落地面 —— **host 决策**，经 adapter 依赖
 *  注入；缺席 = typed 拒绝（绝不发明 URL）。manual 捕获照旧走 PaymentIntent 路径
 * （既有 confirm/capture 操作面不变）。*/
function buildRequest(
  command: PayswapProviderSubmission,
  collectionSuccessUrl: string | undefined,
): BuildResult {
  if (!(PAYSWAP_STRIPE_WRITE_OPERATIONS as readonly string[]).includes(command.operation)) {
    return { ok: false, code: "adapter_operation_not_supported", detail: command.operation };
  }

  const onConnectedAccount = command.operation !== "transfers.create";

  switch (command.operation) {
    case "collections.create": {
      if (command.amount === null) {
        return { ok: false, code: "amount_required", detail: "collections.create needs an amount" };
      }
      if (command.captureMethod === null) {
        return {
          ok: false,
          code: "capture_method_missing",
          detail: "collections.create needs captureMethod (automatic or manual)",
        };
      }
      const minor = minorUnitsFor(command.amount);
      if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
      if (command.captureMethod === "automatic") {
        if (collectionSuccessUrl === undefined || collectionSuccessUrl.trim().length === 0) {
          return {
            ok: false,
            code: "customer_checkout_landing_unprovisioned",
            detail:
              "collections.create (automatic capture) routes the customer to a Stripe Checkout hosted page; the host has not provisioned the payment-success landing URL — the conversational collection cannot be provisioned without it",
          };
        }
        return {
          ok: true,
          request: {
            method: "POST",
            path: "/v1/checkout/sessions",
            body: formBody({
              mode: "payment",
              "line_items[0][quantity]": "1",
              "line_items[0][price_data][currency]": command.amount.currency.toLowerCase(),
              "line_items[0][price_data][unit_amount]": String(minor.value),
              "line_items[0][price_data][product_data][name]": "PaySwap payment request",
              success_url: collectionSuccessUrl,
              "metadata[operation_id]": command.operationId,
              "metadata[leg_id]": command.legId,
              "metadata[idempotency_key]": command.idempotencyKey,
              "metadata[authorization_id]": command.authorizationId,
              "expand[0]": "payment_intent",
            }),
            onConnectedAccount,
          },
        };
      }
      return {
        ok: true,
        request: {
          method: "POST",
          path: "/v1/payment_intents",
          body: formBody({
            amount: String(minor.value),
            currency: command.amount.currency.toLowerCase(),
            capture_method: command.captureMethod,
            "automatic_payment_methods[enabled]": "true",
            // 真实 API 事实（2026-12-08 sandbox probe）：automatic_payment_methods
            // 缺省 allow_redirects=always，confirm 需要 `return_url` —— 服务端发起
            // 的收款（无浏览器回跳面）必须声明 never，否则 confirm 一律 400。
            "automatic_payment_methods[allow_redirects]": "never",
            ...metadataFor(command),
          }),
          onConnectedAccount,
        },
      };
    }

    case "collections.confirm": {
      const object = requireObject(command, "collection");
      if (!object.ok) return object;
      // confirm 不带金额：金额属于 PaymentIntent 本身，重发金额等于另立一笔。
      // 真实 API 事实（2026-12-08，sandbox probe）：confirm 端点**拒绝** metadata
      // 参数（HTTP 400 parameter_unknown —— 参数面比其它写端点窄）；幂等性由
      // Idempotency-Key 头承载，body 留空。
      return {
        ok: true,
        request: {
          method: "POST",
          path: `/v1/payment_intents/${encodeURIComponent(object.id)}/confirm`,
          body: "",
          onConnectedAccount,
        },
      };
    }

    case "collections.capture": {
      const object = requireObject(command, "collection");
      if (!object.ok) return object;
      const fields: Record<string, string> = { ...metadataFor(command) };
      if (command.amount !== null) {
        const minor = minorUnitsFor(command.amount);
        if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
        fields["amount_to_capture"] = String(minor.value);
      }
      return {
        ok: true,
        request: {
          method: "POST",
          path: `/v1/payment_intents/${encodeURIComponent(object.id)}/capture`,
          body: formBody(fields),
          onConnectedAccount,
        },
      };
    }

    case "refunds.create": {
      if (command.object === null) {
        return {
          ok: false,
          code: "object_reference_missing",
          detail: "refunds.create needs the charged object reference",
        };
      }
      const target =
        command.object.canonicalKind === "collection"
          ? { field: "payment_intent", id: command.object.providerObjectId }
          : command.object.canonicalKind === "charge"
            ? { field: "charge", id: command.object.providerObjectId }
            : null;
      if (target === null) {
        return {
          ok: false,
          code: "provider_reference_kind_mismatch",
          detail: `refunds.create cannot target '${command.object.canonicalKind}'`,
        };
      }
      const fields: Record<string, string> = { [target.field]: target.id, ...metadataFor(command) };
      if (command.amount !== null) {
        const minor = minorUnitsFor(command.amount);
        if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
        fields.amount = String(minor.value);
      }
      // 无金额 = 全额退款；由 Stripe 按原支付金额结算，读回后对账。
      return {
        ok: true,
        request: { method: "POST", path: "/v1/refunds", body: formBody(fields), onConnectedAccount },
      };
    }

    case "transfers.create": {
      if (command.amount === null) {
        return { ok: false, code: "amount_required", detail: "transfers.create needs an amount" };
      }
      const minor = minorUnitsFor(command.amount);
      if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
      const destination = command.beneficiary?.providerDestinationId;
      if (destination === undefined || destination.length === 0) {
        return {
          ok: false,
          code: "beneficiary_destination_missing",
          detail: "transfers.create needs a provider destination",
        };
      }
      return {
        ok: true,
        request: {
          method: "POST",
          path: "/v1/transfers",
          body: formBody({
            amount: String(minor.value),
            currency: command.amount.currency.toLowerCase(),
            destination,
            ...metadataFor(command),
          }),
          onConnectedAccount,
        },
      };
    }

    case "payouts.create": {
      if (command.amount === null) {
        return { ok: false, code: "amount_required", detail: "payouts.create needs an amount" };
      }
      const minor = minorUnitsFor(command.amount);
      if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
      const fields: Record<string, string> = {
        amount: String(minor.value),
        currency: command.amount.currency.toLowerCase(),
        ...metadataFor(command),
      };
      // 缺省外部账户 = 该账户的 default external account；显式目的地时按 id 指定。
      const destination = command.beneficiary?.providerDestinationId;
      if (destination !== undefined && destination.length > 0) {
        fields.destination = destination;
      }
      return {
        ok: true,
        request: { method: "POST", path: "/v1/payouts", body: formBody(fields), onConnectedAccount },
      };
    }

    default:
      return {
        ok: false,
        code: "adapter_operation_not_supported",
        detail: String(command.operation),
      };
  }
}

/** Stripe 错误载荷的**最小**读取（只取 type/code/decline_code，不保留原始载荷）。 */
function readStripeError(body: unknown): {
  type: string | null;
  code: string | null;
  declineCode: string | null;
} {
  if (typeof body !== "object" || body === null) {
    return { type: null, code: null, declineCode: null };
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) {
    return { type: null, code: null, declineCode: null };
  }
  const pick = (key: string): string | null => {
    const value = (error as Record<string, unknown>)[key];
    return typeof value === "string" && value.length > 0 ? value : null;
  };
  return { type: pick("type"), code: pick("code"), declineCode: pick("decline_code") };
}

const CANONICAL_KIND_BY_OPERATION: Readonly<
  Record<(typeof PAYSWAP_STRIPE_WRITE_OPERATIONS)[number], PayswapProviderObjectRef["canonicalKind"]>
> = {
  "collections.create": "collection",
  "collections.confirm": "collection",
  "collections.capture": "collection",
  "refunds.create": "refund",
  "transfers.create": "transfer",
  "payouts.create": "payout",
};

/**
 * 创建真实 Stripe 写适配层（`PayswapProviderAdapter` 的 Stripe 实现）。
 * 缺省无凭据 = typed 拒绝、零网络 —— 单测/装配面不受影响。
 */
export function createStripeWriteAdapter(
  dependencies: PayswapStripeWriteDependencies = {},
): PayswapProviderAdapter {
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiBase = (dependencies.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const apiClient = dependencies.apiClient ?? createDefaultApiClient(timeoutMs);

  function slotOf(command: PayswapProviderSubmission): PayswapStripeCredentialSlot {
    return {
      connectedAccountId: command.connectedAccountId,
      providerAccountId: command.providerAccountId,
      environment: command.environment,
    };
  }

  /** 秘密 + 环境一致性（前缀是唯一判据，单一来源 `PAYSWAP_STRIPE_AUTH_SPEC`）。 */
  async function credentialFor(
    slot: PayswapStripeCredentialSlot,
  ): Promise<{ ok: true; secret: string } | { ok: false; reason: ReturnType<typeof refusal> }> {
    const resolved = dependencies.resolveCredential
      ? await dependencies.resolveCredential(slot)
      : null;
    if (resolved === null || resolved.trim().length === 0) {
      return {
        ok: false,
        reason: refusal("credential_unavailable", `no credential for ${slot.connectedAccountId}`),
      };
    }
    const secret = resolved.trim();
    const derived = derivePayswapSecretKeyMode(secret, PAYSWAP_STRIPE_AUTH_SPEC);
    const expected = slot.environment === "sandbox" ? "test" : "live";
    if (derived !== expected) {
      return {
        ok: false,
        reason: refusal(
          "environment_mismatch",
          `the stored Stripe key is '${derived ?? "unrecognized"}' but the command declares '${slot.environment}'`,
        ),
      };
    }
    return { ok: true, secret };
  }

  function headersFor(
    secret: string,
    command: PayswapProviderSubmission,
    request: StripeHttpRequest,
  ): Record<string, string> {
    const headers: Record<string, string> = { Authorization: `Bearer ${secret}` };
    if (request.method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Idempotency-Key"] = command.idempotencyKey;
    }
    if (request.onConnectedAccount) {
      headers["Stripe-Account"] = command.providerAccountId;
    }
    return headers;
  }

  return {
    provider: "stripe",
    supportedOperations: Object.freeze([...PAYSWAP_STRIPE_WRITE_OPERATIONS]),

    async submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome> {
      const built = buildRequest(command, dependencies.collectionSuccessUrl);
      if (!built.ok) {
        return refusal(built.code, built.detail);
      }
      const credential = await credentialFor(slotOf(command));
      if (!credential.ok) {
        return credential.reason;
      }

      let response: Response;
      try {
        const init: ApiRequestInit = {
          method: built.request.method,
          headers: headersFor(credential.secret, command, built.request),
          timeoutMs,
        };
        if (built.request.body !== null) {
          init.body = built.request.body;
        }
        response = await apiClient.request(`${apiBase}${built.request.path}`, init);
      } catch (error) {
        // 提交前无法证明请求未送达 —— 只能是 unknown（法则 5）。
        return {
          kind: "unknown",
          note: `stripe transport failed before an answer was read: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        };
      }

      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // 非 JSON：只有状态码可判；2xx 无载荷 = 无法确认对象 = unknown。
      }

      if (response.status === 200 || response.status === 201) {
        const objectId = readString(body, "id");
        if (objectId === null) {
          return {
            kind: "unknown",
            note: `stripe answered HTTP ${response.status} without an object id; no reference to read back`,
          };
        }
        const kind = command.operation as (typeof PAYSWAP_STRIPE_WRITE_OPERATIONS)[number];
        // J-FIX-13：Checkout Session 应答的结算对象是**展开的 payment_intent** ——
        // providerRef 指向 PI（既有读回 /v1/payment_intents/{id} 面不变）；PI 缺席
        //（未展开/未创建）= 无读回引用 → unknown（诚实，绝不拿 session id 冒充）。
        // 判据 = 请求路径（checkout 会话），manual 捕获的 PI 路径不受影响。
        const isCheckoutSession = built.request.path === "/v1/checkout/sessions";
        const sessionIntentId = isCheckoutSession
          ? readString(
              typeof (body as { payment_intent?: unknown })?.payment_intent === "object" &&
                (body as { payment_intent?: unknown }).payment_intent !== null
                ? ((body as { payment_intent: Record<string, unknown> }).payment_intent as Record<string, unknown>)
                : {},
              "id",
            )
          : null;
        if (isCheckoutSession && sessionIntentId === null) {
          return {
            kind: "unknown",
            note: "stripe answered the checkout session without an expanded payment_intent; no settlement reference to read back",
          };
        }
        return {
          kind: "submitted",
          providerRef: {
            canonicalKind: CANONICAL_KIND_BY_OPERATION[kind],
            providerObjectId: sessionIntentId ?? objectId,
          },
          providerStatus: readString(body, "status") ?? "created",
          acknowledgedAt: new Date().toISOString(),
        };
      }

      const stripeError = readStripeError(body);
      if (response.status === 402 || stripeError.type === "card_error") {
        return {
          kind: "declined",
          code: stripeError.declineCode ?? stripeError.code ?? "card_declined",
          providerStatus: stripeError.type ?? `http_${response.status}`,
        };
      }
      if (response.status === 400) {
        // 参数错：请求被拒，未产生资金效果。
        return {
          kind: "failed",
          code: stripeError.code ?? "provider_rejected_request",
          message: "Stripe rejected the request parameters (HTTP 400); nothing moved.",
        };
      }
      if (response.status === 401) {
        return { kind: "failed", code: "provider_authentication_failed", message: "HTTP 401" };
      }
      if (response.status === 403) {
        return { kind: "failed", code: "provider_permission_denied", message: "HTTP 403" };
      }
      if (response.status === 404) {
        return {
          kind: "failed",
          code: "provider_object_not_found",
          message: "HTTP 404 — the referenced object does not exist on this account.",
        };
      }
      if (response.status === 409) {
        // 同键请求在途：另一个请求可能成功 —— 绝不能报 failed。
        return {
          kind: "unknown",
          note: "stripe answered HTTP 409: a request with this Idempotency-Key is in flight.",
        };
      }
      if (response.status === 429) {
        return {
          kind: "unknown",
          note: "stripe answered HTTP 429 (rate limited); outcome must be read back before resubmission.",
        };
      }
      return {
        kind: "unknown",
        note: `stripe answered HTTP ${response.status}; outcome not established.`,
      };
    },

    async readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome> {
      if (ref.providerRef === undefined) {
        // Stripe 没有按 Idempotency-Key 反查的端点：无引用即无法定位。
        return {
          kind: "unknown",
          note:
            "no provider object reference and Stripe exposes no idempotency-key lookup; " +
            "reconcile from the connected account's activity before any resubmission.",
        };
      }
      const path = READ_BACK_PATHS[ref.providerRef.canonicalKind];
      if (path === undefined) {
        return { kind: "unknown", note: `no Stripe read path for '${ref.providerRef.canonicalKind}'` };
      }
      const slot = dependencies.resolveAccount
        ? dependencies.resolveAccount(ref.idempotencyKey)
        : null;
      if (slot === null) {
        return {
          kind: "unknown",
          note:
            "the adapter cannot tell which connected account to read: no approved plan is " +
            "resolvable for this idempotency key (Stripe needs Stripe-Account to reach the right account).",
        };
      }
      const credential = await credentialFor(slot);
      if (!credential.ok) {
        return { kind: "unknown", note: credential.reason.message ?? "no credential for read-back" };
      }

      let response: Response;
      try {
        response = await apiClient.request(
          `${apiBase}${path.replace("{id}", encodeURIComponent(ref.providerRef.providerObjectId))}`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${credential.secret}` },
            timeoutMs,
          },
        );
      } catch (error) {
        return {
          kind: "unknown",
          note: `stripe read-back transport failed: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        };
      }
      if (response.status === 404) {
        return { kind: "no-record" };
      }
      if (response.status !== 200) {
        return { kind: "unknown", note: `stripe read-back answered HTTP ${response.status}` };
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        return { kind: "unknown", note: "stripe read-back answered with a non-JSON payload" };
      }
      return classifyReadBack(ref.providerRef.canonicalKind, body, ref.providerRef);
    },
  };
}

const READ_BACK_PATHS: Readonly<Record<PayswapProviderObjectRef["canonicalKind"], string>> = {
  collection: "/v1/payment_intents/{id}",
  charge: "/v1/charges/{id}",
  refund: "/v1/refunds/{id}",
  transfer: "/v1/transfers/{id}",
  payout: "/v1/payouts/{id}",
};

/**
 * 读回载荷 → 类型化结局。`settled` 只在**该对象自身**表明资金已动时给出：
 * PaymentIntent `succeeded`、Charge `captured`、Refund `succeeded`、Transfer 存在
 * （Stripe 的 transfer 无状态字段，见 provider facts）、Payout `paid`。
 *
 * `settledAt` 是**观测时刻**，不是 provider 的结算时刻 —— 这些对象不带结算时间戳，
 * 把 `created` 当结算法时刻会伪造证据。需要真实结算时间的场合由账本时刻与读回时刻对齐。
 */
function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  body: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  const status = readString(body, "status") ?? "";
  const currency = readString(body, "currency");

  const settledFrom = (field: string): PayswapReadBackOutcome => {
    const minor = readIntegerString(body, field);
    if (minor === null || currency === null) {
      return { kind: "unknown", note: `read-back lacks '${field}'/'currency' for settlement` };
    }
    const money = payswapFromMinorUnits(minor, currency.toUpperCase());
    if (!money.ok) {
      return { kind: "unknown", note: `cannot express '${field}' in ${currency}: ${money.code}` };
    }
    return {
      kind: "settled",
      providerRef: ref,
      providerStatus: status,
      settledAt: new Date().toISOString(),
      settledAmount: { value: money.value, currency: currency.toUpperCase() },
    };
  };

  if (kind === "collection") {
    if (status === "succeeded") return settledFrom("amount_received");
    if (status === "requires_capture" || status === "processing") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "canceled" || status === "requires_payment_method") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped payment intent status '${status}'` };
  }

  if (kind === "charge") {
    if (status === "succeeded" && readBoolean(body, "captured") !== false) {
      return settledFrom("amount_captured");
    }
    if (status === "pending") return { kind: "pending", providerStatus: status };
    if (status === "failed") {
      return { kind: "failed", reason: "provider_status:failed", providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped charge status '${status}'` };
  }

  if (kind === "refund") {
    if (status === "succeeded") return settledFrom("amount");
    if (status === "pending" || status === "requires_action") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed" || status === "canceled") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped refund status '${status}'` };
  }

  if (kind === "transfer") {
    // Stripe 的 transfer 响应没有 status 字段（provider facts 2026-12-08）：
    // 存在即已从平台余额划出；`reversed` 表示资金被退回。
    if (readBoolean(body, "reversed") === true) {
      return { kind: "failed", reason: "transfer_reversed", providerStatus: "reversed" };
    }
    return settledFrom("amount");
  }

  // payout
  if (status === "paid") return settledFrom("amount");
  if (status === "pending" || status === "in_transit") {
    return { kind: "pending", providerStatus: status };
  }
  if (status === "failed" || status === "canceled") {
    return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
  }
  return { kind: "unknown", note: `unmapped payout status '${status}'` };
}

function readString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function readIntegerString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  return null;
}

function readBoolean(body: unknown, key: string): boolean | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : null;
}

/**
 * J-FIX-13（§8 机制选择 —— **adapter 提取半**）：从**已认证的 Checkout Session
 * 应答**提取客户 checkout 动作的三面（session id / 托管页 URL / 结算 PI id）。
 * 纯函数；永不执行 URL 校验之外的语义 —— record 构造与 `actionId` 铸造、durable
 * 持久化、broker 传播是 **host 半**（shared durable schema + 传播 = TL 架构边界，
 * 见 customer-next-action.ts 头注的四半分工）。
 *
 * 拒绝面（typed，fail-closed）：非对象体 / 缺 id / 缺 url / 非字符串 url ——
 * 客户动作绝不部分提取。URL 的 https/允许表/绑定校验由
 * `validatePayswapCustomerNextAction` 在 host 侧执行（本函数不重复 —— 单一校验点）。
 */
export type StripeCheckoutActionFaces =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly url: string;
      readonly paymentIntentId: string | null;
    }
  | { readonly ok: false; readonly code: "not_a_checkout_session" | "missing_checkout_url" };

export function extractStripeCheckoutActionFaces(
  responseBody: unknown,
): StripeCheckoutActionFaces {
  if (typeof responseBody !== "object" || responseBody === null) {
    return { ok: false, code: "not_a_checkout_session" };
  }
  const body = responseBody as Record<string, unknown>;
  const sessionId = readString(body, "id");
  if (sessionId === null) {
    return { ok: false, code: "not_a_checkout_session" };
  }
  const url = readString(body, "url");
  if (url === null) {
    return { ok: false, code: "missing_checkout_url" };
  }
  const intentObject =
    typeof body.payment_intent === "object" && body.payment_intent !== null
      ? (body.payment_intent as Record<string, unknown>)
      : null;
  const paymentIntentId = intentObject === null ? null : readString(intentObject, "id");
  return { ok: true, sessionId, url, paymentIntentId };
}
