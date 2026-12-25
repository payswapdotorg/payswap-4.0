/**
 * PaySwap P8 wave J continuation J-FIX-1 —— 托管自有凭据权威的**消费法则**
 * （TL handoff 2026-12-13 §4 J-FIX-1；`accounts/writeCapabilityEvidenceReader.ts`
 * 的复核半 + `providers/stripe/writeCapabilityEvidence.ts` 端口的落地半）。
 *
 * 缺陷史：PR #184 的诚实保守分类把托管占位符读成 restricted/unevidenced —— 安全
 * 默认，但 Windows 生产组合（custodian-required）下写条目恒 restricted，托管托管
 * 的合法键永远无法建立写权威（写路径死锁）。本电池钉住修复法则：**权威由托管
 * 自有**（push 时托管对自己收下的明文分类并绑定槽；宿主只消费托管元数据，永不
 * 从合成占位符推断权威），读取半对元数据做槽绑定 / 环境 / 新鲜度复核后才允许
 * unrestricted 落地。
 *
 * 被测法则（对应 handoff 十条回归臂的 TS 消费半）：
 * 1. 托管记录的全权限键（secret + 环境/槽/新鲜度全复核过）→ 凭据证据
 *    unrestricted → 写条目按真实读回面推导（transfers active → enabled）。
 * 2. 托管记录的受限键（rk_）→ restricted + 托管理由 note → 写条目保守 restricted。
 * 3. 连接撤销 → null（既有法则不变 —— 托管 drop 之后权威缺席由臂 5 另钉）。
 * 4. 陈旧权威（recordedAt 超新鲜度界）→ restricted；**轮换重推后的新元数据
 *    （新 recordedAt / 新 revision）重新建立权威** —— 旧证据失效、新证据生效。
 * 5. 槽回显与请求的存储键不符（伪造/误路由）→ restricted + slot mismatch note。
 * 6. 托管记录的环境与连接记录模式不符 → restricted + environment note。
 * 7. 权威缺席（从未记录 / 已 drop）→ restricted/unevidenced + absent note。
 * 8. 托管不可用（transport/协议失败）→ restricted/unevidenced + unavailable note
 *    （绝不崩溃、绝不 unrestricted）。
 * 9. 合成占位符永不建立权威：无权威面时既有保守分类逐字不变（写条目 restricted）。
 * 10. 端口落地半：verdict 在场时端口以裁决为准（不再从输入秘密自分类）——
 *     custodian-unrestricted → {class:"unrestricted"}；restricted → 托管理由 note。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import {
  evaluatePayswapOperationCapability,
  type PayswapCapabilityRecord,
} from "@zcode/shared/payswap";
import {
  createStripeWriteCapabilityEvidencePort,
  derivePayswapCapabilityRecord,
  evaluatePayswapEligibility,
  type PayswapCredentialAuthorityOutcome,
  type PayswapCredentialAuthorityVerdict,
  type PayswapConnectionRecordStore,
  type PayswapWriteCapabilityEvidence,
} from "@zcode/services/node";
import { createPayswapWriteCapabilityEvidenceReader } from "@zcode/services/node";

const NOW = "2026-12-13T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const ACCOUNT_ID = "acct_1J1CustodianAuthority";
const CONNECTION_ID = "conn-custodian-1";
const STORAGE_KEY = `payswap:psp:stripe:${CONNECTION_ID}:api-key`;
/** 运行时托管端口 load 的合成占位符形状（runtime.ts 逐字同源）。 */
const PLACEHOLDER = `sk_test_custodian-managed:${STORAGE_KEY}`;

/** 2026-12-12 真实 /v1/account 观测形状（charges true / payouts false / transfers active）。 */
function stripeAccountBody(): Record<string, unknown> {
  return {
    id: ACCOUNT_ID,
    object: "account",
    business_type: null,
    capabilities: {
      bancontact_payments: "active",
      card_payments: "active",
      cartes_bancaires_payments: "pending",
      sepa_debit_payments: "inactive",
      transfers: "active",
    },
    charges_enabled: true,
    country: "FR",
    created: 1700000000,
    default_currency: "usd",
    details_submitted: true,
    payouts_enabled: false,
    settings: {},
    type: "standard",
  };
}

