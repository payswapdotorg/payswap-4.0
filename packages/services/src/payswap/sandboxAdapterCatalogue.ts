/**
 * PaySwap P8 — canonical host adapter-creator catalogue bindings for real sandbox
 * providers (PayPal Sandbox and Paystack Sandbox).
 *
 * Law: packages/desktop/src/main/payswap/CONTRACT.md ("Installed adapters in the account
 * runtime"). Every entry here has `simulated: false` and pins the exact official sandbox
 * host domain. No test signer keys and no simulated transports ever ship here.
 */

import { createHash } from "node:crypto";
import type { PayswapAdapterDestination } from "@zcode/shared/payswap";

export const PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID = "paypal-sandbox.paypal";
export const PAYSWAP_PAYPAL_SANDBOX_SERVICE = "PayPal Sandbox";
export const PAYSWAP_PAYPAL_SANDBOX_API_BASE = "https://api-m.sandbox.paypal.com";

export const PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID = "paystack-sandbox.paystack";
export const PAYSWAP_PAYSTACK_SANDBOX_SERVICE = "Paystack Sandbox";
export const PAYSWAP_PAYSTACK_SANDBOX_API_BASE = "https://api.paystack.co";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export const PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES: Uint8Array = new TextEncoder().encode(
  JSON.stringify({ schemaVersion: 1, providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID }),
);
export const PAYSWAP_PAYPAL_SANDBOX_BINDING_DIGEST: string = sha256Hex(
  PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
);

export const PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES: Uint8Array = new TextEncoder().encode(
  JSON.stringify({ schemaVersion: 1, providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID }),
);
export const PAYSWAP_PAYSTACK_SANDBOX_BINDING_DIGEST: string = sha256Hex(
  PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
);

/**
 * Shipped host catalogue entries for real sandbox providers.
 * Both entries are non-simulated (`simulated: false`) and pin their official sandbox domains.
 */
export const PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS: readonly PayswapAdapterDestination[] =
  Object.freeze([
    Object.freeze({
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      bindingDigest: PAYSWAP_PAYPAL_SANDBOX_BINDING_DIGEST,
      service: PAYSWAP_PAYPAL_SANDBOX_SERVICE,
      destinations: Object.freeze(["PayPal Sandbox API (api-m.sandbox.paypal.com)"]),
      domains: Object.freeze(["api-m.sandbox.paypal.com"]),
      simulated: false,
    }),
    Object.freeze({
      providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
      bindingDigest: PAYSWAP_PAYSTACK_SANDBOX_BINDING_DIGEST,
      service: PAYSWAP_PAYSTACK_SANDBOX_SERVICE,
      destinations: Object.freeze(["Paystack Test API (api.paystack.co)"]),
      domains: Object.freeze(["api.paystack.co"]),
      simulated: false,
    }),
  ]);
