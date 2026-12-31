/**
 * PaySwap P8.3 — the registration loop that keeps the write registry in step with the
 * active set of installed releases.
 *
 * Law: CONTRACT.md "P8.3 · A write through an installed release — The registration loop,
 * and the permission before planning". Violating any rule below is an implementation defect.
 *
 * 1. **Asked again on every build.** The host calls this each time it builds its write
 *    registry — at planning, again at dispatch and again before a read back — over the
 *    record's active set at that moment. Nothing is subscribed, cached or kept between
 *    calls: a release paused, updated, revoked or removed between two builds is absent from
 *    the second, exactly as it is absent from the next read.
 * 2. **One adapter per active release.** For every release the record reports active, the
 *    write adapter is assembled and registered when it answers `adapter`. What answers
 *    `none` — nothing this host serves — or `not-running` registers nothing, so no plan is
 *    ever approved for it. A host that supplies no write transports registers none.
 * 3. **Eligibility is not authorization.** Registering an adapter declares what may be
 *    planned for a provider. The account's permission, the planning gate, the grant and the
 *    merchant's approval each decide separately what runs.
 */

import type {
  PayswapExtensionReleaseRef,
  PayswapOperationId,
} from "@zcode/shared/payswap";
import {
  comparePayswapAmount,
  compilePayswapInstalledRelease,
  payswapToMinorUnits,
  type PayswapAdapterDestination,
  type PayswapProviderAdapter,
  type PayswapProviderAdapterRegistry,
} from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./accounts/connectionRecordStore.js";
import type { PayswapInstalledServiceAccounts } from "./accounts/installedAdapterAccounts.js";
import {
  payswapInstalledWriteLimitMinor,
  readPayswapInstalledAccountWriteEvidence,
} from "./installedEligibility.js";
import type {
  PayswapInstalledAdapterReader,
  PayswapInstalledAdapterReaderDependencies,
} from "./installedAdapterReader.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import {
  createPayswapInstalledWriteAdapter,
  type PayswapInstalledWriteAdapterDependencies,
  type PayswapInstalledWritePermission,
  type PayswapProfileWriteTransport,
} from "./installedWriteAdapter.js";

/**
 * The host's installed write path: the record, the catalogue's bindings, the account half
 * and the reader's lookup — the same ones the read uses — the write transports the host
 * can serve, the host's table of services, and the connection records. Assembled by the
 * account runtime from what the host supplied. The services and the records are here for
 * the eligibility reader, which asks the provider again (`installedEligibility.ts`).
 */
export interface PayswapInstalledWritePath {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve" | "activeReleases">;
  readonly catalogue: readonly PayswapAdapterDestination[];
  readonly writeTransports: readonly PayswapProfileWriteTransport[];
  readonly services: readonly PayswapInstalledServiceAccounts[];
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "find">;
  readonly accounts: PayswapInstalledAdapterReaderDependencies["accounts"];
  readonly lookup: PayswapInstalledAdapterReader["lookup"];
}

/** What the loop registered for one provider: its adapter and the question asked before planning. */
export interface PayswapRegisteredInstalledWrite {
  readonly providerId: string;
  readonly adapter: PayswapProviderAdapter;
  readonly askPermission: (
    operation: PayswapOperationId,
    connectionId?: string,
  ) => Promise<PayswapInstalledWritePermission>;
}

/**
 * Register a write adapter for every active installed release, asked again on every call.
 * `host` carries what only the host can bind: which connected account a dispatched plan
 * names, from its own plan store. Returns what was registered, for the permission question.
 */
export function registerPayswapInstalledWriteAdapters(
  registry: PayswapProviderAdapterRegistry,
  path: PayswapInstalledWritePath,
  host: Pick<PayswapInstalledWriteAdapterDependencies, "captureApproval" | "resolveAccount" | "resolvePlan" | "recordRecovered" | "now"> = {},
): readonly PayswapRegisteredInstalledWrite[] {
  const dependencies: PayswapInstalledWriteAdapterDependencies = { ...path, ...host };
  const registered: PayswapRegisteredInstalledWrite[] = [];
  for (const release of path.installedReleases.activeReleases()) {
    const assembly = createPayswapInstalledWriteAdapter(release.ref, dependencies);
    if (assembly.kind !== "adapter") continue;
    registry.register(assembly.adapter);
    registered.push({
      providerId: assembly.adapter.provider,
      adapter: assembly.adapter,
      askPermission: assembly.askPermission,
    });
  }
  return registered;
}

/**
 * The account's permission for one write of one installed provider, asked before anything is
 * planned or a card is issued. The release is resolved and compiled again here, as everywhere:
 * a provider that is not running answers `release_not_running`, one that does not serve the
 * write on this host answers `operation_not_served`, and the account's own decisions answer
 * after them. Then the provider is asked what it confirms for the account: a provider that no
 * longer confirms it, or that confirmed no currency for the write, refuses; and when the amount
 * is known, the smaller of the policy's limit and the provider's answers. Nothing is sent.
 */
