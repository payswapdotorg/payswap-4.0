/**
 * PaySwap P8 — Multi-protocol single Privy policy translator.
 */

import { getAddress, isAddress, type Abi, type AbiFunction } from "viem";
import { isBlockedMainnetChainId, PAYSWAP_CURATED_EVM_TESTNETS } from "./evm-network-registry.js";
import type {
  PayswapPrivyPolicyCondition,
  PayswapPrivyPolicyDocument,
  PayswapPrivyPolicyRule,
} from "./contract-adapter-privy.js";
import type { PayswapProtocolManifestV1 } from "./protocol-adapter-manifest-types.js";
import { PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS } from "./protocol-adapter-manifest.js";

/**
 * Migration Step 5: Multi-protocol single Privy policy translator.
 * Combines ALL installed protocol manifests for a wallet into ONE default-deny
 * Privy policy document. Keeps EIP-712 Permit2 typed-data signing denied by default,
 * and relies on PaySwap's own durable ledger as the strict spend cap (Privy caps
 * shared apps at 10 stateful aggregations).
 */
const ALLOWED_PRIVY_TESTNET_CHAIN_IDS = new Set<number>(
  PAYSWAP_CURATED_EVM_TESTNETS.map((n) => n.chainIdNum),
);

function findProtocolAbiParamPath(
  abiFn: AbiFunction,
  names: readonly string[],
): string | null {
  const lowerSet = new Set(names.map((n) => n.toLowerCase()));
  for (const inp of abiFn.inputs) {
    if (inp.name && lowerSet.has(inp.name.toLowerCase())) {
      return `${abiFn.name}.${inp.name}`;
    }
    if (inp.type === "tuple" && "components" in inp && Array.isArray(inp.components)) {
      const prefix = inp.name ? `${abiFn.name}.${inp.name}` : abiFn.name;
      for (const comp of inp.components) {
        if (comp.name && lowerSet.has(comp.name.toLowerCase())) {
          return `${prefix}.${comp.name}`;
        }
      }
    }
  }
  return null;
}

function extractEvmAddressesFromCaip19(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    const idx = t.indexOf("/erc20:");
    if (idx !== -1) {
      const addr = t.slice(idx + "/erc20:".length);
      if (isAddress(addr)) out.push(getAddress(addr));
    } else if (isAddress(t)) {
      out.push(getAddress(t));
    }
  }
  return out;
}

