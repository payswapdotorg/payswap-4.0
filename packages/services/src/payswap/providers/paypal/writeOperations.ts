/**
 * PaySwap P8 — PayPal 写适配层（`PayswapProviderAdapter` 的 PayPal 落地）。
 *
 * 事实源：docs/payswap/provider-facts/paypal-write.md 与 provider-matrix.md §4（检索
 * 2026-12-08）。与事实冲突处以事实为准；事实沉默处不发明行为 —— 按下述映射或 typed 拒绝。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **只做映射**：契约操作 → 一次 PayPal POST。不选账户、不核收款方、不判能力、不审批、
 *    不去重、不重试、不判结算 —— 全在 host 侧 authority。
 * 2. **一次提交 = 一次 POST**：`submit` 零重试；重试由 host 用**同一** `PayPal-Request-Id`
 *    重发（省略该头 PayPal 会**复制**请求 —— 事实 §2；Orders/Refunds 保留期 NOT STATED，
 *    matrix §7 保守 24 h；Payouts 30 天）。
 * 3. **金额零换算**：PayPal 的 `value` 本就是十进制主单位字符串 —— 原样透传，绝不
 *    minor-unit 换算、绝不取整；只做可表达性校验（`payswapMinorUnitExponent`：`1.005`
 *    USD = 拒绝，表外货币 = 拒绝）。
 * 4. **环境闭门**：缺省 base = 官方沙箱 `https://api-m.sandbox.paypal.com`；live base
 *    （`https://api-m.paypal.com`）只派生、永不启用 —— `environment=live` 在任何网络前以
 *    `environment_live_gate_closed` 拒绝（能力门同码；matrix §6）。PayPal 凭据无官方模式
 *    前缀（PAYSWAP_PAYPAL_EVIDENCE_PIN），无 Stripe 式前缀推导；live 门只看命令环境。
 * 5. **unknown ≠ failed**：409/429（Payouts 官方 400 POST/min）/5xx/传输异常/无 id 的
 *    202/207 多单元混合一律 `unknown` —— 请求可能已生效；只有可证明**未生效**的答复
 *    （400/401/403/404、402/INSTRUMENT_DECLINED 拒付）才 `failed`/`declined`。
 * 6. **幂等与元数据**：写 POST 带 `PayPal-Request-Id` = 幂等键（token 交换不带 —— 该值须
 *    按 API 调用类型唯一）。Payouts 另带 `sender_batch_id` = 幂等键（官方 30 天独立去重；
 *    同身份复用同 id 正是官方「5nn 可安全重试」形态；长度上限 NOT STATED —— 不发明截断，
 *    超长被拒 = 400 = failed）。Orders 的关联标识只走官方允许的 `purchase_units`
 *    `custom_id`/`reference_id`（幂等键在头里）；Payouts 不夹带额外字段；任何字段不携带
 *    凭据材料。
 * 7. **秘密零外泄**：凭据对只进 token 交换的 Basic 头，access_token 只进 Bearer 头；
 *    不日志、不持久化、不投影；token 缓存于闭包（不落盘、不跨实例）。
 * 8. **读回是权威面**：`submit` 的返回值永不声称结算。PayPal 无按 `PayPal-Request-Id`
 *    反查的端点（事实 §8 只给对象 GET）—— 无 provider 引用 = `unknown` 并明说原因，不猜。
 * 9. **沙箱退款即时 ≠ 生产时序**：官方「sandbox 退款即时完成，生产 3–5 个工作日」（事实
 *    §3/§5）—— 沙箱绿灯不构成生产退款时序的证据（P8 交接明文）。
 *
 * 操作面（matrix §4）：`collections.create` supported → POST /v2/checkout/orders
 * {intent:"CAPTURE"}（`captureMethod=manual` 拒绝 —— manual 在 PayPal = AUTHORIZE intent +
 * authorization capture 流，未实现；静默降级会把「承诺冻结」变成「立即入账」）；
 * `collections.confirm` supported → POST /v2/checkout/orders/{id}/capture（无 body，官方
 * 示例即空体；应答体是 **order** 资源 → providerRef = order，读回只认
 * `purchase_units[].payments.captures[].status` —— order COMPLETED ≠ paid，事实 trap 1）；
 * `refunds.create` supported → POST /v2/payments/captures/{capture_id}/refund（目标必须
 * canonicalKind "charge" = 一次 capture；全额退款 = 空 body，事实 §3）；`payouts.create`
 * conditional → POST /v1/payments/payouts（sender_batch_header + 单 item；receiver =
 * beneficiary.providerDestinationId；recipient_type 缺省 EMAIL，不涉沙箱不支持的 PHONE；
 * 条件 —— 已激活 verified business 账户/国家/余额 —— 是账户状态 → host 能力门
 * capability_restricted，适配层只做映射）。`collections.capture` / `transfers.create`
 * **不声明**：前者仅 AUTHORIZE 流（conditional，/v2/payments/authorizations/{id}/capture，
 * 未实现）；后者 PayPal 无 connected-account transfer（matrix §6 unavailable，typed reason
 * `operation_not_supported_by_provider`）—— 两者由契约在派发前以
 * `adapter_operation_not_supported` 拒绝，本层不发明操作。
 */

