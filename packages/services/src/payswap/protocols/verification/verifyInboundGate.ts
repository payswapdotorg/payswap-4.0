/**
 * P6 wave V2 —— 宿主 `verifyInbound` 协议门 + 受控意图映射门实现（从 host.ts
 * 抽出以严守 architecture-policy maxFileLines ≤ 800）。
 *
 * 覆盖全部三协议的已钉住子集与显式拒绝边界：
 * - x402 exact/EVM eip3009：EIP-712/EIP-3009 secp256k1 ecrecover + 广告绑定 + 单次消费；
 * - AP2 mandate.checkout.1：ES256（node:crypto P-256）+ 受信任签发者锚 + exp/nbf + 单次消费；
 * - MPP evm+session voucher/close：EIP-712 EVM Payment Channel v1 + 低 s 检查 + 单次消费；
 *   MPP stripe SPT → unsupported（provider write）；未 provision 轨 → unable-to-verify。
 * - `admitVerifiedIntentDraft`（wave V3 准入绑定）：仅接受本宿主 `verificationRegistry`
 *   签发且对象身份通过校验的 `verified` 结局 —— 任何未验证/克隆/跨宿主伪造结果一律
 *   typed 拒绝 `inbound_not_verified`；主体一律由证据记录重构（调用方 subject 不受信），
 *   草稿实质字段与认证材料矛盾 → typed 拒绝 `inbound_draft_mismatch`。
 */

import { createHash } from "node:crypto";

import {
  canonicalJsonStringify,
  payswapCanonicalDigest,
  type PayswapIntentCompileParams,
  type PayswapProtocolHostVerificationOutcome,
  type PayswapProtocolInboundValidated,
  type PayswapProtocolVerificationSubject,
  type PayswapProtocolTrustContext,
  type PayswapVerifiedInboundIntentAdmission,
  type PayswapVerifiedInboundMaterialClaims,
  type PayswapX402RequirementsBinding,
} from "@zcode/shared/payswap";
import type { PayswapProtocolChallengeRegistry } from "../challengeRegistry.js";
import { verifyPayswapX402Eip3009Authorization } from "./x402Eip3009Verifier.js";
import { verifyPayswapAp2Mandate } from "./ap2MandateVerifier.js";
import { verifyPayswapMppEvmSessionVoucher } from "./mppEvmVerifier.js";
import type {
  PayswapProtocolVerificationEvidence,
  PayswapProtocolVerificationRegistry,
} from "./verificationEvidence.js";
import type { PayswapDurableAdmissionConsumptionPort } from "../../durableState.js";

const MAX_DATE_MS = 8_640_000_000_000_000;

export interface PayswapVerifyInboundGateDeps {
  readonly challengeRegistry: PayswapProtocolChallengeRegistry;
  readonly trustContext: PayswapProtocolTrustContext;
  readonly verificationRegistry: PayswapProtocolVerificationRegistry;
  readonly projectMppBinding: (challenge: unknown) => Record<string, unknown>;
}

function extractX402Signature(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null;
  const paymentPayload = (message as { payload?: unknown }).payload;
  if (typeof paymentPayload !== "object" || paymentPayload === null) return null;
  const schemePayload = (paymentPayload as { payload?: unknown }).payload;
  if (typeof schemePayload !== "object" || schemePayload === null) return null;
  const signature = (schemePayload as { signature?: unknown }).signature;
  return typeof signature === "string" ? signature : null;
}

function extractMppCredentialPayload(message: unknown): unknown {
  if (typeof message !== "object" || message === null) return null;
  const credEnvelope = (message as { payload?: unknown }).payload;
  if (typeof credEnvelope !== "object" || credEnvelope === null) return null;
  return (credEnvelope as { payload?: unknown }).payload ?? null;
}

