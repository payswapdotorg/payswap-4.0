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
 * 6. **A write is served only as a plan can carry it** (`describePayswapInstalledWrite`).
 *    Every input the write requests is bound by the host from the approved plan, so a
 *    write requesting any other input is not served. It is served only with the
 *    catalogue's lookup, requesting what closes a leg. The compile itself is unchanged:
 *    the release's reads run whatever this says about its writes.
 */

import { PAYSWAP_WRITE_OPERATION_VERBS } from "./account-data.js";
import { CUSTOM_PSP_SERVICE, customPspDefinition, parseCustomPsp, type CustomPsp } from "./custom-psp.js";
import { PAYSWAP_PAYMENT_LOOKUP } from "./adapter-read.js";
import type { PayswapAdapterDestination } from "./adapter-install.js";
import type { PayswapOperationId } from "./operation-ids.js";
import type { PayswapExtensionProviderId, PayswapExtensionReleaseRef } from "./provider-identity.js";
import { parsePayswapAdapterBinding } from "./chain-rail-binding.js";
import {
  PAYSWAP_CHAIN_PAYMENT_LOOKUP,
  isPayswapChainRailProfileId,
} from "./chain-rail-profiles.js";
import {
  PAYSWAP_CONTRACT_STATE_LOOKUP,
  checkPayswapDefinitionProfilesWithContract,
  isPayswapContractAdapterProfileId,
  resolvePayswapAnyProviderProfileWithContract,
  type PayswapExtendedProviderProfileId,
} from "./contract-adapter-profiles.js";
import { PAYSWAP_PAYER_EMAIL_PROVIDER } from "./provider-profiles.js";
import type { PayswapResolvedRelease } from "./release-policy.js";

/** One operation as the installed release may run it. */
export interface PayswapCompiledOperation {
  readonly operation: PayswapOperationId;
  readonly profile: PayswapExtendedProviderProfileId;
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
  readonly customPsp?: CustomPsp;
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
  options?: { readonly allowChainRail?: boolean; readonly allowContractAdapter?: boolean },
): PayswapAdapterCompile {
  const { policy, definition, ref, bindingDigest, policyDigest } = release;
  const matches = catalogue.filter(
    (entry) => entry.providerId === policy.providerId && entry.bindingDigest === bindingDigest,
  );
  // 已签名绑定中的数据只能选择宿主内置的 HTTPS JSON 解释器，不能覆盖已有供应商。
  let customPsp: CustomPsp | undefined;
  if (!catalogue.some(item => item.providerId === policy.providerId) && release.binding?.length) {
    try {
      const mapping = parseCustomPsp(new TextDecoder("utf-8", { fatal: true }).decode(release.binding));
      const expected = customPspDefinition(mapping);
      if (policy.mode !== "sandbox" || policy.providerId !== mapping.providerId ||
          policy.version !== mapping.version || policy.publisher !== expected.publisher ||
          !policy.regions.includes(mapping.region) || !policy.limits?.maxAmountMinor ||
          policy.operations.length !== 2 || !policy.scopes.includes("payments.read") ||
          !policy.scopes.includes("checkouts.create") ||
          JSON.stringify(definition.requestedOperations) !== JSON.stringify(expected.requestedOperations)) {
        return { kind: "refused", code: "profile_incompatible" };
      }
      customPsp = mapping;
      matches.push({
        providerId: policy.providerId, bindingDigest, simulated: false, service: CUSTOM_PSP_SERVICE,
        domains: [new URL(mapping.apiOrigin).hostname,new URL(mapping.checkoutOrigin).hostname],
        destinations: [
          "GET " + mapping.apiOrigin + mapping.lookupPath,
          ...(mapping.credentialCheckPath ? ["GET " + mapping.apiOrigin + mapping.credentialCheckPath] : []),
          "POST " + mapping.apiOrigin + mapping.checkoutPath,
          "Checkout · " + mapping.checkoutOrigin,
          ...(mapping.redirectUrl ? ["Return · " + mapping.redirectUrl] : []),
          mapping.currency + " · " + mapping.unit + " · " + mapping.readStatus + " = " + mapping.paid,
          ...(mapping.missingPaymentMessage ? ["GET 400 · " + mapping.missingPaymentMessage + " → no-record"] : []),
        ],
      });
    } catch { return { kind: "refused", code: "unknown_destination" }; }
  }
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
  const allowContractAdapter = options?.allowContractAdapter === true;
  const allowChainRail = options?.allowChainRail === true || allowContractAdapter;
  const checked = checkPayswapDefinitionProfilesWithContract(definition, { includeChainRail: allowChainRail, includeContractAdapter: allowContractAdapter });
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
  const hasChainOp = operations.some((item) => isPayswapChainRailProfileId(item.profile));
  const hasContractOp = operations.some((item) => isPayswapContractAdapterProfileId(item.profile));
  if ((allowChainRail && hasChainOp) || (allowContractAdapter && hasContractOp)) {
    const parsedBinding = parsePayswapAdapterBinding(release.binding);
    if (parsedBinding.kind !== "valid" || parsedBinding.binding.schemaVersion !== 2) {
      return { kind: "refused", code: "unknown_destination" };
    }
    if (hasContractOp && !parsedBinding.binding.contract) {
      return { kind: "refused", code: "unknown_destination" };
    }
    const hostDomains = new Set(entry.domains);
    if (!parsedBinding.binding.rail.infrastructure.every((host) => hostDomains.has(host))) {
      return { kind: "refused", code: "unknown_destination" };
    }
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
      ...(customPsp ? { customPsp } : {}),
      service: entry.service,
      domains: entry.domains,
      destinations: entry.destinations,
      simulated: entry.simulated,
      operations: Object.freeze(operations),
    }),
  };
}

