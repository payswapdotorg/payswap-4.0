/**
 * P8.3 law battery — a write through an installed release: one hosted collection,
 * dispatched and read back under the release it was approved under.
 *
 * Spec: docs/payswap/p9/provider-admission.md "A write through an installed release".
 * Law: packages/services/src/payswap/CONTRACT.md "P8.3 · A write through an installed
 * release", and the shared law `describePayswapInstalledWrite` in adapter-compile.ts.
 *
 * What this battery pins:
 * - a write is served only as a plan can carry it: every input bound from the plan, the
 *   catalogue's lookup behind it, and that lookup able to close a leg — or nothing is
 *   declared, so no plan is ever approved for it;
 * - the release is resolved and compiled again on every call; a plan approved under
 *   another release, or under one since updated, paused, revoked, removed or expired, is
 *   refused before any account or transport;
 * - the policy is asked at use: sandbox only, a test account only, the amount within the
 *   policy's limit — and the limit is the new release's after an update;
 * - three decisions are asked separately, the account's consent to the write and to the
 *   lookup that recovers it among them;
 * - after sending nothing is a failure: a transport that throws is unknown, an answer
 *   outside the release's field limits is unknown and nothing of it returns;
 * - the read back is the release's own lookup, for the account the plan named; a refusal
 *   from the read is unknown, never a status;
 * - joined to the real leg port and the real read-back port over one durable store.
 *
 * Every bundle is signed with real Ed25519 keys (helpers/payswapReleaseFixture.ts). The
 * provider is the controlled in-memory "Example Pay" (helpers/payswapControlledExamplePay.ts):
 * no network, no real account, no money.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  compilePayswapInstalledRelease,
  createPayswapProviderAdapterRegistry,
  describePayswapInstalledWrite,
  describePayswapInstalledWrites,
  type PayswapAdapterDestination,
  type PayswapCompiledOperation,
  type PayswapExtensionReleaseRef,
  type PayswapProviderAdapter,
  type PayswapProviderSubmission,
  type PayswapProviderSubmitOutcome,
} from "@zcode/shared/payswap";
import {
  encodeProviderDraft,
  examplePayCollectionDefinition,
  examplePayDefinition,
} from "@zcode/shared/payswap-provider-draft";
import { createPayswapDurableStateStore, type PayswapDurableStateStore } from "../src/payswap/durableState.js";
import { createPayswapDurableStateProduction } from "../src/payswap/durableStateProduction.js";
import { createPayswapExecutionEvidenceLedger } from "../src/payswap/execution/evidenceLedger.js";
import type { PayswapExecutionLegSubmission } from "../src/payswap/execution/executionPort.js";
import {
  createPayswapPlannedOperationStore,
  createPayswapProviderLegPort,
  type PayswapPlannedOperationStore,
} from "../src/payswap/execution/p8ProviderLegPort.js";
import { createPayswapProviderReadBackPort } from "../src/payswap/execution/p8ReadBackPort.js";
import {
  askPayswapInstalledWritePermission,
  registerPayswapInstalledWriteAdapters,
  type PayswapInstalledWritePath,
} from "../src/payswap/installedWriteRegistration.js";
import { createPayswapConnectionRecordStore } from "../src/payswap/accounts/connectionRecordStore.js";
import { createPayswapInstalledAdapterAccounts } from "../src/payswap/accounts/installedAdapterAccounts.js";
import type { PayswapInstalledServiceVerification } from "../src/payswap/accounts/installedAdapterAccounts.js";
import {
  createPayswapInstalledAdapterReader,
  type PayswapInstalledAdapterAccount,
} from "../src/payswap/installedAdapterReader.js";
import { createPayswapReleaseRunningReader } from "../src/payswap/installedReleaseRunning.js";
import { createPayswapInstalledReleaseStore } from "../src/payswap/installedReleaseStore.js";
import {
  createPayswapInstalledWriteAdapter,
  type PayswapInstalledWriteAdapterDependencies,
  type PayswapInstalledWriteAssembly,
  type PayswapProfileWriteTransport,
} from "../src/payswap/installedWriteAdapter.js";
import { PAYSWAP_CONTROLLED_EXAMPLE_PAY_SERVICE, createPayswapControlledExamplePay } from "./helpers/payswapControlledExamplePay.js";
import { derivePayswapCapabilityRecord } from "../src/payswap/capability/capabilityRegistry.js";
import { readPayswapInstalledAccountWriteEvidence } from "../src/payswap/installedEligibility.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_NOW,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "./helpers/payswapReleaseFixture.js";

const LOOKUP = "payment_objects.read";
const WRITE = "collections.create";
const LOOKUP_ALL_OUTPUTS = ["reference", "status", "amountMinor", "currency", "settledAt"];
const CHECKOUT_ALL_OUTPUTS = ["reference", "status", "checkoutActionUrl", "expiresAt"];
/** The policy's limit, in minor units: USD 500.00. */
const MAX_AMOUNT_MINOR = "50000";
const TEST_ACCOUNT: PayswapInstalledAdapterAccount = { connectionId: "conn-controlled-1", mode: "test" };
const KEY = "idem_0123456789abcdef0123456789abcdef";
const OPERATION_ID = `${PROVIDER}:${WRITE}:leg_1`;
const AMOUNT = { value: "25.00", currency: "USD" };
const NOW = new Date(RELEASE_FIXTURE_NOW).toISOString();
const NOTHING_ASKED = { account: 0, consent: [] };

const signer = createPayswapReleaseFixture();
const policy = {
  issuedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
  regions: ["GH"],
  limits: { maxAmountMinor: MAX_AMOUNT_MINOR },
};
const sample = examplePayDefinition();
const LOOKUP_ALL = { ...sample.requestedOperations[0]!, outputFields: LOOKUP_ALL_OUTPUTS };
/** The checkout with only what a plan carries. The sample's also asks for a payer contact, which no plan has. */
const CHECKOUT_PLANNABLE = {
  ...sample.requestedOperations[1]!,
  inputFields: ["amountMinor", "currency"],
  outputFields: CHECKOUT_ALL_OUTPUTS,
};
const definition = (version: string, requestedOperations: typeof sample.requestedOperations) =>
  encodeProviderDraft({ ...sample, version, requestedOperations });

/** 1.0.0 · revision 1: the sample. Its checkout asks for a payer contact, and its lookup does not say when a payment settled. */
const SAMPLE = signer.bundle({ policyOverrides: policy });
/** 1.1.0 · revision 2: lookup only. */
const READ_ONLY = signer.bundle({
  definition: definition("1.1.0", [LOOKUP_ALL]),
  policyOverrides: {
    ...policy,
    version: "1.1.0",
    revision: 2,
    scopes: ["payments.read"],
    operations: [{ operation: LOOKUP, profile: "payment-lookup-v1" }],
    limits: null,
  },
});
/** 1.2.0 · revision 3: a lookup that closes a leg and a checkout the plan can carry. */
const WRITABLE = signer.bundle({
  definition: definition("1.2.0", [LOOKUP_ALL, CHECKOUT_PLANNABLE]),
  policyOverrides: { ...policy, version: "1.2.0", revision: 3 },
});
/** 1.3.0 · revision 4: checkout only — nothing could read it back. */
const CHECKOUT_ONLY = signer.bundle({
  definition: definition("1.3.0", [CHECKOUT_PLANNABLE]),
  policyOverrides: {
    ...policy,
    version: "1.3.0",
    revision: 4,
    scopes: ["checkouts.create"],
    operations: [{ operation: WRITE, profile: "hosted-collection-v1" }],
  },
});
/** 1.4.0 · revision 5: a checkout the plan can carry, and a lookup that does not say when a payment settled. */
const NO_SETTLED_TIME = signer.bundle({
  definition: definition("1.4.0", [
    { ...LOOKUP_ALL, outputFields: ["reference", "status", "amountMinor", "currency"] },
    CHECKOUT_PLANNABLE,
  ]),
  policyOverrides: { ...policy, version: "1.4.0", revision: 5 },
});
/** 1.5.0 · revision 6: writable again, under a tighter limit — the release a merchant updates to. */
const WRITABLE_LATER = signer.bundle({
  definition: definition("1.5.0", [LOOKUP_ALL, CHECKOUT_PLANNABLE]),
  policyOverrides: { ...policy, version: "1.5.0", revision: 6, limits: { maxAmountMinor: "30000" } },
});
/** 1.6.0 · revision 7: a lookup that closes a leg, and the sample's checkout, which asks for a payer contact. */
const UNPLANNABLE_INPUT = signer.bundle({
  definition: definition("1.6.0", [LOOKUP_ALL, sample.requestedOperations[1]!]),
  policyOverrides: { ...policy, version: "1.6.0", revision: 7 },
});

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(signer.binding),
    service: "Example Pay",
    destinations: ["Controlled test ledger"],
    domains: [],
    simulated: true,
  },
];

