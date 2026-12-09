/**
 * PaySwap durable state —— 输入校验纯函数半（从 durableState.ts 拆出；
 * architecture max-file-lines 800 上限 —— 拆分而非策略例外，2026-12-08）。
 *
 * 法则（normative，与拆出前逐字一致）：fail-closed 输入校验先于任何事务
 * （零副作用）；投影域与基础键位分立拒绝；admissionId 全部为输入摘要
 * （重启/跨实例可复现，非进程内随机）。
 */

import { sha256Hex } from "./durableStateEvidence.js";


export interface PayswapDurableIntentDeclarationInput {
  readonly principalId: string;
  readonly intentId: string;
  readonly intentRevision: number;
  readonly factsDigest: string;
  readonly declaredAt: string;
  /** P8 wave E —— 在场时意图行与 admission 绑定（admission_id 主键）在同一事务内检写（CONTRACT「P8 wave E」）。 */
  readonly admissionId?: string;
  /**
   * P8 wave F（Finding B，CONTRACT「P8 wave F」）—— 完整意图投影：规范 JSON 携带
   * 编译意图、eligibilityQuery、scope 与 provenance。在场时投盛行与意图行/绑定行
   * 同事务检写（同生共死）；fail-closed 校验（JSON 可解析 + intentJson 行键一致）。
   */
  readonly projection?: PayswapDurableIntentProjection;
}

export type PayswapDurableIntentRecord = PayswapDurableIntentDeclarationInput;

/** P8 wave F —— 投影写入域（全非空 string；四 JSON 域可解析；intentJson 行键一致）。 */
export interface PayswapDurableIntentProjection {
  readonly intentJson: string;
  readonly queryJson: string;
  readonly scopeJson: string;
  readonly provenanceJson: string;
  readonly workspaceId: string;
}

/** P8 wave F —— 投影读取记录（重启存活：聚合与发行据此重建，绝不再读进程内数组）。 */
export interface PayswapDurableIntentProjectionRecord {
  readonly intentId: string;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly intentRevision: number;
  readonly factsDigest: string;
  readonly declaredAt: string;
  readonly admissionId: string | null;
  readonly intentJson: string;
  readonly queryJson: string;
  readonly scopeJson: string;
  readonly provenanceJson: string;
}

export type PayswapDurableIntentProjectionsResult =
  | { readonly status: "ok"; readonly records: readonly PayswapDurableIntentProjectionRecord[] }
  | { readonly status: "refused"; readonly code: "projection_input_invalid" }
  | { readonly status: "refused"; readonly code: "projection_unreadable" };

export type PayswapDurableIntentDeclarationResult =
  | { readonly status: "declared"; readonly record: PayswapDurableIntentRecord }
  | {
      readonly status: "refused";
      readonly code:
        | "intent_redeclared"
        | "intent_input_invalid"
        | "intent_projection_invalid"
        | "admission_unknown"
        | "admission_already_bound";
    };

export interface PayswapDurableVerificationConsumptionInput {
  readonly verificationRef: string;
  readonly admissionKey: string;
  readonly consumedAt: string;
}

export interface PayswapDurableVerificationConsumptionRecord
  extends PayswapDurableVerificationConsumptionInput {
  readonly admissionId: string;
}

export type PayswapDurableVerificationConsumptionResult =
  | { readonly status: "consumed"; readonly record: PayswapDurableVerificationConsumptionRecord }
  | { readonly status: "refused"; readonly code: "verification_replayed"; readonly admissionId: string }
  | { readonly status: "refused"; readonly code: "verification_input_invalid" };

/**
 * P8 wave E —— durable exactly-once 准入消费（稳定重放身份；shared CONTRACT
 * 「P8 wave E」）：一次性准入身份是消息级事实 —— 跨进程/重启/新
 * verificationEvidenceRef 可复现，持久唯一性钉在 replay_identity 上（不再只钉
 * 进程随机 ref）。
 */
export interface PayswapDurableAdmissionConsumptionInput {
  readonly replayIdentity: string;
  readonly verificationRef: string;
  readonly bindingJson: string;
  readonly consumedAt: string;
}

export type PayswapDurableAdmissionConsumptionRecord =
  PayswapDurableAdmissionConsumptionInput & { readonly admissionId: string };

export type PayswapDurableAdmissionConsumptionResult =
  | { readonly status: "consumed"; readonly record: PayswapDurableAdmissionConsumptionRecord }
  | {
      readonly status: "refused";
      readonly code: "verification_replayed";
      readonly admissionId: string;
      readonly storedBindingJson: string;
    }
  | { readonly status: "refused"; readonly code: "verification_input_invalid" };

/** admission→intent 绑定查找（exact 重试据此解析原始意图；重启存活）。 */
export type PayswapDurableAdmissionIntentLookupResult =
  | { readonly status: "ok"; readonly intentId: string | null }
  | { readonly status: "refused"; readonly code: "admission_input_invalid" };

/** 协议 admission 门的 durable 消费端口（结构子集；生产装配的 store 天然满足）。 */
export interface PayswapDurableAdmissionConsumptionPort {
  readonly consumeAdmission: (
    input: PayswapDurableAdmissionConsumptionInput,
  ) => PayswapDurableAdmissionConsumptionResult;
  readonly lookupIntentByAdmission: (input: {
    readonly admissionId: string;
  }) => PayswapDurableAdmissionIntentLookupResult;
}
/** 确定性 admissionId：输入绑定摘要（重启/跨实例可复现，非进程内随机）。 */
export function admissionIdFor(verificationRef: string, admissionKey: string): string {
  return sha256Hex(`${verificationRef}|${admissionKey}`);
}

