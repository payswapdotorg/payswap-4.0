/** Only reviewed, non-secret information crosses this channel back to Settings. */
export const PAYSWAP_ADAPTER_INSTALL_CHANNEL = "payswap:adapter-install" as const;

export interface PayswapAdapterDestination {
  readonly providerId: string;
  readonly bindingDigest: string;
  readonly service: string;
  readonly domains: readonly string[];
  readonly destinations: readonly string[];
  readonly simulated: boolean;
}

export interface PayswapAdapterReview extends PayswapAdapterDestination {
  publisher: string;
  version: string;
  revision: number;
  definitionDigest: string;
  policyDigest: string;
  expiresAt: string;
  regions: readonly string[];
  scopes: readonly string[];
  maxAmountMinor: string | null;
  operations: readonly {
    operation: string;
    profile: string;
    inputs: readonly string[];
    outputs: readonly string[];
  }[];
}

export interface PayswapInstalledAdapterRow {
  providerId: string;
  version: string;
  revision: number;
  sequence: number;
  state: "active" | "paused" | "revoked" | "unavailable";
  simulated: boolean;
}

export type PayswapAdapterAction = "pause" | "resume" | "revoke" | "remove";
export type PayswapAdapterRequest =
  | { op: "list" }
  | { op: "review"; bytes: Uint8Array }
  | { op: "cancel" | "install"; reviewId: string }
  | { op: "manage"; action: PayswapAdapterAction; providerId: string; sequence: number };

export type PayswapAdapterResponse =
  | { kind: "list"; entries: PayswapInstalledAdapterRow[] }
  | {
      kind: "review";
      reviewId: string;
      current: PayswapAdapterReview;
      previous: PayswapAdapterReview | null;
      replacing: boolean;
    }
  | { kind: "changed" | "cancelled" }
  | { kind: "refused"; code: string };

export type PayswapAdapterRpc = (request: PayswapAdapterRequest) => Promise<PayswapAdapterResponse>;
