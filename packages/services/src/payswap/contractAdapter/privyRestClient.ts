/**
 * PaySwap P8 — Main-process Privy server wallet REST client.
 *
 * Implements Privy's REST API directly using Node's built-in `node:crypto` and `fetch`
 * (zero external SDK dependencies):
 * - HTTP Basic Auth (App ID : App Secret) + `privy-app-id` header
 * - RFC 8785 JSON canonicalization + ECDSA P-256 `privy-authorization-signature`
 *   and `privy-request-expiry` headers for wallet RPC and mutating requests
 * - Chain 84532 (Base Sepolia, eip155:84532) ONLY — hard-refuses any other chain
 * - `privy-idempotency-key` on all POST mutations and RPC writes
 * - Safe 5xx / timeout recovery: looks up the original transaction's status BEFORE
 *   issuing a new idempotency key (Privy caches 5xx on /rpc for 24h); never double-sends
 *   if the original tx is pending/broadcasted/confirmed or if status is unknown.
 * - All errors pass through `redactPrivySecrets` so credentials never leak into logs or UI.
 */

import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { getAddress, isAddress, type Abi } from "viem";
import {
  extractPrivyAuthKeyBase64,
  PAYSWAP_PRIVY_API_BASE_URL,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_CHAIN_ID_NUM,
  redactPrivySecrets,
  translateWritePolicyToPrivyPolicy,
  type PayswapContractWritePolicy,
  type PayswapPrivyAggregationSpec,
  type PayswapPrivyErrorCode,
  type PayswapPrivyPolicyDocument,
} from "@zcode/shared/payswap";

/**
 * RFC 8785 (JCS) deterministic JSON canonicalization for Privy authorization signatures.
 * Object keys are sorted by UTF-16 code units; undefined properties are omitted.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalizeJson(item))).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => JSON.stringify(k) + ":" + canonicalizeJson(obj[k]));
  return "{" + entries.join(",") + "}";
}

/**
 * Parses and validates a Privy P-256 authorization private key (wallet-auth:<b64>,
 * bare base64 PKCS#8, or PEM). Verifies it is an EC P-256 (prime256v1) key and can
 * sign + verify a test payload.
 */
export function parsePrivyP256PrivateKey(raw: string): KeyObject {
  const b64 = extractPrivyAuthKeyBase64(raw);
  if (!b64) {
    throw new Error("Invalid P-256 authorization private key format.");
  }
  const pem = `-----BEGIN PRIVATE KEY-----
${b64.match(/.{1,64}/g)?.join("\n") ?? b64}
-----END PRIVATE KEY-----`;
  let keyObj: KeyObject;
  try {
    keyObj = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw new Error("Authorization private key could not be parsed as a PKCS#8 private key.");
  }
  if (keyObj.asymmetricKeyType !== "ec") {
    throw new Error("Authorization private key must be an elliptic-curve (P-256) key.");
  }
  const details = keyObj.asymmetricKeyDetails;
  if (details?.namedCurve !== "prime256v1") {
    throw new Error(
      `Authorization private key must use the P-256 (prime256v1) curve (got ${details?.namedCurve ?? "unknown"}).`,
    );
  }
  // Self-test sign + verify to ensure the key is usable.
  const probe = Buffer.from("payswap-privy-p256-self-test");
  const sig = cryptoSign("sha256", probe, keyObj);
  const pub = createPublicKey(keyObj);
  if (!cryptoVerify("sha256", probe, pub, sig)) {
    throw new Error("Authorization private key failed P-256 signature self-test.");
  }
  return keyObj;
}

export interface PrivyAuthorizationSignInput {
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE";
  readonly url: string;
  readonly body: unknown;
  readonly appId: string;
  readonly privateKey: KeyObject;
  readonly idempotencyKey?: string;
  readonly requestExpiryMs?: number;
}

/**
 * Computes the `privy-authorization-signature` header per Privy's direct-signing spec.
 */
