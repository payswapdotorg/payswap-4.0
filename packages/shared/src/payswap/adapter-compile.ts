/**
 * PaySwap P8.3 — the compiler: one verified release in the form execution may use.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Compiled adapters".
 * Law: CONTRACT.md "P8.3 · Compiled adapters". Violating any rule below is an
 * implementation defect.
 *
 * 1. **The host catalogue decides reachability.** A release compiles only against
 *    exactly one catalogue entry that names the same provider and the same binding
 *    digest. Service, domains, destinations and the simulated mark are the host's
 *    facts; nothing executable is ever read from the release or its binding.
 * 2. **A release narrows, never widens.** Only an operation the policy permits and
 *    the definition requests is compiled, under the profile the catalogue names for
 *    it. Every permitted operation must be served exactly once, or nothing compiles.
 * 3. **Field limits follow the catalogue.** Inputs are the requested fields plus
 *    the host-bound material ones; outputs are the requested fields in catalogue
 *    order, mandatory ones included. The same rules serve the offline preview.
 * 4. **The review is the compile.** Settings shows this same projection, so what a
 *    merchant approved is exactly what can run.
 * 5. **Pure and total.** No clock, environment or I/O; never throws.
 */

import type { PayswapAdapterDestination } from "./adapter-install.js";
import type { PayswapOperationId } from "./operation-ids.js";
import type { PayswapExtensionProviderId, PayswapExtensionReleaseRef } from "./provider-identity.js";
import type { PayswapProviderProfileId } from "./provider-profiles.js";
import { checkPayswapDefinitionProfiles } from "./provider-profiles.js";
import type { PayswapResolvedRelease } from "./release-policy.js";

/** One operation as the installed release may run it. */
export interface PayswapCompiledOperation {
  readonly operation: PayswapOperationId;
  readonly profile: PayswapProviderProfileId;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
}

/** An installed release compiled for execution: everything execution may use, and nothing else. */
export interface PayswapCompiledAdapter {
  readonly providerId: PayswapExtensionProviderId;
  readonly release: PayswapExtensionReleaseRef;
  readonly publisher: string;
  readonly policyDigest: string;
  readonly bindingDigest: string;
  readonly mode: "sandbox";
  readonly expiresAt: string;
  readonly scopes: readonly string[];
  readonly regions: readonly string[];
  readonly maxAmountMinor: string | null;
  /** Host facts from the catalogue entry. A simulated adapter reaches no network. */
  readonly service: string;
  readonly domains: readonly string[];
  readonly destinations: readonly string[];
  readonly simulated: boolean;
  readonly operations: readonly PayswapCompiledOperation[];
}

export const PAYSWAP_ADAPTER_COMPILE_REFUSAL_CODES = [
  /** No single catalogue entry names this provider and binding digest. */
  "unknown_destination",
  /** The definition no longer fits the host's profile catalogue. */
  "profile_incompatible",
  /** A permitted operation is not requested, or is requested more than once. */
  "operation_unserved",
] as const;
export type PayswapAdapterCompileRefusalCode = (typeof PAYSWAP_ADAPTER_COMPILE_REFUSAL_CODES)[number];

export type PayswapAdapterCompile =
  | { readonly kind: "compiled"; readonly adapter: PayswapCompiledAdapter }
  | { readonly kind: "refused"; readonly code: PayswapAdapterCompileRefusalCode };

export function compilePayswapInstalledRelease(
  release: PayswapResolvedRelease,
  catalogue: readonly PayswapAdapterDestination[],
): PayswapAdapterCompile {
  const { policy, definition, ref, bindingDigest, policyDigest } = release;
  const matches = catalogue.filter(
    (entry) => entry.providerId === policy.providerId && entry.bindingDigest === bindingDigest,
  );
  const entry = matches[0];
  if (
    matches.length !== 1 ||
    !entry ||
    !entry.service ||
    entry.destinations.length === 0 ||
    (!entry.simulated && entry.domains.length === 0)
  ) {
    return { kind: "refused", code: "unknown_destination" };
  }
  const checked = checkPayswapDefinitionProfiles(definition);
  if (checked.kind !== "compatible") return { kind: "refused", code: "profile_incompatible" };
  const permitted = (operation: string, profile: string) =>
    policy.operations.some((candidate) => candidate.operation === operation && candidate.profile === profile);
  const operations = checked.requests
    .filter((request) => permitted(request.operation, request.profile.id))
    .map((request) =>
      Object.freeze({
        operation: request.operation,
        profile: request.profile.id,
        inputs: request.inputFields,
        outputs: request.outputFields,
      }),
    );
  if (operations.length !== policy.operations.length) {
    return { kind: "refused", code: "operation_unserved" };
  }
  return {
    kind: "compiled",
    adapter: Object.freeze({
      providerId: ref.providerId,
      release: ref,
      publisher: policy.publisher,
      policyDigest,
      bindingDigest,
      mode: policy.mode,
      expiresAt: policy.expiresAt,
      scopes: policy.scopes,
      regions: policy.regions,
      maxAmountMinor: policy.limits?.maxAmountMinor ?? null,
      service: entry.service,
      domains: entry.domains,
      destinations: entry.destinations,
      simulated: entry.simulated,
      operations: Object.freeze(operations),
    }),
  };
}
