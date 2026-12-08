/**
 * PaySwap P8 — Paystack 写适配层（`PayswapProviderAdapter` 的 Paystack 落地）。
 * 事实来源：`docs/payswap/provider-facts/paystack-write.md`（下称 facts §N）与
 * `docs/payswap/p8/provider-matrix.md` §5（下称 matrix），均检索 2026-12-08。
 * 法则（normative；违反即实现缺陷）：
 *
 * 1. **只做映射**：契约操作 → Paystack HTTP；不选账户、不核收款方、不判能力、不审批、
 *    不去重、不重试、不判结算 —— 全在 host authority。submit 内部零重试；**退款绝不
 *    自动重试**（facts §4：dedupe NOT STATED，无 reference/幂等参数）；unknown 交 host。
 * 2. **reference 语义（Paystack 无幂等头，facts §7）**：reference = 幂等键 sha256 确定性
 *    派生（`derivePaystackReference`，同键必同 reference）。initialize 同 reference 重发
 *    **报错且不回放**（facts §1/trap 2「A duplicate reference is an error, not a replay」）
 *    → duplicate 错误映射为按**同一** reference verify 读回、返回既有会话的诚实状态
 *    （submitted + data.status 原样；submitted 永不声称结算）—— 绝不伪造回放、绝不重发
 *    initialize 铸第二个会话。duplicate 的 HTTP 状态 NOT STATED（facts Gap 1），检测只按
 *    官方两条 message 文案（法则见 `DUPLICATE_REFERENCE_PHRASES`）。transfer 同 reference
 *    重发**就是**官方重试机制（防双贷，facts §6）；refund 无去重键 → 见法则 1。
 * 3. **reference 字符集**：payments 允许 `-` `.` `=` + 字母数字，transfers 允许 `-` `_` +
 *    **小写**字母数字（facts trap 14「One shared generator will emit invalid transfers
 *    when it uses uppercase or `.`/`=`」）—— 派生取交集 `[a-z0-9-]`：`psw-` + 64 hex =
 *    68 字符 ≤ 100（transfers 指引）且 ≥ 16 位字母数字。
 * 4. **金额 fail-closed**：subunits 经 `payswapToMinorUnits`（ISO 4217 表，单一实现）。
 *    表外货币（XOF 刻意表外 —— facts §10：在币种表却不在 initialize 枚举）、精度超出、
 *    超出安全整数范围一律 typed 拒绝，**绝不取整、绝不默认 2 位**；共享换算拒绝码整族透传。
 * 5. **环境由秘密前缀判定**（单一来源 `PAYSWAP_PAYSTACK_AUTH_SPEC`）：sk_test_ ↔ sandbox、
 *    sk_live_ ↔ live；base 同 `https://api.paystack.co`，键决定环境（facts §8）；不一致 =
 *    `environment_mismatch`，**零网络**。
 * 6. **unknown ≠ failed**：429/5xx/传输异常一律 unknown（本轮请求可能已生效，报失败会
 *    诱发第二次资金效果）；仅能证明**未生效**的答复映射 failed：封套 status:false
 *    （调用被拒、未建对象）与 HTTP 401/403/400/404。
 * 7. **封套 status:true ≠ 支付成功**（facts trap 1）：支付状态在 `data.status`；
 *    initialize 响应只有 authorization_url/access_code/reference、**无 status 字段**
 *    （facts §3）—— submitted 仅表示「checkout 会话已存在」。
 * 8. **email 必填**（facts §1「email | Yes」+ 指南「Email and amount are required」，检索
 *    2026-12-08）：提交契约无付款方 email 字段 → host 经 `resolvePayerEmail` 注入；
 *    缺席 = `payer_email_missing` typed 拒绝、**零网络**；绝不捏造、绝不从路由 id 推导。
 * 9. **读回是权威面**（facts §11）：collection → `/transaction/verify/{再派生 reference}`；
 *    transfer → `/transfer/verify/{reference}`（facts §11 主路径）；**refund 无已记载读回
 *    端点**（facts §4 仅 POST /refund）→ unknown + 诚实注记，绝不猜。data.status 按 facts
 *    §2/§6 全表映射；transfer 的 `queued` 不是状态（trap 7）→ unmapped = unknown。
 * 10. **测试转账诚实声明**（facts §8）：官方「Test transfers always return success,
 *     because there is no processing involved」—— 测试响应只证明**请求映射**，不证明结算/
 *     失败/逆转；sandbox 验收必须单独证明 checkout/verify 路径（facts §8 测试卡表）。
 * 11. **秘密零外泄**：秘密只进 `Authorization: Bearer` 头；不日志、不持久化、不投影。
 *     无 `Idempotency-Key` 头（facts §7 官方仅记载 Authorization + Content-Type）——
 *     绝不发明一个不存在的头。
 *
 * 声明面（matrix §5 supported 行）：`collections.create` / `refunds.create` /
 * `transfers.create`。`collections.confirm` 不声明（无服务端完成调用 —— 完成在客户
 * checkout，仅 verify 权威，facts §3；checkout 完成流由 host 的 verify 读回桥处理）；
 * `collections.capture` 不声明（无 capture 拆分；manual/automatic 裁决归 host 能力门）；
 * `payouts.create` 不声明（无独立 payout 对象）。闭集契约/注册表在派发前以
 * `adapter_operation_not_supported` 拒绝；`buildRequest` 再防线式拒绝。
 */

