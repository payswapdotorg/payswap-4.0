/**
 * PaySwap P8 wave J GAP-1 —— Stripe 写能力证据端口（`GET /v1/account` 的写半读面；
 * shared CONTRACT「P8 wave J —— 写能力证据」的 Stripe 落地）。架构按 provider 可
 * 平移：每个 provider 一个证据模块，产出同一份 provider 无关证据
 * （`capability/writeCapabilityEvidence.ts` 的 strict schema），注册表的写半推导
 * 对所有 provider 同法。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **端口实现**：`GET https://api.stripe.com/v1/account` + HTTP Bearer 秘密头
 *    （test/live 同端点 —— 模式由键前缀区分，与读回 adapter 同款）。本模块是唯一
 *    知道 Stripe wire 格式的代码之一；只读，永不写。
 * 2. **已记载面全部捕获**（Stripe API Reference「Account object」，访问
 *    2026-12-12）：`charges_enabled`「Whether the account can process charges.」/
 *    `payouts_enabled`「Whether the funds in this account can be paid out.」/
 *    `capabilities`（name → active|inactive|pending）/ `default_currency`（「…
 *    a currency that Stripe supports in the account's country」）/ `country`。
 * 3. **词汇表是唯一固定表**（它映射 provider 自己读回的账户面，不是猜测的能力；
 *    docs/payswap/p8/provider-matrix.md §3 的权限/条件行）：
 *    `charges_enabled` → collections.{create,confirm,capture}；
 *    `payouts_enabled` → payouts.create；
 *    `capabilities.transfers`（或已记载的等价旗 `legacy_payments`：「The
 *    `legacy_payments` capability enables charges, payouts, and transfers」——
 *    Account capabilities，访问 2026-12-12）→ transfers.create。
 *    `refunds.create` 的**账户级**支持 = 已记载 provider API 可用性（无 capability
 *    旗 —— J-FIX-2 起恒产条目 + 诚实 note）；**事务级**资格（对象绑定/生命周期/
 *    剩余可退）由规划门的交易绑定证据裁决（J-FIX-2）。
 * 4. **面缺席/畸形 = unknown**：wire 上缺席或畸形的面不发明任何条目。true/active →
 *    enabled；pending → pending；false/inactive/未请求 → restricted（理由指名读回面）。
 * 5. **凭据类别是事实不是声明**（Restricted API keys，访问 2026-12-12）：secret key
 *    `sk_` =「Full access to every API resource」→ unrestricted；restricted key `rk_`
 *    =「Only the permissions you assign」且**没有任何只读面能读出一把键自身的权限
 *    集合** → 写权限 unevidenced；**托管路由占位**（恒带合成 `sk_test_` 前缀 ——
 *    runtime.ts 为模式推导而设，真实键可能是 rk）→ 键类别在宿主进程内不可读，
 *    绝不把合成前缀当成 unrestricted 证据 → unevidenced。
 * 6. **typed 错误表**（Advanced error handling，访问 2026-12-12）：`401`「No valid
 *    API key provided」= 唯一的 auth-failed 证据；`403`「The API key doesn't have
 *    permissions to perform the request」= 凭据权限边界 → 全部写操作 restricted
 *    （denied）；其余一切（非 200/401/403、非 JSON、缺 id、传输异常、超时）=
 *    `unavailable`（unknown ≠ failed）。provider 的错误消息不外泄进证据。
 * 7. **装配防线（先于任何网络触达）**：`providerId ≠ "stripe"` / `secretKind ≠
 *    "api-key"` = 装配错误 → 抛出；秘密前缀推导的模式与记录 `mode` 不一致 = 本地
 *    不一致 → `unavailable`，**不触网**。
 * 8. **零秘密外泄**：秘密只进 `Authorization` 头；任何 detail/note 操作员可读且零
 *    凭据材料；本模块不日志、不持久化、不投影秘密。
 * 9. **IO 全注入**：transport 经 `ApiClient`（缺省 = `globalThis.fetch` +
 *    AbortController 超时执行，缺省 10 s）；端点 URL 可注入。
 */

