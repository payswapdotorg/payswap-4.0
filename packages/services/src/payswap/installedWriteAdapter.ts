/**
 * PaySwap P8.3 — a write executed through an installed release.
 *
 * Spec: docs/payswap/p9/provider-admission.md "A write through an installed release".
 * Law: CONTRACT.md "P8.3 · A write through an installed release". Violating any rule
 * below is an implementation defect.
 *
 * 1. **Resolved and compiled again on every call.** The release is read from the
 *    durable store and verified again under the current trust anchors, time and
 *    platform before anything else. The adapter serves one release and refuses a plan
 *    approved under any other, before any account or transport is reached. It serves
 *    one installation of it too: the same bytes removed and installed again are
 *    another installation, and a plan approved under another is refused
 *    `installation_changed`.
 * 2. **It declares what it can serve, and nothing else.** A write is served only as a
 *    plan can carry it (the shared law, `describePayswapInstalledWrite`) and only where
 *    the host has a transport for it. What is not served is not declared, so no plan is
 *    approved for it.
 * 3. **The plan is the only source of a write's inputs.** The material inputs are bound
 *    from the approved plan with the one money conversion; nothing else of the plan and
 *    nothing of the provider reaches the transport.
 * 4. **The policy is asked at use.** A sandbox release runs a sandbox plan against a
 *    test account only. An amount over the policy's `maxAmountMinor` is refused. Expiry
 *    is the record's answer: `resolve` verifies the policy's time on every call.
 * 5. **Three decisions, asked separately, before anything is sent:** an account connected
 *    to this provider — the one the plan names — in test mode; that account's consent to
 *    this write for this exact release; and its consent to the lookup, without which the
 *    write could never be read back. The release is asked again after them.
 * 6. **The transport is the host's**, chosen by the compiled service and profile and
 *    matching its simulated mark. Nothing executable comes from the release.
 * 7. **After sending, nothing is a failure.** A transport that throws is `unknown`. An
 *    answer that fails the release's field limits is `unknown`: the request was sent,
 *    and what the provider said beyond the request is dropped. Only the transport's own
 *    refusal — the provider created nothing — is `failed`.
 * 8. **Read back through the release's own read.** The reader's lookup serves the
 *    read-back, so it asks the same three decisions and returns only the requested
 *    fields. A refusal from the read is `unknown`, never a status. Verifying is a
 *    read, not a dispatch: the plan's release and installation may be earlier ones,
 *    and the lookup asks the account for the installation that runs now. A lost
 *    reply is the exception — recovered only under the release and installation
 *    that sent the write.
 * 9. Only host-approved sandbox destinations can deliver a checkout via the leg port.
 * 10. **No secrets.** The transport holds the account; this module holds its id.
 */

import { randomUUID } from "node:crypto";
import {
  validatePayswapCustomerNextAction,
  PAYSWAP_PAYMENT_LOOKUP,
  comparePayswapAmount,
  compilePayswapInstalledRelease,
  describePayswapInstalledWrites,
  parsePayswapExtensionReleaseRef,
  payswapFromMinorUnits,
  payswapToMinorUnits,
  projectPayswapProfileFields,
  resolvePayswapProviderProfile,
  type PayswapAdapterDestination,
  type PayswapCompiledAdapter,
  type PayswapCompiledOperation,
  type PayswapExtensionReleaseRef,
  type PayswapInstalledWriteService,
  type PayswapInstalledWriteUnservedReason,
  type PayswapOperationId,
  type PayswapProviderAdapter,
  type PayswapProviderObjectRef,
  type PayswapProviderProfile,
  type PayswapProviderProfileId,
  type PayswapProviderReadBackRef,
  type PayswapProviderSubmission,
  type PayswapProviderSubmitOutcome,
  type PayswapReadBackOutcome,
} from "@zcode/shared/payswap";
import type {
  PayswapInstalledAdapterAccount,
  PayswapInstalledAdapterReader,
  PayswapInstalledAdapterReaderDependencies,
  PayswapInstalledLookupResult,
} from "./installedAdapterReader.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";

