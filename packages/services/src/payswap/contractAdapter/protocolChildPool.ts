/**
 * PaySwap P8 — Factory + CREATE2 + deployed code + on-chain parameter child pool verification.
 *
 * Agreed POOL CHECK design (replaces single pinned runtime code hash; no masked-code check):
 * 1. Factory address comes from the signed address book (manifest.addressesByNetwork[chainId]).
 * 2. Call the signed lookupFunction (e.g. getPool(address,address,uint24)) on the factory.
 * 3. Verify the returned address equals CREATE2(factory, salt, rule.initCodeHash).
 * 4. Verify eth_getCode(pool) is non-empty.
 * 5. Read back token0(), token1(), and fee() from the pool and verify they match the request.
 * 6. Enforce that any requested selector is permitted by rule.allowedChildSelectors.
 */

import {
  decodeAbiParameters,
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
const TOKEN0_SELECTOR = toFunctionSelector("token0()");
const TOKEN1_SELECTOR = toFunctionSelector("token1()");
const FEE_SELECTOR = toFunctionSelector("fee()");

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
  /** Optional selector being invoked on the child contract; must be in rule.allowedChildSelectors. */
  readonly requestedSelector?: string;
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
      readonly token0: string;
      readonly token1: string;
      readonly fee: number;
      readonly allowedSelectors: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "child_rule_not_found"
        | "invalid_child_rule"
        | "factory_not_in_address_book"
        | "invalid_token_address"
        | "selector_not_allowed"
        | "pool_not_deployed"
        | "create2_mismatch"
        | "pool_params_mismatch";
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
  if (!isNonZeroHash32(rule.initCodeHash)) {
    return {
      ok: false,
      code: "invalid_child_rule",
      message: `Child rule "${rule.childContractId}" has a missing, zero, or malformed initCodeHash.`,
    };
  }
  if (!rule.lookupFunction || !/^[A-Za-z_][A-Za-z0-9_(),\s]*$/.test(rule.lookupFunction)) {
    return {
      ok: false,
      code: "invalid_child_rule",
      message: `Child rule "${rule.childContractId}" has an invalid lookupFunction.`,
    };
  }
  if (input.requestedSelector !== undefined) {
    const reqLower = input.requestedSelector.toLowerCase();
    if (!rule.allowedChildSelectors.some((s) => s.toLowerCase() === reqLower)) {
      return {
        ok: false,
        code: "selector_not_allowed",
        message: `Selector ${input.requestedSelector} is not allowed on child contract "${rule.childContractId}".`,
      };
    }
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
  if (!Number.isInteger(input.fee) || input.fee <= 0 || input.fee > 1_000_000) {
    return {
      ok: false,
      code: "pool_params_mismatch",
      message: `Invalid pool fee tier: ${input.fee}.`,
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

  // 1. Call the signed lookupFunction on the signed factory
  let factoryPoolAddress: string;
  if (input.lookupFactoryPool) {
    factoryPoolAddress = await input.lookupFactoryPool(factoryAddress, token0, token1, input.fee);
  } else {
    const selector = resolveLookupSelector(rule.lookupFunction);
    const callData =
      selector +
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint24" }],
        [token0, token1, input.fee],
      ).slice(2);
    const raw = await input.rpcClient.call("eth_call", [
      { to: factoryAddress, data: callData },
      "latest",
    ]);
    if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
      return {
        ok: false,
        code: "pool_not_deployed",
        message: `Factory ${rule.lookupFunction} returned invalid response.`,
      };
    }
    factoryPoolAddress = getAddress(`0x${raw.slice(-40)}`);
  }

  if (
    !isAddress(factoryPoolAddress) ||
    factoryPoolAddress.toLowerCase() === "0x0000000000000000000000000000000000000000"
  ) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: "Factory returned zero address; pool is not deployed.",
    };
  }

  const normalizedFactoryPool = getAddress(factoryPoolAddress);
  // 2. Verify factory result equals CREATE2(factory, salt, initCodeHash)
  if (normalizedFactoryPool.toLowerCase() !== derivedAddress.toLowerCase()) {
    return {
      ok: false,
      code: "create2_mismatch",
      message: `Factory returned ${normalizedFactoryPool}, which does not match CREATE2 derived address ${derivedAddress}.`,
    };
  }

  // 3. Verify pool has non-empty deployed code
  const code = await input.rpcClient.call("eth_getCode", [normalizedFactoryPool, "latest"]);
  if (typeof code !== "string" || code === "0x" || code.length <= 2) {
    return {
      ok: false,
      code: "pool_not_deployed",
      message: `No deployed bytecode at pool address ${normalizedFactoryPool}.`,
    };
  }

  // 4. Read back token0(), token1(), and fee() from the pool and verify they match the request
  let rawToken0: unknown;
  let rawToken1: unknown;
  let rawFee: unknown;
  try {
    [rawToken0, rawToken1, rawFee] = await Promise.all([
      input.rpcClient.call("eth_call", [{ to: normalizedFactoryPool, data: TOKEN0_SELECTOR }, "latest"]),
      input.rpcClient.call("eth_call", [{ to: normalizedFactoryPool, data: TOKEN1_SELECTOR }, "latest"]),
      input.rpcClient.call("eth_call", [{ to: normalizedFactoryPool, data: FEE_SELECTOR }, "latest"]),
    ]);
  } catch (err) {
    return {
      ok: false,
      code: "pool_params_mismatch",
      message: `Failed to read token0/token1/fee from pool ${normalizedFactoryPool}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (
    typeof rawToken0 !== "string" ||
    typeof rawToken1 !== "string" ||
    typeof rawFee !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(rawToken0) ||
    !/^0x[0-9a-fA-F]{64}$/.test(rawToken1) ||
    !/^0x[0-9a-fA-F]{64}$/.test(rawFee)
  ) {
    return {
      ok: false,
      code: "pool_params_mismatch",
      message: `Pool ${normalizedFactoryPool} returned malformed token0/token1/fee responses.`,
    };
  }

  const [onChainToken0] = decodeAbiParameters([{ type: "address" }], rawToken0 as Hex);
  const [onChainToken1] = decodeAbiParameters([{ type: "address" }], rawToken1 as Hex);
  const [onChainFee] = decodeAbiParameters([{ type: "uint24" }], rawFee as Hex);

  if (
    getAddress(onChainToken0).toLowerCase() !== token0.toLowerCase() ||
    getAddress(onChainToken1).toLowerCase() !== token1.toLowerCase() ||
    Number(onChainFee) !== input.fee
  ) {
    return {
      ok: false,
      code: "pool_params_mismatch",
      message: `Pool ${normalizedFactoryPool} on-chain params (${onChainToken0}, ${onChainToken1}, fee=${String(onChainFee)}) do not match requested (${token0}, ${token1}, fee=${input.fee}).`,
    };
  }

  return {
    ok: true,
    poolAddress: normalizedFactoryPool,
    factoryAddress,
    token0,
    token1,
    fee: input.fee,
    allowedSelectors: rule.allowedChildSelectors,
  };
}
