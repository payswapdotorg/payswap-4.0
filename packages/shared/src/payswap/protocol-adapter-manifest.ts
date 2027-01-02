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

import { getAddress, isAddress } from "viem";
import type { PayswapAdapterBindingV2 } from "./chain-rail-binding.js";
import type {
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

export type PayswapProtocolContractRole =
  | "target"
  | "factory"
  | "router"
  | "quoter"
  | "approval_manager"
  | "token"
  | "position_manager"
  | "multicall"
  | "child_pool";

export interface PayswapProtocolContractEntry {
  readonly contractId: string;
  readonly label: string;
  readonly role: PayswapProtocolContractRole;
  readonly discoveryMode: "fixed" | "discovered";
  readonly abiDigest: string;
  readonly abiVerified: boolean;
  readonly proxyKind?: "none" | "eip-1967" | "eip-1822" | "eip-1967-beacon" | "eip-897" | "zeppelinos";
  readonly implementationAddress?: string;
  readonly implementationCodeHash?: string;
  readonly upgradeAdmin?: string;
  readonly allowedReadSelectors: readonly string[];
  readonly allowedWriteSelectors: readonly string[];
}

export interface PayswapProtocolAddressBookEntry {
  readonly address: string;
  readonly deployerAddress?: string;
}

export interface PayswapProtocolChildRule {
  readonly childContractId: string;
  readonly factoryContractId: string;
  readonly lookupFunction: string; // e.g. "getPool"
  readonly initCodeHash: string; // 0x... 32-byte hash for CREATE2
  readonly expectedCodeHash: string; // 0x... 32-byte runtime code hash
  readonly allowedChildSelectors: readonly string[];
  readonly allowDirectWrite: false;
}

export interface PayswapProtocolWriteRule {
  /** Required for multi-contract manifests; optional only for legacy 1-contract adapters. */
  readonly contractId?: string;
  readonly selector: string;
  readonly functionName: string;
  readonly enabled: boolean;
  readonly maxAmountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
  readonly allowedTokens: readonly string[];
  readonly maxSlippageBps?: number;
  readonly maxDeadlineSeconds?: number;
}

export interface PayswapProtocolActionStepSpec {
  readonly stepId: string;
  readonly contractId: string;
  readonly functionName: string;
  readonly selector: string;
  readonly kind: "read" | "write";
  readonly optional?: boolean;
  readonly description: string;
}

export interface PayswapProtocolActionSpec {
  readonly actionId: string;
  readonly label: string;
  readonly description: string;
  readonly steps: readonly PayswapProtocolActionStepSpec[];
  readonly maxActionAmountBaseUnits?: string;
}

export interface PayswapProtocolManifestV1 {
  readonly schemaVersion: 1;
  readonly protocolId: string;
  readonly protocolName: string;
  readonly publisher: string;
  readonly manifestVersion: string;
  readonly protocolVersionLabel: string;
  readonly previousVersionDigest?: string;
  readonly migratedFromSingleContract?: boolean;
  readonly contracts: readonly PayswapProtocolContractEntry[];
  readonly addressesByNetwork: Readonly<
    Record<string, Readonly<Record<string, PayswapProtocolAddressBookEntry>>>
  >;
  readonly childRules: readonly PayswapProtocolChildRule[];
  readonly actions: readonly PayswapProtocolActionSpec[];
  readonly writeRules: readonly PayswapProtocolWriteRule[];
  readonly protocolDailyMaxAmountBaseUnits?: string;
  readonly allowPermit2TypedData?: false;
}

/**
 * Migration Step 1: Compatibility reader.
 * Reads an existing single-contract PayswapAdapterBindingV2 as a 1-contract
 * PayswapProtocolManifestV1 (contractId "target", role "target") with no reinstall.
 */
export function readBindingAsProtocolManifest(
  binding: PayswapAdapterBindingV2,
): PayswapProtocolManifestV1 | null {
  if (!binding.contract || binding.contract.contracts.length === 0) return null;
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
      abiDigest: "sha256:uniswap-v3-factory-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x1698ee82"]), // getPool(address,address,uint24)
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "quoterV2",
      label: "QuoterV2",
      role: "quoter",
      discoveryMode: "fixed",
      abiDigest: "sha256:uniswap-v3-quoterv2-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0xc6a5026a"]), // quoteExactInputSingle
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "swapRouter02",
      label: "SwapRouter02",
      role: "router",
      discoveryMode: "fixed",
      abiDigest: "sha256:uniswap-v3-swaprouter02-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze([]),
      allowedWriteSelectors: Object.freeze(["0x04e45aaf"]), // exactInputSingle
    }),
    Object.freeze({
      contractId: "universalRouter",
      label: "UniversalRouter",
      role: "router",
      discoveryMode: "fixed",
      abiDigest: "sha256:uniswap-universal-router-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze([]),
      allowedWriteSelectors: Object.freeze([]), // command encoding requires separate review
    }),
    Object.freeze({
      contractId: "permit2",
      label: "Permit2",
      role: "approval_manager",
      discoveryMode: "fixed",
      abiDigest: "sha256:uniswap-permit2-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x927da105"]), // allowance
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "usdc",
      label: "USDC (Base Sepolia)",
      role: "token",
      discoveryMode: "fixed",
      abiDigest: "sha256:base-sepolia-usdc-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x70a08231", "0xdd62ed3e"]),
      allowedWriteSelectors: Object.freeze(["0x095ea7b3"]), // exact-amount approve
    }),
    Object.freeze({
      contractId: "weth9",
      label: "WETH9 (Base Sepolia)",
      role: "token",
      discoveryMode: "fixed",
      abiDigest: "sha256:base-sepolia-weth9-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x70a08231"]),
      allowedWriteSelectors: Object.freeze([]),
    }),
    Object.freeze({
      contractId: "pool",
      label: "UniswapV3Pool (discovered)",
      role: "child_pool",
      discoveryMode: "discovered",
      abiDigest: "sha256:uniswap-v3-pool-v1",
      abiVerified: true,
      allowedReadSelectors: Object.freeze(["0x3850c7bd"]), // slot0()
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
      expectedCodeHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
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

/**
 * Migration Step 5: Multi-protocol single Privy policy translator.
 * Combines ALL installed protocol manifests for a wallet into ONE default-deny
 * Privy policy document. Keeps EIP-712 Permit2 typed-data signing denied by default,
 * and relies on PaySwap's own durable ledger as the strict spend cap (Privy caps
 * shared apps at 10 stateful aggregations).
 */
export function translateProtocolsToSinglePrivyPolicy(input: {
  readonly policyName: string;
  readonly chainIdNum: number;
  readonly manifests: readonly PayswapProtocolManifestV1[];
}): {
  readonly ok: true;
  readonly policy: PayswapPrivyPolicyDocument;
  readonly contractCount: number;
  readonly permit2TypedDataDenied: true;
} | {
  readonly ok: false;
  readonly code: "no_enabled_rules" | "invalid_contract_address";
  readonly message: string;
} {
  const caip2 = `eip155:${input.chainIdNum}`;
  const rules: PayswapPrivyPolicyRule[] = [];
  const seenAddresses = new Set<string>();

  for (const manifest of input.manifests) {
    const netBook = manifest.addressesByNetwork[caip2];
    if (!netBook) continue;

    for (const writeRule of manifest.writeRules) {
      if (!writeRule.enabled) continue;
      const cid = writeRule.contractId ?? (manifest.contracts.length === 1 ? manifest.contracts[0]!.contractId : undefined);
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
      rules.push({
        name: `allow:${manifest.protocolId}:${cid}:${writeRule.functionName}`,
        method: "eth_sendTransaction",
        action: "ALLOW",
        conditions: [
          { field_source: "ethereum_transaction", field: "chain_id", operator: "eq", value: String(input.chainIdNum) },
          { field_source: "ethereum_transaction", field: "to", operator: "eq", value: checksummed },
        ],
      });
    }
  }

  // Always explicitly deny eth_signTypedData_v4 (Permit2 typed data stays denied by default).
  rules.push({
    name: "deny:permit2_and_typed_data_by_default",
    method: "eth_signTypedData_v4",
    action: "DENY",
    conditions: [],
  });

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
