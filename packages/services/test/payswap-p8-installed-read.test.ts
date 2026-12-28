/**
 * P8.3 law battery — a read through an installed release: "Did booking AC-42 get paid?"
 *
 * Spec: docs/payswap/p9/provider-admission.md "Reads through an installed release".
 * Law: packages/services/src/payswap/CONTRACT.md "P8.3 · Reads through an installed release".
 *
 * What this battery pins:
 * - installation alone answers nothing: a read needs the release, a connected account and
 *   that account's own consent, each asked and none inferred;
 * - a consented read returns exactly the fields the release requests, in catalogue order;
 * - a restricted revision removes fields from the result while the provider still says them;
 * - an input or operation the release does not request is refused before the account or the
 *   provider is touched, and a write never runs through a read;
 * - pause, revoke and remove stop the next read before any provider call, across restart;
 * - a release that stops verifying (expired policy, withdrawn anchor) stops running;
 * - the host decides reachability: no catalogue entry or no transport, no read — so an
 *   installed simulated release finds nothing on a host that offers only real transports;
 * - a sandbox release runs only against a test account;
 * - a provider answer outside the release's limits returns nothing of itself;
 * - the compiler is one law: what Settings shows for review is exactly what can run.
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
  PAYSWAP_INSTALLED_READ_REFUSAL_CODES,
  PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES,
  PAYSWAP_PAYMENT_LOOKUP,
  compilePayswapInstalledRelease,
  payswapAdapterLookupInputSchema,
  payswapAdapterLookupValueSchema,
  payswapInstalledReadResultSchema,
  resolvePayswapProviderProfile,
  type PayswapAdapterDestination,
  type PayswapInstalledReadResult,
  type PayswapReleaseTrustAnchor,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayDefinition } from "@zcode/shared/payswap-provider-draft";
import { createPayswapAdapterInstaller } from "../src/payswap/adapterInstaller.js";
import { createPayswapDurableStateStore, type PayswapDurableStateStore } from "../src/payswap/durableState.js";
import {
  createPayswapInstalledAdapterReader,
  type PayswapInstalledAdapterAccount,
  type PayswapInstalledAdapterReader,
  type PayswapInstalledAdapterReaderDependencies,
  type PayswapProfileReadTransport,
} from "../src/payswap/installedAdapterReader.js";
import { createPayswapInstalledReleaseStore } from "../src/payswap/installedReleaseStore.js";
import { createPayswapControlledExamplePay } from "./helpers/payswapControlledExamplePay.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_NOW,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "./helpers/payswapReleaseFixture.js";

const LOOKUP = "payment_objects.read";
const ALL_LOOKUP_OUTPUTS = ["reference", "status", "amountMinor", "currency", "settledAt"];
const TEST_ACCOUNT: PayswapInstalledAdapterAccount = { connectionId: "conn-controlled-1", mode: "test" };

const signer = createPayswapReleaseFixture();
const policy = {
  issuedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
  regions: ["GH"],
  limits: { maxAmountMinor: "50000" },
};
/** 1.0.0 · lookup with every field, and checkout. */
const FIRST = signer.bundle({ policyOverrides: policy });
/** 1.1.0 · lookup only. Amount and currency are no longer requested. */
const SECOND = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayDefinition(),
    version: "1.1.0",
    requestedOperations: [
      { ...examplePayDefinition().requestedOperations[0]!, outputFields: ["reference", "status"] },
    ],
  }),
  policyOverrides: {
    ...policy,
    version: "1.1.0",
    revision: 2,
    scopes: ["payments.read"],
    operations: [{ operation: LOOKUP, profile: "payment-lookup-v1" }],
    limits: null,
  },
});
/** 1.3.0 · checkout only: nothing a lookup may serve. */
const COLLECTION_ONLY = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayDefinition(),
    version: "1.3.0",
    requestedOperations: [examplePayDefinition().requestedOperations[1]!],
  }),
  policyOverrides: {
    ...policy,
    version: "1.3.0",
    revision: 4,
    scopes: ["checkouts.create"],
    operations: [{ operation: "collections.create", profile: "hosted-collection-v1" }],
  },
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

