// P8 wave J（集成冻结 —— TL handoff 2026-12-12 §4 FIX-1）：provider 产生的客户下一步
// 动作契约的法则电池。契约本体 = `@zcode/shared/payswap` 的 customer-next-action 模块
// （单一事实源）；本电池钉它的闭集、允许表、无凭据面与操作绑定法则。
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CUSTOMER_NEXT_ACTION_KINDS,
  payswapCustomerActionHostAllowed,
  payswapCustomerNextActionSchema,
  validatePayswapCustomerNextAction,
  type PayswapCustomerNextAction,
} from "@zcode/shared/payswap";

const EXPECTED = {
  provider: "stripe",
  environment: "sandbox",
  idempotencyKey: "payswape2e000000000000000000000000000000000000000000000000000001",
} as const;

/** 合法动作的基座（引用全为 host 铸造事实的占位）。 */
function action(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    kind: "provider_checkout",
    origin: "provider_response",
    provider: "stripe",
    environment: "sandbox",
    url: "https://checkout.stripe.com/c/pay/cs_test_abc123",
    destination: { scheme: "https", host: "checkout.stripe.com" },
    operationRef: {
      idempotencyKey: EXPECTED.idempotencyKey,
      operationId: "stripe:collections.create:leg_1",
    },
    actionId: "01926f1a-7c3b-7e21-8a9b-4c1d2e3f4a5b",
    instruction: "open_and_authorize",
    createdAt: "2026-12-12T12:00:00.000Z",
    ...overrides,
  };
}

