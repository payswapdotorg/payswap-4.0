/**
 * PaySwap P8 — Smart-contract adapter authoring IPC contract (opt-in gated).
 *
 * Pure types & constants shared between desktop main, preload, platform bridge, and renderer.
 * Zero I/O, zero node-only imports.
 */

import type {
  PayswapContractAbiSource,
  PayswapContractProxyKind,
  PayswapContractVerificationPolicy,
} from "./contract-adapter-binding.js";
import type { PayswapContractWriteRiskFlag } from "./contract-adapter-abi.js";
import type { PayswapContractAlertRule } from "./contract-adapter-alerts.js";
import type {
  PayswapPrivyConfigStatus,
  PayswapPrivyErrorCode,
} from "./contract-adapter-privy.js";
import type {
  PayswapCuratedEvmNetwork,
  PayswapEip3085NetworkInput,
  PayswapNetworkValidationCheck,
  PayswapNetworkValidationResult,
  PayswapSavedEvmNetwork,
} from "./evm-network-registry.js";

export const PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL =
  "payswap:contract-adapter-draft" as const;

/**
 * Explicit opt-in environment variable required to expose the "Create from contract address"
 * Settings flow. Off by default so existing users see zero UI changes until M2–M5 are green.
 */
export const PAYSWAP_CONTRACT_ADAPTER_UI_ENV =
  "PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI" as const;

export interface PayswapContractAdapterChainOption {
  readonly id: string;
  readonly label: string;
  readonly rpcUrl: string;
  readonly defaultTokenCaip19: string;
}

/**
 * Reviewed testnet chains available for contract-address authoring (sourced from the chain-rail catalogue).
 * Base Sepolia only for now.
 */