import { createHash } from "node:crypto";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_PAYSTACK_AUTH_SPEC,
  derivePayswapSecretKeyMode,
  payswapFromMinorUnits,
  payswapToMinorUnits,
} from "@zcode/shared/payswap";
import type {
  PayswapMoney,
  PayswapOperationEnvironment,
  PayswapOperationId,
  PayswapProviderAdapter,
  PayswapProviderObjectRef,
  PayswapProviderReadBackRef,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
  PayswapReadBackOutcome,
} from "@zcode/shared/payswap";

const DEFAULT_API_BASE = "https://api.paystack.co";
const DEFAULT_TIMEOUT_MS = 20_000;

/** Paystack 的写操作全集（matrix §5 supported 行；confirm/capture/payouts unavailable，不声明）。 */
export const PAYSWAP_PAYSTACK_WRITE_OPERATIONS = [
  "collections.create",
  "refunds.create",
  "transfers.create",
] as const;

/**
 * 适配层拒绝码闭集。前四个 amount/currency 码是 money-units.ts 的**既有**共享闭集码，
 * 整族透传（`minor_units_not_an_integer` 只可能出自读回方向 `payswapFromMinorUnits`，
 * 声明整族以保类型面完整）；其余与 Stripe 适配层同词汇，新增 `payer_email_missing`
 * （facts §1 email 必填 + 契约无 email 字段的缺口，见法则 8）。
 */
export const PAYSWAP_PAYSTACK_WRITE_REFUSAL_CODES = [
  "adapter_operation_not_supported",
  "credential_unavailable",
  "environment_mismatch",
  "payer_email_missing",
  "amount_required",
  "currency_not_in_minor_unit_table",
  "amount_has_more_precision_than_currency",
  "amount_not_a_decimal",
  "minor_units_not_an_integer",
  "amount_exceeds_paystack_integer_range",
  "beneficiary_destination_missing",
  "object_reference_missing",
  "provider_reference_kind_mismatch",
] as const;
export type PayswapPaystackWriteRefusalCode = (typeof PAYSWAP_PAYSTACK_WRITE_REFUSAL_CODES)[number];

/** 凭据槽标识：适配层只需要「哪个连接账户、哪个环境」（mirror Stripe）。 */
export interface PayswapPaystackCredentialSlot {
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly environment: PayswapOperationEnvironment;
}

