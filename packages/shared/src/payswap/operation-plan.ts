/**
 * PaySwap P8 — 写操作的**规划面**（不是执行面）。
 *
 * 法则（normative）：
 * - **本模块不执行任何东西**（P8 review Finding 2）：不消费 grant、不派发 provider、
 *   不写证据。授权消费与执行属于 P7 既有执行引擎 —— `PayswapGrantLedger.authorizeOperation`
 *   （原子消费）与 `PayswapExecutionSaga.executeRoute`（懒惰逐 payer 授权、保序提交、
 *   证据入账）。P8 的 provider adapter 实现 P7 的 `PayswapExecutionLegPort`，因此只有
 *   **一条**执行路径。在此另建执行器即违约。
 * - **规划是纯函数**：同样的 request + host 事实 → 同样的 submission 或同样的 typed 拒绝；
 *   无 IO、无时钟、无随机。
 * - **环境由 host 派生，请求无权选择**（Finding 3）：请求里的 `environment` 只是断言，
 *   与 host 从连接/凭证记录读到的环境不一致即 `environment_mismatch`；能力门用 host 的值。
 * - **模型供的任何权威都被复核**：principal / connected account / 收款方核验 / 费用报价 /
 *   审批裁决全部以 host 事实为准。
 * - **幂等键必须可复算**（Finding 5 的静态半边）：host 依 P7-A 派生法则从精确的 grant
 *   tuple 重算，与请求里的 key 不一致即 `idempotency_key_not_derived` —— 模型不能自带
 *   一个新 key 来「绕开」重放识别。
 * - **只能规划写操作**：读操作留在既有读路径；请求契约本身已不含读操作。
 */

import {
  evaluatePayswapOperationCapability,
  type PayswapCapabilityRecordView,
  type PayswapOperationRefusalCode,
  type PayswapResolvedBeneficiary,
  type PayswapResolvedTransaction,
} from "./operation-capability.js";
import type {
  PayswapConnectedAccountRef,
  PayswapIntentBinding,
  PayswapOperationRequest,
  PayswapPrincipalRef,
  PayswapProviderSubmission,
} from "./operation-contract.js";
import {
  PAYSWAP_OPERATION_REQUIREMENTS,
  type PayswapOperationEnvironment,
  type PayswapOperationId,
} from "./operation-ids.js";
import { isPayswapInstallationBarrier, type PayswapProviderAdapterRegistry } from "./operation-adapter.js";
import type { PayswapMoney } from "./parties.js";
import {
  parsePayswapExtensionReleaseRef,
  parsePayswapProviderId,
  type PayswapExtensionReleaseRef,
} from "./provider-identity.js";

export const PAYSWAP_PLAN_REFUSAL_CODES = [
  "principal_mismatch",
  "account_mismatch",
  /** 请求声明的环境与 host 从连接记录派生的环境不符。 */
  "environment_mismatch",
  "operation_not_executable",
  "idempotency_key_not_derived",
  "approval_missing",
  "approval_denied",
  "approval_expired",
  "approval_digest_mismatch",
  "adapter_missing",
  "adapter_operation_not_supported",
] as const;
export type PayswapPlanRefusalCode = (typeof PAYSWAP_PLAN_REFUSAL_CODES)[number];

export type PayswapPlanRefusal = PayswapPlanRefusalCode | PayswapOperationRefusalCode;

export const PAYSWAP_PLAN_STAGES = [
  "identity",
  "environment",
  "capability",
  "approval",
  "idempotency",
  "adapter",
] as const;
export type PayswapPlanStage = (typeof PAYSWAP_PLAN_STAGES)[number];

export type PayswapApprovalVerdict =
  | { readonly kind: "approved" }
  | { readonly kind: "missing" }
  | { readonly kind: "denied" }
  | { readonly kind: "expired" }
  | { readonly kind: "digest_mismatch" };

/**
 * host 侧解析出的事实 —— 模型永远不提供其中任何一项。环境、账户国、收款方核验、
 * 费用报价、意图目的码、审批裁决、当前 attempt 全部来自 host 的存储与 P7 账本。
 */
