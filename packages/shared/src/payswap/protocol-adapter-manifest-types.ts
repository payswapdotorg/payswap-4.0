// Protocol adapter manifest types. Kept separate so the strict parser does not cycle through binding modules.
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
  /** Deprecated: replaced by factory getPool + CREATE2 + non-empty code + token0/token1/fee verification. */
  readonly expectedCodeHash?: string;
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
