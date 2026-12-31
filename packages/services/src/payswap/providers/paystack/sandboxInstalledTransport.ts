/**
 * PaySwap P8 — real Paystack test-mode installed-adapter transport (`simulated: false`).
 *
 * Bridges the adapter-creator profiles (`payment-lookup-v1`, `hosted-collection-v1`,
 * `payment-refund-v1`) and account verification to `https://api.paystack.co` using the
 * host's existing secure credential path (the connected test-mode `paystack` account in
 * `connectionStore` + `credentialPort` / Windows `custodianBridge`).
 *
 * Safety laws:
 * 1. Test-mode `sk_test_` secret keys ONLY: any live key (`sk_live_`, `rk_live_`) or
 *    non-`sk_test_` credential is refused before any network request. Under Windows
 *    custodian custody, the custodian enforces `sk_test_` server-side as well.
 * 2. Secrets never enter logs, error messages, durable records, or return fields.
 * 3. Deterministic Paystack reference from idempotencyKey (`derivePaystackReference`)
 *    ensures retries never create duplicate checkouts.
 */

import { sandboxRefundEvidence, withinSandboxBalance, type RefundEntry } from "../../sandboxRefundEvidence.js";
import { confirmSandboxMerchant, sandboxCredentialSource } from "../../sandboxAccount.js";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  isPayswapPayerEmail,
  payswapPspSecretCredentialKey,
  type PayswapResolvedTransaction,
} from "@zcode/shared/payswap";
import {
  CUSTODIAN_SECRET_MARKER,
  type PayswapAccountCredentialPort,
  type PayswapCustodianBridge,
} from "../../accounts/accountService.js";
import type { PayswapConnectionRecordStore } from "../../accounts/connectionRecordStore.js";
import type { PayswapInstalledServiceAccounts } from "../../accounts/installedAdapterAccounts.js";
import type { PayswapProfileReadTransport } from "../../installedAdapterReader.js";
import type {
  PayswapProfileWriteAnswer,
  PayswapProfileWriteTransport,
} from "../../installedWriteAdapter.js";
import {
  PAYSWAP_PAYSTACK_SANDBOX_API_BASE,
  PAYSWAP_PAYSTACK_SANDBOX_SERVICE,
} from "../../sandboxAdapterCatalogue.js";
import { derivePaystackReference } from "./writeOperations.js";

const DEFAULT_TIMEOUT_MS = 20_000;

export interface PaystackSandboxInstalledTransportDeps {
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "readAll">;
  readonly credentialPort: Pick<PayswapAccountCredentialPort, "load">;
  readonly custodianBridge?: Pick<PayswapCustodianBridge, "get" | "paystackPost">;
  readonly apiClient?: ApiClient;
  readonly apiBase?: string;
  readonly service?: string;
  readonly timeoutMs?: number;
}

type ResolvedPaystackAuth =
  | { readonly kind: "legacy"; readonly secret: string; readonly connectionId: string }
  | { readonly kind: "custodian"; readonly slot: string; readonly connectionId: string }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string };

