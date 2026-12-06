/**
 * PaySwap P8 wave E —— durable exactly-once 协议准入电池（shared CONTRACT
 * 「P8 wave E」2026-12-06 立法块；RED 电池先行，实现随后）。
 *
 * 被测法则（normative，先行于实现）：
 * 1. **稳定重放身份**：一次性准入身份 =
 *    SHA-256("payswap-replay-v1|" + protocolId + versionPin + untrustedPayloadDigest
 *    + subjectKey + materialKey + draftKey) —— 消息级，跨进程 / 跨注册表实例
 *    （重启后新 verificationEvidenceRef）可复现；admissionId =
 *    SHA-256("payswap-admission-v1|" + replayIdentity)。
 * 2. **durable 恰一消费**：store.consumeAdmission 以 replay_identity 为主键 ——
 *    同库文件所有实例间恰一首次消费；重放 → refused verification_replayed 且
 *    交还原始 admissionId 与原始 bindingJson（storedBindingJson）；非法输入 →
 *    verification_input_invalid（零副作用）。
 * 3. **门内绑定裁决**：bindingJson 折入 admissionContext（principalId/workspaceId）；
 *    storedBindingJson 逐字相同 → exact 重试 admitted（replayAdmitted:true，同一
 *    admissionId）；任一差异 → inbound_evidence_replayed。
 * 4. **对象身份/新鲜度/草稿矛盾裁决先于 durable 消费且永不放松**；被拒准入在
 *    durable 面零行（拒绝先于任何写）。
 * 5. **单一消费权威**：durable 端口在场时门不再调用进程内注册表 consume；无端口
 *    时进程内诚实边界原样（exact 重试 replay:true；跨注册表 = 新 admissionId）。
 * 6. **admission→intent 原子绑定**：declareIntent({ admissionIdentity }) 同事务绑定
 *    payswap_admission.intent_id；admission_unknown / admission_already_bound
 *    fail-closed（零意图行）；lookupIntentByAdmission 重启解析原始 intentId。
 *
 * RED = 特征缺席：store 的 consumeAdmission / lookupIntentByAdmission、
 * declareIntent 的 admissionIdentity 臂、gate options 的 durableConsumption /
 * admissionContext 与 host options 的 durableAdmissionConsumption 尚未存在。
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  canonicalJsonStringify,
  createPayswapProtocolMessageFaces,
} from "@zcode/shared/payswap";
import { afterEach, describe, expect, it } from "vitest";
import {
  admitPayswapVerifiedInboundIntent,
  createPayswapDurableStateStore,
  createPayswapHostEvidenceAuthority,
  createPayswapProtocolHost,
  createPayswapProtocolTrustContext,
  createPayswapProtocolVerificationRegistry,
  x402Eip712Digest,
} from "@zcode/services/node";

const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
const NOW = new Date(NOW_MS);
const NOW_SEC = Math.floor(NOW_MS / 1000);

// ---------------------------------------------------------------------------
// x402 EIP-3009 测试钥匙（测试专用 —— 生产永不硬编码私钥；与 V3 电池同构造）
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
  resource: {
    url: "https://api.example.com/p8e-durable-admission",
    description: "P8 wave E durable admission",
  },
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
// 注册表 claim / 门草稿 / 法则镜像助手（电池钉住 shared CONTRACT 的身份公式）
// ---------------------------------------------------------------------------

const CLAIM = {
  protocolId: "x402" as const,
  versionPin: "v2",
  untrustedPayloadDigest: "e".repeat(64),
  subjectKind: "x402-payer",
  subjectAddress: X402_PAYER,
  verifiedAt: NOW.toISOString(),
  subjectClaims: { address: X402_PAYER },
  material: { amount: "10000", asset: X402_REQ.asset, beneficiary: X402_REQ.payTo },
};

const X402_DRAFT = {
  amount: "10000",
  currency: "USD",
  recipient: X402_REQ.payTo,
  recipientId: "merchant-1",
  senderConnectionId: "stripe:conn-1",
  purpose: { code: "supplier_payment" as const },
};

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function expectedReplayIdentity(parts: {
  protocolId: string;
  versionPin: string;
  untrustedPayloadDigest: string;
  subjectKey: string;
  materialKey: string;
  draftKey: string;
}): string {
  return sha256Hex(
    `payswap-replay-v1|${parts.protocolId}|${parts.versionPin}|${parts.untrustedPayloadDigest}|${parts.subjectKey}|${parts.materialKey}|${parts.draftKey}`,
  );
}

function expectedAdmissionId(replayIdentity: string): string {
  return sha256Hex(`payswap-admission-v1|${replayIdentity}`);
}

/** 准入主体的法则镜像（x402-payer：由证据 subjectClaims 重构）。 */
function mirrorSubjectKey(): string {
  return canonicalJsonStringify({ kind: "x402-payer", address: X402_PAYER });
}

