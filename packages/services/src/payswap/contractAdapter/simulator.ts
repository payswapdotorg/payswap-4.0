/**
 * PaySwap P8 — Mandatory smart-contract simulation gate interface, `eth_simulateV1`
 * RPC implementation, and deterministic offline stub simulator.
 */

import type {
  PayswapContractBalanceChange,
  PayswapContractSimulationResult,
  PayswapHostEncodedCall,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

export interface PayswapContractSimulationRequest {
  readonly chainId: string;
  readonly fromAddress: string;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly maxFeePerGasBaseUnits?: string;
}

export interface PayswapContractSimulator {
  simulateCall(request: PayswapContractSimulationRequest): Promise<PayswapContractSimulationResult>;
}

/**
 * Sends a standard `eth_simulateV1` JSON-RPC request via the injectable RPC client.
 * Parses call status, gasUsed, estimated fee, and any returned balance changes.
 */
export function createEthSimulateV1Simulator(
  rpcClient: PayswapContractRpcClient,
  options?: { readonly defaultGasPriceBaseUnits?: string; readonly validation?: boolean },
): PayswapContractSimulator {
  const defaultGasPrice = BigInt(options?.defaultGasPriceBaseUnits ?? "1000000000"); // 1 gwei fallback

  return {
    async simulateCall(
      request: PayswapContractSimulationRequest,
    ): Promise<PayswapContractSimulationResult> {
      const valueHex = `0x${BigInt(request.encodedCall.valueBaseUnits).toString(16)}`;
      const raw = await rpcClient.call("eth_simulateV1", [
        {
          blockStateCalls: [
            {
              calls: [
                {
                  from: request.fromAddress,
                  to: request.encodedCall.contractAddress,
                  data: request.encodedCall.calldata,
                  value: valueHex,
                },
              ],
            },
          ],
          validation: options?.validation ?? true,
          traceTransfers: true,
        },
        "latest",
      ]);

      const blocks = Array.isArray(raw) ? raw : [];
      const firstBlock =
        blocks.length > 0 && typeof blocks[0] === "object" && blocks[0] !== null
          ? (blocks[0] as Record<string, unknown>)
          : null;
      const calls = firstBlock && Array.isArray(firstBlock.calls) ? firstBlock.calls : [];
      const firstCall =
        calls.length > 0 && typeof calls[0] === "object" && calls[0] !== null
          ? (calls[0] as Record<string, unknown>)
          : null;

      if (!firstCall) {
        return Object.freeze({
          simulated: true as const,
          simulatorKind: "eth_simulateV1" as const,
          status: "reverted" as const,
          revertReason: "empty eth_simulateV1 response",
          gasUsedBaseUnits: "0",
          estimatedFeeBaseUnits: "0",
          balanceChanges: Object.freeze([]),
        });
      }

      const statusOk = firstCall.status === "0x1" || firstCall.status === 1 || firstCall.status === true;
      const gasUsed =
        typeof firstCall.gasUsed === "string" && firstCall.gasUsed.startsWith("0x")
          ? BigInt(firstCall.gasUsed)
          : 0n;
      const gasPrice = request.maxFeePerGasBaseUnits
        ? BigInt(request.maxFeePerGasBaseUnits)
        : defaultGasPrice;
      const estimatedFee = gasUsed * gasPrice;

      const blockNumber =
        firstBlock && typeof firstBlock.number === "string"
          ? BigInt(firstBlock.number).toString()
          : undefined;

      const rawError =
        typeof firstCall.error === "object" && firstCall.error !== null
          ? (firstCall.error as Record<string, unknown>)
          : null;
      const revertReason =
        rawError && typeof rawError.message === "string" ? rawError.message : undefined;

      const balanceChanges: PayswapContractBalanceChange[] = [];
      if (Array.isArray(firstCall.balanceChanges)) {
        for (const item of firstCall.balanceChanges) {
          if (typeof item === "object" && item !== null) {
            const bc = item as Record<string, unknown>;
            if (
              typeof bc.asset === "string" &&
              typeof bc.symbol === "string" &&
              typeof bc.decimals === "number" &&
              typeof bc.deltaBaseUnits === "string"
            ) {
              const delta = BigInt(bc.deltaBaseUnits);
              balanceChanges.push(
                Object.freeze({
                  asset: bc.asset,
                  symbol: bc.symbol,
                  decimals: bc.decimals,
                  deltaBaseUnits: bc.deltaBaseUnits,
                  direction: delta < 0n ? "out" : delta > 0n ? "in" : "neutral",
                }),
              );
            }
          }
        }
      }

      return Object.freeze({
        simulated: true as const,
        simulatorKind: "eth_simulateV1" as const,
        status: statusOk ? ("success" as const) : ("reverted" as const),
        ...(revertReason ? { revertReason } : {}),
        gasUsedBaseUnits: gasUsed.toString(),
        estimatedFeeBaseUnits: estimatedFee.toString(),
        balanceChanges: Object.freeze(balanceChanges),
        ...(blockNumber ? { blockNumber } : {}),
      });
    },
  };
}

/**
 * Deterministic offline simulator for unit & acceptance tests.
 */
export function createStubContractSimulator(
  handler: (
    request: PayswapContractSimulationRequest,
  ) => PayswapContractSimulationResult | Promise<PayswapContractSimulationResult>,
): PayswapContractSimulator {
  return {
    async simulateCall(request) {
      return await handler(request);
    },
  };
}
