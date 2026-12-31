/**
 * PaySwap P8 — Host-derived approval card presentation for blockchain return transfers.
 *
 * Ensures the approval card displays destination address, chain, asset, exact token
 * amount, fee ceiling, and finality rule, and refuses destination overrides when
 * `rail.refund.allowDestinationOverride` is false.
 */

import type { PayswapCardPresentation } from "./approval-card.js";
import type { PayswapChainRailProfile } from "./chain-rail-binding.js";
import { normalizePayswapEvmAddress } from "./chain-rail-identity.js";
import {
  payswapAccountingMinorToTokenBaseUnits,
  payswapTokenBaseUnitsToDecimal,
} from "./chain-rail-money.js";
import { payswapFromMinorUnits } from "./money-units.js";

export interface PayswapChainReturnApprovalInput {
  readonly rail: PayswapChainRailProfile;
  readonly originalPaymentReference: string;
  readonly originalPayerAddress: string;
  readonly destinationAddress: string;
  readonly amountMinor: string;
  readonly accountingCurrency: string;
  readonly purpose: string;
  readonly expiresAt: string;
  readonly feeAssetDecimals?: number;
}

export interface PayswapChainCardDetail {
  readonly label: string;
  readonly value: string;
}

export interface PayswapChainTransferCardSummary {
  readonly chainId: string;
  readonly asset: string;
  readonly assetSymbol: string;
  readonly tokenBaseUnits: string;
  readonly tokenDisplayAmount: string;
  readonly accountingCurrency: string;
  readonly accountingMinor: string;
  readonly accountingDisplayAmount: string;
  readonly destinationAddress: string;
  readonly feeAsset: string;
  readonly maxFeeBaseUnits: string;
  readonly feeCeilingDisplay: string;
  readonly minConfirmations: number;
  readonly details: readonly PayswapChainCardDetail[];
}

export type PayswapChainReturnApprovalRefusalCode =
  | "currency_mismatch"
  | "invalid_address"
  | "destination_override_forbidden"
  | "amount_conversion_failed"
  | "fee_ceiling_invalid";

export type PayswapChainReturnApprovalResult =
  | {
      readonly kind: "ready";
      readonly presentation: PayswapCardPresentation;
      readonly summary: PayswapChainTransferCardSummary;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapChainReturnApprovalRefusalCode;
      readonly message: string;
    };

export function buildPayswapChainReturnApprovalPresentation(
  input: PayswapChainReturnApprovalInput,
): PayswapChainReturnApprovalResult {
  const { rail } = input;
  if (input.accountingCurrency !== rail.accountingCurrency) {
    return {
      kind: "refused",
      code: "currency_mismatch",
      message: `return transfer currency ${input.accountingCurrency} does not match rail accounting currency ${rail.accountingCurrency}`,
    };
  }
  const origAddr = normalizePayswapEvmAddress(input.originalPayerAddress);
  const destAddr = normalizePayswapEvmAddress(input.destinationAddress);
  if (origAddr === null || destAddr === null) {
    return {
      kind: "refused",
      code: "invalid_address",
      message: "original payer and destination must be valid EVM addresses",
    };
  }
  if (!rail.refund.allowDestinationOverride && destAddr !== origAddr) {
    return {
      kind: "refused",
      code: "destination_override_forbidden",
      message: "return transfer destination must match the original payer address",
    };
  }

  const accountingDisplay = payswapFromMinorUnits(input.amountMinor, input.accountingCurrency);
  const tokenBase = payswapAccountingMinorToTokenBaseUnits(
    input.amountMinor,
    input.accountingCurrency,
    rail.assetDecimals,
  );
  if (!accountingDisplay.ok || !tokenBase.ok) {
    return {
      kind: "refused",
      code: "amount_conversion_failed",
      message: "could not convert return amount into exact token base units",
    };
  }
  const tokenDisplay = payswapTokenBaseUnitsToDecimal(tokenBase.value, rail.assetDecimals);
  if (!tokenDisplay.ok) {
    return {
      kind: "refused",
      code: "amount_conversion_failed",
      message: "could not format token amount",
    };
  }

  const feeDecimals = input.feeAssetDecimals ?? (rail.refund.feeAsset === "ETH" ? 18 : rail.assetDecimals);
  const feeDisplay = payswapTokenBaseUnitsToDecimal(rail.refund.maxFeeBaseUnits, feeDecimals);
  if (!feeDisplay.ok) {
    return {
      kind: "refused",
      code: "fee_ceiling_invalid",
      message: "could not format fee ceiling",
    };
  }

  const feeCeilingDisplay = `<= ${feeDisplay.value} ${rail.refund.feeAsset}`;
  const details: readonly PayswapChainCardDetail[] = Object.freeze([
    Object.freeze({ label: "Chain", value: rail.chainId }),
    Object.freeze({ label: "Asset", value: `${rail.assetSymbol} (${rail.asset})` }),
    Object.freeze({ label: "Amount", value: `${tokenDisplay.value} ${rail.assetSymbol} (${input.accountingCurrency} ${accountingDisplay.value})` }),
    Object.freeze({ label: "Destination", value: destAddr }),
    Object.freeze({ label: "Fee ceiling", value: feeCeilingDisplay }),
    Object.freeze({ label: "Finality", value: `${rail.finality.minConfirmations} confirmations` }),
    Object.freeze({ label: "Purpose", value: input.purpose }),
    Object.freeze({ label: "Expires", value: input.expiresAt }),
  ]);

  const summary: PayswapChainTransferCardSummary = Object.freeze({
    chainId: rail.chainId,
    asset: rail.asset,
    assetSymbol: rail.assetSymbol,
    tokenBaseUnits: tokenBase.value,
    tokenDisplayAmount: `${tokenDisplay.value} ${rail.assetSymbol}`,
    accountingCurrency: input.accountingCurrency,
    accountingMinor: input.amountMinor,
    accountingDisplayAmount: `${input.accountingCurrency} ${accountingDisplay.value}`,
    destinationAddress: destAddr,
    feeAsset: rail.refund.feeAsset,
    maxFeeBaseUnits: rail.refund.maxFeeBaseUnits,
    feeCeilingDisplay,
    minConfirmations: rail.finality.minConfirmations,
    details,
  });

  const presentation: PayswapCardPresentation = Object.freeze({
    provider: `${rail.assetSymbol} on ${rail.chainId}`,
    account: destAddr,
    purpose: `${input.purpose} (${summary.tokenDisplayAmount}, fee ${feeCeilingDisplay}, ${rail.finality.minConfirmations} confirmations)`,
    environment: "test",
    original: input.originalPaymentReference,
    action: "refund",
  });

  return { kind: "ready", presentation, summary };
}
