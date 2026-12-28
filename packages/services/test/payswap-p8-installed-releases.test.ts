/**
 * P8.3 law battery — the installed-release store: what the host accepted, durably.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Installed releases".
 * Law: packages/shared/src/payswap/CONTRACT.md "P8.3 —— installed releases".
 *
 * What this battery pins:
 * - installation writes only what verified, and writes nothing when verification refuses;
 * - the lifecycle: pause, resume, revoke, remove, each with its own rule;
 * - nothing lives only in memory: every state survives a restart (same file, fresh store);
 * - a stored release is verified again whenever it is used, so an expired policy stops running
 *   without any record being rewritten;
 * - rollback protection survives remove and reinstall; a reviewer's revocation is final;
 * - a tampered row makes the whole read refuse; removal never touches past evidence.
 *
 * Every bundle here is signed with real Ed25519 keys (see helpers/payswapReleaseFixture.ts).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createPayswapDurableStateStore, type PayswapDurableStateStore } from "../src/payswap/durableState.js";
import { createPayswapInstalledReleaseStore } from "../src/payswap/installedReleaseStore.js";
import { createPayswapDurableStateProduction } from "../src/payswap/durableStateProduction.js";
import * as installedReleases from "../src/payswap/installedReleaseStore.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_NOW,
  RELEASE_FIXTURE_PROVIDER_ID,
  bytesText,
  createPayswapReleaseFixture,
  sha256Hex,
  utf8,
} from "./helpers/payswapReleaseFixture.js";

const PROVIDER = RELEASE_FIXTURE_PROVIDER_ID;
const PAST_EXPIRY = Date.parse(RELEASE_FIXTURE_EXPIRES_AT);
const EVIDENCE_AT = "2027-01-15T12:00:00.000Z";

const fixture = createPayswapReleaseFixture();

type Releases = ReturnType<typeof createPayswapInstalledReleaseStore>;
interface Options {
  readonly trustAnchors?: readonly unknown[];
  readonly platform?: string;
  readonly now?: () => number;
}

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];

function trackStore(store: PayswapDurableStateStore): PayswapDurableStateStore {
  stores.push(store);
  return store;
}

function openAt(path: string, options: Options = {}): { readonly releases: Releases; readonly store: PayswapDurableStateStore } {
  const store = trackStore(createPayswapDurableStateStore({ databasePath: path }));
  const releases = createPayswapInstalledReleaseStore({
    faces: store,
    trustAnchors: (options.trustAnchors ?? [fixture.anchor]) as never,
    platform: options.platform ?? "win32",
    now: options.now ?? (() => RELEASE_FIXTURE_NOW),
  });
  return { releases, store };
}

function open(options: Options = {}): { readonly path: string; readonly releases: Releases; readonly store: PayswapDurableStateStore } {
  const dir = mkdtempSync(join(tmpdir(), "payswap-releases-"));
  dirs.push(dir);
  const path = join(dir, "payswap-state.sqlite");
  return { path, ...openAt(path, options) };
}

/** A restart: every connection is closed and the same file is opened by a fresh store. */
function restart(path: string, options: Options = {}): { readonly releases: Releases; readonly store: PayswapDurableStateStore } {
  for (const store of stores.splice(0)) store.close();
  return openAt(path, options);
}

