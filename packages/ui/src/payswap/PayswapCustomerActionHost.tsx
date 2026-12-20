/**
 * PaySwap **J-MVP-3**（Fix D/E）—— customer 动作的受信桌面投影（checkout 链接 /
 * 等待支付 / 已确认收据）。
 *
 * 法则（normative）：
 * - **内容 origin = host**：payload 是 main 从 durable 动作记录构造的类型化数据
 *   （`payswapCustomerActionCardPayloadSchema` —— 构造半已走 https + 允许表校验）；
 *   renderer 按数据渲染，URL 只进 open/copy 的结构化 IPC（main 侧重新校验）——
 *   **永不**进入 agent/模型面（customer-next-action 零凭据纪律的 UI 半）。
 * - **malformed 推送 fail-closed**：schema 校验失败的 payload 直接丢弃（不渲染）。
 * - **两态**：awaiting_payment（结算未证实）与 paid（权威对账 settled）—— 本组件
 *   永不自行升级状态（重定向/panel 状态不是证据）。
 * - 仅桌面平台有桥（platform.onPayswapCustomerAction）；无桥/无平台 → 不渲染。
 */

import { useCallback, useEffect, useState } from "react";
// 浏览器安全路径：与授权卡同纪律 —— 从精确子路径导入，绝不经 payswap 桶入口。
import {
  payswapCustomerActionCardPayloadSchema,
  type PayswapCustomerActionCardPayload,
  type PayswapCustomerActionDesktopEvent,
} from "@zcode/shared/payswap-customer-action-desktop";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function PayswapCustomerActionHost(): React.ReactNode {
  const platform = useOptionalPlatform();
  const [banners, setBanners] = useState<Map<string, PayswapCustomerActionCardPayload>>(
    () => new Map(),
  );

  useEffect(() => {
    if (!platform?.onPayswapCustomerAction) return;
    return platform.onPayswapCustomerAction((event: PayswapCustomerActionDesktopEvent) => {
      if (!event || typeof event !== "object") return;
      if (event.kind === "payswap-customer-action-issued") {
        const parsed = payswapCustomerActionCardPayloadSchema.safeParse(event.payload);
        if (!parsed.success) return; // fail-closed：malformed 推送不渲染。
        setBanners((prev) => {
          const next = new Map(prev);
          next.set(parsed.data.actionId, parsed.data);
          return next;
        });
      } else if (event.kind === "payswap-customer-action-closed") {
        setBanners((prev) => {
          if (!prev.has(event.actionId)) return prev;
          const next = new Map(prev);
          next.delete(event.actionId);
          return next;
        });
      }
    });
  }, [platform]);

  // J-MVP-14：挂载时拉取现行卡（启动推送跑在 renderer 挂载之前 —— 竞态实测三连
  // 丢）；main 现算同一次启动投影，actionId 幂等去重 —— 推送 + 拉取双面不重复。
  useEffect(() => {
    if (!platform?.payswapListCustomerActions) return;
    let disposed = false;
    platform.payswapListCustomerActions()
      .then((result: unknown) => {
        if (disposed || !result || typeof result !== "object") return;
        const payloads = (result as { payloads?: unknown }).payloads;
        if (!Array.isArray(payloads)) return;
        setBanners((prev) => {
          const next = new Map(prev);
          for (const raw of payloads) {
            const parsed = payswapCustomerActionCardPayloadSchema.safeParse(raw);
            if (parsed.success) next.set(parsed.data.actionId, parsed.data);
          }
          return next;
        });
      })
      .catch(() => {
        // 拉取失败静默 —— 推送面仍在（启动投影在下一次重启重试）。
      });
    return () => {
      disposed = true;
    };
  }, [platform]);

  const open = useCallback(
    async (url: string) => {
      try {
        await platform?.payswapOpenCheckoutLink?.(url);
      } catch {
        // 打开失败静默 —— 复制面仍可用。
      }
    },
    [platform],
  );

  const copy = useCallback(
    async (url: string) => {
      try {
        await platform?.payswapCopyCheckoutLink?.(url);
      } catch {
        // 剪贴板失败静默 —— 用户可手动选择链接文本。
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
          onOpen={open}
          onCopy={copy}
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
  onOpen,
  onCopy,
  onDismiss,
}: {
  payload: PayswapCustomerActionCardPayload;
  onOpen: (url: string) => void;
  onCopy: (url: string) => void;
  onDismiss: () => void;
}): React.ReactNode {
  const { intl } = useZCodeIntl();
  const paid = payload.status === "paid";
  // J-MVP-15：settled + contradiction = under_review —— 收据扣发，操作员复核；
  // 卡面金额 = 观察到的结算金额（provider 权威面），永不展示请求值。
  const underReview = payload.status === "under_review";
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
      {payload.status === "awaiting_payment" && (
        <div className="mt-3 flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            data-testid="payswap-customer-action-copy"
            onClick={() => {
              void onCopy(payload.openUrl);
            }}
          >
            {intl.formatMessage({ id: "payswap.customerAction.copyLink" })}
          </Button>
          <Button
            type="button"
            variant="default"
            data-testid="payswap-customer-action-open"
            onClick={() => {
              void onOpen(payload.openUrl);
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
