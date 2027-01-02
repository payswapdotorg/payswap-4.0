/**
 * PaySwap P8.3 — a read executed through an installed release.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Reads through an installed release".
 * Law: CONTRACT.md "P8.3 · Reads through an installed release". Violating any rule
 * below is an implementation defect.
 *
 * 1. **Resolved on every call.** The release is read from the durable store and
 *    verified again under the current trust anchors, time and platform before
 *    anything else. Absent, paused, revoked, removed or no longer verifiable is a
 *    typed refusal that reaches no account and no transport.
 * 2. **Three decisions, asked separately.** Installation permits nothing by itself.
 *    A read needs the installed release, an account connected to that provider,
 *    and that account's own consent to this operation for this exact release.
 *    None is inferred from another.
 * 3. **The release narrows.** Only a requested operation runs. Only requested
 *    inputs are passed; anything else is refused. Only requested outputs are
 *    returned: what the provider said beyond them is dropped here, by the
 *    catalogue's field rules.
 * 4. **The host carries the provider.** The transport is the host's, selected by
 *    the service and profile of the compiled adapter and matching its simulated
 *    mark. Nothing executable comes from the release.
 * 5. **Sandbox means test.** A sandbox release runs only against a test-mode account.
 * 6. **Honest about simulation.** A simulated result says so.
 * 7. **No secrets, no throws.** The transport holds the account; this module holds
 *    its id. A transport that throws is `provider_read_failed`.
 * 8. **The answer is about what was asked, and still allowed.** A reply is returned
 *    only if its reference is the one asked for, and only if the release, the account
 *    and the account's permission are unchanged at dispatch and on return. A release
 *    that changed while the request ran is `extension_changed` — it verifies, and
 *    nothing is wrong with it; a reply about another payment is `result_not_permitted`.
 */

import {
  PAYSWAP_PAYMENT_LOOKUP,
  PAYSWAP_WRITE_OPERATION_VERBS,
  compilePayswapInstalledRelease,
  parsePayswapProviderId,
  projectPayswapProfileFields,
  resolvePayswapProviderProfile,
  type PayswapAdapterDestination,
  type PayswapCompiledAdapter,
  type PayswapCompiledOperation,
  type PayswapInstalledReadRefusalCode,
  type PayswapInstalledReadResult,
  type PayswapProviderProfileId,
} from "@zcode/shared/payswap";
import type {
  PayswapInstalledReleaseState,
  PayswapInstalledReleaseStore,
} from "./installedReleaseStore.js";

/** The account an installed adapter may act for. The transport holds its credentials; this never does. */
export interface PayswapInstalledAdapterAccount {
  readonly connectionId: string;
  readonly mode: "test" | "live";
}

/** What the account half answers when asked for the account of a provider. */
export type PayswapInstalledAccountResolution =
  | { readonly kind: "account"; readonly account: PayswapInstalledAdapterAccount }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly count: number };

/** What the host transport receives: the compiled adapter, the one operation, its projected inputs, the account. */
export interface PayswapProfileReadRequest {
  readonly adapter: PayswapCompiledAdapter;
  readonly operation: PayswapCompiledOperation;
  readonly inputs: Readonly<Record<string, string>>;
  readonly account: PayswapInstalledAdapterAccount;
}

/**
 * One host-owned transport: how a service serves one profile. Assembled by the host;
 * the distributable build registers no simulated entry.
 */
export interface PayswapProfileReadTransport {
  readonly service: string;
  readonly profile: PayswapProviderProfileId;
  readonly simulated: boolean;
  readonly read: (request: PayswapProfileReadRequest) => Promise<Readonly<Record<string, unknown>>>;
}

export interface PayswapInstalledAdapterReaderDependencies {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">;
  /** Supplied by the host assembly. An installed release compiles only against it. */
  readonly catalogue: readonly PayswapAdapterDestination[];
  /** Supplied by the host assembly: one per service and profile it can serve. */
  readonly transports: readonly PayswapProfileReadTransport[];
  readonly accounts: {
    /** The connected account of this provider: the one named, or the only one. */
    readonly connected: (
      providerId: string,
      connectionId?: string,
    ) => Promise<PayswapInstalledAccountResolution>;
    /** Whether that account's own decision permits this operation for this exact release. */
    readonly consents: (input: {
      readonly account: PayswapInstalledAdapterAccount;
      readonly adapter: PayswapCompiledAdapter;
      readonly operation: PayswapCompiledOperation;
      readonly consentBarrier: number;
    }) => Promise<boolean>;
  };
}

// The refusal vocabulary and the shape of a read are the wire law, shared with the New Task
// face: `adapter-read.ts` in shared. Nothing here widens either.