import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_PAYPAL_AUTH_SPEC,
  payswapMinorUnitExponent,
  payswapMoneyValueRegex,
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

const DEFAULT_TIMEOUT_MS = 20_000;

/** PayPal 的写操作全集（本 adapter 声明实现的面 —— matrix §4 的 supported 行）。 */
export const PAYSWAP_PAYPAL_WRITE_OPERATIONS = [
  "collections.create",
  "collections.confirm",
  "refunds.create",
  "payouts.create",
] as const;

export const PAYSWAP_PAYPAL_WRITE_REFUSAL_CODES = [
  "adapter_operation_not_supported",
  "credential_unavailable",
  "environment_live_gate_closed",
  "amount_required",
  "amount_refused",
  "capture_method_missing",
  "capture_method_manual_unavailable",
  "beneficiary_destination_missing",
  "object_reference_missing",
  "provider_reference_kind_mismatch",
] as const;
export type PayswapPaypalWriteRefusalCode = (typeof PAYSWAP_PAYPAL_WRITE_REFUSAL_CODES)[number];

/** 凭据槽标识：适配层只需要「哪个连接账户、哪个环境」。 */
export interface PayswapPaypalCredentialSlot {
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly environment: PayswapOperationEnvironment;
}

/** PayPal OAuth2 client-credentials 凭据对（host 从 credential store 解出）。 */
export interface PayswapPaypalClientCredential {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface PayswapPaypalWriteDependencies {
  /** HTTP transport（缺省 = globalThis.fetch + AbortController 超时执行）。 */
  readonly apiClient?: ApiClient;
  /** 端点基 URL（缺省官方沙箱 base；本地真连线测试可注入）。 */
  readonly apiBase?: string;
  readonly timeoutMs?: number;
  /**
   * 凭据解析。host 从 credential store 取；缺省 = 无凭据（typed 拒绝，零网络）。
   * 只收到槽标识（不是整个命令）—— 秘密解析不需要知道金额或收款方。
   */
  readonly resolveCredential?: (
    slot: PayswapPaypalCredentialSlot,
  ) => Promise<PayswapPaypalClientCredential | null>;
  /** 按幂等键定位凭据槽（读回用）。缺省 = 不知道 = 读回 `unknown`。 */
  readonly resolveAccount?: (idempotencyKey: string) => PayswapPaypalCredentialSlot | null;
}

/** 派生的环境 base（官方 server URL，PAYSWAP_PAYPAL_EVIDENCE_PIN 在案）。 */
function baseFor(environment: PayswapOperationEnvironment): string {
  const urls = PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.apiBaseUrl;
  return environment === "live" ? urls.live : urls.test;
}

interface PaypalHttpRequest {
  readonly method: "POST" | "GET";
  readonly path: string;
  readonly body: string | null;
}

type BuildResult =
  | { readonly ok: true; readonly request: PaypalHttpRequest }
  | { readonly ok: false; readonly code: PayswapPaypalWriteRefusalCode; readonly detail: string };

/** BuildResult 的拒绝形态（单行折叠用 —— 语义同 refusal）。 */
function deny(code: PayswapPaypalWriteRefusalCode, detail: string): BuildResult {
  return { ok: false, code, detail };
}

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
  code: PayswapPaypalWriteRefusalCode,
  message: string,
): { readonly kind: "failed"; readonly code: string; readonly message: string } {
  return { kind: "failed", code, message };
}

