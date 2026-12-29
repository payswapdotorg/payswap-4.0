/**
 * PaySwap P8.3 —— 「这个 release 此刻是否仍在运行」的宿主答案（腿端口 `isReleaseRunning`
 * 的装配半）。被测法则（`createPayswapReleaseRunningReader`，installedReleaseRunning.ts）：
 * 1. 只读 installed release 记录 —— 每次都问 `resolve`（按当前的信任锚、时间、平台重新
 *    验证），不缓存、不另存状态。
 * 2. 「在运行」= 此刻 active，且就是这一个 release（provider、version、definition digest、
 *    policy revision 四者全等）。更新之后旧 release 永远答否。
 * 3. 暂停期间答否，恢复后答是；撤销、移除恒答否。
 * 4. 过期、不再受信、记录被篡改 —— 一律答否（fail-closed）。
 * 5. 形状不合的参数答否。
 * 全部落在真实的 installed release store（ durable SQLite）上，含重启。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type {
  PayswapExtensionReleaseRef,
  PayswapOperationId,
  PayswapProviderAdapter,
  PayswapProviderSubmission,
  PayswapProviderSubmitOutcome,
  PayswapReadBackOutcome,
  PayswapReleaseTrustAnchor,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayDefinition } from "@zcode/shared/payswap-provider-draft";
import { createPayswapDurableStateStore, type PayswapDurableStateStore } from "../src/payswap/durableState.js";
import type {
  PayswapExecutionLegSubmission,
} from "../src/payswap/execution/executionPort.js";
import {
  createPayswapPlannedOperationStore,
  createPayswapProviderLegPort,
} from "../src/payswap/execution/p8ProviderLegPort.js";
import { createPayswapReleaseRunningReader } from "../src/payswap/installedReleaseRunning.js";
import { createPayswapInstalledReleaseStore } from "../src/payswap/installedReleaseStore.js";
import {
  createPayswapReleaseFixture,
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_NOW,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
} from "./helpers/payswapReleaseFixture.js";

const signer = createPayswapReleaseFixture();
const policy = {
  issuedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
  regions: ["GH"],
  limits: { maxAmountMinor: "50000" },
};
/** 1.0.0 · policy revision 1. */
const FIRST = signer.bundle({ policyOverrides: policy });
/** 1.1.0 · policy revision 2: lookup only, narrower on both sides. */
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
    operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v1" }],
    limits: null,
  },
});

type Releases = ReturnType<typeof createPayswapInstalledReleaseStore>;

const dirs: string[] = [];
const stores: PayswapDurableStateStore[] = [];

