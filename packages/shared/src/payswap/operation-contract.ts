/**
 * PaySwap P8 — provider 操作请求契约（v2，扩展 P7 腿契约 v1）。
 *
 * 法则（normative）：
 * - **封闭**：每个对象 `.strict()` —— 未知字段直接失败。provider worker 不能把
 *   raw endpoint 参数夹带进执行路径（§4「Do not expose arbitrary provider APIs or
 *   raw endpoint parameters to the model」）。
 * - **模型不供凭证**：请求内没有任何凭据、key、scope 字段。凭据只存在于
 *   host 的 credential store（`payswap:psp:<providerId>:<connectionId>:<kind>`）。
 * - **模型不供身份**：principal / workspace / connected account 由 host 解析；
 *   请求只携带 host 铸出的引用，authority 会逐项复核（§4 step 1-2）。
 * - **模型不供核验结论**：beneficiary 只带 `beneficiaryId` + `revision`，**没有**
 *   `verified: true` 字段可填。核验状态只来自 host 的 recipient registry
 *   （§2「No ... beneficiary verification may be trusted」）。
 * - **需求表单一来源**：字段必填/可选由 `PAYSWAP_OPERATION_REQUIREMENTS` 决定，
 *   schema 的 superRefine 直接读它，因此不存在「schema 与执行器漂移」的缝。
 */

import { z } from "zod";
import { payswapMoneySchema, payswapMoneyValueRegex, type PayswapMoney } from "./parties.js";
import {
  PAYSWAP_CANONICAL_OBJECT_KINDS,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_OPERATION_ENVIRONMENTS,
  PAYSWAP_OPERATION_REQUIREMENTS,
  PAYSWAP_OPERATIONS,
  PAYSWAP_PSP_PROVIDERS,
  PAYSWAP_SUBJECT_KINDS,
  type PayswapCanonicalObjectKind,
  type PayswapOperationEnvironment,
  type PayswapOperationId,
  type PayswapPspProvider,
  type PayswapSubjectKind,
} from "./operation-ids.js";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
export const payswapIsoTimestampSchema = z.string().regex(ISO_UTC, "expected ISO-8601 UTC timestamp");

// 金额**不**在本契约另立一套：直接复用 `parties.ts` 的 `payswapMoneySchema`
// （doc 06 §2.1 —— 十进制定点字符串，永不 float；ISO-4217 大写三位）。两份金额类型
// 漂移会让「审批时看到 12.34」与「提交给 provider 的金额」变成两个事实。

/**
 * 费用披露。`basis` 明确费用的**来源与确定性**：
 * - `provider-quoted`：provider 返回值；
 * - `host-estimated`：host 估算，必须在 UI 上标注「估算」；
 * - `none`：该操作本身无费用。
 * 模型不得填写金额（authority 用 host 计算的披露覆盖）。
 */
export const payswapFeeDisclosureSchema = z
  .object({
    basis: z.enum(["provider-quoted", "host-estimated", "none"]),
    amount: payswapMoneySchema,
    disclosedAt: payswapIsoTimestampSchema,
    note: z.string().min(1).max(280).optional(),
  })
  .strict();
export type PayswapFeeDisclosure = z.infer<typeof payswapFeeDisclosureSchema>;

export const payswapPrincipalRefSchema = z
  .object({
    principalId: z.string().min(1),
    workspaceId: z.string().min(1),
  })
  .strict();
export type PayswapPrincipalRef = z.infer<typeof payswapPrincipalRefSchema>;

export const payswapConnectedAccountRefSchema = z
  .object({
    /** 本地连接记录 id（`connectionRecordStore` 的键）。 */
    connectionId: z.string().min(1),
    /** provider 侧账户 id（host 读回的证据，非模型输入）。 */
    providerAccountId: z.string().min(1),
    /** 能力记录版本 —— authority 要求 provider 当前 revision 与之一致。 */
    capabilityRevision: z.number().int().positive(),
  })
  .strict();
export type PayswapConnectedAccountRef = z.infer<typeof payswapConnectedAccountRefSchema>;

export const payswapProviderObjectRefSchema = z
  .object({
    canonicalKind: z.enum(PAYSWAP_CANONICAL_OBJECT_KINDS),
    providerObjectId: z.string().min(1).max(255),
  })
  .strict();
export type PayswapProviderObjectRef = z.infer<typeof payswapProviderObjectRefSchema>;

/**
 * 收款方引用。**只**是引用 + 版本断言；核验结论不从请求读取。
 * `revision` 是乐观锁：与 registry 当前版本不一致即 `beneficiary_revision_stale`。
 */
export const payswapBeneficiaryRefSchema = z
  .object({
    beneficiaryId: z.string().min(1),
    revision: z.number().int().positive(),
  })
  .strict();
