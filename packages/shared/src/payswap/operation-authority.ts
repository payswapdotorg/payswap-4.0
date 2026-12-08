/**
 * PaySwap P8 — 单一 host 拥有的操作执行权威（十步写路径）。
 *
 * 法则（normative）：
 * - **唯一写路径**：provider worker 只实现 `PayswapProviderAdapter`；账户解析、能力门、
 *   收款方核验、审批绑定、grant 绑定、幂等、证据、读回与对账都在这条链上**一次**实现，
 *   三个 provider 共用。禁止第二个执行引擎（§2.4 / playbook §3）。
 * - **模型供的任何权威都被复核**：principal / connected account 以 host 上下文为准，
 *   与请求不一致即 `principal_mismatch` / `account_mismatch` —— 不是「请求优先」。
 * - **grant 有效性来自 P7 账本**：只读 `records()` 推导，调用方无法传入布尔值。
 * - **幂等身份稳定**：同一 key 的第二次提交只有在指纹相同时才被识别为 duplicate
 *   （回放既有结局，不再提交）；指纹不同即 `replay_detected` 拒绝。
 * - **提交后取证失败不得改写事实**：若 provider 已受理而证据追加被拒，最终状态强制
 *   为 unknown（do-not-resubmit），绝不报 failed。
 * - **unknown 永不重投**：读回用的是同一 idempotency key。
 * - 本函数是 async 的（IO 全经注入端口），除此之外无隐式副作用。
 */

import {
  evaluatePayswapOperationCapability,
  type PayswapCapabilityRecordView,
  type PayswapOperationRefusalCode,
  type PayswapResolvedBeneficiary,
} from "./operation-capability.js";
import { payswapCanonicalDigest } from "./protocols/canonical-digest.js";
import type { PayswapMoney } from "./parties.js";
import type {
  PayswapConnectedAccountRef,
  PayswapOperationRequest,
  PayswapPrincipalRef,
  PayswapProviderSubmission,
} from "./operation-contract.js";
import { PAYSWAP_OPERATION_REQUIREMENTS, type PayswapOperationId } from "./operation-ids.js";
import type { PayswapProviderAdapterRegistry } from "./operation-adapter.js";
import {
  derivePayswapFinalStatus,
  payswapFinalStatusViewOf,
  type PayswapFinalStatusView,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome,
  type PayswapReconciliationVerdict,
} from "./operation-outcome.js";

export const PAYSWAP_AUTHORITY_REFUSAL_CODES = [
  "principal_mismatch",
  "account_mismatch",
  "approval_missing",
  "approval_denied",
  "approval_expired",
  "approval_digest_mismatch",
  "grant_missing",
  "grant_expired",
  "grant_consumed",
  "grant_binding_mismatch",
  "adapter_missing",
  "adapter_operation_not_supported",
  "replay_detected",
  "evidence_append_refused",
] as const;
export type PayswapAuthorityRefusalCode = (typeof PAYSWAP_AUTHORITY_REFUSAL_CODES)[number];

export type PayswapAuthorityRefusal = PayswapAuthorityRefusalCode | PayswapOperationRefusalCode;

export const PAYSWAP_AUTHORITY_STAGES = [
  "identity",
  "beneficiary",
  "capability",
  "approval",
  "grant",
  "replay",
  "dispatch",
  "evidence",
  "readback",
  "reconcile",
] as const;
export type PayswapAuthorityStage = (typeof PAYSWAP_AUTHORITY_STAGES)[number];

/** host 侧解析出的上下文 —— 模型永远不提供它。 */
export interface PayswapHostOperationContext {
  readonly principal: PayswapPrincipalRef;
  readonly account: PayswapConnectedAccountRef;
  readonly accountCountry?: string;
}

export interface PayswapGrantRecordView {
  readonly grantId: string;
  readonly sequence: number;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly expiresAt: number;
  readonly consumedAt?: string;
  readonly tuple: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly factsDigest: string;
  };
}

export interface PayswapGrantLedgerPort {
  records(): readonly PayswapGrantRecordView[];
}

export type PayswapApprovalVerdict =
  | { readonly kind: "approved" }
  | { readonly kind: "missing" }
  | { readonly kind: "denied" }
  | { readonly kind: "expired" }
  | { readonly kind: "digest_mismatch" };