export function translateProtocolsToSinglePrivyPolicy(input: {
  readonly policyName: string;
  readonly chainIdNum: number;
  readonly manifests: readonly PayswapProtocolManifestV1[];
  readonly abisByContract?: Readonly<Record<string, Abi>>;
  readonly ownAddress: string;
}): {
  readonly ok: true;
  readonly policy: PayswapPrivyPolicyDocument;
  readonly contractCount: number;
  readonly permit2TypedDataDenied: true;
} | {
  readonly ok: false;
  readonly code:
    | "no_enabled_rules"
    | "invalid_contract_address"
    | "invalid_own_address"
    | "mainnet_chain_refused"
    | "forbidden_function_refused"
    | "missing_abi_for_policy";
  readonly message: string;
} {
  if (
    !Number.isInteger(input.chainIdNum) ||
    input.chainIdNum <= 0 ||
    isBlockedMainnetChainId(input.chainIdNum) ||
    !ALLOWED_PRIVY_TESTNET_CHAIN_IDS.has(input.chainIdNum)
  ) {
    return {
      ok: false,
      code: "mainnet_chain_refused",
      message: `Privy protocol policies are restricted to curated testnets; chainId ${input.chainIdNum} is refused.`,
    };
  }

  if (typeof input.ownAddress !== "string" || !isAddress(input.ownAddress)) {
    return {
      ok: false,
      code: "invalid_own_address",
      message: `A valid ownAddress is required to bind recipient/to constraints (got "${String(input.ownAddress ?? "")}").`,
    };
  }
  const checksumOwn = getAddress(input.ownAddress);
  const caip2 = `eip155:${input.chainIdNum}`;
  const rules: PayswapPrivyPolicyRule[] = [
    Object.freeze({
      name: "Deny private key export",
      method: "exportPrivateKey",
      action: "DENY",
      conditions: Object.freeze([]),
    }),
    Object.freeze({
      name: "Deny raw eth_sign",
      method: "eth_sign",
      action: "DENY",
      conditions: Object.freeze([]),
    }),
    Object.freeze({
      name: "Deny unsigned raw eth_signTransaction",
      method: "eth_signTransaction",
      action: "DENY",
      conditions: Object.freeze([]),
    }),
    Object.freeze({
      name: "deny:permit2_and_typed_data_by_default",
      method: "eth_signTypedData_v4",
      action: "DENY",
      conditions: Object.freeze([]),
    }),
  ];
  const seenAddresses = new Set<string>();

  for (const manifest of input.manifests) {
    const netBook = manifest.addressesByNetwork[caip2];
    if (!netBook) continue;

    for (const writeRule of manifest.writeRules) {
      if (!writeRule.enabled) continue;
      if (writeRule.functionName.trim().toLowerCase() === "setapprovalforall") {
        return {
          ok: false,
          code: "forbidden_function_refused",
          message: "setApprovalForAll is unconditionally forbidden in Privy wallet policies.",
        };
      }
      const cid =
        writeRule.contractId ??
        (manifest.contracts.length === 1 ? manifest.contracts[0]!.contractId : undefined);
      if (!cid) continue;
      const addrEntry = netBook[cid];
      if (!addrEntry) continue;
      if (!isAddress(addrEntry.address)) {
        return {
          ok: false,
          code: "invalid_contract_address",
          message: `Invalid address "${addrEntry.address}" for ${manifest.protocolId}.${cid} on ${caip2}.`,
        };
      }
      const checksummed = getAddress(addrEntry.address);
      seenAddresses.add(checksummed.toLowerCase());
      const contractAbi =
        input.abisByContract?.[`${manifest.protocolId}:${cid}`] ??
        input.abisByContract?.[cid] ??
        (manifest.protocolId === "protocol.uniswap-v3"
          ? PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS[cid]
          : undefined);
      const abiFn = contractAbi?.find(
        (item): item is AbiFunction =>
          item.type === "function" && item.name === writeRule.functionName,
      );
      if (!abiFn) {
        return {
          ok: false,
          code: "missing_abi_for_policy",
          message: `ABI for "${manifest.protocolId}.${cid}.${writeRule.functionName}" is required to emit Privy calldata conditions.`,
        };
      }
      const frozenAbi = Object.freeze([abiFn]);
      const conditions: PayswapPrivyPolicyCondition[] = [
        Object.freeze({
          field_source: "ethereum_transaction",
          field: "chain_id",
          operator: "eq",
          value: String(input.chainIdNum),
        }),
        Object.freeze({
          field_source: "ethereum_transaction",
          field: "to",
          operator: "eq",
          value: checksummed,
        }),
        Object.freeze({
          field_source: "ethereum_calldata",
          field: "function_name",
          operator: "eq",
          value: writeRule.functionName,
          abi: frozenAbi,
        }),
      ];

      // Per-transaction amount cap (matches single-contract translator contract-adapter-privy.ts)
      const amountField = findProtocolAbiParamPath(abiFn, [
        "amount",
        "amountin",
        "value",
        "wad",
        "assets",
        "shares",
        "qty",
        "quantity",
      ]);
      if (amountField) {
        conditions.push(
          Object.freeze({
            field_source: "ethereum_calldata",
            field: amountField,
            operator: "lte",
            value: writeRule.maxAmountBaseUnits,
            abi: frozenAbi,
          }),
        );
      } else {
        conditions.push(
          Object.freeze({
            field_source: "ethereum_transaction",
            field: "value",
            operator: "lte",
            value: writeRule.maxAmountBaseUnits,
          }),
        );
      }

      // Argument constraints: spender (approve -> signed router/Permit2 only), recipient (-> ownAddress), tokens (-> allowedTokens)
      const fnLower = writeRule.functionName.trim().toLowerCase();
      if (fnLower === "approve" || fnLower === "increaseallowance") {
        const spenderField = findProtocolAbiParamPath(abiFn, ["spender", "operator"]);
        const allowedSpenders = manifest.contracts
          .filter((c) => c.role === "router" || c.role === "approval_manager")
          .map((c) => netBook[c.contractId]?.address)
          .filter((a): a is string => typeof a === "string" && isAddress(a))
          .map((a) => getAddress(a));
        if (spenderField && allowedSpenders.length > 0) {
          conditions.push(
            Object.freeze({
              field_source: "ethereum_calldata",
              field: spenderField,
              operator: "in",
              value: Object.freeze(allowedSpenders),
              abi: frozenAbi,
            }),
          );
        }
      }

      const recipientField = findProtocolAbiParamPath(abiFn, ["recipient", "to"]);
      if (recipientField) {
        conditions.push(
          Object.freeze({
            field_source: "ethereum_calldata",
            field: recipientField,
            operator: "eq",
            value: checksumOwn,
            abi: frozenAbi,
          }),
        );
      }

      const allowedTokenAddrs = extractEvmAddressesFromCaip19(writeRule.allowedTokens);
      if (allowedTokenAddrs.length > 0) {
        for (const tokenParam of ["tokenIn", "tokenOut", "token", "asset"]) {
          const tokenField = findProtocolAbiParamPath(abiFn, [tokenParam]);
          if (tokenField) {
            conditions.push(
              Object.freeze({
                field_source: "ethereum_calldata",
                field: tokenField,
                operator: "in",
                value: Object.freeze(allowedTokenAddrs),
                abi: frozenAbi,
              }),
            );
          }
        }
      }

      rules.push({
        name: `allow:${manifest.protocolId}:${cid}:${writeRule.functionName}`,
        method: "eth_sendTransaction",
        action: "ALLOW",
        conditions: Object.freeze(conditions),
      });
    }
  }

  if (seenAddresses.size === 0) {
    return {
      ok: false,
      code: "no_enabled_rules",
      message: `No enabled protocol write rules found for network ${caip2}.`,
    };
  }

  const policy: PayswapPrivyPolicyDocument = {
    version: "1.0",
    name: input.policyName,
    chain_type: "ethereum",
    rules,
  };

  return {
    ok: true,
    policy,
    contractCount: seenAddresses.size,
    permit2TypedDataDenied: true,
  };
}