afterEach(() => {
  // Windows file locks: close every connection before the directory is removed.
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codesOf = (result: { readonly kind: string; readonly issues?: readonly { readonly code: string }[] }) =>
  result.kind === "refused" ? (result.issues ?? []).map((issue) => issue.code) : [];

const eventsOf = (store: PayswapDurableStateStore, providerId = PROVIDER) => {
  const listed = store.listReleaseEvents(providerId);
  if (listed.status !== "ok") throw new Error(`events must be readable: ${listed.code}`);
  return listed.events;
};

describe("the record", () => {
  it("adds its own table and reopens idempotently", () => {
    const { path, store } = open();
    const probe = new DatabaseSync(path);
    try {
      const rows = probe
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payswap_release_events'")
        .all();
      expect(rows).toHaveLength(1);
    } finally {
      probe.close();
    }
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = restart(path);
    expect(() => reopened.store.listReleaseEvents(PROVIDER)).not.toThrow();
    expect(eventsOf(reopened.store)).toEqual([]);
  });

  it("refuses a malformed event with zero side effects", () => {
    const { store } = open();
    const good = {
      providerId: PROVIDER,
      event: "install",
      at: EVIDENCE_AT,
      policyRevision: 1,
      policyDigest: "ab".repeat(32),
      releaseRef: { providerId: PROVIDER, version: "1.0.0", definitionDigest: "cd".repeat(32), policyRevision: 1 },
      bundle: fixture.bundle(),
    };
    const bad: readonly unknown[] = [
      "x",
      null,
      {},
      { ...good, event: "explode" },
      { ...good, providerId: "stripe" },
      { ...good, providerId: "not an id" },
      { ...good, at: "yesterday" },
      { ...good, policyRevision: 0 },
      { ...good, policyDigest: "ab" },
      { ...good, releaseRef: { ...good.releaseRef, providerId: "other.example-pay" } },
      { ...good, bundle: "not bytes" },
      { providerId: PROVIDER, event: "pause", at: EVIDENCE_AT, policyRevision: 1 },
      { providerId: PROVIDER, event: "pause", at: "yesterday" },
    ];
    for (const input of bad) {
      expect(store.appendReleaseEvent(input), JSON.stringify(input)).toEqual({
        status: "refused",
        code: "release_event_input_invalid",
      });
    }
    expect(eventsOf(store)).toEqual([]);
  });
});

describe("installing", () => {
  it("installs a bundle that verifies and records exactly what it verified", () => {
    const { releases, store } = open();
    const result = releases.install(fixture.bundle());
    expect(result.kind).toBe("installed");
    if (result.kind !== "installed") return;
    expect(result.status).toBe("new");
    expect(result.state.kind).toBe("active");
    expect(result.release.ref).toEqual({
      providerId: PROVIDER,
      version: "1.0.0",
      definitionDigest: sha256Hex(fixture.definition),
      policyRevision: 1,
    });
    const events = eventsOf(store);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      seq: 1,
      providerId: PROVIDER,
      event: "install",
      policyRevision: 1,
      policyDigest: sha256Hex(utf8(JSON.stringify(fixture.policyDocument()))),
      releaseRef: result.release.ref,
    });
    expect(bytesText(events[0]?.bundle ?? new Uint8Array())).toBe(bytesText(fixture.bundle()));
  });

  it("installs nothing it cannot verify and passes the release law's refusal through", () => {
    const forged = open();
    expect(codesOf(forged.releases.install(fixture.bundle({ unanchored: true })))).toEqual([
      "release_signature_invalid",
    ]);
    expect(eventsOf(forged.store)).toEqual([]);
    expect(forged.releases.state(PROVIDER)).toEqual({ kind: "state", state: { kind: "absent" } });

    // A host that names no trust anchor installs nothing at all.
    const anchorless = open({ trustAnchors: [] });
    expect(codesOf(anchorless.releases.install(fixture.bundle()))).toEqual(["release_key_unknown"]);
    expect(eventsOf(anchorless.store)).toEqual([]);
  });

  it("records a bundle that carries a revoke decision as a revocation, not as an install", () => {
    const { releases, store } = open();
    const result = releases.install(fixture.bundle({ policyOverrides: { decision: "revoke" } }));
    expect(result.kind).toBe("revoked");
    if (result.kind !== "revoked") return;
    expect(result.state).toMatchObject({ kind: "revoked", by: "policy" });
    expect(eventsOf(store).map((event) => event.event)).toEqual(["policy-revoked"]);
  });

  it("is idempotent for a bundle it already knows", () => {
    const { releases, store } = open();
    expect(releases.install(fixture.bundle()).kind).toBe("installed");
    const again = releases.install(fixture.bundle());
    expect(again.kind).toBe("installed");
    if (again.kind !== "installed") return;
    expect(again.status).toBe("unchanged");
    expect(eventsOf(store)).toHaveLength(1);
  });
});

