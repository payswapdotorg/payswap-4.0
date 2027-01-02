/**
 * PaySwap P8 — Durable protocol action bundle & per-step status store, plus
 * curated protocol tools service (protocol_describe, protocol_read,
 * protocol_plan_action, protocol_action_status; protocol_call off by default).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type ProtocolStepExecutionStatus =
  | "pending_approval"
  | "approved"
  | "submitted"
  | "confirmed"
  | "failed";

export interface ProtocolActionStepRecord {
  readonly stepId: string;
  readonly contractId: string;
  readonly contractAddress: string;
  readonly functionName: string;
  readonly selector: string;
  readonly derivedAmountBaseUnits: string;
  readonly status: ProtocolStepExecutionStatus;
  readonly txHash?: string;
  readonly error?: string;
  readonly updatedAtIso: string;
}

export interface ProtocolActionBundleRecord {
  readonly bundleDigest: string;
  readonly protocolId: string;
  readonly actionId: string;
  readonly chainId: string;
  readonly fromAddress: string;
  readonly executionMode: "eip5792_atomic_batch" | "sequential_confirmed";
  readonly totalAmountBaseUnits: string;
  readonly totalEstimatedFeeBaseUnits: string;
  readonly status: ProtocolStepExecutionStatus;
  /** Host-enforced bundle execution deadline (derived from min rule.maxDeadlineSeconds). */
  readonly expiresAtIso?: string;
  /** Identity of the installed release (or explicitly allowed built-in) used to plan this bundle. */
  readonly protocolSourceDigest?: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly steps: readonly ProtocolActionStepRecord[];
}

export type ProtocolBundleExpiryCheckResult =
  | { readonly ok: true; readonly bundle: ProtocolActionBundleRecord }
  | { readonly ok: false; readonly code: "bundle_not_found" | "bundle_expired"; readonly message: string };

export type ProtocolTxHashRefusalCode =
  | "invalid_bundle_state"
  | "unknown_step"
  | "invalid_tx_hash"
  | "tx_hash_conflict";

export class ProtocolTxHashError extends Error {
  readonly code: ProtocolTxHashRefusalCode;
  constructor(code: ProtocolTxHashRefusalCode, message: string) {
    super(message);
    this.name = "ProtocolTxHashError";
    this.code = code;
  }
}

export interface PayswapProtocolActionStatusStore {
  saveBundle(record: ProtocolActionBundleRecord): void;
  getBundle(bundleDigest: string): ProtocolActionBundleRecord | null;
  listBundles(): readonly ProtocolActionBundleRecord[];
  assertBundleNotExpired(bundleDigest: string, nowIso?: string): ProtocolBundleExpiryCheckResult;
  updateStepStatus(input: {
    readonly bundleDigest: string;
    readonly stepId: string;
    readonly status: ProtocolStepExecutionStatus;
    readonly txHash?: string;
    readonly error?: string;
    readonly nowIso?: string;
  }): ProtocolActionBundleRecord | null;
  recordStepTxHashes(input: {
    readonly bundleDigest: string;
    readonly txHashes: Readonly<Record<string, string>>;
    readonly nowIso?: string;
  }): ProtocolActionBundleRecord | null;
}

interface ActionStatusSnapshot {
  schemaVersion: 1;
  bundles: Record<string, ProtocolActionBundleRecord>;
}

