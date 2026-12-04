/**
 * P6 wave V1/V2 —— verified inbound protocol gate 的类型半（TL1 handoff §4：
 * 「Implement the P6 `verifyInbound` gate」；结构验证 ≠ 密码学验证的 P3 边界
 * 在本类型面上闭合为 typed 验证结局，并把受控意图映射门钉在宿主权威上）。
 *
 * 法则（normative）：
 * 1. **闭集结局**：进站凭据的验证结局是七臂闭集 —— verified / invalid / stale /
 *    expired / replayed / unsupported / unable-to-verify。未知或不支持的验证
 *    结果**永不**转成 verified（fail-closed）。
 * 2. **verified 只能由宿主铸造**：`kind: "verified"` 的结局只能出自宿主的
 *    `verifyInbound` 门（services 协议宿主）—— 协议适配器的类型面根本无法
 *    表达该臂（`translateInbound` 的结局 union 没有 verified）；适配器也不能
 *    自证凭据（host-authenticated）。
 * 3. **reasonCode 闭集**：每臂的 reasonCode 是导出常量数组的成员 —— 新增臂或
 *    码必须先扩表（与 refusal vocabulary 同一纪律），成员资格永不复制。
 * 4. **信任上下文是宿主解析的**：trust anchors / 网络 allowlist / 通道签名者
 *    来自宿主装配（操作员供给），永不来自 wire 载荷或适配器。生产缺省全部为
 *    空集 —— 未 provision 信任材料的协议能力 fail-closed 答 unable-to-verify，
 *    绝不实现投机验证路径（handoff §4「Protocol-specific work」）。
 * 5. **受控意图映射门（wave V3 准入绑定）**：只有经宿主验证注册表真验证通过的
 *    `verified` 结局才能进入信任意图映射路径（`admitVerifiedIntentDraft`）；任何
 *    未验证/伪造/跨宿主复制的结果一律 typed 拒绝 `inbound_not_verified`。admitted
 *    的 `subject` 一律由宿主验证证据记录重构（`subjectKind` + 结构化
 *    `subjectClaims`）—— 调用方结局对象上的 `subject` 是不受信输入，任何值都不
 *    影响准入；证据记录无法证明主体身份（缺 subjectClaims / 未知 subjectKind）
 *    → fail-closed 拒绝。协议签名认证过的实质材料（amount/asset/beneficiary）
 *    由验证臂在签发时快照进证据记录；准入时与草稿做同词表规范映射裁决（amount
 *    = 精确十进制值相等；recipient = 标识符大小写无关相等）—— 矛盾一律 typed
 *    拒绝 `inbound_draft_mismatch`。draft.currency 是 ISO-4217 本地结算币种，
 *    认证 asset 是链上资产标识 —— 不同词表，v1 不映射（认证资产由 admitted 的
 *    verifiedMaterial 携带供下游对账 —— 记录的边界）；任一侧缺席 = 不矛盾
 *    （缺失字段由编译澄清与 P7 exact grant 处理；purpose/description 同理不
 *    投机映射）。
 * 6. **无权威外溢**：本文件纯类型；无 IO、无时钟、无随机、无加密原语。
 */

import type { PayswapProtocolId } from "./protocol-facts.js";
import type { PayswapIntentCompileParams } from "../operations.js";

// ---------------------------------------------------------------------------
// reasonCode 闭集（每臂独立数组 —— 成员资格由宿主电池钉住）
// ---------------------------------------------------------------------------

