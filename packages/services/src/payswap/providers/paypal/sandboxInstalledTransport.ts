/**
 * PaySwap P8 — real PayPal Sandbox installed-adapter transport (`simulated: false`).
 *
 * Bridges the adapter-creator profiles (`payment-lookup-v1`, `hosted-collection-v1`,
 * `order-capture-v1`, `payment-refund-v1`) and account verification to
 * `https://api-m.sandbox.paypal.com` using the host's existing secure credential path
 * (the connected test-mode `paypal` account in `connectionStore` + `credentialPort` /
 * Windows `custodianBridge`).
 *
 * Safety laws:
 * 1. Sandbox ONLY: base URL is locked to `https://api-m.sandbox.paypal.com` (never
 *    `https://api-m.paypal.com`). Any live host is refused before any network request.
 * 2. Secrets and transient OAuth2 access tokens never enter logs, durable records, or
 *    return fields. Under Windows custodian custody, token exchange and API calls happen
 *    entirely inside the SYSTEM custodian.
 * 3. Every mutating POST carries `PayPal-Request-Id: <idempotencyKey>`.
 */

import { sandboxRefundEvidence, withinSandboxBalance, type RefundEntry } from "../../sandboxRefundEvidence.js";
import { confirmSandboxMerchant, sandboxCredentialSource } from "../../sandboxAccount.js";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  payswapFromMinorUnits,
  payswapPspSecretCredentialKey,
  payswapToMinorUnits,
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
  PAYSWAP_PAYPAL_SANDBOX_API_BASE,
  PAYSWAP_PAYPAL_SANDBOX_SERVICE,
} from "../../sandboxAdapterCatalogue.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const PAYPAL_SANDBOX_TOKEN_PATH = "/v1/oauth2/token";

export interface PaypalSandboxInstalledTransportDeps {
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "readAll">;
  readonly credentialPort: Pick<PayswapAccountCredentialPort, "load">;
  readonly custodianBridge?: Pick<
    PayswapCustodianBridge,
    "post" | "tokenGet" | "paypalSandboxPost"
  >;
  readonly apiClient?: ApiClient;
  /** Must be `https://api-m.sandbox.paypal.com` (or loopback in tests). Live hosts are refused. */
  readonly apiBase?: string;
  readonly service?: string;
  readonly timeoutMs?: number;
}

type ResolvedPaypalAuth =
  | {
      readonly kind: "legacy";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly connectionId: string;
    }
  | {
      readonly kind: "custodian";
      readonly clientIdSlot: string;
      readonly clientSecretSlot: string;
      readonly connectionId: string;
    }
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

