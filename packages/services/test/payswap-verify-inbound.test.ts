/**
 * PaySwap P6 wave V1 —— verified inbound 协议门的法则证明（TL1 handoff §4
 * 「Verification battery」；shared verify-inbound.ts 法则 + host.ts verifyInbound
 * 法则）。
 *
 * 被测法则：
 * 1. **verified 只能由宿主铸造**：x402 exact/EVM eip3009 的真签名（EIP-712
 *    EIP-3009 secp256k1 ecrecover → 恢复地址 = authorization.from）+ 宿主广告
 *    绑定 + 单次消费 → verified + 宿主验证证据；结局七臂闭集 —— 未知/不支持
 *    永不转成 verified。
 * 2. **对抗矩阵**：改载荷 / 错签名者 / 未知信任锚（网络未 provision）/ 过期 /
 *    未生效 / 重放（授权身份与 challenge 双路）/ 陈旧协议版本 / 不支持 scheme /
 *    缺必填 claim / 跨协议载荷复用 / 未验证消息不得进入信任路径 —— 全部 typed。
 * 3. **失败不烧状态**：invalid / expired / stale / unable-to-verify 不消费
 *    challenge 或授权身份（篡改尝试永不烧诚实 challenge —— P3 法则延续）。
 * 4. **AP2/MPP wave V1 边界**：AP2 = unable-to-verify（SD-JWT 信任锚未
 *    provision —— 信任上下文类型级拒绝 provisioning）；MPP stripe SPT =
 *    unsupported（provider write —— P7 前禁止）、evm/tempo = unable-to-verify
 *    （rail verifier 未 provision）—— 都是显式 typed 结局，不是 verified。
 * 5. **验证证据不可伪造**：克隆 / 序列化往返 / 另一注册表实例一律不被采信
 *    （与结算证据权威同纪律）；本注册表不是结算证据（无 settled 语义）。
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { createPayswapProtocolMessageFaces } from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";
import {
  createPayswapHostEvidenceAuthority,
  createPayswapProtocolHost,
  createPayswapProtocolTrustContext,
  createPayswapProtocolVerificationRegistry,
  x402Eip712Digest,
} from "@zcode/services/node";

const NOW_MS = Date.parse("2026-11-22T00:00:00Z");
const NOW = new Date(NOW_MS);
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

/** 测试专用确定性 secp256k1 钥匙（仅测试 —— 生产密钥永不进仓库）。 */
const PAYER_PRIVATE_KEY = new Uint8Array(32).fill(0x42);
const PAYER_PUB_UNCOMPRESSED = secp256k1.getPublicKey(PAYER_PRIVATE_KEY, false);
const PAYER_ADDRESS =
  "0x" +
  Buffer.from(keccak_256(PAYER_PUB_UNCOMPRESSED.slice(1))).toString("hex").slice(24);

/** x402 官方示例 requirements（core §5 / scheme exact/EVM @ b711fa9f）。 */
const REQUIREMENTS = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};

const PAYMENT_REQUIRED = {
  x402Version: 2,
  resource: { url: "https://api.example.com/premium-data", description: "Access to premium market data" },
  accepts: [REQUIREMENTS],
  extensions: {},
};

function authorizationFor(overrides: Record<string, unknown> = {}) {
  return {
    from: PAYER_ADDRESS,
    to: REQUIREMENTS.payTo,
    value: "10000",
    validAfter: String(Math.floor(NOW_MS / 1000) - 60),
    validBefore: String(Math.floor(NOW_MS / 1000) + 3600),
    nonce: "0x" + "f374".repeat(16),
    ...overrides,
  };
}

function signAuthorization(accepted: unknown, authorization: unknown): string {
  const digest = x402Eip712Digest(
    accepted as Parameters<typeof x402Eip712Digest>[0],
    authorization as Parameters<typeof x402Eip712Digest>[1],
  );
  const signature = secp256k1.sign(digest, PAYER_PRIVATE_KEY, { extraEntropy: undefined });
  return "0x" + signature.toCompactHex() + (signature.recovery === 0 ? "1b" : "1c");
}

function x402Payment(overrides: {
  accepted?: Record<string, unknown>;
  authorization?: Record<string, unknown>;
  signature?: string;
  x402Version?: number;
} = {}) {
  const accepted = { ...REQUIREMENTS, ...overrides.accepted };
  const authorization = authorizationFor(overrides.authorization);
  return {
    x402Version: overrides.x402Version ?? 2,
    accepted,
    payload: {
      signature: overrides.signature ?? signAuthorization(accepted, authorization),
      authorization,
    },
    extensions: {},
  };
}