import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import { PAYSWAP_STRIPE_AUTH_SPEC, PAYSWAP_WRITE_OPERATIONS, derivePayswapSecretKeyMode } from "@zcode/shared/payswap";
import { CUSTODIAN_SECRET_MARKER } from "../../accounts/accountService.js";
import {
  payswapWriteCapabilityEvidenceSchema,
  type PayswapWriteCredentialEvidence,
  type PayswapWriteOperationEvidence,
} from "../../capability/writeCapabilityEvidence.js";
import type { PayswapWriteCapabilityEvidencePort } from "../writeCapabilityEvidencePort.js";

/** 生产读回端点（与读回 adapter 同一端点 —— test/live 同端点）。 */
const DEFAULT_STRIPE_ACCOUNT_URL = "https://api.stripe.com/v1/account";
/** 缺省读超时（悬挂端点必须被切断，永不无限等待）。 */
const DEFAULT_READ_TIMEOUT_MS = 10_000;

export interface PayswapStripeWriteCapabilityEvidenceDependencies {
  /** HTTP transport（缺省 = globalThis.fetch + AbortController 超时执行）。 */
  apiClient?: ApiClient;
  /** 读超时（缺省 10 s；随 init 传递给 transport —— 执行归实现）。 */
  timeoutMs?: number;
  /** 读回端点（缺省 = 生产 URL；可指向本地服务）。 */
  accountUrl?: string;
}

type WriteOperation = (typeof PAYSWAP_WRITE_OPERATIONS)[number];

// ---------------------------------------------------------------------------
// 词汇表：provider 自己读回的账户面 → 写操作 id（本模块唯一固定表）
// ---------------------------------------------------------------------------

/** `charges_enabled` 管辖的操作（收款三件套 —— 都是「process charges」）。 */
const CHARGES_OPERATIONS: readonly WriteOperation[] = [
  "collections.create",
  "collections.confirm",
  "collections.capture",
];

type OperationEvidenceStatus = PayswapWriteOperationEvidence["status"];

/**
 * 从 /v1/account 载荷捕获逐操作读回结论（纯函数）。
 * 每个面独立裁决：缺席/畸形 = 该面 unknown（不产条目），不拖累其他面。
 */
export function captureStripeWriteOperationEvidence(body: unknown): PayswapWriteOperationEvidence[] {
  const raw = (typeof body === "object" && body !== null ? body : {}) as {
    charges_enabled?: unknown;
    payouts_enabled?: unknown;
    capabilities?: unknown;
  };
  const operations: PayswapWriteOperationEvidence[] = [];
  const push = (operation: WriteOperation, status: OperationEvidenceStatus, reason?: string) =>
    operations.push(reason === undefined ? { operation, status } : { operation, status, reason });

  if (typeof raw.charges_enabled === "boolean") {
    for (const operation of CHARGES_OPERATIONS) {
      push(
        operation,
        raw.charges_enabled ? "enabled" : "restricted",
        raw.charges_enabled ? undefined : "charges_enabled=false on the account read-back",
      );
    }
  }
  if (typeof raw.payouts_enabled === "boolean") {
    push(
      "payouts.create",
      raw.payouts_enabled ? "enabled" : "restricted",
      raw.payouts_enabled ? undefined : "payouts_enabled=false on the account read-back",
    );
  }
  const transfers = transfersConclusion(raw.capabilities);
  if (transfers !== null) push("transfers.create", transfers.status, transfers.reason);
  // J-FIX-2（TL handoff 2026-12-13 §4）：refunds.create 的**账户级**支持 = 已记载
  // provider API 可用性（Stripe 退款无账户级 capability 旗 —— docs.stripe.com/refunds，
  // accessed 2026-12-13；账户级旗不存在 ≠ 操作不存在）。条目恒发（enabled）+ 诚实
  // note；凭据受限在推导层保守压为 restricted，**事务级**资格（对象绑定/生命周期/
  // 剩余可退）由规划门的交易绑定证据裁决（J-FIX-2 门法则）。
  push(
    "refunds.create",
    "enabled",
    "documented provider API support (Stripe refunds carry no account-level capability flag — docs.stripe.com/refunds, accessed 2026-12-13); transaction-specific eligibility is enforced at planning",
  );
  return operations;
}

