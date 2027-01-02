/**
 * PaySwap P8 — Read-only smart-contract operation executor.
 *
 * Accepts ONLY structured typed intents, verifies the function is view/pure, enforces
 * unverified contract policy, encodes calldata on the host via viem, executes `eth_call`
 * through an injectable RPC client, and decodes the return bytes.
 */

import type { Abi, Hex } from "viem";
import {
  decodeContractReadResult,
  evaluateUnverifiedReadPolicy,
  validateAndEncodeTypedIntent,
  type PayswapContractTypedIntent,
  type PayswapHostEncodedCall,
  type PayswapUnverifiedContractPolicy,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

export type PayswapContractReadExecutionResult =
  | {
      readonly kind: "ok";
      readonly encoded: PayswapHostEncodedCall;
      readonly rawResult: Hex;
      readonly decoded: unknown;
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "unverified_contract_refused"
        | "read_only_function_required"
        | "raw_calldata_forbidden"
        | "invalid_contract_address"
        | "unknown_function"
        | "invalid_arguments"
        | "invalid_value"
        | "encode_failed"
        | "rpc_failed"
        | "decode_failed";
      readonly message: string;
    };

export async function executeContractRead(input: {
  readonly abi: Abi;
  readonly intent: PayswapContractTypedIntent;
  readonly rpcClient: PayswapContractRpcClient;
  readonly blockTag?: string;
  readonly abiVerified?: boolean;
  readonly unverifiedPolicy?: PayswapUnverifiedContractPolicy;
  /** Reviewed, signed static-call read selectors from binding.contract.contracts[].staticCallReadSelectors. Payable stays refused. */
  readonly staticCallReadSelectors?: readonly string[];
  /** Permit static eth_call of nonpayable functions (e.g. Uniswap V3 QuoterV2). Payable stays refused. */
  readonly allowStaticCallNonpayable?: boolean;
}): Promise<PayswapContractReadExecutionResult> {
  const unverifiedCheck = evaluateUnverifiedReadPolicy({
    abiVerified: input.abiVerified ?? false,
    unverifiedPolicy: input.unverifiedPolicy ?? "read_only",
  });
  if (unverifiedCheck.kind === "refused") {
    return unverifiedCheck;
  }

  const encodedRes = validateAndEncodeTypedIntent({
    abi: input.abi,
    intent: input.intent,
  });
  if (encodedRes.kind === "refused") {
    return encodedRes;
  }

  const { encoded } = encodedRes;
  const selectorAllowedAsStaticRead = (input.staticCallReadSelectors ?? []).some(
    (sel) => sel.toLowerCase() === encoded.selector.toLowerCase(),
  );
  const permittedStaticNonpayable =
    encoded.stateMutability === "nonpayable" &&
    (selectorAllowedAsStaticRead || input.allowStaticCallNonpayable === true);
  if (encoded.stateMutability !== "view" && encoded.stateMutability !== "pure" && !permittedStaticNonpayable) {
    return {
      kind: "refused",
      code: "read_only_function_required",
      message: `Function "${encoded.functionName}" is ${encoded.stateMutability}; read executor only permits view/pure functions`,
    };
  }

  let rawResult: unknown;
  try {
    rawResult = await input.rpcClient.call("eth_call", [
      { to: encoded.contractAddress, data: encoded.calldata },
      input.blockTag ?? "latest",
    ]);
  } catch (err) {
    return {
      kind: "refused",
      code: "rpc_failed",
      message: err instanceof Error ? err.message : "eth_call failed",
    };
  }

  if (typeof rawResult !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(rawResult)) {
    return {
      kind: "refused",
      code: "rpc_failed",
      message: "eth_call returned non-hex payload",
    };
  }

  const decodedRes = decodeContractReadResult({
    abi: input.abi,
    functionName: encoded.functionName,
    data: rawResult as Hex,
  });
  if (decodedRes.kind === "failed") {
    return {
      kind: "refused",
      code: "decode_failed",
      message: decodedRes.message,
    };
  }

  return Object.freeze({
    kind: "ok" as const,
    encoded,
    rawResult: rawResult as Hex,
    decoded: decodedRes.value,
  });
}