interface HarnessOptions {
  /** `null` = no account connected; `"ambiguous"` = two, and the plan names neither. */
  readonly account?: PayswapInstalledAdapterAccount | null | "ambiguous";
  readonly consented?: readonly string[];
  readonly writeTransports?: readonly PayswapProfileWriteTransport[];
  /** `false` = the host names no account for a dispatched plan. */
  readonly resolveAccount?: false;
  /** Runs while the account is being asked: a change made to the record during the request. */
  readonly onAccount?: (releases: ReturnType<typeof createPayswapInstalledReleaseStore>) => void;
  /** What the provider answers when asked to confirm the account; absent = verified in USD. */
  readonly verify?: () => PayswapInstalledServiceVerification;
}

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];

afterEach(() => {
  // Windows file locks: close every connection before the directory is removed.
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A plan the authority would derive: every field host-bound, and the release it was approved under. */
function approved(release: PayswapExtensionReleaseRef, overrides: Partial<PayswapProviderSubmission> = {}) {
  const plan: PayswapProviderSubmission = {
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    operation: WRITE,
    provider: PROVIDER,
    environment: "sandbox",
    idempotencyKey: KEY,
    attempt: 1,
    connectedAccountId: TEST_ACCOUNT.connectionId,
    providerAccountId: "acct_controlled_1",
    principalId: "prn_alpha",
    workspaceId: "ws_alpha",
    legId: "leg_1",
    operationId: OPERATION_ID,
    authorizationId: "auth_1",
    route: { intentId: "int_1", intentRevision: 1, routeId: "rt_1", legId: "leg_1" },
    amount: AMOUNT,
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    release,
    ...overrides,
  };
  return plan;
}

function leg(
  amount: { readonly value: string; readonly currency: string } = AMOUNT,
  overrides: Partial<PayswapExecutionLegSubmission> = {},
): PayswapExecutionLegSubmission {
  return {
    legId: "leg_1",
    idempotencyKey: KEY,
    payerPrincipalId: "prn_alpha",
    payeeRef: "ben_none",
    providerOperation: WRITE,
    amount,
    authorizationId: "auth_1",
    operationId: OPERATION_ID,
    ...overrides,
  };
}

/** One isolated profile with the controlled provider behind it. */
function harness(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ps-installed-write-"));
  dirs.push(dir);
  const path = join(dir, "state.sqlite");
  const examplePay = createPayswapControlledExamplePay();
  const accountOption = options.account === undefined ? TEST_ACCOUNT : options.account;
  const consented = new Set(options.consented ?? [LOOKUP, WRITE]);
  const asked = { account: 0, consent: [] as string[] };
  /** The host's own answer to "which account did this plan name", kept across a restart. */
  const accountsOfPlans = new Map<string, string>();
  let clock = RELEASE_FIXTURE_NOW;
  /** The release the host last saw installed — what it would hand an assembly after a restart. */
  let installedRef: PayswapExtensionReleaseRef | undefined;
  const accounts: PayswapInstalledWriteAdapterDependencies["accounts"] = {
    async connected() {
      asked.account += 1;
      options.onAccount?.(releases);
      if (accountOption === null) return { kind: "none" };
      if (accountOption === "ambiguous") return { kind: "ambiguous", count: 2 };
      return { kind: "account", account: accountOption };
    },
    async consents({ operation }) {
      asked.consent.push(operation.operation);
      return consented.has(operation.operation);
    },
  };
  let releases!: ReturnType<typeof createPayswapInstalledReleaseStore>;
  let dependencies!: PayswapInstalledWriteAdapterDependencies &
    Pick<PayswapInstalledWritePath, "services" | "connectionStore">;
  const open = () => {
    const store = createPayswapDurableStateStore({ databasePath: path });
    stores.push(store);
    releases = createPayswapInstalledReleaseStore({
      faces: store,
      trustAnchors: [signer.anchor],
      platform: "win32",
      now: () => clock,
    });
    const catalogue = CATALOGUE;
    const reader = createPayswapInstalledAdapterReader({
      installedReleases: releases,
      catalogue,
      transports: [examplePay.transport],
      accounts,
    });
    dependencies = {
      installedReleases: releases,
      catalogue,
      writeTransports: options.writeTransports ?? [examplePay.writeTransport],
      accounts,
      lookup: reader.lookup,
      ...(options.resolveAccount === false
        ? {}
        : {
            resolveAccount: (idempotencyKey: string) => {
              const connectionId = accountsOfPlans.get(idempotencyKey);
              return connectionId === undefined ? null : { connectionId };
            },
          }),
      // The eligibility reader asks the host's service table and the connection records.
      services: [
        {
          service: PAYSWAP_CONTROLLED_EXAMPLE_PAY_SERVICE,
          simulated: true,
          verify: async () =>
            options.verify === undefined
              ? { kind: "verified" as const, providerAccountId: "acct_controlled_1", currencies: ["USD"] }
              : options.verify(),
        },
      ],
      connectionStore: {
        find: async (connectionId: string) =>
          accountOption !== null && typeof accountOption === "object" && accountOption.connectionId === connectionId
            ? { ...accountOption, providerId: PROVIDER, status: "connected" as const }
            : null,
      },
      now: () => clock,
    };
  };
  /** As a host assembles it for a release it holds: from the record, with nothing kept from before. */
  const assemble = (): PayswapInstalledWriteAssembly | { readonly kind: "absent" } =>
    installedRef === undefined
      ? { kind: "absent" }
      : createPayswapInstalledWriteAdapter(installedRef, dependencies);
  const adapter = (): PayswapProviderAdapter => {
    const assembly = assemble();
    if (assembly.kind !== "adapter") {
      throw new Error(`the fixture must assemble an adapter: ${JSON.stringify(assembly)}`);
    }
    return assembly.adapter;
  };
  /** Submit a plan through an adapter, the host having noted which account the plan names. */
  const submit = (
    adapterUsed: PayswapProviderAdapter,
    release: PayswapExtensionReleaseRef,
    overrides: Partial<PayswapProviderSubmission> = {},
  ): Promise<PayswapProviderSubmitOutcome> => {
    const plan = approved(release, overrides);
    accountsOfPlans.set(plan.idempotencyKey, plan.connectedAccountId);
    return adapterUsed.submit(plan);
  };
  open();
  return {
    examplePay,
    asked,
    consented,
    assemble,
    adapter,
    submit,
    /** The host's installed write path over this profile, as the account runtime would assemble it. */
    get path() {
      return dependencies;
    },
    get releases() {
      return releases;
    },
    install(bytes: Uint8Array): PayswapExtensionReleaseRef {
      const result = releases.install(bytes);
      if (result.kind !== "installed") {
        throw new Error(`the fixture must install: ${JSON.stringify(result)}`);
      }
      installedRef = result.release.ref;
      return installedRef;
    },
    /** Every connection is closed and the same file is opened again, as a restart does. */
    restart() {
      for (const store of stores.splice(0)) store.close();
      open();
    },
    advance(ms: number) {
      clock += ms;
    },
    /** The real registry, leg port and read-back port over one adapter and this store. */
    joined(adapterUsed: PayswapProviderAdapter, plans: PayswapPlannedOperationStore) {
      const registry = createPayswapProviderAdapterRegistry();
      registry.register(adapterUsed);
      const evidence = createPayswapExecutionEvidenceLedger();
      const legPort = createPayswapProviderLegPort({
        adapter: adapterUsed,
        plans,
        isReleaseRunning: createPayswapReleaseRunningReader(releases),
      });
      const readBackPort = createPayswapProviderReadBackPort({ adapters: registry, plans, evidence });
      return {
        /** The plan is approved for exactly the amount the leg will carry, under the installation the adapter was assembled under. */
        approve(release: PayswapExtensionReleaseRef, amount = AMOUNT) {
          // As the planner does: the barrier is carried once a removal or revocation has happened.
          const current = releases.resolve(PROVIDER);
          const barrier = current.kind === "active" ? current.consentBarrier : 0;
          const plan = approved(release, { amount, ...(barrier === 0 ? {} : { consentBarrier: barrier }) });
          accountsOfPlans.set(plan.idempotencyKey, plan.connectedAccountId);
          plans.forget(plan.idempotencyKey);
          plans.put(plan);
        },
        dispatch: (amount = AMOUNT) => legPort.submitLeg(leg(amount)),
        readBack: () => readBackPort.readBackLeg({ idempotencyKey: KEY }),
      };
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** The refusal's code, proved by the outcome's kind. */
async function codeOf(outcome: Promise<PayswapProviderSubmitOutcome>): Promise<string> {
  const result = await outcome;
  if (result.kind !== "failed") throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  return result.code;
}

/** The fixture's compiled operations, through the real store, verifier and compile. */
function compiledOf(h: Harness, bytes: Uint8Array) {
  h.install(bytes);
  const resolved = h.releases.resolve(PROVIDER);
  if (resolved.kind !== "active") throw new Error(`the fixture must resolve: ${JSON.stringify(resolved)}`);
  const compiled = compilePayswapInstalledRelease(resolved.release, CATALOGUE);
  if (compiled.kind !== "compiled") throw new Error(`the fixture must compile: ${compiled.code}`);
  return compiled.adapter;
}

/** The fixture's two compiled operations, found by what they are and not by where they sit. */
function operationsOf(bytes: Uint8Array) {
  const adapter = compiledOf(harness(), bytes);
  const operation = (name: string): PayswapCompiledOperation => {
    const found = adapter.operations.find((candidate) => candidate.operation === name);
    if (found === undefined) throw new Error(`the fixture must request ${name}`);
    return found;
  };
  return { adapter, write: operation(WRITE), read: operation(LOOKUP) };
}

const READ_ONLY_ACCOUNTS: PayswapInstalledWriteAdapterDependencies["accounts"] = {
  connected: async () => ({ kind: "account", account: TEST_ACCOUNT }),
  consents: async () => true,
};

describe("what a host may serve of a release's writes", () => {
  it("serves a write whose every input the plan carries and whose lookup can close it, and names the read it will use", () => {
    const { adapter, write, read } = operationsOf(WRITABLE);
    expect(describePayswapInstalledWrites(adapter)).toEqual([{ kind: "served", operation: write, read }]);
    expect(write).toMatchObject({
      operation: WRITE,
      profile: "hosted-collection-v1",
      inputs: ["amountMinor", "currency"],
      outputs: CHECKOUT_ALL_OUTPUTS,
    });
    expect(read).toMatchObject({ operation: LOOKUP, outputs: LOOKUP_ALL_OUTPUTS });
  });

  it("a write that asks for an input no plan carries is not declared — and the release's reads still run", async () => {
    const h = harness();
    h.install(SAMPLE);
    expect(h.assemble()).toEqual({
      kind: "none",
      unserved: [{ operation: WRITE, reason: "write_input_not_plannable" }],
    });
    expect(() => h.adapter()).toThrow(/"none"/);
    // The compile is unchanged: the same release still answers its lookup.
    const reader = createPayswapInstalledAdapterReader({
      installedReleases: h.releases,
      catalogue: CATALOGUE,
      transports: [h.examplePay.transport],
      accounts: READ_ONLY_ACCOUNTS,
    });
    expect(await reader.lookup({ providerId: PROVIDER, paymentReference: "AC-42" })).toMatchObject({
      kind: "read",
      fields: { reference: "AC-42", status: "settled", amountMinor: "50000", currency: "GHS" },
    });
  });

  it("a write with no lookup behind it is not declared", () => {
    const h = harness();
    h.install(CHECKOUT_ONLY);
    expect(h.assemble()).toEqual({
      kind: "none",
      unserved: [{ operation: WRITE, reason: "write_read_missing" }],
    });
  });

  it("the input rule stands on its own: with a lookup that closes a leg, a payer contact still stops the write", () => {
    const h = harness();
    h.install(UNPLANNABLE_INPUT);
    expect(h.assemble()).toEqual({
      kind: "none",
      unserved: [{ operation: WRITE, reason: "write_input_not_plannable" }],
    });
  });

  it("a write whose lookup cannot say when a payment settled is not declared", () => {
    const h = harness();
    h.install(NO_SETTLED_TIME);
    expect(h.assemble()).toEqual({
      kind: "none",
      unserved: [{ operation: WRITE, reason: "write_read_cannot_close" }],
    });
  });

  it("each field a settled read-back needs must be requested by the lookup", () => {
    const { adapter, write, read } = operationsOf(WRITABLE);
    const without = (name: string): PayswapCompiledOperation => ({
      ...read,
      outputs: read.outputs.filter((field) => field !== name),
    });
    // A literal list: iterating the constant under test could not catch the constant shrinking.
    for (const name of ["amountMinor", "currency", "settledAt"] as const) {
      const narrowed = { ...adapter, operations: [write, without(name)] };
      expect(describePayswapInstalledWrite(narrowed, write)).toMatchObject({
        kind: "unserved",
        reason: "write_read_cannot_close",
      });
    }
    expect(describePayswapInstalledWrite(adapter, write)).toEqual({ kind: "served", operation: write, read });
    // The lookup itself is not a write.
    expect(describePayswapInstalledWrite(adapter, read)).toMatchObject({ kind: "unserved", reason: "not_a_write" });
  });

  it("a release that is not running assembles nothing to register", () => {
    const h = harness();
    expect(h.assemble()).toEqual({ kind: "absent" });
    h.install(WRITABLE);
    h.releases.pause(PROVIDER);
    expect(h.assemble()).toMatchObject({ kind: "not-running", code: "release_not_running" });
    h.releases.resume(PROVIDER);
    // After a restart the adapter is assembled again from the record.
    h.restart();
    expect(h.assemble().kind).toBe("adapter");
  });

  it("a release with no write assembles none, with nothing to say about it", () => {
    const h = harness();
    h.install(READ_ONLY);
    expect(h.assemble()).toEqual({ kind: "none", unserved: [] });
  });

  it("a write with no transport on this host is not declared, so the registry has nothing for the provider", () => {
    const realOnly: PayswapProfileWriteTransport = {
      service: "Example Pay",
      profile: "hosted-collection-v1",
      simulated: false,
      write: async () => {
        throw new Error("a real transport is never reached in this battery");
      },
    };
    for (const writeTransports of [[], [realOnly]] as const) {
      const h = harness({ writeTransports: [...writeTransports] });
      h.install(WRITABLE);
      expect(h.assemble()).toEqual({
        kind: "none",
        unserved: [{ operation: WRITE, reason: "transport_unavailable" }],
      });
      expect(createPayswapProviderAdapterRegistry().resolve(PROVIDER)).toBeNull();
    }
  });
});

describe("the adapter the registry holds", () => {
  it("carries its release, declares exactly the served writes, and is refused a second registration", () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const registry = createPayswapProviderAdapterRegistry();
    const adapter = h.adapter();
    registry.register(adapter);
    const resolved = registry.resolve(PROVIDER);
    expect(resolved?.release).toEqual(ref);
    expect(resolved?.supportedOperations).toEqual([WRITE]);
    expect(registry.supports(PROVIDER, WRITE)).toBe(true);
    expect(registry.supports(PROVIDER, LOOKUP)).toBe(false);
    expect(registry.supports(PROVIDER, "refunds.create")).toBe(false);
    expect(() => registry.register(adapter)).toThrow(/already registered/);
  });
});

describe("the registration loop, and the permission before planning", () => {
  it("registers one adapter per active release beside the built-ins, and nothing is kept between two builds", () => {
    const h = harness();
    h.install(WRITABLE);
    const registry = createPayswapProviderAdapterRegistry();
    const first = registerPayswapInstalledWriteAdapters(registry, h.path);
    expect(first.map((entry) => entry.providerId)).toEqual([PROVIDER]);
    expect(registry.supports(PROVIDER, WRITE)).toBe(true);
    expect(first[0]!.askPermission).toBeTypeOf("function");

    // Paused between two builds: the second build has nothing for the provider.
    h.releases.pause(PROVIDER);
    const second = createPayswapProviderAdapterRegistry();
    expect(registerPayswapInstalledWriteAdapters(second, h.path)).toEqual([]);
    expect(second.resolve(PROVIDER)).toBeNull();

    // Resumed: it is back, under the same installation.
    h.releases.resume(PROVIDER);
    const third = createPayswapProviderAdapterRegistry();
    expect(registerPayswapInstalledWriteAdapters(third, h.path)).toHaveLength(1);
    expect(third.resolve(PROVIDER)).not.toBeNull();
  });

  it("registers nothing for a release with no write this host serves, and nothing without a write transport", () => {
    const readOnly = harness();
    readOnly.install(READ_ONLY);
    const none = createPayswapProviderAdapterRegistry();
    expect(registerPayswapInstalledWriteAdapters(none, readOnly.path)).toEqual([]);
    expect(none.resolve(PROVIDER)).toBeNull();

    // A host that supplies no write transport — the distributable build — registers none.
    const bare = harness({ writeTransports: [] });
    bare.install(WRITABLE);
    const registry = createPayswapProviderAdapterRegistry();
    expect(registerPayswapInstalledWriteAdapters(registry, bare.path)).toEqual([]);
    expect(registry.resolve(PROVIDER)).toBeNull();
  });

  it("a removed release registers nothing, and the same bytes installed again register under the new installation", () => {
    const h = harness();
    const first = h.install(WRITABLE);
    const before = createPayswapProviderAdapterRegistry();
    const earlier = registerPayswapInstalledWriteAdapters(before, h.path)[0]!.adapter;
    expect(earlier.consentBarrier).toBeUndefined();

    h.releases.remove(PROVIDER);
    const removed = createPayswapProviderAdapterRegistry();
    expect(registerPayswapInstalledWriteAdapters(removed, h.path)).toEqual([]);

    const again = h.install(WRITABLE);
    expect(again).toEqual(first);
    const after = createPayswapProviderAdapterRegistry();
    const later = registerPayswapInstalledWriteAdapters(after, h.path)[0]!.adapter;
    // The installation is the record's barrier: the sequence of the removal, not a count.
    const current = h.releases.resolve(PROVIDER);
    expect(current.kind === "active" && current.consentBarrier).toBe(later.consentBarrier);
    expect(later.consentBarrier).toBeGreaterThan(0);
  });

  it("asks the account's permission before anything is planned — permitted only with the write and the lookup consented, and never sending", async () => {
    const h = harness();
    h.install(WRITABLE);
    expect(await askPayswapInstalledWritePermission(h.path, PROVIDER, WRITE)).toEqual({ kind: "permitted" });
    // The three decisions, then the provider's confirmation, which reads the write's consent once more.
    expect(h.asked.consent).toEqual([WRITE, LOOKUP, WRITE]);

    // The lookup alone does not permit a write: it could never be read back.
    h.asked.consent.length = 0;
    h.consented.delete(WRITE);
    expect(await askPayswapInstalledWritePermission(h.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "account_not_consented",
    });
    // The write alone does not permit itself: recovery is a lookup.
    h.consented.add(WRITE);
    h.consented.delete(LOOKUP);
    expect(await askPayswapInstalledWritePermission(h.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "account_not_consented",
    });
    expect(h.examplePay.writeCalls).toHaveLength(0);
  });

  it("answers for a release that is not running, a write it does not serve, and an account that is not connected", async () => {
    const paused = harness();
    paused.install(WRITABLE);
    paused.releases.pause(PROVIDER);
    expect(await askPayswapInstalledWritePermission(paused.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "release_not_running",
    });

    const removed = harness();
    removed.install(WRITABLE);
    removed.releases.remove(PROVIDER);
    expect(await askPayswapInstalledWritePermission(removed.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "release_not_running",
    });

    const readOnly = harness();
    readOnly.install(READ_ONLY);
    expect(await askPayswapInstalledWritePermission(readOnly.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "operation_not_served",
    });

    const noAccount = harness({ account: null });
    noAccount.install(WRITABLE);
    expect(await askPayswapInstalledWritePermission(noAccount.path, PROVIDER, WRITE)).toMatchObject({
      kind: "refused",
      code: "account_not_connected",
    });
    expect(paused.examplePay.writeCalls).toHaveLength(0);
  });

  it("asks the same question at dispatch: a permission withdrawn between planning and sending stops the write", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    expect(await askPayswapInstalledWritePermission(h.path, PROVIDER, WRITE)).toEqual({ kind: "permitted" });
    h.consented.delete(WRITE);
    await expect(codeOf(h.submit(h.adapter(), ref))).resolves.toBe("account_not_consented");
    expect(h.examplePay.writeCalls).toHaveLength(0);
  });
});

describe("the capability evidence of an installed adapter's account", () => {
  it("is derived from the provider's confirmation, the served write and the account's consent — and is a record a built-in's derivation accepts", async () => {
    const h = harness();
    h.install(WRITABLE);
    const read = await readPayswapInstalledAccountWriteEvidence(h.path, TEST_ACCOUNT.connectionId);
    expect(read?.providerLimitMinor).toBeNull();
    expect(read?.evidence).toEqual({
      providerId: PROVIDER,
      providerAccountId: "acct_controlled_1",
      credential: { class: "unknown" },
      defaultCurrency: null,
      country: null,
      operations: [{ operation: WRITE, status: "enabled", currencyAllow: ["USD"] }],
    });
    // The same pure derivation a built-in's evidence passes through, and nothing else.
    const record = derivePayswapCapabilityRecord({
      providerId: PROVIDER,
      connectionId: TEST_ACCOUNT.connectionId,
      outcome: { kind: "verified", providerAccountId: "acct_controlled_1" },
      writeCapabilityEvidence: read!.evidence,
      now: NOW,
    });
    expect(record?.operations).toEqual([
      expect.objectContaining({
        operation: WRITE,
        status: "enabled",
        restrictions: [
          expect.objectContaining({ kind: "currency", allow: ["USD"] }),
          expect.objectContaining({ kind: "purpose" }),
          expect.objectContaining({ kind: "recipientKind" }),
        ],
      }),
    ]);
    expect(record?.evidence.providerAccountId).toBe("acct_controlled_1");
  });

  it("is absent when the provider is silent, refuses, or names no account — and nothing else supplies it", async () => {
    const unavailable = harness({ verify: () => ({ kind: "unavailable", detail: "down" }) });
    unavailable.install(WRITABLE);
    expect(await readPayswapInstalledAccountWriteEvidence(unavailable.path, TEST_ACCOUNT.connectionId)).toBeNull();
    await expect(askPayswapInstalledWritePermission(unavailable.path, PROVIDER, WRITE)).resolves.toMatchObject({
      kind: "refused",
      code: "account_not_connected",
    });

    const refused = harness({ verify: () => ({ kind: "auth-failed" }) });
    refused.install(WRITABLE);
    expect(await readPayswapInstalledAccountWriteEvidence(refused.path, TEST_ACCOUNT.connectionId)).toBeNull();

    const unnamed = harness({ verify: () => ({ kind: "verified", providerAccountId: "" }) });
    unnamed.install(WRITABLE);
    expect(await readPayswapInstalledAccountWriteEvidence(unnamed.path, TEST_ACCOUNT.connectionId)).toBeNull();

    // No connected account, a paused release, or a release with no served write: no evidence.
    expect(await readPayswapInstalledAccountWriteEvidence(harness({ account: null }).path, TEST_ACCOUNT.connectionId)).toBeNull();
    const paused = harness();
    paused.install(WRITABLE);
    paused.releases.pause(PROVIDER);
    expect(await readPayswapInstalledAccountWriteEvidence(paused.path, TEST_ACCOUNT.connectionId)).toBeNull();
    const readOnly = harness();
    readOnly.install(READ_ONLY);
    expect(await readPayswapInstalledAccountWriteEvidence(readOnly.path, TEST_ACCOUNT.connectionId)).toBeNull();
  });

  it("confirms no write the provider confirmed no currency for, and keeps a write the account has not permitted as restricted", async () => {
    const noCurrency = harness({ verify: () => ({ kind: "verified", providerAccountId: "acct_controlled_1" }) });
    noCurrency.install(WRITABLE);
    const read = await readPayswapInstalledAccountWriteEvidence(noCurrency.path, TEST_ACCOUNT.connectionId);
    expect(read?.evidence.operations).toEqual([
      { operation: WRITE, status: "restricted", reason: expect.stringContaining("confirmed no currency") },
    ]);
    await expect(askPayswapInstalledWritePermission(noCurrency.path, PROVIDER, WRITE)).resolves.toMatchObject({
      kind: "refused",
      code: "operation_not_served",
    });

    // A currency outside the host's verified table is not a confirmed currency.
    const exotic = harness({ verify: () => ({ kind: "verified", providerAccountId: "acct_controlled_1", currencies: ["XAU", "usd"] }) });
    exotic.install(WRITABLE);
    expect((await readPayswapInstalledAccountWriteEvidence(exotic.path, TEST_ACCOUNT.connectionId))?.evidence.operations[0]?.status).toBe("restricted");

    const notConsented = harness({ consented: [LOOKUP] });
    notConsented.install(WRITABLE);
    expect((await readPayswapInstalledAccountWriteEvidence(notConsented.path, TEST_ACCOUNT.connectionId))?.evidence.operations).toEqual([
      { operation: WRITE, status: "restricted", reason: expect.stringContaining("has not permitted") },
    ]);
  });

  it("asks the smaller of the policy's limit and the provider's, in minor units, before anything is planned", async () => {
    const capped = harness({ verify: () => ({ kind: "verified", providerAccountId: "acct_controlled_1", currencies: ["USD"], maxAmountMinor: "2000" }) });
    capped.install(WRITABLE);
    await expect(askPayswapInstalledWritePermission(capped.path, PROVIDER, WRITE, undefined, AMOUNT)).resolves.toMatchObject({
      kind: "refused",
      code: "amount_over_release_limit",
    });
    await expect(
      askPayswapInstalledWritePermission(capped.path, PROVIDER, WRITE, undefined, { value: "20.00", currency: "USD" }),
    ).resolves.toEqual({ kind: "permitted" });

    // A provider limit above the policy's leaves the policy's in force: 50000 minor is the fixture's.
    const generous = harness({ verify: () => ({ kind: "verified", providerAccountId: "acct_controlled_1", currencies: ["USD"], maxAmountMinor: "900000" }) });
    generous.install(WRITABLE);
    await expect(
      askPayswapInstalledWritePermission(generous.path, PROVIDER, WRITE, undefined, { value: "500.00", currency: "USD" }),
    ).resolves.toEqual({ kind: "permitted" });
    await expect(
      askPayswapInstalledWritePermission(generous.path, PROVIDER, WRITE, undefined, { value: "500.01", currency: "USD" }),
    ).resolves.toMatchObject({ kind: "refused", code: "amount_over_release_limit" });
  });
});

describe("a write through an installed release", () => {
  it("sends the plan's amount and currency, the account and the key — and nothing else", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    expect(await h.submit(h.adapter(), ref)).toEqual({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "col_controlled_1" },
      providerStatus: "pending",
      acknowledgedAt: NOW,
    });
    expect(h.examplePay.writeCalls).toHaveLength(1);
    const sent = h.examplePay.writeCalls[0]!;
    expect(sent.inputs).toEqual({ amountMinor: "2500", currency: "USD" });
    expect(Object.keys(sent.inputs)).toEqual(["amountMinor", "currency"]);
    expect(sent.account).toEqual(TEST_ACCOUNT);
    expect(sent.idempotencyKey).toBe(KEY);
    expect(sent.operation.operation).toBe(WRITE);
    expect(sent.adapter.release).toEqual(ref);
    // Three decisions, each asked once: the write's permission, then the read's.
    expect(h.asked).toEqual({ account: 1, consent: [WRITE, LOOKUP] });
  });

  it("refuses a plan approved under another release, under none, or for another provider, before any account or transport", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    const other: PayswapExtensionReleaseRef = { ...ref, version: "9.9.9" };
    expect(await codeOf(adapter.submit(approved(other)))).toBe("plan_release_mismatch");
    expect(await codeOf(adapter.submit({ ...approved(ref), release: undefined }))).toBe("plan_release_mismatch");
    expect(await codeOf(adapter.submit(approved(ref, { provider: "stripe" })))).toBe("plan_provider_mismatch");
    expect(h.examplePay.writeCalls).toHaveLength(0);
    expect(h.asked).toEqual(NOTHING_ASKED);
  });

  it("refuses once the release was updated, paused, revoked, removed or expired after approval", async () => {
    const cases: readonly [string, (h: Harness) => void][] = [
      ["updated", (h) => void h.install(WRITABLE_LATER)],
      ["paused", (h) => void h.releases.pause(PROVIDER)],
      ["revoked", (h) => void h.releases.revoke(PROVIDER)],
      ["removed", (h) => void h.releases.remove(PROVIDER)],
      ["expired", (h) => h.advance(Date.parse(RELEASE_FIXTURE_EXPIRES_AT) - RELEASE_FIXTURE_NOW + 60_000)],
    ];
    for (const [name, act] of cases) {
      const h = harness();
      // The adapter exists before the change, as it does for a plan approved and then interrupted.
      const ref = h.install(WRITABLE);
      const adapter = h.adapter();
      act(h);
      expect(await codeOf(h.submit(adapter, ref)), name).toBe("release_not_running");
      expect(h.examplePay.writeCalls, name).toHaveLength(0);
      expect(h.asked, name).toEqual(NOTHING_ASKED);
    }
  });

  it("asks the policy at use: an amount over its limit is refused, and after an update the limit is the new release's", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    // At the limit is within it.
    expect(await h.submit(h.adapter(), ref, { amount: { value: "500.00", currency: "USD" } })).toMatchObject({
      kind: "submitted",
    });
    expect(
      await codeOf(h.submit(h.adapter(), ref, { amount: { value: "500.01", currency: "USD" } })),
    ).toBe("amount_over_release_limit");
    // The merchant updates to a release whose policy permits less.
    const later = h.install(WRITABLE_LATER);
    expect(
      await codeOf(h.submit(h.adapter(), later, { amount: { value: "400.00", currency: "USD" } })),
    ).toBe("amount_over_release_limit");
    expect(await h.submit(h.adapter(), later, { amount: { value: "300.00", currency: "USD" } })).toMatchObject({
      kind: "submitted",
    });
    expect(h.examplePay.writeCalls).toHaveLength(2);
  });

  it("an amount the one conversion cannot send is refused", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    // More precision than the currency has; a currency outside the minor-unit table.
    expect(await codeOf(h.submit(adapter, ref, { amount: { value: "25.50", currency: "JPY" } }))).toBe(
      "amount_conversion_refused",
    );
    expect(await codeOf(h.submit(adapter, ref, { amount: { value: "25.00", currency: "XXA" } }))).toBe(
      "amount_conversion_refused",
    );
    expect(await codeOf(h.submit(adapter, ref, { amount: null }))).toBe("amount_required");
    expect(h.examplePay.writeCalls).toHaveLength(0);
  });

  it("a sandbox release runs a sandbox plan for a checkout the provider captures itself", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    const cases: readonly [Partial<PayswapProviderSubmission>, string][] = [
      [{ environment: "live" }, "environment_mismatch"],
      [{ captureMethod: "manual" }, "capture_method_unsupported"],
      [{ captureMethod: null }, "capture_method_unsupported"],
    ];
    for (const [overrides, code] of cases) {
      expect(await codeOf(h.submit(adapter, ref, overrides))).toBe(code);
    }
    expect(h.examplePay.writeCalls).toHaveLength(0);
    expect(h.asked).toEqual(NOTHING_ASKED);
  });

  it("asks for the account the plan names, connected and in test mode", async () => {
    const cases: readonly [HarnessOptions, string][] = [
      [{ account: null }, "account_not_connected"],
      [{ account: "ambiguous" }, "account_ambiguous"],
      [{ account: { connectionId: TEST_ACCOUNT.connectionId, mode: "live" } }, "account_mode_mismatch"],
    ];
    for (const [options, code] of cases) {
      const h = harness(options);
      const ref = h.install(WRITABLE);
      expect(await codeOf(h.submit(h.adapter(), ref))).toBe(code);
      expect(h.examplePay.writeCalls).toHaveLength(0);
    }
    // An account connected, but not the one the plan names.
    const h = harness();
    const ref = h.install(WRITABLE);
    expect(await codeOf(h.submit(h.adapter(), ref, { connectedAccountId: "conn_someone_else" }))).toBe(
      "account_not_connected",
    );
    expect(h.examplePay.writeCalls).toHaveLength(0);
  });

  it("asks the account's permission for the write and for the lookup that recovers it", async () => {
    const cases: readonly [readonly string[], string][] = [
      [[], WRITE],
      [[WRITE], LOOKUP],
      [[LOOKUP], WRITE],
    ];
    for (const [consented, refused] of cases) {
      const h = harness({ consented });
      const ref = h.install(WRITABLE);
      const outcome = await h.submit(h.adapter(), ref);
      expect(outcome).toMatchObject({ kind: "failed", code: "account_not_consented" });
      expect(outcome.kind === "failed" && outcome.message).toContain(refused);
      expect(h.examplePay.writeCalls).toHaveLength(0);
    }
    const h = harness();
    const ref = h.install(WRITABLE);
    expect(await h.submit(h.adapter(), ref)).toMatchObject({ kind: "submitted" });
  });

  it("asks the release again once the account has answered", async () => {
    const pausedAndResumed = harness({
      onAccount: (releases) => {
        // A pause and resume is reversible and keeps the release active — but it is a change.
        void releases.pause(PROVIDER);
        void releases.resume(PROVIDER);
      },
    });
    const ref = pausedAndResumed.install(WRITABLE);
    expect(await codeOf(pausedAndResumed.submit(pausedAndResumed.adapter(), ref))).toBe("extension_changed");
    expect(pausedAndResumed.examplePay.writeCalls).toHaveLength(0);

    const removed = harness({ onAccount: (releases) => void releases.remove(PROVIDER) });
    const first = removed.install(WRITABLE);
    expect(await codeOf(removed.submit(removed.adapter(), first))).toBe("release_not_running");
    expect(removed.examplePay.writeCalls).toHaveLength(0);
  });

  it("a retry with the same key reaches the provider as the same collection", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    const first = await h.submit(adapter, ref);
    const again = await h.submit(adapter, ref, { attempt: 2 });
    expect(again).toEqual(first);
    expect(h.examplePay.writeCalls).toHaveLength(2);
    expect(h.examplePay.collections.size).toBe(1);
  });
});