export type PayswapBeneficiaryRef = z.infer<typeof payswapBeneficiaryRefSchema>;

export const payswapIntentBindingSchema = z
  .object({
    intentId: z.string().min(1),
    intentRevision: z.number().int().positive(),
    routeId: z.string().min(1),
    legId: z.string().min(1),
    /** 与 P7-A grant tuple 的 factsDigest 同一值（授权绑定的锚）。 */
    factsDigest: z.string().min(1),
  })
  .strict();
export type PayswapIntentBinding = z.infer<typeof payswapIntentBindingSchema>;

/** 授权绑定：只带引用，不带「valid: true」布尔（§5「never a caller-supplied boolean」）。 */
export const payswapAuthorizationBindingSchema = z
  .object({
    authorizationId: z.string().min(1),
    grantId: z.string().min(1),
    grantSequence: z.number().int().positive(),
  })
  .strict();
export type PayswapAuthorizationBinding = z.infer<typeof payswapAuthorizationBindingSchema>;

/** 审批绑定：`cardDigest` 是 host 从卡片状态重算的值，不是模型回填的。 */
export const payswapApprovalBindingSchema = z
  .object({
    approvalId: z.string().min(1),
    cardDigest: z.string().min(64).max(64),
  })
  .strict();
export type PayswapApprovalBinding = z.infer<typeof payswapApprovalBindingSchema>;

/**
 * 幂等身份。`key` 由 P7-A grant tuple 的派生法则产生（跨重试稳定、跨 grant 相异），
 * `attempt` 不参与 key —— 重试必须复用同一 key。
 */
export const payswapIdempotencyIdentitySchema = z
  .object({
    key: z.string().min(16).max(128),
    derivationVersion: z.number().int().positive(),
  })
  .strict();
export type PayswapIdempotencyIdentity = z.infer<typeof payswapIdempotencyIdentitySchema>;

export const payswapRequestSubjectSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("new_collection"),
      /** 金额必填与否由需求表决定（superRefine），保持单一事实来源。 */
      money: payswapMoneySchema.optional(),
      captureMethod: z.enum(["automatic", "manual"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("existing_object"),
      object: payswapProviderObjectRefSchema,
      money: payswapMoneySchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("outbound"),
      money: payswapMoneySchema.optional(),
      beneficiary: payswapBeneficiaryRefSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("read_scope"),
      object: payswapProviderObjectRefSchema.optional(),
    })
    .strict(),
]);
export type PayswapRequestSubject = z.infer<typeof payswapRequestSubjectSchema>;

const payswapOperationRequestShape = {
  contractVersion: z.literal(PAYSWAP_OPERATION_CONTRACT_VERSION),
  operation: z.enum(PAYSWAP_OPERATIONS),
  provider: z.enum(PAYSWAP_PSP_PROVIDERS),
  environment: z.enum(PAYSWAP_OPERATION_ENVIRONMENTS),
  principal: payswapPrincipalRefSchema,
  account: payswapConnectedAccountRefSchema,
  subject: payswapRequestSubjectSchema,
  fees: payswapFeeDisclosureSchema,
  intent: payswapIntentBindingSchema,
  authorization: payswapAuthorizationBindingSchema,
  approval: payswapApprovalBindingSchema,
  idempotency: payswapIdempotencyIdentitySchema,
  requestedAt: payswapIsoTimestampSchema,
} as const;

export const payswapOperationRequestSchema = z
  .object(payswapOperationRequestShape)
  .strict()
  .superRefine((value, ctx) => {
    const requirement = PAYSWAP_OPERATION_REQUIREMENTS[value.operation as PayswapOperationId];

    if (value.subject.kind !== requirement.subject) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "kind"],
        message: `operation ${value.operation} requires subject kind ${requirement.subject}, got ${value.subject.kind}`,
      });
    }

    const money =
      value.subject.kind === "new_collection" || value.subject.kind === "outbound"
        ? value.subject.money
        : value.subject.kind === "existing_object"
          ? value.subject.money
          : undefined;

    if (requirement.requiresAmount && money === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "money"],
        message: `operation ${value.operation} requires an amount`,
      });
    }
    if (!requirement.allowsAmount && money !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "money"],
        message: `operation ${value.operation} does not accept an amount`,
      });
    }
    // zod 4 会在字段级校验失败后仍执行 superRefine —— 比较前必须先确认金额已经是
    // canonical decimal，否则非法输入会把「拒绝」变成「抛错」。
    if (
      money !== undefined &&
      payswapMoneyValueRegex.test(money.value) &&
      comparePayswapAmount(money.value, "0") <= 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "money", "value"],
        message: "the operation amount must be strictly positive",
      });
    }
    if (
      value.fees.basis === "none" &&
      payswapMoneyValueRegex.test(value.fees.amount.value) &&
      comparePayswapAmount(value.fees.amount.value, "0") !== 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fees", "amount", "value"],
        message: "a fee declared with basis none must be zero",
      });
    }
    if (money !== undefined && value.fees.basis !== "none" && value.fees.amount.currency !== money.currency) {
      ctx.addIssue({
        code: "custom",
        path: ["fees", "amount", "currency"],
        message: "fee currency must match the operation currency",
      });
    }
    if (requirement.requiresBeneficiary && value.subject.kind !== "outbound") {
      ctx.addIssue({
        code: "custom",
        path: ["subject"],
        message: `operation ${value.operation} requires a beneficiary and an outbound subject`,
      });
    }
    // 读操作不得携带授权/审批/幂等语义之外的可执行意图：读路径永不结算。
    if (requirement.kind === "read" && value.environment === "live") {
      ctx.addIssue({
        code: "custom",
        path: ["environment"],
        message: "live environment is refused at the contract boundary",
      });
    }
  });