export async function runPayswapVerifyInbound(
  deps: PayswapVerifyInboundGateDeps,
  translated: PayswapProtocolInboundValidated,
  message: unknown,
  now: Date,
): Promise<PayswapProtocolHostVerificationOutcome> {
  if (translated.protocolId === "x402") {
    return verifyX402Payment(deps, translated, message, now);
  }
  if (translated.protocolId === "mpp") {
    return verifyMppCredential(deps, translated, message, now);
  }
  return verifyAp2Mandate(deps, translated, message, now);
}

async function verifyX402Payment(
  deps: PayswapVerifyInboundGateDeps,
  translated: PayswapProtocolInboundValidated,
  message: unknown,
  now: Date,
): Promise<PayswapProtocolHostVerificationOutcome> {
  const binding = translated.challengeBinding;
  if (binding === undefined || binding.kind !== "x402-requirements-binding") {
    return {
      kind: "unsupported",
      protocolId: translated.protocolId,
      reasonCode: "payload_kind_not_verifiable",
      detail:
        "only x402 payment payloads carry a verifiable payment authorization; requirements advertisements and settlement responses are not credentials",
    };
  }
  const x402Binding = binding as PayswapX402RequirementsBinding;
  if (!deps.trustContext.x402.networks.includes(x402Binding.accepted.network)) {
    return {
      kind: "unable-to-verify",
      protocolId: translated.protocolId,
      reasonCode: "network_not_in_trust_context",
      detail: `network '${x402Binding.accepted.network}' is not in the host trust context; provision it explicitly to enable x402 verification`,
    };
  }
  const signatureHex = extractX402Signature(message);
  if (signatureHex === null) {
    return {
      kind: "invalid",
      protocolId: translated.protocolId,
      reasonCode: "payload_malformed",
      detail: "payment payload does not carry a 65-byte signature string",
    };
  }
  const result = verifyPayswapX402Eip3009Authorization({
    accepted: x402Binding.accepted,
    authorization: x402Binding.authorization,
    signatureHex,
    now,
  });
  if (result.kind !== "verified") {
    return { ...result, protocolId: translated.protocolId };
  }
  const matched = deps.challengeRegistry.x402.match({
    requirementsDigest: x402Binding.requirementsDigest,
    now,
  });
  if (matched.kind === "refused") {
    if (matched.refusal.code === "protocol_challenge_expired") {
      return {
        kind: "expired",
        protocolId: translated.protocolId,
        reasonCode: "challenge_expired",
        detail: matched.refusal.message,
      };
    }
    return {
      kind: "invalid",
      protocolId: translated.protocolId,
      reasonCode: "requirements_never_advertised",
      detail: matched.refusal.message,
    };
  }
  const peeked = deps.challengeRegistry.x402.peekCredential(x402Binding.credentialDigest);
  if (peeked !== null) {
    return {
      kind: "replayed",
      protocolId: translated.protocolId,
      reasonCode: "credential_already_consumed",
      detail: `payment authorization was already consumed at ${peeked.consumedAt}`,
    };
  }
  const validBeforeMs = Number(BigInt(x402Binding.authorization.validBefore)) * 1000;
  const consumed = deps.challengeRegistry.x402.consumeCredential({
    credentialDigest: x402Binding.credentialDigest,
    retainUntil: new Date(Math.min(Math.max(validBeforeMs, 0), MAX_DATE_MS)),
    now,
  });
  if (consumed.kind === "refused") {
    return {
      kind: "replayed",
      protocolId: translated.protocolId,
      reasonCode: "credential_already_consumed",
      detail: consumed.refusal.message,
    };
  }
  const evidence = deps.verificationRegistry.issue({
    protocolId: translated.protocolId,
    versionPin: translated.versionPin,
    untrustedPayloadDigest: translated.untrustedPayloadDigest,
    subjectKind: "x402-payer",
    subjectAddress: result.payerAddress,
    verifiedAt: now.toISOString(),
    // wave V3 准入绑定：主体与协议签名认证过的实质材料随验证快照入证据记录。
    subjectClaims: { address: result.payerAddress },
    material: {
      amount: x402Binding.authorization.value,
      asset: x402Binding.accepted.asset,
      beneficiary: x402Binding.authorization.to,
    },
  });
  return {
    kind: "verified",
    protocolId: translated.protocolId,
    versionPin: translated.versionPin,
    untrustedPayloadDigest: translated.untrustedPayloadDigest,
    verifiedAt: now.toISOString(),
    subject: { kind: "x402-payer", address: result.payerAddress },
    verificationEvidenceRef: evidence.verificationEvidenceRef,
    challenge: {
      challengeId: matched.record.challengeId,
      expiresAt: matched.record.expiresAt,
      consumedAt: consumed.consumedAt,
    },
  };
}