describe("payswap customer next action — closed contract (wave J freeze, FIX-1)", () => {
  it("accepts a provider-originated checkout action that satisfies every law", () => {
    const validated = validatePayswapCustomerNextAction(action(), EXPECTED);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.action.destination).toEqual({ scheme: "https", host: "checkout.stripe.com" });
  });

  it("the kind set is the closed one-provider-checkout arm", () => {
    expect([...PAYSWAP_CUSTOMER_NEXT_ACTION_KINDS]).toEqual(["provider_checkout"]);
    expect(
      payswapCustomerNextActionSchema.safeParse(action({ kind: "open_url" })).success,
    ).toBe(false);
  });

  it("origin is the provider_response literal — a model-supplied action has no path through the gate", () => {
    expect(
      payswapCustomerNextActionSchema.safeParse(action({ origin: "model" })).success,
    ).toBe(false);
    const validated = validatePayswapCustomerNextAction(action({ origin: "model" }), EXPECTED);
    expect(validated).toMatchObject({ ok: false, code: "customer_action_invalid" });
  });

  it("the record refuses extra keys — continuation tokens and raw provider payloads never ride the wire", () => {
    expect(
      payswapCustomerNextActionSchema.safeParse(action({ continuationToken: "secret" })).success,
    ).toBe(false);
    expect(
      payswapCustomerNextActionSchema.safeParse(action({ providerResponse: { raw: true } })).success,
    ).toBe(false);
  });

  it("refuses non-https, userinfo, non-default ports and unparseable urls", () => {
    const cases: readonly { url: string; host: string; code: string }[] = [
      { url: "http://checkout.stripe.com/c/pay/cs_test_abc123", host: "checkout.stripe.com", code: "customer_action_destination_refused" },
      { url: "https://user@checkout.stripe.com/c/pay", host: "checkout.stripe.com", code: "customer_action_destination_refused" },
      { url: "https://checkout.stripe.com:8443/c/pay", host: "checkout.stripe.com", code: "customer_action_destination_refused" },
      { url: "not a url at all", host: "checkout.stripe.com", code: "customer_action_invalid" },
    ];
    for (const testCase of cases) {
      const validated = validatePayswapCustomerNextAction(
        action({ url: testCase.url, destination: { scheme: "https", host: testCase.host } }),
        EXPECTED,
      );
      expect(validated.ok, testCase.url).toBe(false);
      if (validated.ok) continue;
      expect(validated.code, testCase.url).toBe(testCase.code);
    }
  });

  it("the destination projection must match the url host exactly", () => {
    const validated = validatePayswapCustomerNextAction(
      action({ destination: { scheme: "https", host: "evil.example.com" } }),
      EXPECTED,
    );
    expect(validated).toMatchObject({ ok: false, code: "customer_action_destination_refused" });
  });

  it("the host allowlist is exact per provider and environment — no subdomains, no cross-environment hosts", () => {
    expect(payswapCustomerActionHostAllowed("stripe", "sandbox", "checkout.stripe.com")).toBe(true);
    expect(payswapCustomerActionHostAllowed("stripe", "live", "checkout.stripe.com")).toBe(true);
    expect(payswapCustomerActionHostAllowed("paystack", "sandbox", "checkout.paystack.com")).toBe(true);
    expect(payswapCustomerActionHostAllowed("paypal", "sandbox", "www.sandbox.paypal.com")).toBe(true);
    expect(payswapCustomerActionHostAllowed("paypal", "live", "www.paypal.com")).toBe(true);

    expect(payswapCustomerActionHostAllowed("stripe", "sandbox", "mail.checkout.stripe.com")).toBe(false);
    expect(payswapCustomerActionHostAllowed("paystack", "sandbox", "checkout.stripe.com")).toBe(false);
    // PayPal 环境错位：sandbox host 不允许出现在 live，反之亦然。
    expect(payswapCustomerActionHostAllowed("paypal", "live", "www.sandbox.paypal.com")).toBe(false);
    expect(payswapCustomerActionHostAllowed("paypal", "sandbox", "www.paypal.com")).toBe(false);
  });

  it("a paypal sandbox action validates only against the sandbox host", () => {
    const expected = { provider: "paypal", environment: "sandbox", idempotencyKey: EXPECTED.idempotencyKey } as const;
    const good = validatePayswapCustomerNextAction(
      action({
        provider: "paypal",
        url: "https://www.sandbox.paypal.com/checkoutnow?token=ABC123",
        destination: { scheme: "https", host: "www.sandbox.paypal.com" },
      }),
      expected,
    );
    expect(good.ok).toBe(true);
    const crossed = validatePayswapCustomerNextAction(
      action({
        provider: "paypal",
        url: "https://www.paypal.com/checkoutnow?token=ABC123",
        destination: { scheme: "https", host: "www.paypal.com" },
      }),
      expected,
    );
    expect(crossed).toMatchObject({ ok: false, code: "customer_action_destination_refused" });
  });

  it("an action bound to another operation (or provider/environment) is refused, never partially adopted", () => {
    const otherKey = "payswape2e000000000000000000000000000000000000000000000000000002";
    expect(
      validatePayswapCustomerNextAction(
        action({ operationRef: { idempotencyKey: otherKey, operationId: "stripe:collections.create:leg_1" } }),
        EXPECTED,
      ),
    ).toMatchObject({ ok: false, code: "customer_action_operation_mismatch" });
    expect(
      validatePayswapCustomerNextAction(action({ provider: "paystack" }), EXPECTED),
    ).toMatchObject({ ok: false, code: "customer_action_operation_mismatch" });
    expect(
      validatePayswapCustomerNextAction(action({ environment: "live", url: "https://checkout.stripe.com/x", destination: { scheme: "https", host: "checkout.stripe.com" } }), EXPECTED),
    ).toMatchObject({ ok: false, code: "customer_action_operation_mismatch" });
  });

  it("expiresAt is optional but must be an ISO instant when present", () => {
    expect(
      payswapCustomerNextActionSchema.safeParse(action({ expiresAt: "2026-12-12T13:00:00.000Z" })).success,
    ).toBe(true);
    expect(payswapCustomerNextActionSchema.safeParse(action({ expiresAt: "soon" })).success).toBe(false);
  });

  it("the validated record is the wire shape — no secret-bearing field exists anywhere in it", () => {
    const validated = validatePayswapCustomerNextAction(action(), EXPECTED);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const wire: PayswapCustomerNextAction = validated.action;
    expect(Object.keys(wire).sort()).toEqual(
      ["actionId", "createdAt", "destination", "environment", "instruction", "kind", "operationRef", "origin", "provider", "url"].sort(),
    );
    expect("expiresAt" in wire).toBe(false);
    expect("continuationToken" in wire).toBe(false);
  });
});
