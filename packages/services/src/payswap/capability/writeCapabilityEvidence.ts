/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据（provider 无关的纯派生半；shared CONTRACT
 * 「P8 wave J —— 写能力证据（GAP-1；词汇表不二开）」的实现）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **纯确定性**：本模块无 IO、无凭据、无 runtime —— 从 provider 证据模块产出的
 *    typed 证据推导写操作条目（`PayswapOperationCapability`），骑**既有** capability
 *    record schema 与既有状态闭集（不二开词汇）。证据形状是 strict schema：
 *    证据只能由 provider 证据模块产出，extra 键 / 闭集外状态 = 伪造或漂移，拒绝。
 * 2. **派生只来自可信 provider 证据**：操作状态来自证据里的逐操作读回结论（账户
 *    配置）与凭据类别（凭据权限）；**证据无条目 = 该能力未知/未证** —— 证据里
 *    没有的写操作永不产条目（绝不猜 enabled）。本模块没有任何固定能力表：
 *    「哪个读回面管哪个操作」的词汇映射住各 provider 的证据模块（它映射的是
 *    provider 自己读回的名字，不是猜测的能力）。
 * 3. **保守序**：凭据受限（写权限未证/被拒）与操作状态冲突时低值胜（与 wave 1
 *    注册表同一纪律 —— optimistic defaults 禁令）。
 * 4. **结算腿的每个约束维度都有同类结构化 restriction**（P5 资格引擎
 *    `eligibility_constraint_unevidenced` 法则的对偶）：`currency` / `purpose` /
 *    `recipientKind`。
 *    - `currency`：allow = 账户读回的默认币种**经**已核验 ISO-4217 指数表
 *      （`money-units.ts` —— 写 adapter 金额换算的同一张表）表达：表内 → 恰该
 *      币种；表外 → 空 allow（无可证币种 = 一律拒绝；绝不默认指数、绝不把整张表
 *      并入 allow —— 那不是该账户的 provider 证据）。无币种面时**不产可放行条目**
 *      （结算腿恒查询币种 —— 一个永远无法回答结算腿的 enabled 是空洞声明）。
 *    - `purpose` / `recipientKind`：**host 政策事实，不是 provider 读回**（TL handoff
 *      §5 Worker 1）—— 闭集 purpose 码 / `verified-recipient`；note 如实标注
 *      「host policy」，绝不冒充 provider 证据。
 * 5. **两法可同过也可同拒**（不变量 I23/I24）：可放行条目只携带两个引擎都能求值
 *    的限制类别；拒绝型条目把边界（`entitlement`）置于限制首位 —— 写门答
 *    `capability_restriction_not_evaluated`、引擎答 ineligible，谁都不放行对方拒绝
 *    的记录。`country` / `feeCap` / `other` 不进写条目：生产写面的 host 上下文不
 *    供给账户国与费用报价，携带它们只会制造无法求值的拒绝而掩盖真实边界
 *    （账户国家只进 currency 的 note）。
 * 6. **无权威外溢**：不铸造 grant、不路由、不触 provider、不写 ledger —— 只读证据面。
 */

import { z } from "zod";
import {
  PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS,
  PAYSWAP_PURPOSE_CODES,
  PAYSWAP_WRITE_OPERATIONS,
} from "@zcode/shared/payswap";
import type {
  PayswapCapabilityOperationStatus,
  PayswapCapabilityRestriction,
  PayswapOperationCapability,
} from "./capabilityTypes.js";

// ---------------------------------------------------------------------------
// 证据形状（strict）
// ---------------------------------------------------------------------------

/**
 * 凭据类别（provider 事实 —— 已记载键前缀 / provider 的 typed 权限错误）。
 * - `unrestricted`：已记载对全部 API 资源拥有权限的凭据；
 * - `restricted`：写权限**未证**（`unevidenced` —— 无任何只读面能证明该凭据的写
 *   权限）或**被 provider 拒绝**（`denied` —— typed 错误表命中）。受限凭据不携带
 *   「哪些资源够权限」的清单 —— 那正是读不到的东西。
 */
