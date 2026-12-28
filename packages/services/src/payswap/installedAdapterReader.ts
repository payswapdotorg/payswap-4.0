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
 */

import {
  PAYSWAP_WRITE_OPERATION_VERBS,
  compilePayswapInstalledRelease,
  parsePayswapProviderId,
  projectPayswapProfileFields,
  resolvePayswapProviderProfile,
  type PayswapAdapterDestination,
  type PayswapCompiledAdapter,
  type PayswapCompiledOperation,
  type PayswapOperationId,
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
    }) => Promise<boolean>;
  };
}

export const PAYSWAP_INSTALLED_READ_REFUSAL_CODES = [
  /** Not a namespaced provider id: this reader serves installed adapters only. */
  "provider_not_extension",
  "extension_absent",
  "extension_paused",
  "extension_revoked",
  "extension_removed",
  /** Installed and not stopped by the user, but it no longer verifies: policy expired, anchor withdrawn, platform changed, store tampered. */
  "extension_unverifiable",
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

export interface PayswapInstalledReadInput {
  readonly providerId: string;
  readonly operation: string;
  readonly fields: Readonly<Record<string, unknown>>;
  /** Name the account when the provider has more than one. */
  readonly connectionId?: string;
}

export type PayswapInstalledReadResult =
  | {
      readonly kind: "read";
      readonly adapter: {
        readonly providerId: string;
        readonly version: string;
        readonly revision: number;
        readonly policyDigest: string;
        readonly simulated: boolean;
      };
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

export interface PayswapInstalledAdapterReader {
  readonly read: (input: PayswapInstalledReadInput) => Promise<PayswapInstalledReadResult>;
}

const refused = (code: PayswapInstalledReadRefusalCode, detail: string): PayswapInstalledReadResult => ({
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
    const resolvedAccount = await dependencies.accounts.connected(adapter.providerId, input.connectionId);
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
    if (adapter.mode === "sandbox" && account.mode !== "test") {
      return refused("account_mode_mismatch", `${providerId} is a sandbox release and runs only against a test account`);
    }
    const consented = await dependencies.accounts.consents({ account, adapter, operation });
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
    const projectedOutputs = projectPayswapProfileFields({
      profile,
      side: "outputs",
      selectedFields: operation.outputs,
      values: raw,
    });
    if (projectedOutputs.kind === "refused") {
      return refused("result_not_permitted", projectedOutputs.issue.detail);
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
      profile: operation.profile,
      fields: projectedOutputs.fields,
    };
  }

  return { read };
}