function makeHost(options: {
  clock?: ReturnType<typeof makeClock>;
  networks?: readonly string[];
} = {}) {
  const authority = createPayswapHostEvidenceAuthority();
  const clock = options.clock ?? makeClock();
  const host = createPayswapProtocolHost({
    adapters: createPayswapProtocolMessageFaces({ evidenceVerifier: authority.verifier }),
    evidenceAuthority: authority,
    clock: clock.now,
    trustContext: createPayswapProtocolTrustContext({ x402: { networks: options.networks ?? ["eip155:84532"] } }),
  });
  return { authority, host, clock };
}

async function advertiseDefault(host: ReturnType<typeof createPayswapProtocolHost>) {
  return host.issueX402PaymentRequired({ wirePaymentRequired: PAYMENT_REQUIRED });
}

function refusalCodeOf(outcome: { kind: string }): string {
  if (outcome.kind !== "refused") throw new Error(`expected refusal, got ${outcome.kind}`);
  return (outcome as { refusal: { code: string } }).refusal.code;
}

// ---------------------------------------------------------------------------
// MPP fixtures（与 protocol-host 电池同形 —— 结构合法的 challenge/credential）
// ---------------------------------------------------------------------------

function jcsBase64Url(payload: unknown): string {
  // 与宿主 canonical digest 同一 JCS 规则由宿主重算 —— 测试只产合法 JSON。
  const canonical = JSON.stringify(
    Object.keys(payload as object)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = (payload as Record<string, unknown>)[key];
        return acc;
      }, {}),
  );
  const bytes = new TextEncoder().encode(canonical);
  const base64 = btoa(String.fromCharCode(...bytes));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const STRIPE_CHARGE_REQUEST = {
  amount: "1500",
  currency: "usd",
  methodDetails: { networkId: "net_stripe_profile_1", paymentMethodTypes: ["card"] },
};

/** evm+charge 的 pinned request（currency = token 地址 —— 官方 schema）。 */
const EVM_TOKEN = "0x" + "e".repeat(40);
const EVM_CHARGE_REQUEST = {
  amount: "1500",
  currency: EVM_TOKEN,
  recipient: "0x" + "b".repeat(40),
  methodDetails: { chainId: 1, permit2Address: "0x" + "c".repeat(40) },
};

function mppChallenge(overrides: Record<string, unknown> = {}) {
  const method = (overrides.method as string | undefined) ?? "stripe";
  return {
    id: "ch_verify_1",
    realm: "api.example.com",
    method,
    intent: (overrides.intent as string | undefined) ?? "charge",
    request: jcsBase64Url(method === "evm" ? EVM_CHARGE_REQUEST : STRIPE_CHARGE_REQUEST),
    expires: EXPIRES,
    ...overrides,
  };
}

function credentialPayloadFor(challenge: unknown): unknown {
  const { method, intent } = challenge as { method: string; intent: string };
  if (method === "evm" && intent === "charge") return { type: "hash", hash: "0x" + "d".repeat(64) };
  return { spt: "spt_abc123" };
}

function mppCredential(challenge: unknown = mppChallenge()) {
  return { challenge, payload: credentialPayloadFor(challenge) };
}

