/**
 * PaySwap P8 —— 写能力门 × 资格引擎一致性（契约 3.0.0；不变量 I23 / I24）。
 *
 * 缺陷（TL 交接 §6「New Task write pipe」首次端到端走通决策绑定写时暴露）：两门读
 * **同一条**能力操作条目 —— 资格引擎要求结算腿查询携带的每个约束维度都有同类结构化
 * restriction（否则 `eligibility_constraint_unevidenced`），而 intent 编译器 / 机会装配
 * 产出的每条腿恒查询 purpose 与 recipientKind；写能力门却把 purpose 当「未求值」、把
 * recipientKind 读成 provider 目的地类别。带该 restriction 写门拒绝、不带则资格拒绝 ——
 * 任何能力记录都无法把一笔写送过发现产出的腿。两门各自的电池 fixture 自洽、从未在
 * 同一条记录上相遇；本电池就是那次相遇（约束维度取自**真实编译器**，不是手抄清单）。
 */

import { describe, expect, it } from "vitest";
import {
  compilePayswapIntent,
  evaluatePayswapEligibility,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityOperation,
  type PayswapCapabilityRecord,
  type PayswapIntentDraft,
} from "@zcode/services/node";
import {
  PAYSWAP_CAPABILITY_RESTRICTION_KINDS,
  PAYSWAP_EVALUATED_RESTRICTION_KINDS,
  evaluatePayswapOperationCapability,
  type PayswapCapabilityGateInput,
  type PayswapCapabilityRestriction,
} from "@zcode/shared/payswap";

const NOW = "2026-12-11T12:00:00.000Z";
/** host 分配的 UUIDv7（编译器不产 id —— 畸形 id 是装配错误）。 */
const INTENT_ID = "01926f1a-7c3b-7e21-8a9b-4c1d2e3f4a5b";
const PURPOSE = "business_payment";
/** 接收方证据类（doc 12 §3 接收方行）—— 资格引擎 recipientKind 约束的法则值域。 */
const RECIPIENT_KIND = "verified-recipient";

/** 结算腿恒查询的三个维度（资格引擎逐类裁决）—— 值与 intentCompiler / opportunityAssembly 同源。 */
const LEG_RESTRICTIONS = [
  { kind: "currency", allow: ["USD"] },
  { kind: "purpose", allow: [PURPOSE] },
  { kind: "recipientKind", allow: [RECIPIENT_KIND] },
] as const satisfies readonly PayswapCapabilityRestriction[];

/**
 * 写操作条目（fixture —— 生产注册表今日只从读回推导读操作；写操作条目尚无推导法则，
 * 是另行记录的缺口，不在本电池范围）。
 */
function writeEntry(restrictions: readonly PayswapCapabilityRestriction[]): PayswapCapabilityOperation {
  return { operation: "transfers.create", status: "enabled", restrictions: [...restrictions] };
}

function recordWith(restrictions: readonly PayswapCapabilityRestriction[]): PayswapCapabilityRecord {
  return payswapCapabilityRecordSchema.parse({
    providerId: "stripe",
    connectionId: "conn-1",
    schemaVersion: 1,
    revision: 3,
    declaredAt: NOW,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: "acct_1",
      hasCapabilityEvidence: true,
    },
    operations: [writeEntry(restrictions)],
  });
}

function draft(): PayswapIntentDraft {
  return {
    description: "pay Acme 100 USD for October services",
    kind: "send",
    amount: "100.00",
    currency: "USD",
    senderConnectionId: "conn-1",
    recipientId: "rcpt-1",
    purpose: { code: PURPOSE },
    // kind→operation 映射全是读半操作；可执行的腿必须在 compile 时提名写操作。
    operation: "transfers.create",
  };
}

/** 真实编译器产出的 eligibilityQuery —— 约束维度不由本电池手写。 */
function compiledLegQuery(record: PayswapCapabilityRecord) {
  const outcome = compilePayswapIntent({
    draft: draft(),
    intentId: INTENT_ID,
    principalId: "principal-1",
    senderCapabilityRecord: record,
    recipientEvidence: {
      kind: "verified-recipient",
      recipientId: "rcpt-1",
      identity: {
        evidenceRef: "evd-rcpt-1",
        source: "verified-recipient-registry",
        verifiedAt: "2026-12-11T11:00:00.000Z",
      },
      acceptances: [{ rail: { class: "card" }, currency: "USD" }],
      freshnessBoundMs: 3_600_000,
    },
    now: NOW,
  });
  if (outcome.kind !== "intent") throw new Error(`expected a compiled intent, got ${outcome.kind}`);
  return outcome.eligibilityQuery;
}

function engine(record: PayswapCapabilityRecord) {
  return evaluatePayswapEligibility({ query: compiledLegQuery(record), record, now: NOW });
}

