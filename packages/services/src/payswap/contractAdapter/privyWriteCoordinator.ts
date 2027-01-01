/**
 * PaySwap P8 — PaySwap-side Privy write safety coordinator.
 *
 * Enforces PaySwap's own safety guarantees regardless of Privy's policy engine:
 * 1. Live sending stays behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1 (off by default).
 * 2. Base Sepolia (eip155:84532 / chain 84532) ONLY.
 * 3. No write goes out without an explicit merchant approval proof whose digest matches
 *    the host-encoded call from `prepareContractWriteFromSignedBinding`.
 * 4. Writes are serialized strictly ONE AT A TIME per wallet (preventing concurrent
 *    requests from slipping past Privy's non-strict cumulative limits).
 * 5. PaySwap's own durable daily spend ledger is reserved BEFORE calling Privy and
 *    finalized fail-closed (committed on broadcast or uncertain status; failed only on
 *    definitive pre-broadcast rejection).
 */

import { createHash } from "node:crypto";
import {
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_CHAIN_ID_NUM,
  PAYSWAP_PRIVY_LIVE_WRITES_ENV,
  type PayswapHostEncodedCall,
  type PayswapPrivyErrorCode,
} from "@zcode/shared/payswap";
import type { PayswapContractDailySpendLedger } from "./writeExecutor.js";
import type { PrivyRestClient, PrivySendTransactionResult } from "./privyRestClient.js";

export interface PayswapPrivyApprovalProof {
  readonly approved: boolean;
  readonly approvalId: string;
  readonly callDigest: string;
  readonly approvedAt: string;
}

/**
 * Deterministic SHA-256 digest binding a merchant's explicit approval decision to the
 * exact host-encoded contract call (chain, target contract, selector, calldata, value).
 */