/** 可表达性校验（法则 3）：有效小数位（去尾零后）≤ ISO 4217 指数；表外货币拒绝。 */
function expressibleAmount(
  money: PayswapMoney,
): { ok: true } | { ok: false; code: PayswapPaypalWriteRefusalCode; detail: string } {
  if (!payswapMoneyValueRegex.test(money.value)) {
    return { ok: false, code: "amount_refused", detail: `not a canonical decimal: ${money.value}` };
  }
  const exponent = payswapMinorUnitExponent(money.currency);
  if (exponent === null) {
    return { ok: false, code: "amount_refused", detail: `currency ${money.currency} is not in the ISO 4217 minor-unit table` };
  }
  const fraction = (money.value.split(".")[1] ?? "").replace(/0+$/, "");
  if (fraction.length > exponent) {
    return { ok: false, code: "amount_refused", detail: `${money.value} has more significant fraction digits than ${money.currency} allows (${exponent})` };
  }
  return { ok: true };
}

/** Orders 的关联标识（法则 6）：custom_id = operation+leg，reference_id = authorization。 */
function orderCorrelationFields(command: PayswapProviderSubmission): Record<string, string> {
  return {
    custom_id: `payswap:${command.operationId}:${command.legId}`,
    reference_id: `payswap:${command.authorizationId}`,
  };
}

function requireObject(
  command: PayswapProviderSubmission,
  kind: "collection" | "charge",
): { ok: true; id: string } | { ok: false; code: PayswapPaypalWriteRefusalCode; detail: string } {
  if (command.object === null) {
    return { ok: false, code: "object_reference_missing", detail: `${command.operation} needs an object` };
  }
  if (command.object.canonicalKind !== kind) {
    return { ok: false, code: "provider_reference_kind_mismatch", detail: `${command.operation} cannot target '${command.object.canonicalKind}'` };
  }
  return { ok: true, id: command.object.providerObjectId };
}

/** 契约操作 → 一次 PayPal POST（纯函数；网络前完成全部拒绝判定）。 */
function buildRequest(command: PayswapProviderSubmission): BuildResult {
  // 环境门（法则 4）先于一切 —— 与能力门的固定次序一致（live 永远先拒）。
  if (command.environment !== "sandbox") {
    return deny("environment_live_gate_closed", "the live gate is closed; only sandbox commands reach the PayPal adapter");
  }
  if (!(PAYSWAP_PAYPAL_WRITE_OPERATIONS as readonly string[]).includes(command.operation)) {
    return deny("adapter_operation_not_supported", command.operation);
  }

  switch (command.operation) {
    case "collections.create": {
      if (command.amount === null) return deny("amount_required", "collections.create needs an amount");
      if (command.captureMethod === null) {
        return deny("capture_method_missing", "collections.create needs captureMethod (automatic or manual)");
      }
      // manual capture 在 PayPal = AUTHORIZE 流（matrix §4 conditional，本层未实现）。
      if (command.captureMethod !== "automatic") {
        return deny("capture_method_manual_unavailable", "PayPal manual capture needs the AUTHORIZE-intent authorization flow, which this adapter does not implement");
      }
      const amount = expressibleAmount(command.amount);
      if (!amount.ok) return { ok: false, code: amount.code, detail: amount.detail };
      const purchaseUnit = {
        amount: { currency_code: command.amount.currency, value: command.amount.value },
        ...orderCorrelationFields(command),
      };
      const request: PaypalHttpRequest = {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({ intent: "CAPTURE", purchase_units: [purchaseUnit] }),
      };
      return { ok: true, request };
    }

    case "collections.confirm": {
      const object = requireObject(command, "collection");
      if (!object.ok) return object;
      // capture 的 body 可选且官方示例为空体（事实 §1.1）—— 不带金额：金额属于
      // order 本身，重发金额等于另立一笔。
      const path = `/v2/checkout/orders/${encodeURIComponent(object.id)}/capture`;
      return { ok: true, request: { method: "POST", path, body: null } };
    }

    case "refunds.create": {
      // PayPal 退款只针对 capture（事实 §3 端点形态）；order 不能直接退款。
      const object = requireObject(command, "charge");
      if (!object.ok) return object;
      const path = `/v2/payments/captures/${encodeURIComponent(object.id)}/refund`;
      if (command.amount !== null) {
        const amount = expressibleAmount(command.amount);
        if (!amount.ok) return { ok: false, code: amount.code, detail: amount.detail };
        const body = JSON.stringify({ amount: { currency_code: command.amount.currency, value: command.amount.value } });
        return { ok: true, request: { method: "POST", path, body } };
      }
      // 无金额 = 全额退款 = 空请求体（事实 §3 明文）。
      return { ok: true, request: { method: "POST", path, body: null } };
    }

    case "payouts.create": {
      if (command.amount === null) return deny("amount_required", "payouts.create needs an amount");
      const amount = expressibleAmount(command.amount);
      if (!amount.ok) return { ok: false, code: amount.code, detail: amount.detail };
      const receiver = command.beneficiary?.providerDestinationId;
      if (receiver === undefined || receiver.length === 0) {
        return deny("beneficiary_destination_missing", "payouts.create needs a provider destination (payouts items[].receiver)");
      }
      // sender_batch_id = 官方独立去重机制（事实 §4.1 / matrix §4）：同一幂等身份复用同一 id。
      // recipient_type 缺省 EMAIL（官方记载）—— 不发明其它类型的推导。
      const payoutItem = { amount: { currency_code: command.amount.currency, value: command.amount.value }, receiver };
      const request: PaypalHttpRequest = {
        method: "POST",
        path: "/v1/payments/payouts",
        body: JSON.stringify({ sender_batch_header: { sender_batch_id: command.idempotencyKey }, items: [payoutItem] }),
      };
      return { ok: true, request };
    }

    default:
      return deny("adapter_operation_not_supported", String(command.operation));
  }
}

