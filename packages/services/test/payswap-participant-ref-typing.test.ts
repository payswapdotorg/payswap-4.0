/**
 * PaySwap P8 hotfix（正式交接 §2 Finding E）—— 参与方补偿 grant 的内部伪标识法则
 * 与权威能力证据绑定的电池（shared CONTRACT「P8 hotfix —— 参与方内部伪标识」）。
 *
 * 被测法则：
 * 1. 装配**必带**参与方自己的权威能力证据（verifiedCapability 快照）—— 缺席/形状
 *    非法 → typed `grant_assembly_capability_evidence_required`（零铸造）；
 * 2. tuple 的 source/recipient 引用是**专用命名空间**的内部伪标识
 *    （`payswap-internal:participant:…`）—— 永不使用 `participant:`/`ev-` 等可冒充
 *    真实连接 ID / 真实验证证据引用的词表；
 * 3. 铸造命令携带能力证据绑定（审计/对账的证据锚）；
 * 4. 参与方身份 / 补偿条款 / 路由与腿原样保留（principal/amount/route.legs 逐字）；
 * 5. `isPayswapInternalParticipantRef` 判别全部内部形态、拒绝一切真实词表形态。
 *
 * RED（base `94655db5`）：capabilityEvidence 域缺席（多余字段被忽略 → assembled，
 * E1 失败）；refs 是可冒充的 `participant:`/`ev-` 词表（E2/E5 失败）；mint 无绑定
 * （E3 失败）。全部为诚实 RED 证据。
 */

import { describe, expect, it } from "vitest";
import {
  PAYSWAP_INTERNAL_PARTICIPANT_REF_PREFIX,
  buildPayswapInternalParticipantAccountRef,
  buildPayswapInternalParticipantEvidenceRef,
  isPayswapInternalParticipantRef,
} from "@zcode/shared/payswap";
import { assemblePayswapParticipantGrantMint } from "@zcode/services/node";

const CAPABILITY = {
  evidenceRef: "ev-participant-capability-1",
  source: "provider-read-back",
  verifiedAt: "2026-12-04T12:00:00.000Z",
} as const;

function assemble(overrides: Record<string, unknown> = {}) {
  return assemblePayswapParticipantGrantMint({
    participantId: "participant-7",
    capabilityEvidence: CAPABILITY,
    routeId: "route-e-1",
    legs: [
      { legId: "bridge-leg", provider: "stripe", recipientId: "merchant-9", amount: "12.00", currency: "USD" },
    ],
    fees: { maxTotalFees: "0.00" },
    workspaceId: "ws-e",
    issuedAt: 1_000,
    expiresAt: 2_000,
    ...overrides,
  } as never);
}

describe("P8 hotfix — participant grant internal pseudo-identifiers and authoritative capability binding (Finding E)", () => {
  it("E1: assembly without the participant's own capability evidence is refused (grant_assembly_capability_evidence_required)", () => {
    const { capabilityEvidence, ...without } = {
      participantId: "participant-7",
      capabilityEvidence: CAPABILITY,
      routeId: "route-e-1",
      legs: [
        { legId: "bridge-leg", provider: "stripe", recipientId: "merchant-9", amount: "12.00", currency: "USD" },
      ],
      fees: { maxTotalFees: "0.00" },
      workspaceId: "ws-e",
      issuedAt: 1_000,
      expiresAt: 2_000,
    };
    void capabilityEvidence;
    expect(assemblePayswapParticipantGrantMint(without as never)).toMatchObject({
      kind: "refused",
      code: "grant_assembly_capability_evidence_required",
    });
    for (const broken of [
      { ...CAPABILITY, evidenceRef: "" },
      { ...CAPABILITY, source: "" },
      { ...CAPABILITY, verifiedAt: "not-a-time" },
    ]) {
      expect(assemble({ capabilityEvidence: broken })).toMatchObject({
        kind: "refused",
        code: "grant_assembly_capability_evidence_required",
      });
    }
  });

  it("E2: the tuple's source and recipient references carry the dedicated internal namespace — never a masqueradable vocabulary", () => {
    const verdict = assemble();
    expect(verdict.kind).toBe("assembled");
    if (verdict.kind !== "assembled") return;
    const { source, recipient } = verdict.mint.tuple;
    expect(source.connectionId).toBe(`${PAYSWAP_INTERNAL_PARTICIPANT_REF_PREFIX}account:participant-7`);
    expect(source.accountId).toBe(`${PAYSWAP_INTERNAL_PARTICIPANT_REF_PREFIX}account:participant-7`);
    expect(recipient.evidenceRef).toBe(
      `${PAYSWAP_INTERNAL_PARTICIPANT_REF_PREFIX}recipient-evidence:merchant-9`,
    );
    // 不可冒充：内部引用永不与真实词表（`participant:` / `ev-`）同形。
    expect(source.connectionId.startsWith("participant:")).toBe(false);
    expect(recipient.evidenceRef.startsWith("ev-")).toBe(false);
    // 参与方身份/补偿条款/路由与腿原样保留。
    expect(verdict.mint.tuple.principal).toBe("participant-7");
    expect(verdict.mint.tuple.recipient.recipientId).toBe("merchant-9");
    expect(verdict.mint.tuple.amount).toEqual({ value: "12.00", currency: "USD" });
    expect(verdict.mint.tuple.purpose).toBe("participant_compensation");
    expect(verdict.mint.tuple.route.legs.map((leg) => leg.legId)).toEqual(["bridge-leg"]);
  });

  it("E3: the mint command carries the authoritative capability evidence binding", () => {
    const verdict = assemble();
    expect(verdict.kind).toBe("assembled");
    if (verdict.kind !== "assembled") return;
    expect(verdict.mint.participantCapabilityEvidence).toEqual(CAPABILITY);
  });

  it("E5: the predicate recognizes every internal form and rejects every real-vocabulary form", () => {
    expect(isPayswapInternalParticipantRef(buildPayswapInternalParticipantAccountRef("p-1"))).toBe(true);
    expect(isPayswapInternalParticipantRef(buildPayswapInternalParticipantEvidenceRef("r-1"))).toBe(true);
    expect(isPayswapInternalParticipantRef("payswap-internal:participant:account:p-1")).toBe(true);
    for (const real of ["ev-recipient-b", "participant:p-1", "conn-123", "", "payswap-internal:other:x"]) {
      expect(isPayswapInternalParticipantRef(real), real).toBe(false);
    }
  });
});