afterEach(() => {
  // Windows file locks: close every connection before the directory is removed.
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let clock = RELEASE_FIXTURE_NOW;

function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ps-installed-running-"));
  dirs.push(dir);
  return join(dir, "state.sqlite");
}

function open(path: string, trustAnchors: readonly PayswapReleaseTrustAnchor[] = [signer.anchor]) {
  const store = createPayswapDurableStateStore({ databasePath: path });
  stores.push(store);
  const releases = createPayswapInstalledReleaseStore({
    faces: store,
    trustAnchors,
    platform: "win32",
    now: () => clock,
  });
  return { releases, isReleaseRunning: createPayswapReleaseRunningReader(releases) };
}

/** Everything closed, then opened again on the same file: the desktop's restart. */
function restart(path: string, trustAnchors?: readonly PayswapReleaseTrustAnchor[]) {
  for (const store of stores.splice(0)) store.close();
  return open(path, trustAnchors);
}

function installedRef(releases: Releases, bytes: Uint8Array): PayswapExtensionReleaseRef {
  const result = releases.install(bytes);
  if (result.kind !== "installed") {
    throw new Error(`the fixture must install: ${JSON.stringify(result)}`);
  }
  return result.release.ref;
}

describe("P8.3 — the host's answer to “is this release still running?”", () => {
  it("answers for exactly the release that is installed: its own reference yes, any other no", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    expect(first).toEqual({
      providerId: PROVIDER,
      version: "1.0.0",
      definitionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      policyRevision: 1,
    });
    expect(isReleaseRunning(first)).toBe(true);
    const others: PayswapExtensionReleaseRef[] = [
      { ...first, version: "1.1.0" },
      { ...first, definitionDigest: "b".repeat(64) },
      { ...first, policyRevision: 2 },
      { ...first, providerId: "other-labs.example-pay" },
    ];
    for (const other of others) {
      expect(isReleaseRunning(other)).toBe(false);
    }
  });

  it("asks the record every time: nothing is remembered between answers", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    expect(isReleaseRunning(first)).toBe(true);
    expect(releases.pause(PROVIDER)).toMatchObject({ kind: "changed" });
    expect(isReleaseRunning(first)).toBe(false);
    expect(releases.resume(PROVIDER)).toMatchObject({ kind: "changed" });
    expect(isReleaseRunning(first)).toBe(true);
  });

  it("after an update the earlier release is never running again; the later one is", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    const second = installedRef(releases, SECOND);
    expect(isReleaseRunning(first)).toBe(false);
    expect(isReleaseRunning(second)).toBe(true);
    // Pausing and resuming the later release does not bring the earlier one back.
    releases.pause(PROVIDER);
    releases.resume(PROVIDER);
    expect(isReleaseRunning(first)).toBe(false);
    expect(isReleaseRunning(second)).toBe(true);
  });

  it("revoking and removing are terminal: nothing resumes the release", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    expect(releases.revoke(PROVIDER)).toMatchObject({ kind: "changed" });
    expect(isReleaseRunning(first)).toBe(false);
    expect(releases.remove(PROVIDER)).toMatchObject({ kind: "changed" });
    expect(isReleaseRunning(first)).toBe(false);
  });

  it("a release whose policy has expired is still installed and not running", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    clock = Date.parse(RELEASE_FIXTURE_EXPIRES_AT) + 60_000;
    try {
      expect(isReleaseRunning(first)).toBe(false);
      // Installed, though: the record is intact; it simply no longer runs.
      expect(releases.state(PROVIDER)).toMatchObject({ kind: "state", state: { kind: "active" } });
    } finally {
      clock = RELEASE_FIXTURE_NOW;
    }
    expect(isReleaseRunning(first)).toBe(true);
  });

  it("a release the host no longer trusts is not running", () => {
    const path = freshPath();
    const first = installedRef(open(path).releases, FIRST);
    expect(restart(path, []).isReleaseRunning(first)).toBe(false);
    expect(restart(path).isReleaseRunning(first)).toBe(true);
  });

  it("a record that no longer matches its digest answers no", () => {
    const path = freshPath();
    const first = installedRef(open(path).releases, FIRST);
    for (const store of stores.splice(0)) store.close();
    const raw = new DatabaseSync(path);
    try {
      raw.prepare("UPDATE payswap_release_events SET bundle = X'00' WHERE seq = 1").run();
    } finally {
      raw.close();
    }
    expect(open(path).isReleaseRunning(first)).toBe(false);
  });

  it("a restarted store answers as the one before it did", () => {
    const path = freshPath();
    const first = installedRef(open(path).releases, FIRST);
    expect(restart(path).isReleaseRunning(first)).toBe(true);
    restart(path).releases.remove(PROVIDER);
    expect(restart(path).isReleaseRunning(first)).toBe(false);
  });

  it("a reference that is not a well-formed release is never running", () => {
    const { isReleaseRunning } = open(freshPath());
    expect(isReleaseRunning(null as unknown as PayswapExtensionReleaseRef)).toBe(false);
    expect(isReleaseRunning({} as PayswapExtensionReleaseRef)).toBe(false);
    expect(
      isReleaseRunning({ providerId: PROVIDER, version: "1.0.0", definitionDigest: "a".repeat(64), policyRevision: 0 }),
    ).toBe(false);
  });

  it("asked about an installation, it answers for that one: identical bytes installed again are the same release and another installation", () => {
    const { releases, isReleaseRunning } = open(freshPath());
    const first = installedRef(releases, FIRST);
    expect(isReleaseRunning(first, 0)).toBe(true);
    // A pause and a resume move no barrier: the installation is the same one.
    releases.pause(PROVIDER);
    releases.resume(PROVIDER);
    expect(isReleaseRunning(first, 0)).toBe(true);
    // Removed, then the same bytes installed again: the release is running, the installation is not.
    releases.remove(PROVIDER);
    const again = installedRef(releases, FIRST);
    expect(again).toEqual(first);
    expect(isReleaseRunning(again)).toBe(true);
    expect(isReleaseRunning(again, 0)).toBe(false);
    const current = releases.resolve(PROVIDER);
    if (current.kind !== "active") throw new Error("the release must be running");
    expect(current.consentBarrier).toBeGreaterThan(0);
    expect(isReleaseRunning(again, current.consentBarrier)).toBe(true);
  });
});

