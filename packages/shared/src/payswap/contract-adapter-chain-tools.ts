/**
 * PaySwap P8 — Closed-set New Task tool contracts for wallet, contract read/write,
 * and network-addition proposals (all gated behind PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1).
 *
 * Pure types & constants only (Node-free, browser-safe).
 * Live writes remain off by default behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1.
 */

import type { PayswapContractTypedIntent } from "./contract-adapter-abi.js";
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
  "payswap_protocol_describe",
  "payswap_protocol_read",
  "payswap_protocol_plan_action",
  "payswap_protocol_action_status",
] as const);

export type PayswapChainTaskToolName = (typeof PAYSWAP_CHAIN_TASK_TOOL_NAMES)[number];

export interface PayswapContractReadToolRequest {
  readonly tool: "contract_read";
  readonly providerId: string;
  readonly chainId?: string;
  readonly intent: PayswapContractTypedIntent;
  readonly blockTag?: string;
}

export interface PayswapContractProposeWriteToolRequest {
  readonly tool: "contract_propose_write";
  readonly providerId: string;
  readonly chainId?: string;
  readonly intent: PayswapContractTypedIntent;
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
}

export interface PayswapProtocolDescribeToolRequest {
  readonly tool: "protocol_describe";
  readonly protocolId?: string;
}

export interface PayswapProtocolReadToolRequest {
  readonly tool: "protocol_read";
  readonly protocolId: string;
  readonly chainId?: string;
  readonly contractId: string;
  readonly functionName: string;
  readonly args: readonly unknown[];
  readonly blockTag?: string;
  readonly childPoolLookup?: {
    readonly tokenA: string;
    readonly tokenB: string;
    readonly fee: number;
  };
}

export interface PayswapProtocolPlanActionToolRequest {
  readonly tool: "protocol_plan_action";
  readonly protocolId: string;
  readonly actionId: string;
  readonly chainId?: string;
  readonly stepIntents: readonly {
    readonly stepId: string;
    readonly args: readonly unknown[];
    readonly valueBaseUnits?: string;
    readonly tokenCaip19?: string;
    readonly deadlineUnixSeconds?: number | string;
  }[];
}

export interface PayswapProtocolActionStatusToolRequest {
  readonly tool: "protocol_action_status";
  readonly bundleDigest?: string;
}

export type PayswapChainTaskToolRequest =
  | PayswapWalletToolRequest
  | PayswapContractReadToolRequest
  | PayswapContractProposeWriteToolRequest
  | PayswapNetworkProposeAddToolRequest
  | PayswapProtocolDescribeToolRequest
  | PayswapProtocolReadToolRequest
  | PayswapProtocolPlanActionToolRequest
  | PayswapProtocolActionStatusToolRequest;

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
      readonly ok: true;
      readonly tool: "protocol_describe";
      readonly protocols: readonly unknown[];
    }
  | {
      readonly ok: true;
      readonly tool: "protocol_read";
      readonly protocolId: string;
      readonly chainId: string;
      readonly contractId: string;
      readonly contractAddress: string;
      readonly functionName: string;
      readonly selector: string;
      readonly rawResult: string;
      readonly decodedResult: unknown;
    }
  | {
      readonly ok: true;
      readonly tool: "protocol_plan_action";
      readonly approvalRequired: true;
      readonly bundleDigest: string;
      readonly executionMode: "eip5792_atomic_batch" | "sequential_confirmed";
      readonly totalAmountBaseUnits: string;
      readonly totalEstimatedFeeBaseUnits: string;
      readonly approvalCard: unknown;
      readonly stepPlans: readonly unknown[];
    }
  | {
      readonly ok: true;
      readonly tool: "protocol_action_status";
      readonly bundle?: unknown;
      readonly bundles?: readonly unknown[];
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

export const PAYSWAP_MODEL_SENDER_FIELDS = Object.freeze([
  "fromAddress", "from", "sender", "senderAddress", "owner", "ownerAddress",
  "ownAddress", "walletAddress", "accountAddress", "payerAddress", "account",
]);
const MODEL_SENDER_FIELD_SET = new Set(PAYSWAP_MODEL_SENDER_FIELDS.map((f) => f.toLowerCase()));

/**
 * Detect model-supplied sender/owner metadata. Contract ABI arguments (intent.args and
 * stepIntents[].args) are not inspected here: they are function arguments, not the transaction sender.
 */
export function refusePayswapModelSenderField(request: { readonly tool: string }): {
  readonly ok: false;
  readonly tool: string;
  readonly code: "model_sender_not_allowed";
  readonly message: string;
} | null {
  const field = findPayswapModelSenderField(request);
  return field
    ? {
        ok: false,
        tool: request?.tool ?? "unknown",
        code: "model_sender_not_allowed",
        message: 'The field "' + field + '" is not accepted. The desktop host always uses the configured Privy wallet.',
      }
    : null;
}

export function findPayswapModelSenderField(request: unknown): string | null {
  const objects: unknown[] = [request];
  if (request && typeof request === "object") {
    const r = request as Record<string, unknown>;
    objects.push(r.intent);
    if (Array.isArray(r.stepIntents)) objects.push(...r.stepIntents);
  }
  for (const obj of objects) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    for (const key of Object.keys(obj)) {
      if (MODEL_SENDER_FIELD_SET.has(key.replace(/[_-]/g, "").toLowerCase())) return key;
    }
  }
  return null;
}