/** What the host transport receives: the compiled adapter, the one write, its bound inputs, the account and the plan's idempotency key. */
export interface PayswapProfileWriteRequest {
  readonly adapter: PayswapCompiledAdapter;
  readonly operation: PayswapCompiledOperation;
  readonly inputs: Readonly<Record<string, string>>;
  readonly account: PayswapInstalledAdapterAccount;
  /** Host-only check, never supplied as a profile field. */
  readonly approvedAmount?: PayswapProviderSubmission["amount"];
  readonly approvedMerchant?: string;
  /** A retry sends the same key, and the provider creates one collection. */
  readonly idempotencyKey: string;
}

/**
 * The transport's answer. `created` carries the provider's fields, and the adapter narrows
 * them. `refused` is the transport's own word that the provider refused the request and
 * created nothing. A transport that cannot tell throws, and the outcome is `unknown`.
 */
export type PayswapProfileWriteAnswer =
  | { readonly kind: "created"; readonly fields: Readonly<Record<string, unknown>> }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly providerStatus?: string;
      readonly message?: string;
    };

/** One host-owned transport: how a service serves one write profile. Assembled by the host. */
export interface PayswapProfileWriteTransport {
  readonly service: string;
  readonly profile: PayswapProviderProfileId;
  readonly simulated: boolean;
  readonly write: (request: PayswapProfileWriteRequest) => Promise<PayswapProfileWriteAnswer>;
  /** Optional read-only key index. A result is a candidate, never proof of settlement. */
  readonly recoverReference?: (request: Pick<PayswapProfileWriteRequest, "account" | "adapter" | "idempotencyKey">) => Promise<string | null>;
}

export interface PayswapInstalledWriteAdapterDependencies {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">;
  /** Supplied by the host assembly. An installed release compiles only against it. */
  readonly catalogue: readonly PayswapAdapterDestination[];
  /** Supplied by the host assembly, before this adapter: one per service and write profile it can serve. */
  readonly writeTransports: readonly PayswapProfileWriteTransport[];
  /** The account half, as for a read: which account is connected, and what it has permitted. */
  readonly accounts: PayswapInstalledAdapterReaderDependencies["accounts"];
  /** The release's own read, for the read back: the reader's `lookup` over this same store and account half. */
  readonly lookup: PayswapInstalledAdapterReader["lookup"];
  /**
   * Which connected account a dispatched plan names. A read back carries only the
   * idempotency key and the object; the host binds this to its plan store. Absent, or
   * unknown to it, no read back is attempted.
   */
  readonly resolveAccount?: (idempotencyKey: string) => { readonly connectionId: string } | null;
  readonly captureApproval?: { readonly key: string; readonly amount: PayswapProviderSubmission["amount"] };
  readonly resolvePlan?: (key: string) => PayswapProviderSubmission | null;
  readonly recordRecovered?: (key: string, ref: PayswapProviderObjectRef, status: string, at: string) => boolean;
  readonly now?: () => number;
}

export const PAYSWAP_INSTALLED_WRITE_FAILURE_CODES = [
  "plan_provider_mismatch",
  "plan_release_mismatch",
  "installation_changed",
  "release_not_running",
  "extension_changed",
  "adapter_unavailable",
  "operation_not_served",
  "capture_method_unsupported",
  "environment_mismatch",
  "amount_required",
  "target_required",
  "amount_conversion_refused",
  "amount_over_release_limit",
  "account_not_connected",
  "account_ambiguous",
  "account_mode_mismatch",
  "account_not_consented",
  "transport_unavailable",
] as const;
export type PayswapInstalledWriteFailureCode = (typeof PAYSWAP_INSTALLED_WRITE_FAILURE_CODES)[number];

/** A write this host does not serve, and the one reason that stops it. */
export interface PayswapUnservedWrite {
  readonly operation: PayswapOperationId;
  readonly reason: PayswapInstalledWriteUnservedReason | "transport_unavailable";
}

