import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { createPayswapInstalledReleaseStore } from "../src/payswap/installedReleaseStore.js";
import { createPayswapDurableStateStore } from "../src/payswap/durableState.js";
import { createPayswapAdapterInstaller } from "../src/payswap/adapterInstaller.js";
import {
  RELEASE_FIXTURE_NOW,
  RELEASE_FIXTURE_PROVIDER_ID as id,
  createPayswapReleaseFixture,
  sha256Hex,
  utf8,
} from "./helpers/payswapReleaseFixture.js";

const fixture = createPayswapReleaseFixture();
const bindings = [
  {
    providerId: id,
    bindingDigest: sha256Hex(fixture.binding),
    service: "Example Pay",
    destinations: ["Test simulator"],
    domains: [],
    simulated: true,
  },
];
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

function open() {
  const dir = mkdtempSync(join(tmpdir(), "ps-review-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = RELEASE_FIXTURE_NOW;
  function start() {
    const store = createPayswapDurableStateStore({ databasePath: join(dir, "state.sqlite") });
    const installedReleases = createPayswapInstalledReleaseStore({
      faces: store,
      platform: "win32",
      trustAnchors: [fixture.anchor],
      now: () => now,
    });
    const api = createPayswapAdapterInstaller({
      store,
      installedReleases,
      bindings,
      now: () => now,
    });
    const run = (payload: unknown, windowId = 1) => api.handle(windowId, payload);
    const review = (bytes = fixture.bundle(), owner = 1) => {
      const result = run({ op: "review", bytes }, owner);
      if (result.kind !== "review") throw Error(JSON.stringify(result));
      return result;
    };
    const events = () => store.listReleaseEvents(id);
    const close = () => {
      api.dispose();
      store.close();
    };
    cleanup.push(close);
    return { run, review, events, close };
  }
  return {
    ...start(),
    restart() {
      cleanup.pop()?.();
      return start();
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

it("shows effective permissions without writing, then installs the exact bytes once and survives restart", () => {
  const db = open();
  const bytes = fixture.bundle({
    policyOverrides: {
      operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v1" }],
      scopes: ["payments.read"],
    },
  });
  const result = db.review(bytes);
  expect(result.current.operations.map((x) => x.operation)).toEqual(["payment_objects.read"]);
  expect(result.current).toMatchObject({
    service: "Example Pay",
    publisher: "example-labs",
    maxAmountMinor: "250000",
    version: "1.0.0",
  });
  expect(JSON.stringify(result)).not.toContain("publicKeyBase64");
  expect(db.events()).toMatchObject({ events: [] });
  bytes.fill(0);
  const install = { op: "install", reviewId: result.reviewId };
  expect(db.run(install, 2).kind).toBe("refused");
  expect(db.run(install)).toMatchObject({ kind: "changed" });
  expect(db.run(install).kind).toBe("refused");
  expect(db.restart().run({ op: "list" })).toMatchObject({
    kind: "list",
    entries: [{ providerId: id, state: "active", version: "1.0.0" }],
  });
});

it("refuses untrusted, unsigned, altered, oversized and unknown destinations before any durable change", () => {
  const db = open();
  const tampered = JSON.parse(Buffer.from(fixture.bundle()).toString());
  tampered.definition = Buffer.from("hello").toString("base64");
  for (const bytes of [
    fixture.definition,
    fixture.bundle({ unanchored: true }),
    utf8(JSON.stringify(tampered)),
    new Uint8Array(524289),
    fixture.bundle({ binding: utf8("another binding") }),
  ]) {
    expect(db.run({ op: "review", bytes }).kind).toBe("refused");
  }
  expect(
    db.run({ op: "review", bytes: fixture.bundle(), trustAnchors: [fixture.anchor] }).kind,
  ).toBe("refused");
  expect(db.run({ op: "install", bytes: fixture.bundle() }).kind).toBe("refused");
  expect(db.events()).toMatchObject({ events: [] });
});

it("rejects cancelled, replaced, expired or cross-restart reviews", () => {
  const db = open();
  const install = (reviewId: string) => ({ op: "install", reviewId });
  const first = db.review();
  db.run({ op: "cancel", reviewId: first.reviewId });
  expect(db.run(install(first.reviewId)).kind).toBe("refused");
  const second = db.review();
  const third = db.review();
  expect(db.run(install(second.reviewId)).kind).toBe("refused");
  db.advance(300001);
  expect(db.run(install(third.reviewId)).kind).toBe("refused");
  const fourth = db.review();
  const reopened = db.restart();
  expect(reopened.run(install(fourth.reviewId)).kind).toBe("refused");
  expect(reopened.events()).toMatchObject({ events: [] });
});

it("rechecks expiry between user review and confirmation", () => {
  const db = open();
  const { reviewId } = db.review(
    fixture.bundle({
      policyOverrides: { expiresAt: new Date(RELEASE_FIXTURE_NOW + 1000).toISOString() },
    }),
  );
  db.advance(2000);
  expect(db.run({ op: "install", reviewId })).toMatchObject({
    kind: "refused",
    code: "release_expired",
  });
  expect(db.events()).toMatchObject({ events: [] });
});

it("compares updates and rejects stale decisions, including a pause in another window", () => {
  const db = open();
  const submit = (reviewId: string) => db.run({ op: "install", reviewId });
  expect(submit(db.review().reviewId).kind).toBe("changed");
  const update = fixture.bundle({
    policyOverrides: { revision: 2, limits: { maxAmountMinor: "90000" } },
  });
  const review = db.review(update);
  expect(review.previous?.maxAmountMinor).toBe("250000");
  expect(review.current.maxAmountMinor).toBe("90000");
  const manage = (action: string) => {
    const list = db.run({ op: "list" });
    if (list.kind !== "list") throw Error("missing list");
    return db.run({ op: "manage", action, providerId: id, sequence: list.entries[0]?.sequence }, 2);
  };
  expect(manage("pause").kind).toBe("changed");
  expect(submit(review.reviewId).kind).toBe("refused");
  expect(manage("resume").kind).toBe("changed");
  expect(submit(db.review(update).reviewId).kind).toBe("changed");
  expect(manage("revoke").kind).toBe("changed");
  expect(manage("remove").kind).toBe("changed");
  expect(db.run({ op: "review", bytes: update }).kind).toBe("refused");
  expect(db.restart().run({ op: "list" })).toEqual({ kind: "list", entries: [] });
});
