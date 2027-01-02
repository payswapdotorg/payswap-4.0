/**
 * PaySwap P8 — Offline combined payment-routing acceptance matrix (zero network, zero real keys).
 *
 * Exercises the MVP acceptance targets end-to-end across Stripe, Paystack, and PayPal on ONE
 * desktop production runtime with:
 * - real sandbox provider transports (`PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS`, `simulated: false`)
 *   backed by fake/recorded HTTP at the `apiClient` boundary;
 * - Windows custodian-marked Stripe write routing (`createStripeWriteCustodianApiClient` +
 *   `CUSTODIAN_SECRET_MARKER`, zero plaintext);
 * - Ed25519-signed Paystack and PayPal adapter packages persisted across a simulated app restart;
 * - deterministic multi-currency route selection (GHS -> Paystack, USD 40 -> PayPal, USD 25 -> Stripe).
 *
 * Mapping to acceptance criteria: see `docs/payswap/p8/combined-routing-acceptance.md`.
 */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain } from "electron";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapGrantLedger,
  createPayswapProviderAdapterRegistry,
  createPayswapReaderBridgeClient,
  type CustomPspPort,
  type CustomPspProvisionPort,
  type CustomPspProbePort,
  type PayswapDesktopApprovalHost,
  type PayswapReaderBridgePort,
} from "@zcode/shared/payswap";
import {
  encodeProviderDraft,
  customPspDefinition, customPspSeed, customPspCheckout, customPspLookupPath, parseCustomPsp,
  paypalSandboxDefinition,
  paystackSandboxDefinition,
} from "@zcode/shared/payswap-provider-draft";
import {
  CUSTODIAN_SECRET_MARKER,
  PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
  PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
  PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
  PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
  PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS,
  createPaystackSandboxInstalledTransport,
  createStripeWriteAdapter,
  evaluatePayswapRoutes,
  setDataBaseDir,
  type PayswapEligibilityAnswer,
  type PayswapIntentRuntimeDependencies,
  type PayswapRouteCandidate,
} from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapProductionIntentResolvers,
  installDesktopPayswapConnections,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
import { createStripeWriteCustodianApiClient } from "../src/main/payswap/stripeWriteCustodianTransport.js";
import { reconcileDesktopPayments } from "../src/main/payswap/writeExecutionInstalled.js";
import { evaluateGuesthouseComparison } from "../../services/test/helpers/payswapCombinedRouteFixture.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  createPayswapReleaseFixture,
} from "../../services/test/helpers/payswapReleaseFixture.js";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
  webContents: { fromId: () => undefined },
}));

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w-combined-accept";
const NOW_ISO = "2026-12-31T14:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const VERIFIED_AT = "2026-12-31T00:00:00.000Z";
const OWNER_SCOPE = {
  principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  workspaceKey: "ws-combined-accept",
};
const SESSION = "sess-combined-accept";

const FIXTURE_STRIPE_TEST_KEY = ["sk", "test", "a1b2c3d4".repeat(6)].join("_");
const FIXTURE_PAYSTACK_TEST_KEY = ["sk", "test", "fixture000000000000000000000002"].join("_");
const FIXTURE_PAYPAL_CLIENT_ID = "fixture_paypal_sandbox_client_id_accept01";
const FIXTURE_PAYPAL_CLIENT_SECRET = "fixture_paypal_sandbox_secret_accept0001";

const STRIPE_ACCOUNT_ID = "acct_1AcceptMerchant";
const STRIPE_SESSION_ID = "cs_test_m3accept";
const STRIPE_ORIG_KEY = "a".repeat(64);
const STRIPE_ORIG_META = {
  idempotency_key: STRIPE_ORIG_KEY,
  operation_id: "op_accept",
  leg_id: "leg_accept",
  authorization_id: "auth_accept",
};

const signer = createPayswapReleaseFixture();

const PAYSTACK_SIGNED_PACKAGE = signer.bundle({
  definition: encodeProviderDraft(paystackSandboxDefinition()),
  binding: PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
  policyOverrides: {
    providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
    publisher: "paystack-sandbox",
    version: "1.0.1",
    revision: 1,
    issuedAt: "2026-12-30T00:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    scopes: ["payments.read", "checkouts.create", "refunds.create"],
    operations: [
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "collections.create", profile: "hosted-collection-v1" },
      { operation: "refunds.create", profile: "payment-refund-v1" },
    ],
    limits: { maxAmountMinor: "500000" },
  },
});

const PAYPAL_SIGNED_PACKAGE = signer.bundle({
  definition: encodeProviderDraft(paypalSandboxDefinition()),
  binding: PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
  policyOverrides: {
    providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
    publisher: "paypal-sandbox",
    version: "1.0.0",
    revision: 1,
    issuedAt: "2026-12-30T00:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["US"],
    scopes: ["payments.read", "checkouts.create", "orders.capture", "refunds.create"],
    operations: [
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "collections.create", profile: "hosted-collection-v1" },
      { operation: "collections.confirm", profile: "order-capture-v1" },
      { operation: "refunds.create", profile: "payment-refund-v1" },
    ],
    limits: { maxAmountMinor: "100000" },
  },
});

function createPairedPorts(): { server: PayswapReaderBridgePort; client: PayswapReaderBridgePort } {
  const listeners = {
    server: new Set<(message: unknown) => void>(),
    client: new Set<(message: unknown) => void>(),
  };
  const makeSide = (self: "server" | "client"): PayswapReaderBridgePort => {
    const peer = self === "server" ? "client" : "server";
    return {
      post(message) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[peer]) listener(payload);
        });
      },
      subscribe(listener) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  };
  return { server: makeSide("server"), client: makeSide("client") };
}

function fakeIpcMain() {
  return { handle: () => undefined, removeHandler: () => undefined } as unknown as Pick<
    IpcMain,
    "handle" | "removeHandler"
  >;
}

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