describe("after sending, nothing is a failure", () => {
  it("a transport that throws is unknown — never a failure", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    h.examplePay.failNextWrite();
    expect(await h.submit(h.adapter(), ref)).toMatchObject({ kind: "unknown", note: "transport_threw:controlled write outage" });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("the transport's own refusal is the one failure, and nothing was created", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    h.examplePay.refuseNextWrite("amount_below_provider_minimum");
    expect(await h.submit(h.adapter(), ref)).toEqual({
      kind: "failed",
      code: "amount_below_provider_minimum",
    });
    expect(h.examplePay.collections.size).toBe(0);
  });

  it("an answer outside the release's field limits is unknown, and nothing of it returns", async () => {
    const cases: readonly [string, Readonly<Record<string, unknown>>][] = [
      ["no reference", { reference: undefined }],
      ["a status outside the vocabulary", { status: "created" }],
      ["a checkout URL that is not https", { checkoutActionUrl: "http://checkout.example.test/col_1" }],
    ];
    for (const [name, answer] of cases) {
      const h = harness();
      const ref = h.install(WRITABLE);
      h.examplePay.answerNextWrite(answer);
      const outcome = await h.submit(h.adapter(), ref);
      expect(outcome, name).toMatchObject({ kind: "unknown", note: expect.stringContaining("answer_not_permitted") });
      expect(h.examplePay.collections.size, name).toBe(1);
    }
  });

  it("what the provider said beyond the request is dropped", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    h.examplePay.answerNextWrite({ payerEmail: "someone@example.test", raw: { internal: "x" } });
    expect(await h.submit(h.adapter(), ref)).toEqual({
      kind: "submitted",
      providerRef: { canonicalKind: "collection", providerObjectId: "col_controlled_1" },
      providerStatus: "pending",
      acknowledgedAt: NOW,
    });
  });
});