export interface PayswapWriteHostContext {
  readonly principal: PayswapPrincipalRef;
  readonly account: PayswapConnectedAccountRef;
  /** host 从连接记录与凭证存储派生的环境；请求只能断言，不能选择。 */
  readonly environment: PayswapOperationEnvironment;
  readonly accountCountry?: string;
  readonly capability: PayswapCapabilityRecordView | null;
  readonly beneficiary: PayswapResolvedBeneficiary | null;
  /**
   * J-FIX-2 —— 事务绑定证据（reversal 类的**事务级**权威；host 经 provider 对象
   * 只读读回端口解析 —— 模型永远不提供）。`transactionRequired` 由需求表的
   * reversal 类推导（与 beneficiaryRequired 同源同纪律），host 不参与选择。
   */
  readonly transaction?: PayswapResolvedTransaction | null;
  /** host 的费用报价（模型不得填写）。 */
  readonly fee: PayswapMoney | null;
  /**
   * host 解析的权威意图目的码（绑定腿 eligibilityQuery 的 purpose 约束）—— `purpose`
   * 限制的唯一输入；请求没有 purpose 字段（契约 3.0.0 / I24）。
   */
  readonly purpose?: string;
  /** Host-resolved currency for amountless operations such as collections.confirm. */
  readonly currency?: string;
  readonly approval: PayswapApprovalVerdict;
  /** 该 grant 下的第几次提交 —— 由账本/证据决定，不是计数器。 */
  readonly attempt: number;
}

/** P7-A 派生法则的输入面：host 用这些精确事实重算幂等键。 */
export interface PayswapIdempotencyDerivationInput {
  readonly provider: string;
  readonly operation: PayswapOperationId;
  readonly intent: PayswapIntentBinding;
  readonly grantId: string;
  readonly grantSequence: number;
  readonly derivationVersion: number;
}

export interface PayswapWritePlanningInput {
  readonly request: PayswapOperationRequest;
  readonly host: PayswapWriteHostContext;
  /** host 依 P7-A 法则重算 idempotency key（唯一派生通道）。 */
  readonly deriveIdempotencyKey: (input: PayswapIdempotencyDerivationInput) => string;
  /** host 依将要提交的精确元组重算卡片 digest。 */
  readonly computeDisclosureDigest: (input: {
    readonly request: PayswapOperationRequest;
    readonly beneficiary: PayswapResolvedBeneficiary | null;
    readonly fee: PayswapMoney | null;
  }) => string;
  readonly adapters: PayswapProviderAdapterRegistry;
}

export type PayswapWritePlan =
  | { readonly kind: "planned"; readonly submission: PayswapProviderSubmission }
  | {
      readonly kind: "refused";
      readonly code: PayswapPlanRefusal;
      readonly stage: PayswapPlanStage;
      readonly detail?: Readonly<Record<string, unknown>>;
    };