function verifyAp2Mandate(
  deps: PayswapVerifyInboundGateDeps,
  translated: PayswapProtocolInboundValidated,
  message: unknown,
  now: Date,
): PayswapProtocolHostVerificationOutcome {
  const result = verifyPayswapAp2Mandate({
    message,
    trustedIssuers: deps.trustContext.ap2.trustedIssuers,
    now,
  });
  if (result.kind !== "verified") {
    return { ...result, protocolId: translated.protocolId };
  }
  const peeked = deps.challengeRegistry.ap2.peekMandate(result.mandateRef);
  if (peeked !== null) {
    return {
      kind: "replayed",
      protocolId: translated.protocolId,
      reasonCode: "mandate_already_consumed",
      detail: `AP2 mandate '${result.mandateRef}' was already consumed at ${peeked.consumedAt}`,
    };
  }
  const consumed = deps.challengeRegistry.ap2.consumeMandate({
    mandateRef: result.mandateRef,
    retainUntil: new Date(Math.min(Math.max(result.retainUntilMs, 0), MAX_DATE_MS)),
    now,
  });
  if (consumed.kind === "refused") {
    return {
      kind: "replayed",
      protocolId: translated.protocolId,
      reasonCode: "mandate_already_consumed",
      detail: consumed.refusal.message,
    };
  }
  const evidence = deps.verificationRegistry.issue({
    protocolId: translated.protocolId,
    versionPin: translated.versionPin,
    untrustedPayloadDigest: translated.untrustedPayloadDigest,
    subjectKind: "ap2-issuer",
    subjectAddress: `${result.issuer}:${result.mandateRef}`,
    verifiedAt: now.toISOString(),
    // wave V3 准入绑定：主体重构声明。AP2 的 checkout 条款在 SD-JWT 选择性披露下
    // 对验证者不可见 —— v1 无 material 声明（显式边界，shared CONTRACT「P6 wave V3」）。
    subjectClaims: { issuer: result.issuer, mandateRef: result.mandateRef },
  });
  return {
    kind: "verified",
    protocolId: translated.protocolId,
    versionPin: translated.versionPin,
    untrustedPayloadDigest: translated.untrustedPayloadDigest,
    verifiedAt: now.toISOString(),
    subject: { kind: "ap2-issuer", issuer: result.issuer, mandateRef: result.mandateRef },
    verificationEvidenceRef: evidence.verificationEvidenceRef,
  };
}