type Releases = ReturnType<typeof createPayswapInstalledReleaseStore>;
interface OpenOptions {
  readonly trustAnchors?: readonly PayswapReleaseTrustAnchor[];
  readonly catalogue?: readonly PayswapAdapterDestination[];
  readonly transports?: readonly PayswapProfileReadTransport[];
}
interface HarnessOptions extends OpenOptions {
  /** `null` = no account connected. */
  readonly account?: PayswapInstalledAdapterAccount | null;
  readonly consented?: readonly string[];
}

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];

afterEach(() => {
  // Windows file locks: close every connection before the directory is removed.
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One isolated profile with the controlled provider behind it. */
function harness(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ps-installed-read-"));
  dirs.push(dir);
  const path = join(dir, "state.sqlite");
  const examplePay = createPayswapControlledExamplePay();
  const account = options.account === undefined ? TEST_ACCOUNT : options.account;
  const consented = new Set(options.consented ?? [LOOKUP]);
  const asked = { account: 0, consent: 0 };
  const accounts: PayswapInstalledAdapterReaderDependencies["accounts"] = {
    connected: async () => {
      asked.account += 1;
      return account === null ? { kind: "none" } : { kind: "account", account };
    },
    consents: async ({ operation }) => {
      asked.consent += 1;
      return consented.has(operation.operation);
    },
  };
  let clock = RELEASE_FIXTURE_NOW;
  let current!: {
    readonly store: PayswapDurableStateStore;
    readonly installedReleases: Releases;
    reader: PayswapInstalledAdapterReader;
    readonly build: (overrides?: Partial<PayswapInstalledAdapterReaderDependencies>) => PayswapInstalledAdapterReader;
  };
  const open = (openOptions: OpenOptions = {}) => {
    const store = createPayswapDurableStateStore({ databasePath: path });
    stores.push(store);
    const installedReleases = createPayswapInstalledReleaseStore({
      faces: store,
      trustAnchors: openOptions.trustAnchors ?? [signer.anchor],
      platform: "win32",
      now: () => clock,
    });
    const catalogue = openOptions.catalogue ?? CATALOGUE;
    const transports = openOptions.transports ?? [examplePay.transport];
    const build = (overrides: Partial<PayswapInstalledAdapterReaderDependencies> = {}) =>
      createPayswapInstalledAdapterReader({ installedReleases, catalogue, transports, accounts, ...overrides });
    current = { store, installedReleases, reader: build(), build };
    return current;
  };
  open(options);
  return {
    examplePay,
    asked,
    get store() {
      return current.store;
    },
    get releases() {
      return current.installedReleases;
    },
    ask(
      reference = "AC-42",
      extra: Readonly<Record<string, unknown>> = {},
      operation = LOOKUP,
      providerId: string = PROVIDER,
    ): Promise<PayswapInstalledReadResult> {
      return current.reader.read({ providerId, operation, fields: { paymentReference: reference, ...extra } });
    },
    /** The New Task face's read: a provider and a reference, and nothing else to choose. */
    look(reference = "AC-42", connectionId?: string): Promise<PayswapInstalledReadResult> {
      return current.reader.lookup({
        providerId: PROVIDER,
        paymentReference: reference,
        ...(connectionId === undefined ? {} : { connectionId }),
      });
    },
    install(bytes: Uint8Array) {
      const result = current.installedReleases.install(bytes);
      if (result.kind === "refused") {
        throw new Error(`the fixture must install: ${result.issues.map((issue) => issue.code).join(", ")}`);
      }
      return result;
    },
    /** Every connection is closed and the same file is opened again, as a restart does. */
    restart(openOptions: OpenOptions = {}) {
      for (const store of stores.splice(0)) store.close();
      return open(openOptions);
    },
    /** A new reader over the same store, account and provider. */
    rebuild(overrides: Partial<PayswapInstalledAdapterReaderDependencies>) {
      current.reader = current.build(overrides);
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}

/** The verified release inside a signed fixture, read through a real store. */
function verified(h: ReturnType<typeof harness>, bytes: Uint8Array) {
  const result = h.releases.inspect(bytes);
  if (result.kind !== "resolved") throw new Error(`the fixture must verify: ${result.kind}`);
  return result.release;
}

describe("three decisions, asked separately", () => {
  it("answers nothing before the release is installed, the account connected and the account has consented", async () => {
    const h = harness({ account: null, consented: [] });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_absent" });
    h.install(FIRST);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_connected" });
    h.restart();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(h.examplePay.calls).toHaveLength(0);
    // The account is asked only once a release is active; consent only once an account exists.
    expect(h.asked).toEqual({ account: 2, consent: 0 });
  });

  it("answers nothing while the account has not permitted the operation", async () => {
    const h = harness({ consented: [] });
    h.install(FIRST);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.asked).toEqual({ account: 1, consent: 1 });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("returns exactly the approved fields of the booking the customer asked about", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.ask("AC-42")).toEqual({
      kind: "read",
      adapter: {
        providerId: PROVIDER,
        version: "1.0.0",
        revision: 1,
        policyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        simulated: true,
      },
      connectionId: "conn-controlled-1",
      operation: LOOKUP,
      profile: "payment-lookup-v1",
      fields: {
        reference: "AC-42",
        status: "settled",
        amountMinor: "50000",
        currency: "GHS",
        settledAt: "2026-12-27T10:15:00.000Z",
      },
    });
    const call = h.examplePay.calls[0]!;
    expect(call.inputs).toEqual({ paymentReference: "AC-42" });
    expect(call.account).toEqual(TEST_ACCOUNT);
    expect(call.operation.outputs).toEqual(ALL_LOOKUP_OUTPUTS);
  });

  it("is honest about a pending or unknown booking: an absent field is omitted, never invented", async () => {
    const h = harness();
    h.install(FIRST);
    const read = await h.ask("AC-43");
    expect(read.kind === "read" && read.fields).toEqual({
      reference: "AC-43",
      status: "pending",
      amountMinor: "18000",
      currency: "GHS",
    });
    const unknown = await h.ask("AC-99");
    expect(unknown.kind === "read" && unknown.fields).toEqual({ reference: "AC-99", status: "no-record" });
  });
});

describe("the release narrows", () => {
  it("refuses an input or operation the release does not request before touching the account or the provider", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.ask("AC-42", { payerContactRef: "someone@example.com" })).toMatchObject({
      kind: "refused",
      code: "input_not_permitted",
    });
    expect(await h.ask("")).toMatchObject({ kind: "refused", code: "input_invalid" });
    expect(await h.ask("AC-42", {}, "refunds.create")).toMatchObject({
      kind: "refused",
      code: "operation_not_permitted",
    });
    expect(await h.ask("AC-42", {}, "payment_objects.write")).toMatchObject({
      kind: "refused",
      code: "operation_not_permitted",
    });
    expect(h.asked).toEqual({ account: 0, consent: 0 });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("never runs a write through a read, even one the release requests", async () => {
    const h = harness({ consented: [LOOKUP, "collections.create"] });
    h.install(FIRST);
    expect(await h.ask("AC-42", { amountMinor: "50000", currency: "GHS" }, "collections.create")).toMatchObject({
      kind: "refused",
      code: "write_not_served",
    });
    expect(h.asked).toEqual({ account: 0, consent: 0 });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("removes amount and currency from the result under the restricted revision, while the provider still reports them", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.ask()).toMatchObject({ kind: "read", fields: { amountMinor: "50000", currency: "GHS" } });
    h.install(SECOND);
    const result = await h.ask();
    expect(result).toMatchObject({ kind: "read", adapter: { version: "1.1.0", revision: 2 } });
    expect(result.kind === "read" && result.fields).toEqual({ reference: "AC-42", status: "settled" });
    expect(result.kind === "read" && JSON.stringify(result.fields)).not.toMatch(/50000|GHS/);
    // The provider was asked in full both times; the host, not the provider, withheld the rest.
    expect(h.examplePay.calls).toHaveLength(2);
    expect(h.examplePay.calls[1]!.operation.outputs).toEqual(["reference", "status"]);
    expect(await h.ask("AC-42", {}, "collections.create")).toMatchObject({
      kind: "refused",
      code: "operation_not_permitted",
    });
  });
});

describe("stopped by the user", () => {
  it("pause, revoke and remove stop the next read before any provider call, and nothing lives only in memory", async () => {
    const h = harness();
    h.install(FIRST);
    expect((await h.ask()).kind).toBe("read");
    expect(h.releases.pause(PROVIDER).kind).toBe("changed");
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_paused" });
    h.restart();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_paused" });
    expect(h.releases.resume(PROVIDER).kind).toBe("changed");
    expect((await h.ask()).kind).toBe("read");
    expect(h.releases.revoke(PROVIDER).kind).toBe("changed");
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_revoked" });
    expect(h.releases.remove(PROVIDER).kind).toBe("changed");
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_removed" });
    h.restart();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_removed" });
    expect(h.examplePay.calls).toHaveLength(2);
    // A stopped adapter never reaches the account half either.
    expect(h.asked).toEqual({ account: 4, consent: 4 });
  });
});

describe("stopped by the release", () => {
  it("stops running when its policy expires, and again after restart", async () => {
    const h = harness();
    h.install(FIRST);
    h.advance(Date.parse(RELEASE_FIXTURE_EXPIRES_AT) - RELEASE_FIXTURE_NOW);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_unverifiable" });
    h.restart();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_unverifiable" });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("stops running when the host no longer trusts its release authority", async () => {
    const h = harness();
    h.install(FIRST);
    h.restart({ trustAnchors: [] });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_unverifiable" });
    expect(h.examplePay.calls).toHaveLength(0);
  });
});

describe("the host decides reachability", () => {
  it("runs an installed release only against a catalogue entry that names its exact binding", async () => {
    const h = harness();
    h.install(FIRST);
    h.rebuild({ catalogue: [] });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "adapter_unavailable" });
    h.rebuild({ catalogue: [{ ...CATALOGUE[0]!, bindingDigest: "0".repeat(64) }] });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "adapter_unavailable" });
    expect(h.asked).toEqual({ account: 0, consent: 0 });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("finds nothing to run on for a simulated release when the host offers only real transports", async () => {
    const h = harness();
    h.install(FIRST);
    // Same service and profile, but a real transport: the distributable build never carries the synthetic one.
    h.rebuild({ transports: [{ ...h.examplePay.transport, simulated: false }] });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "transport_unavailable" });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("runs a sandbox release only against a test account", async () => {
    const h = harness({ account: { connectionId: "conn-live", mode: "live" } });
    h.install(FIRST);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_mode_mismatch" });
    expect(h.asked).toEqual({ account: 1, consent: 0 });
    expect(h.examplePay.calls).toHaveLength(0);
  });
});

describe("the provider's answer", () => {
  it("returns nothing of an answer that breaks the release's field limits", async () => {
    const h = harness();
    h.install(FIRST);
    h.examplePay.leakNext({ amountMinor: "50000.00" });
    expect(await h.ask()).toMatchObject({
      kind: "refused",
      code: "result_not_permitted",
      detail: expect.stringContaining("amountMinor"),
    });
    expect((await h.ask()).kind).toBe("read");
  });

  it("drops what the provider says beyond the release, including personal data", async () => {
    const h = harness();
    h.install(SECOND);
    h.examplePay.leakNext({ amountMinor: "50000", payerEmail: "payer@example.com", internalNote: "never leaves the host" });
    const result = await h.ask();
    expect(result.kind === "read" && result.fields).toEqual({ reference: "AC-42", status: "settled" });
  });

  it("says the provider did not answer, and answers the next time", async () => {
    const h = harness();
    h.install(FIRST);
    h.examplePay.failNext();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "provider_read_failed" });
    expect((await h.ask()).kind).toBe("read");
  });
});

