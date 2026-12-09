/**
 * PaySwap P8 wave I-a —— 统一资金移动控制面投影（durableStateControlSurface.ts）。
 *
 * 法则全文住 shared CONTRACT「P8 wave I-a」（handoff §8 服务半 + §7 生产读缝服务半）：
 * - **单一投影，不是第二引擎**：只分类与投影既有权威的输出 —— 不重算 eligibility、
 *   不重排名、不聚合金额数学、不新建 intent/opportunity/grant/executor/evidence 权威。
 * - **§7 生产读缝接线（服务半）**：fail-closed 自身输入先于门；门 = 组装必经第一步
 *   resolveProtectedDataState —— access ≠ allowed 整体拒绝（原词透传，零 item）。
 * - **十一态闭集显示词汇（handoff §8 表原词 + I-a 更正 consent-refused）**：candidate-route（地板）/ evidence-backed /
 *   offer-outstanding / consent-outstanding / authorized / execution-not-provisioned /
 *   submitted / read-back-pending / reconciled / indeterminate / consent-refused。
 * - **先序 = 单遍首中**（事实先于缺失、缺失先于伪造；I-a 更正后）：reconciliation →
 *   read-back-pending → submitted → consent-refused 否决层 → execution-not-provisioned →
 *   offer-outstanding → consent-outstanding → authorized（recipient 权威门控）→ evidence-backed →
 *   candidate-route 地板。反伪造：route 居首而 grant 缺席永不 authorized；refused consent
 *   永不显示为 authorization 且不被任何非执行证据静默复活（恢复授权仅经 consent 权威
 *   显式 re-consent）；recipient 权威未立（缺席/未验证/已撤销/不可读）时 grant 永不
 *   authorized（handoff §2 强制更正，2026-12-07）。
 * - **basis 面（机器可读 why，九域闭集 —— I-a 更正 +2 域）**：routePresent / recipientVerified /
 *   grantPresent / consentOutstanding / consentRefused / offerOutstanding / executionStage /
 *   reconciliationVerdict / recipientRefusalCode（resolver refused code 原词）。
 * - **纯读面**：零写入、零新增 IO（唯 sibling gate / recipient resolve）、无时钟
 *   （now 由 caller 供；generatedAt = now 逐字）；重启存活；workspace 等值贯穿。
 * - recipient 验证恒经 resolveRecipientRecord 当席解析（workspace 等值）—— 任何
 *   refused code = 该 candidate 非证据支撑（逐 candidate 权威，非全读拒绝）。
 */

import { payswapIsoDateTimeSchema } from "@zcode/shared/payswap";
import type { PayswapDurableProtectedDataFaces } from "./durableStateProtectedData.js";
import type { PayswapDurableRecipientFaces } from "./durableStateRecipient.js";

// ---------------------------------------------------------------------------
// 闭集词汇（handoff §8 表原词 —— 枚举外不存在；运行时 fail-closed 校验）
// ---------------------------------------------------------------------------

/** 十一态闭集显示词汇（handoff §8 表原词 + I-a 更正 consent-refused 否决态）。 */
export const CONTROL_SURFACE_DISPLAY_STATES = [
  "candidate-route",
  "evidence-backed",
  "offer-outstanding",
  "consent-outstanding",
  "authorized",
  "execution-not-provisioned",
  "submitted",
  "read-back-pending",
  "reconciled",
  "indeterminate",
  // I-a 更正新增（handoff §2.1）：十态词汇无法诚实传达拒绝，显式否决态先于 UI 暴露。
  "consent-refused",
] as const;

export type PayswapControlSurfaceDisplayState = (typeof CONTROL_SURFACE_DISPLAY_STATES)[number];

/** executionStage 闭集（basis 面 —— none = 执行权威快照缺席）。 */
export const CONTROL_SURFACE_EXECUTION_STAGES = [
  "none",
  "eligible-unprovisioned",
  "submitted",
  "read-back-pending",
  "reconciled",
  "indeterminate",
] as const;