export const PAYSWAP_CONTRACT_ADAPTER_CHAINS: readonly PayswapContractAdapterChainOption[] =
  Object.freeze([
    Object.freeze({
      id: "eip155:84532",
      label: "Base Sepolia (eip155:84532)",
      rpcUrl: "https://sepolia.base.org",
      defaultTokenCaip19:
        "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    }),
  ]);

export interface PayswapContractUiFunctionSummary {
  readonly name: string;
  readonly signature: string;
  readonly selector: string;
  readonly stateMutability: "view" | "pure" | "nonpayable";
  readonly staticCallOnly?: true;
}

export interface PayswapContractUiEventSummary {
  readonly name: string;
  readonly signature: string;
  readonly topic0: string;
  readonly indexedAddressParams?: readonly string[];
}

export interface PayswapContractUiWriteSummary {
  readonly name: string;
  readonly signature: string;
  readonly selector: string;
  readonly stateMutability: "nonpayable" | "payable";
  readonly enabledByDefault: false;
  readonly riskFlags: readonly PayswapContractWriteRiskFlag[];
  readonly slippageRelevant: boolean;
  readonly recipientParam?: string;
}

export interface PayswapContractWriteRuleDraftInput {
  readonly selector: string;
  readonly functionName: string;
  readonly maxAmountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
  readonly allowedTokens: readonly string[];
  readonly maxSlippageBps?: number;
  readonly recipientMustBeOwnAddress?: boolean;
}

export type PayswapContractAdapterDraftRequest =
  | { readonly kind: "status" }
  | {
      readonly kind: "inspect";
      readonly chainId: string;
      readonly contractAddress: string;
      readonly verificationPolicy?: PayswapContractVerificationPolicy;
    }
  | {
      readonly kind: "exportDraft";
      readonly chainId: string;
      readonly contractAddress: string;
      readonly providerId: string;
      readonly publisher: string;
      readonly version: string;
      readonly label?: string;
      readonly ownAddress?: string;
      readonly enabledWrites: readonly PayswapContractWriteRuleDraftInput[];
      readonly alertEventTopics?: readonly string[];
    }
  | { readonly kind: "privyStatus" }
  | {
      readonly kind: "privySaveAndCheck";
      readonly appId: string;
      readonly appSecret: string;
      readonly authPrivateKey: string;
    }
  | { readonly kind: "privyClearCredentials" }
  | { readonly kind: "privyManagedSendOtp"; readonly email: string }
  | {
      readonly kind: "privyManagedVerifyOtp";
      readonly challengeId: string;
      readonly email: string;
      readonly code: string;
    }
  | { readonly kind: "alertList" }
  | {
      readonly kind: "alertCreate";
      readonly rule: {
        readonly alertId?: string;
        readonly providerId: string;
        readonly chainId: string;
        readonly contractAddress: string;
        readonly eventName: string;
        readonly topic0: string;
        readonly enabled?: boolean;
      };
    }
  | { readonly kind: "alertRemove"; readonly alertId: string }
  | { readonly kind: "alertPollNow" }
  | { readonly kind: "networkList" }
  | {
      readonly kind: "networkValidate";
      readonly input: PayswapEip3085NetworkInput;
    }
  | {
      readonly kind: "networkSave";
      readonly input: PayswapEip3085NetworkInput;
    }
  | {
      readonly kind: "networkApprovePolicy";
      readonly chainIdNum: number;
      readonly allowReads: boolean;
      readonly allowContractWrites?: boolean;
      readonly allowWalletWrites?: boolean;
      readonly dailySpendCapBaseUnits?: string;
      readonly explicitApprovalConfirmed: boolean;
    }
  | {
      readonly kind: "networkUpdateRpc";
      readonly chainIdNum: number;
      readonly rpcUrls: readonly string[];
    }
  | {
      readonly kind: "networkSetEnabled";
      readonly chainIdNum: number;
      readonly enabled: boolean;
    }
  | {
      readonly kind: "protocolInspectContract";
      readonly chainId: string;
      readonly contractAddress: string;
    }
  | {
      readonly kind: "protocolExportDraft";
      readonly chainId: string;
      readonly providerId: string;
      readonly publisher: string;
      readonly version: string;
      readonly protocolId: string;
      readonly protocolName: string;
      readonly protocolVersionLabel: string;
      readonly ownAddress?: string;
      readonly contracts: readonly {
        readonly contractId: string;
        readonly label?: string;
        readonly role: string;
        readonly discoveryMode?: "fixed" | "discovered";
        readonly address?: string;
        readonly addressesByNetwork?: Readonly<Record<string, string>>;
        readonly deployerAddress?: string;
      }[];
      readonly childRules?: readonly Record<string, unknown>[];
      readonly actions?: readonly Record<string, unknown>[];
      readonly writeRules: readonly {
        readonly contractId: string;
        readonly selector: string;
        readonly functionName: string;
        readonly maxAmountBaseUnits: string;
        readonly dailyMaxAmountBaseUnits: string;
        readonly allowedTokens: readonly string[];
        readonly maxSlippageBps?: number;
        readonly maxDeadlineSeconds?: number;
      }[];
      readonly protocolDailyMaxAmountBaseUnits?: string;
    }  | {
      readonly kind: "networkRemove";
      readonly chainIdNum: number;
    };

export type PayswapContractAdapterDraftRefusalCode =
  | "disabled"
  | "unauthorized_origin"
  | "unsupported_chain"
  | "invalid_contract_address"
  | "unverified_contract_refused"
  | "unverified_contract_write_refused"
  | "unlimited_approval_forbidden"
  | "invalid_write_policy"
  | "invalid_provider_identity"
  | "unknown_write_function"
  | "invalid_abi"
  | "invalid_binding"
  | "unavailable"
  | "invalid_protocol_manifest";

export type PayswapContractAdapterDraftResponse =
  | {
      readonly kind: "status";
      readonly enabled: boolean;
      readonly chains: readonly PayswapContractAdapterChainOption[];
    }
  | {
      readonly kind: "inspected";
      readonly chainId: string;
      readonly contractAddress: string;
      readonly proxyKind: PayswapContractProxyKind;
      readonly implementationAddress?: string;
      readonly abiVerified: boolean;
      readonly abiSource: PayswapContractAbiSource;
      readonly contractName?: string;
      readonly readFunctions: readonly PayswapContractUiFunctionSummary[];
      readonly events: readonly PayswapContractUiEventSummary[];
      readonly writeCandidates: readonly PayswapContractUiWriteSummary[];
    }
  | {
      readonly kind: "exported";
      readonly filename: string;
      readonly draftJson: string;
      readonly bindingDigest: string;
      readonly enabledWriteCount: number;
      readonly manifestDigest?: string;
      readonly contractCount?: number;
    }
  | {
      readonly kind: "privyStatus";
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly kind: "privyCheckResult";
      readonly ok: true;
      readonly walletCount: number;
      readonly message: string;
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly kind: "privyCheckResult";
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly message: string;
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly kind: "privyCleared";
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly kind: "privyManagedOtpSent";
      readonly ok: true;
      readonly challengeId: string;
      readonly message: string;
    }
  | {
      readonly kind: "privyManagedOtpSent";
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly message: string;
    }
  | {
      readonly kind: "privyManagedVerified";
      readonly ok: true;
      readonly status: PayswapPrivyConfigStatus;
      readonly message: string;
    }
  | {
      readonly kind: "privyManagedVerified";
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly message: string;
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly kind: "alertListResult";
      readonly rules: readonly PayswapContractAlertRule[];
      readonly pollerRunning: boolean;
    }
  | {
      readonly kind: "alertMutateResult";
      readonly ok: true;
      readonly rule?: PayswapContractAlertRule;
      readonly removed?: boolean;
      readonly pollerRunning: boolean;
    }
  | {
      readonly kind: "alertMutateResult";
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "alertPollResult";
      readonly ok: boolean;
      readonly summary: unknown | null;
    }
  | {
      readonly kind: "networkListResult";
      readonly saved: readonly PayswapSavedEvmNetwork[];
      readonly curated: readonly PayswapCuratedEvmNetwork[];
    }
  | {
      readonly kind: "networkValidateResult";
      readonly result: PayswapNetworkValidationResult;
    }
  | {
      readonly kind: "networkSaveResult";
      readonly ok: true;
      readonly network: PayswapSavedEvmNetwork;
      readonly checks: readonly PayswapNetworkValidationCheck[];
    }
  | {
      readonly kind: "networkSaveResult";
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly checks: readonly PayswapNetworkValidationCheck[];
    }
  | {
      readonly kind: "networkApproveResult";
      readonly ok: true;
      readonly network: PayswapSavedEvmNetwork;
      readonly notice?: string;
    }
  | {
      readonly kind: "networkApproveResult";
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "networkUpdateRpcResult";
      readonly ok: true;
      readonly network: PayswapSavedEvmNetwork;
      readonly reapprovalRequired: true;
    }
  | {
      readonly kind: "networkUpdateRpcResult";
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly checks?: readonly PayswapNetworkValidationCheck[];
    }
  | {
      readonly kind: "networkMutateResult";
      readonly ok: true;
      readonly network?: PayswapSavedEvmNetwork;
    }
  | {
      readonly kind: "networkMutateResult";
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapContractAdapterDraftRefusalCode;
      readonly message: string;
    };

export type PayswapContractAdapterDraftRpc = (
  request: PayswapContractAdapterDraftRequest,
) => Promise<PayswapContractAdapterDraftResponse>;