function stripeTransport(): ApiClient {
  return {
    async request(input) {
      const url = String(input);
      if (url.includes("/v1/account")) {
        return new Response(JSON.stringify(stripeAccountBody()), { status: 200 });
      }
      if (url.includes("/v1/balance")) {
        return new Response(JSON.stringify({ object: "balance", available: [], pending: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
    },
  };
}

function connectionRecord(status: "connected" | "revoked" = "connected") {
  return {
    connectionId: CONNECTION_ID,
    providerId: "stripe",
    mode: "test" as const,
    displayName: "stripe (test)",
    status,
    secretKinds: ["api-key" as const],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function fakeStore(status: "connected" | "revoked" = "connected"): Pick<PayswapConnectionRecordStore, "find"> {
  const record = connectionRecord(status);
  return { find: async (id: string) => (id === CONNECTION_ID ? record : null) };
}

/** 托管凭据端口：load 恒答合成占位符（runtime.ts 同款 —— 明文永不物化进宿主）。 */
function custodianCredentialPort() {
  return { load: async (key: string) => `sk_test_custodian-managed:${key}` };
}

function authority(
  outcome: PayswapCredentialAuthorityOutcome,
): (storageKey: string) => Promise<PayswapCredentialAuthorityOutcome> {
  return async () => outcome;
}

function described(metadata: {
  slot?: string;
  credentialClass: "secret" | "restricted" | "unknown";
  mode: "test" | "live" | null;
  revision?: number;
  recordedAt?: string;
}): PayswapCredentialAuthorityOutcome {
  return {
    kind: "described",
    metadata: {
      slot: metadata.slot ?? STORAGE_KEY,
      credentialClass: metadata.credentialClass,
      mode: metadata.mode,
      revision: metadata.revision ?? 1,
      recordedAt: metadata.recordedAt ?? NOW,
    },
  };
}

function readerFor(
  authorityOutcome: PayswapCredentialAuthorityOutcome | null,
  status: "connected" | "revoked" = "connected",
) {
  return createPayswapWriteCapabilityEvidenceReader({
    connectionStore: fakeStore(status),
    credentialPort: custodianCredentialPort(),
    byProvider: {
      stripe: createStripeWriteCapabilityEvidencePort({ apiClient: stripeTransport() }),
    },
    ...(authorityOutcome === null ? {} : { credentialAuthority: authority(authorityOutcome) }),
    now: () => NOW,
  });
}

const entryOf = (record: PayswapCapabilityRecord, operation: string) =>
  record.operations.find((candidate) => candidate.operation === operation);

const credentialOf = (evidence: PayswapWriteCapabilityEvidence) => evidence.credential;

describe("custodian-owned credential authority — reader consumption laws (J-FIX-1)", () => {
  it("arm 1: custodian-recorded full-access key passes every check and establishes unrestricted write authority", async () => {
    const read = readerFor(described({ credentialClass: "secret", mode: "test", revision: 1 }));
    const evidence = await read(CONNECTION_ID);
    expect(evidence, "custodian authority must yield write evidence").not.toBeNull();
    if (evidence === null) return;
    expect(credentialOf(evidence)).toEqual({ class: "unrestricted" });
    expect(evidence.providerAccountId).toBe(ACCOUNT_ID);
    // 写条目按真实读回面推导（faces 不受凭据类别拖累）。
    expect(evidence.operations.map((row) => row.operation)).toEqual(
      expect.arrayContaining(["collections.create", "payouts.create", "transfers.create"]),
    );
    const transfer = evidence.operations.find((row) => row.operation === "transfers.create");
    expect(transfer?.status).toBe("enabled");
    // 全链一致：同一证据推导的记录上，资格引擎与写能力门都放行 transfers.create。
    const record = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      outcome: { kind: "verified", providerAccountId: ACCOUNT_ID },
      writeCapabilityEvidence: evidence,
      now: NOW,
    });
    if (record === null) throw new Error("record missing");
    const engine = evaluatePayswapEligibility({
      query: {
        operation: "transfers.create",
        connectionId: CONNECTION_ID,
        constraints: { currency: "USD", purpose: "business_payment", recipientKind: "verified-recipient" },
      },
      record,
      now: NOW,
    });
    expect(engine).toMatchObject({ kind: "answer", eligible: true });
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "transfers.create",
      record,
      expectedConnectionId: CONNECTION_ID,
      expectedProviderId: "stripe",
      expectedRevision: record.revision,
      money: { value: "60.00", currency: "USD" },
      purpose: "business_payment",
      beneficiaryRequired: true,
      beneficiary: {
        beneficiaryId: "party",
        revision: 1,
        verified: true,
        payoutEligible: true,
        destinationKind: "connect_account",
        providerDestinationId: "acct_dest",
      },
    });
    expect(gate).toEqual({ kind: "permitted" });
  });

  it("arm 2: custodian-recorded restricted key stays restricted with the custodian reason", async () => {
    const read = readerFor(described({ credentialClass: "restricted", mode: "test" }));
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("restricted key");
    // 保守 min 落在推导层：证据条目携带的是面状态；派生记录的写条目 = restricted。
    const record = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      outcome: { kind: "verified", providerAccountId: ACCOUNT_ID },
      writeCapabilityEvidence: evidence,
      now: NOW,
    });
    if (record === null) throw new Error("record missing");
    const transfer = entryOf(record, "transfers.create");
    expect(transfer?.status).toBe("restricted");
    expect(transfer?.restrictions).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "entitlement" })]),
    );
  });

  it("arm 3: a revoked connection still resolves to null before any authority consultation", async () => {
    const read = readerFor(described({ credentialClass: "secret", mode: "test" }), "revoked");
    expect(await read(CONNECTION_ID)).toBeNull();
  });

  it("arm 4 (J-FIX-8): a connection stays authorized after 24 hours AND 7 days — describe's live custody is the attestation, recordedAt is provenance; future-dated or invalid timestamps are refused", async () => {
    // J-FIX-8（P0 修订）：describe 的 found:true = 活体保管证明（托管此刻持有该
    // 槽、分类现行）—— recordedAt 是入库 provenance 不是过期时间。24h/7d 后照常
    // 可用（不得以每日重连为难用户；撤销/轮换经 describe 反射，非裸删检查）。
    const dayOld = readerFor(
      described({ credentialClass: "secret", mode: "test", revision: 1, recordedAt: new Date(NOW_MS - 24 * 3600_000 - 1).toISOString() }),
    );
    const dayOldEvidence = await dayOld(CONNECTION_ID);
    if (dayOldEvidence === null) throw new Error("evidence missing");
    expect(credentialOf(dayOldEvidence)).toEqual({ class: "unrestricted" });
    const weekOld = readerFor(
      described({ credentialClass: "secret", mode: "test", revision: 1, recordedAt: new Date(NOW_MS - 7 * 24 * 3600_000).toISOString() }),
    );
    const weekOldEvidence = await weekOld(CONNECTION_ID);
    if (weekOldEvidence === null) throw new Error("evidence missing");
    expect(credentialOf(weekOldEvidence)).toEqual({ class: "unrestricted" });
    // 未来时间戳（> 5 分钟容差）= 伪造/漂移时钟 → 拒绝。
    const future = readerFor(
      described({ credentialClass: "secret", mode: "test", revision: 2, recordedAt: new Date(NOW_MS + 6 * 60_000).toISOString() }),
    );
    const futureEvidence = await future(CONNECTION_ID);
    if (futureEvidence === null) throw new Error("evidence missing");
    expect(credentialOf(futureEvidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(futureEvidence).class !== "restricted") return;
    expect(credentialOf(futureEvidence).note).toContain("future-dated");
    // 无效时间戳 → 拒绝。
    const invalid = readerFor(
      described({ credentialClass: "secret", mode: "test", revision: 2, recordedAt: "not-a-timestamp" }),
    );
    const invalidEvidence = await invalid(CONNECTION_ID);
    if (invalidEvidence === null) throw new Error("evidence missing");
    expect(credentialOf(invalidEvidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(invalidEvidence).class !== "restricted") return;
    expect(credentialOf(invalidEvidence).note).toContain("invalid timestamp");
  });

  it("arm 5: metadata whose slot does not match the requested storage key is refused (forged or misrouted)", async () => {
    const read = readerFor(
      described({ slot: "payswap:psp:stripe:conn-other:api-key", credentialClass: "secret", mode: "test" }),
    );
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("slot");
  });

  it("arm 6: a custodian-recorded environment that contradicts the connection record is refused", async () => {
    const read = readerFor(described({ credentialClass: "secret", mode: "live" }));
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("environment");
  });

  it("arm 7: absent authority (never recorded or dropped) keeps the write half unevidenced", async () => {
    const read = readerFor({ kind: "absent" });
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("no describable credential authority");
  });

  it("arm 8: an unavailable custodian authority never crashes and never grants authority", async () => {
    const read = readerFor({ kind: "unavailable", detail: "custodian describe failed (exit=71)" });
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("unavailable");
  });

  it("arm 9: without an authority face the synthetic placeholder never establishes authority (legacy law unchanged)", async () => {
    const read = readerFor(null);
    const evidence = await read(CONNECTION_ID);
    if (evidence === null) throw new Error("evidence missing");
    expect(credentialOf(evidence)).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (credentialOf(evidence).class !== "restricted") return;
    expect(credentialOf(evidence).note).toContain("placeholder");
    // 保守 min 落在推导层（同 arm 2）：派生记录的写条目 = restricted。
    const record = derivePayswapCapabilityRecord({
      providerId: "stripe",
      connectionId: CONNECTION_ID,
      outcome: { kind: "verified", providerAccountId: ACCOUNT_ID },
      writeCapabilityEvidence: evidence,
      now: NOW,
    });
    if (record === null) throw new Error("record missing");
    expect(entryOf(record, "transfers.create")?.status).toBe("restricted");
  });

  it("arm 10 (port law): the port lands the credential evidence from the verdict, not from the placeholder", async () => {
    const port = createStripeWriteCapabilityEvidencePort({ apiClient: stripeTransport() });
    const unrestrictedVerdict: PayswapCredentialAuthorityVerdict = { kind: "custodian-unrestricted" };
    const evidence = await port({
      providerId: "stripe",
      secretKind: "api-key",
      secret: PLACEHOLDER,
      mode: "test",
      connectionId: CONNECTION_ID,
      credentialAuthorityVerdict: unrestrictedVerdict,
    });
    expect(evidence.kind).toBe("evidenced");
    if (evidence.kind !== "evidenced") return;
    expect(evidence.evidence.credential).toEqual({ class: "unrestricted" });
    const restrictedVerdict: PayswapCredentialAuthorityVerdict = {
      kind: "restricted",
      reason: "custodian-recorded environment 'live' does not match the connection mode 'test'",
    };
    const refused = await port({
      providerId: "stripe",
      secretKind: "api-key",
      secret: PLACEHOLDER,
      mode: "test",
      connectionId: CONNECTION_ID,
      credentialAuthorityVerdict: restrictedVerdict,
    });
    if (refused.kind !== "evidenced") throw new Error("expected evidenced");
    expect(refused.evidence.credential).toMatchObject({ class: "restricted", writeAccess: "unevidenced" });
    if (refused.evidence.credential.class !== "restricted") return;
    expect(refused.evidence.credential.note).toContain("environment");
  });
});