async function verifyMppCredential(
  deps: PayswapVerifyInboundGateDeps,
  translated: PayswapProtocolInboundValidated,
  message: unknown,
  now: Date,
): Promise<PayswapProtocolHostVerificationOutcome> {
  const binding = translated.challengeBinding;
  if (binding === undefined || binding.kind !== "mpp-challenge-echo") {
    return {
      kind: "unsupported",
      protocolId: translated.protocolId,
      reasonCode: "payload_kind_not_verifiable",
      detail:
        "only MPP credential echoes bound to a host-issued challenge are adjudicable; challenges and receipts are not credentials",
    };
  }
  const record = deps.challengeRegistry.mpp.peek(binding.challengeId);
  if (record === null) {
    return {
      kind: "invalid",
      protocolId: translated.protocolId,
      reasonCode: "challenge_unknown",
      detail: `challenge '${binding.challengeId}' was never issued by this host (unknown / swept / host restarted)`,
    };
  }
  if (record.state === "consumed") {
    return {
      kind: "replayed",
      protocolId: translated.protocolId,
      reasonCode: "challenge_already_consumed",
      detail: `challenge '${binding.challengeId}' was already consumed at ${String(record.consumedAt)}`,
    };
  }
  if (now.getTime() >= Date.parse(record.expiresAt)) {
    return {
      kind: "expired",
      protocolId: translated.protocolId,
      reasonCode: "challenge_expired",
      detail: `challenge '${binding.challengeId}' expired at ${record.expiresAt} (host clock ${now.toISOString()})`,
    };
  }
  let presentedBindingDigest: string;
  try {
    presentedBindingDigest = await payswapCanonicalDigest(
      deps.projectMppBinding(binding.echoedChallenge),
    );
  } catch {
    return {
      kind: "invalid",
      protocolId: translated.protocolId,
      reasonCode: "payload_malformed",
      detail: "credential challenge echo is not a projectable object",
    };
  }
  if (presentedBindingDigest !== record.bindingDigest) {
    return {
      kind: "invalid",
      protocolId: translated.protocolId,
      reasonCode: "binding_mismatch",
      detail: `credential echo binding does not match the issued record for challenge '${binding.challengeId}'`,
    };
  }
  if (record.method === "stripe") {
    return {
      kind: "unsupported",
      protocolId: translated.protocolId,
      reasonCode: "verification_is_provider_write",
      detail:
        "MPP stripe SPT verification requires provider calls (a provider write forbidden before P7); the credential stays an untrusted proposal and the challenge stays unconsumed",
    };
  }
  if (record.method === "evm" && record.intent === "session") {
    const voucherCheck = verifyPayswapMppEvmSessionVoucher({
      requestB64Url: binding.request,
      credentialPayload: extractMppCredentialPayload(message),
      evmChannels: deps.trustContext.mpp.evmChannels,
    });
    if (voucherCheck.kind !== "verified") {
      return { ...voucherCheck, protocolId: translated.protocolId };
    }
    const consumed = deps.challengeRegistry.mpp.consume({
      challengeId: binding.challengeId,
      protocolId: "mpp",
      method: binding.method,
      intent: binding.intent,
      presentedBindingDigest,
      now,
    });
    if (consumed.kind === "refused") {
      return {
        kind: "replayed",
        protocolId: translated.protocolId,
        reasonCode: "challenge_already_consumed",
        detail: consumed.refusal.message,
      };
    }
    const evidence = deps.verificationRegistry.issue({
      protocolId: translated.protocolId,
      versionPin: translated.versionPin,
      untrustedPayloadDigest: translated.untrustedPayloadDigest,
      subjectKind: "mpp-evm-payer",
      subjectAddress: `${voucherCheck.signerAddress}:${voucherCheck.channelId}`,
      verifiedAt: now.toISOString(),
      // wave V3 准入绑定：主体与签名 voucher 认证的累计金额随验证快照入证据记录。
      subjectClaims: { address: voucherCheck.signerAddress, channelId: voucherCheck.channelId },
      material: { amount: voucherCheck.cumulativeAmount },
    });
    return {
      kind: "verified",
      protocolId: translated.protocolId,
      versionPin: translated.versionPin,
      untrustedPayloadDigest: translated.untrustedPayloadDigest,
      verifiedAt: now.toISOString(),
      subject: {
        kind: "mpp-evm-payer",
        address: voucherCheck.signerAddress,
        channelId: voucherCheck.channelId,
      },
      verificationEvidenceRef: evidence.verificationEvidenceRef,
      challenge: {
        challengeId: consumed.record.challengeId,
        expiresAt: consumed.record.expiresAt,
        consumedAt: consumed.record.consumedAt ?? now.toISOString(),
      },
    };
  }
  return {
    kind: "unable-to-verify",
    protocolId: translated.protocolId,
    reasonCode: "rail_verifier_not_provisioned",
    detail: `MPP method '${record.method}' intent '${record.intent}' has no provisioned cryptographic verifier; the credential stays an untrusted proposal and the challenge stays unconsumed`,
  };
}