describe("P6 wave V1 verifyInbound — the x402 verified path (real EIP-3009 signatures)", () => {
  it("a real secp256k1 EIP-3009 signature over host-advertised requirements verifies, consumes once, and mints host verification evidence", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: x402Payment() },
    });
    expect(outcome.kind, JSON.stringify(outcome)).toBe("verified");
    if (outcome.kind !== "verified") return;
    expect(outcome.protocolId).toBe("x402");
    expect(outcome.subject).toEqual({ kind: "x402-payer", address: PAYER_ADDRESS.toLowerCase() });
    expect(outcome.challenge?.challengeId).toMatch(/^x402:/);
    expect(outcome.verificationEvidenceRef).toMatch(/[0-9a-f-]{36}/);
    // 同一载荷第二尝试验证 = 重放（授权身份已消费）。
    const replay = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: x402Payment() },
    });
    expect(replay).toMatchObject({ kind: "replayed", reasonCode: "credential_already_consumed" });
    // P3 会话面：消费后 handleInbound 也拒绝（两面孔共享同一单次身份）。
    const inbound = await host.handleInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: x402Payment() },
    });
    expect(refusalCodeOf(inbound as { kind: string })).toBe("protocol_challenge_consumed");
  });

  it("a modified payload (from changed after signing) is invalid and never becomes verified", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    // 篡改 from（另一合法地址形态）—— 结构一致（适配器放行）但签名不再恢复到 from。
    const payment = x402Payment({ authorization: { from: "0x" + "9".repeat(40) } });
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: payment },
    });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });
  });

  it("a wrong signer (signature by another key than authorization.from) is invalid", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    const otherKey = new Uint8Array(32).fill(0x77);
    const otherPub = secp256k1.getPublicKey(otherKey, false);
    const otherAddress = "0x" + Buffer.from(keccak_256(otherPub.slice(1))).toString("hex").slice(24);
    const accepted = { ...REQUIREMENTS };
    const authorization = authorizationFor({ from: otherAddress });
    const digest = x402Eip712Digest(accepted, authorization);
    const sig = secp256k1.sign(digest, PAYER_PRIVATE_KEY, { extraEntropy: undefined });
    const payment = {
      x402Version: 2,
      accepted,
      payload: {
        signature: "0x" + sig.toCompactHex() + (sig.recovery === 0 ? "1b" : "1c"),
        authorization,
      },
      extensions: {},
    };
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: payment },
    });
    expect(outcome).toMatchObject({ kind: "invalid", reasonCode: "signature_invalid" });
  });

  it("an unknown trust anchor (network not provisioned) is unable-to-verify and consumes nothing", async () => {
    const { host } = makeHost({ networks: [] });
    await advertiseDefault(host);
    const payment = x402Payment();
    const first = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: payment },
    });
    expect(first).toMatchObject({ kind: "unable-to-verify", reasonCode: "network_not_in_trust_context" });
    // 未消费：第二次同答（不是重放）。
    const second = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: payment },
    });
    expect(second).toMatchObject({ kind: "unable-to-verify", reasonCode: "network_not_in_trust_context" });
  });

  it("an expired authorization window is expired (host clock), and a not-yet-started window is stale", async () => {
    const clock = makeClock();
    const { host } = makeHost({ clock });
    await advertiseDefault(host);
    clock.set(new Date(Date.parse("2026-11-22T02:00:00Z")));
    const expired = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: x402Payment() },
    });
    expect(expired).toMatchObject({ kind: "expired", reasonCode: "authorization_window_expired" });

    const clock2 = makeClock();
    const host2 = makeHost({ clock: clock2 }).host;
    await advertiseDefault(host2);
    const stale = await host2.verifyInbound({
      protocolId: "x402",
      message: {
        x402Kind: "payment-payload",
        payload: x402Payment({
          authorization: {
            validAfter: String(Math.floor(NOW_MS / 1000) + 1800),
            validBefore: String(Math.floor(NOW_MS / 1000) + 3600),
          },
        }),
      },
    });
    expect(stale, JSON.stringify(stale)).toMatchObject({
      kind: "stale",
      reasonCode: "authorization_window_not_started",
    });
  });

  it("requirements that were never advertised by this host are invalid (digest binding), not verified", async () => {
    const { host } = makeHost();
    // 不广告任何 402 —— 携带合法签名的外来 requirements。
    const foreignAccepted = { ...REQUIREMENTS, amount: "777", extra: { name: "USDC", version: "2" } };
    const authorization = authorizationFor({ value: "777" });
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: {
        x402Kind: "payment-payload",
        payload: {
          x402Version: 2,
          accepted: foreignAccepted,
          payload: { signature: signAuthorization(foreignAccepted, authorization), authorization },
          extensions: {},
        },
      },
    });
    expect(outcome).toMatchObject({ kind: "invalid", reasonCode: "requirements_never_advertised" });
  });

  it("stale protocol versions and unsupported schemes are structurally refused before verification", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    const staleVersion = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: x402Payment({ x402Version: 1 }) },
    });
    expect(staleVersion.kind).toBe("refused");

    const unsupportedScheme = await host.verifyInbound({
      protocolId: "x402",
      message: {
        x402Kind: "payment-payload",
        payload: x402Payment({ accepted: { ...REQUIREMENTS, scheme: "upto" } }),
      },
    });
    expect(unsupportedScheme.kind).toBe("refused");
    expect(refusalCodeOf(unsupportedScheme as { kind: string })).toBe("protocol_feature_unsupported");
  });

  it("a missing required authorization claim is structurally refused (schema, pre-binding)", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    const incomplete = x402Payment();
    delete (incomplete.payload as { authorization: Record<string, unknown> }).authorization.nonce;
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-payload", payload: incomplete },
    });
    expect(outcome.kind).toBe("refused");
  });

  it("cross-protocol payload reuse is refused: an AP2 mandate cannot verify as x402 and never enters the trusted path", async () => {
    const { host } = makeHost();
    await advertiseDefault(host);
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { ap2Kind: "mandate", payload: { vct: "mandate.checkout.1" } },
    });
    expect(outcome.kind).toBe("refused");
  });

  it("a non-payment payload kind is unsupported (never verified)", async () => {
    const { host } = makeHost();
    const outcome = await host.verifyInbound({
      protocolId: "x402",
      message: { x402Kind: "payment-required", payload: PAYMENT_REQUIRED },
    });
    expect(outcome).toMatchObject({ kind: "unsupported", reasonCode: "payload_kind_not_verifiable" });
  });
});

