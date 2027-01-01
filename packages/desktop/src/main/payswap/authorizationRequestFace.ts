import type { PaymentTargetInput } from "./refundTarget.js";
import type { CollectionGuard, ExistingCollection } from "./collectionGuard.js";
import type { PayswapWindowChannel } from "./paymentWindows.js";
/**
 * PaySwap P8 wave J **J-FIX-19**（handoff 2026-12-16 §1 —— `request_authorization`
 * 的 **desktop host face**）：模型经插件工具请求授权 → broker（三码门 + seam）→
 * 桥 → 本 face —— host 在**呈现卡片之前**派生全部绑定事实：
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **属主门先于一切**（accountRuntimeWiring 法则 8 同款）：resolvedScope 的
 *    principalId ≠ 本机 principal = 抛出 → 桥 reader_error。
 * 2. **host 派生，绝不调用方自供**：direct 决策（intentRuntime.directOperationDecision
 *    —— scope 隔离原样）→ 恰一 direct 候选 → route/leg/账户/material terms/digest/
 *    稳定操作键全部由 host 从权威记录派生（J-FIX-15 同源）。调用方只给 intentId。
 * 3. **既有 approval host 发卡**（D12.6）：`issueProposal`（P2+ request_authorization
 *    接线的既定生产路径）—— proposal 铸造 + 卡推送都住 host；本 face 不新增第二个
 *    发卡面。拒绝（tuple_expired / bearer_unavailable / financial_mode_inactive）=
 *    typed 透传。
 * 4. **零凭据 wire**：proposal_issued 面 = 操作身份（intentId/operationKey/digest）
 *    + material terms（金额/币种/用途/provider/环境）；无 URL、无凭据、无 raw provider
 *    面（customer-next-action 同款纪律）。
 * 5. **unknown ≠ failed**：intent_unknown（记录缺席/跨 scope）= typed 拒绝透传
 *    （absence is not disclosure）。
 */

import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_WRITE_OPERATIONS,
  parsePayswapProviderId,
  payswapLegIdempotencyKey,
  type PayswapOperationId,
} from "@zcode/shared/payswap";
import type {
  PayswapAuthorizationTuple,
  PayswapCardPresentation,
  PayswapDesktopCardInstanceTarget,
  PayswapDesktopProposalIssueVerdict,
} from "@zcode/shared/payswap";
import { narrowPayswapSettlementVerdict } from "./writeFaceOutcomeHelpers.js";
import {
  askPayswapInstalledWritePermission,
  readPayswapInstalledApprovalBinding,
  type PayswapInstalledWritePath,
  type PayswapIntentRuntime,
} from "@zcode/services/node";

export interface PayswapRequestAuthorizationContext {
  readonly sessionId: string;
  readonly principalId: string;
  readonly workspaceKey: string;
}