/** 认证材料快照键的法则镜像（issue 时随证据记录的 material 原样）。 */
function mirrorMaterialKey(): string {
  return canonicalJsonStringify({
    amount: "10000",
    asset: X402_REQ.asset,
    beneficiary: X402_REQ.payTo,
  });
}

/** 草稿映射键的电池镜像（恰镜像映射词表：amount 精确十进制规范化 + recipient 折叠）。 */
function mirrorDraftKey(draft: { readonly amount?: string; readonly recipient?: string }): string {
  const amountCanonical = (() => {
    if (draft.amount === undefined) return null;
    if (!/^[+-]?\d+(\.\d+)?$/.test(draft.amount)) return draft.amount;
    const negative = draft.amount.startsWith("-");
    const unsigned = draft.amount.replace(/^[+-]/, "");
    const dotAt = unsigned.indexOf(".");
    const intPart = dotAt === -1 ? unsigned : unsigned.slice(0, dotAt);
    const fracPart = dotAt === -1 ? "" : unsigned.slice(dotAt + 1);
    let unscaled = BigInt(intPart + fracPart);
    let scale = fracPart.length;
    while (scale > 0 && unscaled % 10n === 0n) {
      unscaled /= 10n;
      scale -= 1;
    }
    const normalized = `${unscaled}e${scale}`;
    return negative ? `-${normalized}` : normalized;
  })();
  return canonicalJsonStringify({
    amount: amountCanonical,
    recipient: draft.recipient?.toLowerCase() ?? null,
  });
}

function bindingJsonFor(parts: {
  subjectKey: string;
  materialKey: string;
  draftKey: string;
  principalId?: string;
  workspaceId?: string;
}): string {
  return canonicalJsonStringify({
    subjectKey: parts.subjectKey,
    materialKey: parts.materialKey,
    draftKey: parts.draftKey,
    ...(parts.principalId === undefined ? {} : { principalId: parts.principalId }),
    ...(parts.workspaceId === undefined ? {} : { workspaceId: parts.workspaceId }),
  });
}

const REPLAY_IDENTITY = expectedReplayIdentity({
  protocolId: "x402",
  versionPin: "v2",
  untrustedPayloadDigest: CLAIM.untrustedPayloadDigest,
  subjectKey: mirrorSubjectKey(),
  materialKey: mirrorMaterialKey(),
  draftKey: mirrorDraftKey(X402_DRAFT),
});

const BINDING_JSON = bindingJsonFor({
  subjectKey: mirrorSubjectKey(),
  materialKey: mirrorMaterialKey(),
  draftKey: mirrorDraftKey(X402_DRAFT),
});

// ---------------------------------------------------------------------------
// 临时库（每用例自建 DB 文件；Windows 清理尽力而为）
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响裁决。
    }
  }
});

function tempDatabasePath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return join(dir, "payswap-state.sqlite");
}

// ---------------------------------------------------------------------------
// store 层：durable 恰一准入消费 + admission→intent 原子绑定
// ---------------------------------------------------------------------------