describe("pause, resume, revoke and remove", () => {
  it("pauses and resumes, and a resume verifies again at that moment", () => {
    const path = open().path;
    const first = restart(path);
    first.releases.install(fixture.bundle());
    expect(first.releases.pause(PROVIDER)).toMatchObject({ kind: "changed", state: { kind: "paused" } });
    expect(first.releases.resolve(PROVIDER)).toMatchObject({ kind: "inactive", issues: [{ code: "release_paused" }] });
    expect(first.releases.pause(PROVIDER)).toMatchObject({ kind: "unchanged", state: { kind: "paused" } });

    const resumed = restart(path);
    expect(resumed.releases.resume(PROVIDER)).toMatchObject({ kind: "changed", state: { kind: "active" } });
    expect(resumed.releases.resolve(PROVIDER)).toMatchObject({ kind: "active" });

    resumed.releases.pause(PROVIDER);
    const tooLate = restart(path, { now: () => PAST_EXPIRY });
    expect(codesOf(tooLate.releases.resume(PROVIDER))).toEqual(["release_expired"]);
    expect(tooLate.releases.state(PROVIDER)).toEqual({
      kind: "state",
      state: expect.objectContaining({ kind: "paused" }),
    });
  });

  it("revokes terminally for that revision", () => {
    const { releases, store } = open();
    releases.install(fixture.bundle());
    expect(releases.revoke(PROVIDER)).toMatchObject({ kind: "changed", state: { kind: "revoked", by: "user" } });
    expect(releases.resolve(PROVIDER)).toMatchObject({ kind: "inactive", issues: [{ code: "release_revoked" }] });
    expect(releases.revoke(PROVIDER)).toMatchObject({ kind: "unchanged" });
    // The same revision cannot come back; a later one can.
    expect(codesOf(releases.install(fixture.bundle()))).toEqual(["release_revision_revoked"]);
    expect(eventsOf(store)).toHaveLength(2);
    const later = releases.install(fixture.bundle({ policyOverrides: { revision: 2 } }));
    expect(later).toMatchObject({ kind: "installed", status: "new", state: { kind: "active" } });
    expect(eventsOf(store)).toHaveLength(3);
  });

  it("removes, keeps the past, and allows a fresh install", () => {
    const { releases, store } = open();
    expect(
      store.appendEvidence({
        kind: "authorization-consumed",
        at: EVIDENCE_AT,
        operationId: "op-releases",
        authorizationId: "auth-releases",
        payerPartyKey: "payer-1",
      }),
    ).toMatchObject({ status: "appended" });
    releases.install(fixture.bundle());
    expect(releases.remove(PROVIDER)).toMatchObject({ kind: "changed", state: { kind: "removed" } });
    expect(releases.resolve(PROVIDER)).toMatchObject({ kind: "inactive", issues: [{ code: "release_not_installed" }] });
    // The past is not the provider's to rewrite: the evidence row is still there, unchanged.
    const evidence = store.recordsEvidence();
    expect(evidence).toMatchObject({ status: "ok" });
    if (evidence.status === "ok") expect(evidence.records).toHaveLength(1);
    expect(eventsOf(store).map((event) => event.event)).toEqual(["install", "remove"]);
    const again = releases.install(fixture.bundle());
    expect(again).toMatchObject({ kind: "installed", status: "reinstalled", state: { kind: "active" } });
  });

  it("refuses lifecycle actions that make no sense for the current state", () => {
    const { releases } = open();
    expect(codesOf(releases.pause(PROVIDER))).toEqual(["release_not_installed"]);
    expect(codesOf(releases.resume(PROVIDER))).toEqual(["release_not_installed"]);
    expect(codesOf(releases.revoke(PROVIDER))).toEqual(["release_not_installed"]);
    expect(releases.remove(PROVIDER)).toEqual({ kind: "unchanged", state: { kind: "absent" } });

    releases.install(fixture.bundle());
    expect(releases.resume(PROVIDER)).toMatchObject({ kind: "unchanged", state: { kind: "active" } });
    releases.revoke(PROVIDER);
    expect(codesOf(releases.pause(PROVIDER))).toEqual(["release_state_conflict"]);
    expect(codesOf(releases.resume(PROVIDER))).toEqual(["release_state_conflict"]);

    for (const action of [releases.pause, releases.resume, releases.revoke, releases.remove]) {
      expect(codesOf(action("not an id")), action.name).toEqual(["release_event_input_invalid"]);
      expect(codesOf(action("stripe")), action.name).toEqual(["release_event_input_invalid"]);
    }
  });
});

