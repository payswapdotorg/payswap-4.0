/**
 * PaySwap P8 wave A —— 统一工作区概览读缝的版本化闭契约 wire 形状（shared
 * CONTRACT「P8 wave A」；roadmap register P8 kickoff priority (1)；v1）。
 *
 * 法则（normative）：
 * - 行闭集 {detail, expired, revoked, refused, failed}；refused 行的 refusal 是
 *   账户服务 typed refusal 的逐字透传（payswapAccountRefusalSchema 原样 —— 跨进程
 *   值共用同一校验法则）；failed 是组合面自身的 fail-closed 词表，恰两码。
 * - detail 行 capability 恰一（摘要判别式 —— 证据内部结构永不重上 wire）；data =
 *   账户服务四类别结果记录（payswapReadonlyCategoryResultSchemas 逐类别校验 ——
 *   strict + redaction-by-construction 继承；unavailable/refused 永不塌缩成空/零）。
 * - 根恰 {schemaVersion, generatedAt, rows}；无跨连接合计/换算/合并 —— 行是唯一
 *   投影单元（无综合法则）。
 */

import { z } from "zod";
import {
  payswapAccountRefusalSchema,
  payswapConnectionStatusProjectionSchema,
} from "./account-connection.js";
import { payswapReadonlyCategoryResultSchemas } from "./account-data.js";
import { payswapIsoDateTimeSchema } from "./parties.js";

/**
 * 渲染层直入口（P8 wave A3）：本模块的法则闭包 Node-free（zod + 纯法则模块），经
 * `@zcode/shared/payswap-workspace-overview` 子路径被浏览器页面直接打包 —— 工作区面板在
 * 最后一跳以**同一份** strict 法则校验工具回答后才渲染（永不复制法则）。桶入口
 * `@zcode/shared/payswap` 含 Node 模块（bridge/client/crypto），页面不可打包。
 */
export {
  payswapConnectionStatusProjectionSchema,
  type PayswapConnectionStatusProjection,
} from "./account-connection.js";

export const PAYSWAP_WORKSPACE_OVERVIEW_SCHEMA_VERSION = 1;

/** 组合面自身的 fail-closed 行词表（恰两码 —— refused 行透传账户服务词表，不在此列）。 */
export const PAYSWAP_WORKSPACE_ROW_FAILED_CODES = [
  "workspace_overview_row_failed",
  "workspace_overview_capability_absent",
] as const;
export type PayswapWorkspaceRowFailedCode = (typeof PAYSWAP_WORKSPACE_ROW_FAILED_CODES)[number];

/** capability 摘要判别式（恰一 —— evidence | capability-gap；内部结构永不重上 wire）。 */
const payswapWorkspaceCapabilitySummarySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("evidence") }).strict(),
  z
    .object({
      kind: z.literal("capability-gap"),
      code: z.literal("capability_evidence_not_exposed"),
    })
    .strict(),
]);

const payswapWorkspaceDetailRowSchema = z
  .object({
    outcome: z.literal("detail"),
    connection: payswapConnectionStatusProjectionSchema,
    capability: payswapWorkspaceCapabilitySummarySchema,
    data: z
      .object({
        balance: payswapReadonlyCategoryResultSchemas.balance,
        payment_objects: payswapReadonlyCategoryResultSchemas.payment_objects,
        customers: payswapReadonlyCategoryResultSchemas.customers,
        disputes: payswapReadonlyCategoryResultSchemas.disputes,
      })
      .strict(),
  })
  .strict();

const payswapWorkspaceExpiredRowSchema = z
  .object({
    outcome: z.literal("expired"),
    connection: payswapConnectionStatusProjectionSchema,
  })
  .strict();

const payswapWorkspaceRevokedRowSchema = z
  .object({
    outcome: z.literal("revoked"),
    connection: payswapConnectionStatusProjectionSchema,
  })
  .strict();

const payswapWorkspaceRefusedRowSchema = z
  .object({
    outcome: z.literal("refused"),
    connectionId: z.string().min(1),
    refusal: payswapAccountRefusalSchema,
  })
  .strict();

const payswapWorkspaceFailedRowSchema = z
  .object({
    outcome: z.literal("failed"),
    connectionId: z.string().min(1),
    code: z.enum(PAYSWAP_WORKSPACE_ROW_FAILED_CODES),
    message: z.string().min(1),
  })
  .strict();

export const payswapWorkspaceOverviewRowSchema = z.discriminatedUnion("outcome", [
  payswapWorkspaceDetailRowSchema,
  payswapWorkspaceExpiredRowSchema,
  payswapWorkspaceRevokedRowSchema,
  payswapWorkspaceRefusedRowSchema,
  payswapWorkspaceFailedRowSchema,
]);
export type PayswapWorkspaceOverviewRow = z.infer<typeof payswapWorkspaceOverviewRowSchema>;

/** 统一工作区概览 wire（v1 —— 根恰三键；无综合法则原样）。 */
export const payswapWorkspaceOverviewSchema = z
  .object({
    schemaVersion: z.literal(PAYSWAP_WORKSPACE_OVERVIEW_SCHEMA_VERSION),
    generatedAt: payswapIsoDateTimeSchema,
    rows: z.array(payswapWorkspaceOverviewRowSchema).max(128),
  })
  .strict();
export type PayswapWorkspaceOverviewWire = z.infer<typeof payswapWorkspaceOverviewSchema>;

// ---------------------------------------------------------------------------
// P8 wave A2 —— 请求侧输入法则（shared CONTRACT「P8 wave A2」输入法则；broker op params
// 与 reader 桥请求共用同一 schema —— 永不复制）
// ---------------------------------------------------------------------------

/**
 * 工作区概览显式 ID 清单上限：每个 listed id 恰产一行，故必 ≤ wire 行上限（128）。取 32
 * —— 逐连接顺序读（每连接 = 验证读 + 四类别读）下 32 已远超真实连接规模，同时把单次
 * 请求的 provider 读次数钉在有界上界。
 */
export const PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_CONNECTIONS = 32;

/**
 * 显式 ID 清单法则：非空清单（缺席 = 聚合模式；空清单既非聚合也非显式 → 拒）、每项
 * 非空字符串、长度 ≤ 上限、**无重复**（行与 listed id 1:1 —— 重复是歧义输入，拒绝而
 * 非静默去重）。
 */
export const payswapWorkspaceConnectionIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_CONNECTIONS)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "connectionIds must not contain duplicates",
  });