export type PayswapControlSurfaceExecutionStage = (typeof CONTROL_SURFACE_EXECUTION_STAGES)[number];

/** consent.state 闭集（快照域 —— 枚举外 = control_surface_input_invalid）。 */
export const CONTROL_SURFACE_CONSENT_STATES = ["outstanding", "granted", "refused"] as const;

export type PayswapControlSurfaceConsentState = (typeof CONTROL_SURFACE_CONSENT_STATES)[number];

/** reconciliation.verdict 闭集（D2 对账权威词汇 —— settled/failed 皆权威结局）。 */
export const CONTROL_SURFACE_RECONCILIATION_VERDICTS = ["settled", "failed"] as const;

export type PayswapControlSurfaceReconciliationVerdict =
  (typeof CONTROL_SURFACE_RECONCILIATION_VERDICTS)[number];

/** recipientRefusalCode 闭集（I-a 更正 —— resolveRecipientRecord refused code 原词直载 basis）。 */
export const CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES = [
  "recipient_absent",
  "recipient_unverified",
  "recipient_revoked",
  "recipient_pseudo_ref_refused",
  "recipient_input_invalid",
  "recipient_unreadable",
] as const;

export type PayswapControlSurfaceRecipientRefusalCode =
  (typeof CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES)[number];

// ---------------------------------------------------------------------------
// 输入 / 视图 / 结局类型（wire 面单一事实源 —— 全部经 handle 面消费）
// ---------------------------------------------------------------------------

export interface PayswapControlSurfaceGrantSnapshot {
  readonly grantId: string;
  readonly valid: boolean;
}

export interface PayswapControlSurfaceConsentSnapshot {
  readonly state: PayswapControlSurfaceConsentState;
}

export interface PayswapControlSurfaceOfferSnapshot {
  readonly participantId: string;
  readonly committed: boolean;
}

export interface PayswapControlSurfaceReconciliationSnapshot {
  readonly verdict: PayswapControlSurfaceReconciliationVerdict;
  readonly contradiction: boolean;
}

export interface PayswapControlSurfaceExecutionSnapshot {
  readonly eligibilityPassed: boolean;
  readonly provisioned: boolean;
  readonly submittedAt?: string;
  readonly readBackAt?: string;
  readonly reconciliation?: PayswapControlSurfaceReconciliationSnapshot;
}

/** candidate = caller 从既有权威持有的快照（surface 永不升级快照）。 */
export interface PayswapControlSurfaceCandidateInput {
  readonly intentId: string;
  readonly kind: string;
  readonly routePresent: boolean;
  readonly recipientId?: string;
  readonly grant?: PayswapControlSurfaceGrantSnapshot;
  readonly consent?: PayswapControlSurfaceConsentSnapshot;
  readonly offer?: PayswapControlSurfaceOfferSnapshot;
  readonly execution?: PayswapControlSurfaceExecutionSnapshot;
}

export interface PayswapControlSurfaceAssembleInput {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly now: string;
  readonly candidates: readonly PayswapControlSurfaceCandidateInput[];
}

export interface PayswapControlSurfaceItemBasis {
  readonly routePresent: boolean;
  readonly recipientVerified: boolean;
  readonly grantPresent: boolean;
  readonly consentOutstanding: boolean;
  /** I-a 更正（handoff §2.1）：consent.state = refused 的机器可读否决事实。 */
  readonly consentRefused: boolean;
  readonly offerOutstanding: boolean;
  readonly executionStage: PayswapControlSurfaceExecutionStage;
  readonly reconciliationVerdict: PayswapControlSurfaceReconciliationVerdict | null;
  /** I-a 更正（handoff §2.2）：recipient 拒绝原因原词；未供 recipientId 或解析 ok 时为 null。 */
  readonly recipientRefusalCode: PayswapControlSurfaceRecipientRefusalCode | null;
}

