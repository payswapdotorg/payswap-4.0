/**
 * PaySwap P8 — Offline-testable custodial transport for Base Sepolia USDC
 * (`example-chain.base-sepolia-usdc`).
 *
 * All chain RPC and custodial provider HTTP calls are injected via `deps` so the full
 * collection -> finality lookup -> approved return transfer -> restart persistence flow
 * runs deterministically offline with zero live network calls and zero private keys.
 */

import {
  evaluatePayswapChainFinality,
  normalizePayswapEvmAddress,
  payswapAccountingMinorToTokenBaseUnits,
  payswapTokenBaseUnitsToAccountingMinor,
  type PayswapAdapterBindingV2,
  type PayswapChainFinalityVerdict,
  type PayswapChainTxObservation,
  type PayswapReadBackOutcome,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT,
} from "../../chainRailCatalogue.js";
import {
  verifyPayswapChainMerchantBinding,
  type PayswapChainMerchantIdentity,
} from "../../chainRailIdentity.js";
import type { PayswapChainReturnLedger } from "../../chainRailRefundLedger.js";

export interface BaseSepoliaCustodyApiPort {
  createDepositAddress(input: {
    readonly chainId: string;
    readonly asset: string;
    readonly paymentReference: string;
    readonly amountBaseUnits: string;
    readonly expiresAt: string;
  }): Promise<{ readonly depositAddress: string; readonly hostedCheckoutUrl: string }>;
  submitTokenTransfer(input: {
    readonly chainId: string;
    readonly asset: string;
    readonly destinationAddress: string;
    readonly amountBaseUnits: string;
    readonly maxFeeBaseUnits: string;
    readonly idempotencyKey: string;
  }): Promise<{
    readonly transferId: string;
    readonly txHash: string;
    readonly status: "settled" | "pending" | "failed";
    readonly settledAt?: string;
  }>;
}

export interface BaseSepoliaRpcPort {
  getPaymentObservation(paymentReference: string): Promise<{
    readonly observation: PayswapChainTxObservation;
    readonly tokenBaseUnits?: string;
    readonly payerAddress?: string;
  }>;
}

export interface BaseSepoliaUsdcTransportDeps {
  readonly custodyApi: BaseSepoliaCustodyApiPort;
  readonly rpcClient: BaseSepoliaRpcPort;
  readonly returnLedger: PayswapChainReturnLedger;
  readonly binding?: PayswapAdapterBindingV2;
}

export interface BaseSepoliaPaymentRequestResult {
  readonly reference: string;
  readonly status: "pending";
  readonly checkoutActionUrl: string;
  readonly expiresAt: string;
  readonly depositAddress: string;
  readonly eip681Uri: string;
  readonly tokenBaseUnits: string;
}

export interface BaseSepoliaPaymentLookupResult {
  readonly reference: string;
  readonly status: PayswapReadBackOutcome["kind"];
  readonly amountMinor?: string;
  readonly currency?: string;
  readonly settledAt?: string;
  readonly finality: PayswapChainFinalityVerdict;
}

export type BaseSepoliaReturnTransferResult =
  | {
      readonly kind: "submitted";
      readonly reference: string;
      readonly status: "settled" | "pending" | "failed";
      readonly amountMinor: string;
      readonly currency: string;
      readonly settledAt?: string;
      readonly txHash: string;
      readonly tokenBaseUnits: string;
    }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly message: string;
    };

