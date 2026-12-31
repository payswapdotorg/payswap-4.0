/**
 * PaySwap P8.3 — profile 目录 v1：host 拥有的受评审操作描述 + 定义相容性法则。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Catalogue v1」；
 * 立法 = 本模块 CONTRACT.md「P8.3 —— profile 目录 v1」。违反下列法则即实现缺陷。
 *
 * 1. **目录封闭**：profile 是 host 对**一个**支付操作的受评审描述 —— 取什么、返回什么、结局
 *    如何读回。定义只能**选择** profile 与字段，永不描述 profile。新增 profile = 受评审的
 *    host 变更，绝不经定义到达（新的金融原语同此）。
 * 2. **字段三性**：selectable（定义可选择是否暴露）；mandatory（必选 —— 未选 =
 *    `profile_field_mandatory`）；material（物质字段：只由 host 从已批准 plan 绑定 ——
 *    定义可列、不可供、不可改）。
 * 3. **相容性**：`checkPayswapDefinitionProfiles` 逐操作裁决，全部 issue 按文档序报告，
 *    路径沿用定义的字段路径词表；任一 issue = 整体不相容。它只判形状 —— publisher、
 *    version、评审状态都不是它的输入（release policy 面裁决）。
 * 4. **字段极限**：`projectPayswapProfileFields` 把一组值裁到所选字段并按种类校验形状；
 *    形状不合 = `profile_field_value_invalid`（绝不透传、绝不修补，未选字段一律丢弃）。
 *    builder 的合成预览与编译后的 adapter 用**同一个**函数 —— 离线测到的就是运行的。
 * 5. **status 即权威词表**：`status` 的取值 = 读回结局闭集，与 authority 的裁决同义。
 * 6. **纯函数**：零运行时依赖（只取类型）；不读存储、不触网络、不依赖时钟；对任何输入不抛。
 */

import type { PayswapCanonicalObjectKind, PayswapOperationId } from "./operation-ids.js";
import type { PayswapReadBackOutcome } from "./operation-outcome.js";
import type { PayswapProviderDefinition } from "./provider-definition.js";

export const PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION = 1 as const;

