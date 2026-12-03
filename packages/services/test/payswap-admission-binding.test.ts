/**
 * PaySwap P6 wave V3 —— 准入绑定（admission binding）对抗测试电池（TL2 交接评审
 * finding A：verified 协议声明必须绑定到 admitted 意图 —— 主体一律由宿主验证证据
 * 记录重构；草稿实质字段与认证材料矛盾一律 typed 拒绝）。
 *
 * 覆盖（shared CONTRACT「P6 wave V3」）：
 * 1. **主体只从注册表重构**：调用方伪造 `outcome.subject` 永不影响准入结局 ——
 *    x402 / AP2 / MPP 三协议逐行钉住（admitted.subject 深等于证据记录主体）。
 * 2. **草稿映射裁决**：`draft.amount/currency/recipient` 与协议签名认证过的材料
 *    矛盾 → typed `inbound_draft_mismatch`（x402：EIP-3009 value/asset/to；MPP：
 *    签名 voucher cumulativeAmount）；十进制规范等值（"10000.00" === "10000"） admitted。
 * 3. **认证事实前传**：admitted 结局携带 `untrustedPayloadDigest` 与
 *    `verifiedMaterial` 快照（供下游路由事实与 P7 授权锚定）。
 * 4. **AP2 SD-JWT 边界显式钉住**：closed mandate 的 checkout 条款在选择性披露下
 *    对验证者不可见 —— v1 无 material 声明，改金额仍 admitted（记录的边界，不是
 *    沉默的洞）。
 * 5. **保留行**：伪造 / 跨宿主 / 未验证结局仍 typed `inbound_not_verified`；未知
 *    subjectKind 的注册表记录 fail-closed 拒绝任何意图准入。
 */

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { canonicalJsonStringify, createPayswapProtocolMessageFaces } from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";
import {
  admitPayswapVerifiedInboundIntent,
  createPayswapHostEvidenceAuthority,
  createPayswapProtocolHost,
  createPayswapProtocolTrustContext,
  createPayswapProtocolVerificationRegistry,
  mppEvmSessionVoucherDigest,
  x402Eip712Digest,
} from "@zcode/services/node";

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const NOW = new Date(NOW_MS);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const EXPIRES = "2026-12-01T12:10:00Z";

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    set(next: Date) {
      current = next;
    },
  };
}

function jcsBase64Url(obj: unknown): string {
  return Buffer.from(canonicalJsonStringify(obj), "utf8").toString("base64url");
}

function b64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

// ---------------------------------------------------------------------------
// x402 EIP-3009 测试钥匙（测试专用 —— 生产永不硬编码私钥）
// ---------------------------------------------------------------------------

const X402_PRIV = new Uint8Array(32).fill(0x31);
const X402_PUB = secp256k1.getPublicKey(X402_PRIV, false);
const X402_PAYER = "0x" + Buffer.from(keccak_256(X402_PUB.slice(1))).toString("hex").slice(24);

const X402_REQ = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};

const X402_PAYMENT_REQUIRED = {
  x402Version: 2,
  resource: { url: "https://api.example.com/admission-binding", description: "P6 wave V3 admission binding" },
  accepts: [X402_REQ],
  extensions: {},
};

function signX402Payload() {
  const authorization = {
    from: X402_PAYER,
    to: X402_REQ.payTo,
    value: "10000",
    validAfter: String(NOW_SEC - 60),
    validBefore: String(NOW_SEC + 3600),
    nonce: "0x" + "ab12".repeat(16),
  };
  const digest = x402Eip712Digest(X402_REQ, authorization);
  const sig = secp256k1.sign(digest, X402_PRIV, { extraEntropy: undefined });
  return {
    protocolId: "x402" as const,
    message: {
      x402Kind: "payment-payload" as const,
      payload: {
        x402Version: 2,
        accepted: X402_REQ,
        payload: {
          signature: "0x" + sig.toCompactHex() + (sig.recovery === 0 ? "1b" : "1c"),
          authorization,
        },
        extensions: {},
      },
    },
  };
}

// ---------------------------------------------------------------------------
// AP2 ES256 测试钥匙对（测试专用）
// ---------------------------------------------------------------------------

const AP2_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });
const AP2_PUB_JWK = AP2_KEY.publicKey.export({ format: "jwk" }) as {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};

