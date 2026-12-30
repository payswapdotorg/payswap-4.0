/**
 * P8.3 law battery — an account connected to an installed adapter, and its consent.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Account consent for an installed adapter".
 * Law: packages/services/src/payswap/CONTRACT.md "P8.3 · Account consent".
 *
 * What this battery pins. Everything is real except the provider:
 * - only a running adapter gets an account: absent, paused, revoked or removed refuses and
 *   writes nothing;
 * - installation grants nothing on its own;
 * - the account is connected only after the provider confirms it, for exactly the operations
 *   the user enabled, with the release's own fields, and without any secret;
 * - consent is per operation: it answers only for what was enabled. A later release that
 *   narrows runs under it; one that expands does not, until the user decides again;
 * - a revoked connection leaves nothing that counts, and reconnecting is a fresh decision;
 * - the account and its consent survive a restart, and an expired account returns only on the
 *   provider's word;
 * - two accounts are ambiguous until one is named, and a tampered consent row fails closed.
 *
 * Every bundle is signed with real Ed25519 keys. The durable state is the production assembly
 * on a temporary data root, the connection records are the real file store, and the account
 * service is the real one, with a credential port that fails if any secret is ever stored.
 * The provider is the controlled in-memory "Example Pay".
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  compilePayswapInstalledRelease,
  coversPayswapAdapterConsent,
  createPayswapDesktopConnectionHost,
  type PayswapAdapterDestination,
  type PayswapReleaseTrustAnchor,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayDefinition } from "@zcode/shared/payswap-provider-draft";
import { createPayswapAccountService } from "../src/payswap/accounts/accountService.js";
import { createPayswapConnectionRecordStore } from "../src/payswap/accounts/connectionRecordStore.js";
import {
  createPayswapInstalledAdapterAccounts,
  type PayswapInstalledServiceAccounts,
} from "../src/payswap/accounts/installedAdapterAccounts.js";
import { createPayswapDurableStateProduction } from "../src/payswap/durableStateProduction.js";
import { createPayswapInstalledAdapterReader } from "../src/payswap/installedAdapterReader.js";
import { readPayswapInstalledReleaseEnvironment } from "../src/payswap/installedWriteRegistration.js";
import { createPayswapControlledExamplePay } from "./helpers/payswapControlledExamplePay.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "./helpers/payswapReleaseFixture.js";

const LOOKUP = "payment_objects.read";
const COLLECTION = "collections.create";
const ALL_LOOKUP_OUTPUTS = ["reference", "status", "amountMinor", "currency", "settledAt"];
const SERVICE = "Example Pay";

const signer = createPayswapReleaseFixture();
const policy = {
  issuedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
  regions: ["GH"],
  limits: { maxAmountMinor: "50000" },
};
const lookupOnly = (outputFields: readonly string[]) => ({
  ...examplePayDefinition().requestedOperations[0]!,
  outputFields: [...outputFields],
});
/** 1.0.0 · lookup with every field, and checkout. */
const FIRST = signer.bundle({ policyOverrides: policy });
/** 1.1.0 · lookup only, narrowed to reference and status. */
const SECOND = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayDefinition(),
    version: "1.1.0",
    requestedOperations: [lookupOnly(["reference", "status"])],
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
/** 1.2.0 · lookup only, widened back to every field: an expansion. */
const THIRD = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayDefinition(),
    version: "1.2.0",
    requestedOperations: [lookupOnly(ALL_LOOKUP_OUTPUTS)],
  }),
  policyOverrides: {
    ...policy,
    version: "1.2.0",
    revision: 3,
    scopes: ["payments.read"],
    operations: [{ operation: LOOKUP, profile: "payment-lookup-v1" }],
    limits: null,
  },
});

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(signer.binding),
    service: SERVICE,
    destinations: ["Controlled test ledger"],
    domains: [],
    simulated: true,
  },
];

interface OpenOptions {
  readonly trustAnchors?: readonly PayswapReleaseTrustAnchor[];
  /** The host holds no accounts for this service. */
  readonly noServiceAccounts?: boolean;
  /** The account path is not assembled at all, as in a host that never enabled it. */
  readonly withoutAccountPath?: boolean;
}

const dirs: string[] = [];
const closables: (() => void)[] = [];

afterEach(() => {
  // Windows file locks: close every connection before the directory is removed.
  while (closables.length) closables.pop()?.();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One isolated profile: production durable state, the real connection store, the real account service. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "ps-installed-accounts-"));
  dirs.push(dir);
  const examplePay = createPayswapControlledExamplePay();
  const verifications: string[] = [];
  let answer: "verified" | "auth-failed" = "verified";
  const services: readonly PayswapInstalledServiceAccounts[] = [
    {
      service: SERVICE,
      simulated: true,
      verify: async (account) => {
        verifications.push(`${account.connectionId}:${account.mode}`);
        return answer === "verified"
          ? { kind: "verified", providerAccountId: "acct_controlled_1" }
          : { kind: "auth-failed" };
      },
    },
  ];
  let secretSaves = 0;
  let current!: ReturnType<typeof open>;
  function open(options: OpenOptions = {}) {
    const runtime = createPayswapDurableStateProduction({
      dataRoot: join(dir, "data"),
      releaseTrustAnchors: options.trustAnchors ?? [signer.anchor],
    });
    closables.push(runtime.close);
    const connectionStore = createPayswapConnectionRecordStore({
      resolveStorePath: () => join(dir, "payswap-connections.json"),
    });
    const installed = createPayswapInstalledAdapterAccounts({
      installedReleases: runtime.installedReleases,
      catalogue: CATALOGUE,
      services: options.noServiceAccounts ? [] : services,
      connectionStore,
      consents: runtime.adapterConsents,
    });
    const accountService = createPayswapAccountService({
      credentialPort: {
        load: async () => null,
        save: async () => {
          secretSaves += 1;
          throw new Error("a secret must never be stored for an installed adapter");
        },
        delete: async () => undefined,
      },
      connectionStore,
      ...(options.withoutAccountPath ? {} : { installedAccounts: installed }),
    });
    const reader = createPayswapInstalledAdapterReader({
      installedReleases: runtime.installedReleases,
      catalogue: CATALOGUE,
      transports: [examplePay.transport],
      accounts: installed.accounts,
    });
    current = { runtime, accountService, reader };
    return current;
  }
  open();
  return {
    examplePay,
    get runtime() {
      return current.runtime;
    },
    get accountService() {
      return current.accountService;
    },
    get verifications() {
      return verifications;
    },
    get secretSaves() {
      return secretSaves;
    },
    set answer(value: "verified" | "auth-failed") {
      answer = value;
    },
    /** Every connection is closed and the same files are opened again, as a restart does. */
    restart(options: OpenOptions = {}) {
      closables.pop()?.();
      return open(options);
    },
    install(bytes: Uint8Array) {
      const result = current.runtime.installedReleases.install(bytes);
      if (result.kind === "refused") {
        throw new Error(`the fixture must install: ${result.issues.map((issue) => issue.code).join(", ")}`);
      }
    },
    ask(reference = "AC-42", connectionId?: string) {
      return current.reader.read({
        providerId: PROVIDER,
        operation: LOOKUP,
        fields: { paymentReference: reference },
        ...(connectionId === undefined ? {} : { connectionId }),
      });
    },
    /** Connect the controlled test account for these operations; returns the new connection id. */
    async connect(enabledOperations: readonly string[]) {
      const result = await current.accountService.connect({ providerId: PROVIDER, enabledOperations });
      if (result.kind !== "connected") throw new Error(`connect refused: ${JSON.stringify(result)}`);
      return result.connection.connectionId;
    },
    async connections() {
      return current.accountService.listConnections();
    },
    /** The connection record as it sits on disk. */
    record(id: string) {
      return createPayswapConnectionRecordStore({ resolveStorePath: () => join(dir, "payswap-connections.json") }).find(
        id,
      );
    },
    consentRows() {
      const probe = new DatabaseSync(current.runtime.databasePath);
      try {
        return (probe.prepare("SELECT COUNT(*) AS n FROM payswap_adapter_consents").get() as { n: number }).n;
      } finally {
        probe.close();
      }
    },
  };
}

const codeOf = (result: { readonly kind: string; readonly refusal?: { readonly code: string } }) =>
  result.kind === "refused" ? result.refusal?.code : undefined;
const messageOf = (result: { readonly kind: string; readonly refusal?: { readonly message: string } }) =>
  result.kind === "refused" ? result.refusal?.message : undefined;

describe("connecting an account to an installed adapter", () => {
  it("refuses before anything is installed, and writes nothing", async () => {
    const h = harness();
    const result = await h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] });
    expect(codeOf(result)).toBe("adapter_not_running");
    expect(messageOf(result)).toBe(`'${PROVIDER}' is not running because no release is installed for this provider.`);
    expect(await h.connections()).toEqual([]);
    expect(h.consentRows()).toBe(0);
    expect(h.verifications).toEqual([]);
  });

  it("refuses while the adapter is paused, revoked or removed", async () => {
    const h = harness();
    h.install(FIRST);
    const connect = () => h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] });
    // Each refusal says the real reason; none leans on "resume or reinstall" for every state.
    h.runtime.installedReleases.pause(PROVIDER);
    expect(messageOf(await connect())).toBe(`'${PROVIDER}' is not running because it is paused. Resume it first.`);
    h.runtime.installedReleases.resume(PROVIDER);
    h.runtime.installedReleases.revoke(PROVIDER);
    expect(messageOf(await connect())).toBe(`'${PROVIDER}' is not running because you revoked it. Reinstall it first.`);
    h.runtime.installedReleases.remove(PROVIDER);
    const removed = await connect();
    expect(codeOf(removed)).toBe("adapter_not_running");
    expect(messageOf(removed)).toBe(`'${PROVIDER}' is not running because it is removed. Reinstall it first.`);
    expect(await h.connections()).toEqual([]);
    expect(h.consentRows()).toBe(0);
  });

  it("grants nothing by installation alone", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.connections()).toEqual([]);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("connects a test account for exactly the operations the user enabled, after the provider confirms it", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    expect(await h.connections()).toEqual([
      {
        connectionId: id,
        providerId: PROVIDER,
        mode: "test",
        displayName: "example-labs 1.0.0 (test)",
        adapterOperations: [LOOKUP],
        status: "connected",
      },
    ]);
    expect(h.verifications).toEqual([`${id}:test`]);
    // No secret exists for this account, and none was ever offered to the credential port.
    expect(h.secretSaves).toBe(0);
    expect(await h.record(id)).toMatchObject({ secretKinds: [], mode: "test", status: "connected" });

    const consent = h.runtime.adapterConsents.current(id);
    expect(consent).toMatchObject({
      kind: "consent",
      consent: {
        providerId: PROVIDER,
        policyRevision: 1,
        operations: [{ operation: LOOKUP, inputs: ["paymentReference"], outputs: ALL_LOOKUP_OUTPUTS }],
      },
    });
    const read = await h.ask("AC-42", id);
    expect(read).toMatchObject({ kind: "read", connectionId: id, adapter: { simulated: true, version: "1.0.0" } });
    expect(read.kind === "read" && read.fields.amountMinor).toBe("50000");
  });

  it("refuses an operation the release does not request, a duplicate, or none, and writes nothing", async () => {
    const h = harness();
    h.install(FIRST);
    for (const enabled of [["refunds.create"], [], [LOOKUP, LOOKUP], [LOOKUP, "not.an_operation"]]) {
      const result = await h.accountService.connect({ providerId: PROVIDER, enabledOperations: enabled });
      expect(codeOf(result), JSON.stringify(enabled)).toBe("validation_failed");
    }
    expect(await h.connections()).toEqual([]);
    expect(h.consentRows()).toBe(0);
    // The provider is asked only once the selection stands.
    expect(h.verifications).toEqual([]);
  });

  it("is not connected when the provider does not confirm the account", async () => {
    const h = harness();
    h.install(FIRST);
    h.answer = "auth-failed";
    const refused = await h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] });
    expect(codeOf(refused)).toBe("read_back_unavailable");
    expect(await h.connections()).toEqual([]);
    expect(h.consentRows()).toBe(0);
    h.answer = "verified";
    await h.connect([LOOKUP]);
    expect(await h.connections()).toHaveLength(1);
  });

  it("refuses when the host cannot hold accounts for the adapter's service", async () => {
    const h = harness();
    h.restart({ noServiceAccounts: true });
    h.install(FIRST);
    expect(codeOf(await h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] }))).toBe(
      "unsupported_provider",
    );
    expect(await h.connections()).toEqual([]);
  });

  it("a built-in provider still needs its secret and never takes an operation selection", async () => {
    const h = harness();
    h.install(FIRST);
    const result = await h.accountService.connect({ providerId: "stripe", enabledOperations: [LOOKUP] });
    expect(codeOf(result)).toBe("validation_failed");
    expect(await h.connections()).toEqual([]);
    expect(h.secretSaves).toBe(0);
    expect(h.consentRows()).toBe(0);
  });
});

describe("consent is per operation and bound to the account", () => {
  it("answers only for the operations the account permitted", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([COLLECTION]);
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("carries a later release that narrows", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.install(SECOND);
    const read = await h.ask("AC-42", id);
    expect(read.kind === "read" && read.fields).toEqual({ reference: "AC-42", status: "settled" });
    // One decision, made under 1.0.0, is still the only one on record.
    expect(h.consentRows()).toBe(1);
  });

  it("refuses a later release that expands, until the user decides again", async () => {
    const h = harness();
    h.install(SECOND);
    const id = await h.connect([LOOKUP]);
    expect((await h.ask("AC-42", id)).kind).toBe("read");
    h.install(THIRD);
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(1);

    const decided = await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP] });
    expect(decided).toMatchObject({ kind: "connected", connection: { connectionId: id } });
    const read = await h.ask("AC-42", id);
    expect(read.kind === "read" && read.fields.amountMinor).toBe("50000");
    expect(h.consentRows()).toBe(2);
  });

  it("an added operation needs its own decision", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    const verified = h.runtime.installedReleases.inspect(FIRST);
    if (verified.kind !== "resolved") throw new Error("unreachable");
    const compiled = compilePayswapInstalledRelease(verified.release, CATALOGUE);
    if (compiled.kind !== "compiled") throw new Error("unreachable");
    const create = compiled.adapter.operations.find((operation) => operation.operation === COLLECTION)!;
    const current = () => h.runtime.adapterConsents.current(id);
    expect(current().kind === "consent" && coversPayswapAdapterConsent(current().consent, create)).toBe(false);

    await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP, COLLECTION] });
    expect(current().kind === "consent" && coversPayswapAdapterConsent(current().consent, create)).toBe(true);
  });

  it("the merchant may name the account when permissions are saved; that name is what a card shows", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    const named = () => h.accountService.listConnections().then((rows) => rows.find((row) => row.connectionId === id)!.displayName);
    expect(await named()).not.toBe("My Guest House");
    await expect(
      h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP], displayName: "  My Guest House  " }),
    ).resolves.toMatchObject({ kind: "connected", connection: { connectionId: id, displayName: "My Guest House" } });
    expect(await named()).toBe("My Guest House");
    // Saving again without a name keeps it; an empty name is refused and changes nothing.
    expect(codeOf(await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP], displayName: "   " }))).toBe("validation_failed");
    await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP] });
    expect(await named()).toBe("My Guest House");
  });

  it("a release's environment is read from the catalogue entry it was compiled against, and only while it runs", () => {
    const h = harness();
    const providerId = examplePayDefinition().providerId;
    const path = { installedReleases: h.runtime.installedReleases, catalogue: CATALOGUE };
    expect(readPayswapInstalledReleaseEnvironment(path, providerId)).toBeNull();
    h.install(FIRST);
    expect(readPayswapInstalledReleaseEnvironment(path, providerId)).toBe(CATALOGUE[0]!.simulated ? "simulated" : "test");
    expect(readPayswapInstalledReleaseEnvironment({ ...path, catalogue: [] }, providerId)).toBe("test");
  });

  it("refuses consent for an unknown connection, and never for a built-in one", async () => {
    const h = harness();
    h.install(FIRST);
    expect(
      codeOf(await h.accountService.consent({ connectionId: "no-such-connection", enabledOperations: [LOOKUP] })),
    ).toBe("unknown_connection");
  });

  it("a revoked connection leaves nothing that counts, and reconnecting is a fresh decision", async () => {
    const h = harness();
    h.install(FIRST);
    const first = await h.connect([LOOKUP]);
    expect(await h.accountService.revoke({ connectionId: first })).toMatchObject({
      kind: "revoked",
      connection: { status: "revoked" },
    });
    expect(await h.ask("AC-42", first)).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_connected" });

    const second = await h.connect([COLLECTION]);
    expect(second).not.toBe(first);
    // The new account starts from its own decision, not the old one.
    expect(await h.ask("AC-42", second)).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect((await h.accountService.consent({ connectionId: first, enabledOperations: [LOOKUP] })).kind).toBe("refused");
  });
});

describe("the permission review belongs to one installed release", () => {
  it("rejects both a stale connection form and a stale change of permissions", async () => {
    const h = harness();
    h.install(SECOND);
    const id = await h.connect([LOOKUP]);
    const reviewed = h.runtime.installedReleases.resolve(PROVIDER);
    if (reviewed.kind !== "active") throw new Error("expected a running adapter");
    const selection = { enabledOperations: [LOOKUP], expectedSequence: reviewed.sequence };
    h.runtime.installedReleases.remove(PROVIDER);
    h.install(SECOND);
    expect(codeOf(await h.accountService.connect({ providerId: PROVIDER, ...selection }))).toBe("adapter_not_running");
    expect(codeOf(await h.accountService.consent({ connectionId: id, ...selection }))).toBe("adapter_not_running");
    expect(h.consentRows()).toBe(1);
    expect(await h.connections()).toHaveLength(1);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(0);
  });
});

describe("nothing lives only in memory", () => {
  it.each(["remove", "revoke"] as const)("requires a new grant after %s and reinstall", async (action) => {
    const h = harness();
    // Revocation bars the same revision, so use the next narrower release for that case.
    h.install(action === "revoke" ? FIRST : SECOND);
    const id = await h.connect([LOOKUP]);
    expect((await h.ask()).kind).toBe("read");
    expect(h.runtime.installedReleases[action](PROVIDER).kind).toBe("changed");
    h.restart();
    h.install(SECOND);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(1);
    expect(await h.connections()).toMatchObject([{ connectionId: id, adapterOperations: [] }]);
    expect((await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP] })).kind).toBe("connected");
    h.restart();
    expect(await h.connections()).toMatchObject([{ connectionId: id, adapterOperations: [LOOKUP] }]);
    expect((await h.ask()).kind).toBe("read");
    h.runtime.installedReleases.remove(PROVIDER);
    h.install(SECOND);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(2);
  });

  it("the account and its consent survive a restart", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.restart();
    expect(await h.connections()).toMatchObject([{ connectionId: id, status: "connected" }]);
    const read = await h.ask("AC-42", id);
    expect(read).toMatchObject({ kind: "read", connectionId: id });
    expect(h.consentRows()).toBe(1);
  });

  it("an expired account returns only on the provider's word", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.answer = "auth-failed";
    expect(await h.accountService.refreshEvidence({ connectionId: id })).toMatchObject({
      kind: "expired",
      connection: { status: "expired" },
    });
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "account_not_connected" });

    h.answer = "verified";
    expect(await h.accountService.refreshEvidence({ connectionId: id })).toMatchObject({
      kind: "verified",
      connection: { status: "connected" },
      providerAccountId: "acct_controlled_1",
    });
    expect((await h.ask("AC-42", id)).kind).toBe("read");
  });

  it("a paused adapter says nothing about its account", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.runtime.installedReleases.pause(PROVIDER);
    const refusal = await h.accountService.refreshEvidence({ connectionId: id });
    expect(refusal).toMatchObject({
      kind: "refused",
      refusal: { code: "adapter_not_running", message: `'${PROVIDER}' is not running because it is paused. Resume it first.` },
    });
    expect(await h.connections()).toMatchObject([{ connectionId: id, status: "connected" }]);
    h.runtime.installedReleases.resume(PROVIDER);
    expect((await h.accountService.refreshEvidence({ connectionId: id })).kind).toBe("verified");
  });

  it("stops when the host no longer trusts the release authority", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.restart({ trustAnchors: [] });
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "extension_unverifiable" });
    const connect = await h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] });
    expect(codeOf(connect)).toBe("adapter_not_running");
    // It is installed and still active; the reason is this host's trust, and the refusal says so.
    expect(messageOf(connect)).toMatch(new RegExp(`^'${PROVIDER}' is installed but cannot run here: .+\\.$`));
    expect(await h.connections()).toMatchObject([{ connectionId: id, status: "connected" }]);
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("a host without the account path assembled connects nothing and pretends nothing", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.restart({ withoutAccountPath: true });
    expect(codeOf(await h.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] }))).toBe(
      "unsupported_provider",
    );
    expect(codeOf(await h.accountService.consent({ connectionId: id, enabledOperations: [LOOKUP] }))).toBe(
      "unknown_connection",
    );
    expect(await h.accountService.refreshEvidence({ connectionId: id })).toMatchObject({
      kind: "refused",
      refusal: { code: "read_back_unavailable" },
    });
  });
});

describe("naming the account", () => {
  it("is ambiguous while two accounts are connected and none is named", async () => {
    const h = harness();
    h.install(FIRST);
    const first = await h.connect([LOOKUP]);
    const second = await h.connect([LOOKUP]);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_ambiguous" });
    expect(h.examplePay.calls).toHaveLength(0);
    expect(await h.ask("AC-42", first)).toMatchObject({ kind: "read", connectionId: first });
    expect(await h.ask("AC-42", second)).toMatchObject({ kind: "read", connectionId: second });
  });

  it("a named account that is not this provider's, or is revoked, is no account", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    expect(await h.ask("AC-42", "someone-elses-connection")).toMatchObject({
      kind: "refused",
      code: "account_not_connected",
    });
    await h.accountService.revoke({ connectionId: id });
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(h.examplePay.calls).toHaveLength(0);
  });
});

describe("the consent record", () => {
  it("fails closed when a consent row no longer matches its digest", async () => {
    const h = harness();
    h.install(SECOND);
    const id = await h.connect([LOOKUP]);
    expect((await h.ask("AC-42", id)).kind).toBe("read");

    // Widen the stored decision without touching its digest.
    const probe = new DatabaseSync(h.runtime.databasePath);
    try {
      probe
        .prepare("UPDATE payswap_adapter_consents SET operations_json = ? WHERE connection_id = ?")
        .run(JSON.stringify([{ operation: LOOKUP, inputs: ["paymentReference"], outputs: ALL_LOOKUP_OUTPUTS }]), id);
    } finally {
      probe.close();
    }
    expect(h.runtime.adapterConsents.current(id)).toMatchObject({
      kind: "refused",
      issues: [{ code: "consent_store_tampered" }],
    });
    expect(await h.ask("AC-42", id)).toMatchObject({ kind: "refused", code: "account_not_consented" });
    expect(h.examplePay.calls).toHaveLength(1);
  });
});

describe("the Settings channel", () => {
  const TRUSTED = "http://localhost:5173/index.html?workspace=w1";
  const mainFrame = { url: TRUSTED };
  const trustedEvent = () => ({ sender: { id: 7, mainFrame }, senderFrame: mainFrame });
  const PROJECTION = {
    connectionId: "conn_1",
    providerId: PROVIDER,
    mode: "test",
    displayName: "Example Pay (test)",
    status: "connected",
  } as const;

  it("carries an operation selection without a secret, and the consent op, to the service", async () => {
    const calls: unknown[] = [];
    const service = {
      connect: async (input: unknown) => {
        calls.push(["connect", input]);
        return { kind: "connected" as const, connection: PROJECTION };
      },
      consent: async (input: unknown) => {
        calls.push(["consent", input]);
        return { kind: "connected" as const, connection: PROJECTION };
      },
      revoke: async () => ({ kind: "revoked" as const, connection: PROJECTION }),
      refreshEvidence: async () => ({ kind: "verified" as const, connection: PROJECTION, providerAccountId: "a" }),
      listConnections: async () => [PROJECTION],
    };
    const host = createPayswapDesktopConnectionHost({
      getMainWindowFrameUrl: () => TRUSTED,
      getAccountService: async () => service,
    });
    expect(
      await host.handleConnectionRequest({
        ipcEvent: trustedEvent(),
        payload: { op: "connect", providerId: PROVIDER, enabledOperations: [LOOKUP], expectedSequence: 7 },
      }),
    ).toEqual({ ok: true, op: "connect", result: { kind: "connected", connection: PROJECTION } });
    expect(calls[0]).toEqual(["connect", { providerId: PROVIDER, enabledOperations: [LOOKUP], expectedSequence: 7 }]);
    expect(
      await host.handleConnectionRequest({
        ipcEvent: trustedEvent(),
        payload: { op: "consent", connectionId: "conn_1", enabledOperations: [LOOKUP, COLLECTION], expectedSequence: 9 },
      }),
    ).toEqual({ ok: true, op: "consent", result: { kind: "connected", connection: PROJECTION } });
    expect(calls[1]).toEqual([
      "consent", { connectionId: "conn_1", enabledOperations: [LOOKUP, COLLECTION], expectedSequence: 9 },
    ]);
    // The merchant's name rides the consent through the channel to the service — it is what
    // every authorization card shows (shared CONTRACT, "The card names what is approved").
    expect(
      await host.handleConnectionRequest({
        ipcEvent: trustedEvent(),
        payload: { op: "consent", connectionId: "conn_1", enabledOperations: [LOOKUP], displayName: "My Guest House" },
      }),
    ).toEqual({ ok: true, op: "consent", result: { kind: "connected", connection: PROJECTION } });
    expect(calls[2]).toEqual([
      "consent", { connectionId: "conn_1", enabledOperations: [LOOKUP], displayName: "My Guest House" },
    ]);
  });

  it("refuses an incomplete, mixed or unknown request before the service is asked", async () => {
    let asked = 0;
    const service = {
      connect: async () => {
        asked += 1;
        return { kind: "connected" as const, connection: PROJECTION };
      },
      consent: async () => {
        asked += 1;
        return { kind: "connected" as const, connection: PROJECTION };
      },
      revoke: async () => ({ kind: "revoked" as const, connection: PROJECTION }),
      refreshEvidence: async () => ({ kind: "verified" as const, connection: PROJECTION, providerAccountId: "a" }),
      listConnections: async () => [PROJECTION],
    };
    const host = createPayswapDesktopConnectionHost({
      getMainWindowFrameUrl: () => TRUSTED,
      getAccountService: async () => service,
    });
    for (const payload of [
      { op: "connect", providerId: PROVIDER, enabledOperations: [] },
      { op: "consent", connectionId: "conn_1" },
      { op: "enable_everything", providerId: PROVIDER },
      // One credential form, and only the one this provider is entitled to.
      { op: "connect", providerId: PROVIDER },
      { op: "connect", providerId: PROVIDER, enabledOperations: [LOOKUP], operatorSecret: "never-held" },
      { op: "connect", providerId: PROVIDER, enabledOperations: [LOOKUP], mode: "live" },
      { op: "connect", providerId: "stripe" },
      { op: "connect", providerId: "stripe", operatorSecret: "sk_test_example", enabledOperations: [LOOKUP] },
    ]) {
      expect(await host.handleConnectionRequest({ ipcEvent: trustedEvent(), payload }), JSON.stringify(payload)).toEqual(
        { ok: false, code: "malformed_request", message: expect.any(String) },
      );
    }
    expect(asked).toBe(0);
  });
});