// This reviewed checkout alone needs an approved, payment-specific email.
export const PAYSWAP_PAYER_EMAIL_PROVIDER = "paystack-sandbox.paystack";
export function isPayswapPayerEmail(value: string): boolean {
  return value.length <= 254 && /^[\x21-\x7e]+$/.test(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export const PAYSWAP_PROFILE_FIELD_KINDS = [
  "string",
  "integer",
  "currency",
  "status",
  "httpsUrl",
  "timestamp",
] as const;
export type PayswapProfileFieldKind = (typeof PAYSWAP_PROFILE_FIELD_KINDS)[number];

/** status 的取值 = 读回结局闭集（`PAYSWAP_READ_BACK_OUTCOMES`，同序）—— 不另立词表。 */
export const PAYSWAP_PROFILE_PAYMENT_STATUSES: readonly PayswapReadBackOutcome["kind"][] = [
  "settled",
  "failed",
  "no-record",
  "pending",
  "unknown",
];

export const PAYSWAP_PROVIDER_PROFILE_IDS = [
  "payment-lookup-v1",
  "hosted-collection-v1",
  "order-capture-v1",
  "payment-refund-v1",
] as const;
export type PayswapProviderProfileId = (typeof PAYSWAP_PROVIDER_PROFILE_IDS)[number];

export interface PayswapProfileField {
  readonly name: string;
  readonly kind: PayswapProfileFieldKind;
  /** 输出侧：定义必须选中。 */
  readonly mandatory?: true;
  /** 输入侧：物质字段 —— 只由 host 从已批准 plan 绑定。 */
  readonly material?: true;
}

/** 受评审的合成样例：无真实账户、真人或支付。未签名定义唯一可见的数据。 */
export interface PayswapProfileExample {
  readonly inputs: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, string>>;
}

export interface PayswapProviderProfile {
  readonly id: PayswapProviderProfileId;
  readonly operation: PayswapOperationId;
  readonly objectKind: PayswapCanonicalObjectKind;
  readonly inputs: readonly PayswapProfileField[];
  readonly outputs: readonly PayswapProfileField[];
  readonly example: PayswapProfileExample;
}

const field = <K extends PayswapProfileFieldKind>(
  name: string,
  kind: K,
  flags: { readonly mandatory?: true; readonly material?: true } = {},
): PayswapProfileField => Object.freeze({ name, kind, ...flags });

const example = (inputs: Record<string, string>, outputs: Record<string, string>): PayswapProfileExample =>
  Object.freeze({ inputs: Object.freeze({ ...inputs }), outputs: Object.freeze({ ...outputs }) });

const profile = (
  value: Omit<PayswapProviderProfile, "inputs" | "outputs"> & {
    readonly inputs: readonly PayswapProfileField[];
    readonly outputs: readonly PayswapProfileField[];
  },
): PayswapProviderProfile =>
  Object.freeze({
    ...value,
    inputs: Object.freeze([...value.inputs]),
    outputs: Object.freeze([...value.outputs]),
  });

/** 目录 v1（规范表 = provider-admission「Catalogue v1」）。 */
export const PAYSWAP_PROVIDER_PROFILES: readonly PayswapProviderProfile[] = Object.freeze([
  profile({
    id: "payment-lookup-v1",
    operation: "payment_objects.read",
    objectKind: "collection",
    inputs: [field("paymentReference", "string")],
    outputs: [
      field("reference", "string", { mandatory: true }),
      field("status", "status", { mandatory: true }),
      field("amountMinor", "integer"),
      field("currency", "currency"),
      field("settledAt", "timestamp"),
    ],
    example: example(
      { paymentReference: "cs_test_example001" },
      {
        reference: "cs_test_example001",
        status: "settled",
        amountMinor: "2500",
        currency: "USD",
        settledAt: "2026-12-27T12:00:00.000Z",
      },
    ),
  }),
  profile({
    id: "hosted-collection-v1",
    operation: "collections.create",
    objectKind: "collection",
    inputs: [
      field("amountMinor", "integer", { material: true }),
      field("currency", "currency", { material: true }),
      field("payerContactRef", "string"),
    ],
    outputs: [
      field("reference", "string", { mandatory: true }),
      field("status", "status", { mandatory: true }),
      field("checkoutActionUrl", "httpsUrl", { mandatory: true }),
      field("expiresAt", "timestamp"),
    ],
    example: example(
      { amountMinor: "2500", currency: "USD", payerContactRef: "contact_example001" },
      {
        reference: "col_example001",
        status: "pending",
        checkoutActionUrl: "https://checkout.example.test/col_example001",
        expiresAt: "2026-12-27T12:30:00.000Z",
      },
    ),
  }),
  profile({
    id: "order-capture-v1",
    operation: "collections.confirm",
    objectKind: "collection",
    inputs: [field("paymentReference", "string", { material: true })],
    outputs: [
      field("reference", "string", { mandatory: true }),
      field("status", "status", { mandatory: true }),
      field("amountMinor", "integer"),
      field("currency", "currency"),
      field("settledAt", "timestamp"),
    ],
    example: example(
      { paymentReference: "5O190127TN364715T" },
      {
        reference: "5O190127TN364715T",
        status: "settled",
        amountMinor: "4000",
        currency: "USD",
        settledAt: "2026-12-30T12:00:00.000Z",
      },
    ),
  }),
  profile({
    id: "payment-refund-v1",
    operation: "refunds.create",
    objectKind: "refund",
    inputs: [
      field("paymentReference", "string", { material: true }),
      field("amountMinor", "integer", { material: true }),
      field("currency", "currency", { material: true }),
    ],
    outputs: [
      field("reference", "string", { mandatory: true }),
      field("status", "status", { mandatory: true }),
      field("amountMinor", "integer"),
      field("currency", "currency"),
      field("settledAt", "timestamp"),
    ],
    example: example(
      { paymentReference: "5O190127TN364715T", amountMinor: "800", currency: "USD" },
      {
        reference: "1JU08902781691411",
        status: "settled",
        amountMinor: "800",
        currency: "USD",
        settledAt: "2026-12-30T12:05:00.000Z",
      },
    ),
  }),
]);

/** 目录查询：只认全等的 profile id，不做前缀 / 版本推断。 */
export function resolvePayswapProviderProfile(profileId: unknown): PayswapProviderProfile | null {
  if (typeof profileId !== "string") return null;
  return PAYSWAP_PROVIDER_PROFILES.find((candidate) => candidate.id === profileId) ?? null;
}

export const PAYSWAP_PROFILE_REFUSAL_CODES = [
  "profile_unknown",
  "profile_operation_mismatch",
  "profile_field_unknown",
  "profile_field_mandatory",
  "profile_field_value_invalid",
] as const;
export type PayswapProfileRefusalCode = (typeof PAYSWAP_PROFILE_REFUSAL_CODES)[number];

export interface PayswapProfileIssue {
  readonly code: PayswapProfileRefusalCode;
  /** 字段路径，沿用定义的词表（`requestedOperations[2].inputFields[4]`）；字段极限面为字段名。 */
  readonly path: string;
  readonly detail: string;
}

/** 一条操作的编译选择：profile 描述符 + 输入字段（恒含物质字段）+ 按目录序的输出字段。 */
export interface PayswapProfileRequest {
  readonly operation: PayswapOperationId;
  readonly environment: "sandbox";
  readonly profile: PayswapProviderProfile;
  readonly inputFields: readonly string[];
  readonly outputFields: readonly string[];
}

export type PayswapProfileCompatibility =
  | { readonly kind: "compatible"; readonly requests: readonly PayswapProfileRequest[] }
  | { readonly kind: "incompatible"; readonly issues: readonly PayswapProfileIssue[] };

/** 相容性 issue 上限（定义自身的上限已把操作与字段数框住；此上限只为输出有界）。 */
const MAX_ISSUES = 64;

function addIssue(
  issues: PayswapProfileIssue[],
  code: PayswapProfileRefusalCode,
  path: string,
  detail: string,
): void {
  if (issues.length < MAX_ISSUES) issues.push({ code, path, detail });
}

/**
 * 把一份**已解析**的定义逐操作对到目录上。任何 issue 在场 = 整体不相容（不产出部分选择）。
 * 只判形状：publisher、version、评审状态都不是输入。
 */
export function checkPayswapDefinitionProfiles(
  definition: PayswapProviderDefinition,
): PayswapProfileCompatibility {
  const issues: PayswapProfileIssue[] = [];
  const requests: PayswapProfileRequest[] = [];
  definition.requestedOperations.forEach((request, index) => {
    const path = `requestedOperations[${index}]`;
    const profile = resolvePayswapProviderProfile(request.profile);
    if (profile === null) {
      addIssue(issues, "profile_unknown", `${path}.profile`, `no reviewed profile is named ${request.profile}`);
      return;
    }
    if (profile.operation !== request.operation) {
      addIssue(
        issues,
        "profile_operation_mismatch",
        `${path}.operation`,
        `profile ${profile.id} serves ${profile.operation}, not ${request.operation}`,
      );
      return;
    }
    const sides = [
      ["inputFields", request.inputFields, profile.inputs],
      ["outputFields", request.outputFields, profile.outputs],
    ] as const;
    for (const [side, listed, allowed] of sides) {
      listed.forEach((name, fieldIndex) => {
        if (!allowed.some((candidate) => candidate.name === name)) {
          addIssue(
            issues,
            "profile_field_unknown",
            `${path}.${side}[${fieldIndex}]`,
            `${name} is not a field of profile ${profile.id}`,
          );
        }
      });
    }
    for (const output of profile.outputs) {
      if (output.mandatory === true && !request.outputFields.includes(output.name)) {
        addIssue(
          issues,
          "profile_field_mandatory",
          `${path}.outputFields`,
          `${output.name} is mandatory for profile ${profile.id}`,
        );
      }
    }
    // 物质输入恒绑定：定义未列也不移除；其余输入按目录序取定义所列者。
    requests.push(
      Object.freeze({
        operation: request.operation,
        environment: "sandbox",
        profile,
        inputFields: Object.freeze(
          profile.inputs
            .filter((candidate) => candidate.material === true || request.inputFields.includes(candidate.name))
            .map((candidate) => candidate.name),
        ),
        outputFields: Object.freeze(
          profile.outputs
            .filter((candidate) => request.outputFields.includes(candidate.name))
            .map((candidate) => candidate.name),
        ),
      }),
    );
  });
  if (issues.length > 0) return { kind: "incompatible", issues: Object.freeze(issues) };
  return { kind: "compatible", requests: Object.freeze(requests) };
}

export type PayswapProfileFieldProjection =
  | { readonly kind: "projected"; readonly fields: Readonly<Record<string, string>> }
  | { readonly kind: "refused"; readonly issue: PayswapProfileIssue };

// 与 operation-contract.ts 的 payswapIsoTimestampSchema 同一规则（本模块零运行时依赖，故各持一份正则）。
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const INTEGER = /^(0|[1-9][0-9]{0,15})$/;
const CURRENCY = /^[A-Z]{3}$/;
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
const MAX_STRING = 256;
const MIN_URL = 12;
const MAX_URL = 2048;

/** https、无 userinfo、无非默认端口、host 非空；解析失败一律 false（永不抛）。 */
function isCleanHttpsUrl(value: string): boolean {
  if (value.length < MIN_URL || value.length > MAX_URL) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "" && url.host !== "";
}

/** 按种类取合规的字符串值；种类不合 = null（不修补、不转换）。 */
function valueOfKind(value: unknown, kind: PayswapProfileFieldKind): string | null {
  if (typeof value !== "string") return null;
  switch (kind) {
    case "string":
      return value.length >= 1 && value.length <= MAX_STRING && PRINTABLE_ASCII.test(value) ? value : null;
    case "integer":
      return INTEGER.test(value) ? value : null;
    case "currency":
      return CURRENCY.test(value) ? value : null;
    case "status":
      return (PAYSWAP_PROFILE_PAYMENT_STATUSES as readonly string[]).includes(value) ? value : null;
    case "httpsUrl":
      return isCleanHttpsUrl(value) ? value : null;
    case "timestamp":
      return ISO_UTC.test(value) ? value : null;
  }
}

/**
 * 字段极限：把一组值裁到所选字段并按种类校验。只产出所选字段（按目录序）；未选字段
 * 一律丢弃；所选字段不属该 profile = `profile_field_unknown`；必选输出未选 =
 * `profile_field_mandatory`；值在而种类不合 = `profile_field_value_invalid`。
 *
 * 缺席（2026-12-28 起成文）：可选字段缺席是诚实的结局（待定的支付没有结算时间，
 * 查无此单没有金额）—— **省略，绝不发明**。目录要求的字段必须到场：必选输出、
 * 宿主绑定的物质输入；它们缺席 = `profile_field_value_invalid`。
 */
export function projectPayswapProfileFields(input: {
  readonly profile: PayswapProviderProfile;
  readonly side: "inputs" | "outputs";
  readonly selectedFields: readonly string[];
  readonly values: Readonly<Record<string, unknown>>;
}): PayswapProfileFieldProjection {
  const fields = input.side === "inputs" ? input.profile.inputs : input.profile.outputs;
  const selected = new Set(input.selectedFields);
  for (const name of input.selectedFields) {
    if (!fields.some((candidate) => candidate.name === name)) {
      return {
        kind: "refused",
        issue: {
          code: "profile_field_unknown",
          path: name,
          detail: `${name} is not a field of profile ${input.profile.id}`,
        },
      };
    }
  }
  if (input.side === "outputs") {
    for (const field of fields) {
      if (field.mandatory === true && !selected.has(field.name)) {
        return {
          kind: "refused",
          issue: {
            code: "profile_field_mandatory",
            path: "outputFields",
            detail: `${field.name} is mandatory for profile ${input.profile.id}`,
          },
        };
      }
    }
  }
  const projected: Record<string, string> = {};
  for (const field of fields) {
    if (!selected.has(field.name)) continue;
    const raw = input.values[field.name];
    if (raw === undefined && field.mandatory !== true && field.material !== true) continue;
    const value = valueOfKind(raw, field.kind);
    if (value === null) {
      return {
        kind: "refused",
        issue: {
          code: "profile_field_value_invalid",
          path: field.name,
          detail: `${field.name} is missing or is not shaped as ${field.kind}`,
        },
      };
    }
    projected[field.name] = value;
  }
  return { kind: "projected", fields: Object.freeze(projected) };
}