/** `capabilities.transfers`（或等价旗 `legacy_payments`）的读回结论；面缺席/畸形 = null。 */
function transfersConclusion(
  capabilities: unknown,
): { readonly status: OperationEvidenceStatus; readonly reason?: string } | null {
  if (typeof capabilities !== "object" || capabilities === null) return null;
  const map = capabilities as Record<string, unknown>;
  const transfers = map.transfers;
  if (transfers === "active") return { status: "enabled" };
  if (transfers === "pending") return { status: "pending" };
  if (transfers === "inactive") {
    return { status: "restricted", reason: "capabilities.transfers=inactive on the account read-back" };
  }
  // transfers 值畸形 = 该面不可读（unknown）；只有在它确实缺席时才看等价旗。
  if (transfers !== undefined) return null;
  if (map.legacy_payments === "active") return { status: "enabled" };
  // 能力面在场但 transfers 未请求 ——「capability 须 active 才能执行其动作」。
  return {
    status: "restricted",
    reason: "capabilities.transfers is not active (not requested on the account read-back)",
  };
}

function isoUpper(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value.toUpperCase() : null;
}

// ---------------------------------------------------------------------------
// 凭据类别（事实不是声明）
// ---------------------------------------------------------------------------

/**
 * 凭据类别证据：托管占位 → 键类别不可读（unevidenced）；`rk_` → 受限键（写权限
 * unevidenced）；`sk_` → unrestricted。无法归类 = null。
 */
export function classifyStripeWriteCredential(secret: string): PayswapWriteCredentialEvidence | null {
  if (secret.includes(CUSTODIAN_SECRET_MARKER)) {
    return {
      class: "restricted",
      writeAccess: "unevidenced",
      note:
        "custodian-managed credential: the key class is not readable in the host process (the stored value is a " +
        "routing placeholder), so the write permission of the real key is unevidenced",
    };
  }
  if (secret.startsWith("rk_test_") || secret.startsWith("rk_live_")) {
    return {
      class: "restricted",
      writeAccess: "unevidenced",
      note:
        "restricted key (rk_): Stripe exposes no read face for a key's own permission set, so its write permission " +
        "is unevidenced (Restricted API keys, docs.stripe.com/keys/restricted-api-keys, accessed 2026-12-12)",
    };
  }
  if (secret.startsWith("sk_test_") || secret.startsWith("sk_live_")) return { class: "unrestricted" };
  return null;
}

// ---------------------------------------------------------------------------
// 端口
// ---------------------------------------------------------------------------

/** 缺省 transport：globalThis.fetch + AbortController 超时执行（ApiClient 契约）。 */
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
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return `The Stripe write-capability evidence transport failed: ${message}`;
}

/**
 * 创建 Stripe 写能力证据端口。结局映射与装配防线见文件头法则；秘密只经参数入、
 * 只进 Authorization 头。本端口**不写连接状态**（状态机归账户服务的读回面 ——
 * 401 只如实上报）。
 */
