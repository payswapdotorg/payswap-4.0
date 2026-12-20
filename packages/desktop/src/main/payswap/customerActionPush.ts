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
  readonly evidenceRecords: readonly {
    readonly kind: string;
    readonly idempotencyKey?: string;
    readonly verdict?: string;
    readonly contradiction?: boolean;
    readonly at?: string;
  }[];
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

/**
 * 启动投影（纯函数）：每个 leg-submitted 幂等键 → 0..1 张卡。
 * - 有 closing verdict（settled/failed/no-provider-record）且 settled = **paid** 卡
 *   （settledAt 取该键最新 read-back 的 settledAt —— 缺席则省略）；
 * - 无 closing verdict（提交后仍开放）且动作在册 = **awaiting_payment** 卡；
 * - 其余（无动作的开放腿 / failed / no-provider-record）= 无卡（诚实：无链接可
 *   呈现或资金未动）。构造半拒绝的动作 = 无卡（绝不呈现未校验 URL）。
 */
// 闭合拒绝裁决闭集（这些 = 无卡可呈：资金未动/链接作废；其余非闭合裁决仍投 awaiting）。
const CLOSING_REFUSAL_VERDICTS = new Set(["failed", "no-provider-record"]);

export function projectPayswapCustomerActionStartupBanners(
  input: PayswapCustomerActionStartupProjectionInput,
): PayswapCustomerActionCardPayload[] {
  const verdictByKey = new Map<string, { verdict: string; contradiction: boolean; at?: string }>();
  // J-MVP-15：settled 主张的**观察到的**结算金额（provider 权威面）—— 收据展示
  // 观察值，绝不展示请求值；与请求错位 = under_review（架构裁定 2026-12-20）。
  const settledAmountByKey = new Map<string, { value: string; currency: string }>();
  const settledAtByKey = new Map<string, string>();
  for (const record of input.evidenceRecords) {
    if (record.kind === "reconciliation-verdict" && record.idempotencyKey !== undefined) {
      verdictByKey.set(record.idempotencyKey, { verdict: record.verdict ?? "", contradiction: record.contradiction === true, ...(record.at !== undefined ? { at: record.at } : {}) });
    }
    if (record.kind === "read-back" && record.idempotencyKey !== undefined) {
      const settledAt = (record as { settledAt?: string }).settledAt;
      if (typeof settledAt === "string" && settledAt.length > 0) {
        settledAtByKey.set(record.idempotencyKey, settledAt);
      }
      const settledAmount = (record as { settledAmount?: { value?: unknown; currency?: unknown } }).settledAmount;
      if (
        settledAmount !== null && typeof settledAmount === "object" &&
        typeof settledAmount.value === "string" && settledAmount.value.length > 0 &&
        typeof settledAmount.currency === "string" && settledAmount.currency.length > 0
      ) {
        settledAmountByKey.set(record.idempotencyKey, { value: settledAmount.value, currency: settledAmount.currency });
      }
    }
  }
  const seenKeys = new Set<string>();
  const banners: PayswapCustomerActionCardPayload[] = [];
  for (const record of input.evidenceRecords) {
    if (record.kind !== "leg-submitted" || record.idempotencyKey === undefined) continue;
    const key = record.idempotencyKey;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const plan = input.lookupPlan(key);
    if (plan === null || plan.amount === null) continue;
    const verdict = verdictByKey.get(key);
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
    if (verdict !== undefined && verdict.verdict === "settled") {
      // J-MVP-15（架构裁定 2026-12-20 —— 收据错位发布阻断）：settled + contradiction
      // （观察金额/币种与批准错位）= **under_review** —— 收据扣发，卡面展示观察到的
      // 金额；无矛盾 = paid，金额展示观察值（无矛盾时与请求一致）。
      const observed = settledAmountByKey.get(key) ?? plan.amount;
      if (verdict.contradiction) {
        const built = input.buildPayload({
          action: latestAction.action,
          status: "under_review",
          amount: observed,
        });
        if (built.ok) banners.push(built.payload);
        continue;
      }
      const built = input.buildPayload({
        action: latestAction.action,
        status: "paid",
        amount: observed,
        ...(settledAtByKey.has(key) ? { settledAt: settledAtByKey.get(key)! } : {}),
      });
      if (built.ok) banners.push(built.payload);
      continue;
    }
    // J-MVP-13（live 2026-12-20 投影缺口修复）：非闭合裁决（indeterminate / open 等
    // —— 结局未确立）与无裁决同答 awaiting_payment 卡 —— 资金未证闭合 = 客户仍可能
    // 欠付，链接必须持续可得。仅闭合拒绝（failed / no-provider-record）不投影。
    if (verdict === undefined || !CLOSING_REFUSAL_VERDICTS.has(verdict.verdict)) {
      const built = input.buildPayload({
        action: latestAction.action,
        status: "awaiting_payment",
        amount: plan.amount,
      });
      if (built.ok) banners.push(built.payload);
    }
  }
  return banners;
}

export { PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHANNEL };
