/**
 * PaySwap P8 — Background on-chain alert poller (read-only eth_getLogs).
 *
 * Guarantees:
 * - Signed-binding enforcement: every rule's topic0 must be allowlisted in
 *   `binding.contract.contracts[i].alertEventTopics`; tampered bindings and
 *   unsigned events are refused before any RPC call.
 * - Egress hardening: only reviewed HTTPS RPC hosts from `binding.rail.infrastructure`
 *   resolving to public IPs are permitted.
 * - Bounded block ranges: never issues unbounded `eth_getLogs` calls.
 * - Confirmation depth & reorg handling: advances cursor only up to
 *   `latestBlock - confirmationDepth`; verifies `lastFinalizedBlockHash` and
 *   rewinds + re-scans on reorg without duplicating unchanged notifications.
 * - Rate limiting & exponential backoff: prevents retry storms.
 * - Read-only: no raw calldata, no signing, no transactions, no model calls.
 */

import type { Abi, Hex } from "viem";
import {
  checkContractAlertAllowed,
  decodeAndFormatContractAlertLog,
  encodeAlertEventTopics,
  PAYSWAP_CONTRACT_ALERT_DEFAULT_CONFIRMATION_DEPTH,
  PAYSWAP_CONTRACT_ALERT_DEFAULT_MAX_BLOCK_RANGE,
  type PayswapAdapterBindingV2,
  type PayswapContractAlertNotification,
  type PayswapContractAlertRawLog,
  type PayswapContractAlertRule,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";
import type { PayswapContractAlertStore } from "./alertStore.js";
import {
  checkReviewedRpcEgressUrl,
  createGuardedJsonRpcClient,
  type RpcDnsLookupFn,
} from "./rpcEgressGuard.js";

export interface PayswapContractAlertPollerOptions {
  readonly store: PayswapContractAlertStore;
  /** Restrict this poller to a subset of the shared store's rules (one provider and network). */
  readonly ruleFilter?: (rule: PayswapContractAlertRule) => boolean;
  readonly rpcUrl: string;
  readonly abi: Abi;
  readonly binding?: PayswapAdapterBindingV2;
  readonly bindingBytes?: string | Uint8Array;
  readonly expectedBindingDigest?: string;
  readonly allowedHosts?: readonly string[];
  readonly dnsLookup?: RpcDnsLookupFn;
  readonly rpcClient?: PayswapContractRpcClient;
  readonly confirmationDepth?: number;
  readonly maxBlockRange?: number;
  readonly maxChunksPerTick?: number;
  readonly initialLookbackBlocks?: number;
  readonly minRequestIntervalMs?: number;
  /** Wait out the short minimum interval between requests instead of ending the poll early. */
  readonly waitForMinRequestInterval?: boolean;
  readonly maxRequestsPerMinute?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly pollIntervalMs?: number;
  readonly explorerBaseUrl?: string;
  readonly now?: () => number;
  readonly onNotifications?: (notifications: readonly PayswapContractAlertNotification[]) => void;
}

export interface PayswapContractAlertPollSummary {
  readonly kind: "ok" | "backoff" | "rate_limited" | "refused" | "error";
  readonly notifications: readonly PayswapContractAlertNotification[];
  readonly reorgDetected: boolean;
  readonly chunksScanned: number;
  readonly latestBlock?: number;
  readonly safeHead?: number;
  readonly refusedRules?: readonly { readonly alertId: string; readonly code: string; readonly message: string }[];
  readonly retryAfterMs?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

function toHexBlockTag(blockNumber: number): Hex {
  return `0x${Math.max(0, Math.floor(blockNumber)).toString(16)}` as Hex;
}

function parseHexBlockNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 16);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export class PayswapContractAlertPoller {
  private readonly store: PayswapContractAlertStore;
  private readonly ruleFilter?: (rule: PayswapContractAlertRule) => boolean;
  private readonly rpcUrl: string;
  private readonly abi: Abi;
  private readonly binding?: PayswapAdapterBindingV2;
  private readonly bindingBytes?: string | Uint8Array;
  private readonly expectedBindingDigest?: string;
  private readonly allowedHostsOverride?: readonly string[];
  private readonly dnsLookup?: RpcDnsLookupFn;
  private readonly injectedRpcClient?: PayswapContractRpcClient;
  private readonly confirmationDepth: number;
  private readonly maxBlockRange: number;
  private readonly maxChunksPerTick: number;
  private readonly initialLookbackBlocks: number;
  private readonly minRequestIntervalMs: number;
  private readonly waitForMinRequestInterval: boolean;
  private readonly maxRequestsPerMinute: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pollIntervalMs: number;
  private readonly explorerBaseUrl?: string;
  private readonly now: () => number;
  private readonly onNotifications?: (notifications: readonly PayswapContractAlertNotification[]) => void;

  private consecutiveErrors = 0;
  private nextAllowedPollAtMs = 0;
  private lastRequestAtMs = 0;
  private requestTimestampsMs: number[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(options: PayswapContractAlertPollerOptions) {
    this.store = options.store;
    if (options.ruleFilter) this.ruleFilter = options.ruleFilter;
    this.rpcUrl = options.rpcUrl;
    this.abi = options.abi;
    this.binding = options.binding;
    this.bindingBytes = options.bindingBytes;
    this.expectedBindingDigest = options.expectedBindingDigest;
    this.allowedHostsOverride = options.allowedHosts;
    this.dnsLookup = options.dnsLookup;
    this.injectedRpcClient = options.rpcClient;
    this.confirmationDepth = Math.max(
      0,
      options.confirmationDepth ?? PAYSWAP_CONTRACT_ALERT_DEFAULT_CONFIRMATION_DEPTH,
    );
    this.maxBlockRange = Math.max(
      1,
      Math.min(2000, options.maxBlockRange ?? PAYSWAP_CONTRACT_ALERT_DEFAULT_MAX_BLOCK_RANGE),
    );
    this.maxChunksPerTick = Math.max(1, Math.min(20, options.maxChunksPerTick ?? 4));
    this.initialLookbackBlocks = Math.max(0, Math.min(this.maxBlockRange, options.initialLookbackBlocks ?? 50));
    this.minRequestIntervalMs = Math.max(0, options.minRequestIntervalMs ?? 100);
    this.waitForMinRequestInterval = options.waitForMinRequestInterval ?? false;
    this.maxRequestsPerMinute = Math.max(1, options.maxRequestsPerMinute ?? 60);
    this.baseBackoffMs = Math.max(100, options.baseBackoffMs ?? 1_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
    this.pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? 15_000);
    this.explorerBaseUrl = options.explorerBaseUrl;
    this.now = options.now ?? (() => Date.now());
    this.onNotifications = options.onNotifications;
  }

  public getBackoffState(): { readonly consecutiveErrors: number; readonly nextAllowedPollAtMs: number } {
    return Object.freeze({
      consecutiveErrors: this.consecutiveErrors,
      nextAllowedPollAtMs: this.nextAllowedPollAtMs,
    });
  }

  private checkRateLimit(): { allowed: true } | { allowed: false; retryAfterMs: number } {
    const t = this.now();
    this.requestTimestampsMs = this.requestTimestampsMs.filter((ts) => t - ts < 60_000);
    if (this.requestTimestampsMs.length >= this.maxRequestsPerMinute) {
      const oldest = this.requestTimestampsMs[0] ?? t;
      return { allowed: false, retryAfterMs: Math.max(1, 60_000 - (t - oldest)) };
    }
    if (this.lastRequestAtMs > 0 && t - this.lastRequestAtMs < this.minRequestIntervalMs) {
      return { allowed: false, retryAfterMs: this.minRequestIntervalMs - (t - this.lastRequestAtMs) };
    }
    this.lastRequestAtMs = t;
    this.requestTimestampsMs.push(t);
    return { allowed: true };
  }

  private async guardedRpcCall(
    rpcClient: PayswapContractRpcClient,
    method: string,
    params: readonly unknown[],
  ): Promise<{ ok: true; value: unknown } | { ok: false; rateLimited: true; retryAfterMs: number }> {
    let limit = this.checkRateLimit();
    if (
      !limit.allowed &&
      this.waitForMinRequestInterval &&
      this.requestTimestampsMs.length < this.maxRequestsPerMinute &&
      limit.retryAfterMs <= this.minRequestIntervalMs
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, limit.allowed ? 0 : limit.retryAfterMs));
      limit = this.checkRateLimit();
    }
    if (!limit.allowed) {
      return { ok: false, rateLimited: true, retryAfterMs: limit.retryAfterMs };
    }
    const value = await rpcClient.call(method, params);
    return { ok: true, value };
  }

  private recordFailure(): number {
    this.consecutiveErrors += 1;
    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * Math.pow(2, this.consecutiveErrors - 1),
    );
    this.nextAllowedPollAtMs = this.now() + delay;
    return delay;
  }

  private recordSuccess(): void {
    this.consecutiveErrors = 0;
    this.nextAllowedPollAtMs = 0;
  }

  public async pollOnce(): Promise<PayswapContractAlertPollSummary> {
    const t = this.now();
    if (this.nextAllowedPollAtMs > t) {
      return Object.freeze({
        kind: "backoff" as const,
        notifications: Object.freeze([]),
        reorgDetected: false,
        chunksScanned: 0,
        retryAfterMs: this.nextAllowedPollAtMs - t,
      });
    }

    const enabledRules = this.store.listRules().filter((r) => r.enabled && (!this.ruleFilter || this.ruleFilter(r)));
    if (enabledRules.length === 0) {
      return Object.freeze({
        kind: "ok" as const,
        notifications: Object.freeze([]),
        reorgDetected: false,
        chunksScanned: 0,
      });
    }

    // 1. Validate every enabled rule against the signed binding BEFORE any network call.
    const allowedRules: PayswapContractAlertRule[] = [];
    const refusedRules: { alertId: string; code: string; message: string }[] = [];
    let reviewedHosts: readonly string[] | undefined = this.allowedHostsOverride;

    for (const rule of enabledRules) {
      const policy = checkContractAlertAllowed({
        binding: this.binding,
        bindingBytes: this.bindingBytes,
        expectedBindingDigest: this.expectedBindingDigest,
        contractAddress: rule.contractAddress,
        topic0: rule.topic0,
      });
      if (policy.kind === "refused") {
        refusedRules.push({ alertId: rule.alertId, code: policy.code, message: policy.message });
      } else {
        allowedRules.push(rule);
        if (!reviewedHosts) {
          reviewedHosts = policy.allowedRpcHosts;
        }
      }
    }

    if (allowedRules.length === 0) {
      return Object.freeze({
        kind: "refused" as const,
        notifications: Object.freeze([]),
        reorgDetected: false,
        chunksScanned: 0,
        refusedRules: Object.freeze(refusedRules),
        errorCode: refusedRules[0]?.code ?? "alert_event_not_allowed",
        errorMessage: refusedRules[0]?.message ?? "No alert rules permitted by signed binding",
      });
    }

    // 2. Verify RPC egress policy (HTTPS, reviewed host, public DNS/IPv6 check).
    const allowedHosts = reviewedHosts ?? [];
    const egress = await checkReviewedRpcEgressUrl({
      rpcUrl: this.rpcUrl,
      allowedHosts,
      dnsLookup: this.dnsLookup,
    });
    if (egress.kind === "blocked") {
      return Object.freeze({
        kind: "refused" as const,
        notifications: Object.freeze([]),
        reorgDetected: false,
        chunksScanned: 0,
        errorCode: egress.code,
        errorMessage: egress.message,
      });
    }

    const rpcClient =
      this.injectedRpcClient ??
      createGuardedJsonRpcClient({
        rpcUrl: this.rpcUrl,
        allowedHosts,
        dnsLookup: this.dnsLookup,
      });

    // 3. Fetch latest block number and compute confirmation-safe head.
    let latestBlock: number;
    try {
      const tipRes = await this.guardedRpcCall(rpcClient, "eth_blockNumber", []);
      if (!tipRes.ok) {
        return Object.freeze({
          kind: "rate_limited" as const,
          notifications: Object.freeze([]),
          reorgDetected: false,
          chunksScanned: 0,
          retryAfterMs: tipRes.retryAfterMs,
        });
      }
      const parsedTip = parseHexBlockNumber(tipRes.value);
      if (parsedTip === null) {
        throw new Error("eth_blockNumber returned invalid hex block number");
      }
      latestBlock = parsedTip;
    } catch (err) {
      const retryAfterMs = this.recordFailure();
      return Object.freeze({
        kind: "error" as const,
        notifications: Object.freeze([]),
        reorgDetected: false,
        chunksScanned: 0,
        retryAfterMs,
        errorCode: "rpc_failed",
        errorMessage: err instanceof Error ? err.message : "eth_blockNumber failed",
      });
    }

    const safeHead = Math.max(0, latestBlock - this.confirmationDepth);
    const allNewNotifications: PayswapContractAlertNotification[] = [];
    let reorgDetected = false;
    let chunksScanned = 0;

    // 4. Poll each allowed rule with bounded block ranges, reorg check, and durable cursor.
    for (const rule of allowedRules) {
      const encoded = encodeAlertEventTopics({
        abi: this.abi,
        eventName: rule.eventName,
        addressFilters: rule.addressFilters,
      });
      if (encoded.kind === "refused") {
        refusedRules.push({ alertId: rule.alertId, code: encoded.code, message: encoded.message });
        continue;
      }

      const cursor = this.store.getCursor(rule.alertId);
      let nextFromBlock: number;

      if (cursor) {
        // Reorg detection: verify stored block hash at lastFinalizedBlock
        if (cursor.lastFinalizedBlockHash) {
          try {
            const blkRes = await this.guardedRpcCall(rpcClient, "eth_getBlockByNumber", [
              toHexBlockTag(cursor.lastFinalizedBlock),
              false,
            ]);
            if (!blkRes.ok) {
              return Object.freeze({
                kind: "rate_limited" as const,
                notifications: Object.freeze(allNewNotifications),
                reorgDetected,
                chunksScanned,
                latestBlock,
                safeHead,
                retryAfterMs: blkRes.retryAfterMs,
              });
            }
            const blockObj = blkRes.value as { hash?: string } | null;
            const currentHash = blockObj?.hash?.toLowerCase();
            if (currentHash && currentHash !== cursor.lastFinalizedBlockHash.toLowerCase()) {
              reorgDetected = true;
              const rewind = Math.max(1, this.confirmationDepth * 2);
              nextFromBlock = Math.max(0, cursor.lastFinalizedBlock - rewind);
            } else {
              nextFromBlock = cursor.lastFinalizedBlock + 1;
            }
          } catch (err) {
            const retryAfterMs = this.recordFailure();
            return Object.freeze({
              kind: "error" as const,
              notifications: Object.freeze(allNewNotifications),
              reorgDetected,
              chunksScanned,
              latestBlock,
              safeHead,
              retryAfterMs,
              errorCode: "rpc_failed",
              errorMessage: err instanceof Error ? err.message : "eth_getBlockByNumber failed",
            });
          }
        } else {
          nextFromBlock = cursor.lastFinalizedBlock + 1;
        }
      } else {
        nextFromBlock = Math.max(0, safeHead - this.initialLookbackBlocks);
      }

      let chunksForRule = 0;
      while (nextFromBlock <= safeHead && chunksForRule < this.maxChunksPerTick) {
        const chunkToBlock = Math.min(safeHead, nextFromBlock + this.maxBlockRange - 1);
        try {
          const logsRes = await this.guardedRpcCall(rpcClient, "eth_getLogs", [
            {
              address: rule.contractAddress,
              fromBlock: toHexBlockTag(nextFromBlock),
              toBlock: toHexBlockTag(chunkToBlock),
              topics: encoded.topics,
            },
          ]);
          if (!logsRes.ok) {
            return Object.freeze({
              kind: "rate_limited" as const,
              notifications: Object.freeze(allNewNotifications),
              reorgDetected,
              chunksScanned,
              latestBlock,
              safeHead,
              retryAfterMs: logsRes.retryAfterMs,
            });
          }
          const rawLogs = Array.isArray(logsRes.value)
            ? (logsRes.value as PayswapContractAlertRawLog[])
            : [];

          const decodedBatch: PayswapContractAlertNotification[] = [];
          for (const rawLog of rawLogs) {
            if (rawLog.removed === true) continue;
            const decoded = decodeAndFormatContractAlertLog({
              abi: this.abi,
              log: rawLog,
              alertId: rule.alertId,
              providerId: rule.providerId,
              chainId: rule.chainId,
              tokenMeta: rule.tokenMeta,
              addressFilters: rule.addressFilters,
              explorerBaseUrl: this.explorerBaseUrl,
              confirmations: Math.max(0, latestBlock - chunkToBlock + 1),
              timestampMs: this.now(),
            });
            if (decoded.kind === "decoded") {
              decodedBatch.push(decoded.notification);
            }
          }

          const added = this.store.recordNotifications(decodedBatch);
          allNewNotifications.push(...added);

          // Fetch chunkToBlock hash to anchor reorg detection on next tick
          let anchorHash: string | undefined;
          const anchorRes = await this.guardedRpcCall(rpcClient, "eth_getBlockByNumber", [
            toHexBlockTag(chunkToBlock),
            false,
          ]);
          if (anchorRes.ok && anchorRes.value && typeof anchorRes.value === "object") {
            const h = (anchorRes.value as { hash?: unknown }).hash;
            if (typeof h === "string") anchorHash = h.toLowerCase();
          }

          this.store.updateCursor(rule.alertId, {
            lastFinalizedBlock: chunkToBlock,
            ...(anchorHash ? { lastFinalizedBlockHash: anchorHash } : {}),
            lastPolledAtMs: this.now(),
          });

          chunksForRule += 1;
          chunksScanned += 1;
          nextFromBlock = chunkToBlock + 1;
        } catch (err) {
          const retryAfterMs = this.recordFailure();
          return Object.freeze({
            kind: "error" as const,
            notifications: Object.freeze(allNewNotifications),
            reorgDetected,
            chunksScanned,
            latestBlock,
            safeHead,
            retryAfterMs,
            errorCode: "rpc_failed",
            errorMessage: err instanceof Error ? err.message : "eth_getLogs failed",
          });
        }
      }
    }

    this.recordSuccess();
    if (allNewNotifications.length > 0 && this.onNotifications) {
      this.onNotifications(Object.freeze(allNewNotifications));
    }

    return Object.freeze({
      kind: "ok" as const,
      notifications: Object.freeze(allNewNotifications),
      reorgDetected,
      chunksScanned,
      latestBlock,
      safeHead,
      ...(refusedRules.length > 0 ? { refusedRules: Object.freeze(refusedRules) } : {}),
    });
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      void this.pollOnce().finally(() => {
        this.polling = false;
      });
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