export async function askPayswapInstalledWritePermission(
  path: PayswapInstalledWritePath,
  providerId: string,
  operation: PayswapOperationId,
  connectionId?: string,
  amount?: { readonly value: string; readonly currency: string },
): Promise<PayswapInstalledWritePermission> {
  const current = path.installedReleases.resolve(providerId);
  if (current.kind !== "active") {
    return {
      kind: "refused",
      code: "release_not_running",
      message: `'${providerId}' is not running (${current.state.kind})`,
    };
  }
  const assembly = createPayswapInstalledWriteAdapter(current.release.ref, path);
  if (assembly.kind === "not-running") {
    return { kind: "refused", code: assembly.code, message: assembly.detail };
  }
  if (assembly.kind === "none") {
    return {
      kind: "refused",
      code: "operation_not_served",
      message: `${operation} is not a write this release serves on this host`,
    };
  }
  const permission = await assembly.askPermission(operation, connectionId);
  if (permission.kind === "refused") return permission;

  // What the provider confirms for this account, asked again now.
  const account = connectionId ?? (await onlyAccount(path, providerId));
  if (account === undefined) {
    return {
      kind: "refused",
      code: "account_not_connected",
      message: `'${providerId}': no connected account is permitted for this write`,
    };
  }
  const evidenced = await readPayswapInstalledAccountWriteEvidence(path, account);
  if (evidenced === null) {
    return {
      kind: "refused",
      code: "account_not_connected",
      message: `'${assembly.serves[0]?.operation.profile ?? providerId}': the provider no longer confirms the account, or confirmed nothing it can collect in`,
    };
  }
  const compiled = compilePayswapInstalledRelease(current.release, path.catalogue);
  const entry = evidenced.evidence.operations.find((candidate) => candidate.operation === operation);
  if (compiled.kind === "refused" || entry === undefined || entry.status !== "enabled") {
    return {
      kind: "refused",
      code: "operation_not_served",
      message: entry?.reason ?? `${operation} is not evidenced for this account by its provider`,
    };
  }
  if (amount === undefined) return { kind: "permitted" };
  const limit = payswapInstalledWriteLimitMinor(compiled.adapter, evidenced);
  if (limit === null) return { kind: "permitted" };
  const minor = payswapToMinorUnits(amount);
  if (!minor.ok) {
    return {
      kind: "refused",
      code: "amount_conversion_refused",
      message: `${amount.value} ${amount.currency} cannot be sent as this profile's amount (${minor.code})`,
    };
  }
  if (comparePayswapAmount(minor.value, limit) > 0) {
    return {
      kind: "refused",
      code: "amount_over_release_limit",
      message: `${minor.value} ${amount.currency} is over the ${limit} this release and the provider permit for one write`,
    };
  }
  return { kind: "permitted" };
}

/** The one connected account of a provider, when the question named none. */
async function onlyAccount(path: PayswapInstalledWritePath, providerId: string): Promise<string | undefined> {
  const resolved = await path.accounts.connected(providerId);
  return resolved.kind === "account" ? resolved.account.connectionId : undefined;
}

/** What an approval of an installed provider's write names: the release and the installation it was reviewed under. */
export interface PayswapInstalledApprovalBinding {
  readonly release: PayswapExtensionReleaseRef;
  /** Absent when the provider was never removed or revoked — the installation that was never ended. */
  readonly consentBarrier?: number;
}

/**
 * What a card for a namespaced provider's write must name, read from the record now: the
 * running release and its barrier, or null when the release is not running. Asked once,
 * after the permission and before the card (shared CONTRACT, "The release a write is
 * approved under"); it decides nothing and sends nothing.
 */
export function readPayswapInstalledApprovalBinding(
  path: Pick<PayswapInstalledWritePath, "installedReleases">,
  providerId: string,
): PayswapInstalledApprovalBinding | null {
  const current = path.installedReleases.resolve(providerId);
  if (current.kind !== "active") return null;
  return {
    release: current.release.ref,
    ...(current.consentBarrier === 0 ? {} : { consentBarrier: current.consentBarrier }),
  };
}

/**
 * How the running release reaches its provider, for the card's environment line: a simulated
 * adapter — one the host's catalogue marks as reaching no network — is "simulated"; any other
 * installed release is a test provider. Null when the release is not running.
 */
export function readPayswapInstalledReleaseEnvironment(
  path: Pick<PayswapInstalledWritePath, "installedReleases" | "catalogue">,
  providerId: string,
): "simulated" | "test" | null {
  const current = path.installedReleases.resolve(providerId);
  if (current.kind !== "active") return null;
  const entry = path.catalogue.find((candidate) => candidate.bindingDigest === current.release.bindingDigest);
  return entry?.simulated ? "simulated" : "test";
}