describe("P8.3 — joined to the leg port: the record decides before anything is sent", () => {
  const OPERATION = "collections.create";
  const OPERATION_ID = PROVIDER + ":" + OPERATION + ":leg_1";
  const KEY = "idem_0123456789abcdef0123456789abcdef";
  const AMOUNT = { value: "25.00", currency: "USD" };
  const SUBMITTED: PayswapProviderSubmitOutcome = {
    kind: "submitted",
    providerRef: { canonicalKind: "collection", providerObjectId: "cs_controlled_1" },
    providerStatus: "pending",
    acknowledgedAt: new Date(RELEASE_FIXTURE_NOW).toISOString(),
  };

  /** A plan the authority would derive: every field host-bound, and the release it was approved under. */
  function approved(release: PayswapExtensionReleaseRef): PayswapProviderSubmission {
    return {
      contractVersion: "6.0.0",
      operation: OPERATION,
      provider: PROVIDER,
      environment: "sandbox",
      idempotencyKey: KEY,
      attempt: 1,
      connectedAccountId: "conn-controlled-1",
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
      captureMethod: null,
      release,
    };
  }

  function leg(): PayswapExecutionLegSubmission {
    return {
      legId: "leg_1",
      idempotencyKey: KEY,
      payerPrincipalId: "prn_alpha",
      payeeRef: "ben_none",
      providerOperation: OPERATION,
      amount: AMOUNT,
      authorizationId: "auth_1",
      operationId: OPERATION_ID,
    };
  }

  /** The real store, the real reader over it, the real leg port — and a counting adapter in place of a transport. */
  function joined() {
    const { releases, isReleaseRunning } = open(freshPath());
    const calls: PayswapProviderSubmission[] = [];
    // `satisfies` keeps the object's own mutable type: the tests set `release` to the release under test.
    const adapter = {
      provider: PROVIDER,
      release: undefined as PayswapExtensionReleaseRef | undefined,
      supportedOperations: [OPERATION] as readonly PayswapOperationId[],
      async submit(command: PayswapProviderSubmission): Promise<PayswapProviderSubmitOutcome> {
        calls.push(command);
        return SUBMITTED;
      },
      async readBack(): Promise<PayswapReadBackOutcome> {
        return { kind: "no-record" };
      },
    } satisfies PayswapProviderAdapter;
    const plans = createPayswapPlannedOperationStore();
    const approve = (plan: PayswapProviderSubmission) => {
      plans.forget(KEY);
      plans.put(plan);
    };
    const dispatch = () => createPayswapProviderLegPort({ adapter, plans, isReleaseRunning }).submitLeg(leg());
    return { releases, calls, adapter, approve, dispatch };
  }

  it("a plan approved under the installed release dispatches; once the merchant updates, that plan is refused before anything is sent, and a plan under the new release dispatches", async () => {
    const { releases, calls, adapter, approve, dispatch } = joined();
    const first = installedRef(releases, FIRST);
    adapter.release = first;
    approve(approved(first));
    expect(await dispatch()).toEqual({ kind: "submitted", providerRef: "cs_controlled_1" });
    expect(calls).toHaveLength(1);

    // The merchant installs 1.1.0. The plan approved under 1.0.0 may not run on it.
    const second = installedRef(releases, SECOND);
    const refused = await dispatch();
    expect(refused).toMatchObject({ kind: "failed" });
    if (refused.kind === "failed") expect(refused.reason).toContain("p8_bridge:release_not_running:");
    expect(calls).toHaveLength(1);

    adapter.release = second;
    approve(approved(second));
    expect(await dispatch()).toEqual({ kind: "submitted", providerRef: "cs_controlled_1" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ release: second });
  });

  it("paused, the approved plan is refused before anything is sent; resumed, the same plan dispatches", async () => {
    const { releases, calls, adapter, approve, dispatch } = joined();
    const first = installedRef(releases, FIRST);
    adapter.release = first;
    approve(approved(first));

    releases.pause(PROVIDER);
    const paused = await dispatch();
    expect(paused).toMatchObject({ kind: "failed" });
    if (paused.kind === "failed") expect(paused.reason).toContain("p8_bridge:release_not_running:");
    expect(calls).toHaveLength(0);

    releases.resume(PROVIDER);
    expect(await dispatch()).toEqual({ kind: "submitted", providerRef: "cs_controlled_1" });
    expect(calls).toHaveLength(1);
  });

  it("removed after approval, the plan is refused before anything is sent", async () => {
    const { releases, calls, adapter, approve, dispatch } = joined();
    const first = installedRef(releases, FIRST);
    adapter.release = first;
    approve(approved(first));
    releases.remove(PROVIDER);

    const removed = await dispatch();
    expect(removed).toMatchObject({ kind: "failed" });
    if (removed.kind === "failed") expect(removed.reason).toContain("p8_bridge:release_not_running:");
    expect(calls).toHaveLength(0);
    expect(createPayswapReleaseRunningReader(releases)(first)).toBe(false);
  });
});
