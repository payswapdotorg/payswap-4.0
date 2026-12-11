import { describe, expect, it } from "vitest";
import {
  comparePayswapAmount,
  evaluatePayswapOperationCapability,
  type PayswapCapabilityGateInput,
  type PayswapCapabilityRecordView,
} from "@zcode/shared/payswap";
import { beneficiary, capabilityRecord } from "./payswap-operation-support.js";

function gate(
  overrides: Partial<PayswapCapabilityGateInput> = {},
  omit: readonly (keyof PayswapCapabilityGateInput)[] = [],
) {
  const base: PayswapCapabilityGateInput = {
    environment: "sandbox",
    operation: "transfers.create",
    record: capabilityRecord(),
    expectedConnectionId: "conn_stripe_1",
    expectedProviderId: "stripe",
    expectedRevision: 3,
    money: { value: "50.00", currency: "USD" },
    fee: { value: "0.50", currency: "USD" },
    beneficiaryRequired: true,
    beneficiary: beneficiary(),
    accountCountry: "US",
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const key of omit) delete merged[key];
  return evaluatePayswapOperationCapability(merged as unknown as PayswapCapabilityGateInput);
}

function expectsRefusal(result: ReturnType<typeof gate>, code: string): void {
  expect(result.kind).toBe("refused");
  if (result.kind === "refused") expect(result.code).toBe(code);
}

describe("capability gate — fail closed", () => {
  it("permits an enabled operation on a matching account", () => {
    expect(gate()).toEqual({ kind: "permitted" });
  });

  it("refuses every live request regardless of capability", () => {
    expectsRefusal(gate({ environment: "live" }), "environment_live_gate_closed");
  });

  it("refuses when no capability record exists", () => {
    expectsRefusal(gate({ record: null }), "capability_record_missing");
  });

  it("refuses a record belonging to another connection", () => {
    expectsRefusal(gate({ record: capabilityRecord({ connectionId: "conn_other" }) }), "capability_record_mismatch");
  });

  it("refuses a record belonging to another provider", () => {
    expectsRefusal(gate({ record: capabilityRecord({ providerId: "paypal" }) }), "capability_record_mismatch");
  });

  it("refuses stale capability evidence", () => {
    expectsRefusal(gate({ record: capabilityRecord({ revision: 2 }) }), "capability_revision_stale");
  });

  it("refuses an operation the provider never declared", () => {
    expectsRefusal(
      gate({ record: capabilityRecord({ operations: [{ operation: "collections.create", status: "enabled", restrictions: [] }] }) }),
      "capability_operation_unknown",
    );
  });

  it("refuses unavailable and pending operations", () => {
    expectsRefusal(gate({ record: withStatus("unavailable") }), "capability_operation_unavailable");
    expectsRefusal(gate({ record: withStatus("pending") }), "capability_operation_pending");
  });

  it("refuses a restricted operation that carries no explicit restriction detail", () => {
    expectsRefusal(gate({ record: withStatus("restricted") }), "capability_operation_restricted");
  });

  it("permits a restricted operation whose explicit restrictions are satisfied", () => {
    const record = capabilityRecord({
      operations: [
        {
          operation: "transfers.create",
          status: "restricted",
          restrictions: [{ kind: "currency", allow: ["USD", "EUR"] }],
        },
      ],
    });
    expect(gate({ record })).toEqual({ kind: "permitted" });
  });
});

describe("capability gate — beneficiary is host-resolved", () => {
  it("refuses a required beneficiary that is absent", () => {
    expectsRefusal(gate({ beneficiary: null }), "beneficiary_missing");
  });

  it("refuses an unverified beneficiary", () => {
    expectsRefusal(gate({ beneficiary: beneficiary({ verified: false }) }), "beneficiary_unverified");
  });

  it("refuses a beneficiary that is not payout eligible", () => {
    expectsRefusal(
      gate({ beneficiary: beneficiary({ payoutEligible: false }) }),
      "beneficiary_not_payout_eligible",
    );
  });

  it("does not inspect the beneficiary for operations that move no funds outward", () => {
    const result = gate({
      operation: "collections.create",
      beneficiaryRequired: false,
      beneficiary: null,
      money: { value: "50.00", currency: "USD" },
    });
    expect(result).toEqual({ kind: "permitted" });
  });
});

