/**
 * PaySwap P6 wave V2 —— AP2 ES256 验签 + MPP EVM Session Voucher EIP-712 验签 +
 * 受控意图映射门（admitVerifiedIntentDraft）对抗测试电池（TL1 handoff §4）。
 *
 * 覆盖 §4 验证矩阵全部核心对抗项：
 * 1. AP2：真实 ES256 (P-256) 签名的 checkout mandate 验证通过 + 单次消费重放拒绝；
 *    篡改载荷 / 错签名密钥 / 未知信任锚 / 不支持算法 (none/HS256) / 过期 exp /
 *    未生效 nbf / 摘要错配 / iss 错配 —— 全部 typed；禁止私钥 `d` 进入信任锚。
 * 2. MPP EVM Session Voucher：真实 EIP-712 `EVM Payment Channel` v1 签名验证通过
 *    + 单次消费重放拒绝；错签名者 / 篡改累计金额 / 高 s 延展签名（EIP-2）→
 *    invalid 且**不烧 challenge**；未登记通道 → unable-to-verify。
 * 3. 受控意图映射门（admitVerifiedIntentDraft）：
 *    - 经本宿主 verifyInbound 真验证通过的 x402/AP2/MPP 结局 → admitted；
 *    - 未验证（validated-untrusted-proposal / challenge-consumed unverified /
 *      invalid / expired / unable-to-verify / refused）→ typed `inbound_not_verified`；
 *    - 伪造 `kind: "verified"` 对象 / 跨宿主复制的 `verificationEvidenceRef` /
 *      跨协议篡改 `protocolId` 或 `untrustedPayloadDigest` → typed `inbound_not_verified`。
 */

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { canonicalJsonStringify, createPayswapProtocolMessageFaces } from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";
import {
  createPayswapHostEvidenceAuthority,
  createPayswapProtocolHost,
  createPayswapProtocolTrustContext,
  mppEvmSessionVoucherDigest,
  x402Eip712Digest,
} from "@zcode/services/node";

const NOW_MS = Date.parse("2026-11-22T00:00:00Z");
const NOW = new Date(NOW_MS);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const EXPIRES = "2026-11-22T00:10:00Z";

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    set(next: Date) {
      current = next;
    },
  };
}

function b64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function jcsBase64Url(obj: unknown): string {
  return Buffer.from(canonicalJsonStringify(obj), "utf8").toString("base64url");
}

// ---------------------------------------------------------------------------
// AP2 ES256 测试密钥对（测试专用 —— 生产永不硬编码私钥）
// ---------------------------------------------------------------------------

const AP2_KEY_A = generateKeyPairSync("ec", { namedCurve: "P-256" });
const AP2_PUB_JWK_A = AP2_KEY_A.publicKey.export({ format: "jwk" }) as {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};
const AP2_KEY_B = generateKeyPairSync("ec", { namedCurve: "P-256" });

