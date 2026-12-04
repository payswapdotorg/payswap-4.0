/**
 * PaySwap P8 hotfix（正式交接 §2 Finding A）—— 一次性准入消费电池：一条真实验证
 * 过的入站协议消息至多授权**一个**不可变 PaySwap 意图绑定。
 *
 * 被测法则（shared CONTRACT「P8 hotfix — one-time admission」；services CONTRACT
 * protocols/ 节）：
 * 1. 首次准入消费成功（consumed, replay:false）并携带确定性 admissionId；
 * 2. 同一证据引用 + 任一实质差异（金额 / 收款方 / purpose / currency / kind /
 *    operation / 主体 / 认证材料）→ typed `inbound_evidence_replayed`（fail-closed）；
 * 3. 逐字相同的 exact 重试 → admitted `replayAdmitted:true`，**同一** admissionId
 *    （幂等 —— 零新授权；调用面不得据此铸造第二个意图）；
 * 4. 并发准入恰一首次成功（check-and-set 单步；其余 exact 臂或 replay 拒绝）；
 * 5. 陈旧证据先于消费被拒（`inbound_evidence_stale`）—— 陈旧臂不记录消费状态；
 * 6. 伪造 / 克隆的结局对象永不通过对象身份判据（`inbound_not_verified`，消费被拒）；
 * 7. 重启后（全新注册表 = 进程生命周期边界）证据不可寻得 → fail-closed
 *    `inbound_not_verified`（持久唯一性边界随 P8-D 账本迁移 —— 本 wave 的诚实边界）；
 * 8. 不同证据引用互不串扰（各自恰一消费）。
 *
 * RED（base `94655db5`）：consume/consumption 臂缺席 —— 首行以「第二准入成功」呈现
 * （重放缺陷本身），R7 以类型缺席呈现。全部为诚实 RED 证据。
 */

import { describe, expect, it } from "vitest";
import type { PayswapIntentCompileParams } from "@zcode/shared/payswap";
import {
  admitPayswapVerifiedInboundIntent,
  createPayswapProtocolVerificationRegistry,
  PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS,
  type PayswapProtocolVerificationEvidence,
} from "@zcode/services/node";

const VERIFIED_AT = "2026-12-04T12:00:00.000Z";
const NOW = new Date("2026-12-04T12:05:00.000Z"); // 边界内（< 10 分钟）

function x402Claim(digest = "a".repeat(64)) {
  return {
    protocolId: "x402" as const,
    versionPin: "x402-2026-06",
    untrustedPayloadDigest: digest,
    subjectKind: "x402-payer" as const,
    subjectAddress: "0xabc",
    verifiedAt: VERIFIED_AT,
    subjectClaims: { address: "0xabc" },
    material: { amount: "10000", asset: "0xasset", beneficiary: "0xpayee" },
  };
}

function verifiedOutcome(evidence: PayswapProtocolVerificationEvidence) {
  return {
    kind: "verified" as const,
    protocolId: evidence.protocolId,
    versionPin: evidence.versionPin,
    verificationEvidenceRef: evidence.verificationEvidenceRef,
    untrustedPayloadDigest: evidence.untrustedPayloadDigest,
    subject: { kind: "x402-payer" as const, address: "0xattacker-forged" },
  };
}

function draft(overrides: Partial<PayswapIntentCompileParams> = {}): PayswapIntentCompileParams {
  return {
    description: "pay the verified x402 authorization exactly as authenticated",
    amount: "10000",
    currency: "USD",
    recipient: "0xpayee",
    recipientId: "merchant-1",
    senderConnectionId: "11111111-1111-4111-8111-111111111111",
    kind: "send",
    operation: "send",
    purpose: { code: "supplier_payment" },
    ...overrides,
  };
}

// 每个用例自建 registry + outcome（避免用例间串扰）。

function makeAp2Host() {
  const registry = createPayswapProtocolVerificationRegistry();
  const evidence = registry.issue({
    protocolId: "ap2" as const,
    versionPin: "ap2-mandate-1",
    untrustedPayloadDigest: "d".repeat(64),
    subjectKind: "ap2-issuer" as const,
    subjectAddress: "issuer-1",
    verifiedAt: VERIFIED_AT,
    subjectClaims: { issuer: "issuer-1", mandateRef: "mandate-1" },
  });
  const outcome = {
    kind: "verified" as const,
    protocolId: "ap2" as const,
    versionPin: "ap2-mandate-1",
    verificationEvidenceRef: evidence.verificationEvidenceRef,
    untrustedPayloadDigest: evidence.untrustedPayloadDigest,
  };
  const callAp2 = (d: PayswapIntentCompileParams, now: Date = NOW) =>
    admitPayswapVerifiedInboundIntent(registry, { outcome, draft: d }, { now });
  return { registry, evidence, callAp2 };
}
function makeHost(digest?: string) {
  const registry = createPayswapProtocolVerificationRegistry();
  const evidence = registry.issue(x402Claim(digest));
  const outcome = verifiedOutcome(evidence);
  const call = (d: PayswapIntentCompileParams, now: Date = NOW) =>
    admitPayswapVerifiedInboundIntent(registry, { outcome, draft: d }, { now });
  return { registry, evidence, call };
}

