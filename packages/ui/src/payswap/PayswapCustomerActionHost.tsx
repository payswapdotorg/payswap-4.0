/**
 * PaySwap **J-MVP-3**（Fix D/E）—— customer 动作的受信桌面投影（checkout 链接 /
 * 等待支付 / 已确认收据）。
 *
 * 法则（normative）：
 * - main 按窗口权限从账本构造快照，renderer 只发送 actionId。支付 URL 不离开 main。
 * - 变更通知触发全量替换。异常或无权限时清空卡片，不能恢复旧的支付入口。
 * - 只有 awaiting_payment 可以打开/复制。paid 与 under_review 都由对账裁决产生。
 * - 仅桌面平台有桥（platform.onPayswapCustomerAction）；无桥/无平台 → 不渲染。
 */

import { useCallback, useEffect, useState } from "react";
// 浏览器安全路径：与授权卡同纪律 —— 从精确子路径导入，绝不经 payswap 桶入口。
import {
  payswapCustomerActionCardPayloadSchema,
  type PayswapCustomerActionCardPayload,
} from "@zcode/shared/payswap-customer-action-desktop";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function PayswapCustomerActionHost(): React.ReactNode {
  const platform = useOptionalPlatform();
  const [banners, setBanners] = useState<Map<string, PayswapCustomerActionCardPayload>>(
    () => new Map(),
  );
  // §2C：过期感知需要一个前进的「现在」—— 分钟粒度重评估足以驱动禁用态（真正的
  // 执法在 main 的点击时刻复核；这里的禁用只是呈现半）。
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!platform?.payswapListCustomerActions) return;
    let generation = 0;
    // 只接受最新一轮主框架裁决；窗口切换或撤销时旧响应不得恢复支付入口。
    const refresh = async () => {
      const current = ++generation;
      setBanners(new Map());
      try {
        const result = await platform.payswapListCustomerActions?.();
        if (generation !== current || !result || typeof result !== "object") return;
        const payloads = (result as { payloads?: unknown }).payloads;
        if (!Array.isArray(payloads)) return;
        const next = new Map<string, PayswapCustomerActionCardPayload>();
        for (const raw of payloads) {
          const parsed = payswapCustomerActionCardPayloadSchema.safeParse(raw);
          if (parsed.success) next.set(parsed.data.actionId, parsed.data);
        }
        setBanners(next);
      } catch {
        // 主进程不可用时保持清空。
      }
    };
    const unsubscribe = platform.onPayswapCustomerAction?.(() => { void refresh(); });
    void refresh();
    return () => { generation++; unsubscribe?.(); };
  }, [platform]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const open = useCallback(
    async (actionId: string) => {
      try {
        await platform?.payswapOpenCheckoutLink?.(actionId);
      } catch {
        // 打开失败静默 —— 复制面仍可用。
      }
    },
    [platform],
  );

  const copy = useCallback(
    async (actionId: string) => {
      try {
        await platform?.payswapCopyCheckoutLink?.(actionId);
      } catch {
        // 剪贴板不可用时保持链接私密，用户仍可直接打开。
      }
    },
    [platform],
  );

  // §2C：显式支付查询（受信 host 内按幂等键作用域对账）。查询完成后 main 推送
  // changed 事件，上面的订阅刷新卡片 —— renderer 不自行判定结果。
  const checkPayment = useCallback(
    async (actionId: string) => {
      try {
        const result = await platform?.payswapCheckCustomerPayment?.(actionId);
        return !!result && typeof result === "object" && "ok" in result && result.ok === true;
      } catch {
        // 只反馈检查未完成，不能将网络故障当作支付失败，也不暴露底层错误。
        return false;
      }
    },
    [platform],
  );

  if (banners.size === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex w-[380px] flex-col gap-2">
      {[...banners.values()].map((payload) => (
        <PayswapCustomerActionBanner
          key={payload.actionId}
          payload={payload}
          nowMs={nowMs}
          onOpen={open}
          onCopy={copy}
          onCheckPayment={checkPayment}
          onDismiss={() => {
            setBanners((prev) => {
              if (!prev.has(payload.actionId)) return prev;
              const next = new Map(prev);
              next.delete(payload.actionId);
              return next;
            });
          }}
        />
      ))}
    </div>
  );
}