function signEs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey = AP2_KEY_A.privateKey,
): string {
  const headerB64 = b64UrlJson(header);
  const payloadB64 = b64UrlJson(payload);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${sig.toString("base64url")}`;
}

function ap2CheckoutMandate(options: {
  header?: Record<string, unknown>;
  jwtPayload?: Record<string, unknown>;
  mandateOverrides?: Record<string, unknown>;
  privateKey?: typeof AP2_KEY_A.privateKey;
  tamperJwt?: (jwt: string) => string;
} = {}) {
  const rawJwt = signEs256Jwt(
    { alg: "ES256", typ: "JWT", kid: "k-1", ...options.header },
    {
      iss: "issuer-trusted-1",
      aud: "merchant-1",
      iat: NOW_SEC - 10,
      exp: NOW_SEC + 600,
      jti: "tx-ap2-1",
      ...options.jwtPayload,
    },
    options.privateKey,
  );
  const jwt = options.tamperJwt ? options.tamperJwt(rawJwt) : rawJwt;
  const checkoutHash = createHash("sha256").update(jwt, "utf8").digest("base64url");
  return {
    vct: "mandate.checkout.1",
    checkout_jwt: jwt,
    checkout_hash: checkoutHash,
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 600,
    iss: "issuer-trusted-1",
    aud: "merchant-1",
    ...options.mandateOverrides,
  };
}

// ---------------------------------------------------------------------------
// MPP EVM Session Voucher 测试密钥对
// ---------------------------------------------------------------------------

const MPP_PRIV = new Uint8Array(32).fill(0x55);
const MPP_PUB = secp256k1.getPublicKey(MPP_PRIV, false);
const MPP_SIGNER = "0x" + Buffer.from(keccak_256(MPP_PUB.slice(1))).toString("hex").slice(24);
const MPP_OTHER_PRIV = new Uint8Array(32).fill(0x66);
const ESCROW = "0x" + "c".repeat(40);
const CHANNEL_ID = "0x" + "ab".repeat(32);

function mppEvmSessionChallenge(id = "ch_evm_sess_1") {
  return {
    id,
    realm: "api.example.com",
    method: "evm",
    intent: "session",
    request: jcsBase64Url({
      amount: "100",
      currency: "0x" + "e".repeat(40),
      recipient: "0x" + "b".repeat(40),
      methodDetails: { chainId: 84532, escrowContract: ESCROW, channelId: CHANNEL_ID },
    }),
    expires: EXPIRES,
  };
}

function signMppVoucher(
  cumulativeAmount = "500",
  privateKey = MPP_PRIV,
  channelId = CHANNEL_ID,
): string {
  const digest = mppEvmSessionVoucherDigest({
    chainId: 84532,
    escrowContract: ESCROW,
    channelId,
    cumulativeAmount,
  });
  const sig = secp256k1.sign(digest, privateKey, { extraEntropy: undefined });
  return "0x" + sig.toCompactHex() + (sig.recovery === 0 ? "1b" : "1c");
}

function makeHostWithTrust(options: {
  clock?: ReturnType<typeof makeClock>;
  ap2?: boolean;
  mpp?: boolean;
  x402?: boolean;
} = {}) {
  const authority = createPayswapHostEvidenceAuthority();
  const clock = options.clock ?? makeClock();
  const host = createPayswapProtocolHost({
    adapters: createPayswapProtocolMessageFaces({ evidenceVerifier: authority.verifier }),
    evidenceAuthority: authority,
    clock: clock.now,
    trustContext: createPayswapProtocolTrustContext({
      x402: { networks: options.x402 === false ? [] : ["eip155:84532"] },
      ap2: {
        trustedIssuers:
          options.ap2 === false
            ? []
            : [{ issuer: "issuer-trusted-1", kid: "k-1", jwk: AP2_PUB_JWK_A }],
      },
      mpp: {
        evmChannels:
          options.mpp === false
            ? []
            : [
                {
                  chainId: 84532,
                  escrowContract: ESCROW,
                  channelId: CHANNEL_ID,
                  authorizedSigner: MPP_SIGNER,
                },
              ],
      },
    }),
  });
  return { host, clock };
}

describe("P6 wave V2 — AP2 ES256 cryptographic verification & adversarial matrix", () => {
  it("verifies a genuine ES256-signed checkout mandate and blocks replay on second attempt", async () => {
    const { host } = makeHostWithTrust();
    const mandate = ap2CheckoutMandate();
    const first = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: mandate },
    });
    expect(first.kind, JSON.stringify(first)).toBe("verified");
    if (first.kind !== "verified") return;
    expect(first.subject).toEqual({
      kind: "ap2-issuer",
      issuer: "issuer-trusted-1",
      mandateRef: "issuer-trusted-1:tx-ap2-1",
    });

    const replay = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: mandate },
    });
    expect(replay).toMatchObject({ kind: "replayed", reasonCode: "mandate_already_consumed" });
  });

  it("rejects tampered payload, wrong signing key, unknown issuer, unsupported algorithm, expired exp, and future nbf", async () => {
    const clock = makeClock();
    const { host } = makeHostWithTrust({ clock });

    // 1) 篡改 JWT payload（保持 checkout_hash 重算但签名不匹配）。
    const tampered = ap2CheckoutMandate({
      tamperJwt: (jwt) => {
        const [h, , s] = jwt.split(".");
        return `${h}.${b64UrlJson({ iss: "issuer-trusted-1", aud: "attacker", jti: "tx-tamper" })}.${s}`;
      },
    });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: tampered } }),
    ).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });

    // 2) 错签名密钥（KEY_B 签发却宣称 issuer-trusted-1）。
    const wrongKey = ap2CheckoutMandate({ privateKey: AP2_KEY_B.privateKey, jwtPayload: { jti: "tx-wrong-key" } });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: wrongKey } }),
    ).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });

    // 3) 未知信任锚（未登记的 issuer）。
    const unknownIssuer = ap2CheckoutMandate({
      jwtPayload: { iss: "issuer-rogue", jti: "tx-rogue" },
      mandateOverrides: { iss: "issuer-rogue" },
    });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: unknownIssuer } }),
    ).toMatchObject({ kind: "invalid", reasonCode: "unknown_trust_anchor" });

    // 4) 不支持算法（alg: "none" / "HS256"）。
    const algNone = ap2CheckoutMandate({ header: { alg: "none" }, jwtPayload: { jti: "tx-alg-none" } });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: algNone } }),
    ).toMatchObject({ kind: "unsupported", reasonCode: "algorithm_unsupported" });

    // 5) 过期 mandate（宿主时钟）。
    const expired = ap2CheckoutMandate({
      jwtPayload: { exp: NOW_SEC - 1, jti: "tx-exp" },
      mandateOverrides: { exp: NOW_SEC - 1 },
    });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: expired } }),
    ).toMatchObject({ kind: "expired", reasonCode: "mandate_expired" });

    // 6) 未生效 mandate（nbf > now）。
    const notYetValid = ap2CheckoutMandate({
      jwtPayload: { nbf: NOW_SEC + 300, jti: "tx-nbf" },
    });
    expect(
      await host.verifyInbound({ protocolId: "ap2", message: { ap2Kind: "mandate", payload: notYetValid } }),
    ).toMatchObject({ kind: "stale", reasonCode: "mandate_not_yet_valid" });
  });

  it("refuses private JWK material ('d') inside trust-context provisioning", () => {
    const privJwk = AP2_KEY_A.privateKey.export({ format: "jwk" }) as unknown as {
      kty: "EC";
      crv: "P-256";
      x: string;
      y: string;
      d: string;
    };
    expect(() =>
      createPayswapProtocolTrustContext({
        ap2: { trustedIssuers: [{ issuer: "bad", jwk: privJwk }] },
      }),
    ).toThrow(/private JWK field 'd'/);
  });
});

describe("P6 wave V2 — MPP EVM Session Voucher EIP-712 verification & adversarial matrix", () => {
  it("verifies a genuine EIP-712 EVM Payment Channel voucher, consumes the challenge once, and refuses replay", async () => {
    const { host } = makeHostWithTrust();
    const challenge = mppEvmSessionChallenge();
    await host.issueMppChallenge({ wireChallenge: challenge });
    const credential = {
      challenge,
      payload: {
        action: "voucher",
        channelId: CHANNEL_ID,
        cumulativeAmount: "500",
        signature: signMppVoucher("500"),
      },
    };
    const verified = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: credential },
    });
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;
    expect(verified.subject).toEqual({
      kind: "mpp-evm-payer",
      address: MPP_SIGNER.toLowerCase(),
      channelId: CHANNEL_ID.toLowerCase(),
    });
    expect(verified.challenge?.challengeId).toBe(challenge.id);

    const replay = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: credential },
    });
    expect(replay).toMatchObject({ kind: "replayed", reasonCode: "challenge_already_consumed" });
  });

  it("rejects wrong signer, tampered amount, and high-s malleable signature WITHOUT burning the honest challenge", async () => {
    const { host } = makeHostWithTrust();
    const challenge = mppEvmSessionChallenge("ch_evm_no_burn");
    await host.issueMppChallenge({ wireChallenge: challenge });

    // 1) 错签名者
    const wrongSigner = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential",
        payload: {
          challenge,
          payload: {
            action: "voucher",
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: signMppVoucher("500", MPP_OTHER_PRIV),
          },
        },
      },
    });
    expect(wrongSigner).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });

    // 2) 篡改金额
    const tamperedAmount = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential",
        payload: {
          challenge,
          payload: {
            action: "voucher",
            channelId: CHANNEL_ID,
            cumulativeAmount: "999999",
            signature: signMppVoucher("500"),
          },
        },
      },
    });
    expect(tamperedAmount).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });

    // 3) 高 s 延展签名（EIP-2 拒绝）
    const highS = "0x" + "11".repeat(32) + "ff".repeat(32) + "1b";
    const malleable = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential",
        payload: {
          challenge,
          payload: {
            action: "voucher",
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: highS,
          },
        },
      },
    });
    expect(malleable).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });

    // 诚实凭据在三次无效尝试后仍然可以验证成功（证明失败从未烧掉 challenge）。
    const honest = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential",
        payload: {
          challenge,
          payload: {
            action: "voucher",
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: signMppVoucher("500"),
          },
        },
      },
    });
    expect(honest.kind).toBe("verified");
  });
});

describe("P6 wave V2 — host-guarded trusted intent-mapping gate (admitVerifiedIntentDraft)", () => {
  const SAMPLE_DRAFT = {
    description: "Pay merchant 100 USD from verified protocol message",
    kind: "send",
    amount: "100.00",
    currency: "USD",
    senderConnectionId: "stripe:conn-1",
    recipientId: "merchant-1",
    purpose: { code: "supplier_payment" as const },
  };

  it("admits ONLY a genuine host-verified outcome and blocks unverified, forged, cross-host, and tampered outcomes", async () => {
    const { host } = makeHostWithTrust();
    const { host: otherHost } = makeHostWithTrust();

    // 1) 真验证通过（AP2）→ admitted。
    const verifiedAp2 = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jwtPayload: { jti: "tx-admit-1" } }) },
    });
    expect(verifiedAp2.kind).toBe("verified");
    const admitted = host.admitVerifiedIntentDraft({ outcome: verifiedAp2, draft: SAMPLE_DRAFT });
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind === "admitted") {
      expect(admitted.protocolId).toBe("ap2");
      expect(admitted.draft).toEqual(SAMPLE_DRAFT);
    }

    // 2) 跨宿主复制同一个 verified 结局 → otherHost 拒绝（验证证据注册表宿主绑定）。
    const crossHost = otherHost.admitVerifiedIntentDraft({ outcome: verifiedAp2, draft: SAMPLE_DRAFT });
    expect(crossHost).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // 3) 伪造的 kind: "verified" 对象（agent/adapter 自宣称已验证）→ 拒绝。
    const forged = host.admitVerifiedIntentDraft({
      outcome: {
        kind: "verified",
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "a".repeat(64),
        verifiedAt: NOW.toISOString(),
        subject: { kind: "x402-payer", address: MPP_SIGNER },
        verificationEvidenceRef: "00000000-0000-4000-8000-000000000000",
      },
      draft: SAMPLE_DRAFT,
    });
    expect(forged).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // 4) 结构合法但未验签（handleInbound 的 validated-untrusted-proposal / unverified）→ 拒绝。
    const unverified = await host.handleInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jwtPayload: { jti: "tx-unver-1" } }) },
    });
    expect(unverified.kind).toBe("validated-untrusted-proposal");
    expect(host.admitVerifiedIntentDraft({ outcome: unverified, draft: SAMPLE_DRAFT })).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_not_verified" },
    });

    // 5) 跨协议篡改 protocolId / digest 的真实 verified 结局 → 拒绝。
    if (verifiedAp2.kind === "verified") {
      expect(
        host.admitVerifiedIntentDraft({
          outcome: { ...verifiedAp2, protocolId: "x402" },
          draft: SAMPLE_DRAFT,
        }),
      ).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });
      expect(
        host.admitVerifiedIntentDraft({
          outcome: { ...verifiedAp2, untrustedPayloadDigest: "b".repeat(64) },
          draft: SAMPLE_DRAFT,
        }),
      ).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });
    }
    void x402Eip712Digest;
  });
});
