/**
 * P8.3 law battery — provider identity (frozen identity law, 27 December 2026).
 *
 * Spec: docs/payswap/p9/provider-admission.md "Frozen identity law".
 * Law: packages/shared/src/payswap/CONTRACT.md "P8.3 —— provider 身份法则".
 *
 * What this battery pins:
 * - the three built-ins stay a closed set and are named as core identities;
 * - a namespaced id is the definition's providerId grammar and nothing else;
 * - a namespaced id is untrusted text until a signed release policy resolves it: no consumer
 *   guesses a PSP from a prefix or a name, and nothing falls back to a built-in adapter;
 * - the write adapter registry is keyed by provider id and refuses a namespaced adapter that
 *   does not carry a well-formed release bound to the same id;
 * - checkout destinations stay closed for namespaced providers until policy supplies them;
 * - stored plans written under the retired contract version are read unchanged.
 */

import { describe, expect, it } from "vitest";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PSP_PROVIDERS,
  buildPayswapCustomerActionCardPayload,
  createPayswapProviderAdapterRegistry,
  isPayswapPspProvider,
  payswapCustomerActionHostAllowed,
  payswapCustomerActionLinkAllowed,
  payswapOperationRequestSchema,
  validatePayswapCustomerNextAction,
  PayswapAdapterRegistrationError,
  type PayswapOperationRequest,
  type PayswapProviderAdapter,
} from "@zcode/shared/payswap";
// The law under test is new: a namespace import keeps RED honest (not a function, not a bad fixture).
import * as identity from "@zcode/shared/payswap";
import { createPayswapPlannedOperationStore } from "../src/payswap/execution/p8ProviderLegPort.js";

const NOW = "2026-12-27T12:00:00.000Z";
const KEY = "idem_0123456789abcdef0123456789abcdef";
const EXTENSION = "example-labs.example-pay";
/** The version this change retires, assembled from parts so a later mechanical bump cannot rewrite it. */
const RETIRED_CONTRACT_VERSION = ["5", "2", "0"].join(".");

type ProviderId = PayswapOperationRequest["provider"];

function writeRequest(provider: string): PayswapOperationRequest {
  return {
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    operation: "collections.create",
    provider: provider as ProviderId,
    environment: "sandbox",
    principal: { principalId: "principal-1", workspaceId: "ws-1" },
    account: { connectionId: "conn-1", providerAccountId: "acct_1", capabilityRevision: 1 },
    subject: {
      kind: "new_collection",
      money: { value: "25.00", currency: "USD" },
      captureMethod: "automatic",
    },
    fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
    intent: {
      intentId: "int-1",
      intentRevision: 1,
      routeId: "rt-1",
      legId: "leg-1",
      factsDigest: "f".repeat(64),
    },
    authorization: { authorizationId: "auth-1", grantId: "auth-1", grantSequence: 1 },
    approval: { approvalId: "apv-1", cardDigest: "0".repeat(64) },
    idempotency: { key: KEY, derivationVersion: 1 },
    requestedAt: NOW,
  };
}

function adapter(provider: string, overrides: Partial<PayswapProviderAdapter> = {}): PayswapProviderAdapter {
  return {
    provider: provider as PayswapProviderAdapter["provider"],
    supportedOperations: ["collections.create"],
    async submit() {
      throw new Error("the identity law must never dispatch");
    },
    async readBack() {
      throw new Error("the identity law must never dispatch");
    },
    ...overrides,
  };
}

const RELEASE = Object.freeze({
  providerId: EXTENSION,
  version: "1.0.0",
  definitionDigest: "a".repeat(64),
  policyRevision: 1,
});

function checkoutAction(provider: string) {
  return {
    kind: "provider_checkout",
    origin: "provider_response",
    provider,
    environment: "sandbox",
    url: "https://checkout.stripe.com/c/pay/cs_test_abcdefghijklmnop",
    destination: { scheme: "https", host: "checkout.stripe.com" },
    operationRef: { idempotencyKey: KEY, operationId: "stripe:collections.create:leg-1" },
    actionId: "6f1c1b1e-8f5a-4c8b-9c6f-0f6d5c4b3a21",
    instruction: "open_and_authorize",
    createdAt: NOW,
  };
}

