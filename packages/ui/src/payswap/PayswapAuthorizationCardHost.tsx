/**
 * PaySwap Class-B 授权卡（addendum §1.6.0 —— host-rendered authorization card；
 * ADR-12 D12.7 ——「the desktop card component」lands with the desktop Browser E2E
 * arm）。
 *
 * 法则（normative）：
 * - **Class B 渲染纪律**：本组件是 permission-prompt 投影模式的新成员 —— payload 是
 *   host 计算的类型化数据（`payswapAuthorizationCardPayloadSchema`），renderer 按数据
 *   渲染，**不使用**任何插件/工具自报 display 位；每个展示值都来自 host 的 proposal
 *   记录（§1.6.0 的「有意 delta」）。
 * - **The card names what is approved**（shared CONTRACT）：有 presentation 时，卡以商户
 *   自己的话列出 —— 请求金额、支付渠道、账户名、预订号、用途、最高费用、环境 ——
 *   永不显示内部标识（收款方 principal / 账户 id）。presentation 缺席（本法则之前签发
 *   的卡）时只显示投影行。
 * - **The card sits in the conversation flow**（ui CONTRACT）：卡在会话流内（输入框之上）
 *   排版，永不遮住对话；状态住应用级 store（`payswapCardStore`），组件重挂不丢卡。
 * - **Approval continues the request**（desktop CONTRACT）：批准后 host 自行续接；结果以
 *   `payswap-card-settled` 推回原位，这里显示为一行结局，可关闭。
 * - **challenge 骑卡**：一次性 challenge 只存在于 host↔本组件层；点击 approve/deny 时
 *   随结构化事件回传 —— 组件不解释、不缓存到其它面。
 * - **卡面消除的权威在 main**：dismissed 推送是撤卡的单一来源；本地 approved/denied
 *   返回值只做冗余移除（幂等）。
 * - **malformed 推送 fail-closed**：schema 校验失败的 payload 直接丢弃（不渲染）。
 * - 仅桌面平台有桥（platform.onPayswapCard）；无桥/无平台 → 不渲染（web 无卡面）。
 */

import { useCallback, useEffect, useRef } from "react";
// 浏览器安全路径：卡 payload / 结局 schema 只依赖 zod —— 从精确子路径导入，绝不经
// "@zcode/shared/payswap" 桶入口（桶内 broker/identity 模块有模块级 Buffer/node
// 用法，会拖死浏览器 renderer 的 chunk 求值）。
import type {
  PayswapAuthorizationCardPayload,
  PayswapCardSettlement,
} from "@zcode/shared/payswap-approval-card";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cardVisibleInTask, payswapCardStore, usePayswapCards } from "@/payswap/payswapCardStore.js";
import { payswapCardHeadline, payswapCardRows } from "@/payswap/authorizationCardPresentation.js";

/** Mounted once per window: feeds main's card events into the store. Renders nothing. */
export function PayswapCardFeed(): null {
  const platform = useOptionalPlatform();
  useEffect(() => {
    if (!platform?.onPayswapCard) return;
    return platform.onPayswapCard(payswapCardStore.apply);
  }, [platform]);
  return null;
}

