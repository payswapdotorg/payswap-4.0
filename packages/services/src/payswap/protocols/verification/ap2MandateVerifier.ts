/**
 * P6 wave V2 —— AP2 mandate SD-JWT ES256 密码学验证器（Node.js 内置审计
 * `node:crypto` OpenSSL ES256/P-256 —— 零新第三方依赖）。
 *
 * 法则（normative）：
 * 1. **权威验证机制**：对 `mandate.checkout.1` 携带的 compact JWS
 *    `checkout_jwt`（`header.payload.signature`）做严格 ES256（ECDSA P-256
 *    + SHA-256，IEEE P1363 64 字节签名编码）验签；非 ES256 算法（如 none /
 *    HS256 / RS256）一律答 `unsupported / algorithm_unsupported`。
 * 2. **信任锚闭集**：只接受宿主信任上下文中显式 provision 的 P-256 公钥锚；
 *    信任锚空集 = `unable-to-verify / trust_anchors_not_provisioned`；未知
 *    签发者 = `invalid / unknown_trust_anchor`；JWT `iss` 与 mandate `iss`
 *    不一致 = `invalid / binding_mismatch`。
 * 3. **新鲜度与摘要**：宿主时钟裁决 `exp`（已过期 → `expired /
 *    mandate_expired`）与 `nbf`（未生效 → `stale / mandate_not_yet_valid`）；
 *    同时独立复核 `checkout_hash == base64url(sha-256(checkout_jwt))`（防绕过
 *    适配器直接调用时摘要错配 → `invalid / digest_mismatch`）。
 * 4. **重放防护**：由宿主注册表按 mandate 唯一标识（`checkout_hash` /
 *    `jti`）原子单次消费 —— 验签失败不消费。
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import type { PayswapAp2TrustedIssuerAnchor } from "@zcode/shared/payswap";

export type PayswapAp2VerificationOutcome =
  | {
      readonly kind: "verified";
      readonly issuer: string;
      readonly mandateRef: string;
      readonly retainUntilMs: number;
    }
  | {
      readonly kind: "invalid";
      readonly reasonCode:
        | "signature_invalid"
        | "payload_malformed"
        | "binding_mismatch"
        | "unknown_trust_anchor"
        | "digest_mismatch";
      readonly detail: string;
    }
  | {
      readonly kind: "unsupported";
      readonly reasonCode: "algorithm_unsupported" | "payload_kind_not_verifiable";
      readonly detail: string;
    }
  | {
      readonly kind: "expired";
      readonly reasonCode: "mandate_expired";
      readonly detail: string;
    }
  | {
      readonly kind: "stale";
      readonly reasonCode: "mandate_not_yet_valid";
      readonly detail: string;
    }
  | {
      readonly kind: "unable-to-verify";
      readonly reasonCode: "trust_anchors_not_provisioned";
      readonly detail: string;
    };

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

export function verifyPayswapAp2Mandate(input: {
  readonly message: unknown;
  readonly trustedIssuers: readonly PayswapAp2TrustedIssuerAnchor[];
  readonly now: Date;
}): PayswapAp2VerificationOutcome {
  if (input.trustedIssuers.length === 0) {
    return {
      kind: "unable-to-verify",
      reasonCode: "trust_anchors_not_provisioned",
      detail:
        "AP2 verification requires provisioned SD-JWT trusted-issuer anchors; none are provisioned in the host trust context.",
    };
  }
  if (typeof input.message !== "object" || input.message === null) {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "AP2 inbound message must be an object.",
    };
  }
  const envelope = input.message as { ap2Kind?: unknown; payload?: unknown };
  if (envelope.ap2Kind !== "mandate" || typeof envelope.payload !== "object" || envelope.payload === null) {
    return {
      kind: "unsupported",
      reasonCode: "payload_kind_not_verifiable",
      detail: "Only AP2 checkout mandates carrying a signed checkout_jwt are verifiable in wave V2.",
    };
  }
  const mandate = envelope.payload as Record<string, unknown>;
  if (mandate.vct !== "mandate.checkout.1" || typeof mandate.checkout_jwt !== "string") {
    return {
      kind: "unsupported",
      reasonCode: "payload_kind_not_verifiable",
      detail: `AP2 mandate vct '${String(mandate.vct)}' has no compact JWS checkout_jwt verifiable in wave V2.`,
    };
  }
  const checkoutJwt = mandate.checkout_jwt;
  // 独立复核无密钥 SHA-256 摘要绑定（防摘要不一致进入验签）。
  if (
    typeof mandate.checkout_hash !== "string" ||
    sha256Base64Url(checkoutJwt) !== mandate.checkout_hash
  ) {
    return {
      kind: "invalid",
      reasonCode: "digest_mismatch",
      detail: "AP2 checkout_hash does not match base64url(sha-256(checkout_jwt)).",
    };
  }

  const parts = checkoutJwt.split(".");
  if (parts.length !== 3) {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "AP2 checkout_jwt is not a 3-segment compact JWS.",
    };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodeBase64UrlJson(headerB64);
  const jwtPayload = decodeBase64UrlJson(payloadB64);
  if (header === null || jwtPayload === null) {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "AP2 checkout_jwt header or payload is not a valid base64url JSON object.",
    };
  }
  if (header.alg !== "ES256") {
    return {
      kind: "unsupported",
      reasonCode: "algorithm_unsupported",
      detail: `AP2 checkout_jwt algorithm '${String(header.alg)}' is not supported; only ES256 (P-256) is permitted.`,
    };
  }

  const mandateIss = typeof mandate.iss === "string" ? mandate.iss : undefined;
  const jwtIss = typeof jwtPayload.iss === "string" ? jwtPayload.iss : undefined;
  if (mandateIss !== undefined && jwtIss !== undefined && mandateIss !== jwtIss) {
    return {
      kind: "invalid",
      reasonCode: "binding_mismatch",
      detail: `AP2 mandate iss '${mandateIss}' does not match checkout_jwt iss '${jwtIss}'.`,
    };
  }
  const issuer = jwtIss ?? mandateIss;
  if (issuer === undefined || issuer.length === 0) {
    return {
      kind: "invalid",
      reasonCode: "unknown_trust_anchor",
      detail: "AP2 mandate carries no issuer claim to bind against a trusted anchor.",
    };
  }

  const headerKid = typeof header.kid === "string" ? header.kid : undefined;
  const anchor = input.trustedIssuers.find(
    (candidate) =>
      candidate.issuer === issuer &&
      (candidate.kid === undefined || headerKid === undefined || candidate.kid === headerKid),
  );
  if (anchor === undefined) {
    return {
      kind: "invalid",
      reasonCode: "unknown_trust_anchor",
      detail: `Issuer '${issuer}'${headerKid ? ` (kid '${headerKid}')` : ""} is not in the host trusted-issuer anchors.`,
    };
  }

  // 宿主时钟新鲜度裁决（exp / nbf；mandate 级或 JWT 载荷级均受约束）。
  const nowSec = Math.floor(input.now.getTime() / 1000);
  const expCandidates = [mandate.exp, jwtPayload.exp].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  for (const exp of expCandidates) {
    if (nowSec >= exp) {
      return {
        kind: "expired",
        reasonCode: "mandate_expired",
        detail: `AP2 mandate expired at ${exp} (host clock ${nowSec}).`,
      };
    }
  }
  const nbfCandidates = [mandate.nbf, jwtPayload.nbf].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  for (const nbf of nbfCandidates) {
    if (nowSec < nbf) {
      return {
        kind: "stale",
        reasonCode: "mandate_not_yet_valid",
        detail: `AP2 mandate is not valid before ${nbf} (host clock ${nowSec}).`,
      };
    }
  }

  // ES256 验签（IEEE P1363 64 字节 r‖s —— RFC 7515 §3.4）。
  const sigBytes = Buffer.from(sigB64, "base64url");
  if (sigBytes.length !== 64) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: `ES256 JWS signature must be exactly 64 bytes (got ${sigBytes.length}).`,
    };
  }
  try {
    const publicKey = createPublicKey({
      key: { kty: anchor.jwk.kty, crv: anchor.jwk.crv, x: anchor.jwk.x, y: anchor.jwk.y },
      format: "jwk",
    });
    const ok = verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      sigBytes,
    );
    if (!ok) {
      return {
        kind: "invalid",
        reasonCode: "signature_invalid",
        detail: `ES256 signature verification failed for issuer '${issuer}'.`,
      };
    }
  } catch {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: `ES256 signature verification errored for issuer '${issuer}'.`,
    };
  }

  const maxExpSec = expCandidates.length > 0 ? Math.max(...expCandidates) : nowSec + 86_400;
  const mandateRef =
    typeof jwtPayload.jti === "string" && jwtPayload.jti.length > 0
      ? `${issuer}:${jwtPayload.jti}`
      : mandate.checkout_hash;

  return {
    kind: "verified",
    issuer,
    mandateRef,
    retainUntilMs: maxExpSec * 1000,
  };
}