export const payswapWriteCredentialEvidenceSchema = z.discriminatedUnion("class", [
  z.object({ class: z.literal("unrestricted") }).strict(),
  z
    .object({
      class: z.literal("restricted"),
      writeAccess: z.enum(["unevidenced", "denied"]),
      /** 操作员可读、零凭据材料 —— 边界理由（指名 typed 错误表行或读不到的面）。 */
      note: z.string().min(1),
    })
    .strict(),
  /** J-FIX-2 PayPal 波：client-credentials 对无 secret/restricted 分类学 —— 类别
   *  诚实 unknown（操作级权威由 scope 映射承载；推导对 unknown 不做保守下压）。 */
  z.object({ class: z.literal("unknown") }).strict(),
]);
export type PayswapWriteCredentialEvidence = z.infer<typeof payswapWriteCredentialEvidenceSchema>;

/** 逐操作读回结论：`restricted` 必携理由（指名读回面）；没有 `unknown` —— unknown 是「无条目」。
 *  J-FIX-2 PayPal 波：`currencyAllow` = **逐条目币种证据**（provider 已记载面派生的
 *  ISO-4217 大写币种表 —— 如 PayPal balances 面的币种列表）。多币种 provider 无单值
 *  default_currency；币种权威随条目走（derivation 用它构建 currency restriction ——
 *  覆盖 defaultCurrency 单值路径）。缺席 = 币种证据不在本条目（defaultCurrency 承载）。 */
export const payswapWriteOperationEvidenceSchema = z
  .object({
    operation: z.enum(PAYSWAP_WRITE_OPERATIONS),
    status: z.enum(["enabled", "pending", "restricted"]),
    reason: z.string().min(1).optional(),
    currencyAllow: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1).optional(),
  })
  .strict()
  .superRefine((operation, ctx) => {
    if (operation.status === "restricted" && operation.reason === undefined) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "a restricted operation must carry its reason" });
    }
    // J-FIX-2：非 restricted 条目可带**已记载事实引注**（如 refunds.create 的
    // provider API 支持文档 —— 无账户级旗的操作其账户级支持就是文档面）；
    // reason 永远是 provider 事实/文档引注，不是模型可写的自由文本。
  });
export type PayswapWriteOperationEvidence = z.infer<typeof payswapWriteOperationEvidenceSchema>;

/** 写能力证据（provider 证据模块 → 注册表推导的唯一输入面）。 */
export const payswapWriteCapabilityEvidenceSchema = z
  .object({
    providerId: z.string().min(1),
    /**
     * provider 读回的账户标识（非秘密证据摘要，如 `acct_*`）；null = 本次读回未取得
     * （如凭据权限被拒时账户面不可读）—— 绝不以占位串冒充账户身份。
     */
    providerAccountId: z.string().min(1).nullable(),
    credential: payswapWriteCredentialEvidenceSchema,
    /** 账户默认/结算币种（ISO-4217 大写；null = 该面缺席）。 */
    defaultCurrency: z.string().regex(/^[A-Z]{3}$/).nullable(),
    /** 账户国家（ISO 3166-1 alpha-2 大写；null = 缺席）。只进 note。 */
    country: z.string().regex(/^[A-Z]{2}$/).nullable(),
    /** 逐操作读回结论 —— 不在表内的写操作 = 无面 = unknown（绝不产条目）。 */
    operations: z.array(payswapWriteOperationEvidenceSchema),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    const seen = new Set<string>();
    for (const [index, operation] of evidence.operations.entries()) {
      if (seen.has(operation.operation)) {
        ctx.addIssue({ code: "custom", path: ["operations", index], message: "duplicate operation evidence" });
      }
      seen.add(operation.operation);
    }
  });
export type PayswapWriteCapabilityEvidence = z.infer<typeof payswapWriteCapabilityEvidenceSchema>;

// ---------------------------------------------------------------------------
// 推导（纯函数）
// ---------------------------------------------------------------------------

const RESTRICTED: PayswapCapabilityOperationStatus = "restricted";

const CONSERVATIVE_ORDER: Readonly<Record<PayswapCapabilityOperationStatus, number>> = {
  unavailable: 0,
  restricted: 1,
  pending: 2,
  available: 3,
  enabled: 4,
};