export interface PayswapRequestAuthorizationFaceDependencies {
  readonly collections?: CollectionGuard;
  readonly windowChannel?: PayswapWindowChannel;
  readonly bindWindow?: (proposalId: string, owner: PayswapWindowChannel) => void;
  readonly readReceiptOwner?: () => Promise<string | null>;
  /** direct 决策面（scope 隔离原样 —— J-FIX-15）。 */
  readonly intentRuntime: PayswapIntentRuntime;
  /** 既有 approval host 的发卡半（D12.6 —— 卡推送住 host）。 */
  readonly issueProposal: (input: {
    tuple: PayswapAuthorizationTuple;
    workspaceId: string;
    target: PayswapDesktopCardInstanceTarget;
    presentation?: PayswapCardPresentation;
  }) => PayswapDesktopProposalIssueVerdict;
  /**
   * The card in the merchant's own terms (shared CONTRACT, "The card names what is approved"):
   * the provider's name and the connected account's name, read from the host's records. Absent,
   * or a failed read, leaves the card with the projection alone — never a refusal.
   */
  readonly present?: (input: {
    readonly connectionId: string;
    readonly providerId: string;
    readonly mode: "test" | "live";
    readonly purpose: string;
  }) => Promise<PayswapCardPresentation | null>;
  /**
   * 连接事实读取半（账户 providerAccountId 的权威来源 —— source.accountId；
   * J-FIX-3 同源读回身份）。连接缺席/未连接/读取半缺席 = typed 拒绝（intent_unknown
   * 族 —— absence is not disclosure）。
   */
  readonly resolveConnectionFacts:
    | ((connectionId: string) =>
        | Promise<
            | {
                readonly mode: "test" | "live";
                readonly providerId: string;
                readonly capability: {
                  readonly evidence?: { readonly providerAccountId?: string | null };
                } | null;
              }
            | null
          >
        | {
            readonly mode: "test" | "live";
            readonly providerId: string;
            readonly capability: {
              readonly evidence?: { readonly providerAccountId?: string | null };
            } | null;
          }
        | null)
    | null;
  /**
   * P8 M3（shared CONTRACT "A refund names the payment it returns"）：退款目标解析半
   * —— face 以商户对话点名的 provider reference 在宿主自己的证据账本里找到**本连接**
   * 的已结算原支付。absence/跨账户 = null（face 答 refund_target_unknown —— 模型可以
   * 点名，宿主独自裁决绑定）。
   */
  readonly resolveRefundTarget?:
    | ((input: PaymentTargetInput) => Promise<{ readonly canonicalKind: "charge" | "collection"; readonly providerObjectId: string } | null>)
    | null;
  /** tuple 过期上界（缺省 1h —— 与批准流proposal 语义一致）。 */
  /**
   * PaySwap P8.4: resolve a pending collection on this connection for separate capture
   * (`collections.confirm`). Absent / unknown / already settled = typed `capture_target_unknown`.
   */
  readonly resolveCaptureTarget?:
    | ((input: PaymentTargetInput) => Promise<{ readonly canonicalKind: "collection"; readonly providerObjectId: string } | null>)
    | null;
  readonly tupleTtlMs?: number;
  /**
   * P8.3：已安装 adapter 的写路径（可选；现行运行时有目录时装配）。在位时，发卡前对
   * 命名空间 provider 先问账户许可 —— 未许可不发卡。缺席 = 行为与此前一字不变。
   */
  readonly installedWrites?: PayswapInstalledWritePath;
  /**
   * J-FIX-20（handoff 2026-12-17 §2）：受信卡目标解析 —— 发卡半的 webContentsId 由
   * 宿主按 workspace/session 解析（桌面启动供给的受信窗口面；两窗口/重开窗口后由
   * 同一解析面供给新 id）。null/缺席/非法值 = 不可解析 → **不发卡**（typed 拒绝
   * card_target_unresolved —— 固定窗口 id 永不回到本面；卡永不落到未受信窗口）。
   */
  readonly resolveCardTarget?:
    | ((
        input: { readonly sessionId: string; readonly workspaceKey: string },
      ) => number | null | Promise<number | null>)
    | null;
}

/** 发卡结果的 wire 三臂（per-op 值法则的宿主形状 —— shared schema 单一事实源校验在桥）。 */
export type PayswapRequestAuthorizationWire =
  | ExistingCollection
  | {
      readonly kind: "proposal_issued";
      readonly proposalId: string;
      readonly intentId: string;
      readonly operationKey: string;
      readonly digest: string;
      readonly amount: { readonly value: string; readonly currency: string };
      readonly purpose: string;
      readonly provider: string;
      readonly environment: string;
    }
  | {
      readonly kind: "refused";
      readonly refusal: { readonly code: string; readonly message: string };
    };