/** wave V12（正式交接 §2）：admission 证据新鲜度默认界（10 分钟）。宿主面接线
 * 宿主时钟裁决；裸映射核（不带时钟）不裁决 —— 记录的边界，非沉默的洞。 */
export const PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS = 600_000;

/** P8 wave E —— 准入上下文（认证主体/工作区；折入 durable 绑定，不折入稳定重放身份）。 */
export interface PayswapAdmissionContext {
  readonly principalId?: string;
  readonly workspaceId?: string;
}

/**
 * 受控意图映射门（handoff §4；wave V3 准入绑定）：只有本宿主验证注册表真签发、
 * 对象身份未伪造、摘要与协议匹配的 `verified` 结局才允许进入意图映射路径；
 * admitted 的主体一律由证据记录重构（调用方 subject 不受信），草稿实质字段与
 * 认证材料矛盾 → typed `inbound_draft_mismatch`；wave V12：宿主时钟裁决证据
 * 新鲜度（超界 → typed `inbound_evidence_stale`）。
 */
export function admitPayswapVerifiedInboundIntent(
  verificationRegistry: PayswapProtocolVerificationRegistry,
  input: {
    readonly outcome: unknown;
    readonly draft: PayswapIntentCompileParams;
  },
  options?: {
    /** 宿主时钟现值（唯一时间源 —— 调用方供时仅限宿主自身接线）。 */
    readonly now?: Date;
    readonly freshnessBoundMs?: number;
    /** P8 wave E —— durable 准入消费端口（在场 = 唯一消费权威；缺席 = 进程内注册表面）。 */
    readonly durableConsumption?: PayswapDurableAdmissionConsumptionPort;
    /** P8 wave E —— 准入上下文（折入 bindingJson；不折入重放身份）。 */
    readonly admissionContext?: PayswapAdmissionContext;
  },
): PayswapVerifiedInboundIntentAdmission {
  const candidate = input.outcome as Partial<PayswapProtocolHostVerificationOutcome> | null | undefined;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    candidate.kind !== "verified" ||
    typeof candidate.verificationEvidenceRef !== "string" ||
    typeof candidate.protocolId !== "string" ||
    typeof candidate.untrustedPayloadDigest !== "string"
  ) {
    return {
      kind: "refused",
      refusal: {
        code: "inbound_not_verified",
        message:
          "Only a host-verified inbound protocol outcome may enter the trusted intent-mapping path; unverified, structurally validated, or refused payloads are blocked.",
      },
    };
  }
  const evidence = verificationRegistry.lookup(candidate.verificationEvidenceRef);
  if (
    evidence === null ||
    !verificationRegistry.verifier.verify(evidence) ||
    evidence.protocolId !== candidate.protocolId ||
    evidence.untrustedPayloadDigest !== candidate.untrustedPayloadDigest
  ) {
    return {
      kind: "refused",
      refusal: {
        code: "inbound_not_verified",
        message:
          "The supplied verificationEvidenceRef is not an authentic verification record issued by this host for the presented protocol payload.",
      },
    };
  }

  // wave V12（正式交接 §2 陈旧证据缺陷）：证据新鲜度由宿主时钟裁决 —— options.now
  // 缺席（裸映射核，无时钟）不裁决；超界 typed 拒绝 inbound_evidence_stale ——
  // 一个 verified 结局不得仅凭对象身份在宿主时钟前进任意久后无限期重复准入。
  const admissionOptions = options ?? {};
  if (admissionOptions.now !== undefined) {
    const verifiedAtMs = Date.parse(evidence.verifiedAt);
    const boundMs =
      admissionOptions.freshnessBoundMs ?? PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS;
    if (!Number.isFinite(verifiedAtMs) || admissionOptions.now.getTime() - verifiedAtMs > boundMs) {
      return {
        kind: "refused",
        refusal: {
          code: "inbound_evidence_stale",
          message: `The verification evidence record was verified at '${evidence.verifiedAt}', which is outside the admission freshness bound (${boundMs} ms); fail-closed.`,
        },
      };
    }
  }

  // wave V3 准入绑定：主体一律由宿主验证证据记录重构 —— 调用方结局对象上的
  // subject 是不受信输入，任何值（包括伪造主体）都不影响准入结局；证据记录无法
  // 证明主体身份（缺 subjectClaims / 未知 subjectKind）→ fail-closed。
  const subject = reconstructPayswapAdmissionSubject(evidence);
  if (subject === null) {
    return {
      kind: "refused",
      refusal: {
        code: "inbound_not_verified",
        message: `The verification record of this host cannot prove the authenticated subject identity (subjectKind '${evidence.subjectKind}' without structured subject claims); fail-closed.`,
      },
    };
  }

  // wave V3 映射裁决：草稿实质字段与认证材料同时存在且矛盾 → typed 拒绝
  // `inbound_draft_mismatch`；任一侧缺席 = 不矛盾（缺失字段由编译澄清与 P7 exact
  // grant 处理）。映射只覆盖同词表字段：amount（精确十进制）与 recipient（标识
  // 符）—— draft.currency 是 ISO-4217 本地结算币种，认证 asset 是链上资产标识，
  // 两者不同词表，v1 不映射（认证资产由 admitted 的 verifiedMaterial 携带供下游
  // 对账 —— 记录的边界，不是沉默的洞）；purpose/description 同理不投机映射。
  const mismatch = firstPayswapDraftMaterialMismatch(evidence.material, input.draft);
  if (mismatch !== null) {
    return {
      kind: "refused",
      refusal: {
        code: "inbound_draft_mismatch",
        message: `The intent draft's ${mismatch.field} '${mismatch.claimedValue}' contradicts the authenticated protocol claim '${mismatch.authenticatedValue}' on the verified evidence record.`,
      },
    };
  }

  // P8 hotfix（正式交接 §2 Finding A）—— 一次性准入消费：绑定 = 主体（重构值）+
  // 认证材料快照 + 草稿映射键。首次 → admitted；逐字相同的 exact 重试 → admitted
  // replayAdmitted:true（同一 admissionId —— 幂等，零新授权）；任一实质差异 →
  // typed inbound_evidence_replayed。消费先于 admitted 返回，并发准入恰一首次成功。
  const subjectKey = canonicalJsonStringify(subject);
  const materialKey =
    evidence.material === undefined ? "" : canonicalJsonStringify(evidence.material);
  const draftKey = canonicalPayswapAdmissionDraftKey(input.draft);
  // P8 wave E（shared CONTRACT「P8 wave E」）：durable 端口在场时以稳定重放身份经
  // durable 边界消费（唯一消费权威 —— 不再调用进程内注册表 consume）；对象身份/
  // 新鲜度/草稿矛盾裁决全部先于本消费且永不放松；被拒准入在 durable 面零行。
  if (admissionOptions.durableConsumption !== undefined) {
    if (admissionOptions.now === undefined) {
      throw new Error(
        "Payswap durable admission consumption requires the host clock (options.now); a clock-less assembly must not consume durable admissions.",
      );
    }
    const replayIdentity = createHash("sha256")
      .update(
        `payswap-replay-v1|${evidence.protocolId}|${evidence.versionPin}|${evidence.untrustedPayloadDigest}|${subjectKey}|${materialKey}|${draftKey}`,
        "utf8",
      )
      .digest("hex");
    const context = admissionOptions.admissionContext;
    const bindingJson = canonicalJsonStringify({
      subjectKey,
      materialKey,
      draftKey,
      ...(context?.principalId === undefined ? {} : { principalId: context.principalId }),
      ...(context?.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
    });
    const durable = admissionOptions.durableConsumption.consumeAdmission({
      replayIdentity,
      verificationRef: evidence.verificationEvidenceRef,
      bindingJson,
      consumedAt: admissionOptions.now.toISOString(),
    });
    if (durable.status === "refused") {
      if (durable.code !== "verification_replayed") {
        throw new Error(
          "Payswap durable admission consumption refused with an unexpected code; fail-closed.",
        );
      }
      if (durable.storedBindingJson !== bindingJson) {
        return {
          kind: "refused",
          refusal: {
            code: "inbound_evidence_replayed",
            message:
              "This verified inbound message has already admitted an intent with a materially different binding (subject, authenticated claims, mapped draft, or admission context); one verified inbound message authorizes at most one immutable PaySwap intent binding (fail-closed).",
          },
        };
      }
      return Object.freeze({
        kind: "admitted" as const,
        protocolId: evidence.protocolId,
        versionPin: evidence.versionPin,
        verificationEvidenceRef: evidence.verificationEvidenceRef,
        subject,
        verifiedAt: evidence.verifiedAt,
        untrustedPayloadDigest: evidence.untrustedPayloadDigest,
        ...(evidence.material !== undefined ? { verifiedMaterial: evidence.material } : {}),
        admissionId: durable.admissionId,
        replayAdmitted: true,
        draft: input.draft,
      });
    }
    return Object.freeze({
      kind: "admitted" as const,
      protocolId: evidence.protocolId,
      versionPin: evidence.versionPin,
      verificationEvidenceRef: evidence.verificationEvidenceRef,
      subject,
      verifiedAt: evidence.verifiedAt,
      untrustedPayloadDigest: evidence.untrustedPayloadDigest,
      ...(evidence.material !== undefined ? { verifiedMaterial: evidence.material } : {}),
      admissionId: durable.record.admissionId,
      replayAdmitted: false,
      draft: input.draft,
    });
  }
  // 进程内消费面（无 durable 装配的法则电池诚实边界：一次性范围 = 进程生命周期）。
  const consumption = verificationRegistry.consume({
    evidence,
    binding: { subjectKey, materialKey, draftKey },
  });
  if (consumption.kind === "refused") {
    return {
      kind: "refused",
      refusal:
        consumption.code === "inbound_not_verified"
          ? {
              code: "inbound_not_verified",
              message:
                "The presented verification evidence failed the host object-identity check at admission consumption; forged or cloned outcomes cannot consume a record.",
            }
          : {
              code: "inbound_evidence_replayed",
              message:
                "This verification evidence has already admitted an intent with different authenticated material; one verified inbound message authorizes at most one immutable PaySwap intent binding (fail-closed).",
            },
    };
  }
  return Object.freeze({
    kind: "admitted" as const,
    protocolId: evidence.protocolId,
    versionPin: evidence.versionPin,
    verificationEvidenceRef: evidence.verificationEvidenceRef,
    subject,
    verifiedAt: evidence.verifiedAt,
    untrustedPayloadDigest: evidence.untrustedPayloadDigest,
    ...(evidence.material !== undefined ? { verifiedMaterial: evidence.material } : {}),
    admissionId: consumption.admissionId,
    replayAdmitted: consumption.replay,
    draft: input.draft,
  });
}

