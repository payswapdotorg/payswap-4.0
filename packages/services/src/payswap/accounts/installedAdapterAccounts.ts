/**
 * PaySwap P8.3 — an account connected to an installed adapter.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Account consent for an installed adapter".
 * Law: CONTRACT.md "P8.3 · Account consent". Violating any rule below is an
 * implementation defect.
 *
 * 1. **Only a running adapter gets an account.** The release is resolved from the
 *    durable store and compiled again at every step: absent, paused, revoked,
 *    removed or no longer verifiable answers `adapter_not_running` and writes nothing.
 * 2. **Installation grants nothing.** Connecting is its own decision, made per
 *    operation. What is recorded is the compiled adapter's own fields for the
 *    operations the user enabled, never anything a caller claims about fields.
 * 3. **The provider confirms the account.** As for a built-in provider, a connection
 *    is `connected` only when the service verifies it. For a simulated service that is
 *    the controlled provider's own answer.
 * 4. **Consent before record.** A consent without its connection counts for nothing;
 *    a connection without its consent would be a grant nobody made.
 * 5. **Sandbox means test.** A sandbox release holds test accounts only.
 * 6. **No secrets here.** This arm stores no credential. A real service authenticates
 *    through its reviewed host profile, not through this module.
 * 7. Refusals use the account service's closed vocabulary and never write.
 */

import {
  compilePayswapInstalledRelease,
  coversPayswapAdapterConsent,
  isPayswapExtensionProviderId,
  mintPayswapConnectionId,
  payswapConnectionRecordSchema,
  projectPayswapConnectionStatus,
  selectPayswapAdapterConsent,
  type PayswapAccountRefusalCode,
  type PayswapAdapterConsentOperation,
  type PayswapAdapterDestination,
  type PayswapCompiledAdapter,
  type CustomPspConnectCredentials,
  type PayswapConnectResult,
  type PayswapConnectionRecord,
  type PayswapRefreshResult,
} from "@zcode/shared/payswap";
import type { PayswapAdapterConsentStore } from "../adapterConsentStore.js";
import type { PayswapInstalledAdapterReaderDependencies } from "../installedAdapterReader.js";
import type { PayswapInstalledReleaseStore, PayswapResolveResult } from "../installedReleaseStore.js";
import type { PayswapConnectionRecordStore } from "./connectionRecordStore.js";

/**
 * How the provider confirms an account of this service. A verified answer names the account
 * and may say what it confirms the account supports — its currencies (ISO 4217, upper case),
 * its country (ISO 3166-1 alpha-2) and the most it may move in one write, in minor units. What
 * the provider does not confirm, nothing else may supply: an installed adapter's write
 * eligibility is derived from this answer, never from its definition (services CONTRACT, "The
 * capability record of an installed adapter's account").
 */
export type PayswapInstalledServiceVerification =
  | {
      readonly kind: "verified";
      readonly providerAccountId: string;
      readonly paymentOwner?: string;
      readonly currencies?: readonly string[];
      readonly country?: string;
      readonly maxAmountMinor?: string;
    }
  | { readonly kind: "auth-failed" }
  | { readonly kind: "unavailable"; readonly detail: string };

/** What the host can do for one service: hold its accounts and confirm them. Assembled by the host. */
export interface PayswapInstalledServiceAccounts {
  readonly service: string;
  readonly simulated: boolean;
  readonly provision?: (input: {
    readonly adapter: PayswapCompiledAdapter;
    readonly credentials: CustomPspConnectCredentials;
    readonly sequence: number;
  }) => Promise<
    | {readonly ok:true; readonly verification: Extract<PayswapInstalledServiceVerification, {kind:"verified"}>}
    | {readonly ok:false; readonly code:PayswapAccountRefusalCode; readonly message:string}
  >;
  readonly verify: (account: {
    readonly adapter?: PayswapCompiledAdapter;
    readonly connectionId: string;
    readonly mode: "test" | "live";
  }) => Promise<PayswapInstalledServiceVerification>;
}