export function createPayswapProtocolActionStatusStore(options?: {
  readonly filePath?: string;
}): PayswapProtocolActionStatusStore {
  const filePath = options?.filePath;
  let snapshot: ActionStatusSnapshot = { schemaVersion: 1, bundles: {} };

  function load(): void {
    if (!filePath || !existsSync(filePath)) {
      snapshot = { schemaVersion: 1, bundles: {} };
      return;
    }
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ActionStatusSnapshot>;
    if (raw.schemaVersion !== 1 || typeof raw.bundles !== "object" || raw.bundles === null) {
      throw new Error("corrupt protocol action status store");
    }
    snapshot = { schemaVersion: 1, bundles: { ...raw.bundles } };
  }

  function persist(): void {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  }

  load();

  function deriveBundleStatus(steps: readonly ProtocolActionStepRecord[]): ProtocolStepExecutionStatus {
    if (steps.some((s) => s.status === "failed")) return "failed";
    if (steps.every((s) => s.status === "confirmed")) return "confirmed";
    if (steps.some((s) => s.status === "submitted" || s.status === "confirmed")) return "submitted";
    if (steps.every((s) => s.status === "approved")) return "approved";
    return "pending_approval";
  }

  return {
    saveBundle(record) {
      if (snapshot.bundles[record.bundleDigest]) {
        throw new Error(
          'Protocol action bundle "' + record.bundleDigest + '" already exists and cannot be overwritten.',
        );
      }
      snapshot.bundles[record.bundleDigest] = record;
      persist();
    },
    getBundle(bundleDigest) {
      return snapshot.bundles[bundleDigest] ?? null;
    },
    listBundles() {
      return Object.values(snapshot.bundles);
    },
    assertBundleNotExpired(bundleDigest, nowIsoInput) {
      const existing = snapshot.bundles[bundleDigest];
      if (!existing) {
        return {
          ok: false,
          code: "bundle_not_found",
          message: `Protocol action bundle "${bundleDigest}" was not found.`,
        };
      }
      if (existing.expiresAtIso) {
        const nowMs = Date.parse(nowIsoInput ?? new Date().toISOString());
        const expMs = Date.parse(existing.expiresAtIso);
        if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || nowMs > expMs) {
          return {
            ok: false,
            code: "bundle_expired",
            message: `Protocol action bundle "${bundleDigest}" expired at ${existing.expiresAtIso} and cannot be executed.`,
          };
        }
      }
      return { ok: true, bundle: existing };
    },
    updateStepStatus(input) {
      const existing = snapshot.bundles[input.bundleDigest];
      if (!existing) return null;
      const nowIso = input.nowIso ?? new Date().toISOString();
      if (
        (input.status === "approved" || input.status === "submitted") &&
        existing.expiresAtIso
      ) {
        const nowMs = Date.parse(nowIso);
        const expMs = Date.parse(existing.expiresAtIso);
        if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || nowMs > expMs) {
          return null;
        }
      }
      let found = false;
      const nextSteps = existing.steps.map((s) => {
        if (s.stepId !== input.stepId) return s;
        found = true;
        return Object.freeze({
          ...s,
          status: input.status,
          ...(input.txHash !== undefined ? { txHash: input.txHash } : {}),
          ...(input.error !== undefined ? { error: input.error } : {}),
          updatedAtIso: nowIso,
        });
      });
      if (!found) return null;
      const updated: ProtocolActionBundleRecord = Object.freeze({
        ...existing,
        status: deriveBundleStatus(nextSteps),
        updatedAtIso: nowIso,
        steps: Object.freeze(nextSteps),
      });
      snapshot.bundles[input.bundleDigest] = updated;
      persist();
      return updated;
    },
    recordStepTxHashes(input) {
      const existing = snapshot.bundles[input.bundleDigest];
      if (!existing) return null;
      const status: string = existing.status;
      if (status !== "submitting" && status !== "submitted") {
        throw new ProtocolTxHashError(
          "invalid_bundle_state",
          "Transaction hashes can only be recorded for a submitting or submitted protocol bundle; bundle is " + status + ".",
        );
      }
      const txHashes = input.txHashes;
      if (!txHashes || typeof txHashes !== "object" || Array.isArray(txHashes)) {
        throw new ProtocolTxHashError("invalid_tx_hash", "Transaction hashes must be a map of step IDs to transaction hashes.");
      }
      const changes = new Map<string, string>();
      for (const [stepId, hash] of Object.entries(txHashes)) {
        const step = existing.steps.find((s) => s.stepId === stepId);
        if (!step) {
          throw new ProtocolTxHashError("unknown_step", 'Unknown step "' + stepId + '" in protocol bundle.');
        }
        if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash) || hash.length !== 66) {
          throw new ProtocolTxHashError("invalid_tx_hash", 'Invalid transaction hash for step "' + stepId + '".');
        }
        const normalized = hash.toLowerCase();
        if (step.txHash !== undefined) {
          if (typeof step.txHash === "string" && step.txHash.toLowerCase() === normalized) continue;
          throw new ProtocolTxHashError(
            "tx_hash_conflict",
            'Step "' + stepId + '" already has a different transaction hash and cannot be overwritten.',
          );
        }
        changes.set(stepId, normalized);
      }
      if (changes.size === 0) return existing;
      const nowIso = input.nowIso ?? new Date().toISOString();
      const nextSteps = existing.steps.map((s) =>
        changes.has(s.stepId)
          ? Object.freeze({ ...s, txHash: changes.get(s.stepId)!, updatedAtIso: nowIso })
          : s,
      );
      const updated: ProtocolActionBundleRecord = Object.freeze({
        ...existing,
        updatedAtIso: nowIso,
        steps: Object.freeze(nextSteps),
      });
      snapshot.bundles[input.bundleDigest] = updated;
      persist();
      return updated
    },
  };
}