export function signPrivyRequest(input: PrivyAuthorizationSignInput): {
  readonly signature: string;
  readonly canonicalPayload: string;
  readonly requestExpiry?: string;
} {
  const normalizedUrl = input.url.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "privy-app-id": input.appId,
  };
  if (input.idempotencyKey) {
    headers["privy-idempotency-key"] = input.idempotencyKey;
  }
  const requestExpiry =
    input.requestExpiryMs !== undefined ? String(Math.floor(input.requestExpiryMs)) : undefined;
  if (requestExpiry) {
    headers["privy-request-expiry"] = requestExpiry;
  }

  const payload = {
    version: 1,
    method: input.method,
    url: normalizedUrl,
    body: input.body,
    headers,
  };
  const canonicalPayload = canonicalizeJson(payload);
  const signature = cryptoSign(
    "sha256",
    Buffer.from(canonicalPayload, "utf8"),
    input.privateKey,
  ).toString("base64");
  return { signature, canonicalPayload, requestExpiry };
}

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

export interface PrivyRestClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly authPrivateKey: string;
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

const NON_FAILED_TX_STATUSES = new Set([
  "pending",
  "submitted",
  "broadcasted",
  "confirmed",
  "finalized",
  "replaced",
  "execution_pending",
]);

const FAILED_TX_STATUSES = new Set([
  "failed",
  "reverted",
  "rejected",
  "execution_reverted",
  "provider_error",
  "dropped",
]);

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createPrivyRestClient(options: PrivyRestClientOptions): PrivyRestClient {
  const appId = options.appId.trim();
  const appSecret = options.appSecret.trim();
  const rawAuthKey = options.authPrivateKey.trim();
  const baseUrl = (options.baseUrl ?? PAYSWAP_PRIVY_API_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 15_000;
  const nowMs = options.nowMs ?? (() => Date.now());
  const nextKey = options.generateIdempotencyKey ?? (() => randomUUID());
  const expiryWindowMs = options.requestExpiryWindowMs ?? 60_000;

  const fetchImpl: PrivyFetchFn =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal !== undefined ? { signal: init.signal } : {}),
      }));

  const basicAuth = "Basic " + Buffer.from(`${appId}:${appSecret}`, "utf8").toString("base64");
  const secretList = [appSecret, rawAuthKey, basicAuth];

  function scrub(msg: string): string {
    return redactPrivySecrets(msg, secretList);
  }

  let cachedPrivateKey: KeyObject | null = null;
  function getPrivateKey(): KeyObject {
    if (!cachedPrivateKey) {
      cachedPrivateKey = parsePrivyP256PrivateKey(rawAuthKey);
    }
    return cachedPrivateKey;
  }

  async function requestJson(input: {
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: unknown;
    readonly idempotencyKey?: string;
    readonly signWithAuthKey?: boolean;
  }): Promise<{
    readonly status: number;
    readonly ok: boolean;
    readonly rawBody: string;
    readonly json: Record<string, unknown> | null;
  }> {
    const url = `${baseUrl}${input.path.startsWith("/") ? input.path : "/" + input.path}`;
    const headers: Record<string, string> = {
      Authorization: basicAuth,
      "privy-app-id": appId,
      Accept: "application/json",
    };
    let serializedBody: string | undefined;
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(input.body);
    }
    if (input.idempotencyKey) {
      headers["privy-idempotency-key"] = input.idempotencyKey;
    }
    if (input.signWithAuthKey && input.method !== "GET") {
      const signed = signPrivyRequest({
        method: input.method,
        url,
        body: input.body ?? {},
        appId,
        privateKey: getPrivateKey(),
        idempotencyKey: input.idempotencyKey,
        requestExpiryMs: nowMs() + expiryWindowMs,
      });
      headers["privy-authorization-signature"] = signed.signature;
      if (signed.requestExpiry) {
        headers["privy-request-expiry"] = signed.requestExpiry;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: input.method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        signal: controller.signal,
      });
      const rawBody = await res.text();
      return {
        status: res.status,
        ok: res.ok,
        rawBody: scrub(rawBody),
        json: safeJsonParse(rawBody),
      };
    } catch (err) {
      const message = scrub(err instanceof Error ? err.message : String(err));
      const isTimeout =
        (err instanceof Error && err.name === "AbortError") || /timed?\s*out/i.test(message);
      const wrapped = new Error(isTimeout ? "Privy API request timed out." : `Privy API request failed: ${message}`);
      (wrapped as Error & { isTimeout?: boolean; isNetwork?: boolean }).isTimeout = isTimeout;
      (wrapped as Error & { isNetwork?: boolean }).isNetwork = true;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
  }

  async function lookupOriginalTransaction(input: {
    readonly walletId: string;
    readonly transactionId?: string;
    readonly idempotencyKey: string;
    readonly to: string;
    readonly data: string;
  }): Promise<
    | { readonly kind: "found"; readonly tx: PrivyTransactionRecord }
    | { readonly kind: "not_found" }
    | { readonly kind: "lookup_failed"; readonly message: string }
  > {
    try {
      if (input.transactionId) {
        const tx = await client.getTransaction(input.transactionId);
        if (tx) return { kind: "found", tx };
        return { kind: "not_found" };
      }
      const list = await client.listWalletTransactions(input.walletId, 20);
      const toLower = input.to.toLowerCase();
      const dataLower = input.data.toLowerCase();
      const match = list.find((tx) => {
        if (tx.idempotency_key && tx.idempotency_key === input.idempotencyKey) return true;
        if (
          tx.to &&
          tx.data &&
          tx.to.toLowerCase() === toLower &&
          tx.data.toLowerCase() === dataLower &&
          (!tx.caip2 || tx.caip2 === PAYSWAP_PRIVY_CHAIN_ID)
        ) {
          return true;
        }
        return false;
      });
      return match ? { kind: "found", tx: match } : { kind: "not_found" };
    } catch (err) {
      return {
        kind: "lookup_failed",
        message: scrub(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  const client: PrivyRestClient = {
    async checkConnection(): Promise<PrivyConnectionCheckResult> {
      try {
        getPrivateKey();
      } catch (err) {
        return {
          ok: false,
          code: "invalid_auth_key",
          message: scrub(err instanceof Error ? err.message : "Invalid P-256 authorization private key."),
        };
      }
      try {
        const res = await requestJson({
          method: "GET",
          path: "/wallets?chain_type=ethereum&limit=1",
        });
        if (res.ok) {
          const data = Array.isArray(res.json?.data) ? res.json!.data : [];
          return {
            ok: true,
            walletCount: data.length,
            message: "Connected to Privy (Base Sepolia testnet ready). No funds were moved.",
          };
        }
        if (res.status === 401) {
          return {
            ok: false,
            code: "invalid_credentials",
            status: res.status,
            message: "Privy rejected the App ID or App Secret. Check both values in your Privy Dashboard.",
          };
        }
        if (res.status === 403) {
          return {
            ok: false,
            code: "forbidden",
            status: res.status,
            message: "Your Privy App Secret does not have permission to read wallets. Use a full-access App Secret.",
          };
        }
        if (res.status === 429) {
          return {
            ok: false,
            code: "rate_limited",
            status: res.status,
            message: "Privy rate-limited the connection check. Wait a moment and try again.",
          };
        }
        if (res.status >= 500) {
          return {
            ok: false,
            code: "server_error",
            status: res.status,
            message: `Privy returned a server error (HTTP ${res.status}). Try again shortly.`,
          };
        }
        return {
          ok: false,
          code: "invalid_credentials",
          status: res.status,
          message: scrub(`Privy rejected the connection check (HTTP ${res.status}).`),
        };
      } catch (err) {
        return {
          ok: false,
          code: "network_error",
          message: scrub(err instanceof Error ? err.message : "Could not reach Privy API."),
        };
      }
    },

    async listWallets(limit = 20): Promise<readonly PrivyWalletRecord[]> {
      const res = await requestJson({
        method: "GET",
        path: `/wallets?chain_type=ethereum&limit=${Math.max(1, Math.min(100, limit))}`,
      });
      if (!res.ok) {
        throw new Error(scrub(`Privy listWallets failed (HTTP ${res.status})`));
      }
      const rows = Array.isArray(res.json?.data) ? (res.json!.data as PrivyWalletRecord[]) : [];
      return rows;
    },

    async getWallet(walletId: string): Promise<PrivyWalletRecord | null> {
      const res = await requestJson({
        method: "GET",
        path: `/wallets/${encodeURIComponent(walletId)}`,
      });
      if (res.status === 404) return null;
      if (!res.ok || !res.json) {
        throw new Error(scrub(`Privy getWallet failed (HTTP ${res.status})`));
      }
      return res.json as unknown as PrivyWalletRecord;
    },

    async createAggregation(
      spec: PayswapPrivyAggregationSpec,
      idempotencyKey?: string,
    ): Promise<{ readonly id: string }> {
      const body = {
        name: spec.name,
        method: spec.method,
        window: spec.window,
        metric: spec.metric,
        conditions: spec.conditions,
      };
      const res = await requestJson({
        method: "POST",
        path: "/aggregations",
        body,
        idempotencyKey: idempotencyKey ?? nextKey(),
      });
      if (!res.ok || typeof res.json?.id !== "string") {
        throw new Error(scrub(`Privy createAggregation failed (HTTP ${res.status})`));
      }
      return { id: res.json.id };
    },

    async createPolicy(
      policy: PayswapPrivyPolicyDocument,
      idempotencyKey?: string,
    ): Promise<{ readonly id: string }> {
      const res = await requestJson({
        method: "POST",
        path: "/policies",
        body: policy,
        idempotencyKey: idempotencyKey ?? nextKey(),
      });
      if (!res.ok || typeof res.json?.id !== "string") {
        throw new Error(scrub(`Privy createPolicy failed (HTTP ${res.status})`));
      }
      return { id: res.json.id };
    },

    async createWallet(input): Promise<PrivyWalletRecord> {
      const body: Record<string, unknown> = {
        chain_type: "ethereum",
        policy_ids: [...input.policyIds],
      };
      if (input.ownerId) body.owner_id = input.ownerId;
      if (input.displayName) body.display_name = input.displayName;
      if (input.externalId) body.external_id = input.externalId;

      const res = await requestJson({
        method: "POST",
        path: "/wallets",
        body,
        idempotencyKey: input.idempotencyKey ?? nextKey(),
      });
      if (!res.ok || typeof res.json?.id !== "string" || typeof res.json?.address !== "string") {
        throw new Error(scrub(`Privy createWallet failed (HTTP ${res.status})`));
      }
      return res.json as unknown as PrivyWalletRecord;
    },

    async ensureWalletWithPolicy(input) {
      if (input.chainId !== PAYSWAP_PRIVY_CHAIN_ID) {
        throw new Error(
          `Privy server wallets are restricted to Base Sepolia (${PAYSWAP_PRIVY_CHAIN_ID}); got ${input.chainId}`,
        );
      }

      if (input.existingWalletId) {
        const existing = await client.getWallet(input.existingWalletId);
        if (existing) {
          const policyId = existing.policy_ids?.[0] ?? "";
          if (!policyId) {
            throw new Error("Existing Privy wallet has no attached policy; refusing to use an unrestricted wallet.");
          }
          return {
            wallet: existing,
            policyId,
            aggregationIds: [],
            created: false,
          };
        }
      }

      const initial = translateWritePolicyToPrivyPolicy({
        policyName: input.policyName,
        chainId: input.chainId,
        contractAddress: input.contractAddress,
        abi: input.abi,
        writePolicy: input.writePolicy,
        abiVerified: input.abiVerified,
      });
      if (!initial.ok) {
        throw new Error(initial.message);
      }

      const aggregationIdsByPlaceholder: Record<string, string> = {};
      const aggregationIds: string[] = [];
      for (const agg of initial.aggregations) {
        const createdAgg = await client.createAggregation(agg);
        aggregationIdsByPlaceholder[agg.placeholderKey] = createdAgg.id;
        aggregationIds.push(createdAgg.id);
      }

      const resolved = translateWritePolicyToPrivyPolicy({
        policyName: input.policyName,
        chainId: input.chainId,
        contractAddress: input.contractAddress,
        abi: input.abi,
        writePolicy: input.writePolicy,
        abiVerified: input.abiVerified,
        aggregationIdsByPlaceholder,
      });
      if (!resolved.ok) {
        throw new Error(resolved.message);
      }

      const createdPolicy = await client.createPolicy(resolved.policy);
      const wallet = await client.createWallet({
        policyIds: [createdPolicy.id],
        ownerId: input.ownerId,
        displayName: input.displayName ?? `PaySwap Base Sepolia (${input.contractAddress.slice(0, 10)})`,
      });

      return {
        wallet,
        policyId: createdPolicy.id,
        aggregationIds,
        created: true,
      };
    },

    async getTransaction(transactionId: string): Promise<PrivyTransactionRecord | null> {
      const res = await requestJson({
        method: "GET",
        path: `/transactions/${encodeURIComponent(transactionId)}`,
      });
      if (res.status === 404) return null;
      if (!res.ok || !res.json) {
        throw new Error(scrub(`Privy getTransaction failed (HTTP ${res.status})`));
      }
      return res.json as unknown as PrivyTransactionRecord;
    },

    async listWalletTransactions(
      walletId: string,
      limit = 20,
    ): Promise<readonly PrivyTransactionRecord[]> {
      const res = await requestJson({
        method: "GET",
        path: `/wallets/${encodeURIComponent(walletId)}/transactions?limit=${Math.max(1, Math.min(100, limit))}`,
      });
      if (!res.ok) {
        throw new Error(scrub(`Privy listWalletTransactions failed (HTTP ${res.status})`));
      }
      const rows = Array.isArray(res.json?.data)
        ? (res.json!.data as PrivyTransactionRecord[])
        : [];
      return rows;
    },

    async sendEthTransaction(input): Promise<PrivySendTransactionResult> {
      const initialKey = input.idempotencyKey ?? nextKey();
      if (input.chainId !== PAYSWAP_PRIVY_CHAIN_ID_NUM) {
        return {
          ok: false,
          code: "unsupported_chain",
          message: `Privy writes are restricted to Base Sepolia (chain ${PAYSWAP_PRIVY_CHAIN_ID_NUM}); got ${input.chainId}.`,
          mayHaveSubmitted: false,
          idempotencyKey: initialKey,
          attempts: 0,
        };
      }
      if (!isAddress(input.to)) {
        return {
          ok: false,
          code: "invalid_input",
          message: "Transaction recipient address must be a valid EVM address.",
          mayHaveSubmitted: false,
          idempotencyKey: initialKey,
          attempts: 0,
        };
      }

      const toChecksum = getAddress(input.to);
      const maxRetries = Math.max(0, Math.min(3, input.maxRetries ?? 1));
      let currentKey = initialKey;
      let attempts = 0;

      while (attempts <= maxRetries) {
        attempts += 1;
        const body = {
          method: "eth_sendTransaction",
          caip2: PAYSWAP_PRIVY_CHAIN_ID,
          chain_type: "ethereum",
          params: {
            transaction: {
              to: toChecksum,
              data: input.data,
              ...(input.value !== undefined ? { value: input.value } : {}),
              chain_id: PAYSWAP_PRIVY_CHAIN_ID_NUM,
            },
          },
        };

        let status = 0;
        let ok = false;
        let json: Record<string, unknown> | null = null;
        let transportError: string | null = null;

        try {
          const res = await requestJson({
            method: "POST",
            path: `/wallets/${encodeURIComponent(input.walletId)}/rpc`,
            body,
            idempotencyKey: currentKey,
            signWithAuthKey: true,
          });
          status = res.status;
          ok = res.ok;
          json = res.json;
        } catch (err) {
          transportError = scrub(err instanceof Error ? err.message : String(err));
        }

        if (ok && json) {
          const dataObj =
            typeof json.data === "object" && json.data !== null
              ? (json.data as Record<string, unknown>)
              : {};
          const txId =
            typeof dataObj.transaction_id === "string"
              ? dataObj.transaction_id
              : typeof json.transaction_id === "string"
                ? json.transaction_id
                : "";
          const hash = typeof dataObj.hash === "string" ? dataObj.hash : "";
          return {
            ok: true,
            transactionId: txId,
            hash,
            caip2: PAYSWAP_PRIVY_CHAIN_ID,
            idempotencyKey: currentKey,
            alreadySubmitted: false,
            attempts,
          };
        }

        // 4xx — deterministic client/policy rejection; never retry automatically.
        if (transportError === null && status >= 400 && status < 500) {
          const errCodeRaw = String(json?.code ?? json?.error ?? "");
          const isPolicyViolation = /policy_violation|policy/i.test(errCodeRaw);
          return {
            ok: false,
            code: isPolicyViolation
              ? "policy_violation"
              : status === 401
                ? "invalid_credentials"
                : status === 403
                  ? "forbidden"
                  : status === 429
                    ? "rate_limited"
                    : "invalid_input",
            status,
            message: scrub(
              isPolicyViolation
                ? "Privy wallet policy blocked this transaction."
                : `Privy rejected the transaction (HTTP ${status}).`,
            ),
            mayHaveSubmitted: false,
            idempotencyKey: currentKey,
            attempts,
          };
        }

        // 5xx or timeout/network error: Privy caches 5xx for /rpc idempotency keys for 24h.
        // MUST look up original transaction status BEFORE retrying with a fresh key.
        const maybeTxId =
          typeof json?.transaction_id === "string"
            ? json.transaction_id
            : typeof (json?.data as Record<string, unknown> | undefined)?.transaction_id === "string"
              ? String((json!.data as Record<string, unknown>).transaction_id)
              : undefined;

        const lookup = await lookupOriginalTransaction({
          walletId: input.walletId,
          transactionId: maybeTxId,
          idempotencyKey: currentKey,
          to: toChecksum,
          data: input.data,
        });

        if (lookup.kind === "found") {
          const txStatus = String(lookup.tx.status ?? "").toLowerCase();
          if (NON_FAILED_TX_STATUSES.has(txStatus) || !FAILED_TX_STATUSES.has(txStatus)) {
            return {
              ok: true,
              transactionId: lookup.tx.id,
              hash: lookup.tx.hash ?? "",
              caip2: PAYSWAP_PRIVY_CHAIN_ID,
              idempotencyKey: currentKey,
              alreadySubmitted: true,
              attempts,
            };
          }
          // Confirmed failed/reverted: safe to retry with a brand-new idempotency key if retries remain.
        } else if (lookup.kind === "lookup_failed") {
          return {
            ok: false,
            code: "tx_status_unknown",
            status: status || undefined,
            message: scrub(
              `Privy transaction status could not be verified after an error; refusing to retry to prevent duplicate spend (${lookup.message}).`,
            ),
            mayHaveSubmitted: true,
            idempotencyKey: currentKey,
            attempts,
          };
        }

        // Either not_found or confirmed failed: retry with a NEW idempotency key if retries remain.
        if (attempts > maxRetries) {
          return {
            ok: false,
            code: transportError !== null ? "network_error" : "server_error",
            status: status || undefined,
            message: scrub(
              transportError ?? `Privy returned HTTP ${status} and retries were exhausted.`,
            ),
            mayHaveSubmitted: false,
            idempotencyKey: currentKey,
            attempts,
          };
        }

        currentKey = nextKey();
      }

      return {
        ok: false,
        code: "server_error",
        message: "Privy transaction failed after retries.",
        mayHaveSubmitted: false,
        idempotencyKey: currentKey,
        attempts,
      };
    },
  };

  return client;
}