function createDefaultApiClient(timeoutMs: number): ApiClient {
  return {
    async request(input: string | URL, init?: ApiRequestInit): Promise<Response> {
      const controller = new AbortController();
      const ms = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : timeoutMs;
      const timer = setTimeout(() => controller.abort(), ms);
      try {
        const { timeoutMs: _omit, signal: _outer, ...rest } = init ?? {};
        return await fetch(input, { ...rest, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },
  } as ApiClient;
}

function slotFromMarker(value: string): string | null {
  const idx = value.indexOf(CUSTODIAN_SECRET_MARKER);
  if (idx < 0) return null;
  const slot = value.slice(idx + CUSTODIAN_SECRET_MARKER.length).replace(/^:/, "");
  return slot.length > 0 ? slot : null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapPaystackTransactionStatus(raw: unknown): "settled" | "pending" | "failed" {
  const status = typeof raw === "string" ? raw.toLowerCase() : "";
  if (status === "success") return "settled";
  return status === "failed" ? "failed" : "pending";
}

function mapPaystackRefundStatus(raw: unknown): "settled" | "pending" | "failed" {
  const status = typeof raw === "string" ? raw.toLowerCase() : "";
  if (status === "processed") return "settled";
  return status === "failed" ? "failed" : "pending";
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function readMinorString(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return v;
  return undefined;
}

export function createPaystackSandboxInstalledTransport(
  deps: PaystackSandboxInstalledTransportDeps,
): {
  readonly accounts: PayswapInstalledServiceAccounts;
  readonly readTransport: PayswapProfileReadTransport;
  readonly writeTransports: readonly PayswapProfileWriteTransport[];
  readonly resolveTransaction: (input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly canonicalKind: "charge" | "collection";
  }) => Promise<PayswapResolvedTransaction | null>;
} {
  const service = deps.service ?? PAYSWAP_PAYSTACK_SANDBOX_SERVICE;
  const apiBase = (deps.apiBase ?? PAYSWAP_PAYSTACK_SANDBOX_API_BASE).replace(/\/+$/, "");
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = deps.apiClient ?? createDefaultApiClient(timeoutMs);
  const apiHost = new URL(apiBase).host;

  async function loadAuth(connectionId: string, verifying = false): Promise<ResolvedPaystackAuth> {
    const records = await deps.connectionStore.readAll();
    const match = sandboxCredentialSource(records, connectionId, "paystack", verifying);
    if (!match) {
      return {
        kind: "refused",
        code: "sandbox_credentials_not_connected",
        detail: "No connected test-mode Paystack account is available in PaySwap credentials.",
      };
    }
    const secretKind = match.secretKinds[0] ?? "api-key";
    const keyName = payswapPspSecretCredentialKey("paystack", match.connectionId, secretKind);
    const loaded = await deps.credentialPort.load(keyName);
    if (!loaded) {
      return {
        kind: "refused",
        code: "sandbox_credentials_missing",
        detail: "Paystack test-mode secret key is missing from secure storage.",
      };
    }
    const slot = slotFromMarker(loaded);
    if (slot !== null) {
      if (!deps.custodianBridge) {
        return {
          kind: "refused",
          code: "custodian_unavailable",
          detail: "Paystack credential is custodian-managed, but no custodian bridge is active.",
        };
      }
      return { kind: "custodian", slot, connectionId: match.connectionId };
    }
    // Strictly require sk_test_ — refuse sk_live_, rk_live_, rk_test_, pk_* before any network call.
    if (!loaded.startsWith("sk_test_")) {
      return {
        kind: "refused",
        code: "live_key_refused",
        detail: "Paystack sandbox transport only accepts sk_test_ secret keys.",
      };
    }
    return { kind: "legacy", secret: loaded, connectionId: match.connectionId };
  }

  async function sendGet(auth: Extract<ResolvedPaystackAuth, { kind: "legacy" | "custodian" }>, path: string): Promise<{ status: number; body: string }> {
    if (auth.kind === "custodian") {
      return deps.custodianBridge!.get(path, auth.slot, apiHost);
    }
    const response = await client.request(`${apiBase}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.secret}` },
      timeoutMs,
    });
    return { status: response.status, body: await response.text() };
  }

  async function sendPost(
    auth: Extract<ResolvedPaystackAuth, { kind: "legacy" | "custodian" }>,
    path: string,
    body: string,
  ): Promise<{ status: number; body: string }> {
    if (auth.kind === "custodian") {
      if (typeof deps.custodianBridge?.paystackPost !== "function") {
        throw new Error("custodian bridge does not provide paystackPost");
      }
      return deps.custodianBridge.paystackPost({ path, slot: auth.slot, body });
    }
    const response = await client.request(`${apiBase}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.secret}`,
        "Content-Type": "application/json",
      },
      body,
      timeoutMs,
    });
    return { status: response.status, body: await response.text() };
  }

  type ConfirmedAuth = Extract<ResolvedPaystackAuth, { kind: "legacy" | "custodian" }> & { providerAccountId: string };

  function verifyMerchant(auth: Extract<ResolvedPaystackAuth, { kind: "legacy" | "custodian" }>, connectionId: string, verifying: boolean) {
    return confirmSandboxMerchant(deps.connectionStore, "paystack", connectionId, auth.connectionId, verifying,
      path => sendGet(auth, path));
  }

  const accounts: PayswapInstalledServiceAccounts = {
    service,
    simulated: false,
    verify: async ({ mode, connectionId }) => {
      if (mode !== "test") return { kind: "auth-failed" };
      const auth = await loadAuth(connectionId, true);
      if (auth.kind === "refused") {
        return auth.code === "live_key_refused" ? { kind: "auth-failed" } : { kind: "unavailable", detail: auth.detail };
      }
      return verifyMerchant(auth, connectionId, true);
    },
  };

  async function resolveAuth(connectionId: string, writeCurrency?: string) {
    return confirmAuth(connectionId, await loadAuth(connectionId), writeCurrency);
  }

  async function confirmAuth(
    connectionId: string, auth: ResolvedPaystackAuth, writeCurrency?: string,
  ): Promise<ConfirmedAuth | Extract<ResolvedPaystackAuth, { kind: "refused" }>> {
    if (auth.kind === "refused") return auth;
    const proof = await verifyMerchant(auth, connectionId, false);
    if (proof.kind !== "verified") {
      return { kind: "refused", code: "merchant_unverified",
        detail: proof.kind === "unavailable" ? proof.detail : "Reconnect the selected test account." };
    }
    if (writeCurrency !== undefined && !proof.currencies.includes(writeCurrency)) {
      return { kind: "refused", code: "currency_unverified", detail: "This account did not confirm the requested currency." };
    }
    return { ...auth, providerAccountId: proof.providerAccountId };
  }

  async function lookupByReference(
    auth: ConfirmedAuth,
    ref: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    if (!ref) return { reference: "", status: "no-record" };
    // Numeric IDs are Paystack refund IDs; otherwise verify transaction reference first.
    if (/^[0-9]+$/.test(ref)) {
      const refundReply = await sendGet(auth, `/refund/${encodeURIComponent(ref)}`);
      if (refundReply.status === 200) {
        const json = parseJsonObject(refundReply.body);
        const data = json && json.status === true && json.data && typeof json.data === "object"
          ? (json.data as Record<string, unknown>)
          : null;
        if (data) {
          const amountMinor = readMinorString(data, "amount");
          const currency = readOptionalString(data, "currency")?.toUpperCase();
          const settledAt = readOptionalString(data, "updatedAt") ?? readOptionalString(data, "createdAt");
          return {
            reference: String(data.id ?? ref),
            status: mapPaystackRefundStatus(data.status),
            ...(amountMinor !== undefined ? { amountMinor } : {}),
            ...(currency !== undefined ? { currency } : {}),
            ...(settledAt !== undefined ? { settledAt } : {}),
          };
        }
      }
      if (refundReply.status === 404) return { reference: ref, status: "no-record" };
      throw new Error(`Paystack refund lookup failed with HTTP ${refundReply.status}`);
    }

    const txReply = await sendGet(auth, `/transaction/verify/${encodeURIComponent(ref)}`);
    if (txReply.status === 404) return { reference: ref, status: "no-record" };
    if (txReply.status === 400) {
      const json = parseJsonObject(txReply.body);
      const msg = typeof json?.message === "string" ? json.message.toLowerCase() : "";
      if (msg.includes("not found")) return { reference: ref, status: "no-record" };
    }
    if (txReply.status !== 200) {
      throw new Error(`Paystack transaction verify failed with HTTP ${txReply.status}`);
    }
    const json = parseJsonObject(txReply.body);
    const data = json && json.status === true && json.data && typeof json.data === "object"
      ? (json.data as Record<string, unknown>)
      : null;
    if (!data) throw new Error("Paystack transaction verify returned an unexpected payload");
    const amountMinor = readMinorString(data, "amount");
    const currency = readOptionalString(data, "currency")?.toUpperCase();
    const transactionId = readMinorString(data, "id");
    if ((data.integration !== undefined && String(data.integration) !== auth.providerAccountId) ||
        data.reference !== ref || data.domain !== "test" || !transactionId || !amountMinor || !currency) {
      throw new Error("Paystack transaction does not match the test payment");
    }
    const settledAt = data.status === "success" ? readOptionalString(data, "paid_at") : undefined;
    return {
      reference: ref, transactionId,
      status: mapPaystackTransactionStatus(data.status),
      ...(amountMinor !== undefined ? { amountMinor } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(settledAt !== undefined ? { settledAt } : {}),
    };
  }

  const readTransport: PayswapProfileReadTransport = {
    service,
    profile: "payment-lookup-v1",
    simulated: false,
    read: async ({ account, inputs }) => {
      const auth = await resolveAuth(account.connectionId);
      if (auth.kind === "refused") throw new Error(auth.detail);
      return lookupByReference(auth, inputs.paymentReference ?? "");
    },
  };

  const createTransport: PayswapProfileWriteTransport = {
    service,
    profile: "hosted-collection-v1",
    simulated: false,
    write: async ({ account, inputs, idempotencyKey }): Promise<PayswapProfileWriteAnswer> => {
      const amountNum = Number(inputs.amountMinor ?? "");
      if (!Number.isSafeInteger(amountNum) || amountNum <= 0) {
        return { kind: "refused", code: "invalid_amount", message: "Invalid Paystack minor amount" };
      }
      // Reject live keys first. Never ask the provider for evidence until local inputs are valid.
      const selected = await loadAuth(account.connectionId);
      if (selected.kind === "refused") {
        return { kind: "refused", code: selected.code, message: selected.detail };
      }
      const payerEmail = (inputs.payerContactRef ?? "").trim();
      if (!isPayswapPayerEmail(payerEmail)) {
        return {
          kind: "refused",
          code: "payer_email_missing",
          message: "Paystack requires a payer email address for each payment.",
        };
      }
      const auth = await confirmAuth(account.connectionId, selected, inputs.currency ?? "");
      if (auth.kind === "refused") {
        return { kind: "refused", code: auth.code, message: auth.detail };
      }
      const reference = derivePaystackReference(idempotencyKey);
      const body = JSON.stringify({
        email: payerEmail,
        amount: amountNum,
        currency: (inputs.currency ?? "").toUpperCase(),
        reference,
      });
      const reply = await sendPost(auth, "/transaction/initialize", body);
      if (reply.status === 0) throw new Error("Paystack initialize transport failed");
      const json = parseJsonObject(reply.body);
      if (reply.status >= 400 && reply.status < 500) {
        const message = typeof json?.message === "string" ? json.message : `HTTP ${reply.status}`;
        // Duplicate reference on retry: read back existing transaction rather than failing.
        if (message.toLowerCase().includes("duplicate")) {
          throw new Error("Duplicate Paystack reference. Reconcile the original checkout.");
        }
        return { kind: "refused", code: `paystack_http_${reply.status}`, message };
      }
      if (reply.status < 200 || reply.status >= 300 || !json || json.status !== true) {
        throw new Error(`Paystack initialize returned HTTP ${reply.status}`);
      }
      const data = json.data && typeof json.data === "object" ? (json.data as Record<string, unknown>) : null;
      const checkoutActionUrl = data ? readOptionalString(data, "authorization_url") : undefined;
      const returnedRef = data?.reference;
      if (returnedRef !== reference) throw new Error("Paystack initialization reference mismatch");
      if (!checkoutActionUrl) {
        throw new Error("Paystack initialize response omitted authorization_url");
      }
      return {
        kind: "created",
        fields: {
          reference: returnedRef,
          status: "pending",
          checkoutActionUrl,
        },
      };
    },
    recoverReference: async ({ account, idempotencyKey }) => {
      const auth = await resolveAuth(account.connectionId);
      if (auth.kind === "refused") return null;
      const derived = derivePaystackReference(idempotencyKey);
      try {
        const found = await lookupByReference(auth, derived);
        return found.status === "no-record" ? null : derived;
      } catch {
        return null;
      }
    },
  };

  const refundTransport: PayswapProfileWriteTransport = {
    service,
    profile: "payment-refund-v1",
    simulated: false,
    write: async ({ account, inputs }): Promise<PayswapProfileWriteAnswer> => {
      const auth = await resolveAuth(account.connectionId, inputs.currency ?? "");
      if (auth.kind === "refused") {
        return { kind: "refused", code: auth.code, message: auth.detail };
      }
      const amountNum = Number(inputs.amountMinor ?? "");
      if (!Number.isSafeInteger(amountNum) || amountNum <= 0) {
        return { kind: "refused", code: "invalid_amount", message: "Invalid Paystack refund amount" };
      }
      const transaction = inputs.paymentReference ?? "";
      if (!transaction) {
        return { kind: "refused", code: "missing_payment_reference", message: "Refund requires paymentReference" };
      }
      const evidence = await resolveTransaction({
        connectionId: account.connectionId, providerObjectId: transaction, canonicalKind: "collection",
      });
      if (!withinSandboxBalance(evidence, inputs.currency ?? "", String(amountNum))) {
        return { kind: "refused", code: "refund_capacity_unverified", message: "Check this payment and its remaining balance." };
      }
      const body = JSON.stringify({
        transaction,
        amount: amountNum,
        currency: (inputs.currency ?? "").toUpperCase(),
      });
      const reply = await sendPost(auth, "/refund", body);
      if (reply.status === 0) throw new Error("Paystack refund transport failed");
      const json = parseJsonObject(reply.body);
      if (reply.status >= 400 && reply.status < 500) {
        const message = typeof json?.message === "string" ? json.message : `HTTP ${reply.status}`;
        return { kind: "refused", code: `paystack_http_${reply.status}`, message };
      }
      if (reply.status < 200 || reply.status >= 300 || !json || json.status !== true) {
        throw new Error(`Paystack refund returned HTTP ${reply.status}`);
      }
      const data = json.data && typeof json.data === "object" ? (json.data as Record<string, unknown>) : null;
      if (!data || data.id === undefined || data.id === null) {
        throw new Error("Paystack refund response omitted refund id");
      }
      const settledAt = readOptionalString(data, "updatedAt") ?? readOptionalString(data, "createdAt") ?? new Date().toISOString();
      return {
        kind: "created",
        fields: {
          reference: String(data.id),
          status: mapPaystackRefundStatus(data.status),
          amountMinor: readMinorString(data, "amount") ?? String(amountNum),
          currency: (readOptionalString(data, "currency") ?? inputs.currency ?? "").toUpperCase(),
          settledAt,
        },
      };
    },
  };

  async function resolveTransaction(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly canonicalKind: "charge" | "collection";
  }): Promise<PayswapResolvedTransaction | null> {
    const auth = await resolveAuth(input.connectionId);
    if (auth.kind === "refused") return null;
    try {
      const found = await lookupByReference(auth, input.providerObjectId);
      if (found.status === "no-record") {
        return {
          providerObjectId: input.providerObjectId,
          canonicalKind: input.canonicalKind,
          owned: false,
          lifecyclePermitsRefund: false,
          currency: null,
        };
      }
      const currency = typeof found.currency === "string" ? found.currency : null;
      const amountMinor = typeof found.amountMinor === "string" ? found.amountMinor : null;
      if (found.status !== "settled" || !amountMinor || !currency || typeof found.transactionId !== "string") return null;
      const transactionId = found.transactionId;
      if (!/^[1-9][0-9]{0,19}$/.test(transactionId)) return null;
      const refunds: RefundEntry[] = [];
      // Refuse an incomplete page or a changing total. Never infer "no refunds" from a failed GET.
      let total: number | undefined;
      for (let page = 1; page <= 10; page++) {
        const result = await sendGet(auth, "/refund?transaction=" + transactionId + "&perPage=100&page=" + page);
        if (result.status !== 200) return null;
        const payload = parseJsonObject(result.body);
        const meta = payload?.meta as Record<string, unknown> | undefined;
        if (payload?.status !== true || !Array.isArray(payload.data) || !meta ||
            meta.page !== page || !Number.isSafeInteger(meta.total) || Number(meta.total) < 0 ||
            (total !== undefined && meta.total !== total)) return null;
        total = Number(meta.total);
        if (payload.data.length !== Math.min(100, total - refunds.length)) return null;
        for (const item of payload.data) {
          if (!item || String(item.transaction) !== transactionId || (item.domain != null && item.domain !== "test")) return null;
          const amount = readMinorString(item, "amount");
          const id = readMinorString(item, "id");
          if (!id || !amount || item.currency !== currency ||
              !["processed", "pending", "processing", "needs-attention", "failed"].includes(item.status)) return null;
          refunds.push({ id, currency, amountMinor: amount, state: item.status === "processed" ? "complete"
            : item.status === "failed" ? "failed" : "held" });
        }
        if (refunds.length === total) return sandboxRefundEvidence(input, currency, amountMinor, refunds);
      }
      return null;
    } catch {
      return null;
    }
  }

  return {
    accounts,
    readTransport,
    writeTransports: [createTransport, refundTransport],
    resolveTransaction,
  };
}