export function computePrivyWriteCallDigest(call: {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly selector: string;
  readonly calldata: string;
  readonly valueBaseUnits: string;
}): string {
  const payload = JSON.stringify({
    chainId: call.chainId,
    contractAddress: call.contractAddress.toLowerCase(),
    selector: call.selector.toLowerCase(),
    calldata: call.calldata.toLowerCase(),
    valueBaseUnits: call.valueBaseUnits,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface ExecuteApprovedPrivyWriteInput {
  readonly walletId: string;
  readonly providerId: string;
  readonly chainId: string;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly amountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
  readonly idempotencyKey: string;
  readonly approval?: PayswapPrivyApprovalProof | null;
  readonly nowIso?: string;
}

export type ExecuteApprovedPrivyWriteResult =
  | {
      readonly kind: "sent";
      readonly tx: Extract<PrivySendTransactionResult, { readonly ok: true }>;
      readonly cumulativeDailySpentBaseUnits: string;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapPrivyErrorCode;
      readonly message: string;
      readonly mayHaveSubmitted?: boolean;
    };

export interface PrivyWriteCoordinator {
  executeApprovedWrite(
    input: ExecuteApprovedPrivyWriteInput,
  ): Promise<ExecuteApprovedPrivyWriteResult>;
}

/**
 * Creates a per-wallet serialized, daily-capped, approval-gated write coordinator.
 */
export function createPrivyWriteCoordinator(options: {
  readonly privyClient: Pick<PrivyRestClient, "sendEthTransaction">;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly nowIso?: () => string;
}): PrivyWriteCoordinator {
  const isLiveWritesEnabled =
    options.isLiveWritesEnabled ??
    (() => process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1");
  const getNowIso = options.nowIso ?? (() => new Date().toISOString());

  // Per-wallet promise tail queue: guarantees strictly one write in flight per walletId.
  const walletLocks = new Map<string, Promise<void>>();

  async function withWalletLock<T>(walletId: string, fn: () => Promise<T>): Promise<T> {
    const previous = walletLocks.get(walletId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    walletLocks.set(walletId, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (walletLocks.get(walletId) === tail) {
        walletLocks.delete(walletId);
      }
    }
  }

  return {
    async executeApprovedWrite(
      input: ExecuteApprovedPrivyWriteInput,
    ): Promise<ExecuteApprovedPrivyWriteResult> {
      // Gate 1: Live sending flag (off by default).
      if (!isLiveWritesEnabled()) {
        return {
          kind: "refused",
          code: "live_writes_disabled",
          message: `Live Privy wallet sending is disabled by default. Set ${PAYSWAP_PRIVY_LIVE_WRITES_ENV}=1 to enable testnet writes.`,
        };
      }

      // Gate 2: Base Sepolia only.
      if (input.chainId !== PAYSWAP_PRIVY_CHAIN_ID) {
        return {
          kind: "refused",
          code: "unsupported_chain",
          message: `Privy writes are restricted to Base Sepolia (${PAYSWAP_PRIVY_CHAIN_ID}); got ${input.chainId}.`,
        };
      }

      // Gate 3: Explicit merchant approval proof bound to the exact encoded call.
      if (!input.approval || input.approval.approved !== true || !input.approval.approvalId.trim()) {
        return {
          kind: "refused",
          code: "approval_required",
          message: "Explicit merchant approval is required before sending any contract write.",
        };
      }
      const expectedDigest = computePrivyWriteCallDigest({
        chainId: input.chainId,
        contractAddress: input.encodedCall.contractAddress,
        selector: input.encodedCall.selector,
        calldata: input.encodedCall.calldata,
        valueBaseUnits: input.encodedCall.valueBaseUnits,
      });
      if (input.approval.callDigest !== expectedDigest) {
        return {
          kind: "refused",
          code: "approval_mismatch",
          message: "Approval digest does not match the prepared contract call.",
        };
      }

      // Gate 4 & 5: Serialize one-at-a-time per wallet + reserve durable daily cap BEFORE calling Privy.
      return withWalletLock(input.walletId, async () => {
        const recordedAt = input.nowIso ?? getNowIso();
        const utcDate = recordedAt.slice(0, 10);

        const reservation = options.dailySpendLedger.reserveSpend({
          idempotencyKey: input.idempotencyKey,
          providerId: input.providerId,
          chainId: input.chainId,
          contractAddress: input.encodedCall.contractAddress,
          selector: input.encodedCall.selector,
          utcDate,
          amountBaseUnits: input.amountBaseUnits,
          dailyMaxAmountBaseUnits: input.dailyMaxAmountBaseUnits,
          recordedAt,
        });

        if (reservation.kind === "refused") {
          return {
            kind: "refused",
            code: reservation.code,
            message: reservation.message,
          };
        }

        const valueHex =
          BigInt(input.encodedCall.valueBaseUnits) > 0n
            ? "0x" + BigInt(input.encodedCall.valueBaseUnits).toString(16)
            : undefined;

        const sendResult = await options.privyClient.sendEthTransaction({
          walletId: input.walletId,
          chainId: PAYSWAP_PRIVY_CHAIN_ID_NUM,
          to: input.encodedCall.contractAddress,
          data: input.encodedCall.calldata,
          ...(valueHex !== undefined ? { value: valueHex } : {}),
          idempotencyKey: input.idempotencyKey,
        });

        if (sendResult.ok) {
          options.dailySpendLedger.finalizeSpend(input.idempotencyKey, "committed");
          return {
            kind: "sent",
            tx: sendResult,
            cumulativeDailySpentBaseUnits: reservation.cumulativeSpentBaseUnits,
          };
        }

        // Fail-closed: if the tx may have been submitted (e.g. tx_status_unknown), keep it
        // committed in the daily ledger so the cap cannot be bypassed on ambiguity.
        options.dailySpendLedger.finalizeSpend(
          input.idempotencyKey,
          sendResult.mayHaveSubmitted ? "committed" : "failed",
        );

        return {
          kind: "refused",
          code: sendResult.code,
          message: sendResult.message,
          mayHaveSubmitted: sendResult.mayHaveSubmitted,
        };
      });
    },
  };
}
