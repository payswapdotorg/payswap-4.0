/**
 * PaySwap P8 §6 —— 写面续接半的切片（从 writeExecutionFace.ts 抽出，严守
 * architecture-policy maxFileLines ≤ 800；法则全文住 writeExecutionFace.ts 的
 * 模块头 —— 本文件只是续接阶段一/二 + intent 绑定投影的实现切片，无独立法则）。
 *
 * 切片纪律（与 account-reader-bridge-client.ts 的抽取先例同款）：宿主链按序组合
 * 不变；切片只被 writeExecutionFace.ts 消费（desktop main 的唯一写面 1:1 不变）。
 */

import type {
  PayswapAuthorizationTuple,
  PayswapGrantLedger,
  PayswapGrantRecord,
  PayswapOperationRequest,
  PayswapProposalContinuationRequest,
  PayswapProposalRecord,
  PayswapProviderId,
  PayswapSubmitProviderWriteParams,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  isPayswapProposalContinuationRequest,
  parsePayswapProviderId,
  payswapTupleDigest,
} from "@zcode/shared/payswap";

/** Both proposal continuations and full requests must match the card, including
 * fields that the provider operation name alone cannot distinguish. */
export function matchesCheckoutApproval(
  tuple: PayswapAuthorizationTuple,
  request: PayswapOperationRequest,
  account: { providerId: string; mode: string; status: string },
  currentFeeCeiling: string | undefined,
): boolean {
  const terms = tuple.checkout;
  const subject = request.subject;
  // P8.3：an installed adapter's approval names its release; the request must be that
  // provider's, for the approved account, in test mode, for the approved money.
  if (tuple.release !== undefined) {
    const base = request.provider === tuple.release.providerId &&
      account.providerId === tuple.release.providerId && account.status === "connected" &&
      account.mode === "test" && request.account.connectionId === tuple.source.connectionId &&
      request.account.providerAccountId === tuple.source.accountId;
    if (!base) return false;
    if (request.operation === "collections.create") {
      return subject.kind === "new_collection" &&
        subject.money?.value === tuple.amount.value && subject.money.currency === tuple.amount.currency &&
        subject.payerContactRef === tuple.payerContactRef &&
        request.fees.amount.currency === tuple.amount.currency &&
        request.fees.amount.value === tuple.fees.maxTotalFees && currentFeeCeiling === tuple.fees.maxTotalFees &&
        request.fees.basis === (tuple.fees.maxTotalFees === "0.00" ? "none" : "host-estimated");
    }
    if (request.operation === "collections.confirm") {
      return subject.kind === "existing_object" && tuple.target !== undefined &&
        subject.object.canonicalKind === tuple.target.canonicalKind &&
        subject.object.providerObjectId === tuple.target.providerObjectId &&
        subject.money === undefined;
    }
    if (request.operation === "refunds.create") {
      return subject.kind === "existing_object" && tuple.target !== undefined &&
        subject.object.canonicalKind === tuple.target.canonicalKind &&
        subject.object.providerObjectId === tuple.target.providerObjectId &&
        subject.money?.value === tuple.amount.value && subject.money.currency === tuple.amount.currency;
    }
    return false;
  }
  if (tuple.target && request.operation === "refunds.create") {
    return request.provider === account.providerId && account.status === "connected" && account.mode === "test" &&
      request.account.connectionId === tuple.source.connectionId && request.account.providerAccountId === tuple.source.accountId &&
      subject.kind === "existing_object" && subject.object.canonicalKind === tuple.target.canonicalKind &&
      subject.object.providerObjectId === tuple.target.providerObjectId &&
      subject.money?.value === tuple.amount.value && subject.money.currency === tuple.amount.currency;
  }
  if (!terms) return !(request.provider === "stripe" && request.operation === "collections.create");
  return request.operation === "collections.create" && request.provider === terms.provider &&
    account.providerId === terms.provider && account.status === "connected" && account.mode === "test" &&
    request.environment === terms.environment && request.account.connectionId === tuple.source.connectionId &&
    request.account.providerAccountId === tuple.source.accountId && subject.kind === "new_collection" &&
    subject.captureMethod === terms.captureMethod && subject.money?.value === tuple.amount.value &&
    subject.money.currency === tuple.amount.currency && terms.usage === "single" && terms.feeScope === "payswap" &&
    tuple.fees.maxTotalFees === "0.00" && currentFeeCeiling === tuple.fees.maxTotalFees &&
    request.fees.basis === "none" && request.fees.amount.value === tuple.fees.maxTotalFees &&
    request.fees.amount.currency === tuple.amount.currency;
}

