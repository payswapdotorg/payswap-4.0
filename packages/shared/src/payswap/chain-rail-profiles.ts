/**
 * PaySwap P8 — Reviewed blockchain rail profiles (Catalogue v2, gated behind opt-in).
 *
 * Keeps PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION = 1 and the 4 PSP profiles completely
 * unchanged for existing Stripe/Paystack/PayPal paths. Blockchain rail adapters opt into
 * catalogue version 2 and select from these three reviewed host profiles.
 */

import type { PayswapCanonicalObjectKind, PayswapOperationId } from "./operation-ids.js";
import type { PayswapProviderDefinition } from "./provider-definition.js";
import {
  checkPayswapDefinitionProfiles,
  resolvePayswapProviderProfile,
  type PayswapProfileIssue,
  type PayswapProviderProfile,
  type PayswapProviderProfileId,
} from "./provider-profiles.js";

export interface PayswapChainRailProfileField {
  readonly name: string;
  readonly kind: "string" | "integer" | "currency" | "status" | "httpsUrl" | "timestamp";
  readonly mandatory?: true;
  readonly material?: true;
}

export interface PayswapChainRailProfileExample {
  readonly inputs: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, string>>;
}

export const PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION = 2 as const;

export const PAYSWAP_CHAIN_RAIL_PROFILE_IDS = [
  "chain-transfer-lookup-v1",
  "chain-payment-request-v1",
  "chain-return-transfer-v1",
] as const;
export type PayswapChainRailProfileId = (typeof PAYSWAP_CHAIN_RAIL_PROFILE_IDS)[number];

export interface PayswapChainRailOperationProfile {
  readonly id: PayswapChainRailProfileId;
  readonly operation: PayswapOperationId;
  readonly objectKind: PayswapCanonicalObjectKind;
  readonly inputs: readonly PayswapChainRailProfileField[];
  readonly outputs: readonly PayswapChainRailProfileField[];
  readonly example: PayswapChainRailProfileExample;
}

export const PAYSWAP_CHAIN_PAYMENT_LOOKUP = Object.freeze({
  operation: "payment_objects.read" as const,
  profile: "chain-transfer-lookup-v1" as const,
});

export const PAYSWAP_CHAIN_RAIL_PROFILES: readonly PayswapChainRailOperationProfile[] = Object.freeze([
  Object.freeze({
    id: "chain-transfer-lookup-v1",
    operation: "payment_objects.read",
    objectKind: "charge",
    inputs: Object.freeze([
      Object.freeze({ name: "paymentReference", kind: "string", material: true }),
    ]),
    outputs: Object.freeze([
      Object.freeze({ name: "reference", kind: "string", mandatory: true }),
      Object.freeze({ name: "status", kind: "status", mandatory: true }),
      Object.freeze({ name: "amountMinor", kind: "integer" }),
      Object.freeze({ name: "currency", kind: "currency" }),
      Object.freeze({ name: "settledAt", kind: "timestamp" }),
    ]),
    example: Object.freeze({
      inputs: Object.freeze({ paymentReference: "chain_req_example_001" }),
      outputs: Object.freeze({
        reference: "chain_req_example_001",
        status: "settled",
        amountMinor: "2500",
        currency: "USD",
        settledAt: "2027-01-15T12:00:00.000Z",
      }),
    }),
  }),
  Object.freeze({
    id: "chain-payment-request-v1",
    operation: "collections.create",
    objectKind: "collection",
    inputs: Object.freeze([
      Object.freeze({ name: "amountMinor", kind: "integer", material: true }),
      Object.freeze({ name: "currency", kind: "currency", material: true }),
    ]),
    outputs: Object.freeze([
      Object.freeze({ name: "reference", kind: "string", mandatory: true }),
      Object.freeze({ name: "status", kind: "status", mandatory: true }),
      Object.freeze({ name: "checkoutActionUrl", kind: "httpsUrl" }),
      Object.freeze({ name: "expiresAt", kind: "timestamp" }),
    ]),
    example: Object.freeze({
      inputs: Object.freeze({ amountMinor: "2500", currency: "USD" }),
      outputs: Object.freeze({
        reference: "chain_req_example_001",
        status: "pending",
        checkoutActionUrl: "https://example.invalid/pay/chain_req_example_001",
        expiresAt: "2027-01-15T12:30:00.000Z",
      }),
    }),
  }),
  Object.freeze({
    id: "chain-return-transfer-v1",
    operation: "refunds.create",
    objectKind: "refund",
    inputs: Object.freeze([
      Object.freeze({ name: "paymentReference", kind: "string", material: true }),
      Object.freeze({ name: "amountMinor", kind: "integer", material: true }),
      Object.freeze({ name: "currency", kind: "currency", material: true }),
    ]),
    outputs: Object.freeze([
      Object.freeze({ name: "reference", kind: "string", mandatory: true }),
      Object.freeze({ name: "status", kind: "status", mandatory: true }),
      Object.freeze({ name: "amountMinor", kind: "integer" }),
      Object.freeze({ name: "currency", kind: "currency" }),
      Object.freeze({ name: "settledAt", kind: "timestamp" }),
    ]),
    example: Object.freeze({
      inputs: Object.freeze({
        paymentReference: "chain_req_example_001",
        amountMinor: "500",
        currency: "USD",
      }),
      outputs: Object.freeze({
        reference: "chain_ret_example_001",
        status: "settled",
        amountMinor: "500",
        currency: "USD",
        settledAt: "2027-01-15T12:05:00.000Z",
      }),
    }),
  }),
]);

