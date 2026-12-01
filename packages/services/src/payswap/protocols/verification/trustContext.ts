/**
 * P6 wave V1/V2 —— 宿主信任上下文装配（handoff §4「trusted issuer or signer
 * configuration」的宿主半）。
 *
 * 法则（normative）：
 * 1. **信任材料只从宿主装配进入**：本工厂是唯一的信任上下文来源；wire 载荷、
 *    适配器与 agent 永不提供信任锚（shared verify-inbound.ts 法则 4）。
 * 2. **缺省全空（fail-closed）**：生产缺省全部信任集为空数组 —— 未显式
 *    provision 的网络、签发者或通道一律答 unable-to-verify。
 * 3. **严格输入校验**：
 *    - x402 网络必须匹配 CAIP-2 `eip155:<chainId>`；
 *    - AP2 信任锚必须为 P-256 公钥 JWK（禁止私钥字段 `d` 混入信任锚）；
 *    - MPP EVM 通道锚必须携正整数 `chainId`、40-hex `escrowContract`/
 *      `authorizedSigner`、64-hex `channelId`。
 * 4. **无权威外溢**：纯同步、无 IO、无时钟、无随机；返回深冻结快照。
 */

import type {
  PayswapAp2TrustedIssuerAnchor,
  PayswapMppEvmChannelTrustAnchor,
  PayswapProtocolTrustContext,
} from "@zcode/shared/payswap";

const EIP155_NETWORK_REGEX = /^eip155:\d+$/;
const EVM_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_HEX_REGEX = /^0x[0-9a-fA-F]{64}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

export interface PayswapProtocolTrustContextInput {
  readonly x402?: {
    readonly networks?: readonly string[];
  };
  readonly ap2?: {
    readonly trustedIssuers?: readonly PayswapAp2TrustedIssuerAnchor[];
  };
  readonly mpp?: {
    readonly evmChannels?: readonly PayswapMppEvmChannelTrustAnchor[];
  };
}

export function createPayswapProtocolTrustContext(
  input: PayswapProtocolTrustContextInput = {},
): PayswapProtocolTrustContext {
  const rawNetworks = input.x402?.networks ?? [];
  for (const network of rawNetworks) {
    if (!EIP155_NETWORK_REGEX.test(network)) {
      throw new Error(
        `Payswap trust context refused x402 network '${network}': the landed x402 supported subset is exact on eip155:* — other networks are not provisionable.`,
      );
    }
  }

  const rawIssuers = input.ap2?.trustedIssuers ?? [];
  const trustedIssuers: PayswapAp2TrustedIssuerAnchor[] = [];
  for (const anchor of rawIssuers) {
    if (anchor.issuer.trim().length === 0) {
      throw new Error("Payswap trust context refused an AP2 anchor with an empty issuer.");
    }
    const jwkObj = anchor.jwk as Record<string, unknown>;
    if ("d" in jwkObj && jwkObj.d !== undefined) {
      throw new Error(
        `Payswap trust context refused AP2 anchor '${anchor.issuer}': private JWK field 'd' must never enter trust anchors.`,
      );
    }
    if (
      anchor.jwk.kty !== "EC" ||
      anchor.jwk.crv !== "P-256" ||
      !BASE64URL_REGEX.test(anchor.jwk.x) ||
      !BASE64URL_REGEX.test(anchor.jwk.y)
    ) {
      throw new Error(
        `Payswap trust context refused AP2 anchor '${anchor.issuer}': only P-256 EC public JWKs (ES256) are supported.`,
      );
    }
    trustedIssuers.push(
      Object.freeze({
        issuer: anchor.issuer,
        ...(anchor.kid !== undefined ? { kid: anchor.kid } : {}),
        jwk: Object.freeze({
          kty: "EC" as const,
          crv: "P-256" as const,
          x: anchor.jwk.x,
          y: anchor.jwk.y,
        }),
      }),
    );
  }

  const rawChannels = input.mpp?.evmChannels ?? [];
  const evmChannels: PayswapMppEvmChannelTrustAnchor[] = [];
  for (const ch of rawChannels) {
    if (
      !Number.isInteger(ch.chainId) ||
      ch.chainId <= 0 ||
      !EVM_ADDRESS_REGEX.test(ch.escrowContract) ||
      !EVM_ADDRESS_REGEX.test(ch.authorizedSigner) ||
      !BYTES32_HEX_REGEX.test(ch.channelId)
    ) {
      throw new Error(
        `Payswap trust context refused malformed MPP EVM channel anchor '${String(ch.channelId)}'.`,
      );
    }
    evmChannels.push(
      Object.freeze({
        chainId: ch.chainId,
        escrowContract: ch.escrowContract.toLowerCase(),
        channelId: ch.channelId.toLowerCase(),
        authorizedSigner: ch.authorizedSigner.toLowerCase(),
      }),
    );
  }

  return Object.freeze({
    x402: Object.freeze({
      networks: Object.freeze([...new Set(rawNetworks)].sort()),
    }),
    ap2: Object.freeze({
      trustedIssuers: Object.freeze(trustedIssuers),
    }),
    mpp: Object.freeze({
      verifiableRails: Object.freeze([]),
      evmChannels: Object.freeze(evmChannels),
    }),
  });
}