/** 提交应答里对象 id 的位置：payouts 的 id 在 `batch_header.payout_batch_id`。 */
function submittedObjectId(
  operation: (typeof PAYSWAP_PAYPAL_WRITE_OPERATIONS)[number],
  body: unknown,
): string | null {
  if (operation === "payouts.create") {
    const batchHeader = readObject(body, "batch_header");
    const batchId = batchHeader === null ? null : readString(batchHeader, "payout_batch_id");
    if (batchId !== null) return batchId;
  }
  return readString(body, "id");
}

const CANONICAL_KIND_BY_OPERATION: Readonly<
  Record<(typeof PAYSWAP_PAYPAL_WRITE_OPERATIONS)[number], PayswapProviderObjectRef["canonicalKind"]>
> = {
  "collections.create": "collection",
  "collections.confirm": "collection",
  "refunds.create": "refund",
  "payouts.create": "payout",
};

/** PayPal 错误载荷的**最小**读取（只取 name/details[].issue，不保留原始载荷）。 */
function readPaypalError(body: unknown): { name: string | null; issue: string | null } {
  if (typeof body !== "object" || body === null) return { name: null, issue: null };
  const record = body as Record<string, unknown>;
  const name = typeof record.name === "string" && record.name.length > 0 ? record.name : null;
  let issue: string | null = null;
  if (Array.isArray(record.details)) {
    const first = record.details.find(
      (entry) => typeof entry === "object" && entry !== null && typeof (entry as Record<string, unknown>).issue === "string",
    );
    if (first !== undefined) issue = (first as Record<string, unknown>).issue as string;
  }
  return { name, issue };
}

/** 任何错误载荷里出现 INSTRUMENT_DECLINED 即拒付证据（拒付 ≠ failed）。 */
function namesInstrumentDecline(body: unknown): boolean {
  return JSON.stringify(body ?? "").includes("INSTRUMENT_DECLINED");
}

/**
 * 创建真实 PayPal 写适配层（`PayswapProviderAdapter` 的 PayPal 实现）。
 * 缺省无凭据 = typed 拒绝、零网络 —— 单测/装配面不受影响。
 */