/** 写能力门 —— host 供给与资格引擎同一批事实（目的码取自绑定腿的查询）。 */
function gate(
  record: PayswapCapabilityRecord,
  omit: readonly (keyof PayswapCapabilityGateInput)[] = [],
) {
  const query = compiledLegQuery(record);
  const input: Record<string, unknown> = {
    environment: "sandbox",
    operation: "transfers.create",
    record: {
      providerId: record.providerId,
      connectionId: record.connectionId,
      revision: record.revision,
      operations: record.operations,
    },
    expectedConnectionId: record.connectionId,
    expectedProviderId: record.providerId,
    expectedRevision: record.revision,
    money: { value: "100.00", currency: "USD" },
    purpose: query.constraints.purpose,
    beneficiaryRequired: true,
    beneficiary: {
      beneficiaryId: "rcpt-1",
      revision: 1,
      verified: true,
      payoutEligible: true,
      destinationKind: "connect_account",
      providerDestinationId: "acct_connected_9",
    },
  };
  for (const key of omit) delete input[key];
  return evaluatePayswapOperationCapability(input as PayswapCapabilityGateInput);
}

function refusalCode(result: ReturnType<typeof gate>): string {
  if (result.kind !== "refused") throw new Error(`expected a refusal, got ${result.kind}`);
  return result.code;
}

describe("write capability gate × eligibility engine — one record must satisfy both (I23)", () => {
  it("keeps every constraint dimension a compiled leg queries inside the gate's evaluated kinds", () => {
    // 维度清单取自真实编译器：编译器再增一个维度而门不认，这里立刻红。
    const dimensions = Object.keys(compiledLegQuery(recordWith(LEG_RESTRICTIONS)).constraints).sort();
    expect(dimensions).toEqual(["currency", "purpose", "recipientKind"]);
    for (const dimension of dimensions) {
      expect(PAYSWAP_EVALUATED_RESTRICTION_KINDS).toContain(dimension);
    }
  });

  it("lets a record the eligibility engine answers eligible pass the write gate", () => {
    const record = recordWith(LEG_RESTRICTIONS);
    expect(engine(record)).toMatchObject({ kind: "answer", eligible: true });
    expect(gate(record)).toEqual({ kind: "permitted" });
  });

  it("agrees with the engine on every denied dimension of the leg query", () => {
    // 资格引擎答 ineligible 的条目，写门同样拒绝 —— 谁都不放行对方拒绝的记录。
    const cases = [
      [{ kind: "currency", allow: ["EUR"] }, "capability_currency_not_allowed"],
      [{ kind: "purpose", allow: ["family_support"] }, "capability_purpose_not_allowed"],
      [{ kind: "recipientKind", deny: [RECIPIENT_KIND] }, "capability_destination_not_allowed"],
    ] as const;
    for (const [denied, code] of cases) {
      const record = recordWith([
        { kind: "currency", allow: ["USD"] },
        { kind: "purpose", allow: [PURPOSE] },
        { kind: "recipientKind", allow: [RECIPIENT_KIND] },
        denied,
      ]);
      expect(engine(record)).toMatchObject({ kind: "answer", eligible: false });
      expect(refusalCode(gate(record))).toBe(code);
    }
  });
});

describe("write capability gate — purpose is the host's fact (I24)", () => {
  it("refuses a purpose restriction when the host resolved no intent purpose", () => {
    // 请求没有 purpose 字段；host 没给出权威目的码时不得当作满足。
    const record = recordWith(LEG_RESTRICTIONS);
    expect(refusalCode(gate(record, ["purpose"]))).toBe("capability_purpose_unknown");
  });

  it("reads recipientKind in the recipient-kind domain, never the provider destination kind", () => {
    // 收款方的 destinationKind 是 connect_account —— 接收方类别法则值域不是它。
    const record = recordWith([{ kind: "recipientKind", allow: [RECIPIENT_KIND] }]);
    expect(gate(record)).toEqual({ kind: "permitted" });
    const destinationDomain = recordWith([{ kind: "recipientKind", allow: ["connect_account"] }]);
    expect(refusalCode(gate(destinationDomain))).toBe("capability_destination_not_allowed");
  });

  it("keeps every other restriction kind refused as unevaluated", () => {
    // unevaluated 法则原样：求值集之外的类别仍是拒绝，不是「跳过」。
    for (const kind of PAYSWAP_CAPABILITY_RESTRICTION_KINDS) {
      if ((PAYSWAP_EVALUATED_RESTRICTION_KINDS as readonly string[]).includes(kind)) continue;
      expect(refusalCode(gate(recordWith([{ kind }])))).toBe("capability_restriction_not_evaluated");
    }
  });
});