/** 续接解析的阶段一产物（发现/绑定/规划所需全部权威事实 —— 无请求可自供字段）。 */
export interface PayswapResolvedProposalContinuation {
  readonly tuple: PayswapAuthorizationTuple;
  readonly grant: PayswapGrantRecord;
  readonly proposal: PayswapProposalRecord;
}

type PayswapProposalContinuationResolution =
  | { readonly kind: "resolved"; readonly continuation: PayswapResolvedProposalContinuation }
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  | { readonly kind: "approval_required"; readonly message: string };

/**
 * 阶段一（发现之前）：proposalId → 在册 proposal → 其铸造的 grant → 权威 tuple。
 * - 未知 proposalId = typed `continuation_proposal_unknown`（永不猜测、永不部分展开）。
 * - pending = `approval_required` 结局（人的决定还没发生 —— 永不执行）；
 *   denied / invalidated = typed `approval_denied`；已过期 = `approval_expired`。
 * - approved 必须能在账本找到同一 tupleDigest + 同一 principal 的 grant（单一铸造
 *   路径的产物）—— 找不到 = `continuation_grant_missing`（诚实拒绝，绝不借用他人
 *   授权）。grant 过期同样答 `approval_expired`。
 * - 本 MVP 的续接只受理 direct 决策路径（授权面只对 direct 路径发卡），tuple 必带
 *   intent 绑定；缺席 = `continuation_intent_missing`。
 */
export function resolveProposalContinuation(input: {
  readonly request: PayswapProposalContinuationRequest;
  readonly proposals: readonly PayswapProposalRecord[];
  readonly grantLedger: PayswapGrantLedger;
  readonly nowMs: number;
}): PayswapProposalContinuationResolution {
  const proposal = input.proposals.find((row) => row.proposalId === input.request.proposalId);
  if (proposal === undefined) {
    return {
      kind: "refused",
      code: "continuation_proposal_unknown",
      message:
        "no proposal with the referenced identifier exists in this host session; " +
        "request authorization again and submit only the proposal it returns",
    };
  }
  if (proposal.status === "pending") {
    if (proposal.expiresAt <= input.nowMs) {
      return {
        kind: "refused",
        code: "approval_expired",
        message: "the referenced proposal has expired without a decision; request authorization again",
      };
    }
    return {
      kind: "approval_required",
      message:
        "the referenced proposal is still awaiting the customer's decision on the authorization card; " +
        "submit again only after it has been approved",
    };
  }
  if (proposal.status === "denied" || proposal.status === "invalidated") {
    return {
      kind: "refused",
      code: "approval_denied",
      message: "the referenced proposal was denied or invalidated; request authorization again",
    };
  }
  const grant = input.grantLedger
    .records()
    .filter(
      (row) =>
        row.tupleDigest === proposal.tupleDigest && row.principal === proposal.issuingPrincipal,
    )
    .at(-1);
  if (grant === undefined) {
    return {
      kind: "refused",
      code: "continuation_grant_missing",
      message:
        "the referenced proposal was approved but no grant was minted for it in this host session; " +
        "request authorization again",
    };
  }
  if (input.nowMs >= grant.expiresAt) {
    return {
      kind: "refused",
      code: "approval_expired",
      message: "the grant behind the referenced proposal has expired; request authorization again",
    };
  }
  if (proposal.tuple.intent === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal carries no intent binding and cannot be continued",
    };
  }
  return { kind: "resolved", continuation: { tuple: proposal.tuple, grant, proposal } };
}

/**
 * The provider a proposal continuation may carry, from the tuple alone: a built-in PSP's
 * id, or a namespaced id the tuple names a release for (P8.3 — the approval was bound to
 * the reviewed release before the card was shown). A user-added provider the tuple names
 * no release for is null: nothing reviewed stands behind it. Whether that release is the
 * one running now is asked of the record afterwards (`installedApprovalRefusal`).
 */
export function continuationProviderOf(tuple: PayswapAuthorizationTuple): PayswapProviderId | null {
  const tupleLeg = tuple.route.legs[0];
  if (tupleLeg === undefined) return null;
  const identity = parsePayswapProviderId(tupleLeg.provider);
  if (identity === null) return null;
  if (identity.kind === "core") return identity.providerId;
  const release = tuple.release;
  return release !== undefined && release.providerId === tupleLeg.provider ? identity.providerId : null;
}

