/**
 * PaySwap P8 — "Create from contract address" adapter draft generator.
 *
 * Given a pasted smart-contract address and chain:
 * 1. Resolves proxies (EIP-1967, beacon, EIP-1822, EIP-897) to the implementation.
 * 2. Fetches the verified ABI from Sourcify v2 (with block-explorer fallback).
 * 3. Classifies functions: view/pure + events -> read operations (enabled right away);
 *    nonpayable/payable -> write candidates (OFF by default unless explicitly opted in).
 * 4. Enforces unverified contract policy (writes unconditionally refused; reads refused
 *    under `require-verified`).
 * 5. Produces a PaySwap v1 definition + binding v2 (with `contract` profile block)
 *    ready for reviewer signing via `scripts/payswap/sandbox-package.mjs`.
 */

import { getAddress, isAddress, type Abi } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  classifyContractAbi,
  parsePayswapAdapterBinding,
  sha256PrefixedHex,
  type PayswapAdapterBindingV2,
  type PayswapClassifiedContractAbi,
  type PayswapContractProfileBlock,
  type PayswapContractVerificationPolicy,
  type PayswapContractWritePolicy,
  type PayswapContractWriteRule,
  type PayswapExtensionProviderId,
} from "@zcode/shared/payswap";
import {
  fetchVerifiedContractAbi,
  type PayswapContractHttpClient,
  type PayswapContractRpcClient,
  type PayswapProxyResolution,
} from "./abiFetcher.js";

export interface CreateContractAdapterDraftInput {
  readonly chainId: string; // e.g. "eip155:84532"
  readonly contractAddress: string;
  readonly providerId: PayswapExtensionProviderId;
  readonly publisher: string;
  readonly version?: string;
  readonly label?: string;
  readonly protocol?: string;
  readonly verificationPolicy?: PayswapContractVerificationPolicy;
  /** Reviewed, signed static-call read selectors (e.g. Uniswap QuoterV2). Never inferred by name. */
  readonly staticCallReadSelectors?: readonly string[];
  /** Reviewed, signed event topic0s allowlisted for on-chain alerts. Empty/omitted by default. */
  readonly alertEventTopics?: readonly string[];
  /** Write function names or 4-byte selectors explicitly ticked ON by the user. Empty by default. */
  readonly enabledWriteFunctions?: readonly string[];
  /** Explicit per-function write policy rules to embed inside the signed binding.contract.writePolicy. */
  readonly writePolicyRules?: readonly PayswapContractWriteRule[];
  /** Optional custom ABI for unverified read-only testing when verificationPolicy is allow-unverified-read-only. */
  readonly unverifiedFallbackAbi?: Abi;
  readonly allowlistedTokens?: readonly string[];
  readonly maxFeeBaseUnits?: string;
  readonly ownAddress?: string;
  readonly infrastructureHosts?: readonly string[];
  readonly httpClient: PayswapContractHttpClient;
  readonly rpcClient: PayswapContractRpcClient;
  readonly sourcifyBaseUrl?: string;
  readonly explorerBaseUrl?: string;
}

export interface PayswapContractAdapterDraftBundle {
  readonly definition: {
    readonly schemaVersion: 1;
    readonly publisher: string;
    readonly providerId: PayswapExtensionProviderId;
    readonly version: string;
    readonly requestedOperations: readonly {
      readonly operation: "payment_objects.read" | "transfers.create";
      readonly environment: "sandbox";
      readonly profile: "contract-call-read-v1" | "contract-call-write-v1";
      readonly inputFields: readonly string[];
      readonly outputFields: readonly string[];
    }[];
  };
  readonly binding: PayswapAdapterBindingV2;
  readonly bindingBytes: Uint8Array;
  readonly bindingDigest: string;
  readonly classification: PayswapClassifiedContractAbi;
  readonly proxyResolution: PayswapProxyResolution;
  readonly abiVerified: boolean;
  readonly abiSource: "sourcify" | "explorer" | "bundled-fixture";
  readonly writePolicyTemplate: PayswapContractWritePolicy;
}

export type CreateContractAdapterDraftResult =
  | { readonly kind: "created"; readonly draft: PayswapContractAdapterDraftBundle }
  | {
      readonly kind: "refused";
      readonly code:
        | "invalid_contract_address"
        | "unverified_contract_refused"
        | "unverified_contract_write_refused"
        | "unknown_write_function"
        | "invalid_abi"
        | "invalid_binding";
      readonly message: string;
    };