describe("P6 wave V1 verifyInbound — AP2 and MPP wave-V1 trust boundaries", () => {
  it("AP2 mandates answer unable-to-verify (no provisioned SD-JWT trust anchors) — never verified", async () => {
    const { host } = makeHost();
    const checkoutJwt = "eyJhbGciOiJFUzI1NiJ9.e30.signature";
    const checkoutBytes = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(checkoutJwt),
    );
    const checkoutHash = btoa(String.fromCharCode(...new Uint8Array(checkoutBytes)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const outcome = await host.verifyInbound({
      protocolId: "ap2",
      message: {
        ap2Kind: "mandate",
        payload: {
          vct: "mandate.checkout.1",
          checkout_jwt: checkoutJwt,
          checkout_hash: checkoutHash,
          iat: 1763640000,
          iss: "agent-provider-1",
          aud: "merchant",
        },
      },
    });
    expect(outcome).toMatchObject({ kind: "unable-to-verify", reasonCode: "trust_anchors_not_provisioned" });
  });

  it("the trust context is type-level fail-closed: x402 networks only, empty ap2/mpp sets, frozen, sorted+deduped", () => {
    const context = createPayswapProtocolTrustContext({
      x402: { networks: ["eip155:1", "eip155:84532", "eip155:1"] },
    });
    expect(context.x402.networks).toEqual(["eip155:1", "eip155:84532"]);
    expect(context.ap2.trustedIssuers).toEqual([]);
    expect(context.mpp.verifiableRails).toEqual([]);
    expect(() =>
      createPayswapProtocolTrustContext({ x402: { networks: ["solana:mainnet"] } }),
    ).toThrow(/not provisionable/);
  });

  it("MPP stripe SPT credentials answer unsupported (provider write) and do NOT burn the challenge", async () => {
    const { host } = makeHost();
    const challenge = mppChallenge();
    await host.issueMppChallenge({ wireChallenge: challenge });
    const outcome = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge) },
    });
    expect(outcome).toMatchObject({ kind: "unsupported", reasonCode: "verification_is_provider_write" });
    // challenge 未被烧掉：P3 会话面仍可正常消费。
    const inbound = await host.handleInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge) },
    });
    expect(inbound.kind).toBe("challenge-consumed");
  });

  it("MPP evm credentials answer unable-to-verify (rail verifier not provisioned) — never verified", async () => {
    const { host } = makeHost();
    const challenge = mppChallenge({ method: "evm", intent: "charge" });
    await host.issueMppChallenge({ wireChallenge: challenge });
    const outcome = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge) },
    });
    expect(outcome).toMatchObject({ kind: "unable-to-verify", reasonCode: "rail_verifier_not_provisioned" });
  });

  it("MPP replay after consumption is replayed (peek, not burn); tampered echoes and unknown challenges are invalid; expired challenges are expired", async () => {
    const clock = makeClock();
    const { host } = makeHost({ clock });

    // 重放：handleInbound 消费后，verifyInbound 以只读 peek 裁决 consumed。
    const challenge = mppChallenge();
    await host.issueMppChallenge({ wireChallenge: challenge });
    await host.handleInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge) },
    });
    const replay = await host.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge) },
    });
    expect(replay).toMatchObject({ kind: "replayed", reasonCode: "challenge_already_consumed" });

    // 篡改回显：绑定任一字段改动 → invalid（且未消费任何诚实 challenge）。
    const host2 = makeHost().host;
    const challenge2 = mppChallenge({ id: "ch_verify_2" });
    await host2.issueMppChallenge({ wireChallenge: challenge2 });
    const tampered = mppCredential({ ...challenge2, realm: "evil.example.com" });
    const tamperedOutcome = await host2.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: tampered },
    });
    expect(tamperedOutcome).toMatchObject({ kind: "invalid", reasonCode: "binding_mismatch" });

    // 未知 challenge → invalid challenge_unknown。
    const unknownOutcome = await host2.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(mppChallenge({ id: "ch_ghost" })) },
    });
    expect(unknownOutcome).toMatchObject({ kind: "invalid", reasonCode: "challenge_unknown" });

    // 过期（宿主时钟）→ expired challenge_expired。
    const host3 = makeHost({ clock }).host;
    const challenge3 = mppChallenge({ id: "ch_verify_3" });
    await host3.issueMppChallenge({ wireChallenge: challenge3 });
    clock.set(new Date(NOW_MS + 20 * 60_000));
    const expiredOutcome = await host3.verifyInbound({
      protocolId: "mpp",
      message: { mppKind: "credential", payload: mppCredential(challenge3) },
    });
    expect(expiredOutcome).toMatchObject({ kind: "expired", reasonCode: "challenge_expired" });
  });
});

