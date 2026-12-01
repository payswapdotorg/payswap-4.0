/**
 * PaySwap P5 wave G —— 接收方证据注册表（shared CONTRACT「P5 wave F」法则 C 的
 * wave G 交付：desktop main 的进程内不可变注册表 + 生产 resolver 的读取半）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **证据三元组在場才成记录**（parties.ts 法则 2 —— 用户/模型声明单独在场不可成
 *    记录）：声明恰是 `payswapVerifiedRecipientEvidenceSchema` 的 strict 校验 ——
 *    违例 typed `refused{reason:"schema"}`，零副作用。
 * 2. **不可变 + 不可再声明**：同 recipientId 的再声明 = typed
 *    `refused{reason:"already_declared"}`（与 intent/capability 注册表同纪律；
 *    记录的内容修订是新证据 = 新注册表生命周期，P8 的注册面所有）。
 * 3. **读取半 = 记录或 null**：`resolve(recipientId)` 对未知 id 答 null —— 缺席
 *    由编译器（intent_recipient_unverified）/ 引擎（evidence-unavailable）裁决，
 *    本模块永不编造、永不复制裁决。新鲜度裁决住编译器（verifiedAt +
 *    freshnessBoundMs vs now）—— 注册表不复制时钟逻辑。
 * 4. **无权威外溢**：不触 provider、不签名、不授权、不写账；frozen views 只读。
 * 5. **生产接半**：`createPayswapProductionIntentResolvers` 的 `recipientRegistry`
 *    依赖（P5 wave G 起）—— 生产 resolver 的 `resolveRecipientEvidence` 从本表
 *    现取。注册/修订的用户面（Settings → recipients）是 P8 的交付；在它落地前
 *    生产表由 host API 面（本构造）填充 —— 桌面冷启动为空表 = 诚实的编译拒绝。
 * 6. **IO 全注入**：无时钟、无随机、无 IO —— 纯内存确定性可测。
 */

import {
  payswapVerifiedRecipientEvidenceSchema,
  type PayswapVerifiedRecipientEvidence,
} from "@zcode/shared/payswap";

/** 声明结局：declared（不可变入表）或 typed 拒绝（schema / already_declared）。 */
export type PayswapRecipientDeclarationOutcome =
  | { readonly kind: "declared"; readonly recipientId: string }
  | {
      readonly kind: "refused";
      readonly reason: "schema" | "already_declared";
      readonly message: string;
    };

export interface PayswapVerifiedRecipientEvidenceRegistry {
  /**
   * 声明一条已验证接收方证据（schema 校验 + 不可变性入表）。typed 拒绝不抛出
   * （业务答 —— 调用方面可投影）。
   */
  declare(evidence: PayswapVerifiedRecipientEvidence): PayswapRecipientDeclarationOutcome;
  /** 读取半：记录或 null（未知 id = null —— 缺席是编译器/引擎的裁决输入）。 */
  resolve(recipientId: string): PayswapVerifiedRecipientEvidence | null;
  /** 已声明 recipientId 清单（frozen —— 审计/管理显示面）。 */
  listRecipientIds(): readonly string[];
}

/**
 * 创建进程内不可变接收方证据注册表（desktop main 单写者 —— D3 纪律；冷启动为
 * 空表 = 编译面诚实的 recipient 拒绝，绝不伪造证据）。
 */
export function createPayswapRecipientEvidenceRegistry(): PayswapVerifiedRecipientEvidenceRegistry {
  const entries = new Map<string, PayswapVerifiedRecipientEvidence>();
  return {
    declare(evidence) {
      const parsed = payswapVerifiedRecipientEvidenceSchema.safeParse(evidence);
      if (!parsed.success) {
        return {
          kind: "refused",
          reason: "schema",
          message:
            "The recipient evidence does not satisfy the verified-recipient schema (the evidence triple is required — claims alone never become a record).",
        };
      }
      const valid = parsed.data;
      if (entries.has(valid.recipientId)) {
        return {
          kind: "refused",
          reason: "already_declared",
          message: `The recipient '${valid.recipientId}' is already declared in this registry; declarations are immutable.`,
        };
      }
      entries.set(valid.recipientId, Object.freeze(valid));
      return { kind: "declared", recipientId: valid.recipientId };
    },
    resolve(recipientId) {
      return entries.get(recipientId) ?? null;
    },
    listRecipientIds() {
      return Object.freeze([...entries.keys()]);
    },
  };
}