/** `invalid` 臂：结构合法但验证失败的确定性事实（签名 / 绑定 / 锚 / 摘要）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_INVALID_REASONS = [
  "signature_invalid",
  "payload_malformed",
  "binding_mismatch",
  "requirements_never_advertised",
  "challenge_unknown",
  "unknown_trust_anchor",
  "digest_mismatch",
] as const;
export type PayswapProtocolVerificationInvalidReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_INVALID_REASONS)[number];

/** `unsupported` 臂：被钉住的协议能力明确不做验证（provider write / 不支持算法等）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_UNSUPPORTED_REASONS = [
  "payload_kind_not_verifiable",
  "verification_is_provider_write",
  "algorithm_unsupported",
] as const;
export type PayswapProtocolVerificationUnsupportedReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_UNSUPPORTED_REASONS)[number];

/** `unable-to-verify` 臂：权威信任材料缺席 —— refuse 而非投机（handoff §4）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_UNABLE_REASONS = [
  "trust_anchors_not_provisioned",
  "network_not_in_trust_context",
  "rail_verifier_not_provisioned",
] as const;
export type PayswapProtocolVerificationUnableReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_UNABLE_REASONS)[number];

/** `stale` 臂：窗口未开始（授权/mandate 尚未生效 —— 与已过期分立）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_STALE_REASONS = [
  "authorization_window_not_started",
  "mandate_not_yet_valid",
] as const;
export type PayswapProtocolVerificationStaleReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_STALE_REASONS)[number];

/** `expired` 臂：新鲜度/窗口已过（宿主时钟裁决）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_EXPIRED_REASONS = [
  "authorization_window_expired",
  "challenge_expired",
  "mandate_expired",
] as const;
export type PayswapProtocolVerificationExpiredReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_EXPIRED_REASONS)[number];

/** `replayed` 臂：单次使用身份已被消费（challenge / 付款授权 / mandate）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_REPLAYED_REASONS = [
  "challenge_already_consumed",
  "credential_already_consumed",
  "mandate_already_consumed",
] as const;
export type PayswapProtocolVerificationReplayedReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_REPLAYED_REASONS)[number];

// ---------------------------------------------------------------------------
// verified 臂的主体与信任锚配置
// ---------------------------------------------------------------------------

export type PayswapProtocolVerificationSubject =
  | { readonly kind: "x402-payer"; readonly address: string }
  | { readonly kind: "ap2-issuer"; readonly issuer: string; readonly mandateRef: string }
  | { readonly kind: "mpp-evm-payer"; readonly address: string; readonly channelId: string };

/** AP2 SD-JWT 受信任签发者公钥锚（宿主装配供给；仅支持 ES256 P-256 JWK）。 */
export interface PayswapAp2TrustedIssuerAnchor {
  readonly issuer: string;
  readonly kid?: string;
  /** P-256 EC public JWK（kty:"EC", crv:"P-256", x, y —— 私钥字段禁止）。 */
  readonly jwk: Readonly<{
    readonly kty: "EC";
    readonly crv: "P-256";
    readonly x: string;
    readonly y: string;
  }>;
}

/** MPP EVM Payment Channel v1 受信任通道配置（宿主装配供给）。 */
export interface PayswapMppEvmChannelTrustAnchor {
  readonly chainId: number;
  readonly escrowContract: string;
  readonly channelId: string;
  readonly authorizedSigner: string;
}

// ---------------------------------------------------------------------------
// 信任上下文（宿主装配解析 —— 永不来自 wire）
// ---------------------------------------------------------------------------

/**
 * 宿主信任上下文：生产缺省三者均为空数组（全部 fail-closed 答 unable-to-verify）；
 * 操作员在宿主装配侧按协议显式 provision 后，对应支持子集才启用真实密码学验证。
 */
export interface PayswapProtocolTrustContext {
  readonly x402: { readonly networks: readonly string[] };
  readonly ap2: { readonly trustedIssuers: readonly PayswapAp2TrustedIssuerAnchor[] };
  readonly mpp: {
    readonly verifiableRails: readonly never[];
    readonly evmChannels: readonly PayswapMppEvmChannelTrustAnchor[];
  };
}

// ---------------------------------------------------------------------------
// 验证结局闭集（七臂）
// ---------------------------------------------------------------------------

/** 进站凭据的宿主验证结局（`verifyInbound` 的返回 union；closed）。 */
export type PayswapProtocolVerificationOutcome =
  | {
      readonly kind: "verified";
      readonly protocolId: PayswapProtocolId;
      readonly versionPin: string;
      readonly untrustedPayloadDigest: string;
      readonly verifiedAt: string;
      readonly subject: PayswapProtocolVerificationSubject;
      /** 宿主验证证据注册表签发的引用（对象身份不可伪造 —— 与结算证据权威同纪律）。 */
      readonly verificationEvidenceRef: string;
      /** challenge 关联信息（单次消费已在宿主原子完成 —— verified 蕴含消费成功）。 */
      readonly challenge?: {
        readonly challengeId: string;
        readonly expiresAt: string;
        readonly consumedAt: string;
      };
    }
  | {
      readonly kind: "invalid";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationInvalidReason;
      readonly detail: string;
    }
  | {
      readonly kind: "stale";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationStaleReason;
      readonly detail: string;
    }
  | {
      readonly kind: "expired";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationExpiredReason;
      readonly detail: string;
    }
  | {
      readonly kind: "replayed";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationReplayedReason;
      readonly detail: string;
    }
  | {
      readonly kind: "unsupported";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationUnsupportedReason;
      readonly detail: string;
    }
  | {
      readonly kind: "unable-to-verify";
      readonly protocolId: PayswapProtocolId;
      readonly reasonCode: PayswapProtocolVerificationUnableReason;
      readonly detail: string;
    };