export interface PayswapControlSurfaceItem {
  readonly intentId: string;
  readonly kind: string;
  readonly displayState: PayswapControlSurfaceDisplayState;
  readonly basis: PayswapControlSurfaceItemBasis;
}

export interface PayswapControlSurfaceView {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly generatedAt: string;
  readonly items: readonly PayswapControlSurfaceItem[];
}

export type PayswapControlSurfaceAssembleResult =
  | { readonly status: "ok"; readonly surface: PayswapControlSurfaceView }
  | {
      readonly status: "refused";
      readonly code:
        | "control_surface_input_invalid"
        | "protected_data_never_opted_in"
        | "protected_data_opted_out"
        | "protected_data_revoked";
    };

// ---------------------------------------------------------------------------
// faces 接口 + 工厂依赖（sibling face 注入 —— 唯一 IO；本面自身零 SQL）
// ---------------------------------------------------------------------------

/** P8 wave I-a —— 控制面投影单面（store handle 经此组合；结构恰一方法）。 */
export interface PayswapDurableControlSurfaceFaces {
  readonly assembleControlSurface: (
    input: PayswapControlSurfaceAssembleInput,
  ) => PayswapControlSurfaceAssembleResult;
}

export interface PayswapDurableControlSurfaceFacesDependencies {
  readonly assertOpen: () => void;
  readonly resolveProtectedDataState: PayswapDurableProtectedDataFaces["resolveProtectedDataState"];
  readonly resolveRecipientRecord: PayswapDurableRecipientFaces["resolveRecipientRecord"];
}

// ---------------------------------------------------------------------------
// 校验原语（fail-closed —— 校验先于门，门先于任何投影）
// ---------------------------------------------------------------------------

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isIsoTimestamp(value: unknown): value is string {
  // 时间戳校验器由 shared/payswap 契约导出；durableStateSchema 仅负责 SQLite 迁移。
  return typeof value === "string" && payswapIsoDateTimeSchema.safeParse(value).success;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isGrantSnapshot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const grant = value as PayswapControlSurfaceGrantSnapshot;
  return isNonBlankString(grant.grantId) && isBoolean(grant.valid);
}

function isConsentSnapshot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const consent = value as PayswapControlSurfaceConsentSnapshot;
  return (
    typeof consent.state === "string"
    && (CONTROL_SURFACE_CONSENT_STATES as readonly string[]).includes(consent.state)
  );
}

function isOfferSnapshot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const offer = value as PayswapControlSurfaceOfferSnapshot;
  return isNonBlankString(offer.participantId) && isBoolean(offer.committed);
}