export function planPayswapWrite(input: PayswapWritePlanningInput): PayswapWritePlan {
  const { request, host } = input;

  // ---- 1. identity：host 解析的身份是权威，请求只是断言 ----
  if (
    request.principal.principalId !== host.principal.principalId ||
    request.principal.workspaceId !== host.principal.workspaceId
  ) {
    return refused("principal_mismatch", "identity");
  }
  if (
    request.account.connectionId !== host.account.connectionId ||
    request.account.providerAccountId !== host.account.providerAccountId
  ) {
    return refused("account_mismatch", "identity");
  }

  // ---- 2. environment：host 派生值是唯一权威 ----
  // 请求把 live 连接标成 sandbox（或反之）在这里就断了：能力门读的是 host 的值，
  // adapter 解析用的是 host 的连接记录，模型没有可以拨动的开关。
  if (request.environment !== host.environment) {
    return refused("environment_mismatch", "environment", {
      hostEnvironment: host.environment,
      requestEnvironment: request.environment,
    });
  }

  // ---- 3. 能力门（用 host 的环境、费用、收款方与目的码）----
  const requirement = PAYSWAP_OPERATION_REQUIREMENTS[request.operation as PayswapOperationId];
  if (requirement.kind === "read") {
    // 契约已排除读操作；防御性兜底（旧快照/手工构造的 request）。
    return refused("operation_not_executable", "capability", { operation: request.operation });
  }
  const money = request.subject.money ?? null;
  const capabilityVerdict = evaluatePayswapOperationCapability({
    environment: host.environment,
    operation: request.operation,
    record: host.capability,
    expectedConnectionId: host.account.connectionId,
    expectedProviderId: request.provider,
    expectedRevision: request.account.capabilityRevision,
    ...(money === null ? {} : { money }),
    ...(host.currency === undefined ? {} : { currency: host.currency }),
    ...(host.fee === null ? {} : { fee: host.fee }),
    ...(host.accountCountry === undefined ? {} : { accountCountry: host.accountCountry }),
    ...(host.purpose === undefined ? {} : { purpose: host.purpose }),
    beneficiaryRequired: requirement.requiresBeneficiary,
    beneficiary: host.beneficiary,
    // J-FIX-2：reversal 类（refunds.create）要求事务绑定 —— 信号由需求表推导，
    // 证据由宿主解析（模型没有可拨动的开关）。
    transactionRequired: requirement.kind === "reversal",
    ...(host.transaction === undefined ? {} : { transaction: host.transaction }),
  });
  if (capabilityVerdict.kind === "refused") {
    return {
      kind: "refused",
      code: capabilityVerdict.code,
      stage: "capability",
      detail: {
        ...(capabilityVerdict.restrictionKind === undefined
          ? {}
          : { restrictionKind: capabilityVerdict.restrictionKind }),
        ...(capabilityVerdict.note === undefined ? {} : { note: capabilityVerdict.note }),
      },
    };
  }

  // ---- 4. 审批：host 重算 digest 后比对 ----
  const recomputed = input.computeDisclosureDigest({
    request,
    beneficiary: host.beneficiary,
    fee: host.fee,
  });
  if (recomputed !== request.approval.cardDigest) {
    return refused("approval_digest_mismatch", "approval", {
      recomputedDigest: recomputed,
      presentedDigest: request.approval.cardDigest,
    });
  }
  switch (host.approval.kind) {
    case "missing":
      return refused("approval_missing", "approval");
    case "denied":
      return refused("approval_denied", "approval");
    case "expired":
      return refused("approval_expired", "approval");
    case "digest_mismatch":
      return refused("approval_digest_mismatch", "approval");
    case "approved":
      break;
  }

  // ---- 5. 幂等键必须从精确的 grant tuple 复算得出 ----
  const derivedKey = input.deriveIdempotencyKey({
    provider: request.provider,
    operation: request.operation as PayswapOperationId,
    intent: request.intent,
    grantId: request.authorization.grantId,
    grantSequence: request.authorization.grantSequence,
    derivationVersion: request.idempotency.derivationVersion,
  });
  if (derivedKey !== request.idempotency.key) {
    return refused("idempotency_key_not_derived", "idempotency", {
      note: "the presented idempotency key does not match the key derived from the authorization tuple",
    });
  }

  // ---- 6. adapter 必须在场且声明支持该操作 ----
  const adapter = input.adapters.resolve(request.provider);
  if (adapter === null) return refused("adapter_missing", "adapter");
  if (!input.adapters.supports(request.provider, request.operation)) {
    return refused("adapter_operation_not_supported", "adapter", { operation: request.operation });
  }

  // ---- 7. P8.3：已安装 provider 的规划带它将运行于其上的 release ----
  //      取自这里解析到的 adapter —— 它编译自 installed release 记录；绝不取自请求
  //      （请求面没有这个字段）。adapter 带不出一个与 provider 同 id 的合规 release =
  //      没有可运行它的 adapter；内置 adapter 不得带 release。
  //      安装屏障同理：同一字节包移除后再装是另一次安装 —— 规划带它批准时所依的那一次。
  //      屏障只在发生过移除/撤销后携带（正的安全整数）；内置 adapter 不得携带。
  const release = releaseToCarry(adapter);
  const barrier = adapter.consentBarrier;
  if (
    release === false ||
    (barrier !== undefined && (release === null || !isPayswapInstallationBarrier(barrier)))
  ) {
    return refused("adapter_missing", "adapter");
  }

  return {
    kind: "planned",
    submission: buildSubmission(request, host, money, release, barrier),
  };
}

