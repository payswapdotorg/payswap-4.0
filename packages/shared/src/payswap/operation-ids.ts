/**
 * PaySwap P8 — 封闭的 provider 操作标识（operation ids）。
 *
 * 法则（normative）：
 * - **封闭集**：操作名是可枚举的字面量并集，不是 `string`。任何未登记的名字在
 *   解析期即失败 —— provider worker 无法用自由字符串把新操作偷进执行路径。
 * - **沿用既有词表**：读操作沿用 `capabilityRegistry.ts` 的
 *   `PAYSWAP_CAPABILITY_OPERATION_VOCABULARY` 既有拼法（`collections.read`、
 *   `payment_objects.read`、`transfers.read`、`payouts.read`、`balances.read`、
 *   `customers.read`、`disputes.read`）；P8 只**新增**写操作，不重命名既有读操作。
 * - **命名式**：`<资源复数>.<动词>`，与既有词表同构。
 * - **写入集固定为六个**：`collections.create` / `collections.confirm` /
 *   `collections.capture` / `refunds.create` / `transfers.create` /
 *   `payouts.create`。新增写操作需要契约版本升级，而不是就地扩字符串。
 * - **环境闭集**：`sandbox` 是 P8 唯一可执行环境；`live` 在契约层即被拒绝
 *   （live gate 由 operator 单独控制，见 roadmap §10）。
 */

/**
 * 契约版本。破坏性变更必须升 minor→major；本版为 P7 腿契约 v1 的扩展。
 * 3.0.0：能力门新增两枚拒绝码 + `purpose` 进入求值集 + `recipientKind` 值域更正
 * （operation-contract-v2 §10 —— 新拒绝码与语义变更 = major）。
 * 4.0.0（wave J continuation J-FIX-3，TL handoff 2026-12-13 §4）：操作类权威模型
 * —— beneficiary-less 操作类（initiation/authorization/capture/reversal）的
 * `recipientKind` 权威主体 = 接收商户账户自身的已验证身份（读回 providerAccountId），
 * 入账收款自此可同时通过资格引擎与写能力门（无需人工受益人记录）；出款类路径
 * 逐字不变；destination 限制在无受益人操作上恒 fail-closed。语义变更 = major。
 * 5.0.0（J-FIX-2）：reversal 类（refunds.create）新增事务级权威 —— 三个新拒绝码
 * （transaction_binding_missing / transaction_binding_invalid /
 * refund_exceeds_remaining）+ 门的事务绑定裁决段。新拒绝码 = major。
 * 5.2.0（journey 2026-12-14，STEP C）：意图编译器按 kind 分域对手方要求 ——
 * collect（自收款）无对手方：recipientId 非物质字段、编译产物可无 recipient 块、
 * eligibilityQuery 可无 recipientKind 约束、compiled summary 的 recipientId 投影
 * 可为 null（自收款的对手方 = 发送方记录自身 —— J-FIX-3 操作类权威同一法律）。
 * 显式提名对手方仍必须 verified 证据（逐字不变）。仅新增语义（旧可编译 intent
 * 形状不变）= minor。
 * 6.0.0（P8.3 provider identity，2026-12-27）：写请求的 `provider` 从内置三家的闭集
 * 扩为「任意合规 provider id」—— 内置 id，或命名空间 id `<publisher>.<name>`
 * （provider-admission「Frozen identity law」）。含义变更（provider 不再必然是内置
 * PSP）= major。命名空间 id 在当前已签名 release policy 解析到已批准 release 之前
 * 一律不可信：各消费方答既有的「未知 provider」typed 拒绝，绝不回落到内置 adapter。
 * `PAYSWAP_PSP_PROVIDERS` 三项不变；存量 5.2.0 规划原样可读。
 */
export const PAYSWAP_OPERATION_CONTRACT_VERSION = "6.0.0" as const;
export type PayswapOperationContractVersion = typeof PAYSWAP_OPERATION_CONTRACT_VERSION;

export const PAYSWAP_PSP_PROVIDERS = ["stripe", "paypal", "paystack"] as const;
export type PayswapPspProvider = (typeof PAYSWAP_PSP_PROVIDERS)[number];

export const PAYSWAP_OPERATION_ENVIRONMENTS = ["sandbox", "live"] as const;
export type PayswapOperationEnvironment = (typeof PAYSWAP_OPERATION_ENVIRONMENTS)[number];

/** 既有读操作（拼法逐字沿用 capabilityRegistry 词表，不得改动）。 */
export const PAYSWAP_READ_OPERATIONS = [
  "collections.read",
  "payment_objects.read",
  "transfers.read",
  "payouts.read",
  "balances.read",
  "customers.read",
  "disputes.read",
] as const;

/** P8 新增写操作（六个，闭集）。 */
export const PAYSWAP_WRITE_OPERATIONS = [
  "collections.create",
  "collections.confirm",
  "collections.capture",
  "refunds.create",
  "transfers.create",
  "payouts.create",
] as const;

export const PAYSWAP_OPERATIONS = [
  ...PAYSWAP_READ_OPERATIONS,
  ...PAYSWAP_WRITE_OPERATIONS,
] as const;

