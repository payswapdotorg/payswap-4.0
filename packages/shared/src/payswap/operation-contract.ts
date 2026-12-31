/**
 * PaySwap P8 — provider 操作请求契约（v2，扩展 P7 腿契约 v1）。
 *
 * 法则（normative）：
 * - **封闭**：每个对象 `.strict()` —— 未知字段直接失败。provider worker 不能把
 *   raw endpoint 参数夹带进执行路径（§4「Do not expose arbitrary provider APIs or
 *   raw endpoint parameters to the model」）。
 * - **provider id 而非内置枚举**（契约 6.0.0）：`provider` 是内置三家或命名空间 id
 *   `<publisher>.<name>`（形状由 `provider-identity.ts` 判定）。命名空间 id 通过 schema
 *   不代表任何权威 —— 可用性只在当前已签名 release policy 解析之后；在此之前它得到的是
 *   既有的「未知 provider」typed 拒绝。内置三家的闭集不变。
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
import {
  isPayswapProviderId,
  type PayswapExtensionReleaseRef,
  type PayswapProviderId,
} from "./provider-identity.js";
import { payswapMoneySchema, payswapMoneyValueRegex, type PayswapMoney } from "./parties.js";
import {
  PAYSWAP_CANONICAL_OBJECT_KINDS,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_OPERATION_ENVIRONMENTS,
  PAYSWAP_OPERATION_REQUIREMENTS,
  PAYSWAP_SUBJECT_KINDS,
  PAYSWAP_WRITE_OPERATIONS,
  type PayswapCanonicalObjectKind,
  type PayswapOperationEnvironment,
  type PayswapOperationId,
  type PayswapSubjectKind,
} from "./operation-ids.js";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
export const payswapIsoTimestampSchema = z.string().regex(ISO_UTC, "expected ISO-8601 UTC timestamp");

/**
 * provider id（契约 6.0.0）：内置三家，或命名空间 id `<publisher>.<name>`。形状在这里
 * 判定；命名空间 id 是否可用由 release policy 在下游解析 —— 它通过 schema 不代表任何权威。
 */
export const payswapProviderIdSchema = z.custom<PayswapProviderId>(isPayswapProviderId, {
  message: "expected a built-in provider id or a namespaced provider id",
});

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
      payerContactRef: z.string().min(1).max(254).optional(),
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
]);
export type PayswapRequestSubject = z.infer<typeof payswapRequestSubjectSchema>;

const payswapOperationRequestShape = {
  contractVersion: z.literal(PAYSWAP_OPERATION_CONTRACT_VERSION),
  /**
   * **只允许写操作**。读操作继续走既有读路径（`readAccountData` /
   * `readBackAccount`），不进入本契约：否则一次 balance 查询也要领审批与 grant，
   * 而读路径永不结算 —— 那是两套语义揉在一个请求里。
   */
  operation: z.enum(PAYSWAP_WRITE_OPERATIONS),
  provider: payswapProviderIdSchema,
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

    const money = value.subject.money;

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
  });

export type PayswapOperationRequest = z.infer<typeof payswapOperationRequestSchema>;

/**
 * J-MVP-1（First Windows MVP · **提案引用续接**）。缺陷原因：全量请求形状（上）要求
 * 调用方自供 grant 的 `authorizationId` / `grantId` / `grantSequence` / 批准 tuple
 * digest / 属主工作区键 —— 这些事实只在**人批准卡片之后**由 host 铸造，New Task 的
 * agent 在任何工具应答里都观察不到，真实客户旅程因此永远停在批准之后（既有电池由
 * 测试替身直接读 host 内存充当 agent，掩盖了这一点）。修复依据 = Windows 支付旅程
 * §3「受信 host 续接已批准的提案：host 解析其存储的决策、路由、腿、金额、账户、
 * 费用、环境、修订、过期与操作键」。
 *
 * 续接请求只携带 agent 自己经 `payswap_request_authorization` 取得的 **proposal 引用**；
 * 展开成全量请求的是 host（在册 proposal + 其铸造的 grant + 权威决策记录），展开后仍
 * 走**同一条**绑定 / 规划 / 恢复 / 租约 / saga 链 —— 引用逐项对权威复核，聊天侧没有
 * 任何权威输入；猜测的 proposalId 不能授权任何操作（unknown → typed 拒绝）。
 */
