/**
 * PaySwap P2.2 —— 账户连接法则（deliverable 05 §5 认证面 + deliverable 06 §2.2
 * 账户服务状态；「Stripe read-only vertical」的连接半，Gate E2 落地后的第一条
 * P2 垂直切片）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **存储键模板**：`payswap:psp:<providerId>:<connectionId>:<secretKind>` 是 PSP
 *    秘密经 ICredentialService 落盘的唯一键形态。实例化后的键落在 Gate E2 的 PSP
 *    命名空间（`payswap:psp:*`，credential-security.ts）内 —— 模板即继承 §5.2 的
 *    键级加密政策，无需第二处判断。段值空/含冒号 = 编程错误，抛出（fail-closed：
 *    宁可拒绝，不可产出绕过段结构的畸形键）。
 * 2. **连接记录**：connection record 只含非秘密元数据（doc 06 §2.2「Secrets never
 *    live here」）。schema `.strict()`：未知字段（尤其任何秘密形字段）拒绝。
 *    `status` 词汇：`connected | expired | revoked` —— `expired` 由 provider
 *    read-back 的 auth-failed 证据翻入、verified 证据翻回（doc 05 §5「expiry
 *    is projected as connection status」）；`revoked` 终态。
 * 3. **状态投影**（doc 05 §5「The renderer and the agent never receive secret
 *    values — only opaque connection status」）：投影是记录的去秘密子集（恰五字
 *    段）；投影 schema 对秘密形载荷 schema 级拒绝 —— 渲染层/模型侧在类型面上
 *    拿不到秘密，这是投影面的法则证明。
 * 4. **authSpec**：per-provider 认证规格的唯一形态（doc 05 §5 `PayswapAuthSpec`
 *    的 P2 子集 —— operator-supplied-secret + key-prefix 模式区分；oauth /
 *    client-credentials 形态随 P3 的 provider 评估落地，不提前发明）。Stripe
 *    事实源自 doc 04（检索日期在案）：sk/rk × test/live，revoke =
 *    delete-local-only。formatCheck 是防御性检查；**最终权威是 provider
 *    read-back**（refreshEvidence），本模块永不声称格式通过即凭据有效。
 * 5. **typed refusal**：账户服务的存储 fail-closed 拒绝码逐字复用 Gate E2 的
 *    `PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE`（addendum §5.2「typed error
 *    surfaced in the connection UI」）—— 单一事实源，连接 UI 按 code 分流。
 * 6. **provider 读回端口**（doc 05 §5「final authority is provider read-back」+
 *    §6.4 unknown 结局纪律 + doc 06 §2.2 refreshEvidence）：三值结局 strict
 *    schema —— `verified`（携带 `providerAccountId` 非秘密证据摘要）/ `auth-failed`
 *    （provider 拒绝凭据 —— 唯一能把状态翻到 `expired` 的证据）/ `unavailable`
 *    （网络/未知结局 —— 不是 expiry 证据）。端口在 host 进程内执行；秘密只经
 *    参数入，端口永不持久化/日志/投影秘密；结局面永不携带秘密材料。畸形结局
 *    无证据 = fail-closed 拒绝，永不翻状态。
 *
 * 本模块无 IO、无时间源（时间由调用方注入）、无 Node 依赖：连接 ID 的随机性源自
 * Web Crypto 的 `crypto.randomUUID()`（Node ≥ 19 的全局 CSPRNG —— 与 node:crypto 的
 * randomUUID 同一系统原语）。保持 Node-free 是法则：workspace-overview 的 wire 法则
 * 闭包必须可被浏览器页面直接打包（P8 wave A3 —— 工作区面板的最后一跳法则校验经
 * `@zcode/shared/payswap-workspace-overview` 导入本闭包；永不复制法则）。
 */

import { z } from "zod";
import { PAYSWAP_PSP_CREDENTIAL_KEY_PREFIX, PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE_CODE } from "./credential-security.js";
import { isPayswapExtensionProviderId } from "./provider-identity.js";

// ---------------------------------------------------------------------------
// 秘密种类（doc 05 §5 secretKinds 的封闭枚举）
// ---------------------------------------------------------------------------