/**
 * The account's permission for one write, asked before a plan is approved: permitted, or
 * the one typed reason that stops it. Nothing is sent either way.
 */
export type PayswapInstalledWritePermission =
  | { readonly kind: "permitted" }
  | {
      readonly kind: "refused";
      readonly code: PayswapInstalledWriteFailureCode;
      readonly message: string;
    };

type ServedWrite = Extract<PayswapInstalledWriteService, { readonly kind: "served" }>;

export type PayswapInstalledWriteAssembly =
  | {
      readonly kind: "adapter";
      readonly adapter: PayswapProviderAdapter;
      readonly serves: readonly ServedWrite[];
      /**
       * The account's permission for one write of this release, asked before a plan is
       * approved: the same three decisions `submit` asks, by the same code, with the
       * release asked again. Eligibility is not authorization — a permitted write still
       * passes the planning gate, the grant and the approval.
       */
      readonly askPermission: (
        operation: PayswapOperationId,
        connectionId?: string,
      ) => Promise<PayswapInstalledWritePermission>;
    }
  | { readonly kind: "none"; readonly unserved: readonly PayswapUnservedWrite[] }
  | { readonly kind: "not-running"; readonly code: PayswapInstalledWriteFailureCode; readonly detail: string };

type Running =
  | {
      readonly kind: "running";
      readonly adapter: PayswapCompiledAdapter;
      readonly sequence: number;
      readonly consentBarrier: number;
    }
  | { readonly kind: "not-running"; readonly code: PayswapInstalledWriteFailureCode; readonly detail: string };

type Refusal = { readonly kind: "failed"; readonly code: PayswapInstalledWriteFailureCode; readonly message: string };

const unknown = (note: string): PayswapReadBackOutcome => ({ kind: "unknown", note });

function failed(code: PayswapInstalledWriteFailureCode, message: string): Refusal {
  return { kind: "failed", code, message };
}

function sameRelease(left: PayswapExtensionReleaseRef, right: PayswapExtensionReleaseRef): boolean {
  return (
    left.providerId === right.providerId &&
    left.version === right.version &&
    left.definitionDigest === right.definitionDigest &&
    left.policyRevision === right.policyRevision
  );
}

function describe(release: PayswapExtensionReleaseRef | undefined): string {
  return release === undefined
    ? "no release"
    : `release ${release.providerId}@${release.version} (definition ${release.definitionDigest.slice(0, 12)}, policy revision ${release.policyRevision})`;
}

/**
 * Assemble the write adapter for one installed release: the `PayswapProviderAdapter` the
 * registry holds, or why there is none to register. Nothing is kept between calls: every
 * call asks the record again and compiles again, and the assembly's own compile decides
 * only what the adapter declares.
 */