/**
 * 宿主 `verifyInbound` 的完整结局（验证结局 union + 结构验证拒绝臂 —— 结构
 * 非法消息在适配器 translate 就 typed 拒绝，永不进入验证裁决）。
 */
export type PayswapProtocolHostVerificationOutcome =
  | PayswapProtocolVerificationOutcome
  | { readonly kind: "refused"; readonly refusal: { readonly code: string; readonly message: string } };

// ---------------------------------------------------------------------------
// 受控意图映射门结局（handoff §4：只有宿主验证通过的结果才能进入意图映射）
// ---------------------------------------------------------------------------

/**
 * 受控意图映射门的拒绝码闭集（wave V3；wave V12 增列陈旧证据）：未验证
 * （inbound_not_verified）、草稿实质映射矛盾（inbound_draft_mismatch）与陈旧
 * 证据（inbound_evidence_stale）—— 新增码必须先扩表（与 refusal vocabulary
 * 同一纪律），成员资格永不复制。
 */
export const PAYSWAP_INBOUND_INTENT_ADMISSION_REFUSAL_CODES = [
  "inbound_not_verified",
  "inbound_draft_mismatch",
  "inbound_evidence_stale",
  "inbound_evidence_replayed",
] as const;
export type PayswapInboundIntentAdmissionRefusalCode =
  (typeof PAYSWAP_INBOUND_INTENT_ADMISSION_REFUSAL_CODES)[number];

/**
 * 协议签名认证过的实质材料声明（wave V3）：验证臂在证据签发时按协议快照 ——
 * x402：EIP-3009 `authorization.value` + host-issued `accepted.asset` +
 * `authorization.to`；MPP evm：签名 voucher 的 `cumulativeAmount`；AP2：SD-JWT
 * 选择性披露使 closed mandate 的 checkout 条款对验证者不可见 —— v1 无 material
 * 声明（显式边界）。协议不认证的字段缺席；缺席 ≠ 未声明，不参与映射裁决。
 */
export interface PayswapVerifiedInboundMaterialClaims {
  readonly amount?: string;
  readonly asset?: string;
  readonly beneficiary?: string;
}

export type PayswapVerifiedInboundIntentAdmission =
  | {
      readonly kind: "admitted";
      readonly protocolId: PayswapProtocolId;
      readonly versionPin: string;
      readonly verificationEvidenceRef: string;
      /** 由宿主验证证据记录重构的主体（wave V3 —— 永不来自调用方结局对象）。 */
      readonly subject: PayswapProtocolVerificationSubject;
      readonly verifiedAt: string;
      /** 证据记录中的已验证载荷摘要（认证事实 —— 供下游路由/授权锚定）。 */
      readonly untrustedPayloadDigest: string;
      /** 证据记录的认证实质声明快照（协议未认证时缺席）。 */
      readonly verifiedMaterial?: PayswapVerifiedInboundMaterialClaims;
      /**
       * P8 hotfix（正式交接 §2 Finding A）：本证据记录的一次性准入消费凭证 —— 同一
       * （ref, 主体, 认证材料, 草稿映射）绑定的确定性摘要；exact 重试返回同一 id。
       * 下游（P8-B 编译面）以此锚定「一条认证消息至多一个意图」。
       */
      readonly admissionId: string;
      /**
       * exact 重试臂：同一绑定再次准入时 true（幂等 —— 同一 admissionId、零新授权；
       * 任何实质差异都已是 typed inbound_evidence_replayed 拒绝，永不抵达此处）。
       */
      readonly replayAdmitted: boolean;
      readonly draft: PayswapIntentCompileParams;
    }
  | {
      readonly kind: "refused";
      readonly refusal: {
        readonly code: PayswapInboundIntentAdmissionRefusalCode;
        readonly message: string;
      };
    };