describe("the provider identity law", () => {
  it("keeps the three built-ins a closed set and names them as core identities", () => {
    expect(PAYSWAP_PSP_PROVIDERS).toEqual(["stripe", "paypal", "paystack"]);
    expect(identity.PAYSWAP_PROVIDER_IDENTITY_KINDS).toEqual(["core", "extension"]);
    for (const provider of PAYSWAP_PSP_PROVIDERS) {
      expect(identity.parsePayswapProviderId(provider), provider).toEqual({
        kind: "core",
        providerId: provider,
      });
      expect(identity.isPayswapProviderId(provider), provider).toBe(true);
      expect(identity.isPayswapExtensionProviderId(provider), provider).toBe(false);
    }
  });

  it("accepts a namespaced id and splits it at its single dot", () => {
    expect(identity.parsePayswapProviderId(EXTENSION)).toEqual({
      kind: "extension",
      providerId: EXTENSION,
      publisher: "example-labs",
      name: "example-pay",
    });
    expect(identity.isPayswapProviderId(EXTENSION)).toBe(true);
    expect(identity.isPayswapExtensionProviderId(EXTENSION)).toBe(true);
    // The grammar is the definition's: 63 characters per segment is the limit.
    const longest = `${"ab-".repeat(20)}abc`;
    expect(identity.parsePayswapProviderId(`${longest}.${longest}`)).toMatchObject({
      kind: "extension",
      publisher: longest,
      name: longest,
    });
    expect(identity.parsePayswapProviderId("ab.cd")).toMatchObject({ kind: "extension" });
  });

  it("refuses everything that is not a provider id", () => {
    const tooLong = `${"ab-".repeat(21)}a`;
    for (const value of [
      "",
      "stripe.",
      ".stripe",
      "a.b.c",
      "a..b",
      "Example.x",
      "a.Example",
      "-a.b",
      "a.-b",
      "a.b-",
      "a.b c",
      "a .b",
      "stripe checkout",
      "a.b/c",
      "a.b:443",
      "ab",
      "a",
      "hosted--collection.x",
      "payswap.x",
      "payswap-org.x",
      "zcode.x",
      "zcode-labs.x",
      `${tooLong}.x`,
      `x.${tooLong}`,
      null,
      undefined,
      42,
      true,
      {},
      ["stripe"],
      { toString: () => "stripe" },
    ]) {
      expect(identity.parsePayswapProviderId(value), String(value)).toBeNull();
      expect(identity.isPayswapProviderId(value), String(value)).toBe(false);
    }
  });

  it("never guesses a PSP from a prefix, a name or a substring", () => {
    for (const providerId of ["stripe-labs.example-pay", "paypal.example", "paystack-org.example-pay"]) {
      expect(identity.parsePayswapProviderId(providerId), providerId).toMatchObject({ kind: "extension" });
      expect(isPayswapPspProvider(providerId), providerId).toBe(false);
    }
    expect(identity.parsePayswapProviderId("stripe-labs.example-pay")).toEqual({
      kind: "extension",
      providerId: "stripe-labs.example-pay",
      publisher: "stripe-labs",
      name: "example-pay",
    });
  });
});

describe("the write request wire under contract 6.0.0", () => {
  it("carries a namespaced provider as text and still refuses ids that are not provider ids", () => {
    const parsed = payswapOperationRequestSchema.safeParse(writeRequest(EXTENSION));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.provider).toBe(EXTENSION);

    for (const provider of ["a.b.c", "payswap-org.x", "Example.x", "not-a-provider", "", "stripe checkout"]) {
      expect(payswapOperationRequestSchema.safeParse(writeRequest(provider)).success, provider).toBe(false);
    }
    expect(payswapOperationRequestSchema.safeParse(writeRequest("stripe")).success).toBe(true);
  });

  it("moves the operation contract to 6.0.0 and refuses the retired 5.2.0", () => {
    expect(PAYSWAP_OPERATION_CONTRACT_VERSION).toBe("6.0.0");
    for (const contractVersion of [RETIRED_CONTRACT_VERSION, "6.0.1", "5.3.0"]) {
      const parsed = payswapOperationRequestSchema.safeParse({ ...writeRequest("stripe"), contractVersion });
      expect(parsed.success, contractVersion).toBe(false);
    }
  });
});