export const payswapProposalContinuationRequestSchema = z
  .object({
    contractVersion: z.literal(PAYSWAP_OPERATION_CONTRACT_VERSION),
    /** `payswap_request_authorization` 应答的 proposalId（agent 可观察的唯一引用）。 */
    proposalId: z.string().min(1).max(128),
  })
  .strict();
export type PayswapProposalContinuationRequest = z.infer<
  typeof payswapProposalContinuationRequestSchema
>;

/** `submit_provider_write` 的工具面参数：提案引用续接，或既有的全量请求契约。 */
export const payswapSubmitProviderWriteParamsSchema = z.union([
  payswapProposalContinuationRequestSchema,
  payswapOperationRequestSchema,
]);
export type PayswapSubmitProviderWriteParams = z.infer<
  typeof payswapSubmitProviderWriteParamsSchema
>;

export function isPayswapProposalContinuationRequest(
  value: PayswapSubmitProviderWriteParams,
): value is PayswapProposalContinuationRequest {
  return typeof (value as { proposalId?: unknown }).proposalId === "string";
}

/**
 * adapter 收到的提交命令 —— 由 authority 从 request **派生**，不是客户端可构造的面。
 * 与 P7 `PayswapExecutionLegSubmission` 的对应：`operationId` 同义、`legId` 同义、
 * `authorizationId` 同义、`amount.value` ↔ `amount.amountMinor`（同为十进制字符串）。
 */
export interface PayswapProviderSubmission {
  readonly contractVersion: typeof PAYSWAP_OPERATION_CONTRACT_VERSION;
  readonly operation: PayswapOperationId;
  readonly provider: PayswapProviderId;
  readonly environment: PayswapOperationEnvironment;
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly principalId: string;
  /**
   * J-FIX-20（handoff 2026-12-17 §2）：属主工作区 —— durable 属主证据。权威派生半 =
   * buildSubmission 的 `host.principal.workspaceId`（批准 grant 的工作区 —— 请求无权
   * 选择）；durable 规划门（validateSubmission）**要求**在场 —— 自本修复起落库的规划
   * 必须带属主工作区（缺席 = 拒绝）。执行状态投影只对属主工作区可见（两工作区互不
   * 可见；重启后属主证据仍在 —— durable 半）。类型可选 = 既有构造面（adapter 电池）
   * 不破；生产唯一构造点已恒供。
   */
  readonly workspaceId?: string;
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
  /**
   * P8.3 · A write through an installed release. The release the plan was approved under —
   * provider, version, definition digest and policy revision. Present exactly when `provider`
   * is a namespaced id; a plan for a built-in provider never carries one. The plan is approved
   * under one release and may run under no other: the leg port refuses before anything is sent
   * when the adapter was not compiled from this release, or when it is no longer the running one.
   * The authority derives it from the installed release record; a request cannot choose it.
   */
  readonly release?: PayswapExtensionReleaseRef;
  /**
   * P8.3 · The installation the plan was approved under: the adapter's `consentBarrier` at
   * approval, the release-log sequence of the latest removal or revocation of the provider.
   * The four fields of a release identify its bytes, not its installation, so the same bytes
   * installed again are another installation and a plan approved under one installation may
   * run under no other. Present exactly when such an event has happened before approval and
   * the provider is a namespaced id; absent means the installation that was never removed.
   * The authority copies it from the adapter it resolves; a request cannot choose it.
   */
  readonly consentBarrier?: number;
  /** Owner-scoped receipt label only. Never a provider input or payment target. */
  readonly merchantReference?: string;
  /** Per-payment payer contact (for example payer email for Paystack hosted checkout). */
  readonly payerContactRef?: string;
  /** Local receipt visibility only. Never a transport input or authorization credential. */
  readonly receiptOwner?: string;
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