function conservativeMin(
  a: PayswapCapabilityOperationStatus,
  b: PayswapCapabilityOperationStatus,
): PayswapCapabilityOperationStatus {
  return CONSERVATIVE_ORDER[a] <= CONSERVATIVE_ORDER[b] ? a : b;
}

/** host 政策的接收方类别值域 —— 与资格引擎 `recipientKind` 约束同一值域。 */
const HOST_POLICY_RECIPIENT_KIND = "verified-recipient";

function currencyRestriction(evidence: PayswapWriteCapabilityEvidence): PayswapCapabilityRestriction {
  const currency = evidence.defaultCurrency as string;
  const account = evidence.country === null ? "" : ` of the account country ${evidence.country}`;
  return Object.hasOwn(PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS, currency)
    ? {
        kind: "currency",
        allow: [currency],
        note:
          `account default currency ${currency}${account} (provider read-back) — the only settlement currency the ` +
          "read-back evidences; expressed through the host's verified ISO-4217 minor-unit table (money-units.ts)",
      }
    : {
        kind: "currency",
        allow: [],
        note:
          `account default currency ${currency}${account} (provider read-back) is outside the host's verified ` +
          "ISO-4217 minor-unit table (money-units.ts) — no currency can be evidenced for this account",
      };
}

const PURPOSE_RESTRICTION: PayswapCapabilityRestriction = {
  kind: "purpose",
  allow: [...PAYSWAP_PURPOSE_CODES],
  note: "host policy (not a provider read-back): the closed purpose-code set; evaluated against the host-resolved intent purpose",
};

const RECIPIENT_KIND_RESTRICTION: PayswapCapabilityRestriction = {
  kind: "recipientKind",
  allow: [HOST_POLICY_RECIPIENT_KIND],
  note: "host policy (not a provider read-back): only a host-verified recipient is a verified-recipient",
};

/**
 * 从写能力证据推导写操作条目（纯函数）。
 * - 证据里没有的写操作 → 无条目（unknown）；
 * - 可放行/等待的结论需要币种面（结算腿恒查询币种），否则不产条目；
 * - 拒绝型条目恒在（理由可见）；凭据受限 → 每条目保守降为 restricted，凭据边界
 *   置于限制首位。
 */
export function derivePayswapWriteOperationCapabilities(
  evidence: PayswapWriteCapabilityEvidence,
): PayswapOperationCapability[] {
  const credential = evidence.credential;
  const entries: PayswapOperationCapability[] = [];
  for (const operation of evidence.operations) {
    const restrictedByOperation = operation.status === RESTRICTED;
    // J-FIX-2 PayPal 波：条目级 currencyAllow（多币种 provider 的币种证据随条目走）
    // 在场时豁免 defaultCurrency 单值 skip —— 币种权威由条目承载，engine 的
    // currency 约束照常有同类 restriction 可裁决。
    const entryCurrencyAllow = operation.currencyAllow;
    if (!restrictedByOperation && evidence.defaultCurrency === null && entryCurrencyAllow === undefined) continue;
    const restrictions: PayswapCapabilityRestriction[] = [];
    if (credential.class === "restricted") {
      restrictions.push({ kind: "entitlement", note: credential.note });
    }
    if (restrictedByOperation) {
      restrictions.push({
        kind: "entitlement",
        note: operation.reason ?? `provider read-back restricts '${operation.operation}'`,
      });
    }
    if (entryCurrencyAllow !== undefined) {
      // 条目级币种证据（已记载面派生）—— 覆盖 defaultCurrency 单值路径。
      restrictions.push({ kind: "currency", allow: [...entryCurrencyAllow] });
    } else if (evidence.defaultCurrency !== null) {
      restrictions.push(currencyRestriction(evidence));
    }
    restrictions.push(PURPOSE_RESTRICTION, RECIPIENT_KIND_RESTRICTION);
    entries.push({
      operation: operation.operation,
      status: credential.class === "restricted" ? conservativeMin(operation.status, RESTRICTED) : operation.status,
      restrictions,
    });
  }
  return entries;
}