export interface PayswapInstalledAdapterAccountsDependencies {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">;
  /** Supplied by the host assembly. An installed release compiles only against it. */
  readonly catalogue: readonly PayswapAdapterDestination[];
  /** Supplied by the host assembly: one per service whose accounts it can hold. */
  readonly services: readonly PayswapInstalledServiceAccounts[];
  /** The one connection ledger. This arm is a writer of it only through the account service. */
  readonly connectionStore: PayswapConnectionRecordStore;
  readonly consents: PayswapAdapterConsentStore;
  readonly now?: () => string;
  readonly mintConnectionId?: () => string;
}

export interface PayswapInstalledAdapterAccounts {
  /** The account half the reader asks. */
  readonly accounts: PayswapInstalledAdapterReaderDependencies["accounts"];
  /** Null means a new vault connection is needed. An empty array just means no active grant. */
  readonly enabledOperations: (record: PayswapConnectionRecord) => string[] | null;
  readonly connect: (input: {
    readonly providerId: string;
    readonly displayName?: string;
    readonly sourceConnectionId?: string;
    readonly customPspCredentials?: CustomPspConnectCredentials;
    readonly enabledOperations: readonly string[];
    readonly expectedSequence?: number;
  }) => Promise<PayswapConnectResult>;
  readonly consent: (input: {
    readonly connectionId: string;
    readonly enabledOperations: readonly string[];
    readonly expectedSequence?: number;
    /** A new name for the account, when the merchant gives one; otherwise it keeps its name. */
    readonly displayName?: string;
  }) => Promise<PayswapConnectResult>;
  readonly refreshEvidence: (record: PayswapConnectionRecord) => Promise<PayswapRefreshResult>;
}

type Running =
  | {
      readonly kind: "compiled";
      readonly adapter: PayswapCompiledAdapter;
      readonly sequence: number;
      readonly consentBarrier: number;
    }
  | { readonly kind: "refused"; readonly code: PayswapAccountRefusalCode; readonly message: string };

const refusedResult = (code: PayswapAccountRefusalCode, message: string): PayswapConnectResult => ({
  kind: "refused",
  refusal: { code, message },
});

const selectionMessage = (selection: { readonly code: string; readonly operation?: string }): string =>
  selection.code === "empty"
    ? "Enable at least one operation for this account."
    : selection.code === "duplicate_operation"
      ? `'${selection.operation ?? ""}' was enabled more than once.`
      : `'${selection.operation ?? ""}' is not an operation this release requests.`;

/**
 * Why the adapter is not running, in its own terms. `resolve` keeps an installed release `active`
 * even when this host can no longer verify it, so the state alone would there say the opposite of
 * the truth: the lifecycle states explain themselves, everything else is explained by its issues.
 */
function notRunningMessage(providerId: string, resolved: Extract<PayswapResolveResult, { kind: "inactive" }>): string {
  const id = `'${providerId}'`;
  const reasons = resolved.issues.map((issue) => issue.detail).join("; ");
  switch (resolved.state.kind) {
    case "absent":
      return `${id} is not running because ${reasons}.`;
    case "paused":
      return `${id} is not running because it is paused. Resume it first.`;
    case "revoked":
      return resolved.state.by === "user"
        ? `${id} is not running because you revoked it. Reinstall it first.`
        : `${id} is not running because its release was revoked by policy. Reinstall it first.`;
    case "removed":
      return `${id} is not running because it is removed. Reinstall it first.`;
    case "active":
      return `${id} is installed but cannot run here: ${reasons}.`;
  }
}