/**
 * P8 hotfix（Finding A）：准入消费绑定的草稿键 —— **恰镜像映射词表**
 * （firstPayswapDraftMaterialMutation 比较器的同两个字段）：amount（精确十进制
 * 规范化 —— "10000" ≡ "10000.00"）与 recipient（大小写折叠）。映射词表之外的
 * 草稿字段（currency/purpose/kind/operation/recipientId/描述）**不进键** ——
 * wave V3 法则原样：它们不与认证材料裁决，改变它们不是「另一个意图绑定」，
 * 而是同一绑定的 exact 重试臂（幂等 admitted，零新授权）。认证资产/ISO 币种
 * 不同词表，不做等价推断（V3 边界原样）。
 */
function canonicalPayswapAdmissionDraftKey(draft: PayswapIntentCompileParams): string {
  const amountCanonical = (() => {
    if (draft.amount === undefined) return null;
    const parsed = parseExactDecimalUnscaled(draft.amount);
    if (parsed === null) return draft.amount;
    // 约去尾零（规范化到最低项）："10000" 与 "10000.00" 同值同键（十进制等值法则镜像）。
    let { unscaled, scale } = parsed;
    while (scale > 0 && unscaled % 10n === 0n) {
      unscaled /= 10n;
      scale -= 1;
    }
    return `${unscaled}e${scale}`;
  })();
  return canonicalJsonStringify({
    amount: amountCanonical,
    recipient: draft.recipient?.toLowerCase() ?? null,
  });
}

