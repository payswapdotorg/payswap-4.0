/**
 * PaySwap P8.3 — the wire law of a read through an installed adapter.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Reads through an installed release".
 * Law: CONTRACT.md "P8.3 · Reads through an installed release". Violating any rule
 * below is an implementation defect.
 *
 * 1. **A closed refusal vocabulary.** Every refusal is one of these codes, typed, and
 *    reaches no account and no transport. The host and the New Task face answer with
 *    the same codes; nothing translates them into anything broader.
 * 2. **Only approved fields.** A read carries exactly the output fields the release
 *    requests, in the catalogue's order, and never anything else the provider said.
 * 3. **Honest about what answered.** A read names the release that answered and says
 *    whether it is simulated; the caller is never left to guess.
 * 4. **One lookup, fixed by the catalogue.** A payment looked up by reference is the
 *    catalogue's own profile and operation. A caller names a provider and a reference;
 *    it never chooses an operation, a profile, a field or a destination.
 * 5. Pure: declarations and one pure mapping. No decision lives here; the reader in
 *    services decides.
 */

import { z } from "zod";
import { PAYSWAP_OPERATIONS, type PayswapOperationId } from "./operation-ids.js";
import {
  PAYSWAP_PROVIDER_PROFILE_IDS,
  type PayswapProviderProfileId,
} from "./provider-profiles.js";

export const PAYSWAP_INSTALLED_READ_REFUSAL_CODES = [
  /** Not a namespaced provider id: this reader serves installed adapters only. */
  "provider_not_extension",
  "extension_absent",
  "extension_paused",
  "extension_revoked",
  "extension_removed",
  /** Installed and not stopped by the user, but it no longer verifies: policy expired, anchor withdrawn, platform changed, store tampered. */
  "extension_unverifiable",
  /** Installed and verifiable throughout, but it changed — updated, or paused and resumed — while the request ran. Nothing was answered. */
  "extension_changed",
  /** It verifies, but compiles against no host destination, profile or permitted operation. */
  "adapter_unavailable",
  "operation_not_permitted",
  /** Permitted and requested, but it moves money: a read never serves it. */
  "write_not_served",
  "input_not_permitted",
  "input_invalid",
  "account_not_connected",
  /** More than one account is connected to this provider and the request did not name one. */
  "account_ambiguous",
  "account_mode_mismatch",
  "account_not_consented",
  "transport_unavailable",
  "provider_read_failed",
  /** The provider's answer did not satisfy the release's field limits; nothing of it is returned. */
  "result_not_permitted",
] as const;
export type PayswapInstalledReadRefusalCode = (typeof PAYSWAP_INSTALLED_READ_REFUSAL_CODES)[number];

/**
 * What each refusal says to a reader. One sentence per code, true for every release and
 * every account. The bridge carries the code and the operator's detail; the sentence is
 * what the broker answers, never the detail.
 */
export const PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES: Readonly<
  Record<PayswapInstalledReadRefusalCode, string>
> = Object.freeze({
  provider_not_extension:
    "This provider is not an installed adapter. A lookup serves adapters installed from PaySwap Settings.",
  extension_absent: "This adapter is not installed on this device. Install it in PaySwap Settings, then ask again.",
  extension_paused: "This adapter is paused. Resume it in PaySwap Settings, then ask again.",
  extension_revoked: "This adapter was revoked. Reinstall it in PaySwap Settings before asking again.",
  extension_removed: "This adapter was removed. Reinstall it in PaySwap Settings before asking again.",
  extension_unverifiable:
    "This adapter is installed, but this device can no longer verify its release. Reinstall a current release before asking again.",
  extension_changed:
    "This adapter changed while the request was running, so nothing was answered. Ask again.",
  adapter_unavailable:
    "This adapter is installed but cannot run on this device: its definition no longer fits the reviewed profiles.",
  operation_not_permitted: "This adapter's release does not permit looking up a payment by reference.",
  write_not_served: "That operation moves money and never runs through a lookup.",
  input_not_permitted: "An input was offered that this adapter's release does not request.",
  input_invalid: "The payment reference is missing or not shaped as this adapter's release requires.",
  account_not_connected: "No account is connected to this adapter. Connect one in PaySwap Settings, then ask again.",
  account_ambiguous:
    "More than one account is connected to this adapter. Name the account to use with connectionId.",
  account_mode_mismatch: "This adapter is a sandbox release and runs only against a test account.",
  account_not_consented:
    "The connected account has not permitted this lookup for this adapter. Enable it for the account in PaySwap Settings, then ask again.",
  transport_unavailable: "This device cannot reach this adapter's provider. Nothing was asked of it.",
  provider_read_failed: "This adapter's provider did not answer. Nothing was returned; ask again later.",
  result_not_permitted:
    "The provider's answer did not fit what this adapter's release requests, so none of it was returned.",
});