const DEFAULT_BASE_SEPOLIA_USDC_CAIP19 =
  "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export async function createContractAdapterDraftFromAddress(
  input: CreateContractAdapterDraftInput,
): Promise<CreateContractAdapterDraftResult> {
  if (!isAddress(input.contractAddress)) {
    return {
      kind: "refused",
      code: "invalid_contract_address",
      message: `Invalid EVM contract address: ${input.contractAddress}`,
    };
  }
  const normalizedAddress = getAddress(input.contractAddress);
  const verificationPolicy: PayswapContractVerificationPolicy =
    input.verificationPolicy ?? "require-verified";
  const enabledWriteNames = input.enabledWriteFunctions ?? [];

  const fetchResult = await fetchVerifiedContractAbi({
    chainId: input.chainId,
    contractAddress: normalizedAddress,
    httpClient: input.httpClient,
    rpcClient: input.rpcClient,
    sourcifyBaseUrl: input.sourcifyBaseUrl,
    explorerBaseUrl: input.explorerBaseUrl,
  });

  let abi: Abi;
  let abiVerified: boolean;
  let abiSource: "sourcify" | "explorer" | "bundled-fixture";
  let contractLabel: string;

  if (fetchResult.kind === "verified") {
    abi = fetchResult.abi;
    abiVerified = true;
    abiSource = fetchResult.source;
    contractLabel = input.label ?? fetchResult.contractName ?? `Contract ${normalizedAddress.slice(0, 10)}`;
  } else {
    if (verificationPolicy === "require-verified") {
      return {
        kind: "refused",
        code: "unverified_contract_refused",
        message: fetchResult.reason,
      };
    }
    if (enabledWriteNames.length > 0) {
      return {
        kind: "refused",
        code: "unverified_contract_write_refused",
        message: "Unverified contracts are read-only; write functions cannot be enabled",
      };
    }
    if (!input.unverifiedFallbackAbi) {
      return {
        kind: "refused",
        code: "unverified_contract_refused",
        message: `${fetchResult.reason} (no fallback ABI supplied for read-only mode)`,
      };
    }
    abi = input.unverifiedFallbackAbi;
    abiVerified = false;
    abiSource = "bundled-fixture";
    contractLabel = input.label ?? `Unverified ${normalizedAddress.slice(0, 10)}`;
  }

  const staticCallReadSelectors = (input.staticCallReadSelectors ?? []).map((sel) => sel.toLowerCase());
  const classified = classifyContractAbi(abi, {
    ...(staticCallReadSelectors.length > 0 ? { staticCallReadSelectors } : {}),
  });
  if (classified.kind === "invalid") {
    return {
      kind: "refused",
      code: "invalid_abi",
      message: classified.reason,
    };
  }
  const { classification } = classified;

  // Match explicitly ticked write functions (OFF by default)
  const enabledWriteSelectors: string[] = [];
  const enabledSet = new Set(enabledWriteNames.map((s) => s.toLowerCase()));
  for (const wanted of enabledSet) {
    const match = classification.writeCandidates.find(
      (c) => c.name.toLowerCase() === wanted || c.selector.toLowerCase() === wanted,
    );
    if (!match) {
      return {
        kind: "refused",
        code: "unknown_write_function",
        message: `Requested write function "${wanted}" was not found in contract ABI`,
      };
    }
    if (!enabledWriteSelectors.includes(match.selector)) {
      enabledWriteSelectors.push(match.selector);
    }
  }

  const allowlistedTokens = Object.freeze([...(input.allowlistedTokens ?? [DEFAULT_BASE_SEPOLIA_USDC_CAIP19])]);
  const signedWriteRules: readonly PayswapContractWriteRule[] =
    input.writePolicyRules !== undefined
      ? Object.freeze(input.writePolicyRules.map((r) => Object.freeze({ ...r, selector: r.selector.toLowerCase() })))
      : Object.freeze(
          enabledWriteSelectors.map((sel) => {
            const cand = classification.writeCandidates.find((c) => c.selector.toLowerCase() === sel.toLowerCase());
            return Object.freeze({
              enabled: true,
              selector: sel.toLowerCase(),
              functionName: cand?.name ?? sel,
              maxAmountBaseUnits: "50000000",
              dailyMaxAmountBaseUnits: "200000000",
              allowedTokens: allowlistedTokens,
              maxSlippageBps: 50,
            });
          }),
        );
  const signedWritePolicy: PayswapContractWritePolicy | undefined =
    enabledWriteSelectors.length > 0 || input.writePolicyRules !== undefined
      ? Object.freeze({
          unverifiedPolicy: verificationPolicy === "require-verified" ? "refuse_all" : "read_only",
          ownAddress: input.ownAddress ?? "0x0000000000000000000000000000000000000000",
          allowedTokens: allowlistedTokens,
          rules: signedWriteRules,
        })
      : undefined;
  const resolvedStaticSelectors = classification.readOperations
    .filter((op) => op.staticCallOnly === true)
    .map((op) => op.selector.toLowerCase());

  const contractProfile: PayswapContractProfileBlock = Object.freeze({
    protocol: input.protocol ?? "custom-contract",
    environment: "testnet",
    verificationPolicy,
    contracts: Object.freeze([
      Object.freeze({
        label: contractLabel,
        address: normalizedAddress,
        ...(fetchResult.proxyResolution.proxyKind !== "none"
          ? { implementationAddress: fetchResult.proxyResolution.resolvedAddress }
          : {}),
        proxyKind: fetchResult.proxyResolution.proxyKind,
        abiDigest: classification.abiDigest,
        abiVerified,
        abiSource,
        readSelectors: Object.freeze(classification.readOperations.map((op) => op.selector)),
        ...(resolvedStaticSelectors.length > 0
          ? { staticCallReadSelectors: Object.freeze(resolvedStaticSelectors) }
          : {}),
        eventTopics: Object.freeze(classification.events.map((ev) => ev.topic0)),
        allowedWriteSelectors: Object.freeze(enabledWriteSelectors),
      }),
    ]),
    allowlistedTokens,
    approvalPolicy: Object.freeze({
      unlimitedApprovalForbidden: true as const,
      preferPermit2SignatureTransfer: true,
      maxPermitExpirySeconds: 900,
    }),
    executionGuards: Object.freeze({
      requireSimulationBeforeCard: true as const,
      maxFeeBaseUnits: input.maxFeeBaseUnits ?? "500000000000000",
      maxSlippageBps: 50,
      maxDeadlineSeconds: 180,
    }),
    ...(signedWritePolicy ? { writePolicy: signedWritePolicy } : {}),
  });

  const bindingCandidate: PayswapAdapterBindingV2 = Object.freeze({
    schemaVersion: 2,
    providerId: input.providerId,
    rail: Object.freeze({
      family: "evm",
      chainId: input.chainId,
      asset: DEFAULT_BASE_SEPOLIA_USDC_CAIP19,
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
        maxFeeBaseUnits: input.maxFeeBaseUnits ?? "500000000000000",
      }),
      infrastructure: Object.freeze([...(input.infrastructureHosts ?? ["sepolia.base.org", "sourcify.dev"])]),
    }),
    contract: contractProfile,
  });

  const bindingBytes = canonicalizePayswapAdapterBinding(bindingCandidate);
  const parsedCheck = parsePayswapAdapterBinding(bindingBytes);
  if (parsedCheck.kind !== "valid" || parsedCheck.binding.schemaVersion !== 2) {
    return {
      kind: "refused",
      code: "invalid_binding",
      message:
        parsedCheck.kind === "invalid"
          ? parsedCheck.issues.map((i) => `${i.path}: ${i.detail}`).join("; ")
          : "binding validation failed",
    };
  }

  const requestedOperations: PayswapContractAdapterDraftBundle["definition"]["requestedOperations"][number][] = [
    {
      operation: "payment_objects.read",
      environment: "sandbox",
      profile: "contract-call-read-v1",
      inputFields: ["contractAddress", "functionName", "argsJson"],
      outputFields: ["reference", "status", "decodedResultJson", "amountMinor", "currency", "settledAt"],
    },
  ];
  if (enabledWriteSelectors.length > 0) {
    requestedOperations.push({
      operation: "transfers.create",
      environment: "sandbox",
      profile: "contract-call-write-v1",
      inputFields: ["contractAddress", "functionName", "argsJson", "amountMinor", "currency"],
      outputFields: ["reference", "status", "amountMinor", "currency"],
    });
  }

  const writePolicyTemplate: PayswapContractWritePolicy = Object.freeze({
    unverifiedPolicy: verificationPolicy === "require-verified" ? "refuse_all" : "read_only",
    ownAddress: input.ownAddress ?? "0x0000000000000000000000000000000000000000",
    allowedTokens: Object.freeze([...(input.allowlistedTokens ?? [DEFAULT_BASE_SEPOLIA_USDC_CAIP19])]),
    rules: Object.freeze(
      classification.writeCandidates.map((cand) =>
        Object.freeze({
          enabled: enabledWriteSelectors.includes(cand.selector),
          selector: cand.selector,
          functionName: cand.name,
          maxAmountBaseUnits: "50000000", // 50 USDC default cap
          dailyMaxAmountBaseUnits: "200000000", // 200 USDC default daily cap
          maxSlippageBps: 50,
        }),
      ),
    ),
  });

  return {
    kind: "created",
    draft: Object.freeze({
      definition: Object.freeze({
        schemaVersion: 1 as const,
        publisher: input.publisher,
        providerId: input.providerId,
        version: input.version ?? "1.0.0",
        requestedOperations: Object.freeze(requestedOperations),
      }),
      binding: parsedCheck.binding,
      bindingBytes,
      bindingDigest: sha256PrefixedHex(bindingBytes),
      classification,
      proxyResolution: fetchResult.proxyResolution,
      abiVerified,
      abiSource,
      writePolicyTemplate,
    }),
  };
}
