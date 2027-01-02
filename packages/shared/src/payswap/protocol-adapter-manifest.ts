/**
 * PaySwap P8 — Multi-contract Protocol Adapter Manifest, compatibility reader,
 * contract-keyed write policy, and multi-protocol Privy policy translator.
 *
 * Pure, Node-free types and deterministic helpers (browser-safe).
 *
 * Implements migration steps 1–5 from the blockchain roadmap:
 * 1. Compatibility reader: reads existing single-contract bindings as 1-contract
 *    protocol manifests (role "target", single network) with no reinstall.
 * 2. Contract-keyed write rules: multi-contract adapters key rules by contractId +
 *    selector/functionName; selector-only matching is permitted ONLY for 1-contract
 *    legacy adapters. Adds per-action and per-protocol daily spend limits.
 * 3. Signed protocol manifest schema: roles, per-network address book, ABI digests,
 *    proxy pins, factory/CREATE2 child rules, and curated composite actions.
 * 4. Curated protocol tool names (protocol_describe, protocol_read,
 *    protocol_plan_action, protocol_action_status; protocol_call off by default).
 * 5. Multi-protocol single Privy policy translation (one combined default-deny
 *    policy per signer; Permit2 EIP-712 typed-data denied by default; PaySwap's
 *    durable ledger stays the strict spend limit).
 */

import { getAddress, isAddress, type Abi, type AbiFunction } from "viem";
import type { PayswapAdapterBindingV2 } from "./chain-rail-binding.js";
import { computeAbiDigest } from "./contract-adapter-abi.js";
import {
  isBlockedMainnetChainId,
  PAYSWAP_CURATED_EVM_TESTNETS,
} from "./evm-network-registry.js";
import type {
  PayswapPrivyPolicyCondition,
  PayswapPrivyPolicyDocument,
  PayswapPrivyPolicyRule,
} from "./contract-adapter-privy.js";

export const PAYSWAP_PROTOCOL_TOOL_NAMES = Object.freeze([
  "protocol_describe",
  "protocol_read",
  "protocol_plan_action",
  "protocol_action_status",
] as const);

export const PAYSWAP_PROTOCOL_LOW_LEVEL_CALL_TOOL = "protocol_call" as const;

export type {
  PayswapProtocolContractRole,
  PayswapProtocolContractEntry,
  PayswapProtocolAddressBookEntry,
  PayswapProtocolChildRule,
  PayswapProtocolWriteRule,
  PayswapProtocolActionStepSpec,
  PayswapProtocolActionSpec,
  PayswapProtocolManifestV1,
} from "./protocol-adapter-manifest-types.js";
import type {
  PayswapProtocolContractRole,
  PayswapProtocolContractEntry,
  PayswapProtocolAddressBookEntry,
  PayswapProtocolChildRule,
  PayswapProtocolWriteRule,
  PayswapProtocolActionStepSpec,
  PayswapProtocolActionSpec,
  PayswapProtocolManifestV1,
} from "./protocol-adapter-manifest-types.js";
/**
 * Migration Step 1: Compatibility reader.
 * Reads an existing single-contract PayswapAdapterBindingV2 as a 1-contract
 * PayswapProtocolManifestV1 (contractId "target", role "target") with no reinstall.
 */
export function readBindingAsProtocolManifest(
  binding: PayswapAdapterBindingV2,
): PayswapProtocolManifestV1 | null {
  if (!binding.contract) return null;
  if (binding.contract.protocolManifest) {
    return binding.contract.protocolManifest;
  }
  if (binding.contract.contracts.length === 0) return null;
  const chainId = binding.rail.chainId;
  const addressBook: Record<string, PayswapProtocolAddressBookEntry> = {};
  const contracts: PayswapProtocolContractEntry[] = [];

  for (let i = 0; i < binding.contract.contracts.length; i++) {
    const c = binding.contract.contracts[i]!;
    const contractId = binding.contract.contracts.length === 1 ? "target" : `contract_${i + 1}`;
    contracts.push({
      contractId,
      label: c.label,
      role: "target",
      discoveryMode: "fixed",
      abiDigest: c.abiDigest,
      abiVerified: c.abiVerified,
      proxyKind: c.proxyKind,
      ...(c.implementationAddress ? { implementationAddress: c.implementationAddress } : {}),
      allowedReadSelectors: c.readSelectors,
      allowedWriteSelectors: c.allowedWriteSelectors,
    });
    addressBook[contractId] = { address: getAddress(c.address) };
  }

  const legacyRules: PayswapProtocolWriteRule[] = (binding.contract.writePolicy?.rules ?? []).map((r) => ({
    ...(contracts.length === 1 ? { contractId: "target" } : {}),
    selector: r.selector.toLowerCase(),
    functionName: r.functionName,
    enabled: r.enabled,
    maxAmountBaseUnits: r.maxAmountBaseUnits,
    dailyMaxAmountBaseUnits: r.dailyMaxAmountBaseUnits,
    allowedTokens: r.allowedTokens ?? [],
    ...(r.maxSlippageBps !== undefined ? { maxSlippageBps: r.maxSlippageBps } : {}),
  }));

  return Object.freeze({
    schemaVersion: 1,
    protocolId: binding.providerId,
    protocolName: contracts[0]?.label ?? binding.providerId,
    publisher: "installed",
    manifestVersion: "1.0.0",
    protocolVersionLabel: binding.contract.protocol,
    migratedFromSingleContract: contracts.length === 1,
    contracts: Object.freeze(contracts),
    addressesByNetwork: Object.freeze({ [chainId]: Object.freeze(addressBook) }),
    childRules: Object.freeze([]),
    actions: Object.freeze([]),
    writeRules: Object.freeze(legacyRules),
    allowPermit2TypedData: false,
  });
}