/** 由宿主验证证据记录重构认证主体（wave V3）—— 无法证明主体身份 → null（fail-closed）。 */
function reconstructPayswapAdmissionSubject(
  evidence: PayswapProtocolVerificationEvidence,
): PayswapProtocolVerificationSubject | null {
  const claims = evidence.subjectClaims;
  if (claims === undefined) return null;
  switch (evidence.subjectKind) {
    case "x402-payer":
      return claims.address !== undefined ? { kind: "x402-payer", address: claims.address } : null;
    case "ap2-issuer":
      return claims.issuer !== undefined && claims.mandateRef !== undefined
        ? { kind: "ap2-issuer", issuer: claims.issuer, mandateRef: claims.mandateRef }
        : null;
    case "mpp-evm-payer":
      return claims.address !== undefined && claims.channelId !== undefined
        ? { kind: "mpp-evm-payer", address: claims.address, channelId: claims.channelId }
        : null;
    default:
      return null;
  }
}

/** 精确十进制解析（符号 + 无标度数字 + 小数位数）—— 非十进制字符串 = null。 */
function parseExactDecimalUnscaled(input: string): { unscaled: bigint; scale: number } | null {
  if (!/^[+-]?\d+(\.\d+)?$/.test(input)) return null;
  const negative = input.startsWith("-");
  const unsigned = input.replace(/^[+-]/, "");
  const dotAt = unsigned.indexOf(".");
  const intPart = dotAt === -1 ? unsigned : unsigned.slice(0, dotAt);
  const fracPart = dotAt === -1 ? "" : unsigned.slice(dotAt + 1);
  const digits = BigInt(intPart + fracPart);
  return { unscaled: negative ? -digits : digits, scale: fracPart.length };
}