export function createPaypalWriteAdapter(
  dependencies: PayswapPaypalWriteDependencies = {},
): PayswapProviderAdapter {
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 缺省 = 官方沙箱 base；live base 只派生（baseFor），永不路由（法则 4）。
  const apiBase = (dependencies.apiBase ?? baseFor("sandbox")).replace(/\/+$/, "");
  const apiClient = dependencies.apiClient ?? createDefaultApiClient(timeoutMs);
  let cachedToken: { token: string; expiresAt: number; clientId: string; clientSecret: string } | null = null;

  /** 凭据对（fail-closed：缺 = typed 拒绝；空白 = 同拒绝）。 */
  async function credentialFor(
    slot: PayswapPaypalCredentialSlot,
  ): Promise<{ ok: true; credential: PayswapPaypalClientCredential } | { ok: false; reason: ReturnType<typeof refusal> }> {
    const resolved = dependencies.resolveCredential ? await dependencies.resolveCredential(slot) : null;
    const clientId = resolved?.clientId.trim() ?? "";
    const clientSecret = resolved?.clientSecret.trim() ?? "";
    if (resolved === null || clientId.length === 0 || clientSecret.length === 0) {
      return { ok: false, reason: refusal("credential_unavailable", `no client credential pair for ${slot.connectedAccountId}`) };
    }
    return { ok: true, credential: { clientId, clientSecret } };
  }

  /** client_credentials token 交换（闭包缓存 —— 短期、不持久化、不投影）。 */
  async function bearerToken(
    credential: PayswapPaypalClientCredential,
  ): Promise<{ ok: true; token: string } | { ok: false; status: number; detail: string }> {
    const now = Date.now();
    if (
      cachedToken !== null &&
      cachedToken.clientId === credential.clientId &&
      cachedToken.clientSecret === credential.clientSecret &&
      now < cachedToken.expiresAt - 30_000
    ) {
      return { ok: true, token: cachedToken.token };
    }
    const basic = Buffer.from(`${credential.clientId}:${credential.clientSecret}`, "utf8").toString("base64");
    let response: Response;
    try {
      response = await apiClient.request(apiBase + PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.tokenPath, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        timeoutMs,
      });
    } catch (error) {
      return { ok: false, status: 0, detail: `paypal token exchange transport failed: ${error instanceof Error ? error.message : "unknown"}` };
    }
    if (response.status === 401) {
      return { ok: false, status: 401, detail: "PayPal rejected the client credentials (HTTP 401 on the token exchange)." };
    }
    if (response.status !== 200) {
      return { ok: false, status: response.status, detail: `PayPal answered HTTP ${response.status} on the token exchange.` };
    }
    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      return { ok: false, status: response.status, detail: "The PayPal token exchange returned a malformed (non-JSON) body." };
    }
    if (typeof parsed.access_token !== "string" || parsed.access_token.trim().length === 0) {
      return { ok: false, status: response.status, detail: "The PayPal token exchange returned no access token." };
    }
    const expiresIn = typeof parsed.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    cachedToken = {
      token: parsed.access_token,
      expiresAt: now + expiresIn * 1000,
      clientId: credential.clientId,
      clientSecret: credential.clientSecret,
    };
    return { ok: true, token: parsed.access_token };
  }

  return {
    provider: "paypal",
    supportedOperations: Object.freeze([...PAYSWAP_PAYPAL_WRITE_OPERATIONS]),

    async submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome> {
      const built = buildRequest(command);
      if (!built.ok) {
        return refusal(built.code, built.detail);
      }
      const credential = await credentialFor({
        connectedAccountId: command.connectedAccountId,
        providerAccountId: command.providerAccountId,
        environment: command.environment,
      });
      if (!credential.ok) {
        return credential.reason;
      }
      const token = await bearerToken(credential.credential);
      if (!token.ok) {
        // token 交换 401 = 凭据被拒、写调用从未发出 → 可证明未动钱 → failed。
        if (token.status === 401) {
          return { kind: "failed", code: "provider_authentication_failed", message: token.detail };
        }
        // 其余 token 交换失败（5xx/传输）按 unknown 处理 —— 诚实且保守。
        return { kind: "unknown", note: token.detail };
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${token.token}`,
        // 幂等键（法则 6）：所有写 POST 必带；token 交换不带（跨类唯一性）。
        "PayPal-Request-Id": command.idempotencyKey,
        // 真实沙盒旅程（2026-12-09）：空体 POST 不带 Content-Type → PayPal 回
        // HTTP 415 —— 官方要求所有 POST 带 Content-Type（空体亦然）。
        "Content-Type": "application/json",
      };

      let response: Response;
      try {
        const init: ApiRequestInit = { method: built.request.method, headers, timeoutMs };
        if (built.request.body !== null) {
          init.body = built.request.body;
        }
        response = await apiClient.request(`${apiBase}${built.request.path}`, init);
      } catch (error) {
        // 提交前无法证明请求未送达 —— 只能是 unknown（法则 5）。
        return {
          kind: "unknown",
          note: `paypal transport failed before an answer was read: ${error instanceof Error ? error.message : "unknown"}`,
        };
      }

      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // 非 JSON：只有状态码可判；2xx 无载荷 = 无法确认对象 = unknown。
      }

      if (response.status === 200 || response.status === 201) {
        // 200 = 幂等重放（PayPal 返回**当前**状态而非原始应答 —— 事实 §2）；201 = 首次成功。
        // 二者同映射：submitted + 同一对象 id。
        const outcome = submittedOutcome(command, body, "created");
        if (outcome !== null) return outcome;
        return { kind: "unknown", note: `paypal answered HTTP ${response.status} without an object id; no reference to read back` };
      }

      if (response.status === 202) {
        // 异步受理（事实 §9）：有对象 id 才能 submitted；空体 = 无引用 = unknown。
        const outcome = submittedOutcome(command, body, "accepted");
        if (outcome !== null) return outcome;
        return { kind: "unknown", note: "paypal answered HTTP 202 (asynchronous) without an object id; outcome must be established by reconciliation." };
      }

      if (response.status === 207) {
        // 多单元混合结果（事实 §9）：部分成功部分失败 —— 绝不结算、绝不报失败。
        return { kind: "unknown", note: "paypal answered HTTP 207 (mixed multi-unit outcome); per-unit adjudication needs the operator." };
      }

      const paypalError = readPaypalError(body);
      if (response.status === 402 || namesInstrumentDecline(body)) {
        return { kind: "declined", code: paypalError.issue ?? "instrument_declined", providerStatus: paypalError.name ?? `http_${response.status}` };
      }
      if (response.status === 400) {
        // 参数错：请求被拒，未产生资金效果（Payouts 的初始扫描失败同样在此）。
        return { kind: "failed", code: paypalError.name ?? "provider_rejected_request", message: "PayPal rejected the request parameters (HTTP 400); nothing moved." };
      }
      if (response.status === 401) {
        return { kind: "failed", code: "provider_authentication_failed", message: "HTTP 401" };
      }
      if (response.status === 403) {
        return { kind: "failed", code: "provider_permission_denied", message: "HTTP 403" };
      }
      if (response.status === 404) {
        return { kind: "failed", code: "provider_object_not_found", message: "HTTP 404 — the referenced object does not exist for this credential." };
      }
      if (response.status === 422) {
        // 422（UNPROCESSABLE_ENTITY，真实沙盒旅程 2026-12-09）：订单状态确定性
        // 错误（如 ORDER_NOT_APPROVED）—— capture 要么 201/200 完成、要么 202
        // 异步、要么 422 拒绝 —— 422 = 可证明零状态变更（nothing moved）。
        return {
          kind: "failed",
          code: paypalError.issue ?? paypalError.name ?? "provider_state_rejected",
          message: "PayPal answered HTTP 422 (provably no state change); nothing moved.",
        };
      }
      if (response.status === 409) {
        // 同键请求在途 / 重复键：另一个请求可能成功 —— 绝不能报 failed。
        return { kind: "unknown", note: "paypal answered HTTP 409: a request with this PayPal-Request-Id is in flight or the key collides." };
      }
      if (response.status === 429) {
        return { kind: "unknown", note: "paypal answered HTTP 429 (rate limited); outcome must be read back before resubmission." };
      }
      return { kind: "unknown", note: `paypal answered HTTP ${response.status}; outcome not established.` };
    },

    async readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome> {
      if (ref.providerRef === undefined) {
        // PayPal 没有按 PayPal-Request-Id 反查的端点：无引用即无法定位（法则 8）。
        return {
          kind: "unknown",
          note:
            "no provider object reference and PayPal exposes no idempotency-key lookup; reconcile " +
            "from the account's activity before any resubmission.",
        };
      }
      const path = READ_BACK_PATHS[ref.providerRef.canonicalKind];
      if (path === undefined) {
        return { kind: "unknown", note: `no PayPal read path for '${ref.providerRef.canonicalKind}'` };
      }
      const slot = dependencies.resolveAccount ? dependencies.resolveAccount(ref.idempotencyKey) : null;
      if (slot === null) {
        return {
          kind: "unknown",
          note:
            "the adapter cannot tell which credential to read with: no approved plan is resolvable " +
            "for this idempotency key (PayPal read-back needs the credential pair to mint a token).",
        };
      }
      const credential = await credentialFor(slot);
      if (!credential.ok) {
        return { kind: "unknown", note: credential.reason.message ?? "no credential for read-back" };
      }
      const token = await bearerToken(credential.credential);
      if (!token.ok) {
        return { kind: "unknown", note: token.detail };
      }

      let response: Response;
      try {
        response = await apiClient.request(
          `${apiBase}${path.replace("{id}", encodeURIComponent(ref.providerRef.providerObjectId))}`,
          { method: "GET", headers: { Authorization: `Bearer ${token.token}` }, timeoutMs },
        );
      } catch (error) {
        return { kind: "unknown", note: `paypal read-back transport failed: ${error instanceof Error ? error.message : "unknown"}` };
      }
      if (response.status === 404) {
        return { kind: "no-record" };
      }
      if (response.status !== 200) {
        return { kind: "unknown", note: `paypal read-back answered HTTP ${response.status}` };
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        return { kind: "unknown", note: "paypal read-back answered with a non-JSON payload" };
      }
      return classifyReadBack(ref.providerRef.canonicalKind, body, ref.providerRef);
    },
  };
}

/**
 * 200/201（首次成功或幂等重放）与 202（异步受理，事实 §9）的共用收束：有对象 id 才
 * submitted；payouts 的 id 在 `batch_header.payout_batch_id`。缺 id = 无引用可读回 = null。
 */
function submittedOutcome(
  command: PayswapProviderSubmission,
  body: unknown,
  statusFallback: string,
): PayswapProviderSubmitOutcome | null {
  const operation = command.operation as (typeof PAYSWAP_PAYPAL_WRITE_OPERATIONS)[number];
  const objectId = submittedObjectId(operation, body);
  if (objectId === null) return null;
  return {
    kind: "submitted",
    providerRef: { canonicalKind: CANONICAL_KIND_BY_OPERATION[operation], providerObjectId: objectId },
    providerStatus:
      readString(body, "status") ?? readString(readObject(body, "batch_header"), "batch_status") ?? statusFallback,
    acknowledgedAt: new Date().toISOString(),
  };
}

const READ_BACK_PATHS: Readonly<Partial<Record<PayswapProviderObjectRef["canonicalKind"], string>>> = {
  collection: "/v2/checkout/orders/{id}",
  // capture 的直读路径（matrix §4 collections.confirm 读回证据行）；本层提交只产
  // order 引用，直读 capture 仅为 host 手持 capture 引用时兜底。
  charge: "/v2/payments/captures/{id}",
  refund: "/v2/payments/refunds/{id}",
  payout: "/v1/payments/payouts/{id}",
  // transfer：PayPal 无此对象（matrix §4 unavailable 行）—— 无读路径。
};

/**
 * 读回载荷 → 类型化结局。`settled` 只在**该对象自身**表明资金已动**且**给出实际金额+
 * 币种时给出（无金额的 settled 主张契约非法 —— 缺金额一律 unknown）。PayPal 的金额本
 * 就是十进制主单位字符串：原样透传，无换算。`settledAt` 是**观测时刻**，不是 provider
 * 的结算时刻 —— 这些对象不带结算时间戳。
 *
 * 状态词表（全部来自事实文档，检索 2026-12-08）：capture `status`（§1.3）COMPLETED =
 * 已入账，PARTIALLY_REFUNDED/REFUNDED 是完成后的下游退款状态（capture 本身已结算，退款
 * 另有独立 leg 读回），PENDING 是一等公民（§1.4/§9），DECLINED/FAILED = 资金未动；
 * refund `status`（§3）每值含义官方 NOT STATED，终态未完成（FAILED/CANCELLED）→ failed；
 * payout `batch_status`（§4.2）/ item `transaction_status`（§4.3）批 SUCCESS ≠ item
 * SUCCESS（trap 7）—— 本层只建单 item 批，items 数 ≠ 1 即 unknown。
 */
function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  body: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  if (kind === "collection") {
    const status = readString(body, "status") ?? "";
    if (status === "CREATED" || status === "SAVED" || status === "APPROVED" || status === "PAYER_ACTION_REQUIRED") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "VOIDED") {
      return { kind: "failed", reason: "provider_status:VOIDED", providerStatus: status };
    }
    if (status === "COMPLETED") {
      // 事实 trap 1：order COMPLETED 可能是 authorized / captured / declined ——
      // 只认 purchase_units[].payments.captures[].status。
      const units = readArray(body, "purchase_units");
      if (units === null || units.length !== 1) {
        return { kind: "unknown", note: "the order is COMPLETED but does not carry exactly one purchase unit; per-unit adjudication needs the operator" };
      }
      const captures = readArray(readObject(units[0], "payments"), "captures");
      if (captures === null || captures.length !== 1) {
        // 例如 AUTHORIZE 单元（payments.authorizations）—— 无 capture 证据。
        return { kind: "unknown", note: "the order is COMPLETED but carries no capture evidence; authorized, captured and declined are all possible" };
      }
      return classifyCapture(captures[0], ref);
    }
    return { kind: "unknown", note: `unmapped order status '${status}'` };
  }

  if (kind === "charge") {
    return classifyCapture(body, ref);
  }

  if (kind === "refund") {
    const status = readString(body, "status") ?? "";
    if (status === "COMPLETED") return settledFrom(readObject(body, "amount"), ref, status, "amount");
    if (status === "PENDING") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "FAILED" || status === "CANCELLED") {
      // 每值含义 NOT STATED（事实 §3）；终态未完成 = failed（非 settled）。
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped refund status '${status}'` };
  }

  // payout（batch GET；本层只建单 item 批）。
  const batchStatus = readString(readObject(body, "batch_header"), "batch_status") ?? "";
  if (batchStatus === "PENDING" || batchStatus === "PROCESSING") {
    return { kind: "pending", providerStatus: batchStatus };
  }
  if (batchStatus === "DENIED" || batchStatus === "CANCELED") {
    return { kind: "failed", reason: `provider_status:${batchStatus}`, providerStatus: batchStatus };
  }
  if (batchStatus === "SUCCESS") {
    // 事实 trap 7：批 SUCCESS ≠ item SUCCESS —— 必须逐 item 判定。
    const items = readArray(body, "items");
    if (items === null || items.length !== 1) {
      return { kind: "unknown", note: "the payout batch is SUCCESS but does not carry exactly one item; per-item adjudication needs the operator" };
    }
    const itemStatus = readString(items[0], "transaction_status") ?? "";
    if (itemStatus === "SUCCESS") {
      // item 金额在批应答里的位置随 schema 走：items[0].amount，兼容
      // items[0].payout_item.amount；皆缺 = 金额证据缺失 = unknown。
      const item = items[0];
      const money = readObject(item, "amount") ?? readObject(readObject(item, "payout_item"), "amount");
      if (money === null) {
        return { kind: "unknown", note: "the payout item succeeded but the batch response carries no item amount; settlement is unproven" };
      }
      return settledFrom(money, ref, itemStatus, "item");
    }
    if (itemStatus === "FAILED" || itemStatus === "BLOCKED" || itemStatus === "RETURNED" || itemStatus === "REVERSED" || itemStatus === "REFUNDED") {
      return { kind: "failed", reason: `provider_status:${itemStatus}`, providerStatus: itemStatus };
    }
    if (itemStatus === "PENDING" || itemStatus === "ONHOLD" || itemStatus === "UNCLAIMED") {
      return { kind: "pending", providerStatus: itemStatus };
    }
    return { kind: "unknown", note: `unmapped payout item status '${itemStatus}'` };
  }
  return { kind: "unknown", note: `unmapped payout batch status '${batchStatus}'` };
}