/**
 * Migration Step 2: Contract-keyed write rule lookup.
 * For multi-contract manifests, rules MUST match both contractId and selector so
 * two contracts sharing a selector (e.g. approve) can never match the wrong rule.
 * Selector-only matching is permitted ONLY for 1-contract legacy manifests.
 */
export function findProtocolWriteRule(
  manifest: PayswapProtocolManifestV1,
  contractId: string,
  selector: string,
): PayswapProtocolWriteRule | null {
  const sel = selector.toLowerCase();
  const isSingleContractLegacy =
    manifest.contracts.length === 1 && manifest.migratedFromSingleContract === true;

  const exact = manifest.writeRules.find(
    (r) => r.enabled && r.contractId === contractId && r.selector.toLowerCase() === sel,
  );
  if (exact) return exact;

  if (isSingleContractLegacy) {
    return (
      manifest.writeRules.find(
        (r) => r.enabled && !r.contractId && r.selector.toLowerCase() === sel,
      ) ?? null
    );
  }

  return null;
}

/**
 * Verified Uniswap v3 Base Sepolia protocol manifest.
 * Addresses verified from the official Uniswap Base deployments page (Base Sepolia column):
 * UniversalRouter is 0x492E6456D9528771018DeB9E87ef7750EF184104 (NOT 0x8702463e...).
 */
export const PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES = Object.freeze({
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  quoterV2: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
  swapRouter02: "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4",
  universalRouter: "0x492E6456D9528771018DeB9E87ef7750EF184104",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  positionManager: "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2",
  multicall: "0xd867e273eAbD6c853fCd0Ca0bFB6a3aE6491d2C1",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  weth9: "0x4200000000000000000000000000000000000006",
} as const);

export const UNISWAP_V3_POOL_INIT_CODE_HASH =
  "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54" as const;

/**
 * Verified runtime bytecode keccak256 of the deployed Base Sepolia USDC/WETH 0.05%
 * UniswapV3Pool (0x94bfc0574FF48E92cE43d495376C477B1d0EEeC0).
 */
export const UNISWAP_V3_BASE_SEPOLIA_USDC_WETH_500_POOL_CODE_HASH =
  "0x9355520b8c27706336ff49823a7385426f38897fcdff443810ca2263974e11e0" as const;

