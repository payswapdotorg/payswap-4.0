/**
 * PaySwap P8.3 — an account's permission for an installed adapter.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Account consent for an installed adapter".
 * Law: CONTRACT.md "P8.3 · Account consent". Violating any rule below is an
 * implementation defect.
 *
 * 1. **A separate decision.** Installation permits nothing on its own. Consent
 *    is given when an account is connected to an installed adapter, and only then.
 * 2. **Per operation, exact fields.** The user enables chosen operations. What is
 *    recorded for each is the compiled adapter's own input and output fields, so
 *    the record is what the user saw, never what a caller claims.
 * 3. **Narrowing carries, expansion does not.** A later release runs under an
 *    existing consent only where each of its operations requests a subset of
 *    what was consented. An added field or operation needs a fresh decision.
 * 4. **Bound to the account.** Consent belongs to one connection. A revoked or
 *    replaced connection leaves nothing that counts.
 * 5. Pure and total: never throws for any input.
 */

import { z } from "zod";
import type { PayswapCompiledAdapter, PayswapCompiledOperation } from "./adapter-compile.js";
import { PAYSWAP_OPERATIONS, type PayswapOperationId } from "./operation-ids.js";
import { payswapIsoTimestampSchema } from "./operation-contract.js";
import { isPayswapExtensionProviderId, type PayswapExtensionProviderId } from "./provider-identity.js";

export const PAYSWAP_ADAPTER_CONSENT_LIMITS = Object.freeze({
  /** Mirrors the definition's own bound on operations. */
  maxOperations: 32,
  maxFields: 64,
  maxFieldLength: 64,
  maxIdLength: 200,
});

/** One enabled operation with the exact fields that were consented. */
export interface PayswapAdapterConsentOperation {
  readonly operation: PayswapOperationId;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
}

export const payswapAdapterConsentOperationSchema = z
  .object({
    operation: z.enum(PAYSWAP_OPERATIONS),
    inputs: z.array(z.string().min(1).max(PAYSWAP_ADAPTER_CONSENT_LIMITS.maxFieldLength)).max(
      PAYSWAP_ADAPTER_CONSENT_LIMITS.maxFields,
    ),
    outputs: z.array(z.string().min(1).max(PAYSWAP_ADAPTER_CONSENT_LIMITS.maxFieldLength)).max(
      PAYSWAP_ADAPTER_CONSENT_LIMITS.maxFields,
    ),
  })
  .strict();

/** The account's permission: which operations of an installed adapter this connection may run. */
export interface PayswapAdapterConsent {
  readonly connectionId: string;
  readonly providerId: PayswapExtensionProviderId;
  readonly operations: readonly PayswapAdapterConsentOperation[];
  /** The release that was running when the user decided. Evidence, not authority. */
  readonly policyDigest: string;
  readonly policyRevision: number;
  readonly consentBarrier?: number;
  readonly grantedAt: string;
}

export const payswapAdapterConsentSchema = z
  .object({
    connectionId: z.string().min(1).max(PAYSWAP_ADAPTER_CONSENT_LIMITS.maxIdLength),
    providerId: z.custom<PayswapExtensionProviderId>(
      (value) => isPayswapExtensionProviderId(value),
      "expected a namespaced provider id",
    ),
    operations: z
      .array(payswapAdapterConsentOperationSchema)
      .min(1)
      .max(PAYSWAP_ADAPTER_CONSENT_LIMITS.maxOperations),
    /** The release that was running when the user decided. Evidence, not authority. */
    policyDigest: z.string().regex(/^[0-9a-f]{64}$/),
    policyRevision: z.number().int().positive(),
    consentBarrier: z.number().int().positive().optional(),
    grantedAt: payswapIsoTimestampSchema,
  })
  .strict();

export const PAYSWAP_ADAPTER_CONSENT_SELECTION_REFUSALS = [
  "empty",
  "unknown_operation",
  "duplicate_operation",
] as const;
export type PayswapAdapterConsentSelectionRefusal = (typeof PAYSWAP_ADAPTER_CONSENT_SELECTION_REFUSALS)[number];

export type PayswapAdapterConsentSelection =
  | { readonly kind: "selected"; readonly operations: readonly PayswapAdapterConsentOperation[] }
  | { readonly kind: "refused"; readonly code: PayswapAdapterConsentSelectionRefusal; readonly operation?: string };

/**
 * What the user enabled, in the release's own terms. The operation names come from the
 * caller; the fields never do — they are taken from the compiled adapter, in its order.
 */
export function selectPayswapAdapterConsent(
  adapter: PayswapCompiledAdapter,
  enabledOperations: readonly string[],
): PayswapAdapterConsentSelection {
  if (enabledOperations.length === 0) return { kind: "refused", code: "empty" };
  const seen = new Set<string>();
  for (const name of enabledOperations) {
    if (!adapter.operations.some((candidate) => candidate.operation === name)) {
      return { kind: "refused", code: "unknown_operation", operation: name };
    }
    if (seen.has(name)) return { kind: "refused", code: "duplicate_operation", operation: name };
    seen.add(name);
  }
  return {
    kind: "selected",
    operations: Object.freeze(
      adapter.operations
        .filter((candidate) => seen.has(candidate.operation))
        .map((candidate) =>
          Object.freeze({
            operation: candidate.operation,
            inputs: candidate.inputs,
            outputs: candidate.outputs,
          }),
        ),
    ),
  };
}

const includesAll = (granted: readonly string[], requested: readonly string[]): boolean =>
  requested.every((name) => granted.includes(name));

/** Whether a consent lets this exact operation, with these exact fields, run. */
export function coversPayswapAdapterConsent(
  consent: PayswapAdapterConsent,
  operation: PayswapCompiledOperation,
): boolean {
  return consent.operations.some(
    (granted) =>
      granted.operation === operation.operation &&
      includesAll(granted.inputs, operation.inputs) &&
      includesAll(granted.outputs, operation.outputs),
  );
}
