/**
 * PaySwap P8.3 —— an account's consent for an installed adapter, kept durably.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Account consent for an installed adapter".
 * Law: CONTRACT.md "P8.3 · Account consent". Violating any rule below is an
 * implementation defect.
 *
 * 1. **Append-only.** Every decision is a new row. The current consent of a connection
 *    is its last row; nothing is rewritten.
 * 2. **Refusal before writing.** A decision that fails the shared law is refused with
 *    nothing written.
 * 3. **Fail closed on doubt.** A row that no longer matches its digest refuses the whole
 *    read, and a refused read never counts as consent.
 * 4. **Never throws** for any input, except a closed store (the store's own discipline).
 */

import { payswapAdapterConsentSchema, type PayswapAdapterConsent } from "@zcode/shared/payswap";
import type { PayswapDurableStateStore } from "./durableState.js";

export type PayswapAdapterConsentIssueCode =
  | "consent_event_input_invalid"
  | "consent_store_tampered";

export interface PayswapAdapterConsentIssue {
  readonly code: PayswapAdapterConsentIssueCode;
  readonly detail: string;
}

export type PayswapAdapterConsentGrantResult =
  | { readonly kind: "granted"; readonly seq: number }
  | { readonly kind: "refused"; readonly issues: readonly PayswapAdapterConsentIssue[] };

export type PayswapAdapterConsentCurrent =
  | { readonly kind: "consent"; readonly consent: PayswapAdapterConsent }
  | { readonly kind: "none" }
  | { readonly kind: "refused"; readonly issues: readonly PayswapAdapterConsentIssue[] };

export interface PayswapAdapterConsentStore {
  readonly grant: (consent: PayswapAdapterConsent) => PayswapAdapterConsentGrantResult;
  /** The connection's latest decision, or none. A tampered row refuses the read. */
  readonly current: (connectionId: string) => PayswapAdapterConsentCurrent;
}

export function createPayswapAdapterConsentStore(dependencies: {
  readonly faces: Pick<
    PayswapDurableStateStore,
    "appendAdapterConsentEvent" | "listAdapterConsentEvents"
  >;
}): PayswapAdapterConsentStore {
  const { faces } = dependencies;
  return {
    grant(consent) {
      const parsed = payswapAdapterConsentSchema.safeParse(consent);
      if (!parsed.success) {
        return {
          kind: "refused",
          issues: [{ code: "consent_event_input_invalid", detail: "the consent is not shaped as the law requires" }],
        };
      }
      const appended = faces.appendAdapterConsentEvent(parsed.data);
      return appended.status === "recorded"
        ? { kind: "granted", seq: appended.seq }
        : { kind: "refused", issues: [{ code: appended.code, detail: "the durable consent row was refused" }] };
    },
    current(connectionId) {
      const listed = faces.listAdapterConsentEvents(connectionId);
      if (listed.status !== "ok") {
        return { kind: "refused", issues: [{ code: listed.code, detail: "the consent rows no longer match their digests" }] };
      }
      const last = listed.events.at(-1);
      return last === undefined ? { kind: "none" } : { kind: "consent", consent: last.consent };
    },
  };
}