function isExecutionSnapshot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const execution = value as PayswapControlSurfaceExecutionSnapshot;
  if (!isBoolean(execution.eligibilityPassed) || !isBoolean(execution.provisioned)) return false;
  if (execution.submittedAt !== undefined && !isIsoTimestamp(execution.submittedAt)) return false;
  if (execution.readBackAt !== undefined && !isIsoTimestamp(execution.readBackAt)) return false;
  if (execution.reconciliation !== undefined) {
    const reconciliation = execution.reconciliation;
    if (typeof reconciliation !== "object" || reconciliation === null) return false;
    const verdict = (reconciliation as PayswapControlSurfaceReconciliationSnapshot).verdict;
    if (
      typeof verdict !== "string"
      || !(CONTROL_SURFACE_RECONCILIATION_VERDICTS as readonly string[]).includes(verdict)
      || !isBoolean((reconciliation as PayswapControlSurfaceReconciliationSnapshot).contradiction)
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// 十态先序派生（单遍首中 —— 事实先于缺失、缺失先于伪造）
// ---------------------------------------------------------------------------

interface DeriveContext {
  readonly workspaceId: string;
  readonly resolveRecipientRecord: PayswapDurableControlSurfaceFacesDependencies["resolveRecipientRecord"];
}

function deriveControlSurfaceItem(
  item: PayswapControlSurfaceCandidateInput,
  context: DeriveContext,
): PayswapControlSurfaceItem {
  // 逐 candidate recipient 权威：验证恒经 resolveRecipientRecord 当席解析
  // （workspace 等值）—— 任何 refused code = 非证据支撑（非全读拒绝）。
  // I-a 更正（handoff §2.2）：refused code 原词载入 basis.recipientRefusalCode
  // （九域机器可读 why），且 authorized 增设 recipient 权威门控 —— 当前修订缺席/
  // 未验证/已撤销/不可读时任何 grant 快照不得显示 authorized（陈旧修订法则：
  // 绑定旧修订的 grant 在当前修订未验证时同理失效；host 不信任 caller 布尔）。
  let recipientVerified = false;
  let recipientRefusalCode: PayswapControlSurfaceRecipientRefusalCode | null = null;
  if (item.recipientId !== undefined) {
    const resolved = context.resolveRecipientRecord({
      workspaceId: context.workspaceId,
      recipientId: item.recipientId,
    });
    if (resolved.status === "ok") {
      recipientVerified = true;
    } else {
      // resolver refused code 闭集与 CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES 精确
      // 同构（类型层面锁定）；resolver 新增 code 时此处 typecheck 即断（fail-closed）。
      recipientRefusalCode = resolved.code;
    }
  }
  const grantPresent = item.grant !== undefined && item.grant.valid === true;
  const consentOutstanding = item.consent?.state === "outstanding";
  // I-a 更正（handoff §2.1）：refused consent = 显式否决事实 —— 非 outstanding 的
  // 对偶缺席，独立机器可读（basis.consentRefused）。
  const consentRefused = item.consent?.state === "refused";
  const offerOutstanding = item.offer !== undefined && item.offer.committed === false;

  // execution 阶段（事实先于缺失 —— 结局证据权威，快照缺席不贬低事实）。
  const execution = item.execution;
  let executionStage: PayswapControlSurfaceExecutionStage = "none";
  let reconciliationVerdict: PayswapControlSurfaceReconciliationVerdict | null = null;
  if (execution?.reconciliation !== undefined) {
    executionStage = execution.reconciliation.contradiction ? "indeterminate" : "reconciled";
    reconciliationVerdict = execution.reconciliation.verdict;
  } else if (execution?.readBackAt !== undefined) {
    executionStage = "read-back-pending";
  } else if (execution?.submittedAt !== undefined) {
    executionStage = "submitted";
  } else if (execution !== undefined && execution.eligibilityPassed && !execution.provisioned) {
    executionStage = "eligible-unprovisioned";
  }

  // 十一态先序 = 单遍首中（handoff §8 表序 + I-a 更正 —— 反伪造：route 居首而
  // grant 缺席永不 authorized；敌意快照按先序显示更早 outstanding 态；refused
  // consent = 否决层，位于历史执行事实之后、一切未决/授权态之前 —— 否决不被
  // offer committed / eligibility 通过 / route 在场 / grant 在场等非执行证据静默
  // 复活，恢复授权仅经 consent 权威显式 re-consent；authorized 另设 recipient
  // 权威门控）。
  let displayState: PayswapControlSurfaceDisplayState;
  if (executionStage === "reconciled") {
    displayState = "reconciled";
  } else if (executionStage === "indeterminate") {
    displayState = "indeterminate";
  } else if (executionStage === "read-back-pending") {
    displayState = "read-back-pending";
  } else if (executionStage === "submitted") {
    displayState = "submitted";
  } else if (consentRefused) {
    // I-a 更正否决层（handoff §2.1）：refused consent 永不显示为 authorization。
    displayState = "consent-refused";
  } else if (executionStage === "eligible-unprovisioned") {
    displayState = "execution-not-provisioned";
  } else if (offerOutstanding) {
    displayState = "offer-outstanding";
  } else if (consentOutstanding) {
    displayState = "consent-outstanding";
  } else if (grantPresent && (item.recipientId === undefined || recipientVerified)) {
    // I-a 更正门控（handoff §2.2）：recipient 权威未立（缺席/未验证/已撤销/
    // 不可读）时 grant 永不显示 authorized —— 不信任 caller 布尔。
    displayState = "authorized";
  } else if (recipientVerified) {
    displayState = "evidence-backed";
  } else {
    // 地板：任何良构 candidate 至少是提议可能（candidate-route）。
    displayState = "candidate-route";
  }

  return {
    intentId: item.intentId,
    kind: item.kind,
    displayState,
    basis: {
      routePresent: item.routePresent,
      recipientVerified,
      grantPresent,
      consentOutstanding,
      consentRefused,
      offerOutstanding,
      executionStage,
      reconciliationVerdict,
      recipientRefusalCode,
    },
  };
}

// ---------------------------------------------------------------------------
// 单面工厂（store handle 组合 —— 纯读面：零写入、零新增 SQL）
// ---------------------------------------------------------------------------

export function createPayswapDurableControlSurfaceFaces(
  dependencies: PayswapDurableControlSurfaceFacesDependencies,
): PayswapDurableControlSurfaceFaces {
  const { assertOpen, resolveProtectedDataState, resolveRecipientRecord } = dependencies;

  function assembleControlSurface(input: unknown): PayswapControlSurfaceAssembleResult {
    assertOpen();
    // fail-closed 自身输入先于门（输入无效连门都不进 —— 零 item）。
    if (typeof input !== "object" || input === null) {
      return { status: "refused", code: "control_surface_input_invalid" };
    }
    const view = input as PayswapControlSurfaceAssembleInput;
    if (
      !isNonBlankString(view.workspaceId) ||
      !isNonBlankString(view.principalId) ||
      !isIsoTimestamp(view.now) ||
      !Array.isArray(view.candidates)
    ) {
      return { status: "refused", code: "control_surface_input_invalid" };
    }
    const validated: PayswapControlSurfaceCandidateInput[] = [];
    for (const raw of view.candidates) {
      if (typeof raw !== "object" || raw === null) {
        return { status: "refused", code: "control_surface_input_invalid" };
      }
      const item = raw as PayswapControlSurfaceCandidateInput;
      if (
        !isNonBlankString(item.intentId) ||
        !isNonBlankString(item.kind) ||
        !isBoolean(item.routePresent) ||
        (item.recipientId !== undefined && !isNonBlankString(item.recipientId)) ||
        !isGrantSnapshot(item.grant) ||
        !isConsentSnapshot(item.consent) ||
        !isOfferSnapshot(item.offer) ||
        !isExecutionSnapshot(item.execution)
      ) {
        return { status: "refused", code: "control_surface_input_invalid" };
      }
      validated.push(item);
    }
    // §7 生产读缝接线（服务半）：门 = 组装必经第一步 —— access ≠ allowed
    // 整体拒绝（原词透传，零 item）。门裁决沿用 wave H 纯派生（本面不产 IO）。
    const gate = resolveProtectedDataState({
      workspaceId: view.workspaceId,
      principalId: view.principalId,
    });
    if (gate.status === "refused") {
      // 兄弟面 fail-closed（protected_data_input_invalid）—— 理论不可达
      // （自身输入已验证）；防御性映射为自身输入无效。
      return { status: "refused", code: "control_surface_input_invalid" };
    }
    if (gate.record.access !== "allowed") {
      return { status: "refused", code: gate.record.access };
    }
    const items = validated.map((item) =>
      deriveControlSurfaceItem(item, {
        workspaceId: view.workspaceId,
        resolveRecipientRecord,
      }),
    );
    return {
      status: "ok",
      surface: {
        workspaceId: view.workspaceId,
        principalId: view.principalId,
        generatedAt: view.now,
        items,
      },
    };
  }

  return { assembleControlSurface };
}