describe("across restart", () => {
  it("carries every state over a restart", () => {
    const scenarios: readonly [string, (releases: Releases) => void][] = [
      ["active", () => undefined],
      ["paused", (releases) => releases.pause(PROVIDER)],
      ["revoked", (releases) => releases.revoke(PROVIDER)],
      ["removed", (releases) => releases.remove(PROVIDER)],
    ];
    for (const [name, arrange] of scenarios) {
      const first = open();
      first.releases.install(fixture.bundle());
      arrange(first.releases);
      const before = first.releases.state(PROVIDER);
      const after = restart(first.path).releases.state(PROVIDER);
      expect(after, name).toEqual(before);
      expect(after.kind === "state" ? after.state.kind : "", name).toBe(name);
    }
  });

  it("verifies again on restore and runs nothing that no longer verifies", () => {
    const first = open();
    first.releases.install(fixture.bundle());
    // A later revision that names one platform only (the same revision with other bytes is a rollback).
    const narrowed = first.releases.install(
      fixture.bundle({ policyOverrides: { platforms: ["win32"], revision: 2 } }),
    );
    expect(narrowed).toMatchObject({ kind: "installed", status: "new" });
    expect(first.releases.activeReleases()).toHaveLength(1);

    // The record is not rewritten; the release simply does not run.
    const expired = restart(first.path, { now: () => PAST_EXPIRY });
    expect(expired.releases.activeReleases()).toEqual([]);
    expect(expired.releases.resolve(PROVIDER)).toMatchObject({ kind: "inactive", issues: [{ code: "release_expired" }] });
    expect(expired.releases.state(PROVIDER)).toEqual({
      kind: "state",
      state: expect.objectContaining({ kind: "active" }),
    });

    const elsewhere = restart(first.path, { platform: "darwin" });
    expect(elsewhere.releases.resolve(PROVIDER)).toMatchObject({
      kind: "inactive",
      issues: [{ code: "release_platform_unsupported" }],
    });

    const distrusting = restart(first.path, { trustAnchors: [] });
    expect(distrusting.releases.resolve(PROVIDER)).toMatchObject({
      kind: "inactive",
      issues: [{ code: "release_key_unknown" }],
    });
  });

  it("keeps rollback protection across removal and reinstallation", () => {
    const { releases } = open();
    releases.install(fixture.bundle());
    releases.install(fixture.bundle({ policyOverrides: { revision: 2 } }));
    expect(codesOf(releases.install(fixture.bundle()))).toEqual(["release_rollback"]);
    releases.remove(PROVIDER);
    expect(codesOf(releases.install(fixture.bundle()))).toEqual(["release_rollback"]);
    expect(releases.install(fixture.bundle({ policyOverrides: { revision: 2 } }))).toMatchObject({
      kind: "installed",
      status: "reinstalled",
    });
  });

  it("lets a reviewer's revocation stop the release for good", () => {
    const { releases } = open();
    releases.install(fixture.bundle());
    const revocation = releases.install(fixture.bundle({ policyOverrides: { decision: "revoke", revision: 2 } }));
    expect(revocation).toMatchObject({ kind: "revoked", state: { kind: "revoked", by: "policy" } });
    expect(releases.resolve(PROVIDER)).toMatchObject({ kind: "inactive", issues: [{ code: "release_revoked" }] });
    // The old approval cannot return, whatever the user does.
    releases.remove(PROVIDER);
    expect(codesOf(releases.install(fixture.bundle()))).toEqual(["release_rollback"]);
  });
});

