/**
 * PaySwap P8 — Privy REST client types.
 */
import type { Abi } from "viem";
import type {
  PAYSWAP_PRIVY_CHAIN_ID,
  PayswapContractWritePolicy,
  PayswapPrivyAggregationSpec,
  PayswapPrivyErrorCode,
  PayswapPrivyPolicyDocument,
} from "@zcode/shared/payswap";

export interface PrivyFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

export type PrivyFetchFn = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<PrivyFetchResponse>;

export interface PrivyWalletRecord {
  readonly id: string;
  readonly address: string;
  readonly chain_type: "ethereum";
  readonly policy_ids?: readonly string[];
  readonly owner_id?: string | null;
}

export interface PrivyTransactionRecord {
  readonly id: string;
  readonly wallet_id?: string;
  readonly status: string;
  readonly hash?: string;
  readonly caip2?: string;
  readonly to?: string;
  readonly data?: string;
  readonly idempotency_key?: string;
}

export type PrivyConnectionCheckResult =
  | {
      readonly ok: true;
      readonly walletCount: number;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly status?: number;
      readonly message: string;
    };

export type PrivySendTransactionResult =
  | {
      readonly ok: true;
      readonly transactionId: string;
      readonly hash: string;
      readonly caip2: typeof PAYSWAP_PRIVY_CHAIN_ID;
      readonly idempotencyKey: string;
      readonly alreadySubmitted: boolean;
      readonly attempts: number;
    }
  | {
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly status?: number;
      readonly message: string;
      readonly mayHaveSubmitted: boolean;
      readonly idempotencyKey: string;
      readonly attempts: number;
    };

export interface PrivyCustodianTransport {
  readonly privyRequest: (input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly appId: string;
    readonly secretSlot: string;
    readonly authSlot?: string;
    readonly idempotencyKey?: string;
    readonly body?: string;
    readonly sign?: boolean;
  }) => Promise<{ status: number; body: string }>;
  readonly secretSlot: string;
  readonly authKeySlot: string;
}

export interface PrivyRestClientOptions {
  readonly appId: string;
  readonly appSecret?: string;
  readonly authPrivateKey?: string;
  readonly custodianTransport?: PrivyCustodianTransport;
  readonly baseUrl?: string;
  readonly fetchFn?: PrivyFetchFn;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly generateIdempotencyKey?: () => string;
  readonly requestExpiryWindowMs?: number;
}

export interface PrivyRestClient {
  checkConnection(): Promise<PrivyConnectionCheckResult>;
  listWallets(limit?: number): Promise<readonly PrivyWalletRecord[]>;
  getWallet(walletId: string): Promise<PrivyWalletRecord | null>;
  createAggregation(
    spec: PayswapPrivyAggregationSpec,
    idempotencyKey?: string,
  ): Promise<{ readonly id: string }>;
  createPolicy(
    policy: PayswapPrivyPolicyDocument,
    idempotencyKey?: string,
  ): Promise<{ readonly id: string }>;
  createWallet(input: {
    readonly policyIds: readonly string[];
    readonly ownerId?: string;
    readonly displayName?: string;
    readonly externalId?: string;
    readonly idempotencyKey?: string;
  }): Promise<PrivyWalletRecord>;
  ensureWalletWithPolicy(input: {
    readonly policyName: string;
    readonly chainId: string;
    readonly contractAddress: string;
    readonly abi: Abi;
    readonly writePolicy: PayswapContractWritePolicy;
    readonly abiVerified?: boolean;
    readonly existingWalletId?: string;
    readonly ownerId?: string;
    readonly displayName?: string;
  }): Promise<{
    readonly wallet: PrivyWalletRecord;
    readonly policyId: string;
    readonly aggregationIds: readonly string[];
    readonly created: boolean;
  }>;
  getTransaction(transactionId: string): Promise<PrivyTransactionRecord | null>;
  listWalletTransactions(
    walletId: string,
    limit?: number,
  ): Promise<readonly PrivyTransactionRecord[]>;
  sendEthTransaction(input: {
    readonly walletId: string;
    readonly chainId: number;
    readonly to: string;
    readonly data: string;
    readonly value?: string;
    readonly idempotencyKey?: string;
    readonly maxRetries?: number;
  }): Promise<PrivySendTransactionResult>;
}