/** The cards and their outcomes, laid out in flow wherever the host mounts them. */
export function PayswapAuthorizationCards({ sessionId = null }: { sessionId?: string | null } = {}): React.ReactNode {
  const { cards, settlements } = usePayswapCards();
  const platform = useOptionalPlatform();
  const resolve = useCallback(
    async (payload: PayswapAuthorizationCardPayload, decision: "approve" | "deny") => {
      try {
        const verdict = await platform?.payswapResolveApproval?.({
          proposalId: payload.proposalId,
          challengeId: payload.challenge.challengeId,
          challengeSecret: payload.challenge.secret,
          decision,
        });
        // dismissed 推送是权威；这里只做冗余移除（approved/denied → 卡已完成使命）。
        if (
          verdict &&
          typeof verdict === "object" &&
          "status" in verdict &&
          (verdict.status === "approved" || verdict.status === "denied")
        ) {
          payswapCardStore.apply({ kind: "payswap-card-dismissed", proposalId: payload.proposalId });
        }
      } catch {
        // IPC 失败不撤卡 —— pending 的权威在 main；推送会同步真实状态。
      }
    },
    [platform],
  );
  const visibleCards = [...cards.values()].filter(item => cardVisibleInTask(item, sessionId));
  const visibleResults = [...settlements.values()].filter(item => cardVisibleInTask(item, sessionId));
  const regionRef = useRef<HTMLDivElement | null>(null);
  const firstItem = visibleCards[0]?.proposalId ?? visibleResults[0]?.proposalId;
  useEffect(() => {
    const region = regionRef.current;
    if (!region || !firstItem) return;
    // 只在首张卡变化时重置列表。操作区固定在卡内，缩窗不依赖首次挂载时的滚动位置。
    region.scrollTop = 0;
    region.scrollIntoView({ block: "nearest" });
  }, [firstItem]);
  if (!firstItem) return null;
  return (
    <div
      ref={regionRef}
      data-testid="payswap-authorization-cards"
      className="flex max-h-[min(46dvh,400px)] w-full shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain"
    >
      {visibleCards.map((payload) => (
        <PayswapAuthorizationCard key={payload.proposalId} payload={payload} onResolve={resolve} />
      ))}
      {visibleResults.map((settlement) => (
        <PayswapCardSettlementNotice key={"settled:" + settlement.proposalId} settlement={settlement} />
      ))}
    </div>
  );
}

/** The name the card component has had since D12.7; it is the in-flow list now. */
export const PayswapAuthorizationCardHost = PayswapAuthorizationCards;