export function createStripeWriteCapabilityEvidencePort(
  dependencies: PayswapStripeWriteCapabilityEvidenceDependencies = {},
): PayswapWriteCapabilityEvidencePort {
  const timeoutMs = dependencies.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const accountUrl = dependencies.accountUrl ?? DEFAULT_STRIPE_ACCOUNT_URL;
  const apiClient = dependencies.apiClient ?? createDefaultStripeApiClient(timeoutMs);

  return async (input) => {
    if (input.providerId !== "stripe") {
      throw new Error(
        `The Stripe write-capability evidence port received a request for provider '${input.providerId}'; check the host wiring.`,
      );
    }
    if (input.secretKind !== "api-key") {
      throw new Error(
        `The Stripe write-capability evidence port received secret kind '${input.secretKind}'; the Stripe contract declares exactly [api-key].`,
      );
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
    // J-FIX-1（TL handoff 2026-12-13 §4）：托管权威裁决在场 → 凭据证据**以裁决落地**
    //（占位符永不自证权威 —— 它只是标记路由的 Bearer 载体；权威由托管元数据建立）。
    // 无裁决 = 既有自分类行为逐字不变（legacy 拓扑）。
    let credential: PayswapWriteCredentialEvidence;
    if (input.credentialAuthorityVerdict !== undefined) {
      credential =
        input.credentialAuthorityVerdict.kind === "custodian-unrestricted"
          ? { class: "unrestricted" }
          : { class: "restricted", writeAccess: "unevidenced", note: input.credentialAuthorityVerdict.reason };
    } else {
      const classified = classifyStripeWriteCredential(input.secret);
      if (classified === null) {
        return { kind: "unavailable", detail: "The stored Stripe credential has no documented key class; no evidence." };
      }
      credential = classified;
    }

    let response: Response;
    try {
      response = await apiClient.request(accountUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${input.secret}` },
        timeoutMs,
      });
    } catch (error) {
      return { kind: "unavailable", detail: transportFailureDetail(error) };
    }

    if (response.status === 401) {
      return {
        kind: "auth-failed",
        detail: "Stripe rejected the credential (HTTP 401) on the account read-back. Rotate or re-enter the key.",
      };
    }
    if (response.status === 403) {
      // typed 错误表命中：凭据权限边界。账户面未读到 = unknown（账户身份亦无 ——
      // 绝不以占位冒充）；结论 typed，不带 provider 的错误消息。
      const evidence = payswapWriteCapabilityEvidenceSchema.safeParse({
        providerId: "stripe",
        providerAccountId: null,
        credential: {
          class: "restricted",
          writeAccess: "denied",
          note: "credential permission denied by the provider on the account read-back (HTTP 403 — the documented key-permission failure)",
        },
        defaultCurrency: null,
        country: null,
        operations: PAYSWAP_WRITE_OPERATIONS.map((operation) => ({
          operation,
          status: "restricted",
          reason: "credential permission denied by the provider on the account read-back (HTTP 403)",
        })),
      });
      return evidence.success
        ? { kind: "evidenced", evidence: evidence.data }
        : {
            kind: "unavailable",
            detail: "The Stripe account read-back (HTTP 403) could not be captured; no write-capability evidence.",
          };
    }
    if (response.status !== 200) {
      return {
        kind: "unavailable",
        detail: `Stripe answered HTTP ${response.status} on the account read-back; no write-capability evidence.`,
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        kind: "unavailable",
        detail: "The Stripe account read-back returned a malformed (non-JSON) body; no write-capability evidence.",
      };
    }
    const providerAccountId = (body as { id?: unknown } | null)?.id;
    if (typeof providerAccountId !== "string" || providerAccountId.trim().length === 0) {
      return {
        kind: "unavailable",
        detail: "The Stripe account read-back returned no account id; no write-capability evidence.",
      };
    }
    const evidence = payswapWriteCapabilityEvidenceSchema.safeParse({
      providerId: "stripe",
      providerAccountId,
      credential,
      defaultCurrency: isoUpper((body as { default_currency?: unknown }).default_currency, /^[A-Za-z]{3}$/),
      country: isoUpper((body as { country?: unknown }).country, /^[A-Za-z]{2}$/),
      operations: captureStripeWriteOperationEvidence(body),
    });
    if (!evidence.success) {
      // 载荷与声明契约不符 —— 不带病采信任何面。
      return {
        kind: "unavailable",
        detail: "The Stripe account read-back could not be captured as write-capability evidence; no evidence.",
      };
    }
    return { kind: "evidenced", evidence: evidence.data };
  };
}
