/**
 * PaySwap P8 — Reviewed smart-contract adapter profiles (Catalogue v3, gated behind opt-in).
 *
 * Keeps Catalogue v1 (PSP) and Catalogue v2 (chain-rail) completely unchanged.
 * Smart-contract adapters opt into Catalogue v3 and map onto PaySwap's closed
 * operation vocabulary (`payment_objects.read` for contract reads/events and
 * `transfers.create` for allowlisted contract writes) so no second engine is introduced.
 */

import type { PayswapCanonicalObjectKind, PayswapOperationId } from "./operation-ids.js";
import type { PayswapProviderDefinition } from "./provider-definition.js";
import {
  checkPayswapDefinitionProfilesWithChainRail,
  resolvePayswapAnyProviderProfile,
  type PayswapAnyProviderProfileId,
  type PayswapChainRailOperationProfile,
  type PayswapChainRailProfileExample,
  type PayswapChainRailProfileField,
  type PayswapResolvedProfile,
} from "./chain-rail-profiles.js";
import type { PayswapProfileIssue } from "./provider-profiles.js";

export const PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION = 3 as const;

export const PAYSWAP_CONTRACT_ADAPTER_PROFILE_IDS = [
  "contract-call-read-v1",
  "contract-call-write-v1",
] as const;
export type PayswapContractAdapterProfileId =
  (typeof PAYSWAP_CONTRACT_ADAPTER_PROFILE_IDS)[number];

export type PayswapExtendedProviderProfileId =
  | PayswapAnyProviderProfileId
  | PayswapContractAdapterProfileId;

export type PayswapExtendedResolvedProfile =
  | PayswapResolvedProfile
  | PayswapContractAdapterOperationProfile;

export interface PayswapContractAdapterOperationProfile {
  readonly id: PayswapContractAdapterProfileId;
  readonly operation: PayswapOperationId;
  readonly objectKind: PayswapCanonicalObjectKind;
  readonly inputs: readonly PayswapChainRailProfileField[];
  readonly outputs: readonly PayswapChainRailProfileField[];
  readonly example: PayswapChainRailProfileExample;
}

export interface PayswapExtendedResolvedProfileRequest {
  readonly operation: PayswapOperationId;
  readonly environment: "sandbox";
  readonly profile: PayswapExtendedResolvedProfile;
  readonly inputFields: readonly string[];
  readonly outputFields: readonly string[];
}

export type PayswapExtendedProfileCompatibility =
  | { readonly kind: "compatible"; readonly requests: readonly PayswapExtendedResolvedProfileRequest[] }
  | { readonly kind: "incompatible"; readonly issues: readonly PayswapProfileIssue[] };

export const PAYSWAP_CONTRACT_STATE_LOOKUP = Object.freeze({
  operation: "payment_objects.read" as const,
  profile: "contract-call-read-v1" as const,
});

export const PAYSWAP_CONTRACT_ADAPTER_PROFILES: readonly PayswapContractAdapterOperationProfile[] =
  Object.freeze([
    Object.freeze({
      id: "contract-call-read-v1",
      operation: "payment_objects.read",
      objectKind: "charge",
      inputs: Object.freeze([
        Object.freeze({ name: "contractAddress", kind: "string", material: true }),
        Object.freeze({ name: "functionName", kind: "string", material: true }),
        Object.freeze({ name: "argsJson", kind: "string", material: true }),
      ]),
      outputs: Object.freeze([
        Object.freeze({ name: "reference", kind: "string", mandatory: true }),
        Object.freeze({ name: "status", kind: "status", mandatory: true }),
        Object.freeze({ name: "decodedResultJson", kind: "string" }),
        Object.freeze({ name: "amountMinor", kind: "integer" }),
        Object.freeze({ name: "currency", kind: "currency" }),
        Object.freeze({ name: "settledAt", kind: "timestamp" }),
      ]),
      example: Object.freeze({
        inputs: Object.freeze({
          contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          functionName: "balanceOf",
          argsJson: "[\"0x1111111111111111111111111111111111111111\"]",
        }),
        outputs: Object.freeze({
          reference: "read:0x036CbD53842c5426634e7929541eC2318f3dCF7e:balanceOf",
          status: "settled",
          decodedResultJson: "\"25000000\"",
        }),
      }),
    }),
    Object.freeze({
      id: "contract-call-write-v1",
      operation: "transfers.create",
      objectKind: "transfer",
      inputs: Object.freeze([
        Object.freeze({ name: "contractAddress", kind: "string", material: true }),
        Object.freeze({ name: "functionName", kind: "string", material: true }),
        Object.freeze({ name: "argsJson", kind: "string", material: true }),
        Object.freeze({ name: "amountMinor", kind: "integer", material: true }),
        Object.freeze({ name: "currency", kind: "currency", material: true }),
      ]),
      outputs: Object.freeze([
        Object.freeze({ name: "reference", kind: "string", mandatory: true }),
        Object.freeze({ name: "status", kind: "status", mandatory: true }),
        Object.freeze({ name: "amountMinor", kind: "integer" }),
        Object.freeze({ name: "currency", kind: "currency" }),
      ]),
      example: Object.freeze({
        inputs: Object.freeze({
          contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          functionName: "transfer",
          argsJson: "[\"0x2222222222222222222222222222222222222222\",\"5000000\"]",
          amountMinor: "500",
          currency: "USD",
        }),
        outputs: Object.freeze({
          reference: "tx:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          status: "settled",
          amountMinor: "500",
          currency: "USD",
        }),
      }),
    }),
  ]);

