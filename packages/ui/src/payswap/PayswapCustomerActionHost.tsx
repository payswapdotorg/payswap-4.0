/**
 * PaySwap **J-MVP-3**（Fix D/E）—— customer 动作的受信桌面投影（checkout 链接 /
 * 等待支付 / 已确认收据）。
 *
 * 法则（normative）：
 * - main 按窗口权限从账本构造快照，renderer 只发送 actionId。支付 URL 不离开 main。
 * - 变更通知触发全量替换。异常或无权限时清空卡片，不能恢复旧的支付入口。
 * - 只有 awaiting_payment 可以打开/复制。paid 与 under_review 都由对账裁决产生。
 * - 仅桌面平台有桥（platform.onPayswapCustomerAction）；无桥/无平台 → 不渲染。
 * - handoff 2026-12-23 §2（商家防错）：卡面的取舍全部在
 *   `customerActionBannerPresentation` 的纯函数内 —— Open/Copy 的结果回传卡面（仅 typed ok
 *   记「已复制」，失败提示商家勿粘贴旧链接）；链接过期即改口并保留 Check payment；
 *   每张卡带稳定引用 + 请求时间 +（paid）支付时间，等额请求可区分。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
// 浏览器安全路径：与授权卡同纪律 —— 从精确子路径导入，绝不经 payswap 桶入口。
import {
  payswapCustomerActionCardPayloadSchema,
  type PayswapCustomerActionCardPayload,
} from "@zcode/shared/payswap-customer-action-desktop";
import { setPaymentHistorySession } from "./paymentHistoryAccess.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  payswapCustomerActionLinkSucceeded,
  presentPayswapCustomerActionBanner,
  presentPayswapCustomerActionLinkNotice,
  type PayswapCustomerActionLinkFeedback,
} from "./customerActionBannerPresentation.js";

/** 提示语气 → 横幅视觉（与连接分区的 notice 同词汇域）。 */
const LINK_NOTICE_TONE_CLASS: Record<"positive" | "danger", string> = {
  positive: "border-green-500/40 bg-green-500/5 text-foreground",
  danger: "border-red-500/40 bg-red-500/5 text-foreground",
};

