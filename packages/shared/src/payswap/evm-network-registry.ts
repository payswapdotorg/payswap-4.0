/**
 * PaySwap P8 — EVM Network Registry & EIP-3085 Add-a-network contract (testnet-only).
 *
 * Pure, Node-free types, curated Chainlist-style EVM testnet catalogue, known mainnet
 * denylist, scam/blocked chain & RPC checks, EIP-3085 normalisation, and approval-card
 * proposal helpers shared between UI Settings, desktop main, services, and the N.2
 * New Task propose-network tool seam.
 *
 * Security invariants:
 * - Mainnet chain IDs are unconditionally blocked until Phase 5 gate.
 * - Unknown / manually entered chains require explicit testnet confirmation and
 *   default to reads-only when fee model / Privy support is unknown.
 * - Saving a network NEVER extends any RPC, contract, token, or wallet policy;
 *   policy extension requires a separate explicit merchant approval step.
 * - Changing an RPC URL resets approval and requires re-validation + re-approval.
 * - Until the upgraded custodian helper with PaySwap-signed permitted-testnets ships,
 *   writes on non-84532 testnets are explicitly flagged as blocked by the installed helper
 *   while reads work after approval.
 */

export type PayswapChainFamily = "evm";

export type PayswapNetworkClassification = "testnet" | "mainnet" | "unknown";

export type PayswapEvmFeeModel = "eip1559" | "op_stack_l1_data" | "legacy" | "unknown";

/** Standard EIP-3085 wallet_addEthereumChain fields. */
export interface PayswapEip3085NetworkInput {
  readonly chainId: number | string; // numeric (e.g. 421614), hex ("0x66eee"), or CAIP-2 ("eip155:421614")
  readonly chainName: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls: readonly string[];
  readonly blockExplorerUrls?: readonly string[];
  readonly iconUrls?: readonly string[];
  /** Explicit merchant confirmation that an unknown (non-curated) chainId is a testnet. */
  readonly testnetConfirmed?: boolean;
}

export interface PayswapCuratedEvmNetwork {
  readonly family: "evm";
  readonly chainIdNum: number;
  readonly caip2: string;
  readonly chainIdHex: string;
  readonly chainName: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls: readonly string[];
  readonly blockExplorerUrls: readonly string[];
  readonly iconUrls: readonly string[];
  readonly classification: "testnet";
  readonly feeModel: PayswapEvmFeeModel;
  readonly privySigningSupported: boolean;
  readonly privyGasSponsorshipSupported: boolean;
  readonly custodianHelperDefaultWriteSupported: boolean;
  readonly builtIn?: boolean;
  readonly defaultTokenCaip19?: string;
}

export interface PayswapNetworkPermissions {
  readonly rpcApproved: boolean;
  readonly allowReads: boolean;
  readonly allowContractWrites: boolean;
  readonly allowWalletWrites: boolean;
  readonly dailySpendCapBaseUnits?: string;
  readonly approvedAt?: string;
  readonly approvalDigest?: string;
}

export interface PayswapSavedEvmNetwork {
  readonly family: "evm";
  readonly chainIdNum: number;
  readonly caip2: string;
  readonly chainIdHex: string;
  readonly chainName: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls: readonly string[];
  readonly blockExplorerUrls: readonly string[];
  readonly iconUrls: readonly string[];
  readonly classification: "testnet" | "unknown";
  readonly testnetConfirmed: boolean;
  readonly curated: boolean;
  readonly builtIn: boolean;
  readonly enabled: boolean;
  readonly feeModel: PayswapEvmFeeModel;
  readonly privySigningSupported: boolean;
  readonly privyGasSponsorshipSupported: boolean;
  readonly custodianWriteSupported: boolean;
  readonly custodianWriteNotice: string;
  readonly defaultTokenCaip19?: string;
  readonly permissions: PayswapNetworkPermissions;
  readonly addedAt: string;
  readonly updatedAt: string;
}

export type PayswapNetworkValidationErrorCode =
  | "invalid_chain_id"
  | "invalid_chain_name"
  | "invalid_native_currency"
  | "invalid_rpc_url"
  | "secret_in_rpc_url"
  | "invalid_explorer_url"
  | "mainnet_blocked"
  | "scam_or_blocked_network"
  | "duplicate_network"
  | "testnet_confirmation_required"
  | "egress_blocked"
  | "rpc_unreachable"
  | "chain_id_mismatch"
  | "rpc_health_failed";