describe("P8 wave E — store: durable exactly-once admission consumption", () => {
  it("S1: first consumeAdmission is consumed; replays across instances return the original admissionId and stored binding", () => {
    const databasePath = tempDatabasePath("p8e-s1-");
    const storeA = createPayswapDurableStateStore({ databasePath });
    const storeB = createPayswapDurableStateStore({ databasePath });
    try {
      const first = storeA.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-process-a",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(first.status, JSON.stringify(first)).toBe("consumed");
      if (first.status !== "consumed") return;
      expect(first.record.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));

      const replaySameRef = storeA.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-process-a",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(replaySameRef.status).toBe("refused");
      if (replaySameRef.status !== "refused" || replaySameRef.code !== "verification_replayed") {
        return;
      }
      expect(replaySameRef.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));
      expect(replaySameRef.storedBindingJson).toBe(BINDING_JSON);

      // 重启臂：同一消息重新验证获得全新 verificationEvidenceRef —— 仍是重放。
      const replayNewRef = storeB.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-process-b-after-restart",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(replayNewRef.status).toBe("refused");
      if (replayNewRef.status !== "refused" || replayNewRef.code !== "verification_replayed") {
        return;
      }
      expect(replayNewRef.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));
      expect(replayNewRef.storedBindingJson).toBe(BINDING_JSON);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("S2: same identity with a materially different binding is refused, returning the ORIGINAL stored binding", () => {
    const databasePath = tempDatabasePath("p8e-s2-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const first = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(first.status).toBe("consumed");

      const changedDraftKey = mirrorDraftKey({ ...X402_DRAFT, amount: "20000" });
      const second = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-2",
        bindingJson: bindingJsonFor({
          subjectKey: mirrorSubjectKey(),
          materialKey: mirrorMaterialKey(),
          draftKey: changedDraftKey,
        }),
        consumedAt: NOW.toISOString(),
      });
      expect(second.status).toBe("refused");
      if (second.status !== "refused" || second.code !== "verification_replayed") return;
      expect(second.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));
      expect(second.storedBindingJson).toBe(BINDING_JSON);
    } finally {
      store.close();
    }
  });

  it("S3: cross-instance race — exactly one instance wins the first admission; a second identity stays independent", () => {
    const databasePath = tempDatabasePath("p8e-s3-");
    const storeA = createPayswapDurableStateStore({ databasePath });
    const storeB = createPayswapDurableStateStore({ databasePath });
    try {
      const winner = storeA.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-a",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(winner.status).toBe("consumed");
      const loser = storeB.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-b",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(loser.status).toBe("refused");
      if (loser.status !== "refused" || loser.code !== "verification_replayed") return;
      expect(loser.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));

      const otherIdentity = expectedReplayIdentity({
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "d".repeat(64),
        subjectKey: mirrorSubjectKey(),
        materialKey: mirrorMaterialKey(),
        draftKey: mirrorDraftKey(X402_DRAFT),
      });
      const independent = storeB.consumeAdmission({
        replayIdentity: otherIdentity,
        verificationRef: "ref-b",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(independent.status).toBe("consumed");
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("S4: admissionId is deterministic across separate database files (pure digest of the identity)", () => {
    const storeA = createPayswapDurableStateStore({
      databasePath: tempDatabasePath("p8e-s4a-"),
    });
    const storeB = createPayswapDurableStateStore({
      databasePath: tempDatabasePath("p8e-s4b-"),
    });
    try {
      const first = storeA.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      const second = storeB.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-2",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(first.status).toBe("consumed");
      expect(second.status).toBe("consumed");
      if (first.status !== "consumed" || second.status !== "consumed") return;
      expect(second.record.admissionId).toBe(first.record.admissionId);
      expect(first.record.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("S5: declareIntent with admissionIdentity binds the intent atomically; lookupIntentByAdmission survives restart", () => {
    const databasePath = tempDatabasePath("p8e-s5-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const admission = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(admission.status).toBe("consumed");
      if (admission.status !== "consumed") return;
      const admissionId = admission.record.admissionId;

      const declared = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-1",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId,
      });
      expect(declared.status, JSON.stringify(declared)).toBe("declared");

      const lookup = store.lookupIntentByAdmission({ admissionId });
      expect(lookup.status).toBe("ok");
      if (lookup.status !== "ok") return;
      expect(lookup.intentId).toBe("intent-e-1");

      store.close();
      const reopened = createPayswapDurableStateStore({ databasePath });
      try {
        const afterRestart = reopened.lookupIntentByAdmission({ admissionId });
        expect(afterRestart.status).toBe("ok");
        if (afterRestart.status !== "ok") return;
        expect(afterRestart.intentId).toBe("intent-e-1");
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });

  it("S6: declareIntent with an unknown admissionIdentity is refused admission_unknown and writes zero intent rows", () => {
    const databasePath = tempDatabasePath("p8e-s6-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const refused = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-6",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId: "admission-id-never-consumed",
      });
      expect(refused.status).toBe("refused");
      if (refused.status !== "refused") return;
      expect(refused.code).toBe("admission_unknown");
      expect(store.listIntents({ principalId: "principal-1" })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("S7: a second declareIntent on an already-bound admission is refused admission_already_bound — no second intent", () => {
    const databasePath = tempDatabasePath("p8e-s7-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const admission = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(admission.status).toBe("consumed");
      if (admission.status !== "consumed") return;
      const admissionId = admission.record.admissionId;

      const firstIntent = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-7a",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId,
      });
      expect(firstIntent.status).toBe("declared");

      const secondIntent = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-7b",
        intentRevision: 1,
        factsDigest: "0".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId,
      });
      expect(secondIntent.status).toBe("refused");
      if (secondIntent.status !== "refused") return;
      expect(secondIntent.code).toBe("admission_already_bound");
      expect(store.listIntents({ principalId: "principal-1" })).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("S8: verbatim re-declaration keeps the existing intent_redeclared law; the admission binding is untouched", () => {
    const databasePath = tempDatabasePath("p8e-s8-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const admission = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(admission.status).toBe("consumed");
      if (admission.status !== "consumed") return;
      const admissionId = admission.record.admissionId;
      const declared = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-8",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId,
      });
      expect(declared.status).toBe("declared");
      const redeclared = store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-e-8",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId,
      });
      expect(redeclared.status).toBe("refused");
      if (redeclared.status !== "refused") return;
      expect(redeclared.code).toBe("intent_redeclared");
      const lookup = store.lookupIntentByAdmission({ admissionId });
      if (lookup.status !== "ok") return;
      expect(lookup.intentId).toBe("intent-e-8");
    } finally {
      store.close();
    }
  });

  it("S9: declareIntent without admissionIdentity keeps the D-era face; lookupIntentByAdmission answers null", () => {
    const databasePath = tempDatabasePath("p8e-s9-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const declared = store.declareIntent({
        principalId: "principal-2",
        intentId: "intent-e-9",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
      });
      expect(declared.status).toBe("declared");
      const lookup = store.lookupIntentByAdmission({
        admissionId: expectedAdmissionId(REPLAY_IDENTITY),
      });
      expect(lookup.status).toBe("ok");
      if (lookup.status !== "ok") return;
      expect(lookup.intentId).toBe(null);
    } finally {
      store.close();
    }
  });

  it("S10: invalid consumeAdmission input is refused verification_input_invalid with zero side effects", () => {
    const databasePath = tempDatabasePath("p8e-s10-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const invalid = store.consumeAdmission({
        replayIdentity: "",
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(invalid.status).toBe("refused");
      if (invalid.status !== "refused" || invalid.code !== "verification_input_invalid") return;
      const probe = store.consumeAdmission({
        replayIdentity: REPLAY_IDENTITY,
        verificationRef: "ref-1",
        bindingJson: BINDING_JSON,
        consumedAt: NOW.toISOString(),
      });
      expect(probe.status).toBe("consumed");
    } finally {
      store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// admission 门层：durable 消费 + 绑定裁决（对象身份/新鲜度/矛盾裁决先于消费）
// ---------------------------------------------------------------------------

describe("P8 wave E — admission gate: durable consumption through admitPayswapVerifiedInboundIntent", () => {
  function issuedOutcome(registry: ReturnType<typeof createPayswapProtocolVerificationRegistry>) {
    const evidence = registry.issue(CLAIM);
    return {
      evidence,
      outcome: {
        kind: "verified" as const,
        protocolId: "x402" as const,
        versionPin: "v2",
        untrustedPayloadDigest: CLAIM.untrustedPayloadDigest,
        verifiedAt: CLAIM.verifiedAt,
        subject: { kind: "x402-payer" as const, address: X402_PAYER },
        verificationEvidenceRef: evidence.verificationEvidenceRef,
      },
    };
  }

  it("G1: first admission through the durable port is admitted with the law-derived admissionId", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const store = createPayswapDurableStateStore({
      databasePath: tempDatabasePath("p8e-g1-"),
    });
    try {
      const { outcome } = issuedOutcome(registry);
      const admission = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome, draft: X402_DRAFT },
        { now: NOW, durableConsumption: store },
      );
      expect(admission.kind, JSON.stringify(admission)).toBe("admitted");
      if (admission.kind !== "admitted") return;
      expect(admission.replayAdmitted).toBe(false);
      expect(admission.admissionId).toBe(expectedAdmissionId(REPLAY_IDENTITY));
    } finally {
      store.close();
    }
  });

  it("G2: the same message re-verified under a NEW registry (restart, new ref) resolves to the SAME admissionId with replayAdmitted true", () => {
    const store = createPayswapDurableStateStore({
      databasePath: tempDatabasePath("p8e-g2-"),
    });
    try {
      const registryA = createPayswapProtocolVerificationRegistry();
      const first = admitPayswapVerifiedInboundIntent(
        registryA,
        { outcome: issuedOutcome(registryA).outcome, draft: X402_DRAFT },
        { now: NOW, durableConsumption: store },
      );
      expect(first.kind).toBe("admitted");
      if (first.kind !== "admitted") return;
      expect(first.replayAdmitted).toBe(false);

      const registryB = createPayswapProtocolVerificationRegistry();
      const second = admitPayswapVerifiedInboundIntent(
        registryB,
        { outcome: issuedOutcome(registryB).outcome, draft: X402_DRAFT },
        { now: NOW, durableConsumption: store },
      );
      expect(second.kind, JSON.stringify(second)).toBe("admitted");
      if (second.kind !== "admitted") return;
      expect(second.replayAdmitted).toBe(true);
      expect(second.admissionId).toBe(first.admissionId);
    } finally {
      store.close();
    }
  });

  it("G3: the same verified message with a changed draft amount is refused inbound_draft_mismatch BEFORE any durable consumption (zero rows)", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const databasePath = tempDatabasePath("p8e-g3-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const { outcome } = issuedOutcome(registry);
      const first = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome, draft: X402_DRAFT },
        { now: NOW, durableConsumption: store },
      );
      expect(first.kind).toBe("admitted");

      // 裁决次序法则：草稿矛盾裁决先于 durable 消费 —— 改金额与认证材料矛盾，
      // 先 typed 拒绝，durable 面零行。
      const second = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome, draft: { ...X402_DRAFT, amount: "20000" } },
        { now: NOW, durableConsumption: store },
      );
      expect(second.kind).toBe("refused");
      if (second.kind !== "refused") return;
      expect(second.refusal.code).toBe("inbound_draft_mismatch");

      // 零行证明：被拒的「同消息改金额」身份仍可被首次消费（拒绝先于任何写）。
      // 真实身份的行已由首次准入合法占用 —— 探针改用矛盾草稿的身份。
      const mismatchedDraftKey = mirrorDraftKey({ ...X402_DRAFT, amount: "20000" });
      const mismatchedIdentity = expectedReplayIdentity({
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: CLAIM.untrustedPayloadDigest,
        subjectKey: mirrorSubjectKey(),
        materialKey: mirrorMaterialKey(),
        draftKey: mismatchedDraftKey,
      });
      const probeStore = createPayswapDurableStateStore({ databasePath });
      try {
        const probe = probeStore.consumeAdmission({
          replayIdentity: mismatchedIdentity,
          verificationRef: "probe-ref",
          bindingJson: bindingJsonFor({
            subjectKey: mirrorSubjectKey(),
            materialKey: mirrorMaterialKey(),
            draftKey: mismatchedDraftKey,
          }),
          consumedAt: NOW.toISOString(),
        });
        expect(probe.status, JSON.stringify(probe)).toBe("consumed");
      } finally {
        probeStore.close();
      }
    } finally {
      store.close();
    }
  });

  it("G4: admissionContext folds into the binding — a different principal is refused; the original context exact-retries", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const store = createPayswapDurableStateStore({
      databasePath: tempDatabasePath("p8e-g4-"),
    });
    try {
      const { outcome } = issuedOutcome(registry);
      const first = admitPayswapVerifiedInboundIntent(registry, { outcome, draft: X402_DRAFT }, {
        now: NOW,
        durableConsumption: store,
        admissionContext: { principalId: "principal-A", workspaceId: "ws-1" },
      });
      expect(first.kind).toBe("admitted");

      const otherPrincipal = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome, draft: X402_DRAFT },
        {
          now: NOW,
          durableConsumption: store,
          admissionContext: { principalId: "principal-B", workspaceId: "ws-1" },
        },
      );
      expect(otherPrincipal.kind).toBe("refused");
      if (otherPrincipal.kind !== "refused") return;
      expect(otherPrincipal.refusal.code).toBe("inbound_evidence_replayed");

      const exactRetry = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome, draft: X402_DRAFT },
        {
          now: NOW,
          durableConsumption: store,
          admissionContext: { principalId: "principal-A", workspaceId: "ws-1" },
        },
      );
      expect(exactRetry.kind).toBe("admitted");
      if (first.kind !== "admitted" || exactRetry.kind !== "admitted") return;
      expect(exactRetry.replayAdmitted).toBe(true);
      expect(exactRetry.admissionId).toBe(first.admissionId);
    } finally {
      store.close();
    }
  });

  it("G5: a forged claim-mismatch outcome is refused and writes zero durable rows (the genuine identity stays first-consumable)", () => {
    const registry = createPayswapProtocolVerificationRegistry();
    const databasePath = tempDatabasePath("p8e-g5-");
    const store = createPayswapDurableStateStore({ databasePath });
    try {
      const { outcome } = issuedOutcome(registry);
      const forged = admitPayswapVerifiedInboundIntent(
        registry,
        { outcome: { ...outcome, untrustedPayloadDigest: "f".repeat(64) }, draft: X402_DRAFT },
        { now: NOW, durableConsumption: store },
      );
      expect(forged.kind).toBe("refused");
      if (forged.kind !== "refused") return;
      expect(forged.refusal.code).toBe("inbound_not_verified");

      // 零行证明：被拒的伪造身份（同 ref + 不匹配 digest）仍可被首次消费 —— 拒绝先于任何写。
      const forgedDraftKey = mirrorDraftKey(X402_DRAFT);
      const forgedIdentity = expectedReplayIdentity({
        protocolId: "x402",
        versionPin: "v2",
        untrustedPayloadDigest: "f".repeat(64),
        subjectKey: mirrorSubjectKey(),
        materialKey: mirrorMaterialKey(),
        draftKey: forgedDraftKey,
      });
      const probeStore = createPayswapDurableStateStore({ databasePath });
      try {
        const probe = probeStore.consumeAdmission({
          replayIdentity: forgedIdentity,
          verificationRef: "probe-ref",
          bindingJson: bindingJsonFor({
            subjectKey: mirrorSubjectKey(),
            materialKey: mirrorMaterialKey(),
            draftKey: forgedDraftKey,
          }),
          consumedAt: NOW.toISOString(),
        });
        expect(probe.status, JSON.stringify(probe)).toBe("consumed");
      } finally {
        probeStore.close();
      }
    } finally {
      store.close();
    }
  });

  it("G6: without a durable port the in-process honesty boundary is preserved verbatim", () => {
    const registryA = createPayswapProtocolVerificationRegistry();
    const { outcome } = issuedOutcome(registryA);
    const first = admitPayswapVerifiedInboundIntent(registryA, { outcome, draft: X402_DRAFT }, {
      now: NOW,
    });
    expect(first.kind).toBe("admitted");
    const exactRetry = admitPayswapVerifiedInboundIntent(registryA, { outcome, draft: X402_DRAFT }, {
      now: NOW,
    });
    expect(exactRetry.kind).toBe("admitted");
    if (first.kind !== "admitted" || exactRetry.kind !== "admitted") return;
    expect(exactRetry.replayAdmitted).toBe(true);
    expect(exactRetry.admissionId).toBe(first.admissionId);

    const registryB = createPayswapProtocolVerificationRegistry();
    const crossRegistry = admitPayswapVerifiedInboundIntent(
      registryB,
      { outcome: issuedOutcome(registryB).outcome, draft: X402_DRAFT },
      { now: NOW },
    );
    expect(crossRegistry.kind).toBe("admitted");
    if (crossRegistry.kind !== "admitted") return;
    expect(crossRegistry.replayAdmitted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 宿主层：真实协议宿主经 durableAdmissionConsumption 的重启臂 + journey 绑定
// ---------------------------------------------------------------------------

describe("P8 wave E — protocol host wiring: durable admission through the real host", () => {
  function makeHost(databasePath: string) {
    const clockState = { current: NOW };
    const authority = createPayswapHostEvidenceAuthority();
    const store = createPayswapDurableStateStore({ databasePath });
    const host = createPayswapProtocolHost({
      adapters: createPayswapProtocolMessageFaces({ evidenceVerifier: authority.verifier }),
      evidenceAuthority: authority,
      clock: () => new Date(clockState.current.getTime()),
      trustContext: createPayswapProtocolTrustContext({
        x402: { networks: ["eip155:84532"] },
      }),
      durableAdmissionConsumption: store,
    });
    return { host, store };
  }

  it("W1: two hosts sharing the durable store admit the same verified message exactly once — the restart arm resolves to the original admissionId", async () => {
    const databasePath = tempDatabasePath("p8e-w1-");
    const hostA = makeHost(databasePath);
    const hostB = makeHost(databasePath);
    try {
      await hostA.host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
      const verifiedA = await hostA.host.verifyInbound(signX402Payload());
      expect(verifiedA.kind, JSON.stringify(verifiedA)).toBe("verified");
      if (verifiedA.kind !== "verified") return;
      const first = hostA.host.admitVerifiedIntentDraft({ outcome: verifiedA, draft: X402_DRAFT });
      expect(first.kind, JSON.stringify(first)).toBe("admitted");
      if (first.kind !== "admitted") return;
      expect(first.replayAdmitted).toBe(false);

      // 重启臂：全新宿主（全新 challenge/验证注册表、全新 ref）+ 同库。
      await hostB.host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
      const verifiedB = await hostB.host.verifyInbound(signX402Payload());
      expect(verifiedB.kind, JSON.stringify(verifiedB)).toBe("verified");
      if (verifiedB.kind !== "verified") return;
      const second = hostB.host.admitVerifiedIntentDraft({ outcome: verifiedB, draft: X402_DRAFT });
      expect(second.kind, JSON.stringify(second)).toBe("admitted");
      if (second.kind !== "admitted") return;
      expect(second.replayAdmitted).toBe(true);
      expect(second.admissionId).toBe(first.admissionId);
    } finally {
      hostA.store.close();
      hostB.store.close();
    }
  });

  it("W2: exact retry resolves the ORIGINAL intent — declareIntent with admissionIdentity binds once and refuses a second intent", async () => {
    const databasePath = tempDatabasePath("p8e-w2-");
    const hostA = makeHost(databasePath);
    const hostB = makeHost(databasePath);
    try {
      await hostA.host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
      const verifiedA = await hostA.host.verifyInbound(signX402Payload());
      expect(verifiedA.kind).toBe("verified");
      if (verifiedA.kind !== "verified") return;
      const first = hostA.host.admitVerifiedIntentDraft({ outcome: verifiedA, draft: X402_DRAFT });
      expect(first.kind).toBe("admitted");
      if (first.kind !== "admitted") return;

      const declared = hostA.store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-w2",
        intentRevision: 1,
        factsDigest: "f".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId: first.admissionId,
      });
      expect(declared.status, JSON.stringify(declared)).toBe("declared");

      // 重启臂 + exact 重试：同一 admissionId 解析到原始意图，零第二意图。
      await hostB.host.issueX402PaymentRequired({ wirePaymentRequired: X402_PAYMENT_REQUIRED });
      const verifiedB = await hostB.host.verifyInbound(signX402Payload());
      expect(verifiedB.kind).toBe("verified");
      if (verifiedB.kind !== "verified") return;
      const retry = hostB.host.admitVerifiedIntentDraft({ outcome: verifiedB, draft: X402_DRAFT });
      expect(retry.kind).toBe("admitted");
      if (retry.kind !== "admitted") return;
      expect(retry.replayAdmitted).toBe(true);
      expect(retry.admissionId).toBe(first.admissionId);

      const secondIntent = hostB.store.declareIntent({
        principalId: "principal-1",
        intentId: "intent-w2-second",
        intentRevision: 1,
        factsDigest: "0".repeat(64),
        declaredAt: NOW.toISOString(),
        admissionId: first.admissionId,
      });
      expect(secondIntent.status).toBe("refused");
      if (secondIntent.status !== "refused") return;
      expect(secondIntent.code).toBe("admission_already_bound");
      expect(hostB.store.listIntents({ principalId: "principal-1" })).toHaveLength(1);
      const lookup = hostB.store.lookupIntentByAdmission({ admissionId: first.admissionId });
      expect(lookup.status).toBe("ok");
      if (lookup.status !== "ok") return;
      expect(lookup.intentId).toBe("intent-w2");
    } finally {
      hostA.store.close();
      hostB.store.close();
    }
  });
});