const CHAIN_BY_ID: ReadonlyMap<string, PayswapChainRailOperationProfile> = new Map(
  PAYSWAP_CHAIN_RAIL_PROFILES.map((profile) => [profile.id, profile]),
);

export function isPayswapChainRailProfileId(id: string): id is PayswapChainRailProfileId {
  return CHAIN_BY_ID.has(id);
}

export function resolvePayswapChainRailProfile(
  id: string,
): PayswapChainRailOperationProfile | null {
  return CHAIN_BY_ID.get(id) ?? null;
}

export type PayswapAnyProviderProfileId = PayswapProviderProfileId | PayswapChainRailProfileId;
export type PayswapResolvedProfile = PayswapProviderProfile | PayswapChainRailOperationProfile;

export interface PayswapResolvedProfileRequest {
  readonly operation: PayswapOperationId;
  readonly environment: "sandbox";
  readonly profile: PayswapResolvedProfile;
  readonly inputFields: readonly string[];
  readonly outputFields: readonly string[];
}

export type PayswapResolvedProfileCompatibility =
  | { readonly kind: "compatible"; readonly requests: readonly PayswapResolvedProfileRequest[] }
  | { readonly kind: "incompatible"; readonly issues: readonly PayswapProfileIssue[] };

export function resolvePayswapAnyProviderProfile(
  profileId: unknown,
  options?: { readonly includeChainRail?: boolean },
): PayswapResolvedProfile | null {
  if (typeof profileId !== "string") return null;
  const base = resolvePayswapProviderProfile(profileId);
  if (base !== null) return base;
  return options?.includeChainRail === true ? resolvePayswapChainRailProfile(profileId) : null;
}

export function checkPayswapDefinitionProfilesWithChainRail(
  definition: PayswapProviderDefinition,
  options?: { readonly includeChainRail?: boolean },
): PayswapResolvedProfileCompatibility {
  if (options?.includeChainRail !== true) {
    return checkPayswapDefinitionProfiles(definition);
  }
  const issues: PayswapProfileIssue[] = [];
  const requests: PayswapResolvedProfileRequest[] = [];
  const add = (code: PayswapProfileIssue["code"], path: string, detail: string) => {
    if (issues.length < 32) issues.push({ code, path, detail });
  };
  definition.requestedOperations.forEach((request, index) => {
    const path = `requestedOperations[${index}]`;
    const profile = resolvePayswapAnyProviderProfile(request.profile, { includeChainRail: true });
    if (profile === null) {
      add("profile_unknown", `${path}.profile`, `no reviewed profile is named ${request.profile}`);
      return;
    }
    if (profile.operation !== request.operation) {
      add("profile_operation_mismatch", `${path}.operation`, `profile ${profile.id} serves ${profile.operation}, not ${request.operation}`);
      return;
    }
    const sides = [
      ["inputFields", request.inputFields, profile.inputs],
      ["outputFields", request.outputFields, profile.outputs],
    ] as const;
    for (const [side, listed, allowed] of sides) {
      listed.forEach((name, fieldIndex) => {
        if (!allowed.some((candidate) => candidate.name === name)) {
          add("profile_field_unknown", `${path}.${side}[${fieldIndex}]`, `${name} is not a field of profile ${profile.id}`);
        }
      });
    }
    for (const output of profile.outputs) {
      if (output.mandatory === true && !request.outputFields.includes(output.name)) {
        add("profile_field_mandatory", `${path}.outputFields`, `${output.name} is mandatory for profile ${profile.id}`);
      }
    }
    requests.push(
      Object.freeze({
        operation: request.operation,
        environment: "sandbox",
        profile,
        inputFields: Object.freeze(
          profile.inputs
            .filter((candidate) => candidate.material === true || request.inputFields.includes(candidate.name))
            .map((candidate) => candidate.name),
        ),
        outputFields: Object.freeze(
          profile.outputs
            .filter((candidate) => request.outputFields.includes(candidate.name))
            .map((candidate) => candidate.name),
        ),
      }),
    );
  });
  if (issues.length > 0) return { kind: "incompatible", issues: Object.freeze(issues) };
  return { kind: "compatible", requests: Object.freeze(requests) };
}