/**
 * 规划应携带的 release：命名空间 adapter 所携带的那一个（校验形状、与 provider 同 id）；
 * 内置 adapter 恒为 null（规划不带该键）。`false` = 这个 adapter 不可运行任何规划。
 */
function releaseToCarry(adapter: ReturnType<PayswapProviderAdapterRegistry["resolve"]>): PayswapExtensionReleaseRef | null | false {
  if (adapter === null) return false;
  const identity = parsePayswapProviderId(adapter.provider);
  if (identity === null) return false;
  if (identity.kind === "core") {
    return adapter.release === undefined ? null : false;
  }
  const release = parsePayswapExtensionReleaseRef(adapter.release);
  return release === null || release.providerId !== adapter.provider ? false : release;
}

function refused(
  code: PayswapPlanRefusal,
  stage: PayswapPlanStage,
  detail?: Readonly<Record<string, unknown>>,
): PayswapWritePlan {
  return { kind: "refused", code, stage, ...(detail === undefined ? {} : { detail }) };
}

/**
 * 由已通过全部门的请求派生提交命令。adapter 只看到这个对象 —— 没有 raw endpoint
 * 参数、没有凭据、没有「模型认为已核验」的字段。
 */
function buildSubmission(
  request: PayswapOperationRequest,
  host: PayswapWriteHostContext,
  money: PayswapMoney | null,
  release: PayswapExtensionReleaseRef | null,
  consentBarrier: number | undefined,
): PayswapProviderSubmission {
  const object = request.subject.kind === "existing_object" ? request.subject.object : null;
  const captureMethod = request.subject.kind === "new_collection" ? request.subject.captureMethod : null;
  const payerContactRef = request.subject.kind === "new_collection" ? request.subject.payerContactRef?.trim() : undefined;
  return {
    contractVersion: request.contractVersion,
    operation: request.operation as PayswapOperationId,
    provider: request.provider,
    environment: host.environment,
    idempotencyKey: request.idempotency.key,
    attempt: host.attempt,
    connectedAccountId: host.account.connectionId,
    providerAccountId: host.account.providerAccountId,
    principalId: host.principal.principalId,
    // J-FIX-20（handoff 2026-12-17 §2）：durable 属主证据 —— 批准 grant 的工作区
    //（host 权威派生；规划门已先验 request.principal.workspaceId === host 值 ——
    // 请求无权选择属主）。执行状态投影据此圈定可见范围。
    workspaceId: host.principal.workspaceId,
    // P8.3：已安装 provider 的规划带它将运行于其上的 release（第 7 步自 adapter 派生）。
    // 内置 provider 不带该键 —— 其键面与此前一字不变。
    ...(release === null ? {} : { release }),
    // P8.3：以及它批准时所依的那一次安装 —— 已发生过移除/撤销时才携带。
    ...(consentBarrier === undefined ? {} : { consentBarrier }),
    legId: request.intent.legId,
    operationId: `${request.provider}:${request.operation}:${request.intent.legId}`,
    authorizationId: request.authorization.authorizationId,
    route: {
      intentId: request.intent.intentId,
      intentRevision: request.intent.intentRevision,
      routeId: request.intent.routeId,
      legId: request.intent.legId,
    },
    amount: money,
    beneficiary:
      host.beneficiary === null
        ? null
        : {
            beneficiaryId: host.beneficiary.beneficiaryId,
            revision: host.beneficiary.revision,
            providerDestinationId: host.beneficiary.providerDestinationId,
          },
    object,
    captureMethod,
    ...(payerContactRef ? { payerContactRef } : {}),
  };
}