export function createPayswapInstalledAdapterAccounts(
  dependencies: PayswapInstalledAdapterAccountsDependencies,
): PayswapInstalledAdapterAccounts {
  const { connectionStore, consents } = dependencies;
  const catalogue = [...dependencies.catalogue];
  const services = [...dependencies.services];
  const now = dependencies.now ?? (() => new Date().toISOString());
  const mintConnectionId = dependencies.mintConnectionId ?? mintPayswapConnectionId;

  /** Resolve and compile again, as for every use: only a running adapter has accounts. */
  function running(providerId: string): Running {
    const resolved = dependencies.installedReleases.resolve(providerId);
    if (resolved.kind !== "active") {
      return { kind: "refused", code: "adapter_not_running", message: notRunningMessage(providerId, resolved) };
    }
    const compiled = compilePayswapInstalledRelease(resolved.release, catalogue);
    if (compiled.kind === "refused") {
      return {
        kind: "refused",
        code: "unsupported_provider",
        message: `'${providerId}' is installed but cannot run on this host (${compiled.code}).`,
      };
    }
    return { kind: "compiled", adapter: compiled.adapter, sequence: resolved.sequence, consentBarrier: resolved.consentBarrier };
  }

  function serviceFor(adapter: PayswapCompiledAdapter): PayswapInstalledServiceAccounts | undefined {
    return services.find(
      (candidate) => candidate.service === adapter.service && candidate.simulated === adapter.simulated,
    );
  }

  /** Ask the provider; a throwing verification is an unavailable one, never a failure of the account. */
  async function verify(
    service: PayswapInstalledServiceAccounts,
    account: { readonly connectionId: string; readonly mode: "test" | "live"; readonly adapter?: PayswapCompiledAdapter },
  ): Promise<PayswapInstalledServiceVerification> {
    try {
      return await service.verify(account);
    } catch (error) {
      return { kind: "unavailable", detail: (error as Error).message };
    }
  }

  function activeGrant(connectionId: string, providerId: string, barrier: number) {
    const current = consents.current(connectionId);
    if (current.kind !== "consent" || current.consent.providerId !== providerId) return undefined;
    return (current.consent.consentBarrier ?? 0) === barrier ? current.consent : undefined;
  }

  const stale = () => refusedResult("adapter_not_running", "The adapter changed. Review its current permissions again.");

  function grant(
    adapter: PayswapCompiledAdapter,
    connectionId: string,
    operations: readonly PayswapAdapterConsentOperation[],
    consentBarrier: number,
  ): void {
    const result = consents.grant({
      connectionId,
      providerId: adapter.providerId,
      operations,
      ...(consentBarrier > 0 ? { consentBarrier } : {}),
      policyDigest: adapter.policyDigest,
      policyRevision: adapter.release.policyRevision,
      grantedAt: now(),
    });
    if (result.kind === "refused") {
      throw new Error(
        `the adapter consent store refused a decision that passed the law: ${result.issues.map((issue) => issue.code).join(", ")}`,
      );
    }
  }

  async function connectAccount(input: Parameters<PayswapInstalledAdapterAccounts["connect"]>[0]): Promise<PayswapConnectResult> {
    const current = running(input.providerId);
    if (current.kind === "refused") return refusedResult(current.code, current.message);
    if (input.expectedSequence !== undefined && input.expectedSequence !== current.sequence) return stale();
    const { adapter } = current;
    const service = serviceFor(adapter);
    if (service === undefined) {
      return refusedResult(
        "unsupported_provider",
        `This host cannot hold accounts for ${adapter.service}.`,
      );
    }
    const selection = selectPayswapAdapterConsent(adapter, input.enabledOperations);
    if (selection.kind === "refused") return refusedResult("validation_failed", selectionMessage(selection));
    if (adapter.customPsp && input.sourceConnectionId) {
      return refusedResult("validation_failed", "This provider requires its own reviewed sandbox credential.");
    }
    if (!adapter.customPsp && service.simulated === Boolean(input.sourceConnectionId)) {
      return refusedResult("validation_failed", service.simulated
        ? "A simulated adapter cannot use a credential connection."
        : "Select a connected test account for this provider.");
    }
    const connectionId = mintConnectionId();
    const at = now();
    let record: PayswapConnectionRecord;
    try {
      record = payswapConnectionRecordSchema.parse({
        connectionId,
        providerId: adapter.providerId,
        mode: "test",
        displayName: input.displayName?.trim() || `${adapter.publisher} ${adapter.release.version} (test)`,
        status: "connected",
        secretKinds: [],
        ...(input.sourceConnectionId ? { sourceConnectionId: input.sourceConnectionId } : {}),
        createdAt: at,
        updatedAt: at,
      });
    } catch (error) {
      return refusedResult("validation_failed", `The connection metadata is invalid: ${(error as Error).message}`);
    }
    if (input.sourceConnectionId) {
      const source = await connectionStore.find(input.sourceConnectionId);
      if (!source || isPayswapExtensionProviderId(source.providerId) || source.mode !== "test" || source.status !== "connected") {
        return refusedResult("validation_failed", "Choose a connected test account.");
      }
    }
    let verification: PayswapInstalledServiceVerification;
    if (adapter.customPsp && input.customPspCredentials) {
      if (!service.provision) {
        return refusedResult("read_back_unavailable", "This host cannot store custom adapter credentials.");
      }
      const candidate = await service.provision({ adapter, credentials:input.customPspCredentials, sequence:current.sequence });
      if (!candidate.ok) return refusedResult(candidate.code,candidate.message);
      verification = candidate.verification;
    } else {
      verification = await verify(service, { connectionId: input.sourceConnectionId ?? connectionId, mode: record.mode,
        ...(adapter.customPsp ? {adapter} : {}) });
    }
    if (verification.kind === "auth-failed") {
      return refusedResult("read_back_unavailable", `${adapter.service} did not confirm the account.`);
    }
    if (verification.kind === "unavailable") {
      return refusedResult("read_back_unavailable", verification.detail);
    }
    const latest = dependencies.installedReleases.resolve(adapter.providerId);
    if (latest.kind !== "active" || latest.sequence !== current.sequence) return stale();

    if (input.sourceConnectionId || adapter.customPsp) {
      const bound = payswapConnectionRecordSchema.safeParse({
        ...(adapter.customPsp ? {customPspBinding: adapter.bindingDigest} : {}),
        ...(adapter.customPsp && verification.paymentOwner ? {customPspPaymentOwner: verification.paymentOwner} : {}),
        ...record, verifiedSourceAccountId: verification.providerAccountId,
      });
      if (!bound.success) return refusedResult("read_back_unavailable", "Unable to confirm this merchant.");
      record = bound.data;
    }
    grant(adapter, connectionId, selection.operations, current.consentBarrier);
    await connectionStore.upsert(record);
    return { kind: "connected", connection: projectPayswapConnectionStatus(record) };
  }

  function matchesConnection(record: PayswapConnectionRecord, adapter: PayswapCompiledAdapter) {
    if (!adapter.customPsp) return record.customPspBinding === undefined;
    if (record.customPspBinding !== adapter.bindingDigest) return false;
    // Windows keeps one credential per signed policy. A new policy needs a new connection.
    const previous = consents.current(record.connectionId);
    return previous.kind === "consent" && previous.consent.providerId === adapter.providerId &&
      previous.consent.policyDigest === adapter.policyDigest;
  }

  const connecting = new Set<string>();
  return {
    enabledOperations(record) {
      if (record.status !== "connected") return [];
      const current = running(record.providerId);
      if (current.kind !== "compiled") return [];
      if (!matchesConnection(record, current.adapter)) return current.adapter.customPsp ? null : [];
      const decision = activeGrant(record.connectionId, record.providerId, current.consentBarrier);
      if (!decision) return [];
      return current.adapter.operations
        .filter((operation) => coversPayswapAdapterConsent(decision, operation))
        .map((operation) => operation.operation);
    },

    accounts: {
      async connected(providerId, connectionId) {
        const current = running(providerId);
        const records = (await connectionStore.readAll()).filter(record =>
          record.providerId === providerId &&
          (current.kind === "compiled" ? matchesConnection(record, current.adapter) : !record.customPspBinding));
        if (connectionId !== undefined) {
          const record = records.find((candidate) => candidate.connectionId === connectionId);
          if (record === undefined || record.providerId !== providerId || record.status !== "connected") {
            return { kind: "none" };
          }
          return { kind: "account", account: { connectionId: record.connectionId, mode: record.mode } };
        }
        const matches = records.filter(
          (candidate) => candidate.providerId === providerId && candidate.status === "connected",
        );
        if (matches.length === 0) return { kind: "none" };
        if (matches.length > 1) return { kind: "ambiguous", count: matches.length };
        const only = matches[0]!;
        return { kind: "account", account: { connectionId: only.connectionId, mode: only.mode } };
      },
      // A missing or tampered consent is no consent.
      async consents({ account, adapter, operation, consentBarrier }) {
        const decision = activeGrant(account.connectionId, adapter.providerId, consentBarrier);
        return decision !== undefined && coversPayswapAdapterConsent(decision, operation);
      },
    },

    async connect(input) {
      // 防止两个连接在验证和写入之间互相覆盖同一凭据。
      if (connecting.has(input.providerId)) return stale();
      connecting.add(input.providerId);
      try {
        return await connectAccount(input);
      } finally {
        connecting.delete(input.providerId);
      }
    },

    async consent(input) {
      const record = await connectionStore.find(input.connectionId);
      if (record === null || record.status !== "connected") {
        return refusedResult(
          "unknown_connection",
          `No PaySwap connection exists with id '${input.connectionId}'.`,
        );
      }
      if (!isPayswapExtensionProviderId(record.providerId)) {
        return refusedResult(
          "validation_failed",
          "This connection belongs to a built-in provider; its permission is not selectable.",
        );
      }
      const current = running(record.providerId);
      if (current.kind === "refused") return refusedResult(current.code, current.message);
      if (input.expectedSequence !== undefined && input.expectedSequence !== current.sequence) return stale();
      if (!matchesConnection(record, current.adapter)) return stale();
      const selection = selectPayswapAdapterConsent(current.adapter, input.enabledOperations);
      if (selection.kind === "refused") return refusedResult("validation_failed", selectionMessage(selection));
      // The account's name is the merchant's word for it — what the authorization card shows.
      const displayName = input.displayName?.trim();
      if (input.displayName !== undefined && !displayName) {
        return refusedResult("validation_failed", "The account name cannot be empty.");
      }
      grant(current.adapter, record.connectionId, selection.operations, current.consentBarrier);
      const named =
        displayName !== undefined && displayName !== record.displayName
          ? { ...record, displayName, updatedAt: now() }
          : record;
      if (named !== record) await connectionStore.upsert(named);
      return { kind: "connected", connection: projectPayswapConnectionStatus(named) };
    },

    async refreshEvidence(record) {
      if (record.status === "revoked") {
        return { kind: "revoked", connection: projectPayswapConnectionStatus(record) };
      }
      const current = running(record.providerId);
      // An adapter that is not running says nothing about its account: unknown never flips a status.
      if (current.kind === "refused") return { kind: "refused", refusal: { code: current.code, message: current.message } };
      const service = serviceFor(current.adapter);
      if (service === undefined) {
        return {
          kind: "refused",
          refusal: { code: "read_back_unavailable", message: `This host cannot confirm accounts for ${current.adapter.service}.` },
        };
      }
      const verification = await verify(service, { connectionId: record.connectionId, mode: record.mode,
        ...(current.adapter.customPsp ? {adapter: current.adapter} : {}) });
      if (verification.kind === "unavailable") {
        return { kind: "refused", refusal: { code: "read_back_unavailable", message: verification.detail } };
      }
      if (verification.kind === "auth-failed") {
        if (record.status === "expired") return { kind: "expired", connection: projectPayswapConnectionStatus(record) };
        const expired = payswapConnectionRecordSchema.parse({ ...record, status: "expired", updatedAt: now() });
        await connectionStore.upsert(expired);
        return { kind: "expired", connection: projectPayswapConnectionStatus(expired) };
      }
      if (record.status === "expired") {
        const restored = payswapConnectionRecordSchema.parse({ ...record, status: "connected", updatedAt: now() });
        await connectionStore.upsert(restored);
        return { kind: "verified", connection: projectPayswapConnectionStatus(restored), providerAccountId: verification.providerAccountId };
      }
      return { kind: "verified", connection: projectPayswapConnectionStatus(record), providerAccountId: verification.providerAccountId };
    },
  };
}