/** PSP 秘密种类的封闭枚举（doc 05 §5；P2 只用 api-key，其余随 P3 provider 落地）。 */

// ---------------------------------------------------------------------------
// 存储键模板（doc 05 §5 storageKeyTemplate 的实例化）
// ---------------------------------------------------------------------------

function requireKeySegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Payswap PSP storage key segment ${label} must be non-empty`);
  }
  if (trimmed.includes(":")) {
    throw new Error(
      `Payswap PSP storage key segment ${label} must not contain ':' (template segments are indivisible)`,
    );
  }
  return trimmed;
}

/**
 * 实例化 PSP 秘密的 credential store 键：
 * `payswap:psp:<providerId>:<connectionId>:<secretKind>`（doc 05 §5 模板）。
 * 段值空/含冒号 → 抛出（编程错误，fail-closed）。
 */
export function payswapPspSecretCredentialKey(
  providerId: string,
  connectionId: string,
  secretKind: string,
): string {
  return `${PAYSWAP_PSP_CREDENTIAL_KEY_PREFIX}${requireKeySegment(providerId, "providerId")}:${requireKeySegment(connectionId, "connectionId")}:${requireKeySegment(secretKind, "secretKind")}`;
}

// ---------------------------------------------------------------------------
// 连接记录（doc 06 §2.2：非秘密元数据，strict）
// ---------------------------------------------------------------------------

export const payswapConnectionRecordSchema = z
  .object({
    connectionId: z.string().min(1),
    providerId: z.string().min(1),
    mode: z.enum(["test", "live"]),
    displayName: z.string().trim().min(1).max(120),
    status: z.enum(["connected", "expired", "revoked"]),
    /** 该连接实际落盘的秘密种类清单（撤销时逐项删除；种类名不是秘密）。 */
    secretKinds: z.array(z.enum(PAYSWAP_PSP_SECRET_KINDS)),
    sourceConnectionId: z.string().min(1).max(160).optional(),
    // Host-only. Never supplied through the connect request or the public status projection.
    verifiedSourceAccountId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/).optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((record, context) => {
    // P8.3（2026-12-28）：内置 provider 恒以一项已存秘密认证。已安装 adapter 按其服务的
    // 受评审 host profile 认证 —— 模拟服务不持任何秘密，故命名空间 provider 的清单可为空。
    if (record.secretKinds.length === 0 && !isPayswapExtensionProviderId(record.providerId)) {
      context.addIssue({
        code: "custom",
        path: ["secretKinds"],
        message: "a built-in provider connection must name at least one secret kind",
      });
    }
  });

export type PayswapConnectionRecord = z.infer<typeof payswapConnectionRecordSchema>;

// ---------------------------------------------------------------------------
// 状态投影（doc 05 §5：渲染层/模型侧只见不透明状态）
// ---------------------------------------------------------------------------

export const payswapConnectionStatusProjectionSchema = z
  .object({
    connectionId: z.string().min(1),
    providerId: z.string().min(1),
    mode: z.enum(["test", "live"]),
    displayName: z.string().trim().min(1).max(120),
    status: z.enum(["connected", "expired", "revoked"]),
    adapterOperations: z.array(z.string().min(1)).max(32).optional(),
  })
  .strict();

export type PayswapConnectionStatusProjection = z.infer<
  typeof payswapConnectionStatusProjectionSchema
>;

/** 记录 → 状态投影（去秘密子集；投影面永不携带 createdAt/updatedAt/secretKinds）。 */
export function projectPayswapConnectionStatus(
  record: PayswapConnectionRecord,
): PayswapConnectionStatusProjection {
  return {
    connectionId: record.connectionId,
    providerId: record.providerId,
    mode: record.mode,
    displayName: record.displayName,
    status: record.status,
  };
}

// authSpec pins 搬入 provider-auth-specs.ts（拆分去超限 —— 2026-12-08）；
// 此处按名 re-export 保持公共面稳定，内部使用经 import。
import {
  PAYSWAP_PSP_SECRET_KINDS,
  isPayswapClientCredentialsAuthSpec,
  type PayswapPspSecretKind,
} from "./provider-auth-specs.js";
export {
  PAYSWAP_PSP_SECRET_KINDS,
  isPayswapClientCredentialsAuthSpec,
  type PayswapPspSecretKind,
} from "./provider-auth-specs.js";
import {
  PAYSWAP_PAYPAL_AUTH_SPEC,
  PAYSWAP_PAYSTACK_AUTH_SPEC,
  PAYSWAP_STRIPE_AUTH_SPEC,
  derivePayswapSecretKeyMode,
  type PayswapClientCredentialsAuthSpec,
  type PayswapOperatorSecretAuthSpec,
  type PayswapSecretModePrefix,
} from "./provider-auth-specs.js";
export {
  PAYSWAP_PAYPAL_AUTH_SPEC,
  PAYSWAP_PAYSTACK_AUTH_SPEC,
  PAYSWAP_STRIPE_AUTH_SPEC,
  derivePayswapSecretKeyMode,
  type PayswapClientCredentialsAuthSpec,
  type PayswapOperatorSecretAuthSpec,
  type PayswapSecretModePrefix,
} from "./provider-auth-specs.js";

// ---------------------------------------------------------------------------
// provider 读回端口（doc 05 §5「final authority is provider read-back」+ §6.4
// unknown 结局纪律 + doc 06 §2.2 refreshEvidence；slice 2）
// ---------------------------------------------------------------------------

/** 读回端口的输入（host 进程内执行；秘密只经参数入）。 */
export interface PayswapAccountReadBackInput {
  readonly providerId: string;
  readonly mode: "test" | "live";
  readonly secretKind: PayswapPspSecretKind;
  /** 连接秘密（host 进程内从凭据 store 读出；端口永不持久化/日志/投影它）。 */
  readonly secret: string;
  /**
   * client-credentials 形态的 client id（P3 —— PayPal 读回的 Basic 认证另一半；
   * operator-supplied-secret 记录缺省缺席，wire 行为不变）。
   */
  readonly clientId?: string;
}


// ---------------------------------------------------------------------------
// 能力证据（doc 04 §1.2 —— capabilities + requirements 读回是能力注册表应消费的
// 证据；ADR-P2-1：读回 verified 结局可选携带，概览 detail 面要求其在场）
// ---------------------------------------------------------------------------

/** 能力状态三值（doc 04 §1.2：per-capability status (active/inactive/pending)）。 */
export const payswapCapabilityStatusSchema = z.enum(["active", "inactive", "pending"]);
export type PayswapCapabilityStatus = z.infer<typeof payswapCapabilityStatusSchema>;

/**
 * 账户能力证据（provider 读回的非秘密摘要；doc 04 §1.2「capabilities come from
 * the account's actual state, never from hardcoded claims」）。`requirements` 是
 * 去标识摘要：due 数组只保留计数（currently_due/past_due 的元素是 provider 的
 * requirement id —— 非秘密，但计数已足够 P2 的能力面；后续里程碑需要明细时再扩）。
 *
 * `requirements: null` 是**显式的 provider 缺席证据**（ADR-P2-1 修订 2026-11-17）：
 * Stripe 对 standard 账户的受限键自读（/v1/account 与 /v1/accounts/{id}）返回
 * `capabilities` 但**整个省略 `requirements` 字段**（live 实证 acct_1FPs7UAkPdhgtN6I）。
 * 缺席 ≠ 捏造零值 —— null 表示「provider 本次读回未暴露 requirements」，
 * capabilities 半区仍全部来自 provider（evidence, never claims 不变；present-but-
 * 畸形的 requirements 仍是全有或全无的 fail-closed）。
 */
export const payswapAccountCapabilityEvidenceSchema = z
  .object({
    capabilities: z
      .array(
        z
          .object({
            name: z.string().min(1),
            status: payswapCapabilityStatusSchema,
          })
          .strict(),
      )
      .min(1),
    requirements: z
      .object({
        disabledReason: z.string().min(1).nullable(),
        currentlyDueCount: z.number().int().nonnegative(),
        pastDueCount: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type PayswapAccountCapabilityEvidence = z.infer<
  typeof payswapAccountCapabilityEvidenceSchema
>;

// ---------------------------------------------------------------------------
// provider 缺席面（typed；ADR-P2-1 修订 2026-11-24）—— evidence, never claims 的
// 对偶：provider 官方不暴露的面以 typed 缺口作答，绝不以缺席推断、绝不捏造
// ---------------------------------------------------------------------------

/** 身份缺口码：provider 认证了凭据，但官方 API 不暴露 provider 账户标识。 */
export const PAYSWAP_ACCOUNT_IDENTITY_GAP_CODE = "provider_identity_not_exposed" as const;

/** 身份缺口（读回 `verified` 的 `providerAccountId: null` 时必在场）。 */
export const payswapAccountIdentityGapSchema = z
  .object({
    code: z.literal(PAYSWAP_ACCOUNT_IDENTITY_GAP_CODE),
    /** 操作员/模型可读、零凭据材料；携带官方检索日期（事实引用）。 */
    message: z.string().min(1),
  })
  .strict();
export type PayswapAccountIdentityGap = z.infer<typeof payswapAccountIdentityGapSchema>;

/**
 * 能力证据缺口码：provider 官方 API 不暴露能力读回面 —— 能力未知（doc 05 §4
 * 「Unknown = `unavailable`, not optimistic defaults」）。adapter 只允许为证据 pin
 * 已钉住的官方事实声明它。
 */
export const PAYSWAP_CAPABILITY_EVIDENCE_REFUSAL_CODE = "capability_evidence_not_exposed" as const;

/** 能力证据缺口（与类别读的 `refused` 同一词汇纪律：code + 零凭据 message）。 */
export const payswapAccountCapabilityRefusalSchema = z
  .object({
    code: z.literal(PAYSWAP_CAPABILITY_EVIDENCE_REFUSAL_CODE),
    message: z.string().min(1),
  })
  .strict();
export type PayswapAccountCapabilityRefusal = z.infer<
  typeof payswapAccountCapabilityRefusalSchema
>;

/**
 * 读回结局（strict 闭集）：
 * - `verified` —— provider 认证了凭据并返回账户读回。`providerAccountId` 是非秘密
 *   证据摘要（如 Stripe 的 `acct_*`）；**`null` = 官方 API 不暴露账户标识**，当且
 *   仅当 `identityGap` 在场（P3 身份缺口 provider，如 Paystack）。`evidence` 是能力
 *   证据摘要（doc 04 §1.2 capabilities/requirements 读回）；`capabilityGap` 是 typed
 *   能力缺口 —— 与 `evidence` 互斥，adapter 对已钉住官方事实的显式声明；
 * - `auth-failed` —— provider 拒绝了凭据（**唯一的 expiry 证据**）；
 * - `unavailable` —— 网络/未知结局（**不是** expiry 证据 —— doc 05 §6.4 的
 *   unknown 纪律：读回失败永不假装成功，也永不假装 auth 失败）。
 */
export type PayswapAccountReadBackOutcome =
  | {
      readonly kind: "verified";
      readonly providerAccountId: string | null;
      /** 能力证据（doc 04 §1.2；可选 —— 与 capabilityGap 互斥）。 */
      readonly evidence?: PayswapAccountCapabilityEvidence;
      /** 身份缺口（typed）—— providerAccountId 为 null 时必在场。 */
      readonly identityGap?: PayswapAccountIdentityGap;
      /** 能力证据缺口（typed）—— 在场时 evidence 必缺席。 */
      readonly capabilityGap?: PayswapAccountCapabilityRefusal;
    }
  | { readonly kind: "auth-failed"; readonly detail: string }
  | { readonly kind: "unavailable"; readonly detail: string };

/**
 * 结局面 strict 闭集（畸形结局无证据 —— 服务侧 fail-closed 拒绝，永不翻状态）。
 * `verified` 的三个缺席面不变量在 union 层裁决：`null ⇔ identityGap`、
 * `evidence ⊕ capabilityGap`。
 */
export const payswapAccountReadBackOutcomeSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("verified"),
        providerAccountId: z.string().min(1).nullable(),
        evidence: payswapAccountCapabilityEvidenceSchema.optional(),
        identityGap: payswapAccountIdentityGapSchema.optional(),
        capabilityGap: payswapAccountCapabilityRefusalSchema.optional(),
      })
      .strict(),
    z.object({ kind: z.literal("auth-failed"), detail: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("unavailable"), detail: z.string().min(1) }).strict(),
  ])
  .superRefine((outcome, ctx) => {
    if (outcome.kind !== "verified") return;
    if (outcome.providerAccountId === null && outcome.identityGap === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["identityGap"],
        message: "verified with a null providerAccountId requires an identityGap",
      });
    }
    if (outcome.providerAccountId !== null && outcome.identityGap !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["identityGap"],
        message: "identityGap is only valid when providerAccountId is null",
      });
    }
    if (outcome.evidence !== undefined && outcome.capabilityGap !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilityGap"],
        message: "capabilityGap and evidence are mutually exclusive",
      });
    }
  });

/** provider 读回端口（host 进程内的 adapter 函数面；真实 Stripe 实现随 provider 运行时切片）。 */
export type PayswapAccountReadBackPort = (
  input: PayswapAccountReadBackInput,
) => Promise<PayswapAccountReadBackOutcome>;

// ---------------------------------------------------------------------------
// 连接 ID 铸造 + 账户服务 typed refusal
// ---------------------------------------------------------------------------

/**
 * 铸造新连接 ID（UUID v4 形态；随机性源自 Web Crypto `crypto.randomUUID()` ——
 * Node ≥ 19 的全局 CSPRNG，与 node:crypto 的 randomUUID 同一系统原语）。
 */
export function mintPayswapConnectionId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * 账户服务的 typed refusal 码（host-service 面）：
 * - `validation_failed` 逐字复用 doc 05 §6.6 词汇（语义精确匹配：输入形状/格式）；
 * - `unsupported_provider` / `unknown_connection` / `read_back_unavailable` 是
 *   host-service 范围的码（§6.6 是 adapter 操作面的词汇表，不越界借用）；
 * - 存储 fail-closed 逐字复用 Gate E2 常量（addendum §5.2「typed error surfaced
 *   in the connection UI」—— 连接 UI 按 code 分流，永不匹配 message）；
 * - `read_back_unavailable` = 读回无法完成（端口缺席/传输失败/畸形结局/秘密缺失）
 *   —— unknown ≠ expired，状态不变（fail-closed 不猜）；
 * - `custodian_unavailable` = ADR-P2-3 custodian-required 路径上托管缺席/拒绝
 *   （服务未安装/未运行/注册或推送被拒）—— 绝不静默回退 legacy 凭据存储；
 *   连接/撤销按 typed refusal 呈现，操作员处置（装服务/重连）。
 */
export type PayswapAccountRefusalCode =
  | "validation_failed"
  | "unsupported_provider"
  | "unknown_connection"
  | "read_back_unavailable"
  /** P8.3：账户要连的已安装 adapter 未在运行（未安装 / 暂停 / 撤销 / 移除 / 不再可验证）。 */
  | "adapter_not_running"
  | typeof PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE_CODE
  | typeof PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE;

/** 账户服务存储 fail-closed 拒绝码（Gate E2 常量的单一事实源再导出）。 */
export const PAYSWAP_ACCOUNT_SECURE_STORAGE_REFUSAL_CODE =
  PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE_CODE;

/** 账户服务 custodian fail-closed 拒绝码（ADR-P2-3 —— 托管缺席的 typed 词）。 */
export const PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE = "custodian_unavailable" as const;

export interface PayswapAccountCustodianUnavailableError extends Error {
  code: typeof PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE;
}

/** custodian 托管缺席 typed 错误（runtime 的 refusing port / custodian 桥抛出）。 */
export function createPayswapCustodianUnavailableError(
  message: string,
): PayswapAccountCustodianUnavailableError {
  return Object.assign(new Error(message), {
    code: PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE,
  });
}

export function isPayswapCustodianUnavailableError(
  error: unknown,
): error is PayswapAccountCustodianUnavailableError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE
  );
}

export interface PayswapAccountRefusal {
  readonly code: PayswapAccountRefusalCode;
  /** 操作员可读、零凭据材料。 */
  readonly message: string;
}

/**
 * 账户服务 typed refusal 的 strict 校验器（ADR-P2-2 账户 reader 桥起，refusal 是
 * **跨进程值**—— 桥两端与一切后续消费面共用这一份校验法则；接口与 schema 共declare，
 * 漂移即违约）。
 */
export const payswapAccountRefusalSchema = z
  .object({
    code: z.enum([
      "validation_failed",
      "unsupported_provider",
      "unknown_connection",
      "read_back_unavailable",
      "adapter_not_running",
      PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE_CODE,
      PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE,
    ]),
    message: z.string().min(1),
  })
  .strict();

export type PayswapConnectResult =
  | { readonly kind: "connected"; readonly connection: PayswapConnectionStatusProjection }
  | { readonly kind: "refused"; readonly refusal: PayswapAccountRefusal };

export type PayswapRevokeResult =
  | { readonly kind: "revoked"; readonly connection: PayswapConnectionStatusProjection }
  | { readonly kind: "refused"; readonly refusal: PayswapAccountRefusal };

/**
 * refreshEvidence 的结果（doc 06 §2.2；四值）：
 * - `verified` —— provider 读回认证了凭据（携带 `providerAccountId` 证据摘要；
 *    `null` + `identityGap` = 官方 API 不暴露账户标识 —— 凭据仍被认证，恢复行
 *    同样成立）；`expired` 记录翻回 `connected`（恢复行），`connected` 保持；
 * - `expired` —— provider 拒绝了凭据（auth-failed 证据）；`connected` 翻 `expired`；
 * - `revoked` —— 终态（delete-local-only 已删秘密）：不触端口，直回投影；
 * - `refused` —— typed 拒绝（unknown_connection / 存储 fail-closed /
 *   read_back_unavailable）；状态不变。
 */
export type PayswapRefreshResult =
  | {
      readonly kind: "verified";
      readonly connection: PayswapConnectionStatusProjection;
      /** provider 签发的账户标识；null = 官方 API 不暴露（identityGap 必在场）。 */
      readonly providerAccountId: string | null;
      readonly identityGap?: PayswapAccountIdentityGap;
    }
  | { readonly kind: "expired"; readonly connection: PayswapConnectionStatusProjection }
  | { readonly kind: "revoked"; readonly connection: PayswapConnectionStatusProjection }
  | { readonly kind: "refused"; readonly refusal: PayswapAccountRefusal };

// ---------------------------------------------------------------------------
// 结果联合的 strict 校验器（P2.2 slice 7 起是跨进程值 —— 连接 RPC 通道的响应
// per-op 法则；接口与 schema 共 declare，漂移即违约 —— refusal schema 同款纪律）
// ---------------------------------------------------------------------------

export const payswapConnectResultSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("connected"),
        connection: payswapConnectionStatusProjectionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("refused"),
        refusal: payswapAccountRefusalSchema,
      })
      .strict(),
  ] as const);

export const payswapRevokeResultSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("revoked"),
        connection: payswapConnectionStatusProjectionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("refused"),
        refusal: payswapAccountRefusalSchema,
      })
      .strict(),
  ] as const);

export const payswapRefreshResultSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("verified"),
        connection: payswapConnectionStatusProjectionSchema,
        providerAccountId: z.string().min(1).nullable(),
        identityGap: payswapAccountIdentityGapSchema.optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("expired"),
        connection: payswapConnectionStatusProjectionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("revoked"),
        connection: payswapConnectionStatusProjectionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("refused"),
        refusal: payswapAccountRefusalSchema,
      })
      .strict(),
  ] as const)
  .superRefine((result, ctx) => {
    if (result.kind !== "verified") return;
    // 与读回结局同一不变量：null ⇔ identityGap（RPC 是跨进程值 —— 两端同一法则）。
    const hasGap = result.identityGap !== undefined;
    if ((result.providerAccountId === null) !== hasGap) {
      ctx.addIssue({
        code: "custom",
        path: ["providerAccountId"],
        message: "a null providerAccountId and an identityGap must appear together",
      });
    }
  });