describe("P6 wave V1 — host-authenticated verification evidence (unforgeable)", () => {
  it("clones, serialized round-trips, and other registry instances are never trusted as verification evidence", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const evidence = registry.issue({
      protocolId: "x402",
      versionPin: "v2",
      untrustedPayloadDigest: "a".repeat(64),
      subjectKind: "x402-payer",
      subjectAddress: PAYER_ADDRESS.toLowerCase(),
      verifiedAt: NOW.toISOString(),
    });
    expect(registry.verifier.verify(evidence)).toBe(true);
    const clone = { ...evidence };
    expect(registry.verifier.verify(clone)).toBe(false);
    const roundTrip = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    expect(registry.verifier.verify(roundTrip)).toBe(false);
    const otherRegistry = createPayswapProtocolVerificationRegistry();
    expect(otherRegistry.verifier.verify(evidence)).toBe(false);
    expect(registry.lookup(evidence.verificationEvidenceRef)?.hostAttestationId).toBe(
      evidence.hostAttestationId,
    );
    expect(registry.lookup("ghost-ref")).toBeNull();
  });

  it("the verification registry refuses malformed claims (issue-time shape law)", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    expect(() =>
      registry.issue({
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "too-short",
        subjectKind: "x402-payer",
        subjectAddress: PAYER_ADDRESS,
        verifiedAt: NOW.toISOString(),
      }),
    ).toThrow(/malformed claim/);
  });

  it("no authority spillover: the runtime exposes only protocolHost; adapters cannot declare verified", async () => {
    const { createPayswapProtocolRuntime } = await import("@zcode/services/node");
    const runtimeModule = await import("@zcode/services/node");
    const runtime = runtimeModule.createPayswapProtocolRuntime();
    expect(Object.keys(runtime)).toEqual(["protocolHost"]);
    // 结构断言：适配器 translateInbound 的结局 union 没有 verified 臂 —— face 只产
    // validated-untrusted-proposal / refused（类型面法则的运行时投影）。
    const authority = createPayswapHostEvidenceAuthority();
    const faces = createPayswapProtocolMessageFaces({ evidenceVerifier: authority.verifier });
    for (const face of faces) {
      const translated = await face.translateInbound(
        face.descriptor.protocolId === "x402"
          ? { x402Kind: "payment-required", payload: PAYMENT_REQUIRED }
          : face.descriptor.protocolId === "mpp"
            ? { mppKind: "challenge", payload: mppChallenge() }
            : { ap2Kind: "mandate", payload: { vct: "mandate.checkout.1" } },
      );
      expect(["validated-untrusted-proposal", "refused"]).toContain(translated.kind);
    }
    void createPayswapProtocolRuntime;
  });
});
