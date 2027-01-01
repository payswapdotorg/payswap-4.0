/**
 * PaySwap P8 — Opt-in smart-contract adapter host catalogue (Catalogue v3) & verified
 * Base Sepolia testnet example packages.
 *
 * Official Base Sepolia (chainId 84532 / CAIP-2 eip155:84532) contract addresses:
 * - Circle USDC: 0x036CbD53842c5426634e7929541eC2318f3dCF7e
 *   Source: https://developers.circle.com/stablecoins/usdc-contract-addresses
 * - Uniswap V3 QuoterV2: 0xC5290058841028F1614F3A6F0F5816cAd0df5E27
 *   Source: https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
 * - WETH9 (Base Sepolia): 0x4200000000000000000000000000000000000006
 *   Source: https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
 *
 * Uses type-only imports from `@zcode/shared/payswap` so Node-only offline packaging tools
 * (`scripts/payswap/sandbox-package.mjs`) can import the compiled JS directly.
 */

import { createHash } from "node:crypto";
import { toEventSelector, toFunctionSelector, type Abi, type AbiEvent, type AbiFunction } from "viem";
import type { PayswapAdapterBindingV2, PayswapAdapterDestination } from "@zcode/shared/payswap";

// Verified Base Sepolia USDC address — https://developers.circle.com/stablecoins/usdc-contract-addresses
export const BASE_SEPOLIA_USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
// Verified Base Sepolia Uniswap V3 QuoterV2 address — https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
export const BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS =
  "0xC5290058841028F1614F3A6F0F5816cAd0df5E27" as const;
// Verified Base Sepolia WETH9 address — https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
export const BASE_SEPOLIA_WETH9_ADDRESS = "0x4200000000000000000000000000000000000006" as const;

/** Reviewed Uniswap V3 QuoterV2 nonpayable quote selectors safe for static eth_call only. */
export const BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS = Object.freeze([
  "0xc6a5026a", // quoteExactInputSingle
  "0xcdca1753", // quoteExactInput
  "0xbd21704a", // quoteExactOutputSingle
  "0x2f80bb1d", // quoteExactOutput
] as const);

export const REVIEWED_STATIC_CALL_READ_SELECTORS_BY_CONTRACT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [`eip155:84532:${BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS.toLowerCase()}`]:
    BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
});

export function getReviewedStaticCallReadSelectors(
  chainId: string,
  contractAddress: string,
): readonly string[] {
  return REVIEWED_STATIC_CALL_READ_SELECTORS_BY_CONTRACT[`${chainId}:${contractAddress.toLowerCase()}`] ?? [];
}

