import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPayswapProtocolActionStatusStore,
  ProtocolTxHashError,
  type ProtocolActionBundleRecord,
  type ProtocolStepExecutionStatus,
} from "../src/payswap/contractAdapter/protocolActionStore.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H1 = "0x" + "AB".repeat(32);
const H2 = "0x" + "cd".repeat(32);
const H3 = "0x" + "ef".repeat(32);

function makeBundle(
  digest: string,
  status: ProtocolStepExecutionStatus = "submitted",
  overrides: Partial<ProtocolActionBundleRecord> = {},
): ProtocolActionBundleRecord {
  return {
    bundleDigest: digest,
    protocolId: "protocol.test",
    actionId: "swap",
    chainId: "eip155:84532",
    fromAddress: "0x1111111111111111111111111111111111111111",
    executionMode: "sequential_confirmed",
    totalAmountBaseUnits: "1",
    totalEstimatedFeeBaseUnits: "1",
    status,
    expiresAtIso: "2027-01-02T12:10:00.000Z",
    createdAtIso: "2027-01-02T12:00:00.000Z",
    updatedAtIso: "2027-01-02T12:00:00.000Z",
    steps: ["approve", "swap"].map((stepId) => ({
      stepId,
      contractId: "token",
      contractAddress: "0x2222222222222222222222222222222222222222",
      functionName: "approve",
      selector: "0x095ea7b3",
      derivedAmountBaseUnits: "1",
      status,
      updatedAtIso: "2027-01-02T12:00:00.000Z",
    })),
    ...overrides,
  };
}

function setup(status: ProtocolStepExecutionStatus = "submitted") {
  const dir = mkdtempSync(join(tmpdir(), "payswap-p8-tx-"));
  dirs.push(dir);
  const filePath = join(dir, "protocol-actions.json");
  const store = createPayswapProtocolActionStatusStore({ filePath });
  store.saveBundle(makeBundle("bundle-1", status));
  store.saveBundle(makeBundle("bundle-2", "pending_approval"));
  const disk = () => readFileSync(filePath, "utf8");
  return { store, filePath, disk, reload: () => createPayswapProtocolActionStatusStore({ filePath }) };
}

function expectRefusal(t: ReturnType<typeof setup>, action: () => unknown, code: string) {
  const before = t.disk();
  const memory = JSON.stringify(t.store.listBundles());
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ProtocolTxHashError);
  expect((caught as ProtocolTxHashError).code).toBe(code);
  expect(t.disk()).toBe(before);
  expect(JSON.stringify(t.store.listBundles())).toBe(memory);
}

