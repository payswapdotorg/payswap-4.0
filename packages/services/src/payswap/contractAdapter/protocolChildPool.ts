/**
 * PaySwap P8 — Factory + CREATE2 + code-hash child contract verification.
 * Never trusts model-supplied addresses, fails closed on zero/malformed hashes,
 * and derives the lookup selector from signed rule.lookupFunction.
 */

import {
  encodeAbiParameters,
  getAddress,
  getCreate2Address,
  isAddress,
  keccak256,
  toFunctionSelector,
  type Hex,
} from "viem";
import type { PayswapProtocolManifestV1 } from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";

const ZERO_HASH32 = "0x" + "0".repeat(64);
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

function isNonZeroHash32(value: string): boolean {
  return HASH32_RE.test(value) && value.toLowerCase() !== ZERO_HASH32;
}

function resolveLookupSelector(lookupFunction: string): Hex {
  const trimmed = lookupFunction.trim();
  const signature = trimmed.includes("(") ? trimmed : `${trimmed}(address,address,uint24)`;
  return toFunctionSelector(signature);
}

export interface VerifyChildPoolInput {
  readonly manifest: PayswapProtocolManifestV1;
  readonly chainId: string;
  readonly childContractId: string;
  readonly tokenA: string;
  readonly tokenB: string;
  readonly fee: number;
  readonly rpcClient: PayswapContractRpcClient;
  readonly lookupFactoryPool?: (
    factoryAddress: string,
    token0: string,
    token1: string,
    fee: number,
  ) => Promise<string>;
}

export type VerifyChildPoolResult =
  | {
      readonly ok: true;
      readonly poolAddress: string;
      readonly factoryAddress: string;
      readonly codeHash: Hex;
      readonly allowedSelectors: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "child_rule_not_found"
        | "invalid_child_rule"
        | "factory_not_in_address_book"
        | "invalid_token_address"
        | "pool_not_deployed"
        | "create2_mismatch"
        | "code_hash_mismatch";
      readonly message: string;
    };

export async function resolveAndVerifyChildPool(
  input: VerifyChildPoolInput,
): Promise<VerifyChildPoolResult> {
  const rule = input.manifest.childRules.find((r) => r.childContractId === input.childContractId);
  if (!rule) {
    return {
      ok: false,
      code: "child_rule_not_found",
      message: `No signed child contract rule found for "${input.childContractId}".`,
    };
  }
  if (!isNonZeroHash32(rule.initCodeHash) || !isNonZeroHash32(rule.expectedCodeHash)) {
    return {
      ok: false,
      code: "invalid_child_rule",
      message: `Child rule "${rule.childContractId}" has a missing, zero, or malformed initCodeHash/expectedCodeHash.`,
    };
  }
  if (!rule.lookupFunction || !/^[A-Za-z_][A-Za-z0-9_(),\s]*$/.test(rule.lookupFunction)) {
    return {
      ok: false,
      code: "invalid_child_rule",
      message: `Child rule "${rule.childContractId}" has an invalid lookupFunction.`,
    };
  }
  const factoryEntry = input.manifest.addressesByNetwork[input.chainId]?.[rule.factoryContractId];
  if (!factoryEntry || !isAddress(factoryEntry.address)) {
    return {
      ok: false,
      code: "factory_not_in_address_book",
      message: `Signed factory "${rule.factoryContractId}" is not configured for ${input.chainId}.`,
    };
  }
  if (!isAddress(input.tokenA) || !isAddress(input.tokenB)) {
    return {
      ok: false,
      code: "invalid_token_address",
      message: "Token addresses must be valid EVM addresses.",
    };
  }

  const factoryAddress = getAddress(factoryEntry.address);
  const addrA = getAddress(input.tokenA);
  const addrB = getAddress(input.tokenB);
  const [token0, token1] =
    addrA.toLowerCase() < addrB.toLowerCase() ? [addrA, addrB] : [addrB, addrA];

  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }],
      [token0, token1, input.fee],
    ),
  );
  const derivedAddress = getAddress(
    getCreate2Address({
      from: factoryAddress,
      salt,
      bytecodeHash: rule.initCodeHash as Hex,
    }),
  );

  let factoryReportedAddress: string;
  if (input.lookupFactoryPool) {
    factoryReportedAddress = await input.lookupFactoryPool(factoryAddress, token0, token1, input.fee);
  } else {
    const lookupSelector = resolveLookupSelector(rule.lookupFunction);
    const raw = await input.rpcClient.call("eth_call", [
      {
        to: factoryAddress,
        data: `${lookupSelector}${encodeAbiParameters(
          [{ type: "address" }, { type: "address" }, { type: "uint24" }],
          [token0, token1, input.fee],
        ).slice(2)}`,
      },
      "latest",
    ]);
    if (typeof raw !== "string" || raw.length < 66) {
      return { ok: false, code: "pool_not_deployed", message: "Factory returned empty pool address." };
    }
    factoryReportedAddress = `0x${raw.slice(-40)}`;
  }

  if (
    !isAddress(factoryReportedAddress) ||
    factoryReportedAddress.toLowerCase() === "0x0000000000000000000000000000000000000000"
  ) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: "Pool does not exist on the signed factory.",
    };
  }

  const normalizedFactoryPool = getAddress(factoryReportedAddress);
  if (normalizedFactoryPool.toLowerCase() !== derivedAddress.toLowerCase()) {
    return {
      ok: false,
      code: "create2_mismatch",
      message: `Factory pool address ${normalizedFactoryPool} does not match deterministic CREATE2 address ${derivedAddress}.`,
    };
  }

  const code = await input.rpcClient.call("eth_getCode", [normalizedFactoryPool, "latest"]);
  if (typeof code !== "string" || code === "0x" || code.length <= 2) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: `No bytecode deployed at pool address ${normalizedFactoryPool}.`,
    };
  }
  const actualCodeHash = keccak256(code as Hex);
  if (actualCodeHash.toLowerCase() !== rule.expectedCodeHash.toLowerCase()) {
    return {
      ok: false,
      code: "code_hash_mismatch",
      message: `Pool runtime code hash ${actualCodeHash} does not match signed expected code hash ${rule.expectedCodeHash}.`,
    };
  }

  return {
    ok: true,
    poolAddress: normalizedFactoryPool,
    factoryAddress,
    codeHash: actualCodeHash,
    allowedSelectors: rule.allowedChildSelectors,
  };
}
