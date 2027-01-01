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
import { PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHANNEL, parsePayswapProviderId, validatePayswapCustomerNextAction } from "@zcode/shared/payswap";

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
  readonly reviewedCheckoutOrigin?: (key:string) => string | undefined;
  /** durable 证据史（leg-submitted / reconciliation-verdict / read-back 行）。 */
  readonly evidenceRecords: readonly PayswapOutcomeEvent[];
  /** 规划表 lookup（幂等键 → 提交记录；workspaceId/provider/environment/amount 在案）。 */
  readonly lookupPlan: (idempotencyKey: string) =>
    | {
        readonly idempotencyKey: string;
        readonly operationId: string;
        readonly legId: string;
        readonly workspaceId?: string;
        readonly provider?: string;
        readonly environment?: string;
        readonly amount: { readonly value: string; readonly currency: string } | null;
        readonly route: { readonly intentId: string };
      }
    | null;
  readonly lookupDispatch: (key: string) => {
    readonly canonicalKind: string;
    readonly providerObjectId: string;
  } | null;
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
      readonly expiresAt?: string;
    };
  }[];
  /** 卡片构造半（shared 单一校验点 —— 直接传 shared 函数）。 */
  readonly buildPayload: (input: {
    readonly reviewedCheckoutOrigin?: string;
    readonly action: {
      readonly kind: string;
      readonly provider: string;
      readonly environment: string;
      readonly url: string;
      readonly destination: { readonly scheme: string; readonly host: string };
      readonly operationRef: { readonly idempotencyKey: string };
      readonly actionId: string;
      readonly createdAt: string;
      readonly expiresAt?: string;
    };
    readonly status: PayswapCustomerActionCardStatus;
    readonly amount: { readonly value: string; readonly currency: string };
    readonly settledAt?: string;
  }) => { readonly ok: true; readonly payload: PayswapCustomerActionCardPayload } | {
    readonly ok: false;
    readonly code: string;
  };
  /** 收据构造半（handoff 2026-12-21 §2B —— shared 单一校验点的收据面）。 */
  readonly buildReceiptPayload: (input: {
    readonly provider: string;
    readonly environment: string;
    readonly amount: { readonly value: string; readonly currency: string };
    readonly settledAt: string;
    readonly receiptId: string;
    readonly createdAt: string;
  }) => { readonly ok: true; readonly payload: PayswapCustomerActionCardPayload } | {
    readonly ok: false;
    readonly code: string;
  };
  /** 收据标识铸造半（幂等键 → 稳定 uuid 形状 id；重启不漂移）。 */
  readonly mintReceiptId: (idempotencyKey: string) => string;
}

// 修复原因：仅检查允许的主机不能证明存储的动作属于当前收款。
// 用原规划和已确认的派发复核，任何冲突只撤下入口，不改写对账结论。
function boundAction(
  input: PayswapCustomerActionStartupProjectionInput,
  key: string,
  plan: NonNullable<ReturnType<PayswapCustomerActionStartupProjectionInput["lookupPlan"]>>,
) {
  const actions = input.listActions(key);
  const row = actions.length === 1 ? actions[0] : undefined;
  if (!row?.action || row.actionId !== row.action.actionId || plan.idempotencyKey !== key ||
      row.action.provider !== plan.provider || row.action.environment !== plan.environment ||
      row.action.operationRef?.idempotencyKey !== key) return undefined;
  const reviewedCheckoutOrigin = input.reviewedCheckoutOrigin?.(key);
  const installed = !!reviewedCheckoutOrigin || plan.provider === "paypal-sandbox.paypal" || plan.provider === "paystack-sandbox.paystack";
  if (plan.provider !== "stripe" && !installed) return row;
  if (plan.environment !== "sandbox" && plan.environment !== "live") return undefined;
  const identity = typeof plan.provider === "string" ? parsePayswapProviderId(plan.provider) : null;
  if (!identity) return undefined;
  const checked = validatePayswapCustomerNextAction(row.action, {
    provider: identity.providerId, environment: plan.environment, idempotencyKey: key,
    ...(reviewedCheckoutOrigin ? {reviewedCheckoutOrigin} : {}),
  });
  if (!checked.ok || checked.action.operationRef.operationId !== plan.operationId ||
      !plan.legId || checked.action.operationRef.legId !== plan.legId) return undefined;
  const dispatch = input.lookupDispatch(key);
  if (dispatch?.canonicalKind !== "collection" || typeof dispatch.providerObjectId !== "string") return undefined;
  if (installed) {
    if (plan.environment !== "sandbox" || !dispatch.providerObjectId) return undefined;
    const url = new URL(checked.action.url);
    if (plan.provider === "paypal-sandbox.paypal" &&
        (url.searchParams.getAll("token").length !== 1 || url.searchParams.get("token") !== dispatch.providerObjectId)) return undefined;
    return row;
  }
  const session = dispatch.providerObjectId;
  if (!(plan.environment === "sandbox" ? /^cs_test_[A-Za-z0-9_]+$/ : /^cs_live_[A-Za-z0-9_]+$/).test(session)) {
    return undefined;
  }
  try {
    // 只拒绝路径中明确冲突的 Session，不能将 query、fragment 或不透明路径作为身份证据。
    const path = decodeURIComponent(new URL(checked.action.url).pathname);
    if (path.split("/").some((part) => /^cs_(test|live)_/.test(part) && part !== session)) return undefined;
  } catch {
    return undefined;
  }
  return row;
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
    if (result?.status === "failed_not_settled" || result?.verdict === "no-provider-record") continue;
    const status = result === undefined || result.status === "pending_at_provider"
      ? "awaiting_payment"
      : result.status === "settled" ? "paid" : "under_review";
    const reviewedCheckoutOrigin = input.reviewedCheckoutOrigin?.(key);
    const latestAction = boundAction(input, key, plan);
    // 形状守门（fail-closed）：记录缺 action 主体 = 不借动作投影。但 **paid 收据
    // 独立于动作存储**（handoff §2B）：owned plan + 已验证 durable 裁决就足以渲染
    // 一张不带支付入口的收据 —— 链接从未入册绝不能吞掉已证实的收款事实。open/
    // under_review 没有动作仍然不投影（链接无法凭空捏造 —— 读回恢复半再铸发）。
    if (latestAction === undefined) {
      if (status === "paid" && result?.observation?.settledAt !== undefined &&
          typeof plan.provider === "string" && typeof plan.environment === "string") {
        const receipt = input.buildReceiptPayload({
          provider: plan.provider,
          environment: plan.environment,
          amount: result.observation.settledAmount ?? plan.amount,
          settledAt: result.observation.settledAt,
          receiptId: input.mintReceiptId(key),
          createdAt: result.observation.settledAt,
        });
        if (receipt.ok) banners.push(receipt.payload);
      }
      continue;
    }
    const built = input.buildPayload({
      // expiresAt 随动作原样进入构造半（§2C：renderer 按它禁用 Open/Copy，main
      // 在点击时刻复核 —— 禁用按钮从来不是权威）。
      action: latestAction.action,
      ...(reviewedCheckoutOrigin ? {reviewedCheckoutOrigin} : {}),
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