describe("capability gate — restrictions", () => {
  it("enforces amount bounds with decimal comparison, not floats", () => {
    const record = restricted([{ kind: "amount", min: "10.00", max: "9007199254740993" }]);
    // 9.99 < 10.00 —— 用 float 比较时 9.99 与 10.00 都接近边界，字符串比较无此风险。
    expectsRefusal(gate({ record, money: { value: "9.99", currency: "USD" } }), "capability_amount_out_of_bounds");
    expect(gate({ record, money: { value: "10.00", currency: "USD" } })).toEqual({ kind: "permitted" });
    // 同一金额的不同书写（10.0 / 10.000）在边界上必须等价。
    expect(gate({ record, money: { value: "10.0", currency: "USD" } })).toEqual({ kind: "permitted" });
    expect(gate({ record, money: { value: "10.000", currency: "USD" } })).toEqual({ kind: "permitted" });
    // 超过 2^53 也要正确比较（字符串比较实现）。
    expectsRefusal(
      gate({ record, money: { value: "9007199254740994", currency: "USD" } }),
      "capability_amount_out_of_bounds",
    );
  });

  it("enforces currency allow and deny lists", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "currency", allow: ["EUR"] }]) }),
      "capability_currency_not_allowed",
    );
    expectsRefusal(
      gate({ record: restricted([{ kind: "currency", deny: ["USD"] }]) }),
      "capability_currency_not_allowed",
    );
  });

  it("enforces country restrictions against the account country", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "country", allow: ["GB"] }]) }),
      "capability_country_not_allowed",
    );
    expectsRefusal(
      gate({ record: restricted([{ kind: "country", deny: ["US"] }]) }),
      "capability_country_not_allowed",
    );
  });

  it("enforces destination allow lists against the resolved provider destination", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "destination", allow: ["acct_other"] }]) }),
      "capability_destination_not_allowed",
    );
  });

  it("enforces a fee cap", () => {
    expectsRefusal(
      gate({
        record: restricted([{ kind: "feeCap", max: "1.00" }]),
        fee: { value: "1.50", currency: "USD" },
      }),
      "capability_fee_cap_exceeded",
    );
  });

  it("refuses a fee cap when the host gave no fee quote", () => {
    // 没有报价就无法证明在封顶之内 —— 缺失事实不得当作满足。
    expectsRefusal(
      gate({ record: restricted([{ kind: "feeCap", max: "1.00" }]) }, ["fee"]),
      "capability_fee_unknown",
    );
  });});

describe("comparePayswapAmount", () => {
  it("compares decimal strings without precision loss", () => {
    expect(comparePayswapAmount("10", "9")).toBe(1);
    expect(comparePayswapAmount("9", "10")).toBe(-1);
    expect(comparePayswapAmount("0009", "9")).toBe(0);
    expect(comparePayswapAmount("9007199254740993", "9007199254740992")).toBe(1);
  });

  it("compares fractional amounts by value, not by string length", () => {
    expect(comparePayswapAmount("10.00", "9.99")).toBe(1);
    expect(comparePayswapAmount("10.0", "10.00")).toBe(0);
    expect(comparePayswapAmount("0.1", "0.10")).toBe(0);
    // 0.1 + 0.2 类的 float 事故在这里不可表达：0.3 与 0.30 逐字相等。
    expect(comparePayswapAmount("0.3", "0.30")).toBe(0);
    expect(comparePayswapAmount("0.30", "0.30000000000000004")).toBe(-1);
  });

  it("orders negative amounts below zero and positives above", () => {
    expect(comparePayswapAmount("-1.00", "0")).toBe(-1);
    expect(comparePayswapAmount("-1.00", "-2.00")).toBe(1);
    expect(comparePayswapAmount("-0.00", "0")).toBe(0);
  });

  it("refuses anything that is not a canonical decimal", () => {
    expect(() => comparePayswapAmount("1e3", "0")).toThrow();
    expect(() => comparePayswapAmount("1,000", "0")).toThrow();
  });
});