/**
 * The catalogue's own payment lookup: the one profile that reads a payment by reference, the
 * operation it serves and its one input. A view of one catalogue row, pinned to it by test.
 */
export const PAYSWAP_PAYMENT_LOOKUP = Object.freeze({
  profile: "payment-lookup-v1",
  operation: "payment_objects.read",
  input: "paymentReference",
} as const satisfies {
  profile: PayswapProviderProfileId;
  operation: PayswapOperationId;
  input: string;
});

/** What a caller may name for a lookup: a provider, a reference, and the account when there are several. */
export const payswapAdapterLookupInputSchema = z
  .object({
    providerId: z.string().min(1).max(200),
    paymentReference: z.string().min(1).max(256),
    connectionId: z.string().min(1).optional(),
  })
  .strict();
export type PayswapAdapterLookupInput = z.infer<typeof payswapAdapterLookupInputSchema>;

/** The release that answered. */
export interface PayswapInstalledReadAdapter {
  readonly providerId: string;
  readonly version: string;
  readonly revision: number;
  readonly policyDigest: string;
  readonly simulated: boolean;
}

export type PayswapInstalledReadResult =
  | {
      readonly kind: "read";
      readonly adapter: PayswapInstalledReadAdapter;
      readonly connectionId: string;
      readonly operation: PayswapOperationId;
      readonly profile: PayswapProviderProfileId;
      /** Exactly the fields the release requests, in catalogue order. */
      readonly fields: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapInstalledReadRefusalCode;
      /** Operator-readable. Never carries credential material. */
      readonly detail: string;
    };

const digest = /^[0-9a-f]{64}$/;

export const payswapInstalledReadAdapterSchema = z
  .object({
    providerId: z.string().min(1),
    version: z.string().min(1),
    revision: z.number().int().positive(),
    policyDigest: z.string().regex(digest),
    simulated: z.boolean(),
  })
  .strict();

const refusedArm = z
  .object({
    kind: z.literal("refused"),
    code: z.enum(PAYSWAP_INSTALLED_READ_REFUSAL_CODES),
    detail: z.string().min(1),
  })
  .strict();

const readArm = <Operation extends string, Profile extends string>(
  operation: z.ZodType<Operation>,
  profile: z.ZodType<Profile>,
) =>
  z
    .object({
      kind: z.literal("read"),
      adapter: payswapInstalledReadAdapterSchema,
      connectionId: z.string().min(1),
      operation,
      profile,
      fields: z.record(z.string(), z.string()),
    })
    .strict();

/** The strict wire shape of a read: what may leave the desktop host, and nothing wider. */
export const payswapInstalledReadResultSchema = z.discriminatedUnion("kind", [
  readArm(z.enum(PAYSWAP_OPERATIONS), z.enum(PAYSWAP_PROVIDER_PROFILE_IDS)),
  refusedArm,
]);

/** The strict wire shape of a lookup: the catalogue's own operation and profile, and nothing else. */
export const payswapAdapterLookupValueSchema = z.discriminatedUnion("kind", [
  readArm(z.literal(PAYSWAP_PAYMENT_LOOKUP.operation), z.literal(PAYSWAP_PAYMENT_LOOKUP.profile)),
  refusedArm,
]);
export type PayswapAdapterLookupValue = z.infer<typeof payswapAdapterLookupValueSchema>;

/** What the broker answers for the lookup arm of `get_account_overview`. */
export type PayswapAdapterLookupData =
  | {
      readonly kind: "lookup";
      readonly adapter: PayswapInstalledReadAdapter;
      readonly connectionId: string;
      readonly operation: typeof PAYSWAP_PAYMENT_LOOKUP.operation;
      readonly profile: typeof PAYSWAP_PAYMENT_LOOKUP.profile;
      readonly fields: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "refused";
      readonly refusal: {
        readonly code: PayswapInstalledReadRefusalCode;
        readonly message: string;
      };
    };

/**
 * The lookup's wire as the broker answers it: the read under its own kind, and a refusal
 * with its one true sentence. A refusal from the reader is the arm's own typed refusal,
 * never one of the broker's three codes and never an error.
 */
export function payswapAdapterLookupData(value: PayswapAdapterLookupValue): PayswapAdapterLookupData {
  return value.kind === "read"
    ? {
        kind: "lookup",
        adapter: value.adapter,
        connectionId: value.connectionId,
        operation: value.operation,
        profile: value.profile,
        fields: value.fields,
      }
    : { kind: "refused", refusal: { code: value.code, message: PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES[value.code] } };
}