export const BASE_SEPOLIA_USDC_ERC20_ABI: Abi = [
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
  {
    type: "function",
    name: "totalSupply",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Approval",
    anonymous: false,
    inputs: [
      { name: "owner", type: "address", indexed: true },
      { name: "spender", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

export const BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI: Abi = [
  {
    type: "function",
    name: "factory",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "WETH9",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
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
] as const;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function extractAbiMeta(abi: Abi, staticCallReadSelectors: readonly string[] = []) {
  const staticSet = new Set(staticCallReadSelectors.map((sel) => sel.toLowerCase()));
  const readSelectors = abi
    .filter(
      (i): i is AbiFunction =>
        i.type === "function" &&
        (i.stateMutability === "view" ||
          i.stateMutability === "pure" ||
          (i.stateMutability === "nonpayable" && staticSet.has(toFunctionSelector(i).toLowerCase()))),
    )
    .map((fn) => toFunctionSelector(fn).toLowerCase());
  const eventTopics = abi
    .filter((i): i is AbiEvent => i.type === "event")
    .map((ev) => toEventSelector(ev).toLowerCase());
  return {
    abiDigest: `sha256:${sha256Hex(canonicalJson(abi))}`,
    readSelectors: Object.freeze(readSelectors),
    eventTopics: Object.freeze(eventTopics),
  };
}

const usdcMeta = extractAbiMeta(BASE_SEPOLIA_USDC_ERC20_ABI);
const quoterMeta = extractAbiMeta(
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_ABI,
  BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
);

export const PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING: PayswapAdapterBindingV2 = Object.freeze({
  schemaVersion: 2,
  providerId: "example-contract.base-sepolia-usdc",
  rail: Object.freeze({
    family: "evm",
    chainId: "eip155:84532",
    asset: `eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`,
    assetSymbol: "USDC",
    assetDecimals: 6,
    accountingCurrency: "USD",
    accountingMinorUnitExponent: 2,
    custody: "custodial-provider-api",
    custodyProvider: "circle-wallets-developer-controlled",
    merchantIdentity: "signed-message-proof-of-control",
    collection: Object.freeze({
      addressMode: "unique-deposit-address-per-request",
      requestFormat: "eip681",
      expiresAfterSeconds: 1800,
    }),
    finality: Object.freeze({
      rule: "confirmations",
      minConfirmations: 12,
      reorgPolicy: "revert-to-pending-and-recheck",
    }),
    refund: Object.freeze({
      destination: "original-payer-address",
      allowDestinationOverride: false,
      feeAsset: "ETH",
      maxFeeBaseUnits: "500000000000000",
    }),
    infrastructure: Object.freeze(["sepolia.base.org", "sourcify.dev"]),
  }),
  contract: Object.freeze({
    protocol: "erc20",
    environment: "testnet",
    verificationPolicy: "require-verified",
    contracts: Object.freeze([
      Object.freeze({
        label: "Circle USDC (Base Sepolia)",
        address: BASE_SEPOLIA_USDC_ADDRESS,
        proxyKind: "eip-1967",
        abiDigest: usdcMeta.abiDigest,
        abiVerified: true,
        abiSource: "sourcify",
        readSelectors: usdcMeta.readSelectors,
        eventTopics: usdcMeta.eventTopics,
        // Reviewed alert topics: Transfer(address,address,uint256) enabled for on-chain alerts.
        alertEventTopics: Object.freeze(["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]),
        // Only transfer(address,uint256) (0xa9059cbb) is enabled; approve remains OFF by default.
        allowedWriteSelectors: Object.freeze(["0xa9059cbb"]),
      }),
    ]),
    allowlistedTokens: Object.freeze([`eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`]),
    approvalPolicy: Object.freeze({
      unlimitedApprovalForbidden: true as const,
      preferPermit2SignatureTransfer: true,
      maxPermitExpirySeconds: 900,
    }),
    executionGuards: Object.freeze({
      requireSimulationBeforeCard: true as const,
      maxFeeBaseUnits: "500000000000000",
    }),
    writePolicy: Object.freeze({
      unverifiedPolicy: "refuse_all" as const,
      ownAddress: "0x0000000000000000000000000000000000000000",
      allowedTokens: Object.freeze([`eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`]),
      rules: Object.freeze([
        Object.freeze({
          enabled: true,
          selector: "0xa9059cbb",
          functionName: "transfer",
          maxAmountBaseUnits: "50000000",
          dailyMaxAmountBaseUnits: "200000000",
          allowedTokens: Object.freeze([`eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`]),
        }),
      ]),
    }),
  }),
});

export const PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING: PayswapAdapterBindingV2 = Object.freeze({
  schemaVersion: 2,
  providerId: "example-contract.base-sepolia-uniswap-quoter",
  rail: Object.freeze({
    family: "evm",
    chainId: "eip155:84532",
    asset: `eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`,
    assetSymbol: "USDC",
    assetDecimals: 6,
    accountingCurrency: "USD",
    accountingMinorUnitExponent: 2,
    custody: "custodial-provider-api",
    custodyProvider: "circle-wallets-developer-controlled",
    merchantIdentity: "signed-message-proof-of-control",
    collection: Object.freeze({
      addressMode: "unique-deposit-address-per-request",
      requestFormat: "eip681",
      expiresAfterSeconds: 1800,
    }),
    finality: Object.freeze({
      rule: "confirmations",
      minConfirmations: 12,
      reorgPolicy: "revert-to-pending-and-recheck",
    }),
    refund: Object.freeze({
      destination: "original-payer-address",
      allowDestinationOverride: false,
      feeAsset: "ETH",
      maxFeeBaseUnits: "500000000000000",
    }),
    infrastructure: Object.freeze(["sepolia.base.org", "sourcify.dev"]),
  }),
  contract: Object.freeze({
    protocol: "uniswap-v3",
    environment: "testnet",
    verificationPolicy: "require-verified",
    contracts: Object.freeze([
      Object.freeze({
        label: "Uniswap V3 QuoterV2 (Base Sepolia)",
        address: BASE_SEPOLIA_UNISWAP_QUOTER_V2_ADDRESS,
        proxyKind: "none",
        abiDigest: quoterMeta.abiDigest,
        abiVerified: true,
        abiSource: "sourcify",
        readSelectors: quoterMeta.readSelectors,
        staticCallReadSelectors: BASE_SEPOLIA_UNISWAP_QUOTER_V2_STATIC_READ_SELECTORS,
        eventTopics: quoterMeta.eventTopics,
        // Read-only quote adapter: zero write selectors enabled.
        allowedWriteSelectors: Object.freeze([]),
      }),
    ]),
    allowlistedTokens: Object.freeze([
      `eip155:84532/erc20:${BASE_SEPOLIA_USDC_ADDRESS}`,
      `eip155:84532/erc20:${BASE_SEPOLIA_WETH9_ADDRESS}`,
    ]),
    approvalPolicy: Object.freeze({
      unlimitedApprovalForbidden: true as const,
      preferPermit2SignatureTransfer: true,
      maxPermitExpirySeconds: 900,
    }),
    executionGuards: Object.freeze({
      requireSimulationBeforeCard: true as const,
      maxFeeBaseUnits: "500000000000000",
      maxSlippageBps: 50,
      maxDeadlineSeconds: 180,
    }),
  }),
});

export const PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES: Uint8Array = new TextEncoder().encode(
  JSON.stringify(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING),
);

export const PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES: Uint8Array = new TextEncoder().encode(
  JSON.stringify(PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING),
);

export const PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS: readonly PayswapAdapterDestination[] =
  Object.freeze([
    Object.freeze({
      providerId: "example-contract.base-sepolia-usdc",
      bindingDigest: sha256Hex(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES),
      service: "Circle USDC Smart Contract (Base Sepolia)",
      destinations: Object.freeze([
        "Base Sepolia RPC (sepolia.base.org)",
        "Sourcify Verification API (sourcify.dev)",
      ]),
      domains: Object.freeze(["sepolia.base.org", "sourcify.dev"]),
      simulated: false,
    }),
    Object.freeze({
      providerId: "example-contract.base-sepolia-uniswap-quoter",
      bindingDigest: sha256Hex(PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES),
      service: "Uniswap V3 QuoterV2 Smart Contract (Base Sepolia)",
      destinations: Object.freeze([
        "Base Sepolia RPC (sepolia.base.org)",
        "Sourcify Verification API (sourcify.dev)",
      ]),
      domains: Object.freeze(["sepolia.base.org", "sourcify.dev"]),
      simulated: false,
    }),
  ]);