/**
 * 阶段二（绑定/连接事实之后）：把续接的权威事实物化为全量请求 —— 与绑定裁决、
 * 规划门、saga 消费的形状逐字段同源（tuple/decision leg/grant），无一字段来自聊天侧。
 * 本 MVP 受理 `collections.create`（automatic 捕获 —— 托管 checkout 路径，J-FIX-13/16/17
 * 的唯一 New Task 收款面）；其余操作 = typed `continuation_operation_unsupported`
 * （诚实拒绝，绝不从 tuple 反推它没携带的事实，如退款目标对象）。
 */
export function buildContinuationRequest(input: {
  readonly continuation: PayswapResolvedProposalContinuation;
  readonly routeId: string;
  readonly legProviderOperation: string;
  readonly legCapabilityRevision: number;
  readonly legProviderId: string;
  readonly environment: "sandbox" | "live";
  readonly requestedAt: string;
}): { readonly kind: "ok"; readonly request: PayswapOperationRequest } | {
  readonly kind: "refused";
  readonly code: string;
  readonly message: string;
} {
  const { continuation } = input;
  // P8 M3：refunds.create 续接与 collections.create 同栈（shared CONTRACT "A refund
  // names the payment it returns"）—— tuple 携 target 原支付绑定，主体物化为
  // existing_object；其余操作仍 typed 拒绝（绝不从 tuple 反推它没携带的事实）。
  const capture = input.legProviderOperation === "collections.confirm";
  const refund = input.legProviderOperation === "refunds.create";
  if (input.legProviderOperation !== "collections.create" && !capture && !refund) {
    return {
      kind: "refused",
      code: "continuation_operation_unsupported",
      message: `proposal continuation is provisioned for collections.create, collections.confirm and refunds.create only (got '${input.legProviderOperation}')`,
    };
  }
  const tupleLeg = continuation.tuple.route.legs[0];
  if (tupleLeg === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's authorization tuple carries no route leg",
    };
  }
  if (continuation.tuple.intent === undefined) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's authorization tuple carries no intent binding",
    };
  }
  // 退款必须绑定原支付：绑定在授权面发卡前完成（tuple digest 之内）—— 续接面只
  // 物化它，绝不在执行时发明目标；缺失 = typed 拒绝。
  const boundTarget = refund || capture ? continuation.tuple.target : undefined;
  if (capture && !boundTarget) {
    return {
      kind: "refused",
      code: "continuation_capture_target_missing",
      message: "the referenced proposal's authorization carries no target order and cannot be continued as a capture",
    };
  }
  if (refund && !boundTarget) {
    return {
      kind: "refused",
      code: "continuation_refund_target_missing",
      message: "the referenced proposal's authorization carries no target payment and cannot be continued as a refund",
    };
  }
  // provider 身份法则（契约 6.0.0）：tuple 腿的 wire provider 是宽字符串。内置三家与
  // 点名了 release 的命名空间 provider（P8.3）在此物化为请求的 provider；点名了用户添加
  // 的 provider 却无 release 的 tuple 一律按未知 provider 拒绝 —— 绝不按前缀 / 名字猜 PSP。
  const provider = continuationProviderOf(continuation.tuple);
  if (provider === null) {
    return {
      kind: "refused",
      code: "continuation_provider_unknown",
      message:
        parsePayswapProviderId(tupleLeg.provider) === null
          ? "the referenced proposal's provider is not a provider id"
          : "the referenced proposal names a user-added provider but no release reviewed for it",
    };
  }
  const estimated = input.legProviderOperation === "collections.create" &&
    continuation.tuple.release !== undefined && continuation.tuple.fees.maxTotalFees !== "0.00";
  const request: PayswapOperationRequest = {
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    operation: input.legProviderOperation,
    provider,
    environment: input.environment,
    principal: {
      principalId: continuation.grant.principal,
      workspaceId: continuation.grant.workspaceId,
    },
    account: {
      connectionId: continuation.tuple.source.connectionId,
      providerAccountId: continuation.tuple.source.accountId,
      capabilityRevision: input.legCapabilityRevision,
    },
    // 收款 = new_collection（automatic 捕获）；退款 = existing_object 绑定 tuple 的
    // target 原支付，金额 = tuple 金额（是否 ≤ 剩余可退由执行时的事务门现读裁决）。
    subject: boundTarget
      ? {
          kind: "existing_object",
          object: {
            canonicalKind: boundTarget.canonicalKind,
            providerObjectId: boundTarget.providerObjectId,
          },
          ...(refund ? { money: continuation.tuple.amount } : {}),
        }
      : {
          kind: "new_collection",
          money: continuation.tuple.amount,
          captureMethod: "automatic",
          ...(continuation.tuple.payerContactRef ? { payerContactRef: continuation.tuple.payerContactRef } : {}),
        },
    fees: {
      basis: estimated ? "host-estimated" : "none",
      amount: { value: estimated ? continuation.tuple.fees.maxTotalFees : "0.00", currency: continuation.tuple.amount.currency },
      disclosedAt: input.requestedAt,
    },
    intent: {
      intentId: continuation.tuple.intent.intentId,
      intentRevision: continuation.tuple.intent.intentRevision,
      routeId: input.routeId,
      legId: tupleLeg.legId,
      factsDigest: continuation.tuple.intent.factsDigest,
    },
    authorization: {
      authorizationId: continuation.grant.authorizationId,
      grantId: continuation.grant.authorizationId,
      grantSequence: continuation.grant.sequence,
    },
    approval: {
      approvalId: continuation.proposal.proposalId,
      cardDigest: payswapTupleDigest(continuation.grant.tuple),
    },
    idempotency: { key: tupleLeg.idempotencyKey, derivationVersion: 1 },
    requestedAt: input.requestedAt,
  };
  // 防御性同一性检查（构造面自检 —— 绑定/规划门仍会逐项复核）：
  // tuple 腿的 provider 必须与决策腿一致（授权面同源装配）。
  if (request.provider !== input.legProviderId) {
    return {
      kind: "refused",
      code: "continuation_intent_missing",
      message: "the referenced proposal's provider does not match the authoritative decision leg",
    };
  }
  return { kind: "ok", request };
}