function PayswapCustomerActionBanner({
  payload,
  nowMs,
  onOpen,
  onCopy,
  onCheckPayment,
  onDismiss,
}: {
  payload: PayswapCustomerActionCardPayload;
  nowMs: number;
  onOpen: (actionId: string) => void;
  onCopy: (actionId: string) => void;
  onCheckPayment: (actionId: string) => Promise<boolean>;
  onDismiss: () => void;
}): React.ReactNode {
  const { intl } = useZCodeIntl();
  const [checkState, setCheckState] = useState<"idle" | "checking" | "failed">("idle");
  const paid = payload.status === "paid";
  // J-MVP-15：settled + contradiction = under_review —— 收据扣发，操作员复核；
  // 卡面金额 = 观察到的结算金额（provider 权威面），永不展示请求值。
  const underReview = payload.status === "under_review";
  // §2C：Session 过期 = Open/Copy 禁用（呈现半 —— main 在点击时刻仍会复核）。
  const expired = payload.status === "awaiting_payment" &&
    payload.expiresAt !== undefined &&
    nowMs >= Date.parse(payload.expiresAt);
  return (
    <section
      data-testid="payswap-customer-action-banner"
      className="pointer-events-auto rounded-xl border border-border bg-surface p-4 shadow-lg"
      aria-live="polite"
      aria-label={
        paid
          ? intl.formatMessage({ id: "payswap.customerAction.paidTitle" })
          : underReview
            ? intl.formatMessage({ id: "payswap.customerAction.underReviewTitle" })
            : intl.formatMessage({ id: "payswap.customerAction.awaitingTitle" })
      }
    >
      <h2 className="text-ui-base font-semibold text-foreground">
        {paid
          ? intl.formatMessage({ id: "payswap.customerAction.paidTitle" })
          : underReview
            ? intl.formatMessage({ id: "payswap.customerAction.underReviewTitle" })
            : intl.formatMessage({ id: "payswap.customerAction.awaitingTitle" })}
      </h2>
      <p data-testid="payswap-customer-action-status" className="mt-1 text-ui-sm text-foreground">
        {paid
          ? intl.formatMessage({ id: "payswap.customerAction.paidBody" })
          : underReview
            ? intl.formatMessage({ id: "payswap.customerAction.underReviewBody" })
            : intl.formatMessage({ id: "payswap.customerAction.awaitingBody" })}
      </p>
      <p className="mt-2 text-ui-sm font-semibold text-foreground">
        {payload.amount.value} {payload.amount.currency}
      </p>
      {payload.status === "awaiting_payment" && checkState === "failed" && (
        <p role="alert" className="mt-2 text-ui-sm text-foreground" data-testid="payswap-check-error">
          {intl.formatMessage({ id: "payswap.customerAction.checkFailed" })}
        </p>
      )}
      {payload.status === "awaiting_payment" && (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            data-testid="payswap-customer-action-check"
            disabled={checkState === "checking"}
            aria-busy={checkState === "checking"}
            onClick={() => {
              setCheckState("checking");
              void onCheckPayment(payload.actionId).then((ok) => setCheckState(ok ? "idle" : "failed"));
            }}
          >
            {checkState === "checking"
              ? intl.formatMessage({ id: "payswap.customerAction.checking" })
              : intl.formatMessage({ id: "payswap.customerAction.checkPayment" })}
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="payswap-customer-action-copy"
            disabled={expired}
            onClick={() => {
              void onCopy(payload.actionId);
            }}
          >
            {intl.formatMessage({ id: "payswap.customerAction.copyLink" })}
          </Button>
          <Button
            type="button"
            variant="default"
            data-testid="payswap-customer-action-open"
            disabled={expired}
            onClick={() => {
              void onOpen(payload.actionId);
            }}
          >
            {intl.formatMessage({ id: "payswap.customerAction.openCheckout" })}
          </Button>
        </div>
      )}
      {(paid || underReview) && (
        <div className="mt-3 flex justify-end">
          <Button
            type="button"
            variant="outline"
            data-testid="payswap-customer-action-dismiss"
            onClick={onDismiss}
          >
            {intl.formatMessage({ id: "payswap.customerAction.dismiss" })}
          </Button>
        </div>
      )}
    </section>
  );
}
