/**
 * PaySwap P8 — Canonical host catalogue bindings for blockchain rail sandbox adapters.
 *
 * Kept separate from PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS so existing desktop
 * Stripe/PayPal/Paystack wiring is untouched until blockchain rails are enabled.
 * No private keys, no seed phrases, and no simulated transports ever ship here.
 */

import { createHash } from "node:crypto";
import type {
  PayswapAdapterBindingV2,
  PayswapAdapterDestination,
  PayswapExtensionProviderId,
} from "@zcode/shared/payswap";

export const PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID =
  "example-chain.base-sepolia-usdc" as PayswapExtensionProviderId;
export const PAYSWAP_BASE_SEPOLIA_USDC_SERVICE = "Base Sepolia USDC (Custodial Sandbox)";
export const PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID = "eip155:84532";
export const PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const PAYSWAP_BASE_SEPOLIA_USDC_ASSET =
  "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export const PAYSWAP_BASE_SEPOLIA_USDC_BINDING: PayswapAdapterBindingV2 = Object.freeze({
  schemaVersion: 2,
  providerId: PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID,
  rail: Object.freeze({
    family: "evm",
    chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
    asset: PAYSWAP_BASE_SEPOLIA_USDC_ASSET,
    assetSymbol: "USDC",
    assetDecimals: 6,
    accountingCurrency: "USD",
    accountingMinorUnitExponent: 2,
    custody: "custodial-provider-api",
    custodyProvider: "circle-wallets-developer-controlled",
    merchantIdentity: "signed-message-proof-of-control",
    collection: Object.freeze({
      addressMode: "unique-deposit-address-per-request",
      requestFormat: "eip681",
      expiresAfterSeconds: 1800,
    }),
    finality: Object.freeze({
      rule: "confirmations",
      minConfirmations: 12,
      reorgPolicy: "revert-to-pending-and-recheck",
    }),
    refund: Object.freeze({
      destination: "original-payer-address",
      allowDestinationOverride: false,
      feeAsset: "ETH",
      maxFeeBaseUnits: "200000000000000",
    }),
    infrastructure: Object.freeze(["api.circle.com", "sepolia.base.org"]),
  }),
});

export const PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES: Uint8Array = new TextEncoder().encode(
  JSON.stringify(PAYSWAP_BASE_SEPOLIA_USDC_BINDING),
);

export const PAYSWAP_BASE_SEPOLIA_USDC_BINDING_DIGEST: string = sha256Hex(
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES,
);

export const PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS: readonly PayswapAdapterDestination[] =
  Object.freeze([
    Object.freeze({
      providerId: PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID,
      bindingDigest: PAYSWAP_BASE_SEPOLIA_USDC_BINDING_DIGEST,
      service: PAYSWAP_BASE_SEPOLIA_USDC_SERVICE,
      destinations: Object.freeze([
        "Circle Custodial Sandbox API (api.circle.com)",
        "Base Sepolia RPC (sepolia.base.org)",
      ]),
      domains: Object.freeze(["api.circle.com", "sepolia.base.org"]),
      simulated: false,
    }),
  ]);