const CONTRACT_PROFILE_BY_ID = new Map<string, PayswapContractAdapterOperationProfile>(
  PAYSWAP_CONTRACT_ADAPTER_PROFILES.map((p) => [p.id, p]),
);

export function isPayswapContractAdapterProfileId(
  value: unknown,
): value is PayswapContractAdapterProfileId {
  return typeof value === "string" && CONTRACT_PROFILE_BY_ID.has(value);
}

export function resolvePayswapContractAdapterProfile(
  id: string,
): PayswapContractAdapterOperationProfile | null {
  return CONTRACT_PROFILE_BY_ID.get(id) ?? null;
}

export function resolvePayswapAnyProviderProfileWithContract(
  profileId: unknown,
  options?: { readonly includeChainRail?: boolean; readonly includeContractAdapter?: boolean },
): PayswapExtendedResolvedProfile | null {
  if (typeof profileId !== "string") return null;
  if (options?.includeContractAdapter === true) {
    const contractProfile = resolvePayswapContractAdapterProfile(profileId);
    if (contractProfile !== null) return contractProfile;
  }
  return resolvePayswapAnyProviderProfile(profileId, {
    includeChainRail: options?.includeChainRail === true || options?.includeContractAdapter === true,
  });
}

export function checkPayswapDefinitionProfilesWithContract(
  definition: PayswapProviderDefinition,
  options?: { readonly includeChainRail?: boolean; readonly includeContractAdapter?: boolean },
): PayswapExtendedProfileCompatibility {
  if (options?.includeContractAdapter !== true) {
    return checkPayswapDefinitionProfilesWithChainRail(definition, {
      includeChainRail: options?.includeChainRail,
    });
  }

  const issues: PayswapProfileIssue[] = [];
  const requests: PayswapExtendedResolvedProfileRequest[] = [];
  const add = (code: PayswapProfileIssue["code"], path: string, detail: string) => {
    if (issues.length < 32) issues.push({ code, path, detail });
  };

  definition.requestedOperations.forEach((request, index) => {
    const path = `requestedOperations[${index}]`;
    const profile = resolvePayswapAnyProviderProfileWithContract(request.profile, {
      includeChainRail: true,
      includeContractAdapter: true,
    });
    if (profile === null) {
      add("profile_unknown", `${path}.profile`, `no reviewed profile is named ${request.profile}`);
      return;
    }
    if (profile.operation !== request.operation) {
      add(
        "profile_operation_mismatch",
        `${path}.operation`,
        `profile ${profile.id} serves ${profile.operation}, not ${request.operation}`,
      );
      return;
    }
    const sides = [
      ["inputFields", request.inputFields, profile.inputs],
      ["outputFields", request.outputFields, profile.outputs],
    ] as const;
    for (const [side, listed, allowed] of sides) {
      listed.forEach((name, fieldIndex) => {
        if (!allowed.some((candidate) => candidate.name === name)) {
          add(
            "profile_field_unknown",
            `${path}.${side}[${fieldIndex}]`,
            `${name} is not a field of profile ${profile.id}`,
          );
        }
      });
    }
    for (const output of profile.outputs) {
      if (output.mandatory === true && !request.outputFields.includes(output.name)) {
        add(
          "profile_field_mandatory",
          `${path}.outputFields`,
          `${output.name} is mandatory for profile ${profile.id}`,
        );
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