export interface PayswapInstalledReadInput {
  readonly providerId: string;
  readonly operation: string;
  readonly fields: Readonly<Record<string, unknown>>;
  /** Name the account when the provider has more than one. */
  readonly connectionId?: string;
}

/** A payment looked up by reference. The catalogue fixes the operation; there is nothing else to choose. */
export interface PayswapInstalledLookupInput {
  readonly providerId: string;
  readonly paymentReference: string;
  /** Name the account when the provider has more than one. */
  readonly connectionId?: string;
}

/**
 * The answer to a lookup: the read under the catalogue's own operation and profile, or a
 * refusal. Narrower than a read on purpose — it is what may cross the bridge as a lookup.
 */
export type PayswapInstalledLookupResult =
  | (Extract<PayswapInstalledReadResult, { readonly kind: "read" }> & {
      readonly operation: typeof PAYSWAP_PAYMENT_LOOKUP.operation;
      readonly profile: typeof PAYSWAP_PAYMENT_LOOKUP.profile;
    })
  | Extract<PayswapInstalledReadResult, { readonly kind: "refused" }>;

export interface PayswapInstalledAdapterReader {
  readonly read: (input: PayswapInstalledReadInput) => Promise<PayswapInstalledReadResult>;
  /**
   * The same read under the catalogue's own lookup profile, with the reference as its one
   * input. The same three decisions, the same narrowing, the same refusals.
   */
  readonly lookup: (input: PayswapInstalledLookupInput) => Promise<PayswapInstalledLookupResult>;
}

const refused = (
  code: PayswapInstalledReadRefusalCode,
  detail: string,
): Extract<PayswapInstalledReadResult, { readonly kind: "refused" }> => ({
  kind: "refused",
  code,
  detail,
});

function inactiveCode(state: PayswapInstalledReleaseState): PayswapInstalledReadRefusalCode {
  switch (state.kind) {
    case "absent":
      return "extension_absent";
    case "paused":
      return "extension_paused";
    case "revoked":
      return "extension_revoked";
    case "removed":
      return "extension_removed";
    case "active":
      return "extension_unverifiable";
  }
}