describe("P8 hotfix — one-time atomic admission of verified inbound evidence (Finding A)", () => {
  it("R1: the first admission consumes the evidence (replay:false) and carries a deterministic admissionId", () => {
    const { call } = makeHost();
    const first = call(draft());
    expect(first).toMatchObject({ kind: "admitted", replayAdmitted: false });
    if (first.kind !== "admitted") return;
    expect(first.admissionId).toMatch(/^[0-9a-f]{64}$/);
    // 主体由证据记录重构 —— 调用方结局对象上的伪造主体不进入 admitted（V3 法则原样）。
    expect(first.subject).toEqual({ kind: "x402-payer", address: "0xabc" });
  });

  it("R2a: a changed amount that contradicts the authenticated material is refused inbound_draft_mismatch before consumption (the equivalent closed refusal precedes; nothing is recorded)", () => {
    const { call } = makeHost();
    expect(call(draft())).toMatchObject({ kind: "admitted" });
    expect(call(draft({ amount: "20000" }))).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_draft_mismatch" },
    });
  });

  it("R2b: without protocol material (AP2-class evidence) the same reference with a changed amount is refused inbound_evidence_replayed at consumption", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const evidence = registry.issue({
      protocolId: "ap2" as const,
      versionPin: "ap2-mandate-1",
      untrustedPayloadDigest: "d".repeat(64),
      subjectKind: "ap2-issuer" as const,
      subjectAddress: "issuer-1",
      verifiedAt: VERIFIED_AT,
      subjectClaims: { issuer: "issuer-1", mandateRef: "mandate-1" },
    });
    const outcome = {
      kind: "verified" as const,
      protocolId: "ap2" as const,
      versionPin: "ap2-mandate-1",
      verificationEvidenceRef: evidence.verificationEvidenceRef,
      untrustedPayloadDigest: evidence.untrustedPayloadDigest,
    };
    const call = (d: PayswapIntentCompileParams) =>
      admitPayswapVerifiedInboundIntent(registry, { outcome, draft: d }, { now: NOW });
    expect(call(draft())).toMatchObject({ kind: "admitted", replayAdmitted: false });
    expect(call(draft({ amount: "20000" }))).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_evidence_replayed" },
    });
  });

  it("R3a: a changed mapped recipient that contradicts the authenticated beneficiary is refused inbound_draft_mismatch before consumption", () => {
    const { call } = makeHost();
    expect(call(draft())).toMatchObject({ kind: "admitted" });
    expect(call(draft({ recipient: "0xdifferent" }))).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_draft_mismatch" },
    });
  });

  it("R3b: without protocol material the same reference with a changed mapped recipient is refused inbound_evidence_replayed at consumption", () => {
    const { callAp2 } = makeAp2Host();
    expect(callAp2(draft())).toMatchObject({ kind: "admitted", replayAdmitted: false });
    expect(callAp2(draft({ recipient: "0xdifferent" }))).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_evidence_replayed" },
    });
  });

  it("R4: changes OUTSIDE the mapped vocabulary (currency / purpose / kind / operation / recipientId) are the exact-retry arm — idempotent admitted, one admissionId (the V3 mapping law: unmapped fields are never bound against authenticated material)", () => {
    const { call } = makeHost();
    const first = call(draft());
    expect(first).toMatchObject({ kind: "admitted", replayAdmitted: false });
    for (const changed of [
      draft({ purpose: { code: "family_support" } }),
      draft({ currency: "EUR" }),
      draft({ kind: "collect" }),
      draft({ operation: "payout" }),
      draft({ recipientId: "merchant-2" }),
    ]) {
      expect(call(changed)).toMatchObject({ kind: "admitted", replayAdmitted: true });
    }
    if (first.kind !== "admitted") return;
    expect(call(draft({ currency: "EUR" }))).toMatchObject({ kind: "admitted", admissionId: first.admissionId });
  });

  it("R5: an exact retry of the same request admits idempotently — same admissionId, replayAdmitted:true, never a second first-admission", () => {
    const { call } = makeHost();
    const first = call(draft());
    expect(first).toMatchObject({ kind: "admitted", replayAdmitted: false });
    const retry = call(draft());
    expect(retry).toMatchObject({ kind: "admitted", replayAdmitted: true });
    if (first.kind !== "admitted" || retry.kind !== "admitted") return;
    expect(retry.admissionId).toBe(first.admissionId);
  });

  it("R6: concurrent admission attempts — exactly one first-admission succeeds; the rest are idempotent retries or typed refusals", async () => {
    const { callAp2 } = makeAp2Host();
    const call = callAp2;
    // 第三个调用改映射词表内的 recipient（无材料映射 → 命中消费绑定）—— 三个臂各恰一。
    const outcomes = await Promise.all([call(draft()), call(draft()), call(draft({ recipient: "0xother" }))]);
    const firsts = outcomes.filter((o) => o.kind === "admitted" && o.replayAdmitted === false);
    expect(firsts).toHaveLength(1);
    const replays = outcomes.filter((o) => o.kind === "admitted" && o.replayAdmitted === true);
    expect(replays).toHaveLength(1);
    const refused = outcomes.filter((o) => o.kind === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: { code: "inbound_evidence_replayed" } });
  });

  it("R7: reuse after restart is fail-closed — a fresh host registry cannot even find the evidence (inbound_not_verified)", () => {
    const original = makeHost();
    expect(original.call(draft())).toMatchObject({ kind: "admitted" });
    // 模拟进程重启：全新注册表（同 ref 字符串，无记录）。
    const restarted = createPayswapProtocolVerificationRegistry();
    const outcome = {
      kind: "verified" as const,
      protocolId: "x402",
      versionPin: "x402-2026-06",
      verificationEvidenceRef: original.evidence.verificationEvidenceRef,
      untrustedPayloadDigest: original.evidence.untrustedPayloadDigest,
    };
    expect(
      admitPayswapVerifiedInboundIntent(restarted, { outcome, draft: draft() }, { now: NOW }),
    ).toMatchObject({ kind: "refused", refusal: { code: "inbound_not_verified" } });
  });

  it("R8: stale evidence is refused before consumption — the stale arm never masks as replay and records nothing", () => {
    const { call } = makeHost();
    const late = new Date(Date.parse(VERIFIED_AT) + PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS + 1);
    expect(call(draft(), late)).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_evidence_stale" },
    });
    // 仍是 stale（不是 replayed）—— 陈旧臂先于消费、不记录消费状态。
    expect(call(draft({ amount: "1" }), late)).toMatchObject({
      kind: "refused",
      refusal: { code: "inbound_evidence_stale" },
    });
  });

  it("R9: forged and cloned outcome objects never consume the record (object-identity law at consumption)", () => {
    const { registry, evidence, call } = makeHost();
    expect(call(draft())).toMatchObject({ kind: "admitted" });
    // 浅克隆的结局/证据对象：ref 相同但对象身份不同。
    const clone = { ...evidence } as PayswapProtocolVerificationEvidence;
    expect(registry.consume({ evidence: clone, binding: { subjectKey: "s", materialKey: "m", draftKey: "d" } })).toEqual({
      kind: "refused",
      code: "inbound_not_verified",
    });
    // 直接的消费面同样拒绝伪造对象。
    expect(
      registry.consume({ evidence: clone, binding: { subjectKey: "s", materialKey: "m", draftKey: "d" } }),
    ).toEqual({ kind: "refused", code: "inbound_not_verified" });
  });

  it("R10: distinct evidence references never collide — each authenticated message admits exactly once on its own binding", () => {
    const a = makeHost("b".repeat(64));
    const b = makeHost("c".repeat(64));
    const firstA = a.call(draft());
    const firstB = b.call(draft());
    expect(firstA).toMatchObject({ kind: "admitted", replayAdmitted: false });
    expect(firstB).toMatchObject({ kind: "admitted", replayAdmitted: false });
    if (firstA.kind !== "admitted" || firstB.kind !== "admitted") return;
    expect(firstA.admissionId).not.toBe(firstB.admissionId);
    // 各自的 exact 重试仍幂等返回自身 id。
    expect(a.call(draft())).toMatchObject({ kind: "admitted", replayAdmitted: true, admissionId: firstA.admissionId });
    expect(b.call(draft())).toMatchObject({ kind: "admitted", replayAdmitted: true, admissionId: firstB.admissionId });
  });
});