/** capture 载荷（order 内嵌或直读）→ 结局；金额取该 capture 自带的 amount。 */
function classifyCapture(capture: unknown, ref: PayswapProviderObjectRef): PayswapReadBackOutcome {
  const status = readString(capture, "status") ?? "";
  if (status === "COMPLETED" || status === "PARTIALLY_REFUNDED" || status === "REFUNDED") {
    return settledFrom(readObject(capture, "amount"), ref, status, "amount");
  }
  if (status === "PENDING") {
    return { kind: "pending", providerStatus: status };
  }
  if (status === "DECLINED" || status === "FAILED") {
    return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
  }
  return { kind: "unknown", note: `unmapped capture status '${status}'` };
}

/** 终态完成 → settled；金额/币种缺失或非规范 = unknown（无金额的 settled 非法）。 */
function settledFrom(
  amount: unknown,
  ref: PayswapProviderObjectRef,
  status: string,
  sourceLabel: string,
): PayswapReadBackOutcome {
  const value = readString(amount, "value");
  const currency = readString(amount, "currency_code");
  if (value === null || currency === null) {
    return { kind: "unknown", note: `read-back lacks '${sourceLabel}'/'currency_code' for settlement (status ${status})` };
  }
  if (!payswapMoneyValueRegex.test(value)) {
    return { kind: "unknown", note: `read-back amount '${value}' is not a canonical decimal` };
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    return { kind: "unknown", note: `read-back currency '${currency}' is not an uppercase ISO 4217 code` };
  }
  return {
    kind: "settled",
    providerRef: ref,
    providerStatus: status,
    settledAt: new Date().toISOString(),
    // PayPal 的 value 即十进制主单位 —— 原样透传（法则 3）。
    settledAmount: { value, currency },
  };
}

function readObject(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return null;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "object" && value !== null ? value : null;
}

function readArray(source: unknown, key: string): readonly unknown[] | null {
  if (typeof source !== "object" || source === null) return null;
  const value = (source as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : null;
}

function readString(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}
