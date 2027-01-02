/**
 * PaySwap P8 — Closed-set New Task tool contracts for wallet, contract read/write,
 * and network-addition proposals (all gated behind PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1).
 *
 * Pure types & constants only (Node-free, browser-safe).
 * Live writes remain off by default behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1.
 */

import type { Abi } from "viem";
import type { PayswapContractTypedIntent } from "./contract-adapter-abi.js";
import type { PayswapUnverifiedContractPolicy } from "./contract-adapter-write-policy-types.js";
import type { PayswapErc7730DisplayMetadata } from "./contract-adapter-approval.js";
import type { PayswapWalletToolRequest, PayswapWalletToolResponse } from "./contract-adapter-wallet-tools.js";

export const PAYSWAP_CHAIN_TASK_TOOL_NAMES = Object.freeze([
  "payswap_wallet_status",
  "payswap_wallet_balances",
  "payswap_wallet_propose_transfer",
  "payswap_wallet_create_payment_request",
  "payswap_wallet_recent_activity",
  "payswap_contract_read",
  "payswap_contract_propose_write",
  "payswap_network_propose_add",
] as const);

export type PayswapChainTaskToolName = (typeof PAYSWAP_CHAIN_TASK_TOOL_NAMES)[number];

export interface PayswapContractReadToolRequest {
  readonly tool: "contract_read";
  readonly chainId?: string;
  readonly rpcUrl?: string;
  readonly abi: Abi;
  readonly intent: PayswapContractTypedIntent;
  readonly blockTag?: string;
  readonly abiVerified?: boolean;
  readonly unverifiedPolicy?: PayswapUnverifiedContractPolicy;
  readonly staticCallReadSelectors?: readonly string[];
  readonly allowStaticCallNonpayable?: boolean;
}

export interface PayswapContractProposeWriteToolRequest {
  readonly tool: "contract_propose_write";
  readonly providerId: string;
  readonly chainId?: string;
  readonly rpcUrl?: string;
  /** UTF-8 JSON sent over the tool protocol, or the canonical bytes used in-process. */
  readonly bindingBytes: string | Uint8Array;
  readonly abi: Abi;
  readonly intent: PayswapContractTypedIntent;
  readonly fromAddress: string;
  readonly tokenAddress?: string;
  readonly amountBaseUnits?: string;
  readonly slippageBps?: number;
  readonly erc7730?: PayswapErc7730DisplayMetadata;
}

export interface PayswapNetworkProposeAddToolRequest {
  readonly tool: "network_propose_add";
  readonly chainId: number | string;
  readonly chainName?: string;
  readonly nativeCurrency?: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls?: readonly string[];
  readonly blockExplorerUrls?: readonly string[];
  readonly iconUrls?: readonly string[];
  readonly testnetConfirmed?: boolean;
}

export type PayswapChainTaskToolRequest =
  | PayswapWalletToolRequest
  | PayswapContractReadToolRequest
  | PayswapContractProposeWriteToolRequest
  | PayswapNetworkProposeAddToolRequest;

export type PayswapChainTaskToolResponse =
  | PayswapWalletToolResponse
  | {
      readonly ok: true;
      readonly tool: "contract_read";
      readonly chainId: string;
      readonly selector: string;
      readonly rawResult: string;
      readonly decoded: unknown;
    }
  | {
      readonly ok: true;
      readonly tool: "contract_propose_write";
      readonly approvalRequired: true;
      readonly liveWritesEnabled: boolean;
      readonly chainId: string;
      readonly callDigest: string;
      readonly approvalCard: unknown;
      readonly dailySpentBeforeBaseUnits: string;
      readonly dailyMaxAmountBaseUnits: string;
      readonly utcDate: string;
    }
  | {
      readonly ok: true;
      readonly tool: "network_propose_add";
      readonly approvalRequired: true;
      readonly saved: false;
      readonly policyExtended: false;
      readonly proposal: unknown;
      readonly userMessage: string;
    }
  | {
      readonly ok: false;
      readonly tool: string;
      readonly code: string;
      readonly message: string;
    };

export function isPayswapContractAdapterFlagEnabled(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return env.PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI === "1";
}