describe("the write adapter registry keyed by provider id", () => {
  it("seats a built-in adapter and a namespaced adapter side by side", () => {
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter("stripe"));
    registry.register(adapter(EXTENSION, { release: RELEASE }));

    expect(registry.resolve("stripe")?.provider).toBe("stripe");
    expect(registry.resolve(EXTENSION)?.provider).toBe(EXTENSION);
    expect(registry.supports(EXTENSION, "collections.create")).toBe(true);
    expect(registry.supports(EXTENSION, "refunds.create")).toBe(false);
    expect(registry.supports("stripe", "collections.create")).toBe(true);
  });

  it("refuses a namespaced adapter without a well-formed release bound to the same id", () => {
    const attempt = (overrides: Partial<PayswapProviderAdapter>) => {
      const registry = createPayswapProviderAdapterRegistry();
      return () => registry.register(adapter(EXTENSION, overrides));
    };
    expect(attempt({})).toThrow(PayswapAdapterRegistrationError);
    for (const release of [
      { ...RELEASE, version: "1.0" },
      { ...RELEASE, version: "01.0.0" },
      { ...RELEASE, version: "1.0.0-beta" },
      { ...RELEASE, definitionDigest: "abc" },
      { ...RELEASE, definitionDigest: "A".repeat(64) },
      { ...RELEASE, policyRevision: 0 },
      { ...RELEASE, policyRevision: 1.5 },
      { ...RELEASE, policyRevision: 2 ** 53 },
      { ...RELEASE, providerId: "other-labs.example-pay" },
      { ...RELEASE, providerId: "stripe" },
      null,
    ]) {
      expect(attempt({ release: release as PayswapProviderAdapter["release"] }), JSON.stringify(release)).toThrow(
        PayswapAdapterRegistrationError,
      );
    }
    // The release ref law itself: only the frozen shape parses.
    expect(identity.parsePayswapExtensionReleaseRef(RELEASE)).toEqual(RELEASE);
    expect(identity.parsePayswapExtensionReleaseRef({ ...RELEASE, providerId: "stripe" })).toBeNull();
  });

  it("refuses a built-in adapter that carries a release and an adapter under an id that is no provider id", () => {
    const registry = createPayswapProviderAdapterRegistry();
    expect(() => registry.register(adapter("stripe", { release: RELEASE }))).toThrow(
      PayswapAdapterRegistrationError,
    );
    for (const provider of ["a.b.c", "not-a-provider", ""]) {
      expect(() => registry.register(adapter(provider)), provider).toThrow(PayswapAdapterRegistrationError);
    }
  });

  it("carries an installation barrier only for an installed adapter, and only well-formed", () => {
    const attempt = (overrides: Partial<PayswapProviderAdapter>) => {
      const registry = createPayswapProviderAdapterRegistry();
      return () => registry.register(adapter(EXTENSION, overrides));
    };
    // Before any removal or revocation there is no installation barrier to carry.
    expect(attempt({ release: RELEASE })()).toBeUndefined();
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter(EXTENSION, { release: RELEASE, consentBarrier: 7 }));
    expect(registry.resolve(EXTENSION)?.consentBarrier).toBe(7);
    for (const consentBarrier of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, "7", null]) {
      expect(
        attempt({ release: RELEASE, consentBarrier: consentBarrier as number }),
        JSON.stringify(consentBarrier),
      ).toThrow(PayswapAdapterRegistrationError);
    }
    // A built-in adapter is never removed and installed again: it has no installation barrier.
    expect(() => registry.register(adapter("stripe", { consentBarrier: 7 }))).toThrow(
      PayswapAdapterRegistrationError,
    );
  });

  it("keeps one adapter per provider id across both kinds", () => {
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter("stripe"));
    registry.register(adapter(EXTENSION, { release: RELEASE }));
    expect(() => registry.register(adapter("stripe"))).toThrow(PayswapAdapterRegistrationError);
    expect(() => registry.register(adapter(EXTENSION, { release: RELEASE }))).toThrow(
      PayswapAdapterRegistrationError,
    );
    expect(registry.resolve(EXTENSION)).not.toBeNull();
  });

  it("never falls back to a built-in adapter for an unresolved namespaced id", () => {
    const registry = createPayswapProviderAdapterRegistry();
    registry.register(adapter("stripe"));
    for (const provider of [EXTENSION, "stripe-labs.example-pay", "stripe.example", "strip", "stripe "]) {
      expect(registry.resolve(provider as ProviderId), provider).toBeNull();
      expect(registry.supports(provider as ProviderId, "collections.create"), provider).toBe(false);
    }
  });
});