export function createBaseSepoliaUsdcTransport(deps: BaseSepoliaUsdcTransportDeps) {
  const binding = deps.binding ?? PAYSWAP_BASE_SEPOLIA_USDC_BINDING;
  const { rail } = binding;
  const chainNumericId = rail.chainId.split(":")[1] ?? "84532";

  return {
    async createPaymentRequest(input: {
      readonly paymentReference: string;
      readonly amountMinor: string;
      readonly currency: string;
      readonly nowMs: number;
    }): Promise<BaseSepoliaPaymentRequestResult> {
      if (input.currency !== rail.accountingCurrency) {
        throw new Error(`unsupported accounting currency ${input.currency}; expected ${rail.accountingCurrency}`);
      }
      const converted = payswapAccountingMinorToTokenBaseUnits(
        input.amountMinor,
        input.currency,
        rail.assetDecimals,
      );
      if (!converted.ok) {
        throw new Error(`amount conversion failed: ${converted.code}`);
      }
      const expiresAt = new Date(input.nowMs + rail.collection.expiresAfterSeconds * 1000).toISOString();
      const created = await deps.custodyApi.createDepositAddress({
        chainId: rail.chainId,
        asset: rail.asset,
        paymentReference: input.paymentReference,
        amountBaseUnits: converted.value,
        expiresAt,
      });
      const depositAddress = normalizePayswapEvmAddress(created.depositAddress);
      if (depositAddress === null) {
        throw new Error("custody API returned an invalid EVM deposit address");
      }
      const eip681Uri = `ethereum:${PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT}@${chainNumericId}/transfer?address=${depositAddress}&uint256=${converted.value}`;
      return {
        reference: input.paymentReference,
        status: "pending",
        checkoutActionUrl: created.hostedCheckoutUrl,
        expiresAt,
        depositAddress,
        eip681Uri,
        tokenBaseUnits: converted.value,
      };
    },

    async lookupPayment(paymentReference: string): Promise<BaseSepoliaPaymentLookupResult> {
      const observed = await deps.rpcClient.getPaymentObservation(paymentReference);
      const finality = evaluatePayswapChainFinality({
        observation: observed.observation,
        finality: rail.finality,
        expectedChainId: rail.chainId,
      });

      let amountMinor: string | undefined;
      let currency: string | undefined;
      if (observed.tokenBaseUnits !== undefined) {
        const minor = payswapTokenBaseUnitsToAccountingMinor(
          observed.tokenBaseUnits,
          rail.accountingCurrency,
          rail.assetDecimals,
        );
        if (!minor.ok) {
          return {
            reference: paymentReference,
            status: "unknown",
            finality: Object.freeze({
              ...finality,
              outcome: "unknown",
              reason: `token amount not exact in accounting minor units: ${minor.code}`,
            }),
          };
        }
        amountMinor = minor.value;
        currency = rail.accountingCurrency;
      }

      if (
        finality.outcome === "settled" &&
        amountMinor !== undefined &&
        currency !== undefined &&
        observed.tokenBaseUnits !== undefined &&
        observed.payerAddress !== undefined &&
        finality.settledAt !== undefined
      ) {
        deps.returnLedger.recordSettledCollection({
          paymentReference,
          providerId: binding.providerId,
          chainId: rail.chainId,
          asset: rail.asset,
          payerAddress: observed.payerAddress,
          accountingCurrency: currency,
          grossAmountMinor: amountMinor,
          grossTokenBaseUnits: observed.tokenBaseUnits,
          txHash: observed.observation.txHash,
          settledAt: finality.settledAt,
        });
      }

      return {
        reference: paymentReference,
        status: finality.outcome,
        ...(amountMinor !== undefined ? { amountMinor } : {}),
        ...(currency !== undefined ? { currency } : {}),
        ...(finality.settledAt !== undefined ? { settledAt: finality.settledAt } : {}),
        finality,
      };
    },

    async createReturnTransfer(input: {
      readonly returnId: string;
      readonly idempotencyKey: string;
      readonly paymentReference: string;
      readonly amountMinor: string;
      readonly currency: string;
      readonly destinationAddress: string;
      readonly estimatedFeeBaseUnits: string;
      readonly recordedMerchant: PayswapChainMerchantIdentity;
      readonly verifiedMerchant: PayswapChainMerchantIdentity;
      readonly nowMs: number;
    }): Promise<BaseSepoliaReturnTransferResult> {
      const merchantCheck = verifyPayswapChainMerchantBinding({
        recorded: input.recordedMerchant,
        verified: input.verifiedMerchant,
      });
      if (merchantCheck.kind === "refused") {
        return { kind: "refused", code: merchantCheck.code, message: merchantCheck.message };
      }

      if (
        !/^[0-9]{1,30}$/.test(input.estimatedFeeBaseUnits) ||
        BigInt(input.estimatedFeeBaseUnits) > BigInt(rail.refund.maxFeeBaseUnits)
      ) {
        return {
          kind: "refused",
          code: "fee_ceiling_exceeded",
          message: `estimated fee ${input.estimatedFeeBaseUnits} exceeds maxFeeBaseUnits ${rail.refund.maxFeeBaseUnits}`,
        };
      }

      const tokenBase = payswapAccountingMinorToTokenBaseUnits(
        input.amountMinor,
        input.currency,
        rail.assetDecimals,
      );
      if (!tokenBase.ok) {
        return { kind: "refused", code: tokenBase.code, message: "could not convert return amount to token base units" };
      }

      const reserved = deps.returnLedger.reserveReturnTransfer({
        returnId: input.returnId,
        idempotencyKey: input.idempotencyKey,
        originalPaymentReference: input.paymentReference,
        destinationAddress: input.destinationAddress,
        accountingCurrency: input.currency,
        amountMinor: input.amountMinor,
        tokenBaseUnits: tokenBase.value,
        allowDestinationOverride: rail.refund.allowDestinationOverride,
        recordedAt: new Date(input.nowMs).toISOString(),
      });
      if (reserved.kind === "refused") {
        return { kind: "refused", code: reserved.code, message: reserved.message };
      }

      const submitted = await deps.custodyApi.submitTokenTransfer({
        chainId: rail.chainId,
        asset: rail.asset,
        destinationAddress: reserved.entry.destinationAddress,
        amountBaseUnits: tokenBase.value,
        maxFeeBaseUnits: rail.refund.maxFeeBaseUnits,
        idempotencyKey: input.idempotencyKey,
      });

      if (submitted.status === "settled") {
        deps.returnLedger.finalizeReturnTransfer({
          returnId: input.returnId,
          state: "complete",
          txHash: submitted.txHash,
          finalizedAt: submitted.settledAt ?? new Date(input.nowMs).toISOString(),
        });
      } else if (submitted.status === "failed") {
        deps.returnLedger.finalizeReturnTransfer({
          returnId: input.returnId,
          state: "failed",
          txHash: submitted.txHash,
        });
      }

      return {
        kind: "submitted",
        reference: submitted.transferId,
        status: submitted.status,
        amountMinor: input.amountMinor,
        currency: input.currency,
        ...(submitted.settledAt ? { settledAt: submitted.settledAt } : {}),
        txHash: submitted.txHash,
        tokenBaseUnits: tokenBase.value,
      };
    },
  };
}