describe("reading it back", () => {
  const reference = { canonicalKind: "collection", providerObjectId: "col_controlled_1" } as const;

  it("reads back through the release's own lookup, for the account the plan named", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    await h.submit(adapter, ref);
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toEqual({
      kind: "pending",
      providerStatus: "pending",
    });
    const lookup = h.examplePay.calls.at(-1)!;
    expect(lookup.inputs).toEqual({ paymentReference: "col_controlled_1" });
    expect(lookup.account).toEqual(TEST_ACCOUNT);
    expect(lookup.operation.operation).toBe(LOOKUP);

    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toEqual({
      kind: "settled",
      providerRef: reference,
      providerStatus: "settled",
      settledAt: "2027-01-15T12:05:00.000Z",
      settledAmount: { value: "25.00", currency: "USD" },
    });

    const h2 = harness();
    const ref2 = h2.install(WRITABLE);
    const adapter2 = h2.adapter();
    await h2.submit(adapter2, ref2);
    h2.examplePay.fail("col_controlled_1");
    expect(await adapter2.readBack({ idempotencyKey: KEY, providerRef: reference })).toEqual({
      kind: "failed",
      reason: "provider_reports_failed",
      providerStatus: "failed",
    });
  });

  it("a settled answer without its evidence is unknown", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    await h.submit(adapter, ref);
    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    // The provider says settled but omits when: a truthful provider omits what it does not know.
    h.examplePay.leakNext({ settledAt: undefined });
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toMatchObject({
      kind: "unknown",
      note: expect.stringContaining("settled_without_evidence"),
    });
  });

  it("a collection the provider never recorded reads back as no record", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    await h.submit(adapter, ref);
    expect(
      await adapter.readBack({
        idempotencyKey: KEY,
        providerRef: { canonicalKind: "collection", providerObjectId: "col_never_recorded" },
      }),
    ).toEqual({ kind: "no-record" });
  });

  it("a refusal from the read is unknown, never a status", async () => {
    const paused = harness();
    const first = paused.install(WRITABLE);
    const pausedAdapter = paused.adapter();
    await paused.submit(pausedAdapter, first);
    const readsBefore = paused.examplePay.calls.length;
    paused.releases.pause(PROVIDER);
    expect(await pausedAdapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toMatchObject({
      kind: "unknown",
      note: "read_refused:release_not_running",
    });
    // The adapter's own question stops it: the provider is not asked.
    expect(paused.examplePay.calls).toHaveLength(readsBefore);

    const silent = harness();
    const second = silent.install(WRITABLE);
    const silentAdapter = silent.adapter();
    await silent.submit(silentAdapter, second);
    silent.examplePay.failNext();
    expect(await silentAdapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toEqual({
      kind: "unknown",
      note: "read_refused:provider_read_failed",
    });

    const withdrawn = harness();
    const third = withdrawn.install(WRITABLE);
    const withdrawnAdapter = withdrawn.adapter();
    await withdrawn.submit(withdrawnAdapter, third);
    withdrawn.consented.delete(LOOKUP);
    expect(await withdrawnAdapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toMatchObject({
      kind: "unknown",
      note: "read_refused:account_not_consented",
    });
  });

  it("needs a reference of the right kind and an account the host can name", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    await h.submit(adapter, ref);
    const readsBefore = h.examplePay.calls.length;
    for (const [badRef, note] of [
      [{ idempotencyKey: KEY }, "read_refused:no_reference"],
      [
        {
          idempotencyKey: KEY,
          providerRef: { canonicalKind: "refund", providerObjectId: "re_1" },
        },
        "read_refused:no_reference",
      ],
      [{ idempotencyKey: "idem_a_key_the_host_never_saw", providerRef: reference }, "account_not_resolved"],
    ] as const) {
      expect(await adapter.readBack(badRef)).toEqual({ kind: "unknown", note });
    }
    expect(h.examplePay.calls).toHaveLength(readsBefore);

    const nameless = harness({ resolveAccount: false });
    const namelessRef = nameless.install(WRITABLE);
    const namelessAdapter = nameless.adapter();
    await nameless.submit(namelessAdapter, namelessRef);
    expect(await namelessAdapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toEqual({
      kind: "unknown",
      note: "account_not_resolved",
    });
    expect(nameless.examplePay.calls).toHaveLength(0);
  });

  it("a reply about another payment never closes the leg", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const adapter = h.adapter();
    await h.submit(adapter, ref);
    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    h.examplePay.leakNext({ reference: "AC-42", status: "settled" });
    expect(await adapter.readBack({ idempotencyKey: KEY, providerRef: reference })).toMatchObject({
      kind: "unknown",
      note: "read_refused:result_not_permitted",
    });
  });
});