/** 续接（或全量）请求的 intent 绑定投影 —— 发现/覆盖过滤的统一输入。 */
export function intentBindingOf(
  request: PayswapSubmitProviderWriteParams,
  continuation: PayswapResolvedProposalContinuation | null,
): { intentId: string; intentRevision: number; legId: string } {
  if (continuation !== null) {
    const intent = continuation.tuple.intent;
    if (intent === undefined) {
      throw new Error("payswap provider write: continuation without an intent binding");
    }
    const leg = continuation.tuple.route.legs[0];
    if (leg === undefined) {
      throw new Error("payswap provider write: continuation without a route leg");
    }
    return { intentId: intent.intentId, intentRevision: intent.intentRevision, legId: leg.legId };
  }
  if (isPayswapProposalContinuationRequest(request)) {
    throw new Error("payswap provider write: continuation resolution missing");
  }
  return {
    intentId: request.intent.intentId,
    intentRevision: request.intent.intentRevision,
    legId: request.intent.legId,
  };
}


/** (c0) 调用面包装（maxFileLines 切片的一半）：阶段一 refused 臂已在
 * resolveProposalContinuation 答毕 —— 这里按 resolved / fullRequest 两臂物化。
 * 续接在场 = 阶段二 buildContinuationRequest 原样（typed 拒绝透传）；非续接 =
 * 全量请求原样透传（绑定/规划门仍逐项复核）。 */
export function expandContinuationRequest(input: {
  readonly continuation: PayswapResolvedProposalContinuation | null;
  readonly fullRequest: PayswapOperationRequest | undefined;
  readonly routeId: string;
  readonly legProviderOperation: string;
  readonly legCapabilityRevision: number;
  readonly legProviderId: string;
  readonly environment: "sandbox" | "live";
  readonly requestedAt: string;
}): { readonly kind: "ok"; readonly request: PayswapOperationRequest } | {
  readonly kind: "refused";
  readonly code: string;
  readonly message: string;
} {
  if (input.continuation !== null) {
    return buildContinuationRequest({
      continuation: input.continuation,
      routeId: input.routeId,
      legProviderOperation: input.legProviderOperation,
      legCapabilityRevision: input.legCapabilityRevision,
      legProviderId: input.legProviderId,
      environment: input.environment,
      requestedAt: input.requestedAt,
    });
  }
  if (input.fullRequest === undefined) {
    throw new Error("payswap provider write: continuation resolution produced no request");
  }
  return { kind: "ok", request: input.fullRequest };
}