export type PayswapOperationRequest = z.infer<typeof payswapOperationRequestSchema>;

/**
 * adapter 收到的提交命令 —— 由 authority 从 request **派生**，不是客户端可构造的面。
 * 与 P7 `PayswapExecutionLegSubmission` 的对应：`operationId` 同义、`legId` 同义、
 * `authorizationId` 同义、`amount.value` ↔ `amount.amountMinor`（同为十进制字符串）。
 */
export interface PayswapProviderSubmission {
  readonly contractVersion: typeof PAYSWAP_OPERATION_CONTRACT_VERSION;
  readonly operation: PayswapOperationId;
  readonly provider: PayswapPspProvider;
  readonly environment: PayswapOperationEnvironment;
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly principalId: string;
  readonly legId: string;
  readonly operationId: string;
  readonly authorizationId: string;
  readonly route: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly routeId: string;
    readonly legId: string;
  };
  readonly amount: PayswapMoney | null;
  readonly beneficiary: (PayswapBeneficiaryRef & { readonly providerDestinationId: string }) | null;
  readonly object: PayswapProviderObjectRef | null;
  readonly captureMethod: "automatic" | "manual" | null;
}

export function isPayswapSubjectKind(value: unknown): value is PayswapSubjectKind {
  return typeof value === "string" && (PAYSWAP_SUBJECT_KINDS as readonly string[]).includes(value);
}

export function isPayswapCanonicalObjectKind(value: unknown): value is PayswapCanonicalObjectKind {
  return (
    typeof value === "string" && (PAYSWAP_CANONICAL_OBJECT_KINDS as readonly string[]).includes(value)
  );
}

/**
 * 十进制定点字符串的大小比较（无 float、无 Number 转换 —— "0.1"+"0.2" 类精度
 * 事故与 >2^53 溢出在这里结构上不可能发生）。返回 -1 / 0 / 1。
 *
 * 只接受 `payswapMoneyValueRegex` 已放行的形态；任何其它输入抛错而不是静默按其
 * 它规则比较 —— 金额比较出错等于放行错金额。
 */
export function comparePayswapAmount(left: string, right: string): number {
  const a = splitDecimal(left);
  const b = splitDecimal(right);
  if (a.negative !== b.negative) return a.negative ? -1 : 1;

  const magnitude = compareMagnitude(a, b);
  return a.negative ? -magnitude : magnitude;
}

interface DecimalParts {
  readonly negative: boolean;
  readonly integer: string;
  readonly fraction: string;
}

function splitDecimal(value: string): DecimalParts {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null) {
    throw new Error(`not a canonical decimal amount: ${JSON.stringify(value)}`);
  }
  const integer = match[2] ?? "0";
  const fraction = match[3] ?? "";
  const trimmedInteger = integer.replace(/^0+(?=\d)/, "");
  const trimmedFraction = fraction.replace(/0+$/, "");
  return {
    // `-0.00` 的幅度为零，它不是负数 —— 否则 -0.00 会被判为「小于 0」放行/拒绝错位。
    negative: match[1] === "-" && !(trimmedInteger === "0" && trimmedFraction === ""),
    integer: trimmedInteger,
    fraction: trimmedFraction,
  };
}

function compareMagnitude(a: DecimalParts, b: DecimalParts): number {
  if (a.integer.length !== b.integer.length) return a.integer.length < b.integer.length ? -1 : 1;
  if (a.integer !== b.integer) return a.integer < b.integer ? -1 : 1;

  const width = Math.max(a.fraction.length, b.fraction.length);
  const leftFraction = a.fraction.padEnd(width, "0");
  const rightFraction = b.fraction.padEnd(width, "0");
  if (leftFraction === rightFraction) return 0;
  return leftFraction < rightFraction ? -1 : 1;
}