describe("a merchant checking a specific payment", () => {
  it("never confirms AC-43 from a provider response for settled AC-42", async () => {
    const h = harness();
    h.install(SECOND);
    h.examplePay.leakNext({ reference: "AC-42", status: "settled" });
    const answer = await h.look("AC-43");
    expect(answer).toMatchObject({ kind: "refused", code: "result_not_permitted" });
    expect(JSON.stringify(answer)).not.toContain("AC-42");
  });

  it("stops before dispatch if the merchant pauses during consent", async () => {
    const h = harness();
    h.install(SECOND);
    h.rebuild({
      accounts: {
        connected: async () => ({ kind: "account", account: TEST_ACCOUNT }),
        consents: async () => {
          expect(h.releases.pause(PROVIDER).kind).toBe("changed");
          return true;
        },
      },
    });
    expect(await h.look("AC-42")).toMatchObject({ kind: "refused", code: "extension_paused" });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("discards a reply if the release was replaced during the read", async () => {
    const h = harness();
    h.install(FIRST);
    h.rebuild({
      transports: [{
        ...h.examplePay.transport,
        read: async (request) => {
          const answer = await h.examplePay.transport.read(request);
          h.install(SECOND);
          return answer;
        },
      }],
    });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_changed" });
    expect(h.examplePay.calls).toHaveLength(1);
  });

  it("says the adapter changed — not that it stopped, not that it fails to verify — when it was paused and resumed during the read", async () => {
    const h = harness();
    h.install(FIRST);
    let interfered = false;
    h.rebuild({
      transports: [{
        ...h.examplePay.transport,
        read: async (request) => {
          const answer = await h.examplePay.transport.read(request);
          if (interfered) return answer;
          interfered = true;
          expect(h.releases.pause(PROVIDER).kind).toBe("changed");
          expect(h.releases.resume(PROVIDER).kind).toBe("changed");
          return answer;
        },
      }],
    });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_changed" });
    // It is installed and verifiable throughout: the next read answers.
    expect((await h.ask()).kind).toBe("read");
  });

  it("discards a reply when permission is withdrawn while the provider answers", async () => {
    const h = harness();
    h.install(FIRST);
    h.rebuild({
      accounts: {
        connected: async () => ({ kind: "account", account: TEST_ACCOUNT }),
        consents: async () => h.examplePay.calls.length === 0,
      },
    });
    expect(await h.look()).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(1);
  });
});

describe("the lookup face", () => {
  it("is the catalogue's own read: the reference is its one input and the operation is the profile's", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.look("AC-42")).toEqual(await h.ask("AC-42"));
    expect(h.examplePay.calls).toHaveLength(2);
    const call = h.examplePay.calls[1]!;
    expect(call.inputs).toEqual({ paymentReference: "AC-42" });
    expect(call.operation.operation).toBe(LOOKUP);
    expect(call.operation.profile).toBe("payment-lookup-v1");
    // Nothing was skipped on the way: both reads asked the account and its consent.
    expect(h.asked).toEqual({ account: 4, consent: 4 });
  });

  it("passes a named account through unchanged", async () => {
    const h = harness();
    h.install(FIRST);
    const named: (string | undefined)[] = [];
    h.rebuild({
      accounts: {
        connected: async (_providerId, connectionId) => {
          named.push(connectionId);
          return { kind: "account", account: { ...TEST_ACCOUNT, connectionId: connectionId ?? TEST_ACCOUNT.connectionId } };
        },
        consents: async () => true,
      },
    });
    expect((await h.look("AC-42", "conn-named")).kind).toBe("read");
    expect((await h.look("AC-42")).kind).toBe("read");
    expect(named).toEqual(["conn-named", "conn-named", undefined, TEST_ACCOUNT.connectionId]);
  });

  it("serves a release that does not request the lookup with a refusal, before any account or provider", async () => {
    const h = harness();
    h.install(COLLECTION_ONLY);
    expect(await h.look()).toMatchObject({ kind: "refused", code: "operation_not_permitted" });
    expect(h.asked).toEqual({ account: 0, consent: 0 });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("is stopped by a paused or removed adapter like any other read", async () => {
    const h = harness();
    h.install(FIRST);
    expect((await h.look()).kind).toBe("read");
    h.releases.pause(PROVIDER);
    expect(await h.look()).toMatchObject({ kind: "refused", code: "extension_paused" });
    h.releases.remove(PROVIDER);
    expect(await h.look()).toMatchObject({ kind: "refused", code: "extension_removed" });
    expect(h.examplePay.calls).toHaveLength(1);
  });
});

describe("the wire law of a read", () => {
  const read = {
    kind: "read",
    adapter: { providerId: PROVIDER, version: "1.0.0", revision: 1, policyDigest: "a".repeat(64), simulated: true },
    connectionId: "conn-controlled-1",
    operation: LOOKUP,
    profile: "payment-lookup-v1",
    fields: { reference: "AC-42", status: "settled" },
  };

  it("carries exactly a read and a typed refusal, and nothing wider", () => {
    expect(payswapInstalledReadResultSchema.safeParse(read).success).toBe(true);
    for (const code of PAYSWAP_INSTALLED_READ_REFUSAL_CODES) {
      expect(payswapInstalledReadResultSchema.safeParse({ kind: "refused", code, detail: "why" }).success).toBe(true);
    }
    // A code outside the closed set, a field the wire never named, a profile the catalogue does not have.
    expect(payswapInstalledReadResultSchema.safeParse({ kind: "refused", code: "paused", detail: "why" }).success).toBe(
      false,
    );
    expect(payswapInstalledReadResultSchema.safeParse({ ...read, binding: "never on the wire" }).success).toBe(false);
    expect(payswapInstalledReadResultSchema.safeParse({ ...read, profile: "made-up-v1" }).success).toBe(false);
  });

  it("says one true sentence for every refusal", () => {
    for (const code of PAYSWAP_INSTALLED_READ_REFUSAL_CODES) {
      expect(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES[code], code).toMatch(/^[A-Z].+\.$/);
    }
    expect(Object.keys(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES)).toHaveLength(PAYSWAP_INSTALLED_READ_REFUSAL_CODES.length);
    // A changed adapter asks again; one that no longer verifies asks for a reinstall. Never swapped.
    expect(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES.extension_changed).toMatch(/[Aa]sk again\.$/);
    expect(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES.extension_changed).not.toMatch(/reinstall/i);
    expect(PAYSWAP_INSTALLED_READ_REFUSAL_MESSAGES.extension_unverifiable).toMatch(/reinstall/i);
  });

  it("fixes the lookup to one row of the catalogue: its profile, its operation and its one input", () => {
    const profile = resolvePayswapProviderProfile(PAYSWAP_PAYMENT_LOOKUP.profile);
    expect(profile?.operation).toBe(PAYSWAP_PAYMENT_LOOKUP.operation);
    expect(profile?.inputs.map((field) => field.name)).toEqual([PAYSWAP_PAYMENT_LOOKUP.input]);
    // The lookup's own wire admits that operation and profile, and no other.
    const narrowed = { ...read, operation: PAYSWAP_PAYMENT_LOOKUP.operation, profile: PAYSWAP_PAYMENT_LOOKUP.profile };
    expect(payswapAdapterLookupValueSchema.safeParse(narrowed).success).toBe(true);
    expect(payswapAdapterLookupValueSchema.safeParse({ ...narrowed, operation: "payouts.read" }).success).toBe(false);
    expect(
      payswapAdapterLookupValueSchema.safeParse({ kind: "refused", code: "extension_paused", detail: "why" }).success,
    ).toBe(true);
  });

  it("lets a caller name a provider, a reference and an account, and nothing else", () => {
    const named = { providerId: PROVIDER, paymentReference: "AC-42", connectionId: "conn-1" };
    expect(payswapAdapterLookupInputSchema.safeParse(named).success).toBe(true);
    expect(payswapAdapterLookupInputSchema.safeParse({ providerId: PROVIDER, paymentReference: "AC-42" }).success).toBe(
      true,
    );
    // An operation, a profile, fields, a scope or an empty reference are not the caller's to choose.
    for (const notTheirs of [
      { operation: LOOKUP },
      { profile: PAYSWAP_PAYMENT_LOOKUP.profile },
      { fields: { paymentReference: "AC-42" } },
      { workspace: "w1" },
      { paymentReference: "" },
    ]) {
      expect(payswapAdapterLookupInputSchema.safeParse({ ...named, ...notTheirs }).success).toBe(false);
    }
  });
});

describe("the compiler", () => {
  it("compiles only what the policy permits and the definition requests, and freezes it", () => {
    const h = harness();
    const compiled = compilePayswapInstalledRelease(verified(h, FIRST), CATALOGUE);
    expect(compiled.kind).toBe("compiled");
    if (compiled.kind !== "compiled") throw new Error("unreachable");
    const { adapter } = compiled;
    expect(adapter).toMatchObject({
      providerId: PROVIDER,
      release: { providerId: PROVIDER, version: "1.0.0", policyRevision: 1 },
      publisher: "example-labs",
      mode: "sandbox",
      scopes: ["payments.read", "checkouts.create"],
      regions: ["GH"],
      maxAmountMinor: "50000",
      service: "Example Pay",
      destinations: ["Controlled test ledger"],
      simulated: true,
    });
    expect(adapter.operations).toEqual([
      { operation: LOOKUP, profile: "payment-lookup-v1", inputs: ["paymentReference"], outputs: ALL_LOOKUP_OUTPUTS },
      {
        operation: "collections.create",
        profile: "hosted-collection-v1",
        inputs: ["amountMinor", "currency", "payerContactRef"],
        outputs: ["reference", "status", "checkoutActionUrl"],
      },
    ]);
    expect(Object.isFrozen(adapter)).toBe(true);
    expect(Object.isFrozen(adapter.operations)).toBe(true);
    // Reachability is the host's fact, never the release's.
    expect(adapter).not.toHaveProperty("binding");
    expect(JSON.stringify(adapter)).not.toContain("schemaVersion");
  });

  it("refuses when a permitted operation is not requested, or the definition no longer fits the catalogue", () => {
    const h = harness();
    const release = verified(h, FIRST);
    const unrequested = compilePayswapInstalledRelease(
      { ...release, policy: { ...release.policy, operations: [...release.policy.operations, { operation: "refunds.create", profile: "refunds-unknown-v1" }] } },
      CATALOGUE,
    );
    expect(unrequested).toEqual({ kind: "refused", code: "operation_unserved" });
    // A host whose catalogue has moved on: the stored release still verifies, but no longer fits.
    const stale = compilePayswapInstalledRelease(
      {
        ...release,
        definition: {
          ...release.definition,
          requestedOperations: [{ ...release.definition.requestedOperations[0]!, profile: "retired-lookup-v1" }],
        },
      },
      CATALOGUE,
    );
    expect(stale).toEqual({ kind: "refused", code: "profile_incompatible" });
    expect(compilePayswapInstalledRelease(release, [])).toEqual({ kind: "refused", code: "unknown_destination" });
  });
});

describe("one law for the review and the compile", () => {
  it("shows in Settings exactly the operations and limits that can run", () => {
    const h = harness();
    h.install(FIRST);
    const installer = createPayswapAdapterInstaller({
      store: h.store,
      installedReleases: h.releases,
      bindings: CATALOGUE,
      now: () => RELEASE_FIXTURE_NOW,
    });
    try {
      const review = installer.handle(7, { op: "review", bytes: SECOND });
      const compiled = compilePayswapInstalledRelease(verified(h, SECOND), CATALOGUE);
      if (review.kind !== "review" || compiled.kind !== "compiled") throw new Error("unreachable");
      const shown = review.current.operations.map(({ operation, profile, inputs, outputs }) => ({
        operation,
        profile,
        inputs,
        outputs,
      }));
      expect(shown).toEqual(compiled.adapter.operations);
      expect(review.current).toMatchObject({
        providerId: compiled.adapter.providerId,
        service: compiled.adapter.service,
        destinations: [...compiled.adapter.destinations],
        simulated: compiled.adapter.simulated,
        bindingDigest: compiled.adapter.bindingDigest,
        policyDigest: compiled.adapter.policyDigest,
        scopes: [...compiled.adapter.scopes],
        regions: [...compiled.adapter.regions],
        maxAmountMinor: compiled.adapter.maxAmountMinor,
        expiresAt: compiled.adapter.expiresAt,
      });
      expect(review.previous).toMatchObject({ version: "1.0.0", revision: 1, maxAmountMinor: "50000" });
    } finally {
      installer.dispose();
    }
  });

  it("refuses in Settings what the compiler cannot run", () => {
    const h = harness();
    const installer = createPayswapAdapterInstaller({
      store: h.store,
      installedReleases: h.releases,
      bindings: [],
      now: () => RELEASE_FIXTURE_NOW,
    });
    try {
      expect(installer.handle(7, { op: "review", bytes: FIRST })).toEqual({
        kind: "refused",
        code: "unknown_destination",
      });
    } finally {
      installer.dispose();
    }
  });
});