export interface PayswapNetworkValidationCheck {
  readonly name:
    | "eip3085_fields"
    | "mainnet_and_scam_check"
    | "duplicate_and_conflict"
    | "rpc_egress"
    | "rpc_chain_id"
    | "rpc_health";
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
}

export interface PayswapNormalizedEvmNetworkCandidate {
  readonly family: "evm";
  readonly chainIdNum: number;
  readonly caip2: string;
  readonly chainIdHex: string;
  readonly chainName: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls: readonly string[];
  readonly blockExplorerUrls: readonly string[];
  readonly iconUrls: readonly string[];
  readonly classification: "testnet" | "unknown";
  readonly testnetConfirmed: boolean;
  readonly curated: boolean;
  readonly feeModel: PayswapEvmFeeModel;
  readonly privySigningSupported: boolean;
  readonly privyGasSponsorshipSupported: boolean;
  readonly custodianWriteSupported: boolean;
  readonly custodianWriteNotice: string;
  readonly defaultTokenCaip19?: string;
}

export type PayswapNetworkValidationResult =
  | {
      readonly ok: true;
      readonly candidate: PayswapNormalizedEvmNetworkCandidate;
      readonly checks: readonly PayswapNetworkValidationCheck[];
      readonly warnings: readonly string[];
      readonly latestBlockNumber?: number;
    }
  | {
      readonly ok: false;
      readonly code: PayswapNetworkValidationErrorCode;
      readonly message: string;
      readonly checks: readonly PayswapNetworkValidationCheck[];
    };

export interface PayswapNetworkApprovalProposal {
  readonly kind: "add_evm_network_proposal";
  readonly candidate: PayswapNormalizedEvmNetworkCandidate;
  readonly checks: readonly PayswapNetworkValidationCheck[];
  readonly warnings: readonly string[];
  readonly requestedPermissions: {
    readonly allowReads: boolean;
    readonly allowContractWrites: boolean;
    readonly allowWalletWrites: boolean;
    readonly dailySpendCapBaseUnits?: string;
  };
  readonly custodianWriteBlockedNotice?: string;
  readonly untrustedTextNotice: string;
}

/**
 * Known EVM mainnet chain IDs unconditionally blocked during testnet-only phase.
 */
export const PAYSWAP_BLOCKED_MAINNET_CHAIN_IDS: Readonly<Record<number, string>> = Object.freeze({
  1: "Ethereum Mainnet",
  10: "OP Mainnet",
  14: "Flare Mainnet",
  25: "Cronos Mainnet",
  30: "Rootstock Mainnet",
  56: "BNB Smart Chain Mainnet",
  100: "Gnosis",
  130: "Unichain Mainnet",
  137: "Polygon PoS Mainnet",
  146: "Sonic Mainnet",
  169: "Manta Pacific Mainnet",
  250: "Fantom Opera",
  252: "Fraxtal Mainnet",
  324: "zkSync Era Mainnet",
  480: "World Chain Mainnet",
  999: "HyperEVM Mainnet",
  1088: "Metis Andromeda Mainnet",
  1101: "Polygon zkEVM",
  1284: "Moonbeam Mainnet",
  1329: "Sei Mainnet",
  1868: "Soneium Mainnet",
  2020: "Ronin Mainnet",
  2222: "Kava Mainnet",
  2741: "Abstract Mainnet",
  5000: "Mantle",
  8453: "Base Mainnet",
  34443: "Mode Mainnet",
  42161: "Arbitrum One",
  42220: "Celo Mainnet",
  43114: "Avalanche C-Chain",
  57073: "Ink Mainnet",
  59144: "Linea Mainnet",
  80094: "Berachain Mainnet",
  81457: "Blast Mainnet",
  167000: "Taiko Mainnet",
  534352: "Scroll Mainnet",
  7777777: "Zora Mainnet",
});

/** Known scam / impersonator chain IDs and RPC host substrings blocked unconditionally. */
export const PAYSWAP_SCAM_CHAIN_IDS: ReadonlySet<number> = new Set([999999999]);
export const PAYSWAP_SCAM_RPC_HOSTS: ReadonlySet<string> = new Set([
  "free-airdrop-rpc.invalid",
  "claim-eth-rpc.invalid",
]);

