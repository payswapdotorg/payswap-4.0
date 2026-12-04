/**
 * PaySwap P8 wave A —— 统一工作区概览读缝（services 组合面；shared CONTRACT
 * 「P8 wave A」；roadmap register P8 kickoff priority (1)；ADR-P2-1 / doc 05 §5–§6
 * 只读法则原样）。
 *
 * 法则（normative）：
 * - **端口窄面（结构性无秘密）**：依赖恰 { listConnections, readOverview, now } ——
 *   无凭据端口、无 provider 端口；一切读路径复用账户服务（redaction-by-construction、
 *   auth-failed 类别短路、连接状态机写纪律都留在账户服务内，本面零重建）。
 * - **无 ID 聚合模式**：rows = 全部连接（host 顺序）；仅 connected 触发 readOverview
 *   —— expired/revoked 是状态行（永不触达非 connected 凭据）。
 * - **显式 ID 模式**：逐 listed id 顺序调 readOverview（行序 = listed 顺序；
 *   unknown_connection 原样透传为 refused 行 —— connectionId 用请求侧 id）。
 * - **行隔离**：一行失败（端口 throw → failed 行，错误文本永不上 wire）永不影响
 *   其他行；auth-failed 类别短路只在单连接内部，原样保留在 detail 行 data 里。
 * - **能力恰一**：evidence → {kind:"evidence"}、capabilityRefusal →
 *   {kind:"capability-gap", code}；双缺席 = 装配缺陷 → failed 行
 *   workspace_overview_capability_absent（永不伪造能力面）。
 * - **数据原样透传 + 无综合**：detail 行 data 逐字复制；wire 恰
 *   {schemaVersion, generatedAt, rows}。
 * - **装配 = 校验**：输出过 payswapWorkspaceOverviewSchema.parse（畸形即 typed
 *   抛错，不产半成品）；generatedAt 来自注入 now。
 * - 边界原样：只读 —— 零 provider 写、零执行/授权面（§10 不变）。
 */

import {
  payswapWorkspaceOverviewSchema,
  PAYSWAP_WORKSPACE_OVERVIEW_SCHEMA_VERSION,
  type PayswapAccountOverviewDetail,
  type PayswapConnectionStatusProjection,
  type PayswapWorkspaceOverviewRow,
  type PayswapWorkspaceOverviewWire,
} from "@zcode/shared/payswap";

export interface PayswapWorkspaceOverviewDependencies {
  /** 连接状态投影读取半（真实装配 = 账户服务 listConnections 的绑定半）。 */
  readonly listConnections: () => Promise<readonly PayswapConnectionStatusProjection[]>;
  /** 单连接概览读取半（真实装配 = 账户服务 getOverviewData 的绑定半）。 */
  readonly readOverview: (connectionId: string) => Promise<PayswapAccountOverviewDetail>;
  /** ISO 时间源（wire 的 generatedAt）。 */
  readonly now: () => string;
}

export interface PayswapWorkspaceOverview {
  /** 统一概览：无 ID = 聚合全部连接；显式 ID = 逐一透传（行序 = listed 顺序）。 */
  readonly overview: (input: { readonly connectionIds?: readonly string[] }) => Promise<PayswapWorkspaceOverviewWire>;
}

export function createPayswapWorkspaceOverview(
  dependencies: PayswapWorkspaceOverviewDependencies,
): PayswapWorkspaceOverview {
  const failedRow = (
    connectionId: string,
    code: "workspace_overview_row_failed" | "workspace_overview_capability_absent",
    message: string,
  ): PayswapWorkspaceOverviewRow => ({
    outcome: "failed",
    connectionId,
    code,
    message,
  });

  const rowFailedMessage =
    "the connection overview read failed fail-closed (error text is never placed on the wire)";

  const mapOutcome = (
    requestedId: string,
    detail: PayswapAccountOverviewDetail,
  ): PayswapWorkspaceOverviewRow => {
    if (detail.kind === "detail") {
      const capability =
        detail.evidence !== undefined
          ? ({ kind: "evidence" } as const)
          : detail.capabilityRefusal !== undefined
            ? ({ kind: "capability-gap", code: detail.capabilityRefusal.code } as const)
            : undefined;
      if (capability === undefined) {
        // 能力恰一法则被上游违反 = 装配缺陷 → fail-closed 行（永不伪造能力面）。
        return failedRow(
          requestedId,
          "workspace_overview_capability_absent",
          "the connection overview carried neither capability evidence nor a typed capability gap (assembly defect; fail-closed)",
        );
      }
      return { outcome: "detail", connection: detail.connection, capability, data: detail.data };
    }
    if (detail.kind === "expired" || detail.kind === "revoked") {
      // 状态行（doc 05 §5 原样 —— revoked 永不携带 stale connected）。
      return { outcome: detail.kind, connection: detail.connection };
    }
    // refused —— 账户服务 typed refusal 逐字透传（载荷不带投影，connectionId 用请求侧 id）。
    return { outcome: "refused", connectionId: requestedId, refusal: detail.refusal };
  };

  return {
    overview: async (input): Promise<PayswapWorkspaceOverviewWire> => {
      const rows: PayswapWorkspaceOverviewRow[] = [];
      if (input.connectionIds === undefined) {
        // 无 ID 聚合模式：全部连接（host 顺序）；仅 connected 触发读。
        const connections = await dependencies.listConnections();
        for (const connection of connections) {
          if (connection.status !== "connected") {
            rows.push({ outcome: connection.status, connection });
            continue;
          }
          try {
            rows.push(
              mapOutcome(connection.connectionId, await dependencies.readOverview(connection.connectionId)),
            );
          } catch {
            rows.push(failedRow(connection.connectionId, "workspace_overview_row_failed", rowFailedMessage));
          }
        }
      } else {
        // 显式 ID 模式：逐 listed id 顺序读（状态机归账户服务；行序 = listed 顺序）。
        for (const connectionId of input.connectionIds) {
          try {
            rows.push(mapOutcome(connectionId, await dependencies.readOverview(connectionId)));
          } catch {
            rows.push(failedRow(connectionId, "workspace_overview_row_failed", rowFailedMessage));
          }
        }
      }
      // 装配 = 校验：wire 面畸形即 typed 抛错，不产半成品。
      return payswapWorkspaceOverviewSchema.parse({
        schemaVersion: PAYSWAP_WORKSPACE_OVERVIEW_SCHEMA_VERSION,
        generatedAt: dependencies.now(),
        rows,
      });
    },
  };
}
