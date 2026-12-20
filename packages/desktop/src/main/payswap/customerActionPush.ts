import { recordedPayswapOutcomes, type PayswapOutcomeEvent } from "./recordedOutcome.js";
/**
 * PaySwap **J-MVP-3**（Fix D/E）—— customer 动作的桌面 main 推送装配（cardPush
 * 同模式：本模块只做事件搬运，状态权威在 durable 表 + 对账裁决）。
 *
 * 职责：
 * - **issued 推送**：checkout 动作入册（customerActionSink）→ 定向发到受信主窗口
 *   （awaiting_payment 卡）。推送失败（窗口已死）静默 —— 投影可由重启投影重建。
 * - **启动投影（Fix E 的 UI 半）**：durable 规划/证据 → 每个开放腿的投影状态
 *   （settled → paid；开放且有动作 → awaiting_payment）—— 重启后客户重新看到
 *   「等待支付」或已确认收据（journey step 9）。纯函数（电池直测）。
 */

import type {
  PayswapCustomerActionCardPayload,
  PayswapCustomerActionCardStatus,
  PayswapCustomerActionDesktopEvent,
} from "@zcode/shared/payswap";
import { PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHANNEL } from "@zcode/shared/payswap";

export interface PayswapCustomerActionPushPort {
  sendTo(webContentsId: number, event: PayswapCustomerActionDesktopEvent): void;
}

export function emitPayswapCustomerActionIssued(
  port: PayswapCustomerActionPushPort,
  webContentsId: number,
  payload: PayswapCustomerActionCardPayload,
): void {
  port.sendTo(webContentsId, { kind: "payswap-customer-action-issued", payload });
}

/** 启动投影的输入面（电池注入 —— main 装配传 durable faces 的读取半）。 */
export interface PayswapCustomerActionStartupProjectionInput {
  /** durable 证据史（leg-submitted / reconciliation-verdict / read-back 行）。 */
  readonly evidenceRecords: readonly PayswapOutcomeEvent[];
  /** 规划表 lookup（幂等键 → 提交记录；workspaceId/amount 在案）。 */
  readonly lookupPlan: (idempotencyKey: string) =>
    | {
        readonly workspaceId?: string;
        readonly amount: { readonly value: string; readonly currency: string } | null;
        readonly route: { readonly intentId: string };
      }
    | null;
  /** 动作表读取半（幂等键 → 全部动作行，created_at 升序）。 */
  readonly listActions: (idempotencyKey: string) => readonly {
    readonly actionId: string;
    readonly createdAt: string;
    readonly action: {
      readonly kind: string;
      readonly provider: string;
      readonly environment: string;
      readonly url: string;
      readonly destination: { readonly scheme: string; readonly host: string };
      readonly operationRef: { readonly idempotencyKey: string };
      readonly actionId: string;
      readonly createdAt: string;
    };
  }[];
  /** 卡片构造半（shared 单一校验点 —— 直接传 shared 函数）。 */
  readonly buildPayload: (input: {
    readonly action: {
      readonly kind: string;
      readonly provider: string;
      readonly environment: string;
      readonly url: string;
      readonly destination: { readonly scheme: string; readonly host: string };
      readonly operationRef: { readonly idempotencyKey: string };
      readonly actionId: string;
      readonly createdAt: string;
    };
    readonly status: PayswapCustomerActionCardStatus;
    readonly amount: { readonly value: string; readonly currency: string };
    readonly settledAt?: string;
  }) => { readonly ok: true; readonly payload: PayswapCustomerActionCardPayload } | {
    readonly ok: false;
    readonly code: string;
  };
}

/** 收据、查询与重放共用同一个持久裁决。未决时禁止再次打开支付入口。 */
export function projectPayswapCustomerActionStartupBanners(
  input: PayswapCustomerActionStartupProjectionInput,
): PayswapCustomerActionCardPayload[] {
  const outcomes = recordedPayswapOutcomes(input.evidenceRecords);
  const seenKeys = new Set<string>();
  const banners: PayswapCustomerActionCardPayload[] = [];
  for (const record of input.evidenceRecords) {
    if (record.kind !== "leg-submitted" || record.idempotencyKey === undefined) continue;
    const key = record.idempotencyKey;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const plan = input.lookupPlan(key);
    if (plan === null || plan.amount === null) continue;
    const result = outcomes.get(key);
    const actions = input.listActions(key);
    const latestAction = actions.at(-1);
    // 形状守门（fail-closed）：记录缺 action 主体 = 不投影（绝不崩溃、绝不呈现）。
    if (
      latestAction === undefined ||
      latestAction.action === undefined ||
      latestAction.action === null
    ) {
      continue;
    }
    if (result?.status === "failed_not_settled" || result?.verdict === "no-provider-record") continue;
    const status = result === undefined || result.status === "pending_at_provider"
      ? "awaiting_payment"
      : result.status === "settled" ? "paid" : "under_review";
    const built = input.buildPayload({
      action: latestAction.action,
      status,
      amount: result?.observation?.settledAmount ?? plan.amount,
      ...(status === "paid" && result?.observation?.settledAt
        ? { settledAt: result.observation.settledAt }
        : {}),
    });
    if (built.ok) banners.push(built.payload);
  }
  return banners;
}

export { PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHANNEL };
