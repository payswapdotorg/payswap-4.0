/**
 * P8.3 law battery — the production account runtime assembles the installed-adapter path.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Reads through an installed release".
 * Law: packages/services/src/payswap/runtime.ts rule 7 and CONTRACT.md "P8.3 · Account consent".
 *
 * What this battery pins. Everything is real except the provider:
 * - the path exists only when the host supplies it. Without `installedAdapters` the reader is
 *   null and a namespaced provider is refused: nothing is invented;
 * - with it, the one account service connects the account — the same instance that serves the
 *   built-in providers — and the reader answers a lookup from the controlled provider;
 * - nothing is answered before the account exists, and a paused or removed adapter cannot
 *   answer a new request;
 * - the answer carries only the approved fields of the release;
 * - nothing lives only in memory: a new runtime over the same files answers from the durable
 *   account and consent.
 *
 * Every bundle is signed with real Ed25519 keys. The durable state is the production assembly
 * on a temporary data root and the connection records are the real file store. The provider is
 * the controlled in-memory "Example Pay".
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  type PayswapAdapterDestination,
  type PayswapReleaseTrustAnchor,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayDefinition } from "@zcode/shared/payswap-provider-draft";
import { createPayswapDurableStateProduction } from "../src/payswap/durableStateProduction.js";
import type { PayswapInstalledServiceAccounts } from "../src/payswap/accounts/installedAdapterAccounts.js";
import { createPayswapAccountRuntime } from "../src/payswap/runtime.js";
import { createPayswapControlledExamplePay } from "./helpers/payswapControlledExamplePay.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "./helpers/payswapReleaseFixture.js";

const LOOKUP = "payment_objects.read";
const SERVICE = "Example Pay";

const signer = createPayswapReleaseFixture();
const policy = {
  issuedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
  regions: ["GH"],
  limits: { maxAmountMinor: "50000" },
};
/** 1.0.0 · lookup with every field, and checkout. */
const FIRST = signer.bundle({ policyOverrides: policy });
/** 1.1.0 · lookup only, narrowed to reference and status. */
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

const dirs: string[] = [];
const closables: (() => void)[] = [];

afterEach(() => {
  // Windows file locks: close every durable connection before the directory is removed.
  while (closables.length) closables.pop()?.();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One isolated profile: the production account runtime over the production durable state. */
function harness(options: { readonly withoutPath?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ps-installed-runtime-"));
  dirs.push(dir);
  const examplePay = createPayswapControlledExamplePay();
  const trustAnchors: readonly PayswapReleaseTrustAnchor[] = [signer.anchor];
  const services: readonly PayswapInstalledServiceAccounts[] = [
    {
      service: SERVICE,
      simulated: true,
      verify: async () => ({ kind: "verified", providerAccountId: "acct_controlled_1" }),
    },
  ];
  let current!: ReturnType<typeof open>;
  function open() {
    const durable = createPayswapDurableStateProduction({
      dataRoot: join(dir, "data"),
      releaseTrustAnchors: trustAnchors,
    });
    closables.push(durable.close);
    const runtime = createPayswapAccountRuntime({
      env: {},
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      // The host supplies the whole path; a host that supplies none gets none.
      ...(options.withoutPath
        ? {}
        : {
            installedAdapters: {
              installedReleases: durable.installedReleases,
              catalogue: CATALOGUE,
              services,
              consents: durable.adapterConsents,
              transports: [examplePay.transport],
            },
          }),
    });
    current = { runtime, durable };
    return current;
  }
  open();
  return {
    examplePay,
    get runtime() {
      return current.runtime;
    },
    get durable() {
      return current.durable;
    },
    /** The assembled reader, or a failure that names the missing path. */
    reader() {
      const reader = current.runtime.installedAdapterReader;
      if (reader === null) throw new Error("the installed-adapter path is not assembled");
      return reader;
    },
    /** Everything is closed and built again over the same files, as a restart does. */
    restart() {
      closables.pop()?.();
      return open();
    },
    install(bytes: Uint8Array) {
      const result = current.durable.installedReleases.install(bytes);
      if (result.kind === "refused") {
        throw new Error(`the fixture must install: ${result.issues.map((issue) => issue.code).join(", ")}`);
      }
    },
    async connect(enabledOperations: readonly string[]) {
      const result = await current.runtime.accountService.connect({ providerId: PROVIDER, enabledOperations });
      if (result.kind !== "connected") throw new Error(`connect refused: ${JSON.stringify(result)}`);
      return result.connection.connectionId;
    },
    ask(paymentReference = "AC-42") {
      return this.reader().lookup({ providerId: PROVIDER, paymentReference });
    },
    consentRows() {
      const probe = new DatabaseSync(current.durable.databasePath);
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

describe("the production account runtime with installed adapters", () => {
  it("is assembled only when the host supplies the path, and invents nothing without it", async () => {
    const h = harness({ withoutPath: true });
    h.install(FIRST);
    expect(h.runtime.installedAdapterReader).toBeNull();
    expect(codeOf(await h.runtime.accountService.connect({ providerId: PROVIDER, enabledOperations: [LOOKUP] }))).toBe(
      "unsupported_provider",
    );
    expect(await h.runtime.accountOverviewReader()).toEqual([]);
    expect(h.examplePay.calls).toHaveLength(0);
  });

  it("answers nothing before the account exists, then connects it through the one account service and answers", async () => {
    const h = harness();
    h.install(FIRST);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "account_not_connected" });
    expect(h.examplePay.calls).toHaveLength(0);

    const id = await h.connect([LOOKUP]);
    // The same service lists it, beside whatever built-in accounts exist.
    expect(await h.runtime.accountOverviewReader()).toMatchObject([
      { connectionId: id, providerId: PROVIDER, mode: "test", status: "connected" },
    ]);
    expect(await h.ask("AC-42")).toMatchObject({
      kind: "read",
      adapter: { providerId: PROVIDER, version: "1.0.0", simulated: true },
      connectionId: id,
      operation: LOOKUP,
      profile: "payment-lookup-v1",
      fields: { reference: "AC-42", status: "settled", amountMinor: "50000", currency: "GHS" },
    });
    expect(await h.ask("AC-43")).toMatchObject({
      kind: "read",
      fields: { reference: "AC-43", status: "pending", amountMinor: "18000" },
    });
    expect(h.examplePay.calls).toHaveLength(2);
  });

  it("answers only the approved fields of the release", async () => {
    const h = harness();
    h.install(FIRST);
    await h.connect([LOOKUP]);
    h.install(SECOND);
    const read = await h.ask();
    expect(read).toMatchObject({ kind: "read", adapter: { version: "1.1.0", revision: 2 } });
    expect(read.kind === "read" && read.fields).toEqual({ reference: "AC-42", status: "settled" });
    // One decision, made under 1.0.0, still carries the narrower release.
    expect(h.consentRows()).toBe(1);
    expect(h.examplePay.calls).toHaveLength(1);
  });

  it("lets a paused or removed adapter answer no new request, across a restart", async () => {
    const h = harness();
    h.install(FIRST);
    await h.connect([LOOKUP]);
    expect((await h.ask()).kind).toBe("read");
    h.durable.installedReleases.pause(PROVIDER);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_paused" });
    h.durable.installedReleases.remove(PROVIDER);
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_removed" });
    h.restart();
    expect(await h.ask()).toMatchObject({ kind: "refused", code: "extension_removed" });
    // The account is still on record; it is the adapter that no longer runs.
    expect(await h.runtime.accountOverviewReader()).toMatchObject([{ status: "connected" }]);
    expect(h.examplePay.calls).toHaveLength(1);
  });

  it("keeps nothing only in memory: a new runtime over the same files answers from the durable account and consent", async () => {
    const h = harness();
    h.install(FIRST);
    const id = await h.connect([LOOKUP]);
    h.restart();
    expect(await h.runtime.accountOverviewReader()).toMatchObject([{ connectionId: id, status: "connected" }]);
    expect(await h.ask()).toMatchObject({ kind: "read", connectionId: id });
    expect(h.consentRows()).toBe(1);
  });
});