export function createPayswapInstalledAdapterReader(
  dependencies: PayswapInstalledAdapterReaderDependencies,
): PayswapInstalledAdapterReader {
  const transports = [...dependencies.transports];
  const catalogue = [...dependencies.catalogue];

  async function read(input: PayswapInstalledReadInput): Promise<PayswapInstalledReadResult> {
    const { providerId, operation: requested } = input;
    const identity = parsePayswapProviderId(providerId);
    if (identity === null || identity.kind !== "extension") {
      return refused("provider_not_extension", `${providerId} is not an installed adapter`);
    }
    const resolved = dependencies.installedReleases.resolve(providerId);
    if (resolved.kind !== "active") {
      return refused(inactiveCode(resolved.state), `${providerId} is ${resolved.state.kind}`);
    }
    const compiled = compilePayswapInstalledRelease(resolved.release, catalogue);
    if (compiled.kind === "refused") {
      return refused("adapter_unavailable", `${providerId} is installed but cannot run (${compiled.code})`);
    }
    const { adapter } = compiled;
    const operation = adapter.operations.find((candidate) => candidate.operation === requested);
    if (operation === undefined) {
      return refused("operation_not_permitted", `${requested} is not permitted for ${providerId}`);
    }
    const verb = requested.slice(requested.indexOf(".") + 1);
    if ((PAYSWAP_WRITE_OPERATION_VERBS as readonly string[]).includes(verb)) {
      return refused("write_not_served", `${requested} moves money and never runs through a read`);
    }
    for (const name of Object.keys(input.fields)) {
      if (!operation.inputs.includes(name)) {
        return refused("input_not_permitted", `${name} is not an input this release requests`);
      }
    }
    const profile = resolvePayswapProviderProfile(operation.profile);
    if (profile === null) return refused("adapter_unavailable", `${operation.profile} is not a reviewed profile`);
    const projectedInputs = projectPayswapProfileFields({
      profile,
      side: "inputs",
      selectedFields: operation.inputs,
      values: input.fields,
    });
    if (projectedInputs.kind === "refused") {
      return refused("input_invalid", projectedInputs.issue.detail);
    }
    const lookup = operation.profile === PAYSWAP_PAYMENT_LOOKUP.profile;
    const reference = projectedInputs.fields[PAYSWAP_PAYMENT_LOOKUP.input];
    if (lookup && !reference?.trim()) {
      return refused("input_invalid", "A payment reference is required.");
    }
    // No asynchronous work between this check and dispatch or publication.
    const sequence = resolved.sequence;
    function releaseChanged() {
      const current = dependencies.installedReleases.resolve(providerId);
      if (current.kind !== "active") {
        return refused(inactiveCode(current.state), `${providerId} is ${current.state.kind}`);
      }
      return current.sequence === sequence
        ? undefined
        : refused("extension_changed", "The adapter changed during this request.");
    }
    const requestedAccount = input.connectionId;
    const resolvedAccount = await dependencies.accounts.connected(adapter.providerId, requestedAccount);
    if (resolvedAccount.kind === "none") {
      return refused("account_not_connected", `no connected account of ${providerId} answers to this request`);
    }
    if (resolvedAccount.kind === "ambiguous") {
      return refused(
        "account_ambiguous",
        `${providerId} has ${resolvedAccount.count} connected accounts; name the account to use`,
      );
    }
    const account = resolvedAccount.account;
    if (requestedAccount !== undefined && requestedAccount !== account.connectionId) {
      return refused("account_not_connected", "The requested account is not connected.");
    }
    if (adapter.mode === "sandbox" && account.mode !== "test") {
      return refused("account_mode_mismatch", `${providerId} is a sandbox release and runs only against a test account`);
    }
    const decision = { account, adapter, operation, consentBarrier: resolved.consentBarrier };
    const consented = await dependencies.accounts.consents(decision);
    const beforeDispatch = releaseChanged();
    if (beforeDispatch) return beforeDispatch;
    if (!consented) {
      return refused("account_not_consented", `the account has not permitted ${requested} for ${providerId}`);
    }
    const transport = transports.find(
      (candidate) =>
        candidate.service === adapter.service &&
        candidate.profile === operation.profile &&
        candidate.simulated === adapter.simulated,
    );
    if (transport === undefined) {
      return refused("transport_unavailable", `this host cannot reach ${adapter.service}`);
    }
    let raw: Readonly<Record<string, unknown>>;
    try {
      raw = await transport.read({ adapter, operation, inputs: projectedInputs.fields, account });
    } catch {
      return refused("provider_read_failed", `${adapter.service} did not answer`);
    }
    // A reply in flight is no longer usable if the account or its permission changed.
    const latest = await dependencies.accounts.connected(providerId, account.connectionId);
    if (
      latest.kind !== "account" ||
      latest.account.connectionId !== account.connectionId ||
      latest.account.mode !== account.mode
    ) {
      return refused("account_not_connected", "The account changed during this request.");
    }
    const stillPermitted = await dependencies.accounts.consents(decision);
    const beforeDisplay = releaseChanged();
    if (beforeDisplay) return beforeDisplay;
    if (!stillPermitted) {
      return refused("account_not_consented", "The account no longer permits this operation.");
    }
    const projectedOutputs = projectPayswapProfileFields({
      profile,
      side: "outputs",
      selectedFields: operation.outputs,
      values: raw,
    });
    if (projectedOutputs.kind === "refused") {
      return refused("result_not_permitted", projectedOutputs.issue.detail);
    }
    if (lookup && projectedOutputs.fields.reference !== reference) {
      return refused("result_not_permitted", "The provider returned a different payment reference.");
    }
    return {
      kind: "read",
      adapter: {
        providerId: adapter.providerId,
        version: adapter.release.version,
        revision: adapter.release.policyRevision,
        policyDigest: adapter.policyDigest,
        simulated: adapter.simulated,
      },
      connectionId: account.connectionId,
      operation: operation.operation,
      profile: operation.profile as import("@zcode/shared/payswap").PayswapProviderProfileId,
      fields: projectedOutputs.fields,
    };
  }

  /** The catalogue's own lookup: the operation and the one input are the profile's, never a caller's. */
  async function lookup(input: PayswapInstalledLookupInput): Promise<PayswapInstalledLookupResult> {
    const result = await read({
      providerId: input.providerId,
      operation: PAYSWAP_PAYMENT_LOOKUP.operation,
      fields: { [PAYSWAP_PAYMENT_LOOKUP.input]: input.paymentReference },
      ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
    });
    if (result.kind === "refused") return result;
    // The catalogue binds one operation to one profile, so this cannot happen while it does.
    // It is proved, never cast: anything else is not a lookup and does not leave as one.
    if (result.operation !== PAYSWAP_PAYMENT_LOOKUP.operation || result.profile !== PAYSWAP_PAYMENT_LOOKUP.profile) {
      return refused("adapter_unavailable", `${result.operation} under ${result.profile} is not the catalogue's lookup`);
    }
    return {
      kind: "read",
      adapter: result.adapter,
      connectionId: result.connectionId,
      operation: result.operation,
      profile: result.profile,
      fields: result.fields,
    };
  }

  return { read, lookup };
}