/** 十进制值相等（"10000" === "10000.00"）；任一侧非十进制 → false（矛盾）。 */
function canonicalDecimalEqual(a: string, b: string): boolean {
  const left = parseExactDecimalUnscaled(a);
  const right = parseExactDecimalUnscaled(b);
  if (left === null || right === null) return false;
  const scale = Math.max(left.scale, right.scale);
  return (
    left.unscaled * 10n ** BigInt(scale - left.scale) ===
    right.unscaled * 10n ** BigInt(scale - right.scale)
  );
}

function caseInsensitiveIdentifierEqual(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

interface PayswapDraftMaterialMismatch {
  readonly field: "amount" | "recipient";
  readonly authenticatedValue: string;
  readonly claimedValue: string;
}

function firstPayswapDraftMaterialMismatch(
  material: PayswapVerifiedInboundMaterialClaims | undefined,
  draft: PayswapIntentCompileParams,
): PayswapDraftMaterialMismatch | null {
  if (material === undefined) return null;
  if (
    draft.amount !== undefined &&
    material.amount !== undefined &&
    !canonicalDecimalEqual(draft.amount, material.amount)
  ) {
    return { field: "amount", authenticatedValue: material.amount, claimedValue: draft.amount };
  }
  if (
    draft.recipient !== undefined &&
    material.beneficiary !== undefined &&
    !caseInsensitiveIdentifierEqual(draft.recipient, material.beneficiary)
  ) {
    return {
      field: "recipient",
      authenticatedValue: material.beneficiary,
      claimedValue: draft.recipient,
    };
  }
  return null;
}
