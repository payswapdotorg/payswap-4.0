/**
 * PaySwap P8 wave I-b —— 受保护数据失效通道（host 半；shared CONTRACT「P8 wave I-b」
 * 「受保护数据失效通道」clause + 「P8 wave H」门状态迁移权威）。
 *
 * 法则（normative）：
 * - **任何向 opted-out / revoked 的迁移必须立即触发 host 失效广播**（desktop main →
 *   渲染层既有事件通道，typed 事件）；**已渲染视图的清除不等待用户刷新**；本地面板
 *   opt-out 动作同效（动作本身即刻清除）。
 * - **失效通道永不自动触发读**（C6 手动读法则原样）：本通道只做失效（广播 + PaySwap
 *   表面的已渲染数据清除），永不调用任何读取面。
 * - **后续读经门拒绝**（三码原词透传 —— 门裁决住 durable resolveProtectedDataState /
 *   wave I-a 投影面，本通道不重复裁决）。
 * - **状态迁移 = host 面**（P8-H「语义权威在 host」原样）：连接状态/凭据权威仍在
 *   账户服务；本通道是 host 显式迁移的执行面（桌面拓扑的生产调用方 = 操作员动作 /
 *   凭据撤销 host 决策 —— 永不是模型输入）。
 * - 面板侧渲染层消费（current-view controller 清除 / 无数据租约重占）= wave I panel
 *   切片（Worker 3）—— 本模块只供 typed 事件形状常量（两端单一事实源）。
 */

/** 渲染层失效事件的 typed 方法名（desktop main → 渲染层既有事件通道）。 */
export const PAYSWAP_PROTECTED_DATA_INVALIDATION_EVENT = "payswap/protected-data-invalidated";

/** 失效事件形状（键与时刻 —— 秘密与未脱敏载荷永不入事件，P8-H 秘密纪律原样）。 */
export interface PayswapProtectedDataInvalidationEvent {
  readonly kind: typeof PAYSWAP_PROTECTED_DATA_INVALIDATION_EVENT;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly transition: "opted-out" | "revoked";
  readonly at: string;
}

export interface PayswapProtectedDataInvalidationChannelOptions {
  /** durable 门状态迁移权威（P8-H store 面 —— recordProtectedDataTransition）。 */
  recordProtectedDataTransition: (input: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly transition: "opted-in" | "opted-out" | "revoked";
    readonly at: string;
    readonly reason: string;
  }) => { readonly status: string; readonly record?: unknown };
  /**
   * 已渲染数据失效半（host 装配注入 —— D12.7 失效接线点：清除 PaySwap 面的已渲染
   * 数据并以无数据租约重占）。幂等：无在册 PaySwap 面 = no-op。
   */
  invalidateRenderedSurfaces: (input: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly transition: "opted-out" | "revoked";
  }) => void | Promise<void>;
  /** typed 失效广播（渲染层既有事件通道 —— webContents.send-all 装配注入）。 */
  broadcast: (event: PayswapProtectedDataInvalidationEvent) => void;
  /** 宿主时钟（迁移行的 at —— 法则输出零时钟）。 */
  now: () => string;
}

export interface PayswapProtectedDataInvalidationChannel {
  /**
   * host 显式门状态迁移 + 失效联动。opted-out / revoked 迁移 → **立即**失效
   * （先失效已渲染面、再广播 —— 渲染层清除不等广播到达序）；opted-in 迁移照记
   * 不失效（开启不是失效）。
   * 幂等性：durable 迁移行 append-only（重复迁移 = 新审计行）；失效联动对每次
   * 迁移调用各执行一次。
   */
  recordTransition(input: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly transition: "opted-in" | "opted-out" | "revoked";
    readonly reason: string;
  }): Promise<
    | { readonly status: "recorded"; readonly at: string }
    | { readonly status: "refused"; readonly code: string }
  >;
}

export function createPayswapProtectedDataInvalidationChannel(
  options: PayswapProtectedDataInvalidationChannelOptions,
): PayswapProtectedDataInvalidationChannel {
  const { recordProtectedDataTransition, invalidateRenderedSurfaces, broadcast, now } = options;

  async function recordTransition(input: {
    readonly workspaceId: string;
    readonly principalId: string;
    readonly transition: "opted-in" | "opted-out" | "revoked";
    readonly reason: string;
  }): Promise<
    | { readonly status: "recorded"; readonly at: string }
    | { readonly status: "refused"; readonly code: string }
  > {
    // 输入失效 = durable store 的 typed 拒绝（protected_data_input_invalid —— 零行）
    // 原样透传（本通道不重复裁决 —— 门状态迁移权威在 store 面）。
    const at = now();
    const result = recordProtectedDataTransition({
      workspaceId: input.workspaceId,
      principalId: input.principalId,
      transition: input.transition,
      at,
      reason: input.reason,
    });
    if (result.status !== "recorded") {
      const codeValue = (result as { readonly code?: unknown }).code;
      const code = typeof codeValue === "string" ? codeValue : "protected_data_input_invalid";
      return { status: "refused", code };
    }
    if (input.transition === "opted-out" || input.transition === "revoked") {
      // 立即失效：已渲染面的清除**不等待用户刷新**；广播随后（typed 事件 —— 渲染层
      // 消费点 = wave I panel 切片）。失效永不触发读（C6 手动读法则原样）。
      await invalidateRenderedSurfaces({
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        transition: input.transition,
      });
      broadcast({
        kind: PAYSWAP_PROTECTED_DATA_INVALIDATION_EVENT,
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        transition: input.transition,
        at,
      });
    }
    return { status: "recorded", at };
  }

  return { recordTransition };
}
