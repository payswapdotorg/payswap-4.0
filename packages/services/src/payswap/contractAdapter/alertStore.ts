/**
 * PaySwap P8 — Durable per-alert cursor, dedupe set, and bounded notification history store.
 *
 * Persists atomically (write temp file + rename) so cursors, dedupe keys, and recent
 * alert notifications survive desktop restarts without duplicate notifications.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  PAYSWAP_CONTRACT_ALERT_MAX_HISTORY,
  PAYSWAP_CONTRACT_ALERT_MAX_SEEN_KEYS,
  type PayswapContractAlertCursor,
  type PayswapContractAlertNotification,
  type PayswapContractAlertRule,
} from "@zcode/shared/payswap";

interface AlertStoreSnapshotV1 {
  readonly schemaVersion: 1;
  readonly rules: Record<string, PayswapContractAlertRule>;
  readonly cursors: Record<string, PayswapContractAlertCursor>;
  readonly seenKeys: string[];
  readonly history: PayswapContractAlertNotification[];
}

export interface PayswapContractAlertStoreOptions {
  readonly filePath: string;
  readonly maxHistory?: number;
  readonly maxSeenKeys?: number;
}

function dedupeKeyFor(n: { readonly transactionHash: string; readonly logIndex: number }): string {
  return `${n.transactionHash.toLowerCase()}:${n.logIndex}`;
}

export class PayswapContractAlertStore {
  private readonly filePath: string;
  private readonly maxHistory: number;
  private readonly maxSeenKeys: number;
  private rules: Record<string, PayswapContractAlertRule> = {};
  private cursors: Record<string, PayswapContractAlertCursor> = {};
  private seenKeys: string[] = [];
  private seenSet = new Set<string>();
  private history: PayswapContractAlertNotification[] = [];

  constructor(options: PayswapContractAlertStoreOptions) {
    this.filePath = options.filePath;
    this.maxHistory = options.maxHistory ?? PAYSWAP_CONTRACT_ALERT_MAX_HISTORY;
    this.maxSeenKeys = options.maxSeenKeys ?? PAYSWAP_CONTRACT_ALERT_MAX_SEEN_KEYS;
    this.load();
  }

  public load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AlertStoreSnapshotV1>;
      if (parsed && parsed.schemaVersion === 1) {
        this.rules = parsed.rules && typeof parsed.rules === "object" ? { ...parsed.rules } : {};
        this.cursors =
          parsed.cursors && typeof parsed.cursors === "object" ? { ...parsed.cursors } : {};
        this.seenKeys = Array.isArray(parsed.seenKeys)
          ? parsed.seenKeys.filter((k): k is string => typeof k === "string").slice(-this.maxSeenKeys)
          : [];
        this.seenSet = new Set(this.seenKeys);
        this.history = Array.isArray(parsed.history)
          ? parsed.history.slice(-this.maxHistory)
          : [];
        return;
      }
    } catch {
      // Fresh store if file doesn't exist yet or is unreadable
    }
    this.rules = {};
    this.cursors = {};
    this.seenKeys = [];
    this.seenSet = new Set();
    this.history = [];
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const snapshot: AlertStoreSnapshotV1 = {
      schemaVersion: 1,
      rules: this.rules,
      cursors: this.cursors,
      seenKeys: this.seenKeys,
      history: this.history,
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
  }

  public upsertRule(rule: PayswapContractAlertRule): void {
    this.rules[rule.alertId] = rule;
    this.persist();
  }

  public removeRule(alertId: string): void {
    delete this.rules[alertId];
    delete this.cursors[alertId];
    this.persist();
  }

  public listRules(): readonly PayswapContractAlertRule[] {
    return Object.freeze(Object.values(this.rules));
  }

  public getCursor(alertId: string): PayswapContractAlertCursor | undefined {
    return this.cursors[alertId];
  }

  public updateCursor(alertId: string, cursor: PayswapContractAlertCursor): void {
    this.cursors[alertId] = cursor;
    this.persist();
  }

  public hasSeen(txHash: string, logIndex: number): boolean {
    return this.seenSet.has(dedupeKeyFor({ transactionHash: txHash, logIndex }));
  }

  public recordNotifications(
    incoming: readonly PayswapContractAlertNotification[],
  ): readonly PayswapContractAlertNotification[] {
    const added: PayswapContractAlertNotification[] = [];
    for (const item of incoming) {
      const key = dedupeKeyFor(item);
      if (this.seenSet.has(key)) continue;
      this.seenSet.add(key);
      this.seenKeys.push(key);
      this.history.push(item);
      added.push(item);
    }

    if (this.seenKeys.length > this.maxSeenKeys) {
      const overflow = this.seenKeys.length - this.maxSeenKeys;
      const dropped = this.seenKeys.splice(0, overflow);
      for (const k of dropped) {
        this.seenSet.delete(k);
      }
    }

    if (this.history.length > this.maxHistory) {
      this.history = this.history.slice(-this.maxHistory);
    }

    if (added.length > 0) {
      this.persist();
    }
    return Object.freeze(added);
  }

  public listNotifications(filter?: {
    readonly alertId?: string;
    readonly limit?: number;
  }): readonly PayswapContractAlertNotification[] {
    let items = this.history;
    if (filter?.alertId) {
      items = items.filter((n) => n.alertId === filter.alertId);
    }
    const ordered = [...items].reverse(); // newest first
    const limited = filter?.limit !== undefined ? ordered.slice(0, Math.max(0, filter.limit)) : ordered;
    return Object.freeze(limited);
  }
}