export function PayswapCustomerActionHost({ view }: { view?: "history" } = {}): React.ReactNode {
  const platform = useOptionalPlatform();
  const { intl } = useZCodeIntl();
  const [historyState, setHistoryState] = useState<"loading" | "unavailable" | "empty">("loading");
  const [banners, setBanners] = useState<Map<string, PayswapCustomerActionCardPayload>>(
    () => new Map(),
  );
  // 到期时立即撤回复制提示；主进程仍会在点击时独立复核。
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!platform?.payswapListCustomerActions) {
      if (view) setHistoryState("unavailable");
      return;
    }
    let generation = 0;
    // 只接受最新一轮主框架裁决；窗口切换或撤销时旧响应不得恢复支付入口。
    const refresh = async () => {
      const current = ++generation;
      // 独立历史视图不改变当前任务的读取权限。
      if (!view) setPaymentHistorySession(null);
      else setHistoryState("loading");
      setBanners(new Map());
      try {
        const result = await platform.payswapListCustomerActions?.(view);
        if (generation !== current) return;
        if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true ||
            !("payloads" in result) || !Array.isArray(result.payloads)) {
          if (view) setHistoryState("unavailable");
          return;
        }
        const payloads = result.payloads;
        const next = new Map<string, PayswapCustomerActionCardPayload>();
        for (const raw of payloads) {
          const parsed = payswapCustomerActionCardPayloadSchema.safeParse(raw);
          if (parsed.success) next.set(parsed.data.actionId, parsed.data);
        }
        if (!view && "financialSessionId" in result) {
          setPaymentHistorySession(result.financialSessionId);
        }
        setNowMs(Date.now());
        setBanners(next);
        if (view) setHistoryState("empty");
      } catch {
        if (view && generation === current) setHistoryState("unavailable");
      }
    };
    const unsubscribe = platform.onPayswapCustomerAction?.(() => { void refresh(); });
    void refresh();
    return () => {
      generation++;
      if (!view) setPaymentHistorySession(null);
      unsubscribe?.();
    };
  }, [platform, view]);

  useEffect(() => {
    if (!banners.size) return;
    const sync = () => setNowMs(Date.now());
    let delay = 30_000;
    for (const card of banners.values()) {
      if (card.status !== "awaiting_payment" || !card.expiresAt) continue;
      const expiry = Date.parse(card.expiresAt);
      if (expiry > nowMs) delay = Math.min(delay, Math.max(1, expiry - Date.now()));
    }
    const timer = window.setTimeout(sync, delay);
    window.addEventListener("focus", sync);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
    };
  }, [banners, nowMs]);

  // handoff §2 法则 1：结果回传卡面。缺桥时 desktopPlatform 回落 `{ok:false}`、main 的拒绝
  // 也以 `{ok:false}` 解析（不抛出）—— 统一经 typed-ok 裁决，绝不再静默。
  const open = useCallback(
    async (actionId: string): Promise<boolean> => {
      try {
        return payswapCustomerActionLinkSucceeded(await platform?.payswapOpenCheckoutLink?.(actionId, view));
      } catch {
        // 打开失败 = 未打开（卡面提示；复制面仍可用）。
        return false;
      }
    },
    [platform, view],
  );

  const copy = useCallback(
    async (actionId: string): Promise<boolean> => {
      try {
        return payswapCustomerActionLinkSucceeded(await platform?.payswapCopyCheckoutLink?.(actionId, view));
      } catch {
        // 剪贴板不可用 = 未复制（保持链接私密；卡面提示商家勿粘贴旧内容）。
        return false;
      }
    },
    [platform, view],
  );

  // §2C：显式支付查询（受信 host 内按幂等键作用域对账）。查询完成后 main 推送
  // changed 事件，上面的订阅刷新卡片 —— renderer 不自行判定结果。
  const checkPayment = useCallback(
    async (actionId: string) => {
      try {
        const result = await platform?.payswapCheckCustomerPayment?.(actionId, view);
        return !!result && typeof result === "object" && "ok" in result && result.ok === true;
      } catch {
        // 只反馈检查未完成，不能将网络故障当作支付失败，也不暴露底层错误。
        return false;
      }
    },
    [platform, view],
  );

  if (banners.size === 0) {
    if (!view) return null;
    const id = historyState === "loading" ? "payswap.connections.earlierLoading"
      : historyState === "unavailable" ? "payswap.connections.earlierUnavailable" : "payswap.connections.earlierEmpty";
    return <p role="status" className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id })}</p>;
  }
  return (
    <div className="flex shrink-0 flex-col gap-2">
      {[...banners.values()].sort((a, b) =>
        Number(b.status === "awaiting_payment") - Number(a.status === "awaiting_payment"),
      ).map((payload) => (
        <PayswapCustomerActionBanner
          key={payload.actionId}
          payload={payload}
          nowMs={nowMs}
          onOpen={open}
          onCopy={copy}
          onCheckPayment={checkPayment}
          onClockSync={() => setNowMs(Date.now())}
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
  onClockSync,
  onDismiss,
}: {
  payload: PayswapCustomerActionCardPayload;
  nowMs: number;
  onOpen: (actionId: string) => Promise<boolean>;
  onCopy: (actionId: string) => Promise<boolean>;
  onCheckPayment: (actionId: string) => Promise<boolean>;
  onClockSync: () => void;
  onDismiss: () => void;
}): React.ReactNode {
  const { intl } = useZCodeIntl();
  const [checkState, setCheckState] = useState<"idle" | "checking" | "failed">("idle");
  const [linkFeedback, setLinkFeedback] = useState<PayswapCustomerActionLinkFeedback | "idle">("idle");
  // J-MVP-15：settled + contradiction = under_review —— 收据扣发，操作员复核；
  // 卡面金额 = 观察到的结算金额（provider 权威面），永不展示请求值。
  const view = useMemo(() => presentPayswapCustomerActionBanner(payload, nowMs), [payload, nowMs]);
  const linkNotice = presentPayswapCustomerActionLinkNotice(linkFeedback, view);
  const [linkBusy, setLinkBusy] = useState(false);
  // 不让上一次复制成功的提示掩盖本次失败，或让较晚完成的旧点击覆盖新结果。
  const runLinkAction = async (action: "copy" | "open") => {
    setLinkBusy(true);
    setLinkFeedback("idle");
    const ok = await (action === "copy" ? onCopy : onOpen)(payload.actionId);
    onClockSync();
    setLinkFeedback(action === "copy" ? (ok ? "copied" : "copy_failed") : (ok ? "idle" : "open_failed"));
    setLinkBusy(false);
  };
  const meta = [
    ...(view.requestedAt !== undefined
      ? [intl.formatMessage({ id: "payswap.customerAction.requestedAt" }, { time: view.requestedAt })]
      : []),
    ...(view.paidAt !== undefined
      ? [intl.formatMessage({ id: "payswap.customerAction.paidAt" }, { time: view.paidAt })]
      : []),
    ...(view.expiry ? [intl.formatMessage({ id: view.expiry.key }, { time: view.expiry.value })] : []),
  ];
  return (
    <section
      data-testid="payswap-customer-action-banner"
      className="pointer-events-auto min-w-0 [overflow-wrap:anywhere] rounded-xl border border-border bg-surface p-4 shadow-lg"
      aria-live="polite"
      aria-label={intl.formatMessage({ id: view.titleKey })}
    >
      <h2 className="text-ui-base font-semibold text-foreground">
        {intl.formatMessage({ id: view.titleKey })}
      </h2>
      <p data-testid="payswap-customer-action-status" className="mt-1 text-ui-sm text-foreground">
        {intl.formatMessage({ id: view.bodyKey })}
      </p>
      <p className="mt-2 text-ui-sm font-semibold text-foreground">
        {payload.amount.value} {payload.amount.currency}
      </p>
      {/* handoff §2 法则 3：引用 + 时间 —— 两笔等额请求必须能分辨。 */}
      <p data-testid="payswap-customer-action-identity" className="mt-1 text-ui-xs text-foreground-subtle">
        {intl.formatMessage({ id: "payswap.customerAction.reference" }, { reference: view.reference })}
        {meta.length > 0 && ` · ${meta.join(" · ")}`}
      </p>
      {payload.status === "awaiting_payment" && checkState === "failed" && (
        <p role="alert" className="mt-2 text-ui-sm text-foreground" data-testid="payswap-check-error">
          {intl.formatMessage({ id: "payswap.customerAction.checkFailed" })}
        </p>
      )}
      {linkNotice && (
        <p
          role={linkNotice.tone === "danger" ? "alert" : "status"}
          data-testid="payswap-customer-action-link-notice"
          data-notice-tone={linkNotice.tone}
          className={`mt-2 rounded-lg border px-3 py-2 text-ui-sm ${LINK_NOTICE_TONE_CLASS[linkNotice.tone]}`}
        >
          {intl.formatMessage({ id: linkNotice.i18nKey })}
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
            disabled={linkBusy || !view.controls.copy}
            onClick={() => { void runLinkAction("copy"); }}
          >
            {intl.formatMessage({ id: "payswap.customerAction.copyLink" })}
          </Button>
          <Button
            type="button"
            variant="default"
            data-testid="payswap-customer-action-open"
            disabled={linkBusy || !view.controls.open}
            onClick={() => { void runLinkAction("open"); }}
          >
            {intl.formatMessage({ id: "payswap.customerAction.openCheckout" })}
          </Button>
        </div>
      )}
      {(payload.status === "paid" || payload.status === "under_review") && (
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