export interface PayswapPaystackWriteDependencies {
  /** HTTP transport（缺省 = globalThis.fetch + AbortController 超时执行）。 */
  readonly apiClient?: ApiClient;
  /** 端点基 URL（缺省官方 `https://api.paystack.co`；test/live 同端点，本地真连线测试可注入）。 */
  readonly apiBase?: string;
  readonly timeoutMs?: number;
  /**
   * 凭据解析：host 从 credential store 取；缺省 = 无凭据（typed 拒绝，零网络）。
   * 只收到槽标识（不是整个命令）—— 秘密解析不需要知道金额或收款方（mirror Stripe）。
   */
  readonly resolveCredential?: (slot: PayswapPaystackCredentialSlot) => Promise<string | null>;
  /**
   * 按幂等键定位账户槽（读回用；mirror Stripe `resolveAccount`）：提交命令里有账户，
   * 读回的 ref 没有。缺省 = 不知道 = 读回 `unknown`。
   */
  readonly resolveAccount?: (idempotencyKey: string) => PayswapPaystackCredentialSlot | null;
  /**
   * initialize 的付款方 email（facts §1 必填；法则 8）：契约 submission 无 email 字段，
   * host 按 intent 从自己的付款方记录解析注入；缺省/空 = typed 拒绝、零网络；绝不捏造。
   */
  readonly resolvePayerEmail?: (command: PayswapProviderSubmission) => Promise<string | null>;
}

interface PaystackHttpRequest {
  readonly method: "POST" | "GET";
  readonly path: string;
  /** JSON 请求体（官方头是 Authorization + Content-Type: application/json，facts §7）。 */
  readonly body: string | null;
}

type BuildResult =
  | { readonly ok: true; readonly request: PaystackHttpRequest }
  | { readonly ok: false; readonly code: PayswapPaystackWriteRefusalCode; readonly detail: string };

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
  code: PayswapPaystackWriteRefusalCode,
  message: string,
): { readonly kind: "failed"; readonly code: string; readonly message: string } {
  return { kind: "failed", code, message };
}

/** 幂等键 → Paystack reference（同键必同 reference —— 法则 2/3；交集字符集 `[a-z0-9-]`）。 */
export function derivePaystackReference(idempotencyKey: string): string {
  return `psw-${createHash("sha256").update(idempotencyKey, "utf8").digest("hex")}`;
}

/** 十进制金额 → Paystack 整数最小单位（subunits；拒绝即透传共享 typed 码 —— 法则 4）。 */
function minorUnitsFor(
  money: PayswapMoney,
): { ok: true; value: number } | { ok: false; code: PayswapPaystackWriteRefusalCode } {
  const converted = payswapToMinorUnits(money);
  if (!converted.ok) {
    // 直接透传 money-units 的既有闭集码（XOF 表外 / 精度超出）；绝不取整、绝不默认 2 位。
    return { ok: false, code: converted.code };
  }
  const value = Number(converted.value);
  // Paystack amount 是 JSON 整数（facts §6）；超出安全整数范围时 Number 会静默丢精度。
  if (!Number.isSafeInteger(value)) {
    return { ok: false, code: "amount_exceeds_paystack_integer_range" };
  }
  return { ok: true, value };
}