export const PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS: Readonly<Record<string, Abi>> = Object.freeze({
  factory: [
    {
      type: "function",
      name: "getPool",
      stateMutability: "view",
      inputs: [
        { name: "tokenA", type: "address" },
        { name: "tokenB", type: "address" },
        { name: "fee", type: "uint24" },
      ],
      outputs: [{ name: "pool", type: "address" }],
    },
  ] as const,
  quoterV2: [
    {
      type: "function",
      name: "quoteExactInputSingle",
      stateMutability: "nonpayable",
      inputs: [
        {
          name: "params",
          type: "tuple",
          components: [
            { name: "tokenIn", type: "address" },
            { name: "tokenOut", type: "address" },
            { name: "amountIn", type: "uint256" },
            { name: "fee", type: "uint24" },
            { name: "sqrtPriceLimitX96", type: "uint160" },
          ],
        },
      ],
      outputs: [
        { name: "amountOut", type: "uint256" },
        { name: "sqrtPriceX96After", type: "uint160" },
        { name: "initializedTicksCrossed", type: "uint32" },
        { name: "gasEstimate", type: "uint256" },
      ],
    },
  ] as const,
  swapRouter02: [
    {
      type: "function",
      name: "exactInputSingle",
      stateMutability: "payable",
      inputs: [
        {
          name: "params",
          type: "tuple",
          components: [
            { name: "tokenIn", type: "address" },
            { name: "tokenOut", type: "address" },
            { name: "fee", type: "uint24" },
            { name: "recipient", type: "address" },
            { name: "amountIn", type: "uint256" },
            { name: "amountOutMinimum", type: "uint256" },
            { name: "sqrtPriceLimitX96", type: "uint160" },
          ],
        },
      ],
      outputs: [{ name: "amountOut", type: "uint256" }],
    },
  ] as const,
  universalRouter: [
    {
      type: "function",
      name: "execute",
      stateMutability: "payable",
      inputs: [
        { name: "commands", type: "bytes" },
        { name: "inputs", type: "bytes[]" },
      ],
      outputs: [],
    },
  ] as const,
  permit2: [
    {
      type: "function",
      name: "allowance",
      stateMutability: "view",
      inputs: [
        { name: "user", type: "address" },
        { name: "token", type: "address" },
        { name: "spender", type: "address" },
      ],
      outputs: [
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
    },
  ] as const,
  usdc: [
    {
      type: "function",
      name: "balanceOf",
      stateMutability: "view",
      inputs: [{ name: "account", type: "address" }],
      outputs: [{ name: "balance", type: "uint256" }],
    },
    {
      type: "function",
      name: "allowance",
      stateMutability: "view",
      inputs: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
      ],
      outputs: [{ name: "remaining", type: "uint256" }],
    },
    {
      type: "function",
      name: "approve",
      stateMutability: "nonpayable",
      inputs: [
        { name: "spender", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [{ name: "ok", type: "bool" }],
    },
  ] as const,
  weth9: [
    {
      type: "function",
      name: "balanceOf",
      stateMutability: "view",
      inputs: [{ name: "account", type: "address" }],
      outputs: [{ name: "balance", type: "uint256" }],
    },
  ] as const,
  pool: [
    {
      type: "function",
      name: "slot0",
      stateMutability: "view",
      inputs: [],
      outputs: [
        { name: "sqrtPriceX96", type: "uint160" },
        { name: "tick", type: "int24" },
        { name: "observationIndex", type: "uint16" },
        { name: "observationCardinality", type: "uint16" },
        { name: "observationCardinalityNext", type: "uint16" },
        { name: "feeProtocol", type: "uint8" },
        { name: "unlocked", type: "bool" },
      ],
    },
  ] as const,
  positionManager: [
    {
      type: "function",
      name: "positions",
      stateMutability: "view",
      inputs: [{ name: "tokenId", type: "uint256" }],
      outputs: [
        { name: "nonce", type: "uint96" },
        { name: "operator", type: "address" },
        { name: "token0", type: "address" },
        { name: "token1", type: "address" },
        { name: "fee", type: "uint24" },
        { name: "tickLower", type: "int24" },
        { name: "tickUpper", type: "int24" },
        { name: "liquidity", type: "uint128" },
        { name: "feeGrowthInside0LastX128", type: "uint256" },
        { name: "feeGrowthInside1LastX128", type: "uint256" },
        { name: "tokensOwed0", type: "uint128" },
        { name: "tokensOwed1", type: "uint128" },
      ],
    },
  ] as const,
  multicall: [
    {
      type: "function",
      name: "getCurrentBlockTimestamp",
      stateMutability: "view",
      inputs: [],
      outputs: [{ name: "timestamp", type: "uint256" }],
    },
  ] as const,
});

export const PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST: PayswapProtocolManifestV1 = Object.freeze({
  schemaVersion: 1,
  protocolId: "protocol.uniswap-v3",
  protocolName: "Uniswap v3",
  publisher: "payswap-curated",
  manifestVersion: "1.0.0",
  protocolVersionLabel: "v3",
  contracts: Object.freeze([
    Object.freeze({
      contractId: "factory",
      label: "UniswapV3Factory",
      role: "factory",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.factory!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x1698ee82"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "quoterV2",
      label: "QuoterV2",
      role: "quoter",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.quoterV2!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0xc6a5026a"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "swapRouter02",
      label: "SwapRouter02",
      role: "router",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.swapRouter02!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze([]),
      allowedWriteSelectors: Object.freeze(["0x04e45aaf"]),
    }),
    Object.freeze({
      contractId: "universalRouter",
      label: "UniversalRouter",
      role: "router",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.universalRouter!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze([]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "permit2",
      label: "Permit2",
      role: "approval_manager",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.permit2!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x927da105"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "usdc",
      label: "USDC (Base Sepolia)",
      role: "token",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.usdc!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x70a08231", "0xdd62ed3e"]),
      allowedWriteSelectors: Object.freeze(["0x095ea7b3"]),
    }),
    Object.freeze({
      contractId: "weth9",
      label: "WETH9 (Base Sepolia)",
      role: "token",
      discoveryMode: "fixed",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.weth9!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x70a08231"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "pool",
      label: "UniswapV3Pool (discovered)",
      role: "child_pool",
      discoveryMode: "discovered",
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.pool!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x3850c7bd"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "positionManager",
      label: "NonfungiblePositionManager",
      role: "position_manager" as const,
      discoveryMode: "fixed" as const,
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.positionManager!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x99fbab88"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "multicall",
      label: "Multicall",
      role: "multicall" as const,
      discoveryMode: "fixed" as const,
      abiDigest: computeAbiDigest(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS.multicall!),
      abiVerified: true,
      allowedReadSelectors: Object.freeze([]),
      allowedWriteSelectors: Object.freeze([]),
    }),
  ]),
  addressesByNetwork: Object.freeze({
    "eip155:84532": Object.freeze({
      factory: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.factory }),
      quoterV2: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.quoterV2 }),
      swapRouter02: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.swapRouter02 }),
      universalRouter: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.universalRouter }),
      permit2: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.permit2 }),
      positionManager: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.positionManager }),
      multicall: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.multicall }),
      usdc: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc }),
      weth9: Object.freeze({ address: PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.weth9 }),
    }),
  }),
  childRules: Object.freeze([
    Object.freeze({
      childContractId: "pool",
      factoryContractId: "factory",
      lookupFunction: "getPool",
      initCodeHash: UNISWAP_V3_POOL_INIT_CODE_HASH,
      expectedCodeHash: UNISWAP_V3_BASE_SEPOLIA_USDC_WETH_500_POOL_CODE_HASH,
      allowedChildSelectors: Object.freeze(["0x3850c7bd"]),
      allowDirectWrite: false,
    }),
  ]),
  actions: Object.freeze([
    Object.freeze({
      actionId: "swap_usdc_to_weth",
      label: "Swap USDC for WETH (Base Sepolia)",
      description: "Checks allowance, proposes exact-amount USDC approval if needed, quotes via QuoterV2, and swaps on SwapRouter02.",
      maxActionAmountBaseUnits: "50000000",
      steps: Object.freeze([
        Object.freeze({
          stepId: "approve_usdc",
          contractId: "usdc",
          functionName: "approve",
          selector: "0x095ea7b3",
          kind: "write",
          optional: true,
          description: "Approve exact USDC amount for SwapRouter02",
        }),
        Object.freeze({
          stepId: "swap_router",
          contractId: "swapRouter02",
          functionName: "exactInputSingle",
          selector: "0x04e45aaf",
          kind: "write",
          description: "Execute swap on SwapRouter02 with minimum output and deadline",
        }),
      ]),
    }),
  ]),
  writeRules: Object.freeze([
    Object.freeze({
      contractId: "usdc",
      selector: "0x095ea7b3",
      functionName: "approve",
      enabled: true,
      maxAmountBaseUnits: "50000000",
      dailyMaxAmountBaseUnits: "200000000",
      allowedTokens: Object.freeze([`eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc}`]),
    }),
    Object.freeze({
      contractId: "swapRouter02",
      selector: "0x04e45aaf",
      functionName: "exactInputSingle",
      enabled: true,
      maxAmountBaseUnits: "50000000",
      dailyMaxAmountBaseUnits: "200000000",
      allowedTokens: Object.freeze([`eip155:84532/erc20:${PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ADDRESSES.usdc}`]),
      maxSlippageBps: 100,
      maxDeadlineSeconds: 600,
    }),
  ]),
  protocolDailyMaxAmountBaseUnits: "250000000",
  allowPermit2TypedData: false,
});

export const PAYSWAP_CURATED_PROTOCOL_MANIFESTS: readonly PayswapProtocolManifestV1[] = Object.freeze([
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_MANIFEST,
]);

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

export function translateProtocolsToSinglePrivyPolicy(input: {
  readonly policyName: string;
  readonly chainIdNum: number;
  readonly manifests: readonly PayswapProtocolManifestV1[];
  readonly abisByContract?: Readonly<Record<string, Abi>>;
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
    | "mainnet_chain_refused"
    | "forbidden_function_refused";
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
          ...(abiFn ? { abi: Object.freeze([abiFn]) } : {}),
        }),
      ];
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