/**
 * P8 wave F：投影域校验（fail-closed，零副作用）—— 全非空 string、四 JSON 域可解析、
 * intentJson 解析出的 intentId 必须等于行键（投影与行键不一致永不可表示）。
 */
export function validateIntentProjection(
  projection: unknown,
  intentId: string,
): PayswapDurableIntentProjection | null {
  if (typeof projection !== "object" || projection === null) return null;
  const { intentJson, queryJson, scopeJson, provenanceJson, workspaceId } =
    projection as unknown as Record<string, unknown>;
  if (typeof intentJson !== "string" || intentJson === "") return null;
  if (typeof queryJson !== "string" || queryJson === "") return null;
  if (typeof scopeJson !== "string" || scopeJson === "") return null;
  if (typeof provenanceJson !== "string" || provenanceJson === "") return null;
  if (typeof workspaceId !== "string" || workspaceId === "") return null;
  let parsedIntent: unknown;
  try {
    parsedIntent = JSON.parse(intentJson) as unknown;
  } catch {
    return null;
  }
  for (const candidate of [queryJson, scopeJson, provenanceJson]) {
    try {
      JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof parsedIntent !== "object" || parsedIntent === null) return null;
  if ((parsedIntent as Record<string, unknown>).intentId !== intentId) return null;
  return { intentJson, queryJson, scopeJson, provenanceJson, workspaceId };
}

/** 输入校验裁决（P8 wave F）：基础键位 / 投影域分立 —— 拒绝码随失败模式。 */
export type ValidatedIntentInput =
  | { readonly kind: "ok"; readonly record: PayswapDurableIntentRecord }
  | { readonly kind: "invalid_base" }
  | { readonly kind: "invalid_projection" };

/** fail-closed 输入校验：零副作用（校验先于任何事务）。 */
export function validateIntentInput(input: PayswapDurableIntentDeclarationInput): ValidatedIntentInput {
  if (typeof input !== "object" || input === null) return { kind: "invalid_base" };
  const { principalId, intentId, intentRevision, factsDigest, declaredAt, admissionId } =
    input as unknown as Record<string, unknown>;
  if (typeof principalId !== "string" || principalId === "") return { kind: "invalid_base" };
  if (typeof intentId !== "string" || intentId === "") return { kind: "invalid_base" };
  if (typeof factsDigest !== "string" || factsDigest === "") return { kind: "invalid_base" };
  if (typeof declaredAt !== "string" || declaredAt === "") return { kind: "invalid_base" };
  if (typeof intentRevision !== "number" || !Number.isInteger(intentRevision) || intentRevision <= 0) {
    return { kind: "invalid_base" };
  }
  if (admissionId !== undefined && (typeof admissionId !== "string" || admissionId === "")) {
    return { kind: "invalid_base" };
  }
  let projection: PayswapDurableIntentProjection | undefined;
  if (input.projection !== undefined) {
    const validatedProjection = validateIntentProjection(input.projection, intentId);
    if (validatedProjection === null) return { kind: "invalid_projection" };
    projection = validatedProjection;
  }
  return {
    kind: "ok",
    record: {
      principalId,
      intentId,
      intentRevision,
      factsDigest,
      declaredAt,
      ...(admissionId === undefined ? {} : { admissionId }),
      ...(projection === undefined ? {} : { projection }),
    },
  };
}

export function validateVerificationConsumptionInput(
  input: PayswapDurableVerificationConsumptionInput,
): PayswapDurableVerificationConsumptionInput | null {
  if (typeof input !== "object" || input === null) return null;
  const { verificationRef, admissionKey, consumedAt } = input as unknown as Record<string, unknown>;
  if (typeof verificationRef !== "string" || verificationRef === "") return null;
  if (typeof admissionKey !== "string" || admissionKey === "") return null;
  if (typeof consumedAt !== "string" || consumedAt === "") return null;
  return { verificationRef, admissionKey, consumedAt };
}

/** P8 wave E：durable 准入输入校验（fail-closed，零副作用 —— 校验先于任何事务）。 */
export function validateAdmissionConsumptionInput(
  input: PayswapDurableAdmissionConsumptionInput,
): PayswapDurableAdmissionConsumptionInput | null {
  if (typeof input !== "object" || input === null) return null;
  const { replayIdentity, verificationRef, bindingJson, consumedAt } =
    input as unknown as Record<string, unknown>;
  if (typeof replayIdentity !== "string" || replayIdentity === "") return null;
  if (typeof verificationRef !== "string" || verificationRef === "") return null;
  if (typeof bindingJson !== "string" || bindingJson === "") return null;
  if (typeof consumedAt !== "string" || consumedAt === "") return null;
  return { replayIdentity, verificationRef, bindingJson, consumedAt };
}

/** P8 wave E：admissionId = 稳定重放身份的确定性摘要（重启/跨实例可复现）。 */
export function waveEAdmissionIdFor(replayIdentity: string): string {
  return sha256Hex(`payswap-admission-v1|${replayIdentity}`);
}