/** 契约操作 → 一次 Paystack HTTP 请求（纯函数；网络前完成全部拒绝判定；payerEmail 由 submit 先解析）。 */
function buildRequest(command: PayswapProviderSubmission, payerEmail: string | null): BuildResult {
  if (!(PAYSWAP_PAYSTACK_WRITE_OPERATIONS as readonly string[]).includes(command.operation)) {
    return { ok: false, code: "adapter_operation_not_supported", detail: command.operation };
  }

  switch (command.operation) {
    case "collections.create": {
      if (command.amount === null) {
        return { ok: false, code: "amount_required", detail: "collections.create needs an amount" };
      }
      if (payerEmail === null || payerEmail.trim().length === 0) {
        // facts §1：email 必填、契约无 email 字段 —— host 未注入即拒绝在**网络前**。
        return {
          ok: false,
          code: "payer_email_missing",
          detail: "collections.create needs a payer email (Paystack initialize requires it); host must inject it",
        };
      }
      const minor = minorUnitsFor(command.amount);
      if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
      // captureMethod 不上网：initialize 无 capture 参数（facts §1/§3），能力裁决归 host
      // 能力门（法则 1）；reference 幂等键确定性派生（法则 2），duplicate 可按它读回。
      return {
        ok: true,
        request: {
          method: "POST",
          path: "/transaction/initialize",
          body: JSON.stringify({
            email: payerEmail.trim(),
            amount: minor.value,
            currency: command.amount.currency,
            reference: derivePaystackReference(command.idempotencyKey),
          }),
        },
      };
    }

    case "refunds.create": {
      if (command.object === null) {
        return {
          ok: false,
          code: "object_reference_missing",
          detail: "refunds.create needs the charged transaction reference (facts §4: transaction is required)",
        };
      }
      if (command.object.canonicalKind !== "collection") {
        // facts §4：`transaction` =「Transaction reference or id」—— 目标只能是收款交易
        // （collection）；charge/refund 是别家词汇或不可退对象，不猜映射。
        return {
          ok: false,
          code: "provider_reference_kind_mismatch",
          detail: `refunds.create cannot target '${command.object.canonicalKind}' on Paystack`,
        };
      }
      const fields: Record<string, unknown> = { transaction: command.object.providerObjectId };
      if (command.amount !== null) {
        // 部分退款：amount 以 subunits 计；无金额 = 全额（facts §4），读回后对账。
        const minor = minorUnitsFor(command.amount);
        if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
        fields.amount = minor.value;
      }
      // 退款请求没有 reference 参数（facts §4）—— 绝不发明；重试纪律见法则 1。
      return {
        ok: true,
        request: { method: "POST", path: "/refund", body: JSON.stringify(fields) },
      };
    }

    case "transfers.create": {
      if (command.amount === null) {
        return { ok: false, code: "amount_required", detail: "transfers.create needs an amount" };
      }
      const minor = minorUnitsFor(command.amount);
      if (!minor.ok) return { ok: false, code: minor.code, detail: command.amount.value };
      const recipient = command.beneficiary?.providerDestinationId;
      if (recipient === undefined || recipient.length === 0) {
        return {
          ok: false,
          code: "beneficiary_destination_missing",
          detail: "transfers.create needs a recipient code (facts §6: recipient = transfer recipient code)",
        };
      }
      return {
        ok: true,
        request: {
          method: "POST",
          path: "/transfer",
          body: JSON.stringify({
            // facts §6：「Only `balance` for now」—— 唯一已记载值。
            source: "balance",
            amount: minor.value,
            recipient,
            // 同 reference 重发 = 重试、防双贷（facts §6）；同键必同 reference（法则 2）。
            reference: derivePaystackReference(command.idempotencyKey),
            // facts §6：currency「Defaults to NGN」—— 缺省吞掉非 NGN 金额等于改币种的真金
            // 错误，因此**显式**发送 amount 的币种，不依赖危险缺省。
            currency: command.amount.currency,
            // matrix §5 记「reason required」，facts §6 载明样例发送 reason 但「NOT STATED:
            // which of reason, currency, reference are rejected if omitted」—— 从严发送
            // 确定性 reason（operationId 是 host 铸出的非秘密标识）。
            reason: `payswap ${command.operationId}`,
          }),
        },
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

/** Paystack 封套的**最小**读取：`{status: boolean, message, data}`（facts §7/§9）。 */
interface PaystackEnvelope {
  readonly status: boolean;
  readonly message: string | null;
  readonly data: unknown;
}

function readEnvelope(body: unknown): PaystackEnvelope | null {
  if (typeof body !== "object" || body === null) return null;
  const status = (body as { status?: unknown }).status;
  if (typeof status !== "boolean") return null;
  return {
    status,
    message: readString(body, "message"),
    data: (body as { data?: unknown }).data,
  };
}

/** duplicate-reference 检测：只匹配官方已记载的两条文案（法则 2）；HTTP 状态 NOT STATED。 */
const DUPLICATE_REFERENCE_PHRASES = [
  "duplicate transaction reference",
  "duplicate charge request for reference",
] as const;

function isDuplicateReferenceMessage(message: string | null): boolean {
  if (message === null) return false;
  const lowered = message.toLowerCase();
  return DUPLICATE_REFERENCE_PHRASES.some((phrase) => lowered.includes(phrase));
}

/**
 * `status:true` → 提交收悉引用（证明信号：data.id / transfer_code / authorization_url；
 * reference 回显是 facts §1/§11 的文档字段）。找不到任何标识 = 无法定位对象 = unknown
 * （不编造引用）。参数取完整操作闭集（buildRequest 拒绝防线保证 2xx 时必为三写操作之一；
 * 读操作在此返回 null —— 纯类型面收窄，运行时不可达）。
 */
function extractSubmittedRef(
  operation: PayswapOperationId,
  data: unknown,
  fallbackReference: string,
): PayswapProviderObjectRef | null {
  if (typeof data !== "object" || data === null) return null;
  if (!(PAYSWAP_PAYSTACK_WRITE_OPERATIONS as readonly string[]).includes(operation)) return null;
  const record = data as Record<string, unknown>;
  if (operation === "collections.create") {
    // initialize 响应的文档字段：authorization_url / access_code / reference（facts §3，无 status）。
    // reference 优先（verify 的定位键，facts §1「used by Verify」）；回显缺席时用我方发送的
    // 派生 reference（我们**知道**自己创建的对象叫什么），id 作最后回退。
    const reference = readString(record, "reference") ?? readString(record, "id") ?? fallbackReference;
    const hasProof = ["authorization_url", "reference", "id"].some((key) => readString(record, key) !== null);
    return hasProof ? { canonicalKind: "collection", providerObjectId: reference } : null;
  }
  if (operation === "refunds.create") {
    // facts §4：退款产出侧唯一标识是 refund `id`（`reference` 不在请求/字段清单，NOT STATED）。
    const id = readString(record, "id");
    return id !== null ? { canonicalKind: "refund", providerObjectId: id } : null;
  }
  // transfers.create：transfer_code（TRF_…）是文档标识（facts §11），id 作回退。
  const code = readString(record, "transfer_code") ?? readString(record, "id");
  return code !== null ? { canonicalKind: "transfer", providerObjectId: code } : null;
}

/** 读回路径（facts §11；refund 无已记载端点 → null）。reference 由幂等键再派生。 */
function readBackPath(kind: PayswapProviderObjectRef["canonicalKind"], reference: string): string | null {
  if (kind === "collection") return `/transaction/verify/${encodeURIComponent(reference)}`;
  if (kind === "transfer") return `/transfer/verify/${encodeURIComponent(reference)}`;
  return null;
}

/**
 * 读回载荷 → 类型化结局。`settled` 只在对象自身表明资金已动时给出，且必须带
 * `settledAmount`；`settledAt` 是观测时刻，不是 provider 结算时刻。状态枚举按 facts
 * §2（transaction）/§6（transfer）完整已发布表映射（检索 2026-12-08）。
 */
function classifyReadBack(
  kind: PayswapProviderObjectRef["canonicalKind"],
  data: unknown,
  ref: PayswapProviderObjectRef,
): PayswapReadBackOutcome {
  if (typeof data !== "object" || data === null) {
    return { kind: "unknown", note: "paystack read-back answered with status:true but no data object" };
  }
  const record = data as Record<string, unknown>;
  const status = readString(record, "status") ?? "";

  const settledFrom = (field: string): PayswapReadBackOutcome => {
    const minor = readIntegerString(record, field);
    const currency = readString(record, "currency");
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
    // facts §2 完整已发布表（无 refunded/cancelled/expired —— 退款浮出为 reversed）；
    // success 金额按 facts §11 二次核验：data.amount（subunits）+ data.currency。
    if (status === "success") return settledFrom("amount");
    if (status === "ongoing" || status === "pending" || status === "processing" || status === "queued") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed" || status === "abandoned") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    if (status === "reversed") {
      // facts §2：「The transaction was reversed ... refunded, or a chargeback was logged.」
      return { kind: "failed", reason: "transaction_reversed", providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped transaction status '${status}'` };
  }

  if (kind === "transfer") {
    // facts §6 完整枚举。`queued` 不是 transfer 状态（trap 7，只是响应 message）→ unmapped
    // = unknown。conclusive：success/reversed/failed/abandoned/blocked/rejected；非结论：
    // pending/otp/received。
    if (status === "success") return settledFrom("amount");
    if (status === "pending" || status === "otp" || status === "received") {
      return { kind: "pending", providerStatus: status };
    }
    if (status === "failed") {
      return { kind: "failed", reason: "provider_status:failed", providerStatus: status };
    }
    if (status === "reversed") {
      // facts §6：「The transfer amount is returned. Merchant can retry later.」
      return { kind: "failed", reason: "transfer_reversed", providerStatus: status };
    }
    if (status === "abandoned" || status === "blocked" || status === "rejected") {
      return { kind: "failed", reason: `provider_status:${status}`, providerStatus: status };
    }
    return { kind: "unknown", note: `unmapped transfer status '${status}'` };
  }

  return { kind: "unknown", note: `no Paystack read classification for '${kind}'` };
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

/**
 * 创建真实 Paystack 写适配层（`PayswapProviderAdapter` 的 Paystack 实现）。
 * 缺省无凭据 = typed 拒绝、零网络 —— 单测/装配面不受影响。
 */
export function createPaystackWriteAdapter(
  dependencies: PayswapPaystackWriteDependencies = {},
): PayswapProviderAdapter {
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiBase = (dependencies.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const apiClient = dependencies.apiClient ?? createDefaultApiClient(timeoutMs);

  function slotOf(command: PayswapProviderSubmission): PayswapPaystackCredentialSlot {
    return {
      connectedAccountId: command.connectedAccountId,
      providerAccountId: command.providerAccountId,
      environment: command.environment,
    };
  }

  /** 秘密 + 环境一致性（前缀是唯一判据，单一来源 `PAYSWAP_PAYSTACK_AUTH_SPEC` —— 法则 5）。 */
  async function credentialFor(
    slot: PayswapPaystackCredentialSlot,
  ): Promise<{ ok: true; secret: string } | { ok: false; reason: ReturnType<typeof refusal> }> {
    const resolved = dependencies.resolveCredential ? await dependencies.resolveCredential(slot) : null;
    if (resolved === null || resolved.trim().length === 0) {
      return {
        ok: false,
        reason: refusal("credential_unavailable", `no credential for ${slot.connectedAccountId}`),
      };
    }
    const secret = resolved.trim();
    const derived = derivePayswapSecretKeyMode(secret, PAYSWAP_PAYSTACK_AUTH_SPEC);
    const expected = slot.environment === "sandbox" ? "test" : "live";
    if (derived !== expected) {
      return {
        ok: false,
        reason: refusal(
          "environment_mismatch",
          `the stored Paystack key is '${derived ?? "unrecognized"}' but the command declares '${slot.environment}'`,
        ),
      };
    }
    return { ok: true, secret };
  }

  function headersFor(secret: string, request: PaystackHttpRequest): Record<string, string> {
    // facts §7/§9：官方仅记载 Authorization + Content-Type —— 无幂等头，绝不发明（法则 11）。
    const headers: Record<string, string> = { Authorization: `Bearer ${secret}` };
    if (request.method === "POST") {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  async function parseJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  /**
   * duplicate-reference 的和解路径（法则 2）：按**同一** reference 读回 verify，返回既有
   * 会话的诚实状态 —— 绝不伪造回放、绝不重发 initialize；verify 无记录 = 证据矛盾 →
   * unknown（不得择一）。
   */
  async function reconcileDuplicateInitialize(
    command: PayswapProviderSubmission,
    secret: string,
  ): Promise<PayswapProviderSubmitOutcome> {
    const reference = derivePaystackReference(command.idempotencyKey);
    let response: Response;
    try {
      response = await apiClient.request(`${apiBase}/transaction/verify/${encodeURIComponent(reference)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${secret}` },
        timeoutMs,
      });
    } catch (error) {
      return {
        kind: "unknown",
        note: `duplicate-reference reconciliation transport failed: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      };
    }
    if (response.status === 404) {
      return {
        kind: "unknown",
        note: "paystack reported a duplicate reference but verify found no transaction for it; do not resubmit before reconciliation.",
      };
    }
    if (response.status !== 200) {
      return {
        kind: "unknown",
        note: `duplicate-reference reconciliation answered HTTP ${response.status}; outcome not established.`,
      };
    }
    const body = await parseJson(response);
    const envelope = readEnvelope(body);
    if (envelope === null || envelope.status !== true) {
      return {
        kind: "unknown",
        note: "duplicate-reference reconciliation answered without the documented envelope; outcome not established.",
      };
    }
    const data = envelope.data;
    if (typeof data !== "object" || data === null) {
      return {
        kind: "unknown",
        note: "duplicate-reference reconciliation answered with status:true but no data object.",
      };
    }
    const record = data as Record<string, unknown>;
    return {
      kind: "submitted",
      providerRef: {
        canonicalKind: "collection",
        providerObjectId: readString(record, "id") ?? reference,
      },
      // 诚实状态：verify 的 data.status 原样上抛；submitted 永不声称结算（operation-outcome 法则）。
      providerStatus: readString(record, "status") ?? "created",
      acknowledgedAt: new Date().toISOString(),
    };
  }

  return {
    provider: "paystack",
    supportedOperations: Object.freeze([...PAYSWAP_PAYSTACK_WRITE_OPERATIONS]),

    async submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome> {
      // email 只在 initialize 需要；缺失的拒绝判定全部发生在 buildRequest 内、网络前（法则 8）。
      const payerEmail =
        command.operation === "collections.create"
          ? ((await dependencies.resolvePayerEmail?.(command)) ?? null)
          : null;
      const built = buildRequest(command, payerEmail);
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
          headers: headersFor(credential.secret, built.request),
          timeoutMs,
        };
        if (built.request.body !== null) {
          init.body = built.request.body;
        }
        response = await apiClient.request(`${apiBase}${built.request.path}`, init);
      } catch (error) {
        // 提交前无法证明请求未送达 —— 只能是 unknown（法则 6）。
        return {
          kind: "unknown",
          note: `paystack transport failed before an answer was read: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        };
      }

      if (response.status === 429 || response.status >= 500) {
        // 限流/服务端错：本轮请求可能已生效 —— 绝不报 failed（法则 6）。
        return {
          kind: "unknown",
          note: `paystack answered HTTP ${response.status}; outcome must be read back before resubmission.`,
        };
      }

      const body = await parseJson(response);
      const envelope = readEnvelope(body);

      if (response.status >= 200 && response.status < 300) {
        if (envelope === null) {
          return {
            kind: "unknown",
            note: "paystack answered HTTP 2xx without the documented {status, message, data} envelope; no evidence of what happened.",
          };
        }
        if (envelope.status !== true) {
          // 2xx + status:false：以封套为准（facts trap 1：顶层 status 是调用结果）。
          if (command.operation === "collections.create" && isDuplicateReferenceMessage(envelope.message)) {
            return reconcileDuplicateInitialize(command, credential.secret);
          }
          return {
            kind: "failed",
            code: "provider_rejected_request",
            message: envelope.message ?? "Paystack rejected the request (status:false); nothing moved.",
          };
        }
        const submittedRef = extractSubmittedRef(
          command.operation,
          envelope.data,
          derivePaystackReference(command.idempotencyKey),
        );
        if (submittedRef === null) {
          return {
            kind: "unknown",
            note: "paystack acknowledged with status:true but no object identifier; no reference to read back.",
          };
        }
        // extractSubmittedRef 非 null 蕴含 data 已是对象；providerStatus 仅作展示（不参与判定）。
        const providerStatus = readString(envelope.data, "status") ?? "created";
        return {
          kind: "submitted",
          providerRef: submittedRef,
          providerStatus,
          acknowledgedAt: new Date().toISOString(),
        };
      }

      // 非 2xx（且非 429/5xx）：duplicate 检测先于状态码映射 —— 其 HTTP 状态 NOT STATED
      // （facts Gap 1），可能以任意 4xx 出现（法则 2）。
      if (
        envelope !== null &&
        envelope.status === false &&
        command.operation === "collections.create" &&
        isDuplicateReferenceMessage(envelope.message)
      ) {
        return reconcileDuplicateInitialize(command, credential.secret);
      }
      if (response.status === 401) {
        // facts §9：无效凭据 401 Unauthorized —— 请求未生效，证明成立。
        return { kind: "failed", code: "provider_authentication_failed", message: "HTTP 401" };
      }
      if (response.status === 403) {
        // facts §9：restricted key 缺 scope → 403 —— 请求未生效。
        return { kind: "failed", code: "provider_permission_denied", message: "HTTP 403" };
      }
      if (response.status === 400 || response.status === 404) {
        return {
          kind: "failed",
          code: response.status === 400 ? "provider_rejected_request" : "provider_object_not_found",
          message:
            envelope?.message ??
            `Paystack answered HTTP ${response.status}; the request was rejected and nothing moved.`,
        };
      }
      return {
        kind: "unknown",
        note: `paystack answered HTTP ${response.status}; outcome not established.`,
      };
    },

    async readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome> {
      if (ref.providerRef === undefined) {
        // verify 是**按族**的端点（transaction vs transfer）；reference 可由幂等键再派生，
        // 但盲选族 = 猜 —— 如实 unknown（法则 9）。
        return {
          kind: "unknown",
          note:
            "no canonical object kind: Paystack verify is endpoint-specific (transaction vs transfer) and " +
            "the read-back reference alone does not say which family to query; pass the providerRef from dispatch.",
        };
      }
      const kind = ref.providerRef.canonicalKind;
      const reference = derivePaystackReference(ref.idempotencyKey);
      const path = readBackPath(kind, reference);
      if (path === null) {
        if (kind === "refund") {
          // facts §4：官方只记载 POST /refund，无退款读回端点；matrix §5 把退款状态对账
          // 划给 host（transaction record）。绝不猜。
          return {
            kind: "unknown",
            note:
              "Paystack documents no refund read-back endpoint (provider facts §4, retrieved 2026-12-08: " +
              "POST /refund only); reconcile refund state from the transaction record before any retry.",
          };
        }
        return { kind: "unknown", note: `no Paystack read path for '${kind}'` };
      }
      const slot = dependencies.resolveAccount ? dependencies.resolveAccount(ref.idempotencyKey) : null;
      if (slot === null) {
        return {
          kind: "unknown",
          note:
            "the adapter cannot tell which Paystack connection to read: no approved plan is resolvable " +
            "for this idempotency key (read-back needs the connection's secret key).",
        };
      }
      const credential = await credentialFor(slot);
      if (!credential.ok) {
        return { kind: "unknown", note: credential.reason.message ?? "no credential for read-back" };
      }

      let response: Response;
      try {
        response = await apiClient.request(`${apiBase}${path}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${credential.secret}` },
          timeoutMs,
        });
      } catch (error) {
        return {
          kind: "unknown",
          note: `paystack read-back transport failed: ${error instanceof Error ? error.message : "unknown"}`,
        };
      }
      if (response.status === 404) {
        return { kind: "no-record" };
      }
      if (response.status !== 200) {
        return { kind: "unknown", note: `paystack read-back answered HTTP ${response.status}` };
      }
      const body = await parseJson(response);
      if (body === null) {
        return { kind: "unknown", note: "paystack read-back answered with a non-JSON payload" };
      }
      const envelope = readEnvelope(body);
      if (envelope === null || envelope.status !== true) {
        return {
          kind: "unknown",
          note: "paystack read-back answered without the documented envelope or with status:false; no evidence.",
        };
      }
      return classifyReadBack(kind, envelope.data, ref.providerRef);
    },
  };
}