export function createPayswapRequestAuthorizationFace(
  deps: PayswapRequestAuthorizationFaceDependencies,
): (
  intentId: string,
  context: PayswapRequestAuthorizationContext,
  original?: { readonly originalPaymentReference?: string },
) => Promise<PayswapRequestAuthorizationWire> {
  return async function requestAuthorization(
    intentId,
    context,
    original,
  ): Promise<PayswapRequestAuthorizationWire> {
    // ---- 属主门（法则 8 同款；先于一切 store/host 触达）----
    if (context.principalId !== PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID) {
      throw new Error(
        "payswap request authorization: the resolved principal does not own the desktop workspace",
      );
    }
    // ---- host 派生 direct 决策（J-FIX-15 同源；scope 隔离原样）----
    const decision = await deps.intentRuntime.directOperationDecision(intentId, context.sessionId, {
      principalId: context.principalId,
      workspaceKey: context.workspaceKey,
    });
    if (decision.kind === "refused") {
      return { kind: "refused", refusal: decision.refusal };
    }
    if (decision.opportunities.length !== 1) {
      return {
        kind: "refused",
        refusal: {
          code: "decision_ambiguous",
          message: "the direct decision face derived an unexpected candidate count",
        },
      };
    }
    const candidate = decision.opportunities[0]!;
    const route = candidate.settlementRoute;
    if (route === null || route.legs.length !== 1) {
      return {
        kind: "refused",
        refusal: {
          code: "decision_route_missing",
          message: "the direct decision carries no single-leg settlement route",
        },
      };
    }
    const leg = route.legs[0]!;
    const obligation = candidate.obligations[0];
    if (obligation === undefined) {
      return {
        kind: "refused",
        refusal: { code: "decision_route_missing", message: "the direct decision carries no obligation" },
      };
    }
    // ---- 账户身份（J-FIX-3 同源读回 providerAccountId）----
    if (leg.payer.kind !== "connected-account") {
      return {
        kind: "refused",
        refusal: {
          code: "decision_route_missing",
          message: "the direct decision leg payer is not a connected account",
        },
      };
    }
    const facts =
      deps.resolveConnectionFacts === null
        ? null
        : await deps.resolveConnectionFacts(leg.payer.connectionId);
    const providerAccountId = facts?.capability?.evidence?.providerAccountId ?? null;
    if (facts === null || providerAccountId === null) {
      return {
        kind: "refused",
        refusal: {
          code: "intent_unknown",
          message: "the sender connection is not connected; no authorized account identity",
        },
      };
    }
    // ---- 授权 tuple（host 派生 —— 调用方永不自供绑定字段）----
    const checkout = leg.providerOperation === "collections.create" && leg.payer.providerId === "stripe";
    const cost = narrowPayswapSettlementVerdict(candidate)?.cost;
    if (facts.providerId !== leg.payer.providerId || (checkout && (
      facts.mode !== "test" || !providerAccountId.trim() || cost?.feeCeilingTotal !== "0.00" ||
      cost.currency !== leg.amount.currency
    ))) {
      return {
        kind: "refused",
        refusal: { code: "checkout_terms_unverified", message: "Cannot verify the Stripe test merchant or PaySwap fee." },
      };
    }
    // ---- P8 M3：退款绑定原支付（shared CONTRACT "A refund names the payment it
    // returns"）—— 商户的对话只点名 provider reference；绑定事实由宿主自己的证据
    // 账本解析（本连接、已结算），unknown = typed 拒绝，绝不出卡。
    const capture = leg.providerOperation === "collections.confirm";
    const refund = leg.providerOperation === "refunds.create";
    const collection = leg.providerOperation === "collections.create";
    const receiptOwner = collection || capture || refund ? await deps.readReceiptOwner?.() : null;
    const reference = original?.originalPaymentReference?.trim() ?? "";
    const targetInput = {
      connectionId: leg.payer.connectionId, providerReference: reference,
      providerId: leg.payer.providerId, providerAccountId, amount: leg.amount,
      owner: receiptOwner, principalId: context.principalId,
    };
    let boundTarget: { readonly canonicalKind: "charge" | "collection"; readonly providerObjectId: string } | undefined;
    if (capture) {
      const resolved =
        reference && deps.resolveCaptureTarget
          ? await deps.resolveCaptureTarget(targetInput)
          : null;
      if (!resolved) {
        return {
          kind: "refused",
          refusal: {
            code: "capture_target_unknown",
            message: reference
              ? `No pending order matching this amount and currency with reference '${reference}' was found on this account; check the order status or name its exact reference first.`
              : "Name the pending order to capture — its provider reference from the receipt — before capture can be requested.",
          },
        };
      }
      boundTarget = resolved;
    }
    if (refund) {
      const resolved =
        reference && deps.resolveRefundTarget
          ? await deps.resolveRefundTarget(targetInput)
          : null;
      if (!resolved) {
        return {
          kind: "refused",
          refusal: {
            code: "refund_target_unknown",
            message: reference
              ? `No eligible, verified payment with reference '${reference}' was found on this account; ask for the payment's exact reference or check its status first.`
              : "Name the original payment to refund — its provider reference from the receipt — before a refund can be requested.",
          },
        };
      }
      boundTarget = resolved;
    }
    // ---- P8.3：已安装 adapter 的账户许可先于发卡 ----
    // 命名空间 provider：release 现行且服务该 write、账户许可了该 write 与其 lookup ——
    // 任一否 = typed 拒绝，不发卡（商户不会被要求批准一笔账户未许可的操作）。零 provider
    // 触达。许可不是授权：发卡之后仍过写面的规划门 / grant / 批准。
    // 任何非内置 provider（命名空间 id，或根本解析不出的 id —— 同样 fail-closed）都先问许可。
    const installedLeg = parsePayswapProviderId(leg.payer.providerId)?.kind !== "core";
    if (installedLeg && deps.installedWrites !== undefined) {
      // 决策腿的操作是宽字符串：只有可执行写操作才去问许可，其余诚实按未服务拒绝。
      const operation = (PAYSWAP_WRITE_OPERATIONS as readonly string[]).includes(leg.providerOperation)
        ? (leg.providerOperation as PayswapOperationId)
        : null;
      const permission =
        operation === null
          ? ({ kind: "refused", code: "operation_not_served", message: `the decision leg's operation '${leg.providerOperation}' is not a write this release serves` } as const)
          : await askPayswapInstalledWritePermission(
              deps.installedWrites,
              leg.payer.providerId,
              operation,
              leg.payer.connectionId,
              leg.amount,
            );
      if (permission.kind === "refused") {
        return { kind: "refused", refusal: { code: permission.code, message: permission.message } };
      }
    }
    // ---- P8.3：批准点名它被审阅时的 release 与安装，先于卡被展示（shared CONTRACT
    // 「The approval names both, before the card is shown」）。命名空间 provider 的 tuple
    // 携记录此刻的 release 与 barrier；两者都在 tuple digest 里 —— 因而在 grant 与卡里。
    // release 在许可与发卡之间停了、或宿主未装配写路径 = 不发卡（无法点名的批准不出卡）。
    const binding = installedLeg
      ? deps.installedWrites === undefined
        ? null
        : readPayswapInstalledApprovalBinding(deps.installedWrites, leg.payer.providerId)
      : undefined;
    if (installedLeg && binding === null) {
      return {
        kind: "refused",
        refusal: {
          code: "release_not_running",
          message: `'${leg.payer.providerId}' is not running; no card can name the release it was reviewed under`,
        },
      };
    }
    const nowMs = Date.now();
    const choice = deps.intentRuntime.collectionChoice?.(intentId, context);
    if (choice && (choice.routeId !== route.routeId || choice.accountId !== providerAccountId ||
        choice.expiresAt <= nowMs || !installedLeg || facts.mode !== "test")) {
      return { kind: "refused", refusal: {
        code: "collection_quote_changed", message: "Review current prices and the receiving account before requesting approval.",
      } };
    }
    const operationKey = payswapLegIdempotencyKey(
      { intentId: obligation.intentId, intentRevision: obligation.intentRevision },
      leg.legId,
    );
    const merchantReference = collection
      ? deps.intentRuntime.merchantReference?.(intentId, context) : undefined;
    const payerContactRef = collection
      ? deps.intentRuntime.payerContactRef?.(intentId, context) : undefined;
    const tuple: PayswapAuthorizationTuple = {
      ...(merchantReference === undefined ? {} : { merchantReference }),
      ...(payerContactRef === undefined ? {} : { payerContactRef }),
      ...(receiptOwner ? { receiptOwner } : {}),
      principal: context.principalId,
      source: { connectionId: leg.payer.connectionId, accountId: providerAccountId },
      // 直连收款类（J-FIX-3 权威主体）：接收方 = 本机 principal（商户自收款无对手方）。
      recipient: { recipientId: context.principalId, evidenceRef: "provider-read-back" },
      amount: leg.amount,
      purpose: leg.eligibilityQuery.constraints.purpose ?? "business_payment",
      route: {
        legs: [
          {
            legId: leg.legId,
            provider: facts.providerId,
            recipientId: context.principalId,
            amount: leg.amount.value,
            currency: leg.amount.currency,
            idempotencyKey: operationKey,
          },
        ],
      },
      ...(checkout ? {
        checkout: {
          provider: "stripe", environment: "sandbox", usage: "single", captureMethod: "automatic", feeScope: "payswap",
        } as const,
      } : {}),
      ...(boundTarget ? { target: boundTarget } : {}),
      fees: { maxTotalFees: cost?.feeCeilingTotal ?? "0.00" },
      intent: {
        intentId: obligation.intentId,
        intentRevision: obligation.intentRevision,
        factsDigest: obligation.factsDigest,
      },
      ...(binding === null || binding === undefined ? {} : binding),
      expiresAt: Math.min(nowMs + (deps.tupleTtlMs ?? 3_600_000), choice?.expiresAt ?? Infinity),
    };
    // ---- 受信卡目标（J-FIX-20 §2：webContentsId 由宿主解析 —— 固定 id 永不回到本面）----
    // The card in the merchant's own terms: the host's records name the provider and the
    // account; the booking and the purpose come from the tuple. A failed read costs the card
    // its names, never its issuance.
    const presentation = await deps.present?.({
      connectionId: leg.payer.connectionId,
      providerId: facts.providerId,
      mode: facts.mode,
      purpose: tuple.purpose,
    }).then(
      (found) => (found ? { ...found, ...(merchantReference ? { booking: merchantReference } : {}) } : null),
      () => null,
    ).then((found) =>
      // A refund card names the payment it returns, in the reference the merchant
      // already knows from the receipt (shared CONTRACT, "A refund names the payment").
      found && boundTarget ? { ...found, original: reference, ...(capture ? { action: "capture" as const } : {}) } : found,
    );
    const cardTargetWebContentsId =
      deps.resolveCardTarget === undefined || deps.resolveCardTarget === null
        ? null
        : await deps.resolveCardTarget({
            sessionId: context.sessionId,
            workspaceKey: context.workspaceKey,
          });
    if (((merchantReference && deps.collections) || (boundTarget && deps.readReceiptOwner)) &&
        (!receiptOwner || receiptOwner !== (await deps.readReceiptOwner?.()))) {
      return { kind: "refused", refusal: {
        code: "collection_check_unavailable", message: "Sign in as the same merchant to verify the payment.",
      } };
    }
    if (
      typeof cardTargetWebContentsId !== "number" ||
      !Number.isInteger(cardTargetWebContentsId) ||
      cardTargetWebContentsId < 1 ||
      (deps.windowChannel && deps.windowChannel.resolve(context) !== cardTargetWebContentsId)
    ) {
      // 属主窗口不可解析 → 不发卡（无 proposal、无 challenge、无卡面 —— 不落到猜测的窗口）。
      return {
        kind: "refused",
        refusal: {
          code: "card_target_unresolved",
          message:
            "the trusted card window for the originating workspace/session could not be resolved; no card was issued",
        },
      };
    }
    // ---- 既有 approval host 发卡（D12.6 —— 卡推送住 host）----
    if (merchantReference && deps.collections) {
      const existing = deps.collections.beforeCard(tuple, facts.mode, context.workspaceKey);
      if (existing) return existing;
    }
    const issued = deps.issueProposal({
      tuple,
      workspaceId: context.workspaceKey,
      target: {
        kind: "card_instance",
        webContentsId: cardTargetWebContentsId,
        principal: context.principalId,
        // The task that asked: the host continues the approved request in it.
        sessionId: context.sessionId,
      },
      ...(presentation ? { presentation } : {}),
    });
    if (issued.status === "issue_refused") {
      return {
        kind: "refused",
        refusal: { code: `proposal_${issued.reason}`, message: "the approval host refused to issue the proposal" },
      };
    }
    deps.windowChannel?.issued(context, operationKey, issued.proposalId);
    if (deps.windowChannel) deps.bindWindow?.(issued.proposalId, deps.windowChannel);
    // ---- 零凭据 wire（操作身份 + material terms）----
    return {
      kind: "proposal_issued",
      proposalId: issued.proposalId,
      intentId: obligation.intentId,
      operationKey,
      digest: obligation.factsDigest,
      amount: leg.amount,
      purpose: tuple.purpose,
      provider: facts.providerId,
      environment: facts.mode,
    };
  };
}