function signEs256Jwt(header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const headerB64 = b64UrlJson(header);
  const payloadB64 = b64UrlJson(payload);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: AP2_KEY.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${sig.toString("base64url")}`;
}

function ap2CheckoutMandate(jwtPayloadOverrides: Record<string, unknown> = {}) {
  const rawJwt = signEs256Jwt({ alg: "ES256", typ: "JWT", kid: "k-1" }, {
    iss: "issuer-trusted-1",
    aud: "merchant-1",
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 600,
    jti: "tx-admit-bind-1",
    ...jwtPayloadOverrides,
  });
  const checkoutHash = createHash("sha256").update(rawJwt, "utf8").digest("base64url");
  return {
    vct: "mandate.checkout.1" as const,
    checkout_jwt: rawJwt,
    checkout_hash: checkoutHash,
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 600,
    iss: "issuer-trusted-1" as const,
    aud: "merchant-1" as const,
  };
}

// ---------------------------------------------------------------------------
// MPP EVM session voucher 测试钥匙（测试专用）
// ---------------------------------------------------------------------------

const MPP_PRIV = new Uint8Array(32).fill(0x52);
const MPP_PUB = secp256k1.getPublicKey(MPP_PRIV, false);
const MPP_SIGNER = "0x" + Buffer.from(keccak_256(MPP_PUB.slice(1))).toString("hex").slice(24);
const ESCROW = "0x" + "c".repeat(40);
const CHANNEL_ID = "0x" + "ab".repeat(32);

function mppEvmSessionChallenge(id = "ch_admission_bind") {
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

function signMppVoucher(cumulativeAmount = "500"): string {
  const digest = mppEvmSessionVoucherDigest({
    chainId: 84532,
    escrowContract: ESCROW,
    channelId: CHANNEL_ID,
    cumulativeAmount,
  });
  const sig = secp256k1.sign(digest, MPP_PRIV, { extraEntropy: undefined });
  return "0x" + sig.toCompactHex() + (sig.recovery === 0 ? "1b" : "1c");
}

// ---------------------------------------------------------------------------

function makeHostWithTrust() {
  const authority = createPayswapHostEvidenceAuthority();
  const clock = makeClock();
  const host = createPayswapProtocolHost({
    adapters: createPayswapProtocolMessageFaces({ evidenceVerifier: authority.verifier }),
    evidenceAuthority: authority,
    clock: clock.now,
    trustContext: createPayswapProtocolTrustContext({
      x402: { networks: ["eip155:84532"] },
      ap2: {
        trustedIssuers: [{ issuer: "issuer-trusted-1", kid: "k-1", jwk: AP2_PUB_JWK }],
      },
      mpp: {
        evmChannels: [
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

const X402_BOUND_DRAFT = {
  description: "Pay the x402 accepted requirements exactly as authenticated (10000 base units of the accepted asset)",
  kind: "send" as const,
  amount: "10000",
  currency: "USD",
  recipient: X402_REQ.payTo,
  senderConnectionId: "stripe:conn-1",
  recipientId: "merchant-1",
  purpose: { code: "supplier_payment" as const },
};

const MPP_BOUND_DRAFT = {
  description: "Top up the MPP session channel with the voucher's authenticated cumulative amount",
  kind: "send" as const,
  amount: "500",
  senderConnectionId: "stripe:conn-1",
  recipientId: "merchant-1",
  purpose: { code: "supplier_payment" as const },
};

const AP2_DRAFT = {
  description: "Proceed with the merchant-signed checkout mandate",
  kind: "send" as const,
  amount: "100.00",
  currency: "USD",
  senderConnectionId: "stripe:conn-1",
  recipientId: "merchant-1",
  purpose: { code: "supplier_payment" as const },
};

describe("P6 wave V3 — admission binding: the subject is reconstructed from the host registry", () => {
  it("x402: a forged candidate subject never leaks into the admitted outcome", async () => {
    const { host } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const verified = await host.verifyInbound(signX402Payload());
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const forged = host.admitVerifiedIntentDraft({
      outcome: { ...verified, subject: { kind: "x402-payer", address: "0x" + "dd".repeat(20) } },
      draft: X402_BOUND_DRAFT,
    });
    expect(forged.kind).toBe("admitted");
    if (forged.kind !== "admitted") return;
    expect(forged.subject).toEqual({ kind: "x402-payer", address: X402_PAYER.toLowerCase() });
  });

  it("ap2: a forged candidate issuer/mandateRef never leaks into the admitted outcome", async () => {
    const { host } = makeHostWithTrust();
    const verified = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jti: "tx-ap2-subject" }) },
    });
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const forged = host.admitVerifiedIntentDraft({
      outcome: {
        ...verified,
        subject: { kind: "ap2-issuer", issuer: "attacker-issuer", mandateRef: "attacker-issuer:x" },
      },
      draft: AP2_DRAFT,
    });
    expect(forged.kind).toBe("admitted");
    if (forged.kind !== "admitted") return;
    expect(forged.subject).toEqual({
      kind: "ap2-issuer",
      issuer: "issuer-trusted-1",
      mandateRef: "issuer-trusted-1:tx-ap2-subject",
    });
  });

  it("mpp: a forged candidate signer/channelId never leaks into the admitted outcome", async () => {
    const { host } = makeHostWithTrust();
    const challenge = mppEvmSessionChallenge();
    await host.issueMppChallenge({ wireChallenge: challenge });
    const verified = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential" as const,
        payload: {
          challenge,
          payload: {
            action: "voucher" as const,
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: signMppVoucher("500"),
          },
        },
      },
    });
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const forged = host.admitVerifiedIntentDraft({
      outcome: {
        ...verified,
        subject: { kind: "mpp-evm-payer", address: "0x" + "cc".repeat(20), channelId: "0x" + "ff".repeat(32) },
      },
      draft: MPP_BOUND_DRAFT,
    });
    expect(forged.kind).toBe("admitted");
    if (forged.kind !== "admitted") return;
    expect(forged.subject).toEqual({
      kind: "mpp-evm-payer",
      address: MPP_SIGNER.toLowerCase(),
      channelId: CHANNEL_ID.toLowerCase(),
    });
  });
});

describe("P6 wave V3 — admission binding: the draft's material fields are bound to the authenticated claims", () => {
  it("x402: the exact-decimal-equal draft is admitted; altered amount/recipient are refused inbound_draft_mismatch; draft currency is outside the mapping vocabulary (explicit v1 boundary)", async () => {
    const { host } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const verified = await host.verifyInbound(signX402Payload());
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    // 正行：草稿与认证材料逐字段一致 → admitted。
    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft: X402_BOUND_DRAFT });
    expect(admitted.kind).toBe("admitted");

    // 十进制规范等值（"10000.00" === "10000"）→ admitted。
    const canonical = host.admitVerifiedIntentDraft({
      outcome: verified,
      draft: { ...X402_BOUND_DRAFT, amount: "10000.00" },
    });
    expect(canonical.kind).toBe("admitted");

    // 改金额 → typed 拒绝。
    expect(
      host.admitVerifiedIntentDraft({ outcome: verified, draft: { ...X402_BOUND_DRAFT, amount: "100.00" } }),
    ).toMatchObject({ kind: "refused", refusal: { code: "inbound_draft_mismatch" } });

    // 词表边界（记录的边界，不是沉默的洞）：draft.currency 是 ISO-4217 本地
    // 结算币种，x402 认证的 asset 是链上资产标识 —— 不同词表，v1 不映射：任何
    // ISO 币种草稿都 admitted，认证资产由 verifiedMaterial 携带供下游对账。
    expect(
      host.admitVerifiedIntentDraft({ outcome: verified, draft: { ...X402_BOUND_DRAFT, currency: "EUR" } }),
    ).toMatchObject({ kind: "admitted" });

    // 改收款人 → typed 拒绝（认证的是签名 authorization.to）。
    expect(
      host.admitVerifiedIntentDraft({
        outcome: verified,
        draft: { ...X402_BOUND_DRAFT, recipient: "0x" + "a".repeat(40) },
      }),
    ).toMatchObject({ kind: "refused", refusal: { code: "inbound_draft_mismatch" } });
  });

  it("mpp: a draft contradicting the voucher's signed cumulativeAmount is refused inbound_draft_mismatch", async () => {
    const { host } = makeHostWithTrust();
    const challenge = mppEvmSessionChallenge();
    await host.issueMppChallenge({ wireChallenge: challenge });
    const verified = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential" as const,
        payload: {
          challenge,
          payload: {
            action: "voucher" as const,
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: signMppVoucher("500"),
          },
        },
      },
    });
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft: MPP_BOUND_DRAFT });
    expect(admitted.kind).toBe("admitted");

    expect(
      host.admitVerifiedIntentDraft({ outcome: verified, draft: { ...MPP_BOUND_DRAFT, amount: "999" } }),
    ).toMatchObject({ kind: "refused", refusal: { code: "inbound_draft_mismatch" } });
  });

  it("the admitted outcome carries the authenticated digest and material snapshot; AP2's SD-JWT material boundary is explicit", async () => {
    const { host } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const x402Verified = await host.verifyInbound(signX402Payload());
    expect(x402Verified.kind).toBe("verified");
    if (x402Verified.kind === "verified") {
      const admitted = host.admitVerifiedIntentDraft({ outcome: x402Verified, draft: X402_BOUND_DRAFT });
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind === "admitted") {
        expect(typeof admitted.untrustedPayloadDigest).toBe("string");
        expect(admitted.untrustedPayloadDigest!.length).toBeGreaterThan(0);
        expect(admitted.verifiedMaterial).toEqual({
          amount: "10000",
          asset: X402_REQ.asset,
          beneficiary: X402_REQ.payTo,
        });
      }
    }

    const challenge = mppEvmSessionChallenge("ch_admission_bind_material");
    await host.issueMppChallenge({ wireChallenge: challenge });
    const mppVerified = await host.verifyInbound({
      protocolId: "mpp",
      message: {
        mppKind: "credential" as const,
        payload: {
          challenge,
          payload: {
            action: "voucher" as const,
            channelId: CHANNEL_ID,
            cumulativeAmount: "500",
            signature: signMppVoucher("500"),
          },
        },
      },
    });
    expect(mppVerified.kind).toBe("verified");
    if (mppVerified.kind === "verified") {
      const mppAdmitted = host.admitVerifiedIntentDraft({ outcome: mppVerified, draft: MPP_BOUND_DRAFT });
      expect(mppAdmitted.kind).toBe("admitted");
      if (mppAdmitted.kind === "admitted") {
        expect(mppAdmitted.verifiedMaterial).toEqual({ amount: "500" });
      }
    }

    // AP2 显式边界（记录的边界，不是沉默的洞）：closed mandate 的 checkout 条款在
    // SD-JWT 选择性披露下对验证者不可见 —— 无 material 声明，改金额仍 admitted，且
    // admitted 结局不带 verifiedMaterial（下游不得把 AP2 草稿金额当作已认证事实）。
    const ap2Verified = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jti: "tx-ap2-boundary" }) },
    });
    expect(ap2Verified.kind).toBe("verified");
    if (ap2Verified.kind === "verified") {
      const ap2Admitted = host.admitVerifiedIntentDraft({
        outcome: ap2Verified,
        draft: { ...AP2_DRAFT, amount: "999999" },
      });
      expect(ap2Admitted.kind).toBe("admitted");
      if (ap2Admitted.kind === "admitted") {
        expect(ap2Admitted.verifiedMaterial).toBeUndefined();
      }
    }
  });
});

describe("P6 wave V3 — preservation & fail-closed", () => {
  it("preservation: forged, cross-host, and unverified outcomes still refuse with inbound_not_verified", async () => {
    const { host } = makeHostWithTrust();
    const { host: otherHost } = makeHostWithTrust();

    // 1) 伪造的 kind: "verified" 对象（不存在的证据引用）→ 拒绝。
    const forged = host.admitVerifiedIntentDraft({
      outcome: {
        kind: "verified",
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "a".repeat(64),
        verifiedAt: NOW.toISOString(),
        subject: { kind: "x402-payer", address: X402_PAYER },
        verificationEvidenceRef: "00000000-0000-4000-8000-000000000000",
      },
      draft: X402_BOUND_DRAFT,
    });
    expect(forged).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // 2) 跨宿主复制的真验证结局 → otherHost 拒绝（证据注册表宿主绑定）。
    const verifiedAp2 = await host.verifyInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jti: "tx-cross-host" }) },
    });
    expect(verifiedAp2.kind).toBe("verified");
    const crossHost = otherHost.admitVerifiedIntentDraft({ outcome: verifiedAp2, draft: AP2_DRAFT });
    expect(crossHost).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });

    // 3) 结构合法但未验签（handleInbound 的 validated-untrusted-proposal）→ 拒绝。
    const unverified = await host.handleInbound({
      protocolId: "ap2",
      message: { ap2Kind: "mandate", payload: ap2CheckoutMandate({ jti: "tx-unverified" }) },
    });
    expect(unverified.kind).toBe("validated-untrusted-proposal");
    expect(host.admitVerifiedIntentDraft({ outcome: unverified, draft: AP2_DRAFT })).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_not_verified" },
    });
  });

  it("fail-closed: a registry record that cannot prove its subject cannot admit any intent", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const evidence = registry.issue({
      protocolId: "x402",
      versionPin: "v2",
      untrustedPayloadDigest: "a".repeat(64),
      subjectKind: "alien-subject",
      subjectAddress: "attacker",
      verifiedAt: NOW.toISOString(),
    });
    const admission = admitPayswapVerifiedInboundIntent(registry, {
      outcome: {
        kind: "verified",
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "a".repeat(64),
        verifiedAt: NOW.toISOString(),
        subject: { kind: "x402-payer", address: "0x" + "ee".repeat(20) },
        verificationEvidenceRef: evidence.verificationEvidenceRef,
      },
      draft: X402_BOUND_DRAFT,
    });
    expect(admission).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });
  });
});

// ---------------------------------------------------------------------------
// wave V12 —— 准入电池补全（正式交接 §2 陈旧证据 + §5 typed 边界）：宿主时钟裁决
// 验证证据新鲜度；admitted 结局冻结不可变；认证材料快照恰好逐字（无投机字段）。
// ---------------------------------------------------------------------------

describe("P6 wave V12 — admission battery completion (formal handoff §2 staleness, §5 typed boundary)", () => {
  it("RED: a verification evidence record that is stale at admission time is refused (typed inbound_evidence_stale) — the host clock adjudicates freshness", async () => {
    const { host, clock } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const verified = await host.verifyInbound(signX402Payload());
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    // 守卫：签发即时准入是新鲜的（证明拒绝由陈旧性驱动，而非结局形状）。
    const fresh = host.admitVerifiedIntentDraft({ outcome: verified, draft: X402_BOUND_DRAFT });
    expect(fresh.kind, JSON.stringify(fresh)).toBe("admitted");

    // §2：宿主时钟前进 2 小时（默认新鲜度界 10 分钟）→ 同一 verified 结局再准入 →
    // 陈旧证据必须 typed 拒绝（不得仅凭对象身份无限期准入）。
    clock.set(new Date(NOW_MS + 2 * 60 * 60 * 1000));
    const stale = host.admitVerifiedIntentDraft({ outcome: verified, draft: X402_BOUND_DRAFT });
    expect(stale.kind, JSON.stringify(stale)).toBe("refused");
    if (stale.kind !== "refused") return;
    expect(stale.refusal.code).toBe("inbound_evidence_stale");
  });

  it("the admitted outcome is frozen: mutation attempts throw and Object.isFrozen holds (typed boundary, §5)", async () => {
    const { host } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const verified = await host.verifyInbound(signX402Payload());
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft: X402_BOUND_DRAFT });
    expect(admitted.kind, JSON.stringify(admitted)).toBe("admitted");
    if (admitted.kind !== "admitted") return;
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(() => {
      (admitted as { subject?: unknown }).subject = { kind: "x402-payer", address: "0x" + "ff".repeat(20) };
    }).toThrow();
  });

  it("x402 admitted material is exactly the authenticated snapshot — no speculative purpose/description fields (typed unverified-field representation)", async () => {
    const { host } = makeHostWithTrust();
    await host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
    const verified = await host.verifyInbound(signX402Payload());
    expect(verified.kind, JSON.stringify(verified)).toBe("verified");
    if (verified.kind !== "verified") return;

    const admitted = host.admitVerifiedIntentDraft({ outcome: verified, draft: X402_BOUND_DRAFT });
    expect(admitted.kind, JSON.stringify(admitted)).toBe("admitted");
    if (admitted.kind !== "admitted") return;
    // purpose/description 无协议认证来源，不投机映射（V3 记录的边界）——
    // 认证材料快照逐字等于 EIP-3009 value/asset/to 三元组。
    expect(admitted.verifiedMaterial).toEqual({
      amount: "10000",
      asset: X402_REQ.asset,
      beneficiary: X402_REQ.payTo,
    });
  });
});