export type PayswapReadOperationId = (typeof PAYSWAP_READ_OPERATIONS)[number];
export type PayswapWriteOperationId = (typeof PAYSWAP_WRITE_OPERATIONS)[number];
export type PayswapOperationId = (typeof PAYSWAP_OPERATIONS)[number];

/** 请求主体（subject）的形态闭集 —— 决定哪些字段必填。 */
export const PAYSWAP_SUBJECT_KINDS = [
  "new_collection",
  "existing_object",
  "outbound",
  "read_scope",
] as const;
export type PayswapSubjectKind = (typeof PAYSWAP_SUBJECT_KINDS)[number];

/** 规范化 provider 对象类别 —— 模型只说语义类别，由 adapter 映射到 provider 名。 */
export const PAYSWAP_CANONICAL_OBJECT_KINDS = [
  "collection",
  "charge",
  "refund",
  "transfer",
  "payout",
] as const;
export type PayswapCanonicalObjectKind = (typeof PAYSWAP_CANONICAL_OBJECT_KINDS)[number];

export interface PayswapOperationRequirement {
  /** 语义类别：initiation 只建对象不动钱；authorization/capture/outbound/reversal 可动钱。 */
  readonly kind: "read" | "initiation" | "authorization" | "capture" | "reversal" | "outbound";
  readonly subject: PayswapSubjectKind;
  readonly requiresAmount: boolean;
  readonly allowsAmount: boolean;
  readonly requiresBeneficiary: boolean;
  /** 该操作本身能否造成资金结算。`false` 不代表不需要审批（见 requiresApproval）。 */
  readonly settlementCapable: boolean;
  /** P8 纪律：每一次写都必须经可信审批面（§4 step 4）。 */
  readonly requiresApproval: boolean;
}

const READ_REQUIREMENT: PayswapOperationRequirement = {
  kind: "read",
  subject: "read_scope",
  requiresAmount: false,
  allowsAmount: false,
  requiresBeneficiary: false,
  settlementCapable: false,
  requiresApproval: false,
};

/**
 * 操作 → 需求表。这是**单一**事实来源：请求 schema 校验、能力门与 authority 都读它，
 * 因此不存在「schema 允许但执行器不认」的漂移面。
 */
export const PAYSWAP_OPERATION_REQUIREMENTS: Readonly<
  Record<PayswapOperationId, PayswapOperationRequirement>
> = {
  "collections.read": READ_REQUIREMENT,
  "payment_objects.read": READ_REQUIREMENT,
  "transfers.read": READ_REQUIREMENT,
  "payouts.read": READ_REQUIREMENT,
  "balances.read": READ_REQUIREMENT,
  "customers.read": READ_REQUIREMENT,
  "disputes.read": READ_REQUIREMENT,

  // 发起收款：建 provider 对象（PaymentIntent / Order / initialize），不动钱。
  "collections.create": {
    kind: "initiation",
    subject: "new_collection",
    requiresAmount: true,
    allowsAmount: true,
    requiresBeneficiary: false,
    settlementCapable: false,
    requiresApproval: true,
  },
  // 确认收款：Stripe confirm（auto capture 会真正结算）、PayPal capture、Paystack 支付完成。
  "collections.confirm": {
    kind: "authorization",
    subject: "existing_object",
    requiresAmount: false,
    allowsAmount: false,
    requiresBeneficiary: false,
    settlementCapable: true,
    requiresApproval: true,
  },
  // 显式请款：仅 manual capture 的 provider 支持（Stripe 是唯一无条件支持的）。
  "collections.capture": {
    kind: "capture",
    subject: "existing_object",
    requiresAmount: true,
    allowsAmount: true,
    requiresBeneficiary: false,
    settlementCapable: true,
    requiresApproval: true,
  },
  // 退款：金额可选（部分退款），上限由 provider 校验。
  "refunds.create": {
    kind: "reversal",
    subject: "existing_object",
    requiresAmount: false,
    allowsAmount: true,
    requiresBeneficiary: false,
    settlementCapable: true,
    requiresApproval: true,
  },
  // 出款到已核验收款方（Stripe Connect transfer / Paystack transfer）。
  "transfers.create": {
    kind: "outbound",
    subject: "outbound",
    requiresAmount: true,
    allowsAmount: true,
    requiresBeneficiary: true,
    settlementCapable: true,
    requiresApproval: true,
  },
  // 提现到自己账户（Stripe payout / PayPal Payouts）。
  "payouts.create": {
    kind: "outbound",
    subject: "outbound",
    requiresAmount: true,
    allowsAmount: true,
    requiresBeneficiary: true,
    settlementCapable: true,
    requiresApproval: true,
  },
};

export function isPayswapOperationId(value: unknown): value is PayswapOperationId {
  return typeof value === "string" && (PAYSWAP_OPERATIONS as readonly string[]).includes(value);
}

export function isPayswapWriteOperation(value: unknown): value is PayswapWriteOperationId {
  return typeof value === "string" && (PAYSWAP_WRITE_OPERATIONS as readonly string[]).includes(value);
}

export function isPayswapPspProvider(value: unknown): value is PayswapPspProvider {
  return typeof value === "string" && (PAYSWAP_PSP_PROVIDERS as readonly string[]).includes(value);
}