function createUnifiedProviderStubHttp(stripeCurrency = "usd") {
  const posts: string[] = [];
  const counts = {
    stripeRefund: 0,
    paystackInitialize: 0,
    paystackVerify: 0,
    paystackRefund: 0,
    paypalOrderCreate: 0,
    paypalOrderCapture: 0,
    paypalRefund: 0,
  };
  const merchants = {
    stripe: STRIPE_ACCOUNT_ID,
    paystack: 12345,
    paypal: "SELLER",
  };

  // Stripe state
  let stripeRefundedMinor = 0;
  let stripeRefundSeq = 0;
  const stripeRefunds = new Map<
    string,
    { id: string; object: "refund"; charge: string; status: string; amount: number; currency: string; livemode: false; created: number }
  >();

  // Paystack state
  const paystackTxs = new Map<string, { amount: number; currency: string; email: string; paid: boolean }>();
  const paystackEmails: string[] = [];
  const paystackRefunds = new Map<string, { amount: number; currency: string }>();
  let paystackRefundSeq = 100;

  // PayPal state
  const paypalOrders = new Map<
    string,
    { amountValue: string; currency: string; approved: boolean; captured: boolean; captureId: string | null }
  >();
  const paypalRefunds = new Map<string, { amountValue: string; currency: string }>();
  let paypalOrderSeq = 0;
  let paypalRefundSeq = 0;

  const apiClient: ApiClient = {
    async request(input: string | URL, init?: ApiRequestInit): Promise<Response> {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") posts.push(parsed.host + parsed.pathname);
      const bodyStr = typeof init?.body === "string" ? init.body : "";

      // --- Stripe Test API (https://api.stripe.com) ---
      if (parsed.host === "api.stripe.com") {
        if (method === "GET" && parsed.pathname === "/v1/account") {
          return Response.json({
            id: merchants.stripe,
            object: "account",
            charges_enabled: true,
            default_currency: stripeCurrency,
            capabilities: { card_payments: "active", transfers: "active" },
            country: "US",
            created: 1700000000,
            payouts_enabled: false,
            type: "standard",
          });
        }
        if (method === "GET" && parsed.pathname === `/v1/checkout/sessions/${STRIPE_SESSION_ID}`) {
          return Response.json({
            object: "checkout.session",
            id: STRIPE_SESSION_ID,
            status: "complete",
            payment_status: "paid",
            amount_total: 2500,
            currency: "usd",
            mode: "payment",
            livemode: false,
            payment_intent: "pi_accept",
            metadata: STRIPE_ORIG_META,
          });
        }
        if (method === "GET" && parsed.pathname === "/v1/payment_intents/pi_accept") {
          return Response.json({
            object: "payment_intent",
            id: "pi_accept",
            latest_charge: "ch_accept",
            status: "succeeded",
            currency: "usd",
            amount_received: 2500,
            livemode: false,
          });
        }
        if (method === "GET" && parsed.pathname === "/v1/charges/ch_accept") {
          return Response.json({
            object: "charge",
            id: "ch_accept",
            payment_intent: "pi_accept",
            amount_captured: 2500,
            amount_refunded: stripeRefundedMinor,
            amount: 2500,
            paid: true,
            captured: true,
            currency: "usd",
            status: "succeeded",
            livemode: false,
          });
        }
        if (method === "POST" && parsed.pathname === "/v1/refunds") {
          counts.stripeRefund += 1;
          const fields = new URLSearchParams(bodyStr);
          const headers = new Headers(init?.headers);
          expect(headers.get("Stripe-Account")).toBe(STRIPE_ACCOUNT_ID);
          expect(headers.get("Idempotency-Key")).toBe(fields.get("metadata[payswap_idempotency_key]"));
          const amountMinor = Number(fields.get("amount"));
          stripeRefundedMinor += amountMinor;
          const id = `re_accept${++stripeRefundSeq}`;
          const refund = {
            object: "refund" as const,
            id,
            charge: fields.get("charge") ?? "ch_accept",
            status: "succeeded",
            amount: amountMinor,
            currency: "usd",
            livemode: false as const,
            created: 1700000000,
          };
          stripeRefunds.set(id, refund);
          return Response.json(refund);
        }
        if (method === "GET" && parsed.pathname.startsWith("/v1/refunds/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/v1/refunds/".length));
          const found = stripeRefunds.get(id);
          if (!found) return Response.json({ error: { message: "not found" } }, { status: 404 });
          return Response.json(found);
        }
        if (method === "GET" && parsed.pathname === "/v1/refunds") {
          return Response.json({
            object: "list",
            has_more: false,
            data: [...stripeRefunds.values()],
          });
        }
        if (method === "GET") {
          return Response.json({ object: "list", has_more: false, data: [] });
        }
      }

      // --- Paystack Test API (https://api.paystack.co) ---
      if (parsed.host === "api.paystack.co") {
        if (method === "GET" && parsed.pathname === "/balance/ledger") {
          return Response.json({ status: true, data: [{ integration: merchants.paystack, domain: "test" }] });
        }
        if (method === "GET" && parsed.pathname === "/balance") {
          return Response.json({ status: true, data: [{ currency: "GHS", balance: 0 }] });
        }
        if (method === "POST" && parsed.pathname === "/transaction/initialize") {
          counts.paystackInitialize += 1;
          const req = JSON.parse(bodyStr) as { amount: number; currency: string; email: string; reference: string };
          paystackEmails.push(req.email);
          paystackTxs.set(req.reference, { amount: req.amount, currency: req.currency, email: req.email, paid: false });
          return Response.json({
            status: true,
            data: {
              reference: req.reference,
              authorization_url: `https://checkout.paystack.com/${req.reference}`,
            },
          });
        }
        if (method === "GET" && parsed.pathname.startsWith("/transaction/verify/")) {
          counts.paystackVerify += 1;
          const ref = decodeURIComponent(parsed.pathname.slice("/transaction/verify/".length));
          const tx = paystackTxs.get(ref);
          if (!tx) return Response.json({ status: false, message: "not found" }, { status: 404 });
          return Response.json({
            status: true,
            data: {
              reference: ref,
              id: 42,
              domain: "test",
              status: tx.paid ? "success" : "pending",
              amount: tx.amount,
              currency: tx.currency,
              paid_at: tx.paid ? NOW_ISO : null,
            },
          });
        }
        if (method === "GET" && parsed.pathname === "/refund" && parsed.searchParams.get("transaction") === "42") {
          const data = [...paystackRefunds].map(([id, r]) => ({ ...r, transaction: 42, id: Number(id), status: "processed" }));
          return Response.json({ status: true, data, meta: { total: data.length, pageCount: 1, page: 1 } });
        }
        if (method === "POST" && parsed.pathname === "/refund") {
          counts.paystackRefund += 1;
          const req = JSON.parse(bodyStr) as { transaction: string; amount: number; currency: string };
          const id = String(++paystackRefundSeq);
          paystackRefunds.set(id, { amount: req.amount, currency: req.currency });
          return Response.json({
            status: true,
            data: { id: Number(id), status: "processed", amount: req.amount, currency: req.currency, createdAt: NOW_ISO },
          });
        }
        if (method === "GET" && parsed.pathname.startsWith("/refund/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/refund/".length));
          const r = paystackRefunds.get(id);
          if (!r) return Response.json({ status: false }, { status: 404 });
          return Response.json({
            status: true,
            data: { id: Number(id), status: "processed", amount: r.amount, currency: r.currency, updatedAt: NOW_ISO },
          });
        }
      }

      // --- PayPal Sandbox API (https://api-m.sandbox.paypal.com) ---
      if (parsed.host === "api-m.sandbox.paypal.com") {
        if (method === "POST" && parsed.pathname === "/v1/oauth2/token") {
          return Response.json({ access_token: "sandbox-access-token", token_type: "Bearer", expires_in: 3600 });
        }
        if (method === "GET" && parsed.pathname === "/v1/reporting/balances") {
          return Response.json({ account_id: merchants.paypal, balances: [{ currency: "USD" }] });
        }
        if (method === "POST" && parsed.pathname === "/v2/checkout/orders") {
          counts.paypalOrderCreate += 1;
          const req = JSON.parse(bodyStr) as {
            purchase_units: Array<{ amount: { currency_code: string; value: string } }>;
          };
          const unit = req.purchase_units[0]!;
          const id = `5O190127SB${String(++paypalOrderSeq).padStart(4, "0")}`;
          paypalOrders.set(id, {
            amountValue: unit.amount.value,
            currency: unit.amount.currency_code,
            approved: false,
            captured: false,
            captureId: null,
          });
          return Response.json(
            {
              id,
              status: "CREATED",
              links: [{ rel: "approve", href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` }],
            },
            { status: 201 },
          );
        }
        if (method === "POST" && parsed.pathname.startsWith("/v2/checkout/orders/") && parsed.pathname.endsWith("/capture")) {
          counts.paypalOrderCapture += 1;
          const id = decodeURIComponent(
            parsed.pathname.slice("/v2/checkout/orders/".length, -"/capture".length),
          );
          const order = paypalOrders.get(id);
          if (!order || !order.approved) {
            return Response.json({ name: "UNPROCESSABLE_ENTITY", message: "ORDER_NOT_APPROVED" }, { status: 422 });
          }
          order.captured = true;
          order.captureId = `2GG27954SB${id.slice(-4)}`;
          const amount = { currency_code: order.currency, value: order.amountValue };
          return Response.json(
            {
              id,
              status: "COMPLETED",
              purchase_units: [
                {
                  amount,
                  payee: { merchant_id: merchants.paypal },
                  payments: {
                    captures: [{ id: order.captureId, status: "COMPLETED", amount, create_time: NOW_ISO }],
                  },
                },
              ],
            },
            { status: 201 },
          );
        }
        if (method === "GET" && parsed.pathname.startsWith("/v2/checkout/orders/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/v2/checkout/orders/".length));
          const order = paypalOrders.get(id);
          if (!order) return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
          const amount = { currency_code: order.currency, value: order.amountValue };
          const refunds = [...paypalRefunds].map(([refId, r]) => ({
            id: refId,
            status: "COMPLETED",
            amount: { currency_code: r.currency, value: r.amountValue },
          }));
          return Response.json({
            id,
            status: order.captured ? "COMPLETED" : order.approved ? "APPROVED" : "CREATED",
            purchase_units: [
              {
                amount,
                payee: { merchant_id: merchants.paypal },
                ...(order.captured && order.captureId
                  ? {
                      payments: {
                        captures: [
                          {
                            id: order.captureId,
                            status: refunds.length > 0 ? "PARTIALLY_REFUNDED" : "COMPLETED",
                            amount,
                            create_time: NOW_ISO,
                            supplementary_data: { related_ids: { order_id: id } },
                          },
                        ],
                        refunds,
                      },
                    }
                  : {}),
              },
            ],
          });
        }
        if (method === "GET" && parsed.pathname.startsWith("/v2/payments/captures/")) {
          const capId = decodeURIComponent(parsed.pathname.slice("/v2/payments/captures/".length));
          const row = [...paypalOrders.entries()].find(([, o]) => o.captureId === capId);
          if (!row) return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
          return Response.json({
            id: capId,
            status: paypalRefunds.size > 0 ? "PARTIALLY_REFUNDED" : "COMPLETED",
            amount: { currency_code: row[1].currency, value: row[1].amountValue },
            create_time: NOW_ISO,
            supplementary_data: { related_ids: { order_id: row[0] } },
          });
        }
        if (method === "POST" && parsed.pathname.startsWith("/v2/payments/captures/") && parsed.pathname.endsWith("/refund")) {
          counts.paypalRefund += 1;
          const req = JSON.parse(bodyStr) as { amount: { value: string; currency_code: string } };
          const id = `1JU08902SB${String(++paypalRefundSeq).padStart(4, "0")}`;
          paypalRefunds.set(id, { amountValue: req.amount.value, currency: req.amount.currency_code });
          return Response.json({ id, status: "COMPLETED", amount: req.amount, create_time: NOW_ISO }, { status: 201 });
        }
        if (method === "GET" && parsed.pathname.startsWith("/v2/payments/refunds/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/v2/payments/refunds/".length));
          const r = paypalRefunds.get(id);
          if (!r) return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
          return Response.json({
            id,
            status: "COMPLETED",
            amount: { value: r.amountValue, currency_code: r.currency },
            update_time: NOW_ISO,
          });
        }
      }

      throw new Error(`Unexpected HTTP request in combined acceptance stub: ${method} ${url}`);
    },
  };

  return {
    apiClient,
    counts,
    merchants,
    paystackEmails,
    posts,
    markPaystackPaid(ref: string) {
      const tx = paystackTxs.get(ref);
      if (!tx) throw new Error(`Paystack tx ${ref} not found`);
      tx.paid = true;
    },
    markPaypalApproved(orderId: string) {
      const order = paypalOrders.get(orderId);
      if (!order) throw new Error(`PayPal order ${orderId} not found`);
      order.approved = true;
    },
  };
}

const createdDirs: string[] = [];
const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createCombinedAcceptanceHost(
  stub: ReturnType<typeof createUnifiedProviderStubHttp>,
  resolveCollectionQuotes?: PayswapIntentRuntimeDependencies["resolveCollectionQuotes"],
  customPspPort?: CustomPspPort,
  provision?: {customPspProvisionPort:CustomPspProvisionPort;customPspProbePort:CustomPspProbePort},
) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p8-combined-accept-"));
  createdDirs.push(dir);
  let seq = 0;
  let connSeq = 0;
  const custodianSlotsSeen: string[] = [];

  const managedStripeClient = createStripeWriteCustodianApiClient({
    bridge: {
      async get(path, slot, host) {
        custodianSlotsSeen.push(`GET:${slot}`);
        expect(slot).toBe("fixture-stripe-slot");
        expect(host).toBe("api.stripe.com");
        const response = await stub.apiClient.request("https://api.stripe.com" + path, { method: "GET" });
        return { status: response.status, body: await response.text() };
      },
      async stripePost(input) {
        custodianSlotsSeen.push(`POST:${input.slot}`);
        expect(input.slot).toBe("fixture-stripe-slot");
        const response = await stub.apiClient.request("https://api.stripe.com" + input.path, {
          method: "POST",
          headers: {
            "Stripe-Account": input.account ?? "",
            "Idempotency-Key": input.idempotencyKey,
          },
          body: input.body,
        });
        return { status: response.status, body: await response.text() };
      },
    },
  });

  async function mount() {
    setDataBaseDir(dir);
    const ledger = createPayswapGrantLedger({ now: () => NOW_MS });
    const secrets = new Map<string, string>();
    const challengeStore = createPayswapCardInstanceChallengeStore({ now: () => NOW_MS });
    const approval: PayswapDesktopApprovalHost = createPayswapDesktopApprovalHost({
      now: () => NOW_MS,
      challengeStore: {
        ...challengeStore,
        issue: (input) => {
          const issued = challengeStore.issue(input);
          if (issued !== null) secrets.set(issued.challengeId, issued.secret);
          return issued;
        },
      },
      ledger: ledger.ledger,
      minter: ledger.minter,
      financialMode: () => ({ active: true }),
      getMainWindowFrameUrl: () => TRUSTED_URL,
    });

    let installation!: PayswapDesktopConnectionsInstallation;
    const live = createPayswapProductionIntentResolvers({
      resolveScope: () => OWNER_SCOPE,
      getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
      readWriteCapabilityEvidence: async (id) => (await installation.runtime.getRuntime()).writeCapabilityEvidence(id),
      now: () => NOW_ISO,
    });

    const stripeAdapter = createStripeWriteAdapter({
      apiClient: managedStripeClient,
      resolveCredential: async () => `sk_test_${CUSTODIAN_SECRET_MARKER}:fixture-stripe-slot`,
      resolveAccount: (id) => installation.runtime.durableState.plannedOperations.lookup(id),
    });
    const makeAdapterRegistry = () => {
      const registry = createPayswapProviderAdapterRegistry();
      registry.register(stripeAdapter);
      return registry;
    };

    const delivered: string[] = [];
    installation = installDesktopPayswapConnections({
      getMainWindowFrameUrl: () => TRUSTED_URL,
      ipcMain: fakeIpcMain(),
      platform: "linux",
      safeStorage: safeStorageDouble(),
      keyStoreDependencies: {
        resolveKeyStorePath: () => join(dir, "payswap-psp-safe-storage-key"),
        readFile: async (path) => {
          try {
            return await readFile(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        },
        writeFile: async (path, data) => {
          await writeFile(path, data, { mode: 0o600 });
        },
      },
      runtimeDependencies: {
        ...(customPspPort ? {customPspPort} : {}),
        ...provision,
        apiClient: stub.apiClient,
        resolveStorePath: () => join(dir, "payswap-connections.json"),
        mintConnectionId: () => `conn-${++connSeq}`,
        now: () => NOW_ISO,
      },
      intentRuntimeOptions: {
        ...(resolveCollectionQuotes ? { resolveCollectionQuotes } : {}),
        now: () => NOW_ISO,
        idMinter: () => `99999994-7777-7e70-9abc-00000000${String(++seq).padStart(4, "0")}`,
      },
      intentResolvers: live,
      writeExecution: {
        deliverCustomerAction: (action) => {
          delivered.push(action.url);
        },
        now: () => NOW_ISO,
        grantLedger: () => approval.grantLedger(),
        approvalProposals: () => approval.proposals(),
        resolveAdapterRegistry: makeAdapterRegistry,
        resolveConnectionFacts: async (id) => {
          const rt = await installation.runtime.getRuntime();
          const row = (await rt.accountService.listConnections()).find((x) => x.connectionId === id);
          if (!row || row.status !== "connected") return null;
          return {
            mode: row.mode,
            providerId: row.providerId,
            status: row.status,
            capability: await live.resolveSenderCapability(id),
          };
        },
        resolveBeneficiary: async () => null,
        resolveTransaction: async (input) => (await installation.runtime.getRuntime()).transactionEvidence(input),
      },
      requestAuthorizationIssuer: { issueProposal: approval.issueProposal },
      resolveCardTarget: () => 1,
      decisionWaitMs: 250,
      adapterCatalogue: {
        trustAnchors: [signer.anchor],
        bindings: PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS,
        enableSandboxProviderTransports: true,
      },
    });

    const ports = createPairedPorts();
    const server = installation.runtime.serve(ports.server);
    const client = createPayswapReaderBridgeClient({ port: ports.client, timeoutMs: 15_000 });

    function decideProposal(proposalId: string, decision: "approve" | "deny") {
      const p = approval.proposals().find((x) => x.proposalId === proposalId);
      if (!p) throw new Error(`proposal ${proposalId} not found`);
      const secret = secrets.get(p.challengeId);
      if (!secret) throw new Error(`challenge secret for ${proposalId} not found`);
      const frame = { url: TRUSTED_URL };
      const res = approval.handleApprovalResolution({
        ipcEvent: { sender: { id: 1, mainFrame: frame }, senderFrame: frame },
        payload: { proposalId, challengeId: p.challengeId, challengeSecret: secret, decision },
      });
      expect(res.status).toBe(decision === "approve" ? "approved" : "denied");
    }

    async function dispose() {
      client.dispose();
      server.stop();
      installation.runtime.dispose();
    }

    return { installation, client, decideProposal, delivered, makeAdapterRegistry, dispose, approval };
  }

  let current = await mount();
  activeCleanups.push(async () => {
    await current.dispose();
  });

  function seedPaidStripeSession(connectionId: string) {
    const durable = current.installation.runtime.durableState;
    const amount = { value: "25.00", currency: "USD" };
    durable.plannedOperations.put({
      contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
      operation: "collections.create",
      provider: "stripe",
      environment: "sandbox",
      idempotencyKey: STRIPE_ORIG_KEY,
      attempt: 1,
      connectedAccountId: connectionId,
      providerAccountId: STRIPE_ACCOUNT_ID,
      principalId: OWNER_SCOPE.principalId,
      workspaceId: OWNER_SCOPE.workspaceKey,
      legId: STRIPE_ORIG_META.leg_id,
      operationId: STRIPE_ORIG_META.operation_id,
      authorizationId: STRIPE_ORIG_META.authorization_id,
      amount,
      beneficiary: null,
      object: null,
      route: {
        intentId: "intent_stripe_25",
        intentRevision: 1,
        routeId: "route_stripe_25",
        legId: STRIPE_ORIG_META.leg_id,
      },
      captureMethod: "automatic",
    });
    durable.plannedOperations.recordDispatch(STRIPE_ORIG_KEY, {
      providerRef: { canonicalKind: "collection", providerObjectId: STRIPE_SESSION_ID },
      providerStatus: "open",
      acknowledgedAt: NOW_ISO,
    });
    const { append } = durable.evidence;
    expect(
      append({
        kind: "authorization-consumed",
        at: NOW_ISO,
        operationId: STRIPE_ORIG_META.operation_id,
        authorizationId: STRIPE_ORIG_META.authorization_id,
        payerPartyKey: OWNER_SCOPE.principalId,
      }).status,
    ).toBe("appended");
    expect(
      append({
        kind: "leg-submitted",
        at: NOW_ISO,
        operationId: STRIPE_ORIG_META.operation_id,
        authorizationId: STRIPE_ORIG_META.authorization_id,
        payerPartyKey: OWNER_SCOPE.principalId,
        legId: STRIPE_ORIG_META.leg_id,
        idempotencyKey: STRIPE_ORIG_KEY,
        providerOperation: "collections.create",
        amount,
      }).status,
    ).toBe("appended");
    expect(
      append({
        kind: "leg-outcome",
        at: NOW_ISO,
        operationId: STRIPE_ORIG_META.operation_id,
        authorizationId: STRIPE_ORIG_META.authorization_id,
        legId: STRIPE_ORIG_META.leg_id,
        idempotencyKey: STRIPE_ORIG_KEY,
        outcome: "submitted",
        providerRef: STRIPE_SESSION_ID,
      }).status,
    ).toBe("appended");
    const readBack = append({
      kind: "read-back",
      at: NOW_ISO,
      legId: STRIPE_ORIG_META.leg_id,
      idempotencyKey: STRIPE_ORIG_KEY,
      providerRef: STRIPE_SESSION_ID,
      outcome: "settled",
      settledAt: NOW_ISO,
      settledAmount: amount,
    });
    if (readBack.status !== "appended") throw new Error("Failed to seed Stripe read-back");
    expect(
      append({
        kind: "reconciliation-verdict",
        at: NOW_ISO,
        legId: STRIPE_ORIG_META.leg_id,
        idempotencyKey: STRIPE_ORIG_KEY,
        verdict: "settled",
        contradiction: false,
        localOutcome: "submitted",
        readBackEventId: readBack.record.seq,
      }).status,
    ).toBe("appended");
  }

  return {
    get current() {
      return current;
    },
    custodianSlotsSeen,
    seedPaidStripeSession,
    async restart() {
      await current.dispose();
      current = await mount();
      return current;
    },
  };
}

function makeDirectRouteCandidate(input: {
  readonly routeId: string;
  readonly intentId: string;
  readonly legId: string;
  readonly providerId: string;
  readonly connectionId: string;
  readonly railClass: "mobile_money" | "card" | "wallet";
  readonly amount: { readonly value: string; readonly currency: "GHS" | "USD" };
  readonly feeCeiling: string;
}): PayswapRouteCandidate {
  const recipient = {
    kind: "verified-recipient" as const,
    recipientId: `rec-${input.routeId}`,
    identity: { evidenceRef: "ev-accept", source: "provider-read-back", verifiedAt: VERIFIED_AT },
    acceptances: [{ rail: { class: input.railClass } }],
    freshnessBoundMs: 86_400_000,
  };
  return {
    routeId: input.routeId,
    intentId: input.intentId,
    kind: "direct",
    legs: [
      {
        legId: input.legId,
        dependsOn: [],
        payer: {
          kind: "connected-account",
          principalId: OWNER_SCOPE.principalId,
          connectionId: input.connectionId,
          providerId: input.providerId,
          capabilityRevision: 1,
        },
        payee: recipient,
        rail: { class: input.railClass },
        providerOperation: "collections.create",
        amount: input.amount,
        feeCeiling: { value: input.feeCeiling, currency: input.amount.currency },
        eligibilityQuery: { operation: "collections.create", connectionId: input.connectionId, constraints: {} },
      },
    ],
    routeFacts: { recipientRef: recipient, amount: input.amount, purpose: { code: "business_payment" } },
    evidenceSnapshot: { senderCapabilityRevision: 1, recipientEvidenceVerifiedAt: VERIFIED_AT, registryRevision: 1 },
  } as PayswapRouteCandidate;
}

function eligibleAnswer(providerId: string, connectionId: string): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: true,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId, connectionId, revision: 1, declaredAt: NOW_ISO },
    checkedAt: NOW_ISO,
    blockers: [],
  };
}

function unavailableAnswer(providerId: string, connectionId: string, note: string): PayswapEligibilityAnswer {
  return {
    kind: "answer",
    eligible: false,
    basis: "evidence",
    evidenceRef: { kind: "capability-record", providerId, connectionId, revision: 1, declaredAt: NOW_ISO },
    checkedAt: NOW_ISO,
    blockers: [{ kind: "other", note }],
  };
}

describe("PaySwap P8 — Offline combined payment-routing acceptance matrix", () => {
  it.each(["Flutterwave", "known payment", "River", "deny", "merchant changed", "lost reply", "wrong host", "wrong amount", "paused", "missing contact",
    "unpaid checkout", "unconfirmed checkout", "different error", "unmapped error"] as const)(
    "custom PSP from Settings through approval and reconciliation (%s)", async scenario => {
      const river = scenario === "River" || scenario === "unmapped error";
      const m = parseCustomPsp(JSON.stringify(river ? {
        ...customPspSeed("https://docs.river.example/api"), providerId:"lodge.river", apiOrigin:"https://api.river.example",
        checkoutOrigin:"https://pay.river.example", checkoutPath:"/pay", lookupPath:"/status/{reference}",
        credentialCheckPath:"/account",accountIdPath:"account.shop",
        unit:"minor", writeReference:"order.code",writeCurrency:"order.ccy",writeAmount:"order.cents",
        link:"payment.page",readReference:"code",readMerchant:"owner",readAmount:"cents",readStatus:"state",readCurrency:"ccy",paid:"DONE",
      } : {...customPspSeed("https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard"),
        redirectUrl:"https://merchant.example/thanks"}));
      const definition = customPspDefinition(m);
      const signed = signer.bundle({
        definition: encodeProviderDraft(definition), binding:Buffer.from(JSON.stringify(m)),
        policyOverrides: {providerId:m.providerId,publisher:definition.publisher,version:m.version,revision:1,
          issuedAt:"2026-12-30T00:00:00.000Z",expiresAt:RELEASE_FIXTURE_EXPIRES_AT,regions:["GH"],
          scopes:["payments.read","checkouts.create"],operations:definition.requestedOperations.map(({operation,profile})=>({operation,profile})),
          limits:{maxAmountMinor:"500000"}},
      });
      let merchant = "17";
      let paid = false;
      const posts:string[] = [];
      const seen:string[] = [];
      const proofReference = scenario === "known payment" ? "EXISTING" : "";
      const keyPin = () => river ? merchant : "fp_" + (merchant==="17"?"a":"b").repeat(32);
      const proof = () => ({merchant:keyPin(),proofReference,country:"GH",status:200,
        proofKind:"credential",fingerprint:keyPin(),body:JSON.stringify(river ? {account:{shop:merchant}} :
          {status:"success",data:[{currency:"GHS",available_balance:0,ledger_balance:0}]}),
        ...(proofReference ? {knownBody:JSON.stringify({data:{account_id:merchant,tx_ref:proofReference,
          amount:1,currency:"GHS",status:"successful"}})} : {})});
      const storedPins:string[]=[];
      const host = await createCombinedAcceptanceHost(createUnifiedProviderStubHttp(),undefined,async req=>{
        if(req.op==="proof") return proof();
        if(req.merchant!==keyPin()) throw new Error("different credential");
        const reference = req.reference;
        const wrap = (payload:unknown)=>({merchant:keyPin(),proofReference,country:"GH",status:200,body:JSON.stringify(payload)});
        if(req.op === "checkout"){
          const body = customPspCheckout(m,req);
          expect(body).toEqual(river ? {order:{code:reference,cents:50000,ccy:"GHS"}} :
            {tx_ref:reference,amount:"500.00",currency:"GHS",customer:{email:"guest@example.com"},redirect_url:m.redirectUrl});
          posts.push(reference);
          if(scenario === "lost reply" || scenario === "unconfirmed checkout") throw new Error("connection closed after acceptance");
          const link = (scenario === "wrong host" ? "https://other.example" : m.checkoutOrigin) + "/checkout/order1";
          return wrap(river ? {payment:{page:link}} : {data:{link}});
        }
        if(req.op==="read") seen.push(customPspLookupPath(m,reference));
        if (!paid && (reference === "MISSING" || reference === "OTHER" ||
          (reference.startsWith("ps_") && ["unpaid checkout","unconfirmed checkout"].includes(scenario)))) {
          const message = reference === "OTHER" ? "Invalid input" : "No transaction was found for this id";
          return {...wrap(null),status:400,body:"",missingMessageDigest:createHash("sha256").update(message).digest("hex")};
        }
        const status = paid ? m.paid : m.pending;
        return wrap(river ? {owner:merchant,code:reference,cents:50000,ccy:"GHS",state:status} :
          {data:{account_id:merchant,tx_ref:reference,amount:paid && scenario==="wrong amount"?1:500,currency:"GHS",status}});
      },{
        customPspProbePort:async input=>{
          expect(input.credentialCheckPath).toBe(river?"/account":"/v3/balances");
          expect(input.knownReference).toBe(proofReference);
          expect(input.merchant).toBe("");
          return proof();
        },
        customPspProvisionPort:async input=>{storedPins.push(input.merchant);},
      });
      const {installation,client,decideProposal} = host.current;
      const rt = await installation.runtime.getRuntime();
      const state = installation.runtime.durableState;
      expect(state.installedReleases.install(signed)).toMatchObject({kind:"installed"});
      const account = await rt.accountService.connect({providerId:m.providerId,displayName:"My Guest House",
        customPspCredentials:river?{secret:"river_test_example1234"}:{secret:"FLWSECK_TEST-example1234",
          ...(proofReference ? {knownReference:proofReference} : {merchant})},
        enabledOperations:["payment_objects.read","collections.create"]});
      expect(storedPins).toEqual([keyPin()]);
      if(account.kind!=="connected") throw new Error(JSON.stringify(account));
      const lookup = {providerId:m.providerId,paymentReference:"AC-42",profile:"payment-lookup-v1"} as const;
      expect(await client.adapterLookup(lookup,SESSION,OWNER_SCOPE)).toMatchObject({kind:"read",fields:{status:"pending"}});
      expect(seen).toEqual([river?"/status/AC-42":"/v3/transactions/verify_by_reference?tx_ref=AC-42"]);
      if (scenario === "unpaid checkout" || scenario === "different error" || scenario === "unmapped error") {
        const reference = scenario === "different error" ? "OTHER" : "MISSING";
        const checked = await client.adapterLookup({...lookup,paymentReference:reference},SESSION,OWNER_SCOPE);
        if (scenario !== "unpaid checkout") {
          expect(checked.kind).toBe("refused");
          expect(posts).toHaveLength(0);
          return;
        }
        expect(checked).toMatchObject({kind:"read",fields:{reference,status:"no-record"}});
        if (checked.kind === "read") expect(Object.keys(checked.fields).sort()).toEqual(["reference","status"]);
      }
      const intent = await client.compileIntent({
        description:"Collect GHS 500 for AC-95",kind:"collect",reference:"AC-95",amount:"500.00",currency:"GHS",
        senderConnectionId:account.connection.connectionId,operation:"collections.create",
        ...(river || scenario === "missing contact" ? {} : {payerEmail:"guest@example.com"}),purpose:{code:"business_payment"},
      },SESSION,OWNER_SCOPE);
      if(scenario === "missing contact"){
        expect(intent.kind).not.toBe("compiled");
        expect(posts).toEqual([]);
        return;
      }
      if(intent.kind!=="compiled") throw new Error(JSON.stringify(intent));
      const card = await client.requestAuthorization(intent.intentId,SESSION,OWNER_SCOPE);
      if(card.kind!=="proposal_issued") throw new Error(JSON.stringify(card));
      if(scenario==="merchant changed") merchant="42";
      if(scenario==="paused") state.installedReleases.pause(m.providerId);
      decideProposal(card.proposalId,scenario==="deny"?"deny":"approve");
      const command = {proposalId:card.proposalId,contractVersion:PAYSWAP_OPERATION_CONTRACT_VERSION} as const;
      const answer = await client.submitProviderWrite(command,SESSION,OWNER_SCOPE);
      if(["deny","merchant changed","paused"].includes(scenario)){
        expect(posts).toEqual([]);
        expect(answer.kind).not.toBe("executed");
        return;
      }
      if(posts.length!==1) throw new Error(JSON.stringify(answer));
      const ref=posts[0]!;
      expect(ref).toMatch(/^ps_[0-9a-f]{32}$/);
      if(scenario !== "lost reply" && scenario !== "wrong host" && scenario !== "unconfirmed checkout") {
        expect(answer).toMatchObject({kind:"executed",legs:[{providerRef:ref}]});
      }
      await client.submitProviderWrite(command,SESSION,OWNER_SCOPE);
      expect(posts).toEqual([ref]);
      if (scenario === "unpaid checkout" || scenario === "unconfirmed checkout") {
        await reconcileDesktopPayments(host.current.installation.runtime,host.current.makeAdapterRegistry);
        const before = await client.getExecutionStatus({intentId:intent.intentId},SESSION,OWNER_SCOPE);
        expect(before).toMatchObject({items:[scenario === "unpaid checkout"
          ? {status:"pending_at_provider",paymentReference:ref}
          : {status:"unknown_do_not_resubmit",paymentReference:null}]});
        expect(posts).toEqual([ref]);
      }
      paid=true;
      const restarted=await host.restart();
      await reconcileDesktopPayments(restarted.installation.runtime,restarted.makeAdapterRegistry);
      const status=await restarted.client.getExecutionStatus({intentId:intent.intentId},SESSION,OWNER_SCOPE);
      if(scenario==="wrong amount") expect(JSON.stringify(status)).not.toContain('"settled"');
      else expect(status).toMatchObject({kind:"execution_status",items:[{status:"settled",paymentReference:ref}]});
      expect(posts).toEqual([ref]);
    });

  it.each(["pay", "deny", "withdraw", "reprice", "different winner", "ceiling", "expired", "before card", "missing"] as const)(
    "AC-CR-04: GHS comparison through the bridge, approval and actual provider request (%s)",
    async (scenario) => {
      const stub = createUnifiedProviderStubHttp("ghs");
      let selected = "";
      let other = "";
      let fee = "5.00";
      let alternative = "10.00";
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      activeCleanups.push(async () => { vi.restoreAllMocks(); });
      let expiresAt = "2026-12-31T14:10:00.000Z";
      let available = true;
      const host = await createCombinedAcceptanceHost(stub, () => available ? [
        { quoteId: "short", connectionId: selected, providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
          net: "494.00", fee: "0.00", currency: "GHS", expiresAt },
        { quoteId: "card", connectionId: other, providerId: "stripe",
          net: "500.00", fee: alternative, currency: "GHS", expiresAt },
        { quoteId: "wallet", connectionId: selected, providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
          net: "500.00", fee, currency: "GHS", expiresAt },
      ] : []);
      const { installation, client, approval, decideProposal } = host.current;
      const rt = await installation.runtime.getRuntime();
      const stripe = await rt.accountService.connect({ providerId: "stripe", operatorSecret: FIXTURE_STRIPE_TEST_KEY });
      const base = await rt.accountService.connect({ providerId: "paystack", operatorSecret: FIXTURE_PAYSTACK_TEST_KEY });
      if (base.kind !== "connected" || stripe.kind !== "connected") throw new Error("test account unavailable");
      other = stripe.connection.connectionId;
      expect(installation.runtime.durableState.installedReleases.install(PAYSTACK_SIGNED_PACKAGE).kind).toBe("installed");
      const alias = await rt.accountService.connect({
        sourceConnectionId: base.connection.connectionId, providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
        enabledOperations: ["payment_objects.read", "collections.create"],
      });
      if (alias.kind !== "connected") throw new Error("test alias unavailable");
      selected = alias.connection.connectionId;
      const intent = await client.compileIntent({
        description: "Collect GHS 500 for booking RT-01", kind: "collect", reference: "RT-01",
        amount: "500.00", currency: "GHS", senderConnectionId: selected, operation: "collections.create",
        payerEmail: "guest@example.com", purpose: { code: "business_payment" },
        maxTotalCost: { value: scenario === "ceiling" ? "504.99" : "505.00", currency: "GHS" },
      }, SESSION, OWNER_SCOPE);
      if (intent.kind !== "compiled") throw new Error(JSON.stringify(intent));
      const routes = await client.discoverRoutes(intent.intentId, SESSION, OWNER_SCOPE);
      expect(routes).toMatchObject({ kind: "routes", evaluation: { verdicts: [
        { feasible: true, cost: { feeCeilingTotal: "5.00" } },
        { feasible: true, cost: { feeCeilingTotal: "10.00" } },
        { feasible: false, blockers: expect.arrayContaining([expect.objectContaining({code: "route_mutates_original"})]) },
      ] } });
      if (routes.kind !== "routes") throw new Error("no comparison");
      const winner = (routes.evaluation as { verdicts: { routeId: string }[] }).verdicts[0]!;
      const picked = (routes.candidates as PayswapRouteCandidate[]).find(r => r.routeId === winner.routeId)!;
      expect(picked.legs[0]?.payer).toMatchObject({connectionId: selected, providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID});
      if (scenario === "before card") alternative = "2.50";
      const card = await client.requestAuthorization(intent.intentId, SESSION, OWNER_SCOPE);
      if (scenario === "ceiling" || scenario === "before card") {
        expect(card.kind).toBe("refused");
        expect(approval.proposals()).toHaveLength(0);
        expect(stub.posts).toEqual([]);
        return;
      }
      if (card.kind !== "proposal_issued") throw new Error(JSON.stringify(card));
      expect(approval.proposals()[0]?.tuple).toMatchObject({
        expiresAt: Date.parse(expiresAt), source: {connectionId: selected}, amount: {value: "500.00", currency: "GHS"},
        fees: {maxTotalFees: "5.00"}, route: {legs: [{legId: picked.legs[0]!.legId, provider: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID}]},
      });
      if (scenario === "reprice") fee = "4.00";
      if (scenario === "different winner") alternative = "3.00";
      if (scenario === "expired") expiresAt = NOW_ISO;
      if (scenario === "withdraw") stub.merchants.paystack++;
      if (scenario === "missing") available = false;
      decideProposal(card.proposalId, scenario === "deny" ? "deny" : "approve");
      const command = { proposalId: card.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION } as const;
      const result = await client.submitProviderWrite(command, SESSION, OWNER_SCOPE);
      if (scenario !== "pay") {
        expect(result.kind).toBe("refused");
        expect(stub.posts).toEqual([]);
        return;
      }
      if (result.kind !== "executed") throw new Error(JSON.stringify(result));
      const ref = result.legs[0]!.providerRef!;
      const plan = installation.runtime.durableState.plannedOperations.lookup(card.operationKey);
      expect(plan).toMatchObject({connectedAccountId: selected, route: {routeId: winner.routeId, legId: picked.legs[0]!.legId}});
      await client.submitProviderWrite(command, SESSION, OWNER_SCOPE);
      expect(stub.posts).toEqual(["api.paystack.co/transaction/initialize"]);
      stub.markPaystackPaid(ref);
      const restarted = await host.restart();
      await reconcileDesktopPayments(restarted.installation.runtime, restarted.makeAdapterRegistry);
      expect(await restarted.client.adapterLookup({
        providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, paymentReference: ref, profile: "payment-lookup-v1",
      }, SESSION, OWNER_SCOPE)).toMatchObject({kind: "read", fields: {status: "settled", currency: "GHS", amountMinor: "50000"}});
      expect(await restarted.client.getExecutionStatus({ intentId: intent.intentId }, SESSION, OWNER_SCOPE))
        .toMatchObject({ kind: "execution_status", items: [{
          status: "settled", paymentReference: ref, idempotencyKey: card.operationKey, legId: picked.legs[0]!.legId,
        }] });
      expect(stub.posts).toHaveLength(1);
    },
  );

  it("AC-CR-01: selects the right provider per currency/route (GHS->Paystack, USD 40->PayPal, USD 25->Stripe) with zero silent fallback", () => {
    // 1. GHS 500: Paystack Wallet A (505) beats Card B (510); short offer C (494) rejected.
    const ghsEval = evaluateGuesthouseComparison();
    expect(ghsEval.evaluation.verdicts.filter((v) => v.feasible).map((v) => v.routeId)).toEqual(["route-wallet-a", "route-card-b"]);
    expect(ghsEval.evaluation.verdicts.find((v) => v.routeId === "route-offer-c")?.feasible).toBe(false);

    // 2. USD 40: PayPal wallet route selected when eligible; Stripe unavailable -> no silent fallback to Stripe.
    const usd40PayPal = makeDirectRouteCandidate({
      routeId: "route-usd40-paypal",
      intentId: "intent-usd40",
      legId: "leg-usd40-paypal",
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      connectionId: "conn-paypal-usd",
      railClass: "wallet",
      amount: { value: "40.00", currency: "USD" },
      feeCeiling: "1.20",
    });
    const usd40Stripe = makeDirectRouteCandidate({
      routeId: "route-usd40-stripe",
      intentId: "intent-usd40",
      legId: "leg-usd40-stripe",
      providerId: "stripe",
      connectionId: "conn-stripe-usd",
      railClass: "card",
      amount: { value: "40.00", currency: "USD" },
      feeCeiling: "1.50",
    });
    const usd40Eval = evaluatePayswapRoutes({
      candidates: [usd40PayPal, usd40Stripe],
      offers: [],
      eligibilityAnswers: [
        { legId: "leg-usd40-paypal", answer: eligibleAnswer(PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, "conn-paypal-usd") },
        { legId: "leg-usd40-stripe", answer: unavailableAnswer("stripe", "conn-stripe-usd", "card rail unavailable") },
      ],
      now: NOW_ISO,
    });
    expect(usd40Eval.verdicts.filter((v) => v.feasible).map((v) => v.routeId)).toEqual(["route-usd40-paypal"]);

    // 3. USD 25: Stripe card route selected when eligible; PayPal unavailable -> no silent fallback.
    const usd25Stripe = makeDirectRouteCandidate({
      routeId: "route-usd25-stripe",
      intentId: "intent-usd25",
      legId: "leg-usd25-stripe",
      providerId: "stripe",
      connectionId: "conn-stripe-usd",
      railClass: "card",
      amount: { value: "25.00", currency: "USD" },
      feeCeiling: "1.03",
    });
    const usd25PayPal = makeDirectRouteCandidate({
      routeId: "route-usd25-paypal",
      intentId: "intent-usd25",
      legId: "leg-usd25-paypal",
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      connectionId: "conn-paypal-usd",
      railClass: "wallet",
      amount: { value: "25.00", currency: "USD" },
      feeCeiling: "1.20",
    });
    const usd25Eval = evaluatePayswapRoutes({
      candidates: [usd25Stripe, usd25PayPal],
      offers: [],
      eligibilityAnswers: [
        { legId: "leg-usd25-stripe", answer: eligibleAnswer("stripe", "conn-stripe-usd") },
        { legId: "leg-usd25-paypal", answer: unavailableAnswer(PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, "conn-paypal-usd", "wallet disabled") },
      ],
      now: NOW_ISO,
    });
    expect(usd25Eval.verdicts.filter((v) => v.feasible).map((v) => v.routeId)).toEqual(["route-usd25-stripe"]);
  });

  it("AC-CR-02: executes Stripe (USD 25->5->20), Paystack (GHS 500->100->400), and PayPal (USD 40->approve->capture->8->32) on ONE runtime and preserves receipts & remaining balances across a simulated restart", async () => {
    const stub = createUnifiedProviderStubHttp();
    const host = await createCombinedAcceptanceHost(stub);
    const rt = await host.current.installation.runtime.getRuntime();

    // --- Connect all 3 providers & install signed Paystack/PayPal releases ---
    const stripeConn = await rt.accountService.connect({
      providerId: "stripe",
      operatorSecret: FIXTURE_STRIPE_TEST_KEY,
    });
    expect(stripeConn.kind).toBe("connected");
    if (stripeConn.kind !== "connected") throw new Error("Stripe connect failed");
    const stripeConnId = stripeConn.connection.connectionId;
    host.seedPaidStripeSession(stripeConnId);

    const psBase = await rt.accountService.connect({
      providerId: "paystack",
      operatorSecret: FIXTURE_PAYSTACK_TEST_KEY,
    });
    expect(psBase.kind).toBe("connected");
    if (psBase.kind !== "connected") throw new Error("Paystack base connect failed");
    expect(host.current.installation.runtime.durableState.installedReleases.install(PAYSTACK_SIGNED_PACKAGE).kind).toBe(
      "installed",
    );
    const psConn = await rt.accountService.connect({
      sourceConnectionId: psBase.connection.connectionId,
      providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
      enabledOperations: ["payment_objects.read", "collections.create", "refunds.create"],
    });
    expect(psConn.kind).toBe("connected");
    if (psConn.kind !== "connected") throw new Error("Paystack adapter connect failed");
    const psConnId = psConn.connection.connectionId;

    const ppBase = await rt.accountService.connect({
      providerId: "paypal",
      mode: "test",
      clientId: FIXTURE_PAYPAL_CLIENT_ID,
      operatorSecret: FIXTURE_PAYPAL_CLIENT_SECRET,
    });
    expect(ppBase.kind).toBe("connected");
    if (ppBase.kind !== "connected") throw new Error("PayPal base connect failed");
    expect(host.current.installation.runtime.durableState.installedReleases.install(PAYPAL_SIGNED_PACKAGE).kind).toBe(
      "installed",
    );
    const ppConn = await rt.accountService.connect({
      sourceConnectionId: ppBase.connection.connectionId,
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      enabledOperations: ["payment_objects.read", "collections.create", "collections.confirm", "refunds.create"],
    });
    expect(ppConn.kind).toBe("connected");
    if (ppConn.kind !== "connected") throw new Error("PayPal adapter connect failed");
    const ppConnId = ppConn.connection.connectionId;

    // =========================================================================
    // 1. STRIPE: USD 25 paid -> decline (0), approve once (USD 5), replay (0), USD 20 remaining
    // =========================================================================
    const stripeRefIntent = await host.current.client.compileIntent(
      {
        description: "Refund USD 5.00 from Stripe USD 25 session",
        kind: "refund",
        amount: "5.00",
        currency: "USD",
        senderConnectionId: stripeConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeRefIntent.kind).toBe("compiled");
    if (stripeRefIntent.kind !== "compiled") throw new Error("Stripe refund compile failed");

    const stripeDeny = await host.current.client.requestAuthorization(
      stripeRefIntent.intentId,
      SESSION,
      OWNER_SCOPE,
      STRIPE_SESSION_ID,
    );
    expect(stripeDeny.kind).toBe("proposal_issued");
    if (stripeDeny.kind !== "proposal_issued") throw new Error("Stripe deny proposal missing");
    host.current.decideProposal(stripeDeny.proposalId, "deny");
    expect(
      await host.current.client.submitProviderWrite(
        { proposalId: stripeDeny.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        SESSION,
        OWNER_SCOPE,
      ),
    ).toMatchObject({ kind: "refused" });
    expect(stub.counts.stripeRefund).toBe(0);

    const stripeApprove = await host.current.client.requestAuthorization(
      stripeRefIntent.intentId,
      SESSION,
      OWNER_SCOPE,
      STRIPE_SESSION_ID,
    );
    expect(stripeApprove.kind).toBe("proposal_issued");
    if (stripeApprove.kind !== "proposal_issued") throw new Error("Stripe approve proposal missing");
    host.current.decideProposal(stripeApprove.proposalId, "approve");
    const stripeFirst = await host.current.client.submitProviderWrite(
      { proposalId: stripeApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeFirst).toMatchObject({ kind: "reconciled", finalStatus: { status: "settled" } });
    expect(stub.counts.stripeRefund).toBe(1);
    expect(host.custodianSlotsSeen).toContain("POST:fixture-stripe-slot");

    // Duplicate approval / replay produces no second refund.
    const stripeReplay = await host.current.client.submitProviderWrite(
      { proposalId: stripeApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeReplay).toMatchObject({ kind: "executed" });
    expect(stub.counts.stripeRefund).toBe(1);

    const stripePlan = host.current.installation.runtime.durableState.plannedOperations.lookup(STRIPE_ORIG_KEY)!;
    expect(await rt.stripeRefundCapacity?.({ plan: stripePlan, session: STRIPE_SESSION_ID })).toMatchObject({
      charge: "ch_accept",
      refundable: "20.00",
      pending: false,
    });

    // =========================================================================
    // 2. PAYSTACK: missing payer email -> refused with 0 calls; GHS 500 -> verify -> decline(0) -> refund GHS 100 -> replay(0) -> GHS 400 remaining
    // =========================================================================
    // 2a. Transport-level payer_email_missing with 0 HTTP calls
    const psDirectCalls: string[] = [];
    const psTransport = createPaystackSandboxInstalledTransport({
      connectionStore: {
        readAll: async () => [
          {
            connectionId: "base",
            providerId: "paystack",
            displayName: "base",
            status: "connected",
            mode: "test",
            secretKinds: ["api-key"],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            connectionId: "alias",
            providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
            displayName: "alias",
            status: "connected",
            mode: "test",
            sourceConnectionId: "base",
            verifiedSourceAccountId: "12345",
            secretKinds: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
      credentialPort: { load: async () => FIXTURE_PAYSTACK_TEST_KEY },
      apiClient: {
        async request(url) {
          psDirectCalls.push(String(url));
          throw new Error("no HTTP call expected when payer email is missing");
        },
      },
    });
    const psMissingEmailWrite = await psTransport.writeTransports
      .find((t) => t.profile === "hosted-collection-v1")!
      .write({
        account: { connectionId: "alias", providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, mode: "test" },
        inputs: { amountMinor: "50000", currency: "GHS", payerContactRef: "" },
        adapter: {} as never,
        operation: {} as never,
        idempotencyKey: "accept-ps-missing-email",
      });
    expect(psMissingEmailWrite).toMatchObject({ kind: "refused", code: "payer_email_missing" });
    expect(psDirectCalls).toHaveLength(0);

    // 2b. Intent compilation without payer email asks for clarification with 0 HTTP calls
    const psNoEmailIntent = await host.current.client.compileIntent(
      {
        description: "Collect GHS 500.00 in Paystack without payer email",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: psConnId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psNoEmailIntent).toMatchObject({ kind: "clarification", requests: [{ field: "payerEmail" }] });
    expect(stub.counts.paystackInitialize).toBe(0);

    // 2c. Collect GHS 500 with explicit payer email -> pay -> verify
    const psCollect = await host.current.client.compileIntent(
      {
        description: "Collect GHS 500.00 in Paystack",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: psConnId,
        operation: "collections.create",
        payerEmail: "guest-ghs500@example.com",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psCollect.kind).toBe("compiled");
    if (psCollect.kind !== "compiled") throw new Error("Paystack collect compile failed");
    const psCollectAuth = await host.current.client.requestAuthorization(psCollect.intentId, SESSION, OWNER_SCOPE);
    expect(psCollectAuth.kind).toBe("proposal_issued");
    if (psCollectAuth.kind !== "proposal_issued") throw new Error("Paystack collect proposal missing");
    host.current.decideProposal(psCollectAuth.proposalId, "approve");
    const psCreated = await host.current.client.submitProviderWrite(
      { proposalId: psCollectAuth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psCreated.kind).toBe("executed");
    if (psCreated.kind !== "executed") throw new Error("Paystack collect submit failed");
    expect(stub.counts.paystackInitialize).toBe(1);
    expect(stub.paystackEmails).toEqual(["guest-ghs500@example.com"]);
    const psRef = psCreated.legs[0]?.providerRef ?? "";
    expect(psRef).toBeTruthy();

    stub.markPaystackPaid(psRef);
    expect(
      await reconcileDesktopPayments(host.current.installation.runtime, host.current.makeAdapterRegistry),
    ).toMatchObject({ kind: "reconciled" });
    const psLookup = await host.current.client.adapterLookup(
      { providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, paymentReference: psRef, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psLookup).toMatchObject({
      kind: "read",
      fields: { status: "settled", amountMinor: "50000", currency: "GHS" },
    });

    // 2d. Paystack refund GHS 100: decline = 0, approve once = 1, replay = 0, remaining = 400.00
    const psRefIntent = await host.current.client.compileIntent(
      {
        description: "Refund GHS 100.00 from Paystack payment",
        kind: "refund",
        amount: "100.00",
        currency: "GHS",
        senderConnectionId: psConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psRefIntent.kind).toBe("compiled");
    if (psRefIntent.kind !== "compiled") throw new Error("Paystack refund compile failed");

    const psRefDeny = await host.current.client.requestAuthorization(psRefIntent.intentId, SESSION, OWNER_SCOPE, psRef);
    expect(psRefDeny.kind).toBe("proposal_issued");
    if (psRefDeny.kind !== "proposal_issued") throw new Error("Paystack refund deny proposal missing");
    host.current.decideProposal(psRefDeny.proposalId, "deny");
    expect(
      await host.current.client.submitProviderWrite(
        { proposalId: psRefDeny.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        SESSION,
        OWNER_SCOPE,
      ),
    ).toMatchObject({ kind: "refused" });
    expect(stub.counts.paystackRefund).toBe(0);

    const psRefApprove = await host.current.client.requestAuthorization(psRefIntent.intentId, SESSION, OWNER_SCOPE, psRef);
    expect(psRefApprove.kind).toBe("proposal_issued");
    if (psRefApprove.kind !== "proposal_issued") throw new Error("Paystack refund approve proposal missing");
    host.current.decideProposal(psRefApprove.proposalId, "approve");
    const psRefunded = await host.current.client.submitProviderWrite(
      { proposalId: psRefApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(["reconciled", "executed"]).toContain(psRefunded.kind);
    expect(stub.counts.paystackRefund).toBe(1);

    // Duplicate approval / replay produces no second refund.
    expect(
      await host.current.client.submitProviderWrite(
        { proposalId: psRefApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        SESSION,
        OWNER_SCOPE,
      ),
    ).toMatchObject({ kind: "executed" });
    expect(stub.counts.paystackRefund).toBe(1);

    expect(
      await rt.transactionEvidence({
        connectionId: psConnId,
        providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: psRef,
      }),
    ).toMatchObject({ refundedAmount: "100.00", remainingRefundable: "400.00" });

    // =========================================================================
    // 3. PAYPAL: USD 40 -> no false settlement before capture -> approve -> capture -> decline(0) -> refund USD 8 -> replay(0) -> USD 32 remaining
    // =========================================================================
    const ppCollect = await host.current.client.compileIntent(
      {
        description: "Collect USD 40.00 in PayPal",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: ppConnId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCollect.kind).toBe("compiled");
    if (ppCollect.kind !== "compiled") throw new Error("PayPal collect compile failed");
    const ppCollectAuth = await host.current.client.requestAuthorization(ppCollect.intentId, SESSION, OWNER_SCOPE);
    expect(ppCollectAuth.kind).toBe("proposal_issued");
    if (ppCollectAuth.kind !== "proposal_issued") throw new Error("PayPal collect proposal missing");
    host.current.decideProposal(ppCollectAuth.proposalId, "approve");
    const ppCreated = await host.current.client.submitProviderWrite(
      { proposalId: ppCollectAuth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCreated.kind).toBe("executed");
    if (ppCreated.kind !== "executed") throw new Error("PayPal collect submit failed");
    expect(stub.counts.paypalOrderCreate).toBe(1);
    const ppOrderId = ppCreated.legs[0]?.providerRef ?? "";
    expect(ppOrderId).toMatch(/^5O190127SB/);

    // No false settlement before buyer approval and capture!
    const ppBeforeCapture = await host.current.client.adapterLookup(
      { providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, paymentReference: ppOrderId, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppBeforeCapture).toMatchObject({ kind: "read", fields: { status: "pending" } });
    const ppEvidenceBeforeCapture = await rt.transactionEvidence({
      connectionId: ppConnId,
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      mode: "test",
      canonicalKind: "collection",
      providerObjectId: ppOrderId,
    });
    expect(ppEvidenceBeforeCapture?.lifecyclePermitsRefund).not.toBe(true);

    // Buyer approves -> still not settled until explicit capture!
    stub.markPaypalApproved(ppOrderId);
    const ppAfterApproveBeforeCapture = await host.current.client.adapterLookup(
      { providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, paymentReference: ppOrderId, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppAfterApproveBeforeCapture).toMatchObject({ kind: "read", fields: { status: "pending" } });

    // Capture USD 40
    const ppCapIntent = await host.current.client.compileIntent(
      {
        description: "Capture USD 40.00 PayPal order",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: ppConnId,
        operation: "collections.confirm",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCapIntent.kind).toBe("compiled");
    if (ppCapIntent.kind !== "compiled") throw new Error("PayPal capture compile failed");
    const ppCapAuth = await host.current.client.requestAuthorization(ppCapIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId);
    expect(ppCapAuth.kind).toBe("proposal_issued");
    if (ppCapAuth.kind !== "proposal_issued") throw new Error("PayPal capture proposal missing");
    host.current.decideProposal(ppCapAuth.proposalId, "approve");
    const ppCaptured = await host.current.client.submitProviderWrite(
      { proposalId: ppCapAuth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(["reconciled", "executed"]).toContain(ppCaptured.kind);
    expect(stub.counts.paypalOrderCapture).toBe(1);
    expect(
      await reconcileDesktopPayments(host.current.installation.runtime, host.current.makeAdapterRegistry),
    ).toMatchObject({ kind: "reconciled" });

    // PayPal refund USD 8: decline = 0, approve once = 1, replay = 0, remaining = 32.00
    const ppRefIntent = await host.current.client.compileIntent(
      {
        description: "Refund USD 8.00 from PayPal order",
        kind: "refund",
        amount: "8.00",
        currency: "USD",
        senderConnectionId: ppConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppRefIntent.kind).toBe("compiled");
    if (ppRefIntent.kind !== "compiled") throw new Error("PayPal refund compile failed");

    const ppRefDeny = await host.current.client.requestAuthorization(ppRefIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId);
    expect(ppRefDeny.kind).toBe("proposal_issued");
    if (ppRefDeny.kind !== "proposal_issued") throw new Error("PayPal refund deny proposal missing");
    host.current.decideProposal(ppRefDeny.proposalId, "deny");
    expect(
      await host.current.client.submitProviderWrite(
        { proposalId: ppRefDeny.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        SESSION,
        OWNER_SCOPE,
      ),
    ).toMatchObject({ kind: "refused" });
    expect(stub.counts.paypalRefund).toBe(0);

    const ppRefApprove = await host.current.client.requestAuthorization(
      ppRefIntent.intentId,
      SESSION,
      OWNER_SCOPE,
      ppOrderId,
    );
    expect(ppRefApprove.kind).toBe("proposal_issued");
    if (ppRefApprove.kind !== "proposal_issued") throw new Error("PayPal refund approve proposal missing");
    host.current.decideProposal(ppRefApprove.proposalId, "approve");
    const ppRefunded = await host.current.client.submitProviderWrite(
      { proposalId: ppRefApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
      SESSION,
      OWNER_SCOPE,
    );
    expect(["reconciled", "executed"]).toContain(ppRefunded.kind);
    expect(stub.counts.paypalRefund).toBe(1);

    // Duplicate approval / replay produces no second refund.
    expect(
      await host.current.client.submitProviderWrite(
        { proposalId: ppRefApprove.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
        SESSION,
        OWNER_SCOPE,
      ),
    ).toMatchObject({ kind: "executed" });
    expect(stub.counts.paypalRefund).toBe(1);

    expect(
      await rt.transactionEvidence({
        connectionId: ppConnId,
        providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: ppOrderId,
      }),
    ).toMatchObject({ refundedAmount: "8.00", remainingRefundable: "32.00" });

    // =========================================================================
    // 4. SIMULATED RESTART: reopen desktop runtime on the same dataDir
    //    Verify all 3 receipts & remaining balances persist accurately
    // =========================================================================
    const reopened = await host.restart();
    const rtAfter = await reopened.installation.runtime.getRuntime();

    // 4a. Stripe receipt + USD 20.00 remaining + over-refund USD 21.00 refused
    const stripeStatusAfter = await reopened.client.getExecutionStatus(
      { intentId: stripeRefIntent.intentId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeStatusAfter).toMatchObject({
      kind: "execution_status",
      items: [{ paymentReference: "re_accept1", status: "settled" }],
    });
    const stripePlanAfter = reopened.installation.runtime.durableState.plannedOperations.lookup(STRIPE_ORIG_KEY)!;
    expect(await rtAfter.stripeRefundCapacity?.({ plan: stripePlanAfter, session: STRIPE_SESSION_ID })).toMatchObject({
      charge: "ch_accept",
      refundable: "20.00",
      pending: false,
    });
    const stripeOver = await reopened.client.compileIntent(
      {
        description: "Attempt USD 21.00 over-refund on Stripe after restart",
        kind: "refund",
        amount: "21.00",
        currency: "USD",
        senderConnectionId: stripeConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeOver.kind).toBe("compiled");
    if (stripeOver.kind === "compiled") {
      expect(
        await reopened.client.requestAuthorization(stripeOver.intentId, SESSION, OWNER_SCOPE, STRIPE_SESSION_ID),
      ).toMatchObject({ kind: "refused" });
    }
    expect(stub.counts.stripeRefund).toBe(1);

    // 4b. Paystack installed release persisted + GHS 400.00 remaining + over-refund GHS 401.00 refused
    expect(
      await rtAfter.transactionEvidence({
        connectionId: psConnId,
        providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: psRef,
      }),
    ).toMatchObject({ refundedAmount: "100.00", remainingRefundable: "400.00" });
    const psOver = await reopened.client.compileIntent(
      {
        description: "Attempt GHS 401.00 over-refund on Paystack after restart",
        kind: "refund",
        amount: "401.00",
        currency: "GHS",
        senderConnectionId: psConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psOver.kind).toBe("compiled");
    if (psOver.kind === "compiled") {
      const psOverAuth = await reopened.client.requestAuthorization(psOver.intentId, SESSION, OWNER_SCOPE, psRef);
      if (psOverAuth.kind === "proposal_issued") {
        reopened.decideProposal(psOverAuth.proposalId, "approve");
        expect(
          await reopened.client.submitProviderWrite(
            { proposalId: psOverAuth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
            SESSION,
            OWNER_SCOPE,
          ),
        ).toMatchObject({ kind: "refused", refusal: { code: "refund_exceeds_remaining" } });
      } else {
        expect(psOverAuth).toMatchObject({ kind: "refused" });
      }
    }
    expect(stub.counts.paystackRefund).toBe(1);

    // 4c. PayPal installed release persisted + USD 32.00 remaining + over-refund USD 33.00 refused
    expect(
      await rtAfter.transactionEvidence({
        connectionId: ppConnId,
        providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
        mode: "test",
        canonicalKind: "collection",
        providerObjectId: ppOrderId,
      }),
    ).toMatchObject({ refundedAmount: "8.00", remainingRefundable: "32.00" });
    const ppOver = await reopened.client.compileIntent(
      {
        description: "Attempt USD 33.00 over-refund on PayPal after restart",
        kind: "refund",
        amount: "33.00",
        currency: "USD",
        senderConnectionId: ppConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppOver.kind).toBe("compiled");
    if (ppOver.kind === "compiled") {
      const ppOverAuth = await reopened.client.requestAuthorization(ppOver.intentId, SESSION, OWNER_SCOPE, ppOrderId);
      if (ppOverAuth.kind === "proposal_issued") {
        reopened.decideProposal(ppOverAuth.proposalId, "approve");
        expect(
          await reopened.client.submitProviderWrite(
            { proposalId: ppOverAuth.proposalId, contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION },
            SESSION,
            OWNER_SCOPE,
          ),
        ).toMatchObject({ kind: "refused", refusal: { code: "refund_exceeds_remaining" } });
      } else {
        expect(ppOverAuth).toMatchObject({ kind: "refused" });
      }
    }
    expect(stub.counts.paypalRefund).toBe(1);

    // 4d. Cross-provider target isolation persists after restart
    const crossPsIntent = await reopened.client.compileIntent(
      {
        description: "Attempt to refund PayPal order via Paystack after restart",
        kind: "refund",
        amount: "5.00",
        currency: "GHS",
        senderConnectionId: psConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    if (crossPsIntent.kind === "compiled") {
      expect(
        await reopened.client.requestAuthorization(crossPsIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId),
      ).toMatchObject({ kind: "refused" });
    }
  }, 60_000);

  it("AC-CR-03: verifies merchant identity before payments and blocks access when the connected merchant changes across Stripe, Paystack, and PayPal", async () => {
    const stub = createUnifiedProviderStubHttp();
    const host = await createCombinedAcceptanceHost(stub);
    const rt = await host.current.installation.runtime.getRuntime();

    // Connect all 3 providers under their verified initial merchants
    const stripeConn = await rt.accountService.connect({
      providerId: "stripe",
      operatorSecret: FIXTURE_STRIPE_TEST_KEY,
    });
    if (stripeConn.kind !== "connected") throw new Error("Stripe connect failed");
    host.seedPaidStripeSession(stripeConn.connection.connectionId);

    const psBase = await rt.accountService.connect({
      providerId: "paystack",
      operatorSecret: FIXTURE_PAYSTACK_TEST_KEY,
    });
    if (psBase.kind !== "connected") throw new Error("Paystack base connect failed");
    expect(host.current.installation.runtime.durableState.installedReleases.install(PAYSTACK_SIGNED_PACKAGE).kind).toBe(
      "installed",
    );
    const psConn = await rt.accountService.connect({
      sourceConnectionId: psBase.connection.connectionId,
      providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
      enabledOperations: ["payment_objects.read", "collections.create", "refunds.create"],
    });
    if (psConn.kind !== "connected") throw new Error("Paystack adapter connect failed");

    const ppBase = await rt.accountService.connect({
      providerId: "paypal",
      mode: "test",
      clientId: FIXTURE_PAYPAL_CLIENT_ID,
      operatorSecret: FIXTURE_PAYPAL_CLIENT_SECRET,
    });
    if (ppBase.kind !== "connected") throw new Error("PayPal base connect failed");
    expect(host.current.installation.runtime.durableState.installedReleases.install(PAYPAL_SIGNED_PACKAGE).kind).toBe(
      "installed",
    );
    const ppConn = await rt.accountService.connect({
      sourceConnectionId: ppBase.connection.connectionId,
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      enabledOperations: ["payment_objects.read", "collections.create", "collections.confirm", "refunds.create"],
    });
    if (ppConn.kind !== "connected") throw new Error("PayPal adapter connect failed");

    // Compile one intent per provider
    const stripeIntent = await host.current.client.compileIntent(
      {
        description: "Stripe refund under changed merchant",
        kind: "refund",
        amount: "5.00",
        currency: "USD",
        senderConnectionId: stripeConn.connection.connectionId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    const psIntent = await host.current.client.compileIntent(
      {
        description: "Paystack collection under changed merchant",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: psConn.connection.connectionId,
        operation: "collections.create",
        payerEmail: "merchant-check@example.com",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    const ppIntent = await host.current.client.compileIntent(
      {
        description: "PayPal collection under changed merchant",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: ppConn.connection.connectionId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(stripeIntent.kind).toBe("compiled");
    expect(psIntent.kind).toBe("compiled");
    expect(ppIntent.kind).toBe("compiled");
    if (stripeIntent.kind !== "compiled" || psIntent.kind !== "compiled" || ppIntent.kind !== "compiled") {
      throw new Error("Expected compiled intents");
    }

    // Mutate connected merchant identity on all 3 providers -> every provider must refuse BEFORE issuing a card or writing
    stub.merchants.stripe = "acct_otherMerchant";
    stub.merchants.paystack = 98765;
    stub.merchants.paypal = "OTHER_SELLER";

    expect(
      await host.current.client.requestAuthorization(stripeIntent.intentId, SESSION, OWNER_SCOPE, STRIPE_SESSION_ID),
    ).toMatchObject({ kind: "refused" });
    expect(
      await host.current.client.requestAuthorization(psIntent.intentId, SESSION, OWNER_SCOPE),
    ).toMatchObject({ kind: "refused" });
    expect(
      await host.current.client.requestAuthorization(ppIntent.intentId, SESSION, OWNER_SCOPE),
    ).toMatchObject({ kind: "refused" });

    expect((await rt.accountService.refreshEvidence({ connectionId: psConn.connection.connectionId })).kind).toBe(
      "refused",
    );
    expect((await rt.accountService.refreshEvidence({ connectionId: ppConn.connection.connectionId })).kind).toBe(
      "refused",
    );

    // Zero provider writes executed across all three providers
    expect(stub.counts.stripeRefund).toBe(0);
    expect(stub.counts.paystackInitialize).toBe(0);
    expect(stub.counts.paypalOrderCreate).toBe(0);
  }, 60_000);
});
