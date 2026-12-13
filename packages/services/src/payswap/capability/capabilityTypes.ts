/**
 * PaySwap P4 wave 1 —— 能力记录的共享词汇与形状（capabilityRegistry 与 P8 wave J
 * GAP-1 的写能力证据模块共用的**无依赖**底座；二者的依赖方向都指向本模块 ——
 * 永不互相 import，架构无环）。
 */

import { z } from "zod";

export const PAYSWAP_CAPABILITY_OPERATION_STATUSES = [
  "enabled",
  "available",
  "pending",
  "restricted",
  "unavailable",
] as const;
export type PayswapCapabilityOperationStatus = (typeof PAYSWAP_CAPABILITY_OPERATION_STATUSES)[number];

export const PAYSWAP_CAPABILITY_RESTRICTION_KINDS = [
  "country",
  "currency",
  "method",
  "chain",
  "token",
  "wallet",
  "destination",
  "contractOperation",
  "feeCap",
  "finality",
  "amount",
  "product",
  "entitlement",
  "purpose",
  "recipientKind",
  "rate-limit",
  "other",
] as const;
export type PayswapCapabilityRestrictionKind = (typeof PAYSWAP_CAPABILITY_RESTRICTION_KINDS)[number];

export const payswapCapabilityRestrictionSchema = z
  .object({
    kind: z.enum(PAYSWAP_CAPABILITY_RESTRICTION_KINDS),
    note: z.string().min(1).optional(),
    allow: z.array(z.string().min(1)).optional(),
    deny: z.array(z.string().min(1)).optional(),
    min: z.string().regex(/^-?\d+$/).optional(),
    max: z.string().regex(/^-?\d+$/).optional(),
  })
  .strict();
export type PayswapCapabilityRestriction = z.infer<typeof payswapCapabilityRestrictionSchema>;

export const payswapOperationCapabilitySchema = z
  .object({
    operation: z.string().min(1),
    status: z.enum(PAYSWAP_CAPABILITY_OPERATION_STATUSES),
    restrictions: z.array(payswapCapabilityRestrictionSchema),
  })
  .strict();
export type PayswapOperationCapability = z.infer<typeof payswapOperationCapabilitySchema>;
