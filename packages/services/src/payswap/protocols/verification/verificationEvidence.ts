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

import { randomUUID } from "node:crypto";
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

export interface PayswapProtocolVerificationRegistry {
  /** 签发（宿主内部调用；适配器与 agent 拿不到）。重复 ref = 宿主编程错误。 */
  issue(claim: PayswapProtocolVerificationClaim): PayswapProtocolVerificationEvidence;
  /** 验证端口（对象身份判据 —— 与结算证据 verifier 同纪律）。 */
  readonly verifier: PayswapProtocolVerificationEvidenceVerifier;
  /** 宿主内部按引用取回。 */
  lookup(verificationEvidenceRef: string): PayswapProtocolVerificationEvidence | null;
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

  return {
    issue,
    verifier,
    lookup(verificationEvidenceRef) {
      return byRef.get(verificationEvidenceRef) ?? null;
    },
  };
}