function assertSandboxBaseUrl(rawBase: string): string {
  const normalized = rawBase.replace(/\/+$/, "");
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase();
  const isOfficialSandbox = parsed.protocol === "https:" && host === "api-m.sandbox.paypal.com";
  const isLoopback = host === "127.0.0.1" || host === "localhost";
  if (!isOfficialSandbox && !isLoopback) {
    throw new Error(`PayPal sandbox transport refuses non-sandbox host '${parsed.host}'`);
  }
  return normalized;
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

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function mapPaypalOrderStatus(raw: unknown): "pending" | "failed" {
  const s = typeof raw === "string" ? raw.toUpperCase() : "";
  // An order alone never proves capture.
  if (s === "VOIDED") return "failed";
  return "pending";
}

function mapPaypalRefundStatus(raw: unknown): "settled" | "pending" | "failed" {
  const s = typeof raw === "string" ? raw.toUpperCase() : "";
  if (s === "COMPLETED") return "settled";
  return s === "FAILED" || s === "CANCELLED" ? "failed" : "pending";
}

function parsePaypalAmountToMinor(
  amountObj: unknown,
): { readonly amountMinor: string; readonly currency: string } | null {
  if (!amountObj || typeof amountObj !== "object") return null;
  const rec = amountObj as Record<string, unknown>;
  const value = readOptionalString(rec, "value");
  const currency = readOptionalString(rec, "currency_code")?.toUpperCase();
  if (!value || !currency) return null;
  const converted = payswapToMinorUnits({ value, currency });
  if (!converted.ok) return null;
  return { amountMinor: converted.value, currency };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function orderUnit(order: Record<string, unknown>, ref: string) {
  const units = order.purchase_units;
  if (order.id !== ref || !Array.isArray(units) || units.length !== 1) return null;
  const unit = record(units[0]);
  const amount = parsePaypalAmountToMinor(unit?.amount);
  const merchant = record(unit?.payee)?.merchant_id;
  if (!amount || typeof merchant !== "string" || !merchant.trim()) return null;
  return { ...amount, merchant, payments: record(unit?.payments) };
}

function extractApprovalUrl(order: Record<string, unknown>): string | undefined {
  const links = Array.isArray(order.links) ? order.links : [];
  for (const link of links) {
    if (!link || typeof link !== "object") continue;
    const rec = link as Record<string, unknown>;
    const rel = readOptionalString(rec, "rel");
    const href = readOptionalString(rec, "href");
    if ((rel === "approve" || rel === "payer-action") && href) return href;
  }
  return undefined;
}

function extractPaypalErrorCode(body: string, status: number): { code: string; message: string } {
  const json = parseJsonObject(body);
  const details = Array.isArray(json?.details) ? json.details : [];
  const firstDetail = details[0] && typeof details[0] === "object" ? (details[0] as Record<string, unknown>) : null;
  const issue = firstDetail ? readOptionalString(firstDetail, "issue") : undefined;
  const name = json ? readOptionalString(json, "name") : undefined;
  const description =
    (firstDetail ? readOptionalString(firstDetail, "description") : undefined) ??
    (json ? readOptionalString(json, "message") : undefined) ??
    `HTTP ${status}`;
  return { code: issue ?? name ?? `paypal_http_${status}`, message: description };
}

export function createPaypalSandboxInstalledTransport(
  deps: PaypalSandboxInstalledTransportDeps,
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
  const service = deps.service ?? PAYSWAP_PAYPAL_SANDBOX_SERVICE;
  const apiBase = assertSandboxBaseUrl(deps.apiBase ?? PAYSWAP_PAYPAL_SANDBOX_API_BASE);
  const tokenUrl = `${apiBase}${PAYPAL_SANDBOX_TOKEN_PATH}`;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = deps.apiClient ?? createDefaultApiClient(timeoutMs);

  async function loadAuth(connectionId: string, verifying = false): Promise<ResolvedPaypalAuth> {
    const records = await deps.connectionStore.readAll();
    const match = sandboxCredentialSource(records, connectionId, "paypal", verifying);
    if (!match) {
      return {
        kind: "refused",
        code: "sandbox_credentials_not_connected",
        detail: "No connected test-mode PayPal account is available in PaySwap credentials.",
      };
    }
    const idKey = payswapPspSecretCredentialKey("paypal", match.connectionId, "client-id");
    const secretKey = payswapPspSecretCredentialKey("paypal", match.connectionId, "client-secret");
    const [clientId, clientSecret] = await Promise.all([
      deps.credentialPort.load(idKey),
      deps.credentialPort.load(secretKey),
    ]);
    if (!clientId || !clientSecret) {
      return {
        kind: "refused",
        code: "sandbox_credentials_missing",
        detail: "PayPal sandbox client credentials are missing from secure storage.",
      };
    }
    const idSlot = slotFromMarker(clientId);
    const secretSlot = slotFromMarker(clientSecret);
    if (idSlot !== null || secretSlot !== null) {
      if (idSlot === null || secretSlot === null || !deps.custodianBridge) {
        return {
          kind: "refused",
          code: "custodian_unavailable",
          detail: "PayPal sandbox credentials require an active custodian bridge.",
        };
      }
      return {
        kind: "custodian",
        clientIdSlot: idSlot,
        clientSecretSlot: secretSlot,
        connectionId: match.connectionId,
      };
    }
    return {
      kind: "legacy",
      clientId,
      clientSecret,
      connectionId: match.connectionId,
    };
  }

  async function exchangeTokenLegacy(clientId: string, clientSecret: string): Promise<{ status: number; body: string }> {
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
    const response = await client.request(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      timeoutMs,
    });
    return { status: response.status, body: await response.text() };
  }

  async function sendGet(
    auth: Extract<ResolvedPaypalAuth, { kind: "legacy" | "custodian" }>,
    path: string,
  ): Promise<{ status: number; body: string }> {
    const dataUrl = `${apiBase}${path}`;
    if (auth.kind === "custodian") {
      return deps.custodianBridge!.tokenGet(tokenUrl, auth.clientIdSlot, auth.clientSecretSlot, dataUrl);
    }
    const tok = await exchangeTokenLegacy(auth.clientId, auth.clientSecret);
    if (tok.status !== 200) throw new Error(`PayPal sandbox token exchange returned HTTP ${tok.status}`);
    const parsed = parseJsonObject(tok.body);
    const accessToken = parsed ? readOptionalString(parsed, "access_token") : undefined;
    if (!accessToken) throw new Error("PayPal sandbox token response omitted access_token");
    const response = await client.request(dataUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs,
    });
    return { status: response.status, body: await response.text() };
  }

  async function sendPost(
    auth: Extract<ResolvedPaypalAuth, { kind: "legacy" | "custodian" }>,
    path: string,
    idempotencyKey: string,
    body: string,
  ): Promise<{ status: number; body: string }> {
    if (auth.kind === "custodian") {
      if (typeof deps.custodianBridge?.paypalSandboxPost !== "function") {
        throw new Error("custodian bridge does not provide paypalSandboxPost");
      }
      return deps.custodianBridge.paypalSandboxPost({
        tokenUrl,
        userSlot: auth.clientIdSlot,
        passSlot: auth.clientSecretSlot,
        path,
        idempotencyKey,
        body,
      });
    }
    const tok = await exchangeTokenLegacy(auth.clientId, auth.clientSecret);
    if (tok.status !== 200) throw new Error(`PayPal sandbox token exchange returned HTTP ${tok.status}`);
    const parsed = parseJsonObject(tok.body);
    const accessToken = parsed ? readOptionalString(parsed, "access_token") : undefined;
    if (!accessToken) throw new Error("PayPal sandbox token response omitted access_token");
    const response = await client.request(`${apiBase}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": idempotencyKey,
      },
      body,
      timeoutMs,
    });
    return { status: response.status, body: await response.text() };
  }

  type ConfirmedAuth = Extract<ResolvedPaypalAuth, { kind: "legacy" | "custodian" }> & { providerAccountId: string };

  function verifyMerchant(auth: Extract<ResolvedPaypalAuth, { kind: "legacy" | "custodian" }>, connectionId: string, verifying: boolean) {
    return confirmSandboxMerchant(deps.connectionStore, "paypal", connectionId, auth.connectionId, verifying,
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

  async function resolveAuth(
    connectionId: string, writeCurrency?: string,
  ): Promise<ConfirmedAuth | Extract<ResolvedPaypalAuth, { kind: "refused" }>> {
    const auth = await loadAuth(connectionId);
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

  async function captureEvidence(
    auth: ConfirmedAuth,
    order: Record<string, unknown>, ref: string,
  ) {
    const unit = orderUnit(order, ref);
    const captures = unit?.payments?.captures;
    if (!unit || unit.merchant !== auth.providerAccountId || order.status !== "COMPLETED" || !Array.isArray(captures) || captures.length !== 1) return null;
    const summary = record(captures[0]);
    const id = summary?.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const reply = await sendGet(auth, "/v2/payments/captures/" + id);
    const actual = reply.status === 200 ? parseJsonObject(reply.body) : null;
    if (!actual || actual.id !== id || !summary || actual.status !== summary.status ||
        !["COMPLETED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(String(actual.status))) return null;
    const orderId = record(record(actual.supplementary_data)?.related_ids)?.order_id;
    if (orderId !== undefined && orderId !== ref) return null;
    for (const item of [summary, actual]) {
      const amount = parsePaypalAmountToMinor(item.amount);
      const seller = record(item.payee)?.merchant_id;
      if (amount?.amountMinor !== unit.amountMinor || amount.currency !== unit.currency ||
          (seller !== undefined && seller !== unit.merchant)) return null;
    }
    return { id, unit, status: actual.status, settledAt: readOptionalString(actual, "create_time") };
  }

  async function lookupByReference(
    auth: ConfirmedAuth,
    ref: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    if (!ref) return { reference: "", status: "no-record" };
    const orderReply = await sendGet(auth, `/v2/checkout/orders/${encodeURIComponent(ref)}`);
    if (orderReply.status === 200) {
      const order = parseJsonObject(orderReply.body);
      if (!order) throw new Error("PayPal order lookup returned non-JSON payload");
      if (order.id !== ref) throw new Error("PayPal order reference mismatch");
      const unit = orderUnit(order, ref);
      if (!unit || unit.merchant !== auth.providerAccountId) throw new Error("PayPal seller mismatch");
      const capture = await captureEvidence(auth, order, ref);
      return {
        reference: ref,
        status: capture ? "settled" : mapPaypalOrderStatus(order.status),
        ...(unit ? { amountMinor: unit.amountMinor, currency: unit.currency } : {}),
        ...(capture?.settledAt ? { settledAt: capture.settledAt } : {}),
      };
    }
    if (orderReply.status === 404) {
      const refundReply = await sendGet(auth, `/v2/payments/refunds/${encodeURIComponent(ref)}`);
      if (refundReply.status === 404) return { reference: ref, status: "no-record" };
      if (refundReply.status !== 200) {
        throw new Error(`PayPal refund lookup failed with HTTP ${refundReply.status}`);
      }
      const refund = parseJsonObject(refundReply.body);
      if (!refund || refund.id !== ref) throw new Error("PayPal refund reference mismatch");
      const amount = parsePaypalAmountToMinor(refund.amount);
      const settledAt = readOptionalString(refund, "update_time") ?? readOptionalString(refund, "create_time");
      return {
        reference: readOptionalString(refund, "id") ?? ref,
        status: mapPaypalRefundStatus(refund.status),
        ...(amount ? { amountMinor: amount.amountMinor, currency: amount.currency } : {}),
        ...(settledAt ? { settledAt } : {}),
      };
    }
    throw new Error(`PayPal order lookup failed with HTTP ${orderReply.status}`);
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
      const auth = await resolveAuth(account.connectionId, inputs.currency ?? "");
      if (auth.kind === "refused") {
        return { kind: "refused", code: auth.code, message: auth.detail };
      }
      const currency = (inputs.currency ?? "").toUpperCase();
      const formatted = payswapFromMinorUnits(inputs.amountMinor ?? "", currency);
      if (!formatted.ok) {
        return { kind: "refused", code: formatted.code, message: "Invalid PayPal order amount" };
      }
      const body = JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: {
              currency_code: currency,
              value: formatted.value,
            },
          },
        ],
      });
      const reply = await sendPost(auth, "/v2/checkout/orders", idempotencyKey, body);
      if (reply.status === 0) throw new Error("PayPal order create transport failed");
      if (reply.status >= 400 && reply.status < 500) {
        const err = extractPaypalErrorCode(reply.body, reply.status);
        return { kind: "refused", code: err.code, message: err.message };
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new Error(`PayPal order create returned HTTP ${reply.status}`);
      }
      const order = parseJsonObject(reply.body);
      const id = order ? readOptionalString(order, "id") : undefined;
      const checkoutActionUrl = order ? extractApprovalUrl(order) : undefined;
      const tokens = checkoutActionUrl ? new URL(checkoutActionUrl).searchParams.getAll("token") : [];
      if (!id || !checkoutActionUrl || tokens.length !== 1 || tokens[0] !== id) {
        throw new Error("PayPal order create response omitted id or approve link");
      }
      return {
        kind: "created",
        fields: {
          reference: id,
          status: mapPaypalOrderStatus(order?.status),
          checkoutActionUrl,
        },
      };
    },
  };

  const captureTransport: PayswapProfileWriteTransport = {
    service,
    profile: "order-capture-v1",
    simulated: false,
    write: async ({ account, inputs, idempotencyKey, approvedAmount }): Promise<PayswapProfileWriteAnswer> => {
      const auth = await resolveAuth(account.connectionId, approvedAmount?.currency ?? "");
      if (auth.kind === "refused") {
        return { kind: "refused", code: auth.code, message: auth.detail };
      }
      const orderId = inputs.paymentReference ?? "";
      if (!orderId) {
        return { kind: "refused", code: "missing_payment_reference", message: "Capture requires paymentReference" };
      }
      const check = await sendGet(auth, "/v2/checkout/orders/" + encodeURIComponent(orderId));
      const before = check.status === 200 ? parseJsonObject(check.body) : null;
      const unit = before ? orderUnit(before, orderId) : null;
      const approved = approvedAmount ? payswapToMinorUnits(approvedAmount) : null;
      if (!unit || unit.merchant !== auth.providerAccountId || before?.status !== "APPROVED" || !approved?.ok ||
          approved.value !== unit.amountMinor || approvedAmount?.currency !== unit.currency ||
          unit.payments?.captures !== undefined) {
        return { kind: "refused", code: "order_changed", message: "Confirm the current PayPal order and amount." };
      }
      const reply = await sendPost(
        auth,
        `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
        idempotencyKey,
        "{}",
      );
      if (reply.status === 0) throw new Error("PayPal order capture transport failed");
      if (reply.status >= 400 && reply.status < 500) {
        const err = extractPaypalErrorCode(reply.body, reply.status);
        return { kind: "refused", code: err.code, message: err.message };
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new Error(`PayPal order capture returned HTTP ${reply.status}`);
      }
      const order = parseJsonObject(reply.body);
      if (!order) throw new Error("PayPal order capture returned non-JSON payload");
      if (order.id !== orderId) throw new Error("PayPal capture response named a different order");
      // Only the independent order + capture read can settle a submitted capture.
      return { kind: "created", fields: { reference: orderId, status: "pending" } };
    },
  };

  const refundTransport: PayswapProfileWriteTransport = {
    service,
    profile: "payment-refund-v1",
    simulated: false,
    write: async ({ account, inputs, idempotencyKey }): Promise<PayswapProfileWriteAnswer> => {
      const auth = await resolveAuth(account.connectionId, inputs.currency ?? "");
      if (auth.kind === "refused") {
        return { kind: "refused", code: auth.code, message: auth.detail };
      }
      const ref = inputs.paymentReference ?? "";
      if (!ref) {
        return { kind: "refused", code: "missing_payment_reference", message: "Refund requires paymentReference" };
      }
      const currency = (inputs.currency ?? "").toUpperCase();
      const formatted = payswapFromMinorUnits(inputs.amountMinor ?? "", currency);
      if (!formatted.ok) {
        return { kind: "refused", code: formatted.code, message: "Invalid PayPal refund amount" };
      }
      const verified = await refundEvidence(auth, { providerObjectId: ref, canonicalKind: "collection" });
      if (!verified || !withinSandboxBalance(verified.evidence, currency, inputs.amountMinor ?? "")) {
        return { kind: "refused", code: "refund_capacity_unverified", message: "Check this capture and its remaining balance." };
      }
      const captureId = verified.captureId;
      const body = JSON.stringify({
        amount: {
          value: formatted.value,
          currency_code: currency,
        },
      });
      const reply = await sendPost(
        auth,
        `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
        idempotencyKey,
        body,
      );
      if (reply.status === 0) throw new Error("PayPal refund transport failed");
      if (reply.status >= 400 && reply.status < 500) {
        const err = extractPaypalErrorCode(reply.body, reply.status);
        return { kind: "refused", code: err.code, message: err.message };
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new Error(`PayPal refund returned HTTP ${reply.status}`);
      }
      const refund = parseJsonObject(reply.body);
      const id = refund ? readOptionalString(refund, "id") : undefined;
      if (!id) throw new Error("PayPal refund response omitted id");
      const amount = parsePaypalAmountToMinor(refund?.amount);
      const settledAt =
        (refund ? readOptionalString(refund, "update_time") ?? readOptionalString(refund, "create_time") : undefined) ??
        new Date().toISOString();
      return {
        kind: "created",
        fields: {
          reference: id,
          status: mapPaypalRefundStatus(refund?.status),
          amountMinor: amount?.amountMinor ?? inputs.amountMinor ?? "",
          currency: amount?.currency ?? currency,
          settledAt,
        },
      };
    },
  };

  async function refundEvidence(
    auth: ConfirmedAuth,
    target: Pick<PayswapResolvedTransaction, "providerObjectId" | "canonicalKind">,
  ) {
    // Follow a capture back to the order. Its gross amount alone is not a balance.
    let ref = target.providerObjectId;
    let response = await sendGet(auth, "/v2/checkout/orders/" + encodeURIComponent(ref));
    if (response.status === 404) {
      const reply = await sendGet(auth, "/v2/payments/captures/" + encodeURIComponent(ref));
      const detail = reply.status === 200 ? parseJsonObject(reply.body) : null;
      const linked = record(record(detail?.supplementary_data)?.related_ids)?.order_id;
      if (!detail || detail.id !== ref || typeof linked !== "string" || !linked) return null;
      ref = linked;
      response = await sendGet(auth, "/v2/checkout/orders/" + encodeURIComponent(ref));
    }
    const order = response.status === 200 ? parseJsonObject(response.body) : null;
    const capture = order ? await captureEvidence(auth, order, ref) : null;
    if (!capture || (target.providerObjectId !== ref && target.providerObjectId !== capture.id)) return null;
    const { unit } = capture;
    const list = unit.payments?.refunds === undefined ? [] : unit.payments.refunds;
    if (!Array.isArray(list) || list.length > 100) return null;
    const refunds: RefundEntry[] = [];
    for (const summary of list) {
      if (typeof summary?.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(summary.id)) return null;
      const result = await sendGet(auth, "/v2/payments/refunds/" + summary.id);
      const item = result.status === 200 ? parseJsonObject(result.body) : null;
      const amount = parsePaypalAmountToMinor(item?.amount);
      const expected = parsePaypalAmountToMinor(summary.amount);
      if (!item || item.id !== summary.id || item.status !== summary.status || !amount ||
          amount.currency !== expected?.currency || amount.amountMinor !== expected.amountMinor ||
          !["COMPLETED", "PENDING", "CANCELLED", "FAILED"].includes(String(item.status))) return null;
      refunds.push({ ...amount, id: summary.id, state: item.status === "COMPLETED" ? "complete"
        : item.status === "PENDING" ? "held" : "failed" });
    }
    const evidence = sandboxRefundEvidence(target, unit.currency, unit.amountMinor, refunds);
    if (!evidence || (capture.status === "PARTIALLY_REFUNDED" && !refunds.some(r => r.state === "complete")) ||
        (capture.status === "REFUNDED" && evidence.lifecyclePermitsRefund)) return null;
    return { captureId: capture.id, evidence };
  }

  async function resolveTransaction(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly canonicalKind: "charge" | "collection";
  }): Promise<PayswapResolvedTransaction | null> {
    try {
      const auth = await resolveAuth(input.connectionId);
      if (auth.kind === "refused") return null;
      return (await refundEvidence(auth, input))?.evidence ?? null;
    } catch {
      return null;
    }
  }

  return {
    accounts,
    readTransport,
    writeTransports: [createTransport, captureTransport, refundTransport],
    resolveTransaction,
  };
}
