import { describe, expect, it } from "vitest";
import * as shared from "@zcode/shared/payswap";
import {
  planPayswapWrite,
  type PayswapWritePlan,
  type PayswapWritePlanningInput,
} from "@zcode/shared/payswap";
import {
  ACCOUNT,
  PRINCIPAL,
  adapterRegistry,
  baseRequest,
  beneficiary,
  capabilityRecord,
  deriveIdempotencyKeyFor,
  disclosureDigestFor,
  hostContext,
  planningInput,
  requestWith,
} from "./payswap-operation-support.js";

function plan(overrides: Partial<PayswapWritePlanningInput> = {}): PayswapWritePlan {
  return planPayswapWrite(planningInput(overrides));
}

function expectsRefusal(result: PayswapWritePlan, code: string, stage?: string): void {
  expect(result.kind).toBe("refused");
  if (result.kind !== "refused") return;
  expect(result.code).toBe(code);
  if (stage !== undefined) expect(result.stage).toBe(stage);
}

describe("write planning — one path, no executor", () => {
  it("does not export an executor (P7 owns dispatch and grant consumption)", () => {
    // 回归钉：谁再把第二个执行器加进 shared，这里立刻红。
    expect((shared as Record<string, unknown>)["createPayswapOperationAuthority"]).toBeUndefined();
    expect((shared as Record<string, unknown>)["PayswapOperationAuthority"]).toBeUndefined();
  });

  it("plans a valid transfer into a provider-neutral submission", () => {
    const result = plan();
    expect(result.kind).toBe("planned");
    if (result.kind !== "planned") return;
    expect(result.submission).toMatchObject({
      operation: "transfers.create",
      provider: "stripe",
      environment: "sandbox",
      idempotencyKey: baseRequest().idempotency.key,
      attempt: 1,
      connectedAccountId: ACCOUNT.connectionId,
      principalId: PRINCIPAL.principalId,
      amount: { value: "50.00", currency: "USD" },
      beneficiary: { beneficiaryId: "ben_1", revision: 2, providerDestinationId: "acct_connected_9" },
    });
  });

  it("derives the submission environment from the host, not the request", () => {
    // 请求说 sandbox、host 说 live → 拒绝（不是「以请求为准」）。
    expectsRefusal(
      plan({ host: hostContext({ environment: "live" }) }),
      "environment_mismatch",
      "environment",
    );
  });

  it("refuses a live host connection at the capability gate even when the request agrees", () => {
    expectsRefusal(
      plan({
        request: requestWith((request) => ({ ...request, environment: "live" })),
        host: hostContext({ environment: "live" }),
      }),
      "environment_live_gate_closed",
      "capability",
    );
  });
});

describe("write planning — host facts are authoritative", () => {
  it("refuses a principal the host did not resolve", () => {
    expectsRefusal(
      plan({
        request: requestWith((request) => ({
          ...request,
          principal: { principalId: "prn_other", workspaceId: PRINCIPAL.workspaceId },
        })),
      }),
      "principal_mismatch",
      "identity",
    );
  });

  it("refuses an account the host did not resolve", () => {
    expectsRefusal(
      plan({
        request: requestWith((request) => ({
          ...request,
          account: { ...request.account, providerAccountId: "acct_other" },
        })),
      }),
      "account_mismatch",
      "identity",
    );
  });

  it("passes capability refusals through with their typed code", () => {
    expectsRefusal(
      plan({
        host: hostContext({
          capability: capabilityRecord({
            operations: [{ operation: "transfers.create", status: "unavailable", restrictions: [] }],
          }),
        }),
      }),
      "capability_operation_unavailable",
      "capability",
    );
  });

  it("feeds the host fee quote into the fee cap (not a model-supplied fee)", () => {
    expectsRefusal(
      plan({
        host: hostContext({
          capability: capabilityRecord({
            operations: [
              { operation: "transfers.create", status: "restricted", restrictions: [{ kind: "feeCap", max: "1.00" }] },
            ],
          }),
          fee: { value: "1.50", currency: "USD" },
        }),
      }),
      "capability_fee_cap_exceeded",
      "capability",
    );
  });

  it("refuses an outbound operation whose beneficiary is unverified or stale", () => {
    expectsRefusal(
      plan({ host: hostContext({ beneficiary: beneficiary({ verified: false }) }) }),
      "beneficiary_unverified",
      "capability",
    );
  });

  it("feeds the host-resolved intent purpose into purpose restrictions (the request has none)", () => {
    // 契约 3.0.0 / I24：purpose 的值只来自 host —— 资格引擎要求结算腿查询的该维度有证据。
    const entry = {
      operation: "transfers.create",
      status: "enabled" as const,
      restrictions: [{ kind: "purpose" as const, allow: ["family_support"] }],
    };
    expect(
      plan({
        host: hostContext({ capability: capabilityRecord({ operations: [entry] }), purpose: "family_support" }),
      }).kind,
    ).toBe("planned");
    expectsRefusal(
      plan({
        host: hostContext({ capability: capabilityRecord({ operations: [entry] }), purpose: "invoice_payment" }),
      }),
      "capability_purpose_not_allowed",
      "capability",
    );
    expectsRefusal(
      plan({ host: hostContext({ capability: capabilityRecord({ operations: [entry] }) }) }),
      "capability_purpose_unknown",
      "capability",
    );
  });

  it("gives the request no way to state a purpose", () => {
    // I24：请求契约里不存在该键 —— 模型无法用请求影响 purpose 裁决。
    const raw = baseRequest() as unknown as Record<string, unknown>;
    expect("purpose" in raw).toBe(false);
    expect(() =>
      shared.payswapOperationRequestSchema.parse({ ...raw, purpose: "family_support" }),
    ).toThrow();
  });
});