describe("joined: the leg port, the adapter and the read-back port over one durable store", () => {
  it("an approved plan dispatches once, is read back pending, closes settled, and is found again after a restart", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const plans = createPayswapPlannedOperationStore();
    const first = h.joined(h.adapter(), plans);
    first.approve(ref);
    expect(await first.dispatch()).toEqual({ kind: "submitted", providerRef: "col_controlled_1" });
    expect(h.examplePay.writeCalls).toHaveLength(1);
    expect(await first.readBack()).toEqual({ kind: "pending", note: "pending" });

    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    expect(await first.readBack()).toEqual({
      kind: "settled",
      providerRef: "col_controlled_1",
      settledAt: "2027-01-15T12:05:00.000Z",
      settledAmount: { value: "25.00", currency: "USD" },
    });

    // Everything closed and opened again: the adapter, the registry and the ports are new;
    // the plan store and the provider's word are what the host kept.
    h.restart();
    const after = h.joined(h.adapter(), plans);
    expect(await after.readBack()).toMatchObject({ kind: "settled", providerRef: "col_controlled_1" });
    // Nothing is sent a second time.
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("once the merchant updates, the plan approved under the earlier release is refused before the adapter is reached", async () => {
    const h = harness();
    const first = h.install(WRITABLE);
    const plans = createPayswapPlannedOperationStore();
    const joined = h.joined(h.adapter(), plans);
    joined.approve(first);
    const later = h.install(WRITABLE_LATER);
    expect(await joined.dispatch()).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("p8_bridge:release_not_running:"),
    });
    expect(h.asked).toEqual(NOTHING_ASKED);
    expect(h.examplePay.writeCalls).toHaveLength(0);

    // A plan approved under the new release dispatches, under the new policy's limit.
    const updated = h.joined(h.adapter(), plans);
    updated.approve(later, { value: "400.00", currency: "USD" });
    expect(await updated.dispatch({ value: "400.00", currency: "USD" })).toMatchObject({
      kind: "failed",
      reason: "amount_over_release_limit",
    });
    updated.approve(later, { value: "300.00", currency: "USD" });
    expect(await updated.dispatch({ value: "300.00", currency: "USD" })).toEqual({
      kind: "submitted",
      providerRef: "col_controlled_1",
    });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("the adapter's own refusals and uncertainties reach the saga with their code, or as unknown", async () => {
    const refused = harness({ consented: [LOOKUP] });
    const ref = refused.install(WRITABLE);
    const silent = refused.joined(refused.adapter(), createPayswapPlannedOperationStore());
    silent.approve(ref);
    expect(await silent.dispatch()).toEqual({ kind: "failed", reason: "account_not_consented" });

    const over = harness();
    const overRef = over.install(WRITABLE);
    const limited = over.joined(over.adapter(), createPayswapPlannedOperationStore());
    limited.approve(overRef, { value: "600.00", currency: "USD" });
    expect(await limited.dispatch({ value: "600.00", currency: "USD" })).toEqual({
      kind: "failed",
      reason: "amount_over_release_limit",
    });

    const outage = harness();
    const outageRef = outage.install(WRITABLE);
    const cut = outage.joined(outage.adapter(), createPayswapPlannedOperationStore());
    cut.approve(outageRef);
    outage.examplePay.failNextWrite();
    expect(await cut.dispatch()).toMatchObject({ kind: "unknown", note: expect.stringContaining("transport_threw") });
    // Nothing was acknowledged, so there is no dispatch to read back: the provider's word is asked.
    expect(await cut.readBack()).toMatchObject({ kind: "unknown" });
  });
});

describe("an approval belongs to one installation", () => {
  it("asked on its own, without the leg port, the adapter refuses a plan of another installation and itself once the installation changed under it", async () => {
    const h = harness();
    const first = h.install(WRITABLE);
    const earlier = h.adapter();
    h.releases.remove(PROVIDER);
    const again = h.install(WRITABLE);
    const current = h.releases.resolve(PROVIDER);
    if (current.kind !== "active") throw new Error("the release must be running");
    const barrier = current.consentBarrier;
    const running = h.adapter();
    // The adapter assembled after the reinstall carries the new installation; the earlier one carries none.
    expect(running.consentBarrier).toBe(barrier);
    expect(earlier.consentBarrier).toBeUndefined();

    // A plan approved before the removal, on the adapter of the new installation.
    expect(await codeOf(h.submit(running, first))).toBe("installation_changed");
    // A plan approved after the reinstall, on an adapter assembled before the removal.
    expect(await codeOf(h.submit(earlier, again, { consentBarrier: barrier }))).toBe("installation_changed");
    // Both from before, on an adapter object the installation changed under.
    expect(await codeOf(h.submit(earlier, first))).toBe("installation_changed");
    expect(h.examplePay.writeCalls).toHaveLength(0);

    // A fresh approval on the running installation dispatches.
    expect(await h.submit(running, again, { consentBarrier: barrier })).toMatchObject({ kind: "submitted" });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("a plan approved before removal is refused after the identical package is installed again, and a fresh approval dispatches", async () => {
    const h = harness();
    const first = h.install(WRITABLE);
    const plans = createPayswapPlannedOperationStore();
    const earlier = h.joined(h.adapter(), plans);
    earlier.approve(first);

    // Removed, and the same bytes installed again: the same release in all four fields, another installation.
    h.releases.remove(PROVIDER);
    const again = h.install(WRITABLE);
    expect(again).toEqual(first);

    // The plan approved under the earlier installation may not run on the new one, whichever adapter carries it.
    const running = h.joined(h.adapter(), plans);
    expect(await running.dispatch()).toMatchObject({ kind: "failed", reason: expect.stringContaining("installation") });
    expect(await earlier.dispatch()).toMatchObject({ kind: "failed" });
    expect(h.examplePay.writeCalls).toHaveLength(0);

    // A fresh approval under the running installation dispatches — on the new adapter only.
    running.approve(again);
    expect(await running.dispatch()).toEqual({ kind: "submitted", providerRef: "col_controlled_1" });
    expect(await earlier.dispatch()).toMatchObject({ kind: "failed", reason: expect.stringContaining("installation") });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("a pause and a resume alone keep the installation: the approved plan still dispatches", async () => {
    const h = harness();
    const ref = h.install(WRITABLE);
    const joined = h.joined(h.adapter(), createPayswapPlannedOperationStore());
    joined.approve(ref);
    h.releases.pause(PROVIDER);
    h.releases.resume(PROVIDER);
    expect(await joined.dispatch()).toEqual({ kind: "submitted", providerRef: "col_controlled_1" });
  });

  it("what was dispatched under the earlier installation is still read back after the reinstall", async () => {
    const h = harness();
    h.install(WRITABLE);
    const plans = createPayswapPlannedOperationStore();
    const joined = h.joined(h.adapter(), plans);
    joined.approve(h.install(WRITABLE));
    expect(await joined.dispatch()).toMatchObject({ kind: "submitted" });

    h.releases.remove(PROVIDER);
    h.install(WRITABLE);
    expect(await h.joined(h.adapter(), plans).readBack()).toEqual({ kind: "pending", note: "pending" });
    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    expect(await h.joined(h.adapter(), plans).readBack()).toMatchObject({ kind: "settled" });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("a payment that settled after an update is read back under the release that runs now, and nothing is submitted", async () => {
    const h = harness();
    const plans = createPayswapPlannedOperationStore();
    // The host binds a read back to its plan store, as the desktop does; the harness alone does not.
    const bound = () => {
      const resolved = h.releases.resolve(PROVIDER);
      if (resolved.kind !== "active") throw new Error("the release must be running");
      const assembly = createPayswapInstalledWriteAdapter(resolved.release.ref, {
        ...h.path, resolvePlan: (key) => plans.lookup(key),
      });
      if (assembly.kind !== "adapter") throw new Error(`the release must assemble an adapter: ${JSON.stringify(assembly)}`);
      return assembly.adapter;
    };
    const first = h.install(WRITABLE);
    const joined = h.joined(bound(), plans);
    joined.approve(first);
    expect(await joined.dispatch()).toMatchObject({ kind: "submitted" });

    // The update, then the customer pays. The plan names the earlier release; verifying is a read.
    h.install(WRITABLE_LATER);
    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    const reads = h.examplePay.calls.length;
    expect(await h.joined(bound(), plans).readBack()).toMatchObject({ kind: "settled" });
    expect(h.examplePay.calls).toHaveLength(reads + 1);
    // The one write stands: no grant is consumed and nothing is dispatched.
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("end to end on the durable production state: granting the account's permissions again cannot revive a payment approved before removal", async () => {
    const root = mkdtempSync(join(tmpdir(), "ps-installed-reinstall-"));
    dirs.push(root);
    const provider = createPayswapControlledExamplePay();
    /** One profile, as the desktop opens it: the durable production state, the release record and the account half over it. */
    const open = () => {
      const state = createPayswapDurableStateProduction({ dataRoot: root, releaseTrustAnchors: [signer.anchor] });
      const releases = createPayswapInstalledReleaseStore({
        faces: state.store,
        trustAnchors: [signer.anchor],
        platform: "win32",
        now: () => RELEASE_FIXTURE_NOW,
      });
      const accounts = createPayswapInstalledAdapterAccounts({
        catalogue: CATALOGUE,
        installedReleases: releases,
        connectionStore: createPayswapConnectionRecordStore({ resolveStorePath: () => join(root, "connections.json") }),
        consents: state.adapterConsents,
        mintConnectionId: () => TEST_ACCOUNT.connectionId,
        services: [
          {
            service: "Example Pay",
            simulated: true,
            verify: async () => ({ kind: "verified" as const, providerAccountId: "acct_controlled_1" }),
          },
        ],
      });
      return { state, releases, accounts };
    };
    /** The product path over it: the release's adapter in the registry, the leg port and the read-back port. */
    const joined = (profile: ReturnType<typeof open>) => {
      const resolved = profile.releases.resolve(PROVIDER);
      if (resolved.kind !== "active") throw new Error("the release must be running");
      const reader = createPayswapInstalledAdapterReader({
        installedReleases: profile.releases,
        catalogue: CATALOGUE,
        transports: [provider.transport],
        accounts: profile.accounts.accounts,
      });
      const assembly = createPayswapInstalledWriteAdapter(resolved.release.ref, {
        installedReleases: profile.releases,
        catalogue: CATALOGUE,
        writeTransports: [provider.writeTransport],
        accounts: profile.accounts.accounts,
        lookup: reader.lookup,
        // The host's answer to "which account did this plan name", from its own plan store.
        resolveAccount: (idempotencyKey) => {
          const plan = profile.state.plannedOperations.lookup(idempotencyKey);
          return plan === null ? null : { connectionId: plan.connectedAccountId };
        },
        now: () => RELEASE_FIXTURE_NOW,
      });
      if (assembly.kind !== "adapter") {
        throw new Error(`the release must assemble an adapter: ${JSON.stringify(assembly)}`);
      }
      const adapters = createPayswapProviderAdapterRegistry();
      adapters.register(assembly.adapter);
      const legPort = createPayswapProviderLegPort({
        adapter: assembly.adapter,
        plans: profile.state.plannedOperations,
        isReleaseRunning: createPayswapReleaseRunningReader(profile.releases),
      });
      const readBackPort = createPayswapProviderReadBackPort({
        adapters,
        plans: profile.state.plannedOperations,
        evidence: profile.state.evidence,
      });
      return {
        adapter: assembly.adapter,
        dispatch: (submission: PayswapExecutionLegSubmission) => legPort.submitLeg(submission),
        readBack: (idempotencyKey: string) => readBackPort.readBackLeg({ idempotencyKey }),
      };
    };

    let profile = open();
    try {
      const first = profile.releases.install(WRITABLE);
      if (first.kind !== "installed") throw new Error("the original installation must succeed");
      const enabledOperations = [LOOKUP, WRITE];
      expect((await profile.accounts.connect({ providerId: PROVIDER, enabledOperations })).kind).toBe("connected");
      // The one payment the merchant approved, as the planner would have derived it.
      profile.state.plannedOperations.put(approved(first.release.ref));
      expect(profile.releases.remove(PROVIDER).kind).toBe("changed");

      // Everything closed and opened again; the identical package is installed; the account grants again.
      profile.state.close();
      profile = open();
      const next = profile.releases.install(WRITABLE);
      if (next.kind !== "installed") throw new Error("the reinstall must succeed");
      const current = profile.releases.resolve(PROVIDER);
      if (current.kind !== "active") throw new Error("the release must be running");
      expect((await profile.accounts.consent({ connectionId: TEST_ACCOUNT.connectionId, enabledOperations, expectedSequence: current.sequence })).kind).toBe("connected");

      const path = joined(profile);
      // Granting the account's permissions again is not a payment approval.
      expect(await path.dispatch(leg())).toMatchObject({ kind: "failed", reason: expect.stringContaining("installation") });
      expect(provider.writeCalls).toHaveLength(0);

      // A fresh approval under the running installation dispatches once and reads back.
      const freshKey = "idem_abcdef0123456789abcdef0123456789";
      const fresh = approved(next.release.ref, {
        idempotencyKey: freshKey,
        authorizationId: "auth_fresh",
        consentBarrier: path.adapter.consentBarrier,
      });
      profile.state.plannedOperations.put(fresh);
      expect(await path.dispatch(leg(AMOUNT, { idempotencyKey: freshKey, authorizationId: "auth_fresh" }))).toMatchObject({
        kind: "submitted",
        providerRef: "col_controlled_1",
      });
      expect(provider.writeCalls).toHaveLength(1);
      expect(await path.readBack(freshKey)).toMatchObject({ kind: "pending" });
      provider.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
      expect(await path.readBack(freshKey)).toMatchObject({ kind: "settled", settledAmount: AMOUNT });
    } finally {
      profile.state.close();
    }
  });
});

describe("the example the builder emits", () => {
  it("asks only for what a plan carries, and leaves the 1.0.0 sample exactly as it was signed", () => {
    const original = examplePayDefinition();
    expect(original.version).toBe("1.0.0");
    const draft = examplePayCollectionDefinition();
    expect(draft.version).toBe("1.2.0");
    const [lookup, checkout] = draft.requestedOperations;
    expect(checkout?.inputFields).toEqual(["amountMinor", "currency"]);
    expect(lookup?.outputFields).toContain("settledAt");
    // Nothing else differs: publisher, provider id, profiles and the checkout's outputs.
    expect({ ...draft, version: original.version, requestedOperations: original.requestedOperations }).toEqual(original);
  });

  it("is served for a write, and carries one collection through to a settled read-back", async () => {
    const h = harness();
    const draft = examplePayCollectionDefinition();
    const release = h.install(
      signer.bundle({
        definition: encodeProviderDraft(draft),
        policyOverrides: { ...policy, version: draft.version, revision: 3 },
      }),
    );
    const joined = h.joined(h.adapter(), createPayswapPlannedOperationStore());
    joined.approve(release);
    expect(await joined.dispatch()).toMatchObject({ kind: "submitted", providerRef: "col_controlled_1" });
    expect(await joined.readBack()).toMatchObject({ kind: "pending" });
    h.examplePay.settle("col_controlled_1", "2027-01-15T12:05:00.000Z");
    expect(await joined.readBack()).toMatchObject({ kind: "settled", settledAmount: AMOUNT });
    expect(h.examplePay.writeCalls).toHaveLength(1);
  });

  it("restores what it created before a restart from its own journal, without writing again", () => {
    const first = {
      key: "idem_0123456789abcdef0123456789abcdef",
      collection: {
        reference: "col_controlled_1",
        status: "pending" as const,
        amountMinor: "2500",
        currency: "USD",
        checkoutActionUrl: "https://checkout.example.test/col_controlled_1",
      },
    };
    const journal = [first, { ...first, key: "idem_abcdef0123456789abcdef0123456789", collection: { ...first.collection, reference: "col_controlled_2" } }];
    const after = createPayswapControlledExamplePay(undefined, journal);
    expect([...after.collections.keys()]).toEqual(["col_controlled_1", "col_controlled_2"]);
    expect(after.writeCalls).toHaveLength(0);
    // A journal out of order, or with a key seen twice, is not the provider's own record.
    expect(() => createPayswapControlledExamplePay(undefined, [journal[1]!])).toThrow(/journal/);
    expect(() => createPayswapControlledExamplePay(undefined, [first, first])).toThrow(/journal/);
  });
});