function PayswapAuthorizationCard({
  payload,
  onResolve,
}: {
  payload: PayswapAuthorizationCardPayload;
  onResolve: (payload: PayswapAuthorizationCardPayload, decision: "approve" | "deny") => void;
}): React.ReactNode {
  const { intl } = useZCodeIntl();
  const { checkout, amount, expiresAt, source } = payload.authorization;
  const presentation = payload.presentation;
  const merchant = source.accountId.length > 4 ? "••••" + source.accountId.slice(-4) : "••••";
  const busyRef = useRef(false);
  const approveLabel =
    payload.options.find((option) => option.optionId === "approve")?.label ?? "Approve";
  const denyLabel = payload.options.find((option) => option.optionId === "deny")?.label ?? "Deny";
  const label = (key: string, values?: Record<string, string | number>) => intl.formatMessage({ id: key }, values);

  const handleClick = (decision: "approve" | "deny") => {
    if (busyRef.current) return; // 单发：一次性 challenge 不接受连击。
    busyRef.current = true;
    onResolve(payload, decision);
  };

  return (
    <section
      data-testid="payswap-authorization-card"
      className="pointer-events-auto flex max-h-[min(46dvh,400px)] min-w-0 shrink-0 flex-col [overflow-wrap:anywhere] rounded-xl border border-border bg-surface px-3 py-2.5 shadow-lg"
      aria-live="polite"
      aria-label={label("payswap.card.title")}
    >
      <h2 className="text-ui-sm font-semibold text-foreground">{label("payswap.card.title")}</h2>
      {/* host 计算的摘要行（permission-prompt 的 summary 同位 —— 内容 origin = host）。 */}
      <p data-testid="payswap-card-summary" className="mt-0.5 text-ui-sm text-foreground">
        {payswapCardHeadline(payload, label)}
      </p>
      <div
        data-testid="payswap-card-terms"
        tabIndex={0}
        role="region"
        aria-label={label("payswap.card.title")}
        className="min-h-0 overflow-y-auto overscroll-contain"
      >
        <dl className="mt-2 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @min-[540px]/composer:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-ui-sm">
          {presentation ? (
            payswapCardRows({ ...payload, presentation }, label).map((row) => (
              <Row key={row.testId} {...row} />
            ))
          ) : (
            <>
              <dt className="text-foreground-subtle">{label("payswap.card.amount")}</dt>
              <dd data-testid="payswap-card-amount" className="font-semibold text-foreground">
                {amount.value} {amount.currency}
              </dd>
              <dt className="text-foreground-subtle">
                {label(checkout ? "payswap.card.testMerchant" : "payswap.card.recipient")}
              </dt>
              <dd className="min-w-0 text-foreground">
                {checkout ? merchant : payload.authorization.recipient.recipientId}
              </dd>
              <dt className="text-foreground-subtle">{label("payswap.card.purpose")}</dt>
              <dd className="min-w-0 text-foreground">{payload.authorization.purpose}</dd>
              <dt className="text-foreground-subtle">
                {label(checkout ? "payswap.card.addedFee" : "payswap.card.fees")}
              </dt>
              <dd className="text-foreground">
                {payload.authorization.fees.maxTotalFees} {amount.currency}
              </dd>
            </>
          )}
          {checkout && (
            <>
              <dt className="text-foreground-subtle">{label("payswap.card.stripeFee")}</dt>
              <dd>{label("payswap.card.unquoted")}</dd>
            </>
          )}
          {!presentation && (
            <>
              <dt className="text-foreground-subtle">{label("payswap.card.expires")}</dt>
              <dd>
                <time data-testid="payswap-checkout-expiry" dateTime={new Date(expiresAt).toISOString()}>
                  {new Date(expiresAt).toLocaleString()}
                </time>
              </dd>
            </>
          )}
        </dl>
        {checkout && (
          <p className="mt-2 text-ui-sm text-foreground" data-testid="payswap-checkout-instructions">
            {label("payswap.card.nextStep")}
          </p>
        )}
      </div>
      <div className="mt-2.5 flex shrink-0 flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="payswap-card-deny"
          onClick={() => {
            handleClick("deny");
          }}
        >
          {denyLabel}
        </Button>
        <Button
          type="button"
          variant="default"
          data-testid="payswap-card-approve"
          onClick={() => {
            handleClick("approve");
          }}
        >
          {approveLabel}
        </Button>
      </div>
    </section>
  );
}

function Row({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <>
      <dt className="text-foreground-subtle">{label}</dt>
      <dd data-testid={testId} className="min-w-0 text-foreground">
        {value}
      </dd>
    </>
  );
}

/** What the host did with a decided card — one line where the card was, until dismissed. */
function PayswapCardSettlementNotice({ settlement }: { settlement: PayswapCardSettlement }): React.ReactNode {
  const { intl } = useZCodeIntl();
  const label = (key: string) => intl.formatMessage({ id: key });
  return (
    <section
      data-testid="payswap-card-settled"
      data-outcome={settlement.outcome}
      className="flex max-h-[min(46dvh,400px)] min-w-0 shrink-0 flex-col [overflow-wrap:anywhere] rounded-xl border border-border bg-surface px-3 py-2.5 text-ui-sm text-foreground"
      aria-live="polite"
    >
      <p className="font-semibold">{label("payswap.card.settled." + settlement.outcome)}</p>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        <p className="mt-0.5">{settlement.message}</p>
        {settlement.paymentReference ? (
          <p className="mt-0.5 text-foreground-subtle">
            {intl.formatMessage({ id: "payswap.card.reference" }, { reference: settlement.paymentReference })}
          </p>
        ) : null}
      </div>
      <div className="mt-2 flex shrink-0 justify-end">
        <Button
          type="button"
          variant="outline"
          data-testid="payswap-card-settled-dismiss"
          onClick={() => payswapCardStore.dismiss(settlement.proposalId)}
        >
          {label("payswap.card.dismiss")}
        </Button>
      </div>
    </section>
  );
}
