/**
 * PaySwap P8 — Host-only slippage quote resolution for protocol actions.
 *
 * Never trusts caller-supplied quotes. Resolves expected output strictly from:
 * 1) A read-only QuoterV2 eth_call using the signed manifest address book, or
 * 2) The positive tokenOut balance delta from shared-state simulation.
 */

import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, type Abi, type Hex } from "viem";
import {
  computeAbiDigest,
  type PayswapContractSimulationResult,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

export interface ProtocolSlippageQuoteInput {
  readonly manifest: PayswapProtocolManifestV1;
  readonly chainId: string;
  readonly abisByContractId: Readonly<Record<string, Abi>>;
  readonly rpcClient?: PayswapContractRpcClient;
  readonly simulation: PayswapContractSimulationResult;
  readonly tokenInAddress?: string;
  readonly tokenOutAddress?: string;
  readonly fee?: bigint;
  readonly amountIn?: bigint;
}

export async function resolveHostProtocolQuote(
  input: ProtocolSlippageQuoteInput,
): Promise<bigint | undefined> {
  if (
    input.rpcClient &&
    input.tokenInAddress &&
    input.tokenOutAddress &&
    input.fee !== undefined &&
    input.amountIn !== undefined
  ) {
    const quoterSpec = input.manifest.contracts.find((c) => c.role === "quoter");
    const quoterEntry = quoterSpec
      ? input.manifest.addressesByNetwork[input.chainId]?.[quoterSpec.contractId]
      : undefined;
    const quoterAbi = quoterSpec ? input.abisByContractId[quoterSpec.contractId] : undefined;
    if (
      quoterSpec &&
      quoterEntry &&
      isAddress(quoterEntry.address) &&
      quoterAbi &&
      computeAbiDigest(quoterAbi) === quoterSpec.abiDigest
    ) {
      try {
        const qData = encodeFunctionData({
          abi: quoterAbi,
          functionName: "quoteExactInputSingle",
          args: [
            {
              tokenIn: input.tokenInAddress,
              tokenOut: input.tokenOutAddress,
              amountIn: input.amountIn,
              fee: Number(input.fee),
              sqrtPriceLimitX96: 0n,
            },
          ],
        });
        const qRaw = await input.rpcClient.call("eth_call", [
          { to: getAddress(quoterEntry.address), data: qData },
          "latest",
        ]);
        if (typeof qRaw === "string" && qRaw.startsWith("0x") && qRaw.length > 2) {
          const qDecoded = decodeFunctionResult({
            abi: quoterAbi,
            functionName: "quoteExactInputSingle",
            data: qRaw as Hex,
          });
          const out0 = Array.isArray(qDecoded) ? qDecoded[0] : qDecoded;
          if (typeof out0 === "bigint" && out0 > 0n) return out0;
        }
      } catch {
        // Fall through to simulation output; caller fails closed if neither succeeds.
      }
    }
  }
  if (input.tokenOutAddress) {
    const expectedAsset = `${input.chainId}/erc20:${input.tokenOutAddress}`.toLowerCase();
    const match = input.simulation.balanceChanges.find(
      (bc) =>
        bc.asset.toLowerCase() === expectedAsset &&
        /^[1-9][0-9]{0,77}$/.test(bc.deltaBaseUnits.replace(/^\+/, "")),
    );
    if (match) {
      return BigInt(match.deltaBaseUnits.replace(/^\+/, ""));
    }
  }
  return undefined;
}