describe("capability gate — unknown and unevaluable restrictions fail closed", () => {
  it("refuses a restriction kind the gate does not evaluate", () => {
    // 旧行为：default 分支 return null（= 满足）—— restricted 记录因此可能放行。
    for (const kind of ["method", "entitlement", "rate-limit", "other"] as const) {
      expectsRefusal(
        gate({ record: restricted([{ kind, allow: ["something"] }]) }),
        "capability_restriction_not_evaluated",
      );
    }
  });

  it("refuses a country restriction when the account country is unresolved", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "country", allow: ["US"] }]) }, ["accountCountry"]),
      "capability_country_unknown",
    );
  });

  it("refuses amount and currency restrictions when no amount was presented", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "amount", max: "100.00" }]) }, ["money"]),
      "capability_amount_unknown",
    );
    expectsRefusal(
      gate({ record: restricted([{ kind: "currency", allow: ["USD"] }]) }, ["money"]),
      "capability_currency_unknown",
    );
  });

  it("refuses a destination restriction with no resolved beneficiary", () => {
    expectsRefusal(
      gate(
        { record: restricted([{ kind: "destination", allow: ["acct_connected_9"] }]), beneficiaryRequired: false, beneficiary: null },
      ),
      "capability_destination_unknown",
    );
  });

  it("refuses a fee cap that declares no maximum", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "feeCap" }]) }),
      "capability_restriction_not_evaluated",
    );
  });
});

describe("capability gate — purpose and recipient kind share the eligibility engine's domains", () => {
  // 缺陷修复回归钉（契约 3.0.0；不变量 I23/I24）：资格引擎要求结算腿查询的 purpose /
  // recipientKind 有同类结构化 restriction，写能力门此前把 purpose 当「未求值」、把
  // recipientKind 读成 provider 目的地类别 —— 同一条记录无法同时满足两法。
  it("permits the restrictions a settlement leg's eligibility query requires", () => {
    const record = restricted([
      { kind: "currency", allow: ["USD"] },
      { kind: "purpose", allow: ["family_support"] },
      { kind: "recipientKind", allow: ["verified-recipient"] },
    ]);
    expect(gate({ record, purpose: "family_support" })).toEqual({ kind: "permitted" });
  });

  it("refuses a purpose the provider evidence denies or does not list", () => {
    expectsRefusal(
      gate({ record: restricted([{ kind: "purpose", allow: ["invoice_payment"] }]), purpose: "family_support" }),
      "capability_purpose_not_allowed",
    );
    expectsRefusal(
      gate({ record: restricted([{ kind: "purpose", deny: ["family_support"] }]), purpose: "family_support" }),
      "capability_purpose_not_allowed",
    );
  });

  it("refuses a purpose restriction when the host resolved no intent purpose", () => {
    // 请求没有 purpose 字段 —— host 没解析出权威目的码时不得当作满足。
    expectsRefusal(
      gate({ record: restricted([{ kind: "purpose", allow: ["family_support"] }]) }),
      "capability_purpose_unknown",
    );
  });

  it("reads recipientKind in the recipient-kind domain, not the provider destination kind", () => {
    // fixture 收款方的 destinationKind 是 connect_account；接收方类别法则值域 = verified-recipient。
    expect(
      gate({ record: restricted([{ kind: "recipientKind", allow: ["verified-recipient"] }]) }),
    ).toEqual({ kind: "permitted" });
    expectsRefusal(
      gate({ record: restricted([{ kind: "recipientKind", deny: ["verified-recipient"] }]) }),
      "capability_destination_not_allowed",
    );
  });

  it("does not evaluate a recipientKind restriction for a beneficiary the host has not verified", () => {
    expectsRefusal(
      gate({
        operation: "collections.create",
        beneficiaryRequired: false,
        beneficiary: beneficiary({ verified: false }),
        record: capabilityRecord({
          operations: [
            {
              operation: "collections.create",
              status: "enabled",
              restrictions: [{ kind: "recipientKind", allow: ["verified-recipient"] }],
            },
          ],
        }),
      }),
      "beneficiary_unverified",
    );
  });
});

function withStatus(status: "unavailable" | "pending" | "restricted"): PayswapCapabilityRecordView {
  return capabilityRecord({
    operations: [{ operation: "transfers.create", status, restrictions: [] }],
  });
}

function restricted(
  restrictions: NonNullable<PayswapCapabilityRecordView["operations"][number]["restrictions"]>,
): PayswapCapabilityRecordView {
  return capabilityRecord({
    operations: [{ operation: "transfers.create", status: "restricted", restrictions }],
  });
}