describe("checkout destinations stay closed for namespaced providers", () => {
  it("has no official checkout host for a namespaced id, not even a built-in's", () => {
    expect(payswapCustomerActionHostAllowed(EXTENSION, "sandbox", "checkout.stripe.com")).toBe(false);
    expect(payswapCustomerActionHostAllowed("stripe", "sandbox", "checkout.stripe.com")).toBe(true);
    expect(payswapCustomerActionHostAllowed("paypal", "sandbox", "www.sandbox.paypal.com")).toBe(true);
  });

  it("refuses a namespaced checkout action at the destination gate", () => {
    const result = validatePayswapCustomerNextAction(checkoutAction(EXTENSION), {
      provider: EXTENSION as ProviderId,
      environment: "sandbox",
      idempotencyKey: KEY,
    });
    expect(result).toEqual({
      ok: false,
      code: "customer_action_destination_refused",
      message: expect.stringContaining("allowlist"),
    });
    // The same record under a built-in id passes the whole gate.
    expect(validatePayswapCustomerNextAction(checkoutAction("stripe"), { provider: "stripe", environment: "sandbox", idempotencyKey: KEY })).toMatchObject({ ok: true });
  });

  it("still allows built-in checkout links and refuses to project a namespaced card", () => {
    expect(payswapCustomerActionLinkAllowed("https://checkout.stripe.com/c/pay/cs_test_abc")).toBe(true);
    const action = checkoutAction(EXTENSION);
    const card = buildPayswapCustomerActionCardPayload({
      action: {
        kind: action.kind,
        provider: action.provider,
        environment: action.environment,
        url: action.url,
        destination: action.destination,
        operationRef: action.operationRef,
        actionId: action.actionId,
        createdAt: action.createdAt,
      },
      status: "awaiting_payment",
      amount: { value: "25.00", currency: "USD" },
    });
    expect(card).toEqual({ ok: false, code: "customer_action_url_not_allowed" });
  });
});

describe("historical bytes", () => {
  it("reads a plan stored under the retired contract version unchanged", () => {
    const store = createPayswapPlannedOperationStore();
    // A submission as the authority derived it before the version moved: nothing rewrites it on read.
    const legacy = {
      contractVersion: RETIRED_CONTRACT_VERSION,
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      idempotencyKey: KEY,
      attempt: 1,
      connectedAccountId: "conn-1",
      providerAccountId: "acct_1",
      principalId: "principal-1",
      workspaceId: "ws-1",
      legId: "leg-1",
      operationId: "stripe:collections.create:leg-1",
      authorizationId: "auth-1",
      route: { intentId: "int-1", intentRevision: 1, routeId: "rt-1", legId: "leg-1" },
      amount: { value: "25.00", currency: "USD" },
      beneficiary: null,
      object: null,
      captureMethod: "automatic",
    };
    store.put(legacy as never);
    expect(store.lookup(KEY)).toEqual(legacy);
  });
});