/**
 * What a lookup must request for a write to be closed. A `settled` read-back carries
 * when the payment settled and for how much; without these a leg could never close.
 */
export const PAYSWAP_READ_BACK_CLOSURE_FIELDS = ["amountMinor", "currency", "settledAt"] as const;

export const PAYSWAP_INSTALLED_WRITE_UNSERVED_REASONS = [
  /** Not an operation that moves money. */
  "not_a_write",
  /** The write requests an input no approved plan carries. The host binds the material
   * inputs from the plan and invents nothing else. */
  "write_input_not_plannable",
  /** The release does not serve the catalogue's lookup, so nothing could read the write back. */
  "write_read_missing",
  /** The lookup does not request when and for how much a payment settled. */
  "write_read_cannot_close",
] as const;
export type PayswapInstalledWriteUnservedReason =
  (typeof PAYSWAP_INSTALLED_WRITE_UNSERVED_REASONS)[number];

/** One compiled write, and whether a host may serve it. */
export type PayswapInstalledWriteService =
  | {
      readonly kind: "served";
      readonly operation: PayswapCompiledOperation;
      /** The release's own lookup, through which the write is read back. */
      readonly read: PayswapCompiledOperation;
    }
  | { readonly kind: "unserved"; readonly operation: PayswapCompiledOperation; readonly reason: PayswapInstalledWriteUnservedReason };

/** Whether an operation is one that moves money, by its verb — the reader's own rule. */
export function isPayswapWriteOperationId(operation: string): boolean {
  return (PAYSWAP_WRITE_OPERATION_VERBS as readonly string[]).includes(operation.slice(operation.indexOf(".") + 1));
}

/**
 * Whether a host may serve one compiled write. Three rules, asked in order, each a
 * refusal before anything is sent:
 * - every input the write requests is bound by the host from the approved plan;
 * - the release also serves the catalogue's lookup, so the write can be read back;
 * - that lookup requests what closes a leg.
 * Pure and total.
 */
export function describePayswapInstalledWrite(
  adapter: PayswapCompiledAdapter,
  operation: PayswapCompiledOperation,
): PayswapInstalledWriteService {
  if (!isPayswapWriteOperationId(operation.operation)) {
    return { kind: "unserved", operation, reason: "not_a_write" };
  }
  const isChainWrite = isPayswapChainRailProfileId(operation.profile);
  const isContractWrite = isPayswapContractAdapterProfileId(operation.profile);
  const profile = resolvePayswapAnyProviderProfileWithContract(operation.profile, { includeChainRail: isChainWrite, includeContractAdapter: isContractWrite });
  const needsContact = (adapter.providerId === PAYSWAP_PAYER_EMAIL_PROVIDER || !!adapter.customPsp?.writeEmail) &&
    operation.profile === "hosted-collection-v1";
  const plannable =
    profile !== null &&
    operation.inputs.includes("payerContactRef") === needsContact &&
    operation.inputs.every((name) => name === "payerContactRef" ||
      profile.inputs.some((field) => field.name === name && field.material === true));
  if (!plannable) return { kind: "unserved", operation, reason: "write_input_not_plannable" };
  const expectedLookup = isContractWrite
    ? PAYSWAP_CONTRACT_STATE_LOOKUP
    : isChainWrite
      ? PAYSWAP_CHAIN_PAYMENT_LOOKUP
      : PAYSWAP_PAYMENT_LOOKUP;
  const read = adapter.operations.find(
    (candidate) =>
      candidate.operation === expectedLookup.operation && candidate.profile === expectedLookup.profile,
  );
  if (read === undefined) return { kind: "unserved", operation, reason: "write_read_missing" };
  if (!PAYSWAP_READ_BACK_CLOSURE_FIELDS.every((name) => read.outputs.includes(name))) {
    return { kind: "unserved", operation, reason: "write_read_cannot_close" };
  }
  return { kind: "served", operation, read };
}

/** Every write the compiled release requests, each with whether a host may serve it. */
export function describePayswapInstalledWrites(
  adapter: PayswapCompiledAdapter,
): readonly PayswapInstalledWriteService[] {
  return adapter.operations
    .filter((operation) => isPayswapWriteOperationId(operation.operation))
    .map((operation) => describePayswapInstalledWrite(adapter, operation));
}
