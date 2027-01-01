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

/**
 * One operation as the compile projects it. The review shows it and the installed row
 * carries it again, so the account permission is chosen from exactly what can run.
 */
export interface PayswapAdapterOperationProjection {
  operation: string;
  profile: string;
  inputs: readonly string[];
  outputs: readonly string[];
}

type CustomSetup = { readonly origin: string; readonly evidence: "key" | "reference" | "merchantOrReference" };

export interface PayswapAdapterReview extends PayswapAdapterDestination {
  readonly customSetup?: CustomSetup;
  publisher: string;
  version: string;
  revision: number;
  definitionDigest: string;
  policyDigest: string;
  expiresAt: string;
  regions: readonly string[];
  scopes: readonly string[];
  maxAmountMinor: string | null;
  /** Exact major units in the one reviewed currency of a custom PSP. */
  paymentLimit?: string;
  operations: readonly PayswapAdapterOperationProjection[];
}

export interface PayswapInstalledAdapterRow {
  readonly customSetup?: CustomSetup;
  providerId: string;
  version: string;
  revision: number;
  sequence: number;
  state: "active" | "paused" | "revoked" | "unavailable";
  simulated: boolean;
  /** The compile of the installed release, as its review showed it. Empty when it does not compile here. */
  operations: readonly PayswapAdapterOperationProjection[];
}

export type PayswapAdapterAction = "pause" | "resume" | "revoke" | "remove";
export type PayswapAdapterRequest =
  | { op: "list" }
  | { op: "review"; bytes: Uint8Array; expectedDraft?: string }
  | { op: "cancel" | "install"; reviewId: string }
  | { op: "manage"; action: PayswapAdapterAction; providerId: string; sequence: number };

export type PayswapAdapterResponse =
  | { kind: "list"; entries: PayswapInstalledAdapterRow[] }
  | {
      kind: "review";
      reviewId: string;
      /** Only when the signed mapping matched the draft supplied with this review. */
      matchesDraft?: true;
      current: PayswapAdapterReview;
      previous: PayswapAdapterReview | null;
      replacing: boolean;
    }
  | { kind: "changed" | "cancelled" }
  | { kind: "refused"; code: string };

export type PayswapAdapterRpc = (request: PayswapAdapterRequest) => Promise<PayswapAdapterResponse>;