describe("PaySwap P8 — protocol transaction hash recording", () => {
  it.each(["submitting", "submitted"])("records and persists lowercase hashes when the bundle is %s", (name) => {
    const status = name as ProtocolStepExecutionStatus;
    const t = setup(status);
    const first = t.store.recordStepTxHashes({
      bundleDigest: "bundle-1",
      txHashes: { approve: H1 },
      nowIso: "2027-01-02T12:00:01.000Z",
    });
    expect(first?.steps.map((s) => s.txHash)).toEqual([H1.toLowerCase(), undefined]);
    expect(first?.status).toBe(status);
    t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { swap: H2 } });
    expect(t.reload().getBundle("bundle-1")?.steps.map((s) => s.txHash)).toEqual([H1.toLowerCase(), H2]);
    expect(t.reload().getBundle("bundle-2")?.steps.every((s) => s.txHash === undefined)).toBe(true);
  });

  it("treats re-recording the same hash as a no-op, regardless of letter case", () => {
    const t = setup();
    t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H1 } });
    const before = t.disk();
    const again = t.store.recordStepTxHashes({
      bundleDigest: "bundle-1",
      txHashes: { approve: H1.toLowerCase(), },
      nowIso: "2027-01-02T12:05:00.000Z",
    });
    expect(again?.steps[0]?.txHash).toBe(H1.toLowerCase());
    expect(t.disk()).toBe(before);
    t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H1, swap: H2 } });
    expect(t.reload().getBundle("bundle-1")?.steps.map((s) => s.txHash)).toEqual([H1.toLowerCase(), H2]);
  });

  it.each(["pending_approval", "approved", "confirmed", "failed"] as const)(
    "refuses to record hashes when the bundle is %s",
    (status) => {
      const t = setup(status);
      expectRefusal(
        t,
        () => t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H1 } }),
        "invalid_bundle_state",
      );
      // A different pending bundle is also refused when addressed by its own digest.
      expectRefusal(
        t,
        () => t.store.recordStepTxHashes({ bundleDigest: "bundle-2", txHashes: { approve: H1 } }),
        "invalid_bundle_state",
      );
    },
  );

  it.each([
    ["empty", ""],
    ["missing prefix", "a".repeat(64)],
    ["uppercase prefix", "0X" + "a".repeat(64)],
    ["too short", "0x" + "a".repeat(63)],
    ["too long", "0x" + "a".repeat(65)],
    ["non-hex", "0x" + "g".repeat(64)],
    ["trailing newline", "0x" + "a".repeat(64) + "\n"],
    ["number", 123],
    ["null", null],
    ["undefined", undefined],
  ])("refuses a malformed transaction hash (%s) without writing any step", (_name, bad) => {
    const t = setup();
    expectRefusal(
      t,
      () =>
        t.store.recordStepTxHashes({
          bundleDigest: "bundle-1",
          txHashes: { approve: H1, swap: bad } as unknown as Record<string, string>,
        }),
      "invalid_tx_hash",
    );
  });

  it.each([null, [], "0x123"])("refuses a non-map transaction hash input (%j)", (bad) => {
    const t = setup();
    expectRefusal(
      t,
      () =>
        t.store.recordStepTxHashes({
          bundleDigest: "bundle-1",
          txHashes: bad as unknown as Record<string, string>,
        }),
      "invalid_tx_hash",
    );
  });

  it.each(["missing", "constructor", "__proto__", ""])("refuses an unknown step ID (%j) without writing any step", (stepId) => {
    const t = setup();
    const txHashes = JSON.parse(JSON.stringify({ approve: H1 })) as Record<string, string>;
    Object.defineProperty(txHashes, stepId, { value: H2, enumerable: true, configurable: true, writable: true });
    expectRefusal(
      t,
      () => t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes }),
      "unknown_step",
    );
  });

  it("refuses to replace an existing different hash, including after reloading the store", () => {
    const t = setup();
    t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H1 } });
    expectRefusal(
      t,
      () => t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { swap: H2, approve: H3 } }),
      "tx_hash_conflict",
    );
    const reloaded = t.reload();
    expect(() =>
      reloaded.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H3 } }),
    ).toThrow(ProtocolTxHashError);
    expect(t.reload().getBundle("bundle-1")?.steps.map((s) => s.txHash)).toEqual([H1.toLowerCase(), undefined]);
  });

  it("refuses later writes once a submitted bundle is confirmed", () => {
    const t = setup();
    t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { approve: H1 } });
    for (const stepId of ["approve", "swap"]) {
      t.store.updateStepStatus({ bundleDigest: "bundle-1", stepId, status: "confirmed" });
    }
    expect(t.store.getBundle("bundle-1")?.status).toBe("confirmed");
    expectRefusal(
      t,
      () => t.store.recordStepTxHashes({ bundleDigest: "bundle-1", txHashes: { swap: H2 } }),
      "invalid_bundle_state",
    );
  });

  it("returns null for a missing bundle", () => {
    const t = setup();
    const before = t.disk();
    expect(t.store.recordStepTxHashes({ bundleDigest: "missing", txHashes: { approve: H1 } })).toBeNull();
    expect(t.disk()).toBe(before);
  });
});