export interface PayswapApprovalPort {
  /** host 用**自己的**卡片状态重算 digest 并比对；审批过期/已消费也在此判定。 */
  verify(params: { readonly approvalId: string; readonly cardDigest: string }): PayswapApprovalVerdict;
}

export interface PayswapCapabilityPort {
  read(connectionId: string): PayswapCapabilityRecordView | null;
}

export interface PayswapRecipientPort {
  current(beneficiaryId: string): PayswapResolvedBeneficiary | null;
}

export interface PayswapEvidenceRecord {
  readonly kind: "operation-fingerprint" | "operation-outcome" | "read-back" | "reconciliation-verdict";
  readonly at: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PayswapEvidencePort {
  append(record: PayswapEvidenceRecord): { readonly status: "appended"; readonly seq: number } | { readonly status: "rejected"; readonly reason: string };
  records(): readonly (PayswapEvidenceRecord & { readonly seq: number })[];
}

export interface PayswapOperationAuthorityDeps {
  readonly grantLedger: PayswapGrantLedgerPort;
  readonly capability: PayswapCapabilityPort;
  readonly recipients: PayswapRecipientPort;
  readonly approvals: PayswapApprovalPort;
  readonly adapters: PayswapProviderAdapterRegistry;
  readonly evidence: PayswapEvidencePort;
  readonly now: () => string;
  /**
   * host 依据**将要提交的精确元组**重算卡片 digest（金额/币种/收款方/费用/条件）。
   * 传入请求里的 digest 与之不等即 `approval_digest_mismatch` —— 金额被改过就
   * 不可能复用旧审批。
   */
  readonly computeDisclosureDigest: (input: {
    readonly request: PayswapOperationRequest;
    readonly beneficiary: PayswapResolvedBeneficiary | null;
  }) => string;
  /** host 计算的费用披露；覆盖请求里的模型侧数值。 */
  readonly quoteFees?: (input: {
    readonly request: PayswapOperationRequest;
  }) => PayswapMoney | null;
}

export type PayswapOperationResult =
  | {
      readonly kind: "refused";
      readonly code: PayswapAuthorityRefusal;
      readonly stage: PayswapAuthorityStage;
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "duplicate";
      readonly operationId: string;
      readonly status: PayswapFinalStatusView;
      readonly evidenceSeqs: readonly number[];
    }
  | {
      readonly kind: "completed";
      readonly operationId: string;
      readonly status: PayswapFinalStatusView;
      readonly submission: PayswapProviderSubmitOutcome;
      readonly readBack: PayswapReadBackOutcome | null;
      readonly verdict: PayswapReconciliationVerdict | null;
      readonly contradiction: boolean;
      readonly evidenceSeqs: readonly number[];
    };

export interface PayswapOperationAuthority {
  execute(
    request: PayswapOperationRequest,
    host: PayswapHostOperationContext,
  ): Promise<PayswapOperationResult>;
}

export function createPayswapOperationAuthority(
  deps: PayswapOperationAuthorityDeps,
): PayswapOperationAuthority {
  return {
    async execute(request, host): Promise<PayswapOperationResult> {
      const requirement = PAYSWAP_OPERATION_REQUIREMENTS[request.operation as PayswapOperationId];
      const operationId = `${request.provider}:${request.operation}:${request.idempotency.key.slice(0, 12)}`;
      const operationMoney = moneyOf(request);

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

      // ---- 2. 收款方：只用 host 的当前投影（含 revision 乐观锁）----
      // 先于能力门求值：能力门的 verified / payoutEligible 判断必须以 host 解析出的
      // 当前收款方为输入，而不是等门后再补。
      let beneficiary: PayswapResolvedBeneficiary | null = null;
      if (request.subject.kind === "outbound") {
        const current = deps.recipients.current(request.subject.beneficiary.beneficiaryId);
        if (current === null) return refused("beneficiary_missing", "beneficiary");
        if (current.revision !== request.subject.beneficiary.revision) {
          return refused("beneficiary_revision_stale", "beneficiary", {
            expected: current.revision,
            received: request.subject.beneficiary.revision,
          });
        }
        if (!current.verified) return refused("beneficiary_unverified", "beneficiary");
        beneficiary = current;
      }

      // ---- 3. 能力门（含 live gate、证据版本、收款方可用性）----
      const capabilityRecord = deps.capability.read(host.account.connectionId);
      const capabilityVerdict = evaluatePayswapOperationCapability({
        environment: request.environment,
        operation: request.operation,
        record: capabilityRecord,
        expectedConnectionId: host.account.connectionId,
        expectedProviderId: request.provider,
        expectedRevision: request.account.capabilityRevision,
        ...(operationMoney === null ? {} : { money: operationMoney }),
        ...(host.accountCountry === undefined ? {} : { accountCountry: host.accountCountry }),
        beneficiaryRequired: requirement.requiresBeneficiary,
        beneficiary,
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
      const recomputed = deps.computeDisclosureDigest({ request, beneficiary });
      if (recomputed !== request.approval.cardDigest) {
        return refused("approval_digest_mismatch", "approval", {
          recomputedDigest: recomputed,
          presentedDigest: request.approval.cardDigest,
        });
      }
      const approval = deps.approvals.verify({
        approvalId: request.approval.approvalId,
        cardDigest: recomputed,
      });
      switch (approval.kind) {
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

      // ---- 5. grant：有效性只从 P7 账本推导 ----
      const nowMs = Date.parse(deps.now());
      const grant = deps.grantLedger
        .records()
        .find(
          (record) =>
            record.grantId === request.authorization.grantId &&
            record.sequence === request.authorization.grantSequence &&
            record.principalId === host.principal.principalId &&
            record.workspaceId === host.principal.workspaceId &&
            record.tuple.intentId === request.intent.intentId &&
            record.tuple.intentRevision === request.intent.intentRevision &&
            record.tuple.factsDigest === request.intent.factsDigest,
        );
      if (grant === undefined) return refused("grant_missing", "grant");
      if (grant.consumedAt !== undefined) return refused("grant_consumed", "grant");
      if (!(grant.expiresAt > nowMs)) return refused("grant_expired", "grant");

      // ---- 6. adapter 与能力一致性（未声明即不支持）----
      const adapter = deps.adapters.resolve(request.provider);
      if (adapter === null) return refused("adapter_missing", "dispatch");
      if (!deps.adapters.supports(request.provider, request.operation)) {
        return refused("adapter_operation_not_supported", "dispatch");
      }

      // ---- 7. 幂等 / 回放：同 key 必须同指纹 ----
      const fingerprint = await fingerprintOf(request, host);
      const prior = deps.evidence.records().filter((record) => record.idempotencyKey === request.idempotency.key);
      const priorFingerprint = prior.find((record) => record.kind === "operation-fingerprint");
      const priorOutcome = [...prior].reverse().find((record) => record.kind === "operation-outcome");
      if (priorFingerprint !== undefined && priorFingerprint.payload["fingerprint"] !== fingerprint) {
        return refused("replay_detected", "replay", {
          note: "the same idempotency key was presented with a different operation fingerprint",
        });
      }
      if (priorOutcome !== undefined) {
        // 回放已入册的终局：优先用对账裁决里的 status（读回后才知道），否则用提交侧
        // 推导的 submissionStatus（declined/failed 不产生裁决记录）。
        const priorVerdict = [...prior]
          .reverse()
          .find(
            (record) =>
              record.kind === "reconciliation-verdict" && typeof record.payload["status"] === "string",
          );
        const storedStatus =
          priorVerdict?.payload["status"] ?? priorOutcome.payload["submissionStatus"];
        if (typeof storedStatus === "string") {
          return {
            kind: "duplicate",
            operationId,
            status: payswapFinalStatusViewOf(storedStatus as Parameters<typeof payswapFinalStatusViewOf>[0]),
            evidenceSeqs: prior.map((record) => record.seq),
          };
        }
      }
      const attempt = prior.filter((record) => record.kind === "operation-outcome").length + 1;

      const evidenceSeqs: number[] = [];
      const fingerprintAppend = deps.evidence.append({
        kind: "operation-fingerprint",
        at: deps.now(),
        operationId,
        idempotencyKey: request.idempotency.key,
        payload: { fingerprint },
      });
      if (fingerprintAppend.status !== "appended") {
        return refused("evidence_append_refused", "evidence", { reason: fingerprintAppend.reason });
      }
      evidenceSeqs.push(fingerprintAppend.seq);

      // ---- 8. 派发：单一权威、单次提交、adapter 不重试 ----
      const submissionCommand = buildSubmission(request, host, attempt, beneficiary);
      let submission: PayswapProviderSubmitOutcome;
      try {
        submission = await adapter.submit(submissionCommand);
      } catch (error) {
        // 抛异常 ≠ 失败：请求可能已送达 provider。
        submission = {
          kind: "unknown",
          note: error instanceof Error ? error.message : "adapter-threw",
        };
      }

      const outcomeAppend = deps.evidence.append({
        kind: "operation-outcome",
        at: deps.now(),
        operationId,
        idempotencyKey: request.idempotency.key,
        payload: {
          kind: submission.kind,
          attempt,
          submission: serialiseSubmission(submission),
          // 提交侧可独立推导的状态（读回之前）—— duplicate 回放的兼容位。
          submissionStatus: derivePayswapFinalStatus({ submission }).status,
        },
      });
      // seq 按追加顺序收集，不得在函数尾部补推（否则证据序与入册序不符）。
      if (outcomeAppend.status === "appended") evidenceSeqs.push(outcomeAppend.seq);

      // ---- 9-10. 读回 + 对账：只有权威证据能关闭一条腿 ----
      let readBack: PayswapReadBackOutcome | null = null;
      let verdict: PayswapReconciliationVerdict | null = null;
      let contradiction = false;

      if (submission.kind === "submitted" || submission.kind === "unknown") {
        try {
          readBack = await adapter.readBack({
            idempotencyKey: request.idempotency.key,
            ...(submission.kind === "submitted" ? { providerRef: submission.providerRef } : {}),
          });
        } catch (error) {
          readBack = { kind: "unknown", note: error instanceof Error ? error.message : "read-back-threw" };
        }
        contradiction = readBack.kind === "no-record" && submission.kind === "submitted";
        verdict =
          readBack.kind === "settled"
            ? "settled"
            : readBack.kind === "failed"
              ? "failed"
              : readBack.kind === "no-record"
                ? "no-provider-record"
                : readBack.kind === "pending"
                  ? "open-pending"
                  : "indeterminate";

        if (readBack !== null) {
          const readBackAppend = deps.evidence.append({
            kind: "read-back",
            at: deps.now(),
            operationId,
            idempotencyKey: request.idempotency.key,
            payload: { kind: readBack.kind, readBack: serialiseReadBack(readBack) },
          });
          if (readBackAppend.status === "appended") evidenceSeqs.push(readBackAppend.seq);
        }
      }

      const status = derivePayswapFinalStatus({
        submission,
        ...(readBack === null ? {} : { readBack }),
        ...(verdict === null ? {} : { verdict }),
        contradiction,
      });

      if (verdict !== null) {
        const verdictAppend = deps.evidence.append({
          kind: "reconciliation-verdict",
          at: deps.now(),
          operationId,
          idempotencyKey: request.idempotency.key,
          payload: {
            verdict,
            contradiction,
            status: status.status,
            attempt,
          },
        });
        if (verdictAppend.status === "appended") evidenceSeqs.push(verdictAppend.seq);
      }

      if (outcomeAppend.status !== "appended") {
        // 已提交但取证失败：不得改写事实，强制 unknown。
        return {
          kind: "completed",
          operationId,
          status: payswapFinalStatusViewOf("unknown_do_not_resubmit"),
          submission,
          readBack,
          verdict,
          contradiction,
          evidenceSeqs,
        };
      }

      return {
        kind: "completed",
        operationId,
        status,
        submission,
        readBack,
        verdict,
        contradiction,
        evidenceSeqs,
      };
    },
  };
}

function refused(
  code: PayswapAuthorityRefusal,
  stage: PayswapAuthorityStage,
  detail?: Readonly<Record<string, unknown>>,
): PayswapOperationResult {
  return { kind: "refused", code, stage, ...(detail === undefined ? {} : { detail }) };
}

function moneyOf(request: PayswapOperationRequest): PayswapMoney | null {
  if (request.subject.kind === "new_collection" || request.subject.kind === "outbound") {
    return request.subject.money ?? null;
  }
  if (request.subject.kind === "existing_object") {
    return request.subject.money ?? null;
  }
  return null;
}

function buildSubmission(
  request: PayswapOperationRequest,
  host: PayswapHostOperationContext,
  attempt: number,
  beneficiary: PayswapResolvedBeneficiary | null,
): PayswapProviderSubmission {
  const money = moneyOf(request);
  const object =
    request.subject.kind === "existing_object"
      ? request.subject.object
      : request.subject.kind === "read_scope"
        ? (request.subject.object ?? null)
        : null;
  const captureMethod = request.subject.kind === "new_collection" ? request.subject.captureMethod : null;
  return {
    contractVersion: request.contractVersion,
    operation: request.operation as PayswapOperationId,
    provider: request.provider,
    environment: request.environment,
    idempotencyKey: request.idempotency.key,
    attempt,
    connectedAccountId: host.account.connectionId,
    providerAccountId: host.account.providerAccountId,
    principalId: host.principal.principalId,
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
      beneficiary === null
        ? null
        : {
            beneficiaryId: beneficiary.beneficiaryId,
            revision: beneficiary.revision,
            providerDestinationId: beneficiary.providerDestinationId,
          },
    object,
    captureMethod,
  };
}

/**
 * 规范化指纹：同一 key 的任何实质变化（金额/收款方/账户/路线）都改变指纹。
 *
 * 序列化复用 P3 的 `payswapCanonicalDigest`（JCS + SHA-256）—— **不**在这里另写
 * 一个 canonicalizer：两份实现漂移即违约（同 canonical-json 的纪律）。也因为走
 * JCS 而不是 `JSON.stringify`，键序与 undefined 的差异不会制造虚假 replay_detected。
 */
async function fingerprintOf(
  request: PayswapOperationRequest,
  host: PayswapHostOperationContext,
): Promise<string> {
  const material = {
    contractVersion: request.contractVersion,
    provider: request.provider,
    environment: request.environment,
    operation: request.operation,
    principalId: host.principal.principalId,
    workspaceId: host.principal.workspaceId,
    connectionId: host.account.connectionId,
    providerAccountId: host.account.providerAccountId,
    subject: request.subject,
    intent: request.intent,
    authorization: {
      grantId: request.authorization.grantId,
      grantSequence: request.authorization.grantSequence,
    },
    idempotencyKey: request.idempotency.key,
  };
  return payswapCanonicalDigest(material);
}

function serialiseSubmission(outcome: PayswapProviderSubmitOutcome): Readonly<Record<string, unknown>> {
  switch (outcome.kind) {
    case "submitted":
      return {
        kind: outcome.kind,
        providerObjectId: outcome.providerRef.providerObjectId,
        canonicalKind: outcome.providerRef.canonicalKind,
        providerStatus: outcome.providerStatus,
        acknowledgedAt: outcome.acknowledgedAt,
      };
    case "declined":
      return {
        kind: outcome.kind,
        code: outcome.code,
        providerStatus: outcome.providerStatus,
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      };
    case "failed":
      return {
        kind: outcome.kind,
        code: outcome.code,
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      };
    case "unknown":
      return { kind: outcome.kind, ...(outcome.note === undefined ? {} : { note: outcome.note }) };
  }
}

function serialiseReadBack(outcome: PayswapReadBackOutcome): Readonly<Record<string, unknown>> {
  switch (outcome.kind) {
    case "settled":
      return {
        kind: outcome.kind,
        providerObjectId: outcome.providerRef.providerObjectId,
        providerStatus: outcome.providerStatus,
        settledAt: outcome.settledAt,
        settledAmount: outcome.settledAmount.value,
        settledCurrency: outcome.settledAmount.currency,
      };
    case "failed":
      return {
        kind: outcome.kind,
        reason: outcome.reason,
        ...(outcome.providerStatus === undefined ? {} : { providerStatus: outcome.providerStatus }),
      };
    case "no-record":
      return { kind: outcome.kind };
    case "pending":
      return {
        kind: outcome.kind,
        providerStatus: outcome.providerStatus,
        ...(outcome.note === undefined ? {} : { note: outcome.note }),
      };
    case "unknown":
      return { kind: outcome.kind, ...(outcome.note === undefined ? {} : { note: outcome.note }) };
  }
}
