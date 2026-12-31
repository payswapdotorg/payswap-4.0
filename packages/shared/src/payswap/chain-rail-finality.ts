/**
 * PaySwap P8 — Deterministic finality & reorg policy evaluation for blockchain rails.
 *
 * Maps an observed chain transaction against the binding's finality rule into PaySwap's
 * closed read-back outcome vocabulary ("settled" | "pending" | "failed" | "no-record" | "unknown").
 * Pure & total.
 */

import type { PayswapChainRailFinality } from "./chain-rail-binding.js";
import type { PayswapReadBackOutcome } from "./operation-outcome.js";

export type PayswapChainTxObservationStatus =
  | "not_found"
  | "pending"
  | "included"
  | "reverted"
  | "reorged";

export interface PayswapChainTxObservation {
  readonly txHash: string;
  readonly chainId: string;
  readonly status: PayswapChainTxObservationStatus;
  readonly confirmations: number;
  readonly blockHash?: string;
  readonly settledAt?: string;
}

export interface PayswapChainFinalityVerdict {
  readonly outcome: PayswapReadBackOutcome["kind"];
  readonly confirmations: number;
  readonly minConfirmations: number;
  readonly confirmationsRemaining: number;
  readonly recheckRequired: boolean;
  readonly reason: string;
  readonly settledAt?: string;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export function evaluatePayswapChainFinality(input: {
  readonly observation: PayswapChainTxObservation;
  readonly finality: PayswapChainRailFinality;
  readonly expectedChainId: string;
}): PayswapChainFinalityVerdict {
  const { observation, finality, expectedChainId } = input;
  const minConfirmations = finality.minConfirmations;

  if (observation.chainId !== expectedChainId) {
    return Object.freeze({
      outcome: "unknown",
      confirmations: 0,
      minConfirmations,
      confirmationsRemaining: minConfirmations,
      recheckRequired: false,
      reason: "observed transaction chainId does not match the bound rail chainId",
    });
  }

  if (
    typeof observation.confirmations !== "number" ||
    !Number.isInteger(observation.confirmations) ||
    observation.confirmations < 0
  ) {
    return Object.freeze({
      outcome: "unknown",
      confirmations: 0,
      minConfirmations,
      confirmationsRemaining: minConfirmations,
      recheckRequired: false,
      reason: "observed confirmations count is not a non-negative integer",
    });
  }

  switch (observation.status) {
    case "not_found":
      return Object.freeze({
        outcome: "no-record",
        confirmations: 0,
        minConfirmations,
        confirmationsRemaining: minConfirmations,
        recheckRequired: false,
        reason: "transaction not found on the bound chain",
      });

    case "reverted":
      return Object.freeze({
        outcome: "failed",
        confirmations: observation.confirmations,
        minConfirmations,
        confirmationsRemaining: 0,
        recheckRequired: false,
        reason: "transaction reverted on-chain",
      });

    case "reorged":
      return Object.freeze({
        outcome: "pending",
        confirmations: 0,
        minConfirmations,
        confirmationsRemaining: minConfirmations,
        recheckRequired: true,
        reason: "block reorg observed; reverted to pending for recheck per reorgPolicy",
      });

    case "pending":
      return Object.freeze({
        outcome: "pending",
        confirmations: observation.confirmations,
        minConfirmations,
        confirmationsRemaining: Math.max(0, minConfirmations - observation.confirmations),
        recheckRequired: true,
        reason: "transaction is pending inclusion",
      });

    case "included": {
      if (observation.confirmations < minConfirmations) {
        return Object.freeze({
          outcome: "pending",
          confirmations: observation.confirmations,
          minConfirmations,
          confirmationsRemaining: minConfirmations - observation.confirmations,
          recheckRequired: true,
          reason: `waiting for finality (${observation.confirmations}/${minConfirmations} confirmations)`,
        });
      }
      if (!observation.settledAt || !ISO_UTC.test(observation.settledAt)) {
        return Object.freeze({
          outcome: "unknown",
          confirmations: observation.confirmations,
          minConfirmations,
          confirmationsRemaining: 0,
          recheckRequired: true,
          reason: "transaction reached required confirmations but lacks a valid UTC settledAt timestamp",
        });
      }
      return Object.freeze({
        outcome: "settled",
        confirmations: observation.confirmations,
        minConfirmations,
        confirmationsRemaining: 0,
        recheckRequired: false,
        reason: `finalized with ${observation.confirmations} confirmations`,
        settledAt: observation.settledAt,
      });
    }
  }
}
