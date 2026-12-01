/**
 * P6 wave V1 —— verified inbound protocol gate 的类型半（TL1 handoff §4：
 * 「Implement the P6 `verifyInbound` gate」；结构验证 ≠ 密码学验证的 P3 边界
 * 在本类型面上闭合为 typed 验证结局）。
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
 * 4. **信任上下文是宿主解析的**：trust anchors / 网络 allowlist 来自宿主装配
 *    （操作员供给），永不来自 wire 载荷或适配器。wave V1 的 ap2/mpp 信任集
 *    是类型级空集 —— 权威验证材料缺席的协议 refuse 该能力，不实现投机验证
 *    路径（handoff §4「Protocol-specific work」）。
 * 5. **无权威外溢**：本文件纯类型；无 IO、无时钟、无随机、无加密原语。
 */

import type { PayswapProtocolId } from "./protocol-facts.js";

// ---------------------------------------------------------------------------
// reasonCode 闭集（每臂独立数组 —— 成员资格由宿主电池钉住）
// ---------------------------------------------------------------------------

/** `invalid` 臂：结构合法但验证失败的确定性事实（签名 / 绑定 / 广告锚）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_INVALID_REASONS = [
  "signature_invalid",
  "payload_malformed",
  "binding_mismatch",
  "requirements_never_advertised",
  "challenge_unknown",
] as const;
export type PayswapProtocolVerificationInvalidReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_INVALID_REASONS)[number];

/** `unsupported` 臂：被钉住的协议能力明确不做验证（provider write 等）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_UNSUPPORTED_REASONS = [
  "payload_kind_not_verifiable",
  "verification_is_provider_write",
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

/** `stale` 臂：窗口未开始（授权尚未生效 —— 与已过期分立）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_STALE_REASONS = [
  "authorization_window_not_started",
] as const;
export type PayswapProtocolVerificationStaleReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_STALE_REASONS)[number];

/** `expired` 臂：新鲜度/窗口已过（宿主时钟裁决）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_EXPIRED_REASONS = [
  "authorization_window_expired",
  "challenge_expired",
] as const;
export type PayswapProtocolVerificationExpiredReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_EXPIRED_REASONS)[number];

/** `replayed` 臂：单次使用身份已被消费（challenge / 付款授权）。 */
export const PAYSWAP_PROTOCOL_VERIFICATION_REPLAYED_REASONS = [
  "challenge_already_consumed",
  "credential_already_consumed",
] as const;
export type PayswapProtocolVerificationReplayedReason =
  (typeof PAYSWAP_PROTOCOL_VERIFICATION_REPLAYED_REASONS)[number];

// ---------------------------------------------------------------------------
// verified 臂的主体与证据引用（wave V1 闭集：x402 付款人地址）
// ---------------------------------------------------------------------------

export type PayswapProtocolVerificationSubject =
  | { readonly kind: "x402-payer"; readonly address: string };

// ---------------------------------------------------------------------------
// 信任上下文（宿主装配解析 —— 永不来自 wire）
// ---------------------------------------------------------------------------

/**
 * wave V1 的信任上下文：x402 的网络 allowlist（CAIP-2，链 id 由宿主装配钉住）；
 * ap2 / mpp 的可验证集是**类型级空集**（`readonly never[]`）—— 权威验证材料
 * 未 provision 的协议在类型面就拒绝配置，fail-closed。
 */
export interface PayswapProtocolTrustContext {
  readonly x402: { readonly networks: readonly string[] };
  readonly ap2: { readonly trustedIssuers: readonly never[] };
  readonly mpp: { readonly verifiableRails: readonly never[] };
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