describe("tampering", () => {
  it("refuses to read a bundle that no longer matches its digest", () => {
    const { path, releases } = open();
    releases.install(fixture.bundle());
    for (const store of stores.splice(0)) store.close();
    const raw = new DatabaseSync(path);
    try {
      raw.prepare("UPDATE payswap_release_events SET bundle = X'00' WHERE seq = 1").run();
    } finally {
      raw.close();
    }
    const reopened = restart(path).releases;
    expect(reopened.state(PROVIDER)).toEqual({ kind: "refused", code: "release_store_tampered" });
    expect(reopened.resolve(PROVIDER)).toMatchObject({
      kind: "inactive",
      issues: [{ code: "release_store_tampered" }],
    });
    expect(reopened.activeReleases()).toEqual([]);
    expect(codesOf(reopened.install(fixture.bundle()))).toEqual(["release_store_tampered"]);
  });
});

describe("the law itself", () => {
  it("names its refusals in a closed list", () => {
    expect(installedReleases.PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES).toEqual([
      "release_event_input_invalid",
      "release_store_tampered",
      "release_not_installed",
      "release_paused",
      "release_revoked",
      "release_state_conflict",
      "release_revision_revoked",
    ]);
    expect(new Set(installedReleases.PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES).size).toBe(
      installedReleases.PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES.length,
    );
  });

  it("refuses to be built on trust it cannot name", () => {
    const { store } = open();
    const build = (overrides: Record<string, unknown>) => () =>
      createPayswapInstalledReleaseStore({
        faces: store,
        trustAnchors: [fixture.anchor],
        platform: "win32",
        now: () => RELEASE_FIXTURE_NOW,
        ...overrides,
      });
    expect(build({})).not.toThrow();
    // A misconfigured anchor fails the build; it is never quietly dropped.
    expect(build({ trustAnchors: [fixture.anchor, { keyId: "broken", publicKeyBase64: "zzz" }] })).toThrow();
    expect(build({ trustAnchors: "none" })).toThrow();
    expect(build({ platform: "Win32" })).toThrow();
    expect(build({ platform: "" })).toThrow();
    expect(build({ now: null })).toThrow();
    expect(build({ faces: {} })).toThrow();
  });

  it("the production assembly trusts no release authority until the host names one", () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-releases-prod-"));
    dirs.push(dir);
    // The production assembly reads the real clock: make the policy valid around it.
    const realNow = Date.now();
    const bundle = fixture.bundle({
      policyOverrides: {
        issuedAt: new Date(realNow - 60 * 60_000).toISOString(),
        expiresAt: new Date(realNow + 24 * 60 * 60_000).toISOString(),
      },
    });

    const asDistributed = createPayswapDurableStateProduction({ dataRoot: dir });
    try {
      expect(codesOf(asDistributed.installedReleases.install(bundle))).toEqual(["release_key_unknown"]);
      expect(asDistributed.installedReleases.list()).toEqual([]);
    } finally {
      asDistributed.close();
    }

    // The same file, opened by a host that names its anchor: the identical bundle installs.
    const trusting = createPayswapDurableStateProduction({ dataRoot: dir, releaseTrustAnchors: [fixture.anchor] });
    try {
      expect(trusting.installedReleases.install(bundle)).toMatchObject({ kind: "installed", status: "new" });
      expect(trusting.installedReleases.state(PROVIDER)).toEqual({
        kind: "state",
        state: expect.objectContaining({ kind: "active" }),
      });
    } finally {
      trusting.close();
    }
  });

  it("folds events into state on its own, and trusts no install event without a release identity", () => {
    const ref = {
      providerId: PROVIDER,
      version: "1.0.0",
      definitionDigest: sha256Hex(fixture.definition),
      policyRevision: 1,
    };
    const event = (seq: number, event: string, extra: Record<string, unknown> = {}) => ({
      seq,
      providerId: PROVIDER,
      event,
      at: EVIDENCE_AT,
      policyRevision: null,
      policyDigest: null,
      releaseRef: null,
      bundle: null,
      ...extra,
    });
    const installed = [
      event(1, "install", { policyRevision: 1, policyDigest: "ab".repeat(32), releaseRef: ref, bundle: new Uint8Array([1]) }),
    ];
    const fold = installedReleases.derivePayswapInstalledReleaseState;
    expect(fold([])).toEqual({ kind: "absent" });
    expect(fold(installed)).toMatchObject({ kind: "active", installed: { ref } });
    expect(fold([...installed, event(2, "pause")])).toMatchObject({ kind: "paused", installed: { ref } });
    expect(fold([...installed, event(2, "pause"), event(3, "resume")])).toMatchObject({ kind: "active" });
    expect(fold([...installed, event(2, "revoke")])).toMatchObject({ kind: "revoked", by: "user", installed: { ref } });
    expect(
      fold([
        ...installed,
        event(2, "policy-revoked", { policyRevision: 2, policyDigest: "cd".repeat(32), bundle: new Uint8Array([2]) }),
      ]),
    ).toMatchObject({ kind: "revoked", by: "policy", installed: { ref } });
    expect(fold([...installed, event(2, "remove")])).toEqual({ kind: "removed" });
    // An event that makes no sense for the current state changes nothing.
    expect(fold([event(1, "pause"), event(2, "revoke"), event(3, "resume")])).toEqual({ kind: "absent" });
    // An install event that carries no release identity activates nothing, whatever else it carries.
    expect(
      fold([event(1, "install", { policyRevision: 1, policyDigest: "ab".repeat(32), releaseRef: null, bundle: new Uint8Array([1]) })]),
    ).toEqual({ kind: "absent" });

    // The highest revision seen is the one handed to the release law, whichever row carried it.
    const summary = installedReleases.payswapInstalledReleaseSummary;
    expect(summary([])).toBeNull();
    expect(
      summary([
        ...installed,
        event(2, "policy-revoked", { policyRevision: 2, policyDigest: "cd".repeat(32), bundle: new Uint8Array([2]) }),
        event(3, "remove"),
      ]),
    ).toEqual({ revision: 2, policyDigest: "cd".repeat(32) });
  });

  it("returns copies: a caller cannot reach the record through what it was given", () => {
    const { store } = open();
    const bundle = fixture.bundle();
    store.appendReleaseEvent({
      providerId: PROVIDER,
      event: "install",
      at: EVIDENCE_AT,
      policyRevision: 1,
      policyDigest: sha256Hex(utf8(JSON.stringify(fixture.policyDocument()))),
      releaseRef: { providerId: PROVIDER, version: "1.0.0", definitionDigest: sha256Hex(fixture.definition), policyRevision: 1 },
      bundle,
    });
    const listed = store.listReleaseEvents(PROVIDER);
    if (listed.status !== "ok") throw new Error("events must be readable");
    listed.events.push(listed.events[0]!);
    (listed.events[0]?.bundle as Uint8Array | null)?.fill(0);
    expect(eventsOf(store)).toHaveLength(1);
    expect(bytesText(eventsOf(store)[0]?.bundle ?? new Uint8Array())).toBe(bytesText(bundle));
  });
});
