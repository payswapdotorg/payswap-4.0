/**
 * P6 wave V1 —— 宿主验证证据注册表（verified-inbound 结局的签发者与取回面）。
 *
 * 法则（normative）—— 与结算证据权威（evidenceAuthority.ts）同一不可伪造性
 * 纪律：
 * 1. **单一签发者**：只有本注册表可以铸造验证证据记录；`verified` 结局携带的
 *    `verificationEvidenceRef` 只能由宿主 `verifyInbound` 门在验证成功时签发。
 * 2. **不可伪造性 = 进程内能力 + 不可变快照**：记录进私有 Map 与 WeakSet 并被
 *    `Object.freeze` —— 克隆 / 序列化往返 / 另一注册表实例的记录一律不被采信。
 * 3. **这不是结算证据**：本注册表证明「进站凭据在宿主信任规则下验证成功」，
 *    不是「资金已结算」—— 结算证据仍只出自 P3 证据权威（P7 接管签发）。
 * 4. **不持久化**：进程生命周期内有效；无 IO、无账本语义。
 */

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PayswapProtocolId, PayswapVerifiedInboundMaterialClaims } from "@zcode/shared/payswap";

const verificationClaimSchema = z
  .object({
    protocolId: z.enum(["ap2", "x402", "mpp"]),
    versionPin: z.string().min(1),
    untrustedPayloadDigest: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
    subjectKind: z.string().min(1),
    subjectAddress: z.string().min(1),
    verifiedAt: z.string().datetime({ offset: true }),
    // wave V3 准入绑定：结构化主体声明（admission 由本记录重构主体）。
    subjectClaims: z
      .object({
        address: z.string().min(1).optional(),
        issuer: z.string().min(1).optional(),
        mandateRef: z.string().min(1).optional(),
        channelId: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    // wave V3 准入绑定：协议签名认证过的实质材料声明（per-protocol 快照）。
    material: z
      .object({
        amount: z.string().min(1).optional(),
        asset: z.string().min(1).optional(),
        beneficiary: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 结构化主体声明（wave V3）：per-subjectKind 的认证主体字段 —— admission 由
 * 本记录重构主体，永不采信调用方结局对象上的 subject。 */
export interface PayswapProtocolVerificationSubjectClaims {
  readonly address?: string;
  readonly issuer?: string;
  readonly mandateRef?: string;
  readonly channelId?: string;
}

export interface PayswapProtocolVerificationClaim {
  readonly protocolId: PayswapProtocolId;
  readonly versionPin: string;
  readonly untrustedPayloadDigest: string;
  readonly subjectKind: string;
  readonly subjectAddress: string;
  readonly verifiedAt: string;
  readonly subjectClaims?: PayswapProtocolVerificationSubjectClaims;
  readonly material?: PayswapVerifiedInboundMaterialClaims;
}

/** 宿主签发的验证证据记录（frozen；对象身份即签发记录）。 */
export interface PayswapProtocolVerificationEvidence {
  readonly verificationEvidenceRef: string;
  readonly verificationDigest: string;
  readonly hostAttestationId: string;
  readonly protocolId: PayswapProtocolId;
  readonly versionPin: string;
  readonly untrustedPayloadDigest: string;
  readonly subjectKind: string;
  readonly subjectAddress: string;
  readonly verifiedAt: string;
  readonly subjectClaims?: PayswapProtocolVerificationSubjectClaims;
  readonly material?: PayswapVerifiedInboundMaterialClaims;
}

export interface PayswapProtocolVerificationEvidenceVerifier {
  readonly verify: (evidence: PayswapProtocolVerificationEvidence) => boolean;
}

/** 准入消费的绑定输入（P8 hotfix —— Finding A 的一次性准入法则）：主体 + 认证
 * 材料 + 草稿映射的规范化键（由调用面 admission 构造；注册表只做 check-and-set）。 */
export interface PayswapVerificationConsumptionBinding {
  readonly subjectKey: string;
  readonly materialKey: string;
  readonly draftKey: string;
}

/** consume 的闭集结局：consumed（首次）/ identical-replay（exact 重试，幂等）/
 * refused（绑定不一致 → inbound_evidence_replayed；对象身份失败 → inbound_not_verified）。 */
export type PayswapVerificationConsumptionResult =
  | { readonly kind: "consumed"; readonly admissionId: string; readonly replay: false }
  | { readonly kind: "consumed"; readonly admissionId: string; readonly replay: true }
  | { readonly kind: "refused"; readonly code: "inbound_evidence_replayed" | "inbound_not_verified" };

export interface PayswapProtocolVerificationRegistry {
  /** 签发（宿主内部调用；适配器与 agent 拿不到）。重复 ref = 宿主编程错误。 */
  issue(claim: PayswapProtocolVerificationClaim): PayswapProtocolVerificationEvidence;
  /** 验证端口（对象身份判据 —— 与结算证据 verifier 同纪律）。 */
  readonly verifier: PayswapProtocolVerificationEvidenceVerifier;
  /** 宿主内部按引用取回。 */
  lookup(verificationEvidenceRef: string): PayswapProtocolVerificationEvidence | null;
  /**
   * P8 hotfix（正式交接 §2 Finding A）—— 一次性准入消费（check-and-set，同步单步
   * = 进程内原子；生产多实例的持久唯一性边界随 P8-D 的 node:sqlite 账本迁移，届时
   * 本注册表的消费记录转为账本唯一约束的投影 —— 记录的边界，不是沉默的洞）：
   * - 对象身份失败 → refused inbound_not_verified（伪造/克隆永不能消费）；
   * - ref 未消费 → 记录绑定，consumed replay:false，admissionId = 绑定的确定性摘要；
   * - ref 已消费且绑定逐字相同 → consumed replay:true（exact 重试幂等 —— 同一
   *   admissionId，零新授权，调用面不得据此铸造第二个意图）；
   * - ref 已消费且绑定任一实质差异 → refused inbound_evidence_replayed（fail-closed）。
   */
  consume(input: {
    readonly evidence: PayswapProtocolVerificationEvidence;
    readonly binding: PayswapVerificationConsumptionBinding;
  }): PayswapVerificationConsumptionResult;
}

export function createPayswapProtocolVerificationRegistry(): PayswapProtocolVerificationRegistry {
  const issued = new WeakSet<object>();
  const byRef = new Map<string, PayswapProtocolVerificationEvidence>();

  function issue(claim: PayswapProtocolVerificationClaim): PayswapProtocolVerificationEvidence {
    const shape = verificationClaimSchema.safeParse(claim);
    if (!shape.success) {
      const first = shape.error.issues[0];
      throw new Error(
        `Payswap verification evidence registry refused a malformed claim at '${
          first?.path.join(".") ?? "claim"
        }': ${first?.message ?? "schema error"}`,
      );
    }
    const evidence: PayswapProtocolVerificationEvidence = Object.freeze({
      verificationEvidenceRef: randomUUID(),
      verificationDigest: claim.untrustedPayloadDigest,
      hostAttestationId: randomUUID(),
      protocolId: claim.protocolId,
      versionPin: claim.versionPin,
      untrustedPayloadDigest: claim.untrustedPayloadDigest,
      subjectKind: claim.subjectKind,
      subjectAddress: claim.subjectAddress,
      verifiedAt: claim.verifiedAt,
      subjectClaims: claim.subjectClaims,
      material: claim.material,
    });
    issued.add(evidence);
    byRef.set(evidence.verificationEvidenceRef, evidence);
    return evidence;
  }

  const verifier: PayswapProtocolVerificationEvidenceVerifier = {
    verify(evidence): boolean {
      if (typeof evidence !== "object" || evidence === null) return false;
      if (!issued.has(evidence)) return false;
      const record = byRef.get(evidence.verificationEvidenceRef);
      if (record === undefined || record !== evidence) return false;
      return record.hostAttestationId === evidence.hostAttestationId;
    },
  };

  // 消费记录：ref → { binding, admissionId }（check-and-set 的状态半；进程内单写者）。
  const consumed = new Map<
    string,
    { readonly binding: PayswapVerificationConsumptionBinding; readonly admissionId: string }
  >();

  function admissionIdFor(
    verificationEvidenceRef: string,
    binding: PayswapVerificationConsumptionBinding,
  ): string {
    return createHash("sha256")
      .update(
        `${verificationEvidenceRef}|${binding.subjectKey}|${binding.materialKey}|${binding.draftKey}`,
        "utf8",
      )
      .digest("hex");
  }

  function consume(input: {
    evidence: PayswapProtocolVerificationEvidence;
    binding: PayswapVerificationConsumptionBinding;
  }): PayswapVerificationConsumptionResult {
    // 对象身份判据与 verifier.verify 同一法：伪造/克隆的结局对象永不能消费任何记录。
    if (
      typeof input.evidence !== "object" ||
      input.evidence === null ||
      !issued.has(input.evidence) ||
      byRef.get(input.evidence.verificationEvidenceRef) !== input.evidence ||
      input.evidence.hostAttestationId !==
        byRef.get(input.evidence.verificationEvidenceRef)?.hostAttestationId
    ) {
      return { kind: "refused", code: "inbound_not_verified" };
    }
    const ref = input.evidence.verificationEvidenceRef;
    const existing = consumed.get(ref);
    const admissionId = admissionIdFor(ref, input.binding);
    if (existing === undefined) {
      const binding = Object.freeze({ ...input.binding });
      consumed.set(ref, { binding, admissionId });
      return { kind: "consumed", admissionId, replay: false };
    }
    const identical =
      existing.binding.subjectKey === input.binding.subjectKey &&
      existing.binding.materialKey === input.binding.materialKey &&
      existing.binding.draftKey === input.binding.draftKey;
    if (identical) {
      // exact 重试：同一 admissionId、零新授权（幂等臂 —— 不重置、不覆盖、不扩展绑定）。
      return { kind: "consumed", admissionId: existing.admissionId, replay: true };
    }
    return { kind: "refused", code: "inbound_evidence_replayed" };
  }

  return {
    issue,
    verifier,
    lookup(verificationEvidenceRef) {
      return byRef.get(verificationEvidenceRef) ?? null;
    },
    consume,
  };
}
