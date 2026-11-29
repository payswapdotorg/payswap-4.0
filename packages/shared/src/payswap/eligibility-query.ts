/**
 * PaySwap eligibility 查询形状（shared 单一事实源；P5 wave A 自 services
 * eligibilityEngine.ts 迁入 —— `compile_intent` 响应携带派生 query，wire 面
 * 需要本类型；迁移纪律与 eligibility-answer.ts（P4 wave 4 PR(b)）同款：
 * services re-export 保持 wave-2 导出面不变，成员/schema 永不复制）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **约束维度的值面纪律**：自由字符串（链专属词汇不发明，canonical 形由
 *    证据/adapter 切片承载）；`feeCap` = gas/fee 上限的最小单位非负整数
 *    字符串（BigInt 安全，与 amount 同形 —— 共用 min/max 界限裁决）。
 * 2. **network 不另立维度**（canonical chain id 即网络身份）—— TL 决定，
 *    见 shared CONTRACT「P4 wave 6」。
 * 3. 求值法则（unevidenced 拒绝、deny/allow 同名 restriction、新鲜度）住
 *    services eligibilityEngine.ts —— 本文件只是查询形状，永不复制裁决逻辑。
 * 4. `.strict()`：未知键拒绝（§6.1(4) 同款纪律）。
 */

import { z } from "zod";

export const payswapEligibilityConstraintsSchema = z
  .object({
    country: z.string().min(1).optional(),
    currency: z.string().min(1).optional(),
    amount: z.string().regex(/^-?\d+$/).optional(),
    method: z.string().min(1).optional(),
    recipientKind: z.string().min(1).optional(),
    purpose: z.string().min(1).optional(),
    product: z.string().min(1).optional(),
    entitlement: z.string().min(1).optional(),
    chain: z.string().min(1).optional(),
    // P4 wave 6：验收点名的区块链约束尾部。token/wallet/destination/contractOperation/
    // finality 的值面与兄弟维度同纪律（自由字符串 —— 链专属词汇不发明，canonical
    // 形由证据/adapter 切片承载）；feeCap = gas/fee 上限的最小单位非负整数字符串
    //（BigInt 安全，与 amount 同形 —— 共用 min/max 界限裁决）。network 不另立维度
    //（canonical chain id 即网络身份）—— TL 决定，见 shared CONTRACT「P4 wave 6」。
    token: z.string().min(1).optional(),
    wallet: z.string().min(1).optional(),
    destination: z.string().min(1).optional(),
    contractOperation: z.string().min(1).optional(),
    feeCap: z.string().regex(/^\d+$/).optional(),
    finality: z.string().min(1).optional(),
  })
  .strict();
export type PayswapEligibilityConstraints = z.infer<typeof payswapEligibilityConstraintsSchema>;

export const payswapEligibilityQuerySchema = z
  .object({
    operation: z.string().min(1),
    connectionId: z.string().min(1),
    constraints: payswapEligibilityConstraintsSchema,
  })
  .strict();
export type PayswapEligibilityQuery = z.infer<typeof payswapEligibilityQuerySchema>;