describe("write planning — approval binding", () => {
  it("refuses a changed amount because the approved disclosure digest no longer matches", () => {
    const result = plan({
      request: requestWith((request) => ({
        ...request,
        subject: { ...request.subject, money: { value: "9000.00", currency: "USD" } } as typeof request.subject,
      })),
    });
    expectsRefusal(result, "approval_digest_mismatch", "approval");
  });

  it("refuses a changed fee because the digest covers the fee too", () => {
    const digest = disclosureDigestFor("50.00", "USD", "1.50");
    const result = plan({
      request: requestWith((request) => ({
        ...request,
        approval: { approvalId: "apv_1", cardDigest: digest },
      })),
      // host 报出的费用变了 → 重算 digest 不同 → 旧审批不可复用。
      host: hostContext({ fee: { value: "9.99", currency: "USD" }, approval: { kind: "approved" } }),
    });
    expectsRefusal(result, "approval_digest_mismatch", "approval");
  });

  it("maps every approval verdict to its refusal code", () => {
    for (const [verdict, code] of [
      [{ kind: "missing" }, "approval_missing"],
      [{ kind: "denied" }, "approval_denied"],
      [{ kind: "expired" }, "approval_expired"],
      [{ kind: "digest_mismatch" }, "approval_digest_mismatch"],
    ] as const) {
      expectsRefusal(plan({ host: hostContext({ approval: verdict }) }), code, "approval");
    }
  });
});

describe("write planning — idempotency and adapters", () => {
  it("refuses a key that the host cannot derive from the authorization tuple", () => {
    expectsRefusal(
      plan({
        request: requestWith((request) => ({
          ...request,
          idempotency: { key: "idem_0123456789abcdef0123456789abcdef", derivationVersion: 1 },
        })),
      }),
      "idempotency_key_not_derived",
      "idempotency",
    );
  });

  it("refuses a key derived from a different grant sequence", () => {
    const otherKey = deriveIdempotencyKeyFor({
      provider: "stripe",
      operation: "transfers.create",
      intent: baseRequest().intent,
      grantId: "grant_1",
      grantSequence: 8,
      derivationVersion: 1,
    });
    expectsRefusal(
      plan({
        request: requestWith((request) => ({
          ...request,
          idempotency: { key: otherKey, derivationVersion: 1 },
        })),
      }),
      "idempotency_key_not_derived",
      "idempotency",
    );
  });

  it("refuses when no adapter is registered for the provider", () => {
    expectsRefusal(
      plan({ adapters: adapterRegistry({ provider: "paypal", supported: ["transfers.create"] }) }),
      "adapter_missing",
      "adapter",
    );
  });

  it("refuses an operation the adapter does not declare", () => {
    expectsRefusal(
      plan({ adapters: adapterRegistry({ supported: ["collections.create"] }) }),
      "adapter_operation_not_supported",
      "adapter",
    );
  });

  it("does not let a caller mutate a registered adapter's operation set", () => {
    const declared: shared.PayswapOperationId[] = ["transfers.create"];
    const registry = adapterRegistry({ supported: declared });
    declared.push("payouts.create");
    expect(registry.supports("stripe", "payouts.create")).toBe(false);
  });
});