/**
 * Curated EVM testnets (Chainlist-style metadata).
 * Base Sepolia (84532) is built-in and supported by the currently installed custodian helper.
 * Other testnets work for reads immediately after approval; writes require the upgraded
 * custodian helper with a PaySwap-signed permitted-testnets list.
 */
export const PAYSWAP_CURATED_EVM_TESTNETS: readonly PayswapCuratedEvmNetwork[] = Object.freeze([
  Object.freeze({
    family: "evm" as const,
    chainIdNum: 84532,
    caip2: "eip155:84532",
    chainIdHex: "0x14a34",
    chainName: "Base Sepolia",
    nativeCurrency: Object.freeze({ name: "Ether", symbol: "ETH", decimals: 18 }),
    rpcUrls: Object.freeze(["https://sepolia.base.org"]),
    blockExplorerUrls: Object.freeze(["https://sepolia.basescan.org"]),
    iconUrls: Object.freeze([]),
    classification: "testnet" as const,
    feeModel: "op_stack_l1_data" as const,
    privySigningSupported: true,
    privyGasSponsorshipSupported: true,
    custodianHelperDefaultWriteSupported: true,
    builtIn: true,
    defaultTokenCaip19: "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  }),
  Object.freeze({
    family: "evm" as const,
    chainIdNum: 421614,
    caip2: "eip155:421614",
    chainIdHex: "0x66eee",
    chainName: "Arbitrum Sepolia",
    nativeCurrency: Object.freeze({ name: "Ether", symbol: "ETH", decimals: 18 }),
    rpcUrls: Object.freeze(["https://sepolia-rollup.arbitrum.io/rpc"]),
    blockExplorerUrls: Object.freeze(["https://sepolia.arbiscan.io"]),
    iconUrls: Object.freeze([]),
    classification: "testnet" as const,
    feeModel: "eip1559" as const,
    privySigningSupported: true,
    privyGasSponsorshipSupported: false,
    custodianHelperDefaultWriteSupported: false,
  }),
  Object.freeze({
    family: "evm" as const,
    chainIdNum: 11155420,
    caip2: "eip155:11155420",
    chainIdHex: "0xaa37dc",
    chainName: "OP Sepolia",
    nativeCurrency: Object.freeze({ name: "Ether", symbol: "ETH", decimals: 18 }),
    rpcUrls: Object.freeze(["https://sepolia.optimism.io"]),
    blockExplorerUrls: Object.freeze(["https://sepolia-optimism.etherscan.io"]),
    iconUrls: Object.freeze([]),
    classification: "testnet" as const,
    feeModel: "op_stack_l1_data" as const,
    privySigningSupported: true,
    privyGasSponsorshipSupported: false,
    custodianHelperDefaultWriteSupported: false,
  }),
  Object.freeze({
    family: "evm" as const,
    chainIdNum: 11155111,
    caip2: "eip155:11155111",
    chainIdHex: "0xaa36a7",
    chainName: "Ethereum Sepolia",
    nativeCurrency: Object.freeze({ name: "Sepolia Ether", symbol: "ETH", decimals: 18 }),
    rpcUrls: Object.freeze(["https://ethereum-sepolia-rpc.publicnode.com"]),
    blockExplorerUrls: Object.freeze(["https://sepolia.etherscan.io"]),
    iconUrls: Object.freeze([]),
    classification: "testnet" as const,
    feeModel: "eip1559" as const,
    privySigningSupported: true,
    privyGasSponsorshipSupported: false,
    custodianHelperDefaultWriteSupported: false,
  }),
  Object.freeze({
    family: "evm" as const,
    chainIdNum: 80002,
    caip2: "eip155:80002",
    chainIdHex: "0x13882",
    chainName: "Polygon Amoy",
    nativeCurrency: Object.freeze({ name: "POL", symbol: "POL", decimals: 18 }),
    rpcUrls: Object.freeze(["https://rpc-amoy.polygon.technology"]),
    blockExplorerUrls: Object.freeze(["https://amoy.polygonscan.com"]),
    iconUrls: Object.freeze([]),
    classification: "testnet" as const,
    feeModel: "eip1559" as const,
    privySigningSupported: true,
    privyGasSponsorshipSupported: false,
    custodianHelperDefaultWriteSupported: false,
  }),
]);

export function parseEvmChainId(input: number | string): number | null {
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input <= 0) return null;
    return input;
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  if (/^eip155:[1-9][0-9]*$/i.test(trimmed)) {
    const num = Number.parseInt(trimmed.slice(7), 10);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    const num = Number.parseInt(trimmed, 16);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  if (/^[1-9][0-9]*$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

export function findCuratedEvmTestnet(chainIdNum: number): PayswapCuratedEvmNetwork | null {
  return PAYSWAP_CURATED_EVM_TESTNETS.find((c) => c.chainIdNum === chainIdNum) ?? null;
}

export function isBlockedMainnetChainId(chainIdNum: number): string | null {
  return PAYSWAP_BLOCKED_MAINNET_CHAIN_IDS[chainIdNum] ?? null;
}

const SECRET_QUERY_PARAM_RE = /(api[_-]?key|token|secret|auth|key|password)=/i;

export function hasSuspiciousRpcSecret(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return true;
    if (SECRET_QUERY_PARAM_RE.test(parsed.search)) return true;
    return false;
  } catch {
    return false;
  }
}

export function custodianWriteNoticeForChain(chainIdNum: number): {
  readonly supported: boolean;
  readonly notice: string;
} {
  if (chainIdNum === 84532) {
    return {
      supported: true,
      notice: "Supported by the installed custodian helper for Base Sepolia (eip155:84532) testnet writes.",
    };
  }
  return {
    supported: false,
    notice:
      "Reads work on this network once approved, but writes are blocked by the currently installed custodian helper " +
      "(which only permits eip155:84532 until an elevated helper upgrade with a PaySwap-signed permitted-testnets list is installed).",
  };
}

/**
 * Pure synchronous validation & normalisation of EIP-3085 fields, mainnet blocking,
 * scam checks, and duplicate/conflict detection (before async RPC egress & eth_chainId calls).
 */
export function normalizeAndPrecheckEvmNetwork(
  input: PayswapEip3085NetworkInput,
  options?: {
    readonly existingNetworks?: readonly PayswapSavedEvmNetwork[];
    readonly allowUpdateChainId?: number;
  },
):
  | {
      readonly ok: true;
      readonly candidate: PayswapNormalizedEvmNetworkCandidate;
      readonly checks: PayswapNetworkValidationCheck[];
      readonly warnings: string[];
    }
  | {
      readonly ok: false;
      readonly code: PayswapNetworkValidationErrorCode;
      readonly message: string;
      readonly checks: PayswapNetworkValidationCheck[];
    } {
  const checks: PayswapNetworkValidationCheck[] = [];
  const warnings: string[] = [];

  const chainIdNum = parseEvmChainId(input.chainId);
  if (chainIdNum === null) {
    checks.push({ name: "eip3085_fields", status: "fail", detail: "Invalid EVM chainId." });
    return {
      ok: false,
      code: "invalid_chain_id",
      message: "Chain ID must be a positive integer, hex string (0x...), or CAIP-2 (eip155:<id>).",
      checks,
    };
  }

  const mainnetName = isBlockedMainnetChainId(chainIdNum);
  if (mainnetName) {
    checks.push({
      name: "mainnet_and_scam_check",
      status: "fail",
      detail: `Mainnet chain ${mainnetName} (eip155:${chainIdNum}) is blocked.`,
    });
    return {
      ok: false,
      code: "mainnet_blocked",
      message: `${mainnetName} (chainId ${chainIdNum}) is a mainnet and is blocked. PaySwap currently permits EVM testnets only.`,
      checks,
    };
  }

  if (PAYSWAP_SCAM_CHAIN_IDS.has(chainIdNum)) {
    checks.push({
      name: "mainnet_and_scam_check",
      status: "fail",
      detail: `Chain ID ${chainIdNum} is on PaySwap's blocked scam list.`,
    });
    return {
      ok: false,
      code: "scam_or_blocked_network",
      message: `Chain ID ${chainIdNum} is blocked as a known scam or unsafe network.`,
      checks,
    };
  }

  const chainName = typeof input.chainName === "string" ? input.chainName.trim() : "";
  if (chainName.length < 2 || chainName.length > 100) {
    checks.push({ name: "eip3085_fields", status: "fail", detail: "Chain name must be 2–100 characters." });
    return {
      ok: false,
      code: "invalid_chain_name",
      message: "Network name must be between 2 and 100 characters.",
      checks,
    };
  }

  const nc = input.nativeCurrency;
  if (
    !nc ||
    typeof nc.name !== "string" ||
    nc.name.trim().length === 0 ||
    typeof nc.symbol !== "string" ||
    nc.symbol.trim().length === 0 ||
    nc.symbol.trim().length > 16 ||
    !Number.isInteger(nc.decimals) ||
    nc.decimals < 0 ||
    nc.decimals > 36
  ) {
    checks.push({ name: "eip3085_fields", status: "fail", detail: "Invalid nativeCurrency fields." });
    return {
      ok: false,
      code: "invalid_native_currency",
      message: "Native currency must include a name, symbol (1–16 chars), and integer decimals (0–36).",
      checks,
    };
  }

  const rawRpcs = Array.isArray(input.rpcUrls) ? input.rpcUrls.map((u) => u.trim()).filter(Boolean) : [];
  if (rawRpcs.length === 0 || rawRpcs.length > 4) {
    checks.push({ name: "eip3085_fields", status: "fail", detail: "Provide 1–4 HTTPS RPC URLs." });
    return {
      ok: false,
      code: "invalid_rpc_url",
      message: "Provide between 1 and 4 HTTPS RPC URLs.",
      checks,
    };
  }

  const normalizedRpcs: string[] = [];
  for (const rpc of rawRpcs) {
    let parsed: URL;
    try {
      parsed = new URL(rpc);
    } catch {
      checks.push({ name: "eip3085_fields", status: "fail", detail: `Malformed RPC URL: ${rpc}` });
      return { ok: false, code: "invalid_rpc_url", message: `Invalid RPC URL: ${rpc}`, checks };
    }
    if (parsed.protocol !== "https:") {
      checks.push({ name: "eip3085_fields", status: "fail", detail: "RPC URLs must use HTTPS." });
      return { ok: false, code: "invalid_rpc_url", message: "RPC URLs must use HTTPS.", checks };
    }
    if (hasSuspiciousRpcSecret(rpc)) {
      checks.push({
        name: "eip3085_fields",
        status: "fail",
        detail: "RPC URL appears to embed credentials or an API key in plain config.",
      });
      return {
        ok: false,
        code: "secret_in_rpc_url",
        message: "Do not embed credentials or API keys in RPC URLs saved in settings.",
        checks,
      };
    }
    if (PAYSWAP_SCAM_RPC_HOSTS.has(parsed.hostname.toLowerCase())) {
      checks.push({
        name: "mainnet_and_scam_check",
        status: "fail",
        detail: `RPC host ${parsed.hostname} is on PaySwap's blocked list.`,
      });
      return {
        ok: false,
        code: "scam_or_blocked_network",
        message: `RPC host ${parsed.hostname} is blocked.`,
        checks,
      };
    }
    normalizedRpcs.push(parsed.toString().replace(/\/$/, ""));
  }

  const normalizeOptionalUrls = (urls: readonly string[] | undefined): string[] | null => {
    if (!urls) return [];
    const out: string[] = [];
    for (const raw of urls.map((u) => u.trim()).filter(Boolean)) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:") return null;
        if (parsed.username || parsed.password) return null;
        out.push(parsed.toString().replace(/\/$/, ""));
      } catch {
        return null;
      }
    }
    return out;
  };

  const blockExplorerUrls = normalizeOptionalUrls(input.blockExplorerUrls);
  if (blockExplorerUrls === null) {
    checks.push({ name: "eip3085_fields", status: "fail", detail: "Block explorer URLs must be HTTPS without credentials." });
    return {
      ok: false,
      code: "invalid_explorer_url",
      message: "Block explorer URLs must be valid HTTPS URLs without embedded credentials.",
      checks,
    };
  }
  const iconUrls = normalizeOptionalUrls(input.iconUrls) ?? [];

  checks.push({ name: "eip3085_fields", status: "pass", detail: "EIP-3085 network fields are valid." });

  const curated = findCuratedEvmTestnet(chainIdNum);
  const existing = options?.existingNetworks ?? [];
  const duplicate = existing.find(
    (n) => n.chainIdNum === chainIdNum && n.chainIdNum !== options?.allowUpdateChainId,
  );
  if (duplicate) {
    checks.push({
      name: "duplicate_and_conflict",
      status: "fail",
      detail: `Chain ID ${chainIdNum} is already saved as "${duplicate.chainName}".`,
    });
    return {
      ok: false,
      code: "duplicate_network",
      message: `Network eip155:${chainIdNum} ("${duplicate.chainName}") is already saved. Edit its RPC instead of adding a duplicate.`,
      checks,
    };
  }

  if (curated && curated.chainName.toLowerCase() !== chainName.toLowerCase()) {
    warnings.push(
      `Entered name "${chainName}" differs from curated testnet name "${curated.chainName}" for chainId ${chainIdNum}.`,
    );
    checks.push({
      name: "duplicate_and_conflict",
      status: "warn",
      detail: `Name differs from curated entry ("${curated.chainName}").`,
    });
  } else {
    checks.push({ name: "duplicate_and_conflict", status: "pass", detail: "No duplicate chain ID found." });
  }

  const TESTNET_EVIDENCE_RE = /(sepolia|testnet|amoy|fuji|holesky|hoodi|devnet|sandbox|alfajores|bartio|bepolia|curtis|chiado|baklava|mumbai|goerli)/i;
  const hasTestnetEvidence =
    TESTNET_EVIDENCE_RE.test(chainName) ||
    normalizedRpcs.some((u) => TESTNET_EVIDENCE_RE.test(u)) ||
    blockExplorerUrls.some((u) => TESTNET_EVIDENCE_RE.test(u));

  const classification: "testnet" | "unknown" = curated ? "testnet" : "unknown";
  if (classification === "unknown" && (input.testnetConfirmed !== true || !hasTestnetEvidence)) {
    checks.push({
      name: "mainnet_and_scam_check",
      status: "fail",
      detail: !hasTestnetEvidence
        ? `Chain ID ${chainIdNum} is not in PaySwap's curated testnet list and has no verifiable testnet evidence (name/RPC/explorer); a bare confirmation tick cannot admit an unlisted chain.`
        : `Chain ID ${chainIdNum} is not in PaySwap's curated testnet list; explicit testnet confirmation is required.`,
    });
    return {
      ok: false,
      code: "testnet_confirmation_required",
      message: !hasTestnetEvidence
        ? `Chain ID ${chainIdNum} is not a curated testnet and lacks verifiable testnet evidence. Only curated or verifiable EVM testnets are permitted.`
        : `Chain ID ${chainIdNum} is not a curated testnet. Confirm explicitly that it is a testnet before proceeding (reads only until classified).`,
      checks,
    };
  }

  checks.push({
    name: "mainnet_and_scam_check",
    status: classification === "testnet" ? "pass" : "warn",
    detail:
      classification === "testnet"
        ? `Curated EVM testnet (${curated!.chainName}).`
        : "Unknown chain confirmed as testnet by merchant; fee model is unknown (reads only).",
  });

  const custodian = custodianWriteNoticeForChain(chainIdNum);
  if (!custodian.supported) {
    warnings.push(custodian.notice);
  }
  if (!curated) {
    warnings.push("Unknown EVM chain: fee model and Privy signing support are unverified, so writes remain disabled.");
  }

  const candidate: PayswapNormalizedEvmNetworkCandidate = Object.freeze({
    family: "evm",
    chainIdNum,
    caip2: `eip155:${chainIdNum}`,
    chainIdHex: `0x${chainIdNum.toString(16)}`,
    chainName,
    nativeCurrency: Object.freeze({
      name: nc.name.trim(),
      symbol: nc.symbol.trim(),
      decimals: nc.decimals,
    }),
    rpcUrls: Object.freeze(normalizedRpcs),
    blockExplorerUrls: Object.freeze(blockExplorerUrls),
    iconUrls: Object.freeze(iconUrls),
    classification,
    testnetConfirmed: curated ? true : Boolean(input.testnetConfirmed),
    curated: Boolean(curated),
    feeModel: curated?.feeModel ?? "unknown",
    privySigningSupported: curated?.privySigningSupported ?? false,
    privyGasSponsorshipSupported: curated?.privyGasSponsorshipSupported ?? false,
    custodianWriteSupported: custodian.supported,
    custodianWriteNotice: custodian.notice,
    ...(curated?.defaultTokenCaip19 ? { defaultTokenCaip19: curated.defaultTokenCaip19 } : {}),
  });

  return { ok: true, candidate, checks, warnings };
}