export function createPayswapInstalledWriteAdapter(
  release: PayswapExtensionReleaseRef,
  dependencies: PayswapInstalledWriteAdapterDependencies,
): PayswapInstalledWriteAssembly {
  const catalogue = [...dependencies.catalogue];
  const transports = [...dependencies.writeTransports];
  const now = dependencies.now ?? Date.now;

  /** The record's answer, compiled: this release, active now — or the refusal that stops here. */
  function running(): Running {
    const current = dependencies.installedReleases.resolve(release.providerId);
    if (current.kind !== "active") {
      return {
        kind: "not-running",
        code: "release_not_running",
        detail: `${describe(release)} is not running (${current.state.kind})`,
      };
    }
    if (!sameRelease(current.release.ref, release)) {
      return {
        kind: "not-running",
        code: "release_not_running",
        detail: `${describe(release)} is no longer the running release of '${release.providerId}'`,
      };
    }
    const compiled = compilePayswapInstalledRelease(current.release, catalogue);
    if (compiled.kind === "refused") {
      return {
        kind: "not-running",
        code: "adapter_unavailable",
        detail: `'${release.providerId}' is installed but cannot run (${compiled.code})`,
      };
    }
    return {
      kind: "running",
      adapter: compiled.adapter,
      sequence: current.sequence,
      consentBarrier: current.consentBarrier,
    };
  }

  const transportFor = (adapter: PayswapCompiledAdapter, operation: PayswapCompiledOperation) =>
    transports.find(
      (candidate) =>
        candidate.service === adapter.service &&
        candidate.profile === operation.profile &&
        candidate.simulated === adapter.simulated,
    );

  /** What this host serves of the compiled release's writes, each with the lookup that reads it back. */
  function servedWrites(adapter: PayswapCompiledAdapter): ServedWrite[] {
    return describePayswapInstalledWrites(adapter).flatMap((entry) =>
      entry.kind === "served" && transportFor(adapter, entry.operation) !== undefined ? [entry] : [],
    );
  }

  /**
   * The three decisions, each asked, with the release asked again once they are answered:
   * the account connected — the one named, or the only one — and in test mode; its consent
   * to the write; its consent to the lookup, without which the write could never be read
   * back. One code answers before planning and at dispatch. Nothing here sends.
   */
  async function decide(
    current: Extract<Running, { readonly kind: "running" }>,
    service: ServedWrite,
    connectionId: string | undefined,
  ): Promise<
    | {
        readonly kind: "permitted";
        readonly account: PayswapInstalledAdapterAccount;
        readonly transport: PayswapProfileWriteTransport;
      }
    | Extract<PayswapInstalledWritePermission, { readonly kind: "refused" }>
  > {
    const { adapter: compiled } = current;
    const { operation, read } = service;
    const sequence = current.sequence;
    const resolvedAccount = await dependencies.accounts.connected(compiled.providerId, connectionId);
    if (resolvedAccount.kind === "none") {
      return {
        kind: "refused",
        code: "account_not_connected",
        message:
          connectionId === undefined
            ? `no account of '${compiled.providerId}' is connected`
            : `no connected account of '${compiled.providerId}' answers to '${connectionId}'`,
      };
    }
    if (resolvedAccount.kind === "ambiguous") {
      return {
        kind: "refused",
        code: "account_ambiguous",
        message: `'${compiled.providerId}' has ${resolvedAccount.count} connected accounts and the plan names none of them`,
      };
    }
    const account = resolvedAccount.account;
    if (connectionId !== undefined && account.connectionId !== connectionId) {
      return {
        kind: "refused",
        code: "account_not_connected",
        message: `the plan names account '${connectionId}', which is not connected`,
      };
    }
    if (account.mode !== "test") {
      return {
        kind: "refused",
        code: "account_mode_mismatch",
        message: `'${compiled.providerId}' is a ${compiled.mode} release and runs only against a test account`,
      };
    }
    const decision = { account, adapter: compiled, consentBarrier: current.consentBarrier };
    const permitted = await dependencies.accounts.consents({ ...decision, operation });
    // A write that cannot be read back must not start: recovery is a lookup, and the
    // lookup is the account's own decision too.
    const readable = await dependencies.accounts.consents({ ...decision, operation: read });
    const latest = running();
    if (latest.kind === "not-running") return { kind: "refused", code: latest.code, message: latest.detail };
    if (latest.sequence !== sequence) {
      return { kind: "refused", code: "extension_changed", message: "The adapter changed during this request." };
    }
    if (!permitted) {
      return {
        kind: "refused",
        code: "account_not_consented",
        message: `the account has not permitted ${operation.operation} for '${compiled.providerId}'`,
      };
    }
    if (!readable) {
      return {
        kind: "refused",
        code: "account_not_consented",
        message: `the account has not permitted ${PAYSWAP_PAYMENT_LOOKUP.operation} for '${compiled.providerId}', so nothing could read this ${operation.operation} back`,
      };
    }
    const transport = transportFor(compiled, operation);
    if (transport === undefined) {
      return {
        kind: "refused",
        code: "transport_unavailable",
        message: `this host cannot reach ${compiled.service} for ${operation.profile}`,
      };
    }
    return { kind: "permitted", account, transport };
  }

  /** The account's permission for one write, asked before anything is planned. Nothing is sent. */
  async function askPermission(
    operation: PayswapOperationId,
    connectionId?: string,
  ): Promise<PayswapInstalledWritePermission> {
    const current = running();
    if (current.kind === "not-running") return { kind: "refused", code: current.code, message: current.detail };
    const service = servedWrites(current.adapter).find((entry) => entry.operation.operation === operation);
    if (service === undefined) {
      return {
        kind: "refused",
        code: "operation_not_served",
        message: `${operation} is not a write this release serves on this host`,
      };
    }
    const permission = await decide(current, service, connectionId);
    // Permitted is bare: the account and the transport are the dispatch's business, not the
    // planning gate's.
    return permission.kind === "permitted" ? { kind: "permitted" } : permission;
  }

  const first = running();
  if (first.kind === "not-running") {
    return { kind: "not-running", code: first.code, detail: first.detail };
  }
  const serves = servedWrites(first.adapter);
  if (serves.length === 0) {
    return {
      kind: "none",
      unserved: describePayswapInstalledWrites(first.adapter).map((entry) => ({
        operation: entry.operation.operation,
        reason: entry.kind === "unserved" ? entry.reason : "transport_unavailable",
      })),
    };
  }

  // The installation this adapter was assembled under. Identical bytes installed again pass the
  // release's four fields; the barrier is what tells the two installations apart.
  const installationBarrier = first.consentBarrier;

  async function submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome> {
    if (command.provider !== release.providerId) {
      return failed(
        "plan_provider_mismatch",
        `this adapter serves '${release.providerId}' but the approved plan is for '${command.provider}'`,
      );
    }
    // The leg port has asked this already. The adapter is asked on its own too: it serves
    // one release, and a plan approved under another does not run on it.
    const approved = parsePayswapExtensionReleaseRef(command.release);
    if (approved === null || !sameRelease(approved, release)) {
      return failed(
        "plan_release_mismatch",
        `the approved plan is for ${describe(command.release)} but this adapter was compiled from ${describe(release)}`,
      );
    }
    const current = running();
    if (current.kind === "not-running") return failed(current.code, current.detail);
    const { adapter: compiled } = current;
    // The leg port has asked this too. The adapter is asked on its own: a plan approved under
    // another installation — the same bytes removed and installed again — does not run here,
    // and neither does this adapter object if the installation changed under it.
    const approvedInstallation = command.consentBarrier ?? 0;
    if (approvedInstallation !== current.consentBarrier || installationBarrier !== current.consentBarrier) {
      return failed(
        "installation_changed",
        "This installation needs a new payment approval: identical bytes installed again are another installation.",
      );
    }
    const service = servedWrites(compiled).find((entry) => entry.operation.operation === command.operation);
    if (service === undefined) {
      return failed(
        "operation_not_served",
        `${command.operation} is not a write this release serves on this host`,
      );
    }
    const { operation } = service;
    const profile = resolvePayswapProviderProfile(operation.profile);
    if (profile === null) return failed("adapter_unavailable", `${operation.profile} is not a reviewed profile`);

    // ---- the plan against what the profile serves ----
    if (command.operation === "collections.create" && command.captureMethod !== "automatic") {
      return failed(
        "capture_method_unsupported",
        `${operation.profile} is a hosted checkout the provider captures on the customer's authorization; the plan asks for ${command.captureMethod ?? "no capture method"}`,
      );
    }
    if (command.environment !== compiled.mode) {
      return failed(
        "environment_mismatch",
        `'${release.providerId}' is a ${compiled.mode} release and does not run a ${command.environment} plan`,
      );
    }
    const rawInputs: Record<string, string> = {};
    if (operation.inputs.includes("paymentReference")) {
      if (command.object === null || command.object.providerObjectId.trim().length === 0) {
        return failed("target_required", `${operation.profile} takes its target reference from the plan, and the plan carries none`);
      }
      rawInputs.paymentReference = command.object.providerObjectId;
    }
    if (operation.inputs.includes("amountMinor") || operation.inputs.includes("currency")) {
      if (command.amount === null) {
        return failed("amount_required", `${operation.profile} takes its amount from the plan, and the plan carries none`);
      }
      const minor = payswapToMinorUnits(command.amount);
      if (!minor.ok) {
        return failed(
          "amount_conversion_refused",
          `${command.amount.value} ${command.amount.currency} cannot be sent as this profile's amount (${minor.code})`,
        );
      }
      if (compiled.maxAmountMinor !== null && comparePayswapAmount(minor.value, compiled.maxAmountMinor) > 0) {
        return failed(
          "amount_over_release_limit",
          `${minor.value} ${command.amount.currency} is over the ${compiled.maxAmountMinor} this release's policy permits`,
        );
      }
      rawInputs.amountMinor = minor.value;
      rawInputs.currency = command.amount.currency;
    }
    if (operation.inputs.includes("payerContactRef") && command.payerContactRef !== undefined) {
      rawInputs.payerContactRef = command.payerContactRef;
    }
    const inputs = projectPayswapProfileFields({
      profile,
      side: "inputs",
      selectedFields: operation.inputs,
      values: rawInputs,
    });
    if (inputs.kind === "refused") {
      return failed("amount_conversion_refused", `${inputs.issue.path}: ${inputs.issue.detail}`);
    }

    // ---- three decisions, each asked; the release asked again once they are answered ----
    const permission = await decide(current, service, command.connectedAccountId);
    if (permission.kind === "refused") return failed(permission.code, permission.message);
    const { account, transport } = permission;

    // ---- sent: from here nothing is a failure ----
    let answer: PayswapProfileWriteAnswer;
    try {
      answer = await transport.write({
        adapter: compiled,
        operation,
        inputs: inputs.fields,
        account,
        ...(compiled.customPsp ? { approvedMerchant: command.providerAccountId } : {}),
        approvedAmount: command.operation === "collections.confirm"
          ? (dependencies.captureApproval?.key === command.idempotencyKey ? dependencies.captureApproval.amount : null)
          : command.amount,
        idempotencyKey: command.idempotencyKey,
      });
    } catch (error) {
      // Whether the request reached the provider cannot be known here.
      return { kind: "unknown", note: `transport_threw:${error instanceof Error ? error.message : "unknown"}` };
    }
    if (answer.kind === "refused") {
      return { kind: "failed", code: answer.code, ...(answer.message === undefined ? {} : { message: answer.message }) };
    }
    const outputs = projectPayswapProfileFields({
      profile,
      side: "outputs",
      selectedFields: operation.outputs,
      values: answer.fields,
    });
    if (outputs.kind === "refused") {
      return { kind: "unknown", note: `answer_not_permitted:${outputs.issue.path}: ${outputs.issue.detail}` };
    }
    const { reference, status } = outputs.fields;
    if (reference === undefined || status === undefined) {
      return { kind: "unknown", note: "answer_not_permitted:the provider named no reference or status" };
    }
    const acknowledgedAt = new Date(now()).toISOString();
    const url = outputs.fields.checkoutActionUrl;
    let checkout;
    if (url && !compiled.simulated && command.operation === "collections.create" &&
        command.environment === "sandbox" && status === "pending") {
      let host: string;
      try { host = new URL(url).host; } catch { return { kind: "unknown", note: "checkout_destination_invalid" }; }
      const key = command.idempotencyKey;
      const action = validatePayswapCustomerNextAction({
        kind: "provider_checkout", origin: "provider_response", provider: command.provider,
        environment: command.environment, url, destination: { scheme: "https", host },
        operationRef: { idempotencyKey: key, operationId: command.operationId, legId: command.legId },
        actionId: randomUUID(), instruction: "open_and_authorize", createdAt: acknowledgedAt,
      }, { provider: command.provider, environment: command.environment, idempotencyKey: key,
        ...(compiled.customPsp ? {reviewedCheckoutOrigin: compiled.customPsp.checkoutOrigin} : {}) });
      if (!action.ok) return { kind: "unknown", note: action.code };
      checkout = action.action;
    }
    return {
      kind: "submitted",
      ...(checkout ? { customerAction: checkout } : {}),
      providerRef: { canonicalKind: profile.objectKind, providerObjectId: reference },
      providerStatus: status,
      acknowledgedAt,
    };
  }

  /**
   * Verifying is a read. A payment still outstanding — pending or unknown — is read back
   * through the release that runs now, though the plan was approved under another release or
   * an earlier installation: the plan is still this payment (its provider, key, account and
   * environment), and its release and installation may be earlier ones. The lookup asks the
   * account's permission for the installation that runs now, as every read of an installed
   * adapter does; a refusal is unknown and nothing is submitted. A lost reply is the exception:
   * a reference no one recorded is recovered only by the release and installation that sent
   * the write, because only that transport can name the object its own key produced.
   */
  async function readBack(ref: PayswapProviderReadBackRef): Promise<PayswapReadBackOutcome> {
    const current = running();
    if (current.kind === "not-running") return unknown(`read_refused:${current.code}`);
    const { adapter: compiled } = current;
    const read = compiled.operations.find(
      (candidate) =>
        candidate.operation === PAYSWAP_PAYMENT_LOOKUP.operation && candidate.profile === PAYSWAP_PAYMENT_LOOKUP.profile,
    );
    const profile = read === undefined ? null : resolvePayswapProviderProfile(read.profile);
    if (profile === null || current.consentBarrier !== installationBarrier) return unknown("read_refused:no_reference");
    const key = ref.idempotencyKey;
    const account = dependencies.resolveAccount?.(key);
    if (!account) return unknown("account_not_resolved");
    const plan = dependencies.resolvePlan?.(key);
    // The plan is this payment. Its release and installation may be earlier ones: the lookup
    // that follows asks the account for the installation that runs now.
    if (dependencies.resolvePlan && (!plan || !plan.release ||
        plan.provider !== compiled.providerId || plan.idempotencyKey !== key ||
        plan.connectedAccountId !== account.connectionId || plan.environment !== "sandbox")) return unknown("read_refused:plan_changed");
    let providerRef = ref.providerRef;
    const recovering = providerRef === undefined;
    if (recovering) {
      // Only a host-provided read can recover an identity, and only under the release and
      // installation that sent the write. Never retry the write.
      if (!plan || !dependencies.recordRecovered || plan.operation !== "collections.create" ||
          !plan.amount || plan.captureMethod !== "automatic") return unknown("read_refused:no_reference");
      if (!plan?.release || !sameRelease(plan.release, release) ||
          (plan.consentBarrier ?? 0) !== current.consentBarrier) return unknown("read_refused:plan_changed");
      const served = servedWrites(compiled).find(item => item.operation.operation === plan.operation);
      if (!served) return unknown("read_refused:operation_not_served");
      const permitted = await decide(current, served, account.connectionId);
      if (permitted.kind !== "permitted" || !permitted.transport.recoverReference) return unknown("read_refused:no_reference");
      let candidate: string | null;
      try {
        candidate = await permitted.transport.recoverReference({
          adapter: compiled, account: permitted.account, idempotencyKey: key,
        });
      } catch {
        return unknown("recovery_unavailable");
      }
      if (!candidate || !/^[A-Za-z0-9._-]{1,128}$/.test(candidate)) return unknown("read_refused:no_reference");
      providerRef = { canonicalKind: profile.objectKind, providerObjectId: candidate };
    }
    const allowedKinds = new Set([profile.objectKind, ...servedWrites(compiled).map((w) => resolvePayswapProviderProfile(w.operation.profile)?.objectKind).filter(Boolean)]);
    if (!providerRef || !allowedKinds.has(providerRef.canonicalKind)) return unknown("read_refused:no_reference");

    let result: PayswapInstalledLookupResult;
    try {
      result = await dependencies.lookup({
        providerId: compiled.providerId,
        paymentReference: providerRef.providerObjectId,
        connectionId: account.connectionId,
      });
    } catch (error) {
      return unknown(`read_failed:${error instanceof Error ? error.message : "unknown"}`);
    }
    if (result.kind === "refused") return unknown(`read_refused:${result.code}`);
    // 已确认创建的托管链接在付款前可能没有交易记录。无记录不能证明写入失败，也不能用于恢复未知写入。
    if (compiled.customPsp?.missingPaymentMessage && result.fields.status === "no-record") {
      if (recovering || result.fields.reference !== providerRef.providerObjectId)
        return unknown("recovery_evidence_unavailable");
      return { kind: "pending", providerStatus: "awaiting_payment" };
    }
    // The merchant lookup exposes no guessed PSP settlement timestamp. For the
    // receipt the clock records when the host first confirmed the exact amount.
    if (compiled.customPsp && result.fields.status === "settled") {
      const expected = plan?.amount && payswapToMinorUnits(plan.amount);
      if (!expected?.ok || expected.value !== result.fields.amountMinor ||
          plan?.amount?.currency !== result.fields.currency || result.fields.reference !== providerRef.providerObjectId) {
        return unknown("read_refused:payment_mismatch");
      }
    }
    const outcome = toReadBackOutcome(providerRef, compiled.customPsp && result.fields.status === "settled"
      ? { ...result.fields, settledAt: new Date(now()).toISOString() } : result.fields, profile);
    if (recovering) {
      const minor = plan?.amount ? payswapToMinorUnits(plan.amount) : null;
      const latest = running();
      if (!minor?.ok || result.fields.amountMinor !== minor.value ||
          result.fields.currency !== plan?.amount?.currency || result.fields.reference !== providerRef.providerObjectId ||
          (outcome.kind !== "pending" && outcome.kind !== "settled") ||
          latest.kind !== "running" || latest.sequence !== current.sequence ||
          !dependencies.recordRecovered?.(key, providerRef, outcome.kind, new Date(now()).toISOString())) {
        return unknown("recovery_evidence_unavailable");
      }
    }
    return outcome;
  }

  return {
    kind: "adapter",
    serves,
    askPermission,
    adapter: {
      provider: release.providerId,
      release,
      // Carried once a removal or revocation has happened, so the planner can bind a plan to this installation.
      ...(installationBarrier === 0 ? {} : { consentBarrier: installationBarrier }),
      supportedOperations: Object.freeze(serves.map((entry) => entry.operation.operation)),
      submit,
      readBack,
    },
  };
}

/** The lookup's fields as the authority's read-back outcome. Anything the evidence cannot carry is `unknown`. */
function toReadBackOutcome(
  providerRef: PayswapProviderObjectRef,
  fields: Readonly<Record<string, string>>,
  profile: PayswapProviderProfile,
): PayswapReadBackOutcome {
  const status = fields.status;
  if (status === "settled") {
    const settledAt = fields.settledAt;
    const amountMinor = fields.amountMinor;
    const currency = fields.currency;
    if (settledAt === undefined || amountMinor === undefined || currency === undefined) {
      return unknown("settled_without_evidence:the provider says settled but not when or for how much");
    }
    const settledAmount = payswapFromMinorUnits(amountMinor, currency);
    if (!settledAmount.ok) return unknown(`settled_without_evidence:${settledAmount.code}`);
    return {
      kind: "settled",
      providerRef,
      providerStatus: status,
      settledAt,
      settledAmount: { value: settledAmount.value, currency },
    };
  }
  if (status === "failed") return { kind: "failed", reason: "provider_reports_failed", providerStatus: status };
  if (status === "no-record") return { kind: "no-record" };
  if (status === "pending") return { kind: "pending", providerStatus: status };
  return unknown(`read_refused:${profile.id} answered ${String(status)}`);
}
