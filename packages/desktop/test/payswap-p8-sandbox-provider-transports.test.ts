/**
 * PaySwap P8 — real sandbox provider transports (`simulated: false`) wired through
 * `installDesktopPayswapConnections` with `PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS`
 * and `enableSandboxProviderTransports: true`.
 *
 * HTTP is stubbed strictly at the `apiClient` transport boundary (zero network, zero real
 * secrets). Proves:
 * - installed desktop wiring selects the real non-simulated Paystack and PayPal transports;
 * - decline = 0 provider writes, approve once = exactly 1 write, replay = 0 writes;
 * - Paystack refuses live `sk_live_` keys before any HTTP call;
 * - PayPal refuses live `api-m.paypal.com` hosts before any HTTP call;
 * - pausing a release refuses subsequent writes with 0 provider calls;
 * - Windows custodian marker routes writes through `paystackPost` / `paypalSandboxPost`.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain } from "electron";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapGrantLedger,
  createPayswapProviderAdapterRegistry,
  createPayswapReaderBridgeClient,
  type PayswapDesktopApprovalHost,
  type PayswapReaderBridgePort,
} from "@zcode/shared/payswap";
import {
  encodeProviderDraft,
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
  createPaypalSandboxInstalledTransport,
  createPaystackSandboxInstalledTransport,
  setDataBaseDir,
  type PayswapCustodianBridge,
} from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reconcileDesktopPayments } from "../src/main/payswap/writeExecutionInstalled.js";
import {
  PAYSWAP_RELEASE_TRUST_ANCHORS_FILE_NAME,
  createPayswapProductionIntentResolvers,
  installDesktopPayswapConnections,
  loadPayswapReleaseTrustAnchors,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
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

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w-sandbox";
const NOW_ISO = "2026-12-30T14:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-sandbox" };
const SESSION = "sess-sandbox";

const FIXTURE_PAYSTACK_TEST_KEY = ["sk", "test", "fixture000000000000000000000001"].join("_");
const FIXTURE_PAYSTACK_LIVE_KEY = ["sk", "live", "fixture000000000000000000000001"].join("_");
const FIXTURE_PAYPAL_CLIENT_ID = "fixture_paypal_sandbox_client_id_000001";
const FIXTURE_PAYPAL_CLIENT_SECRET = "fixture_paypal_sandbox_secret_000000001";

const signer = createPayswapReleaseFixture();

const PAYSTACK_SIGNED_PACKAGE = signer.bundle({
  definition: encodeProviderDraft(paystackSandboxDefinition()),
  binding: PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
  policyOverrides: {
    providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
    publisher: "paystack-sandbox",
    version: "1.0.0",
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

const createdDirs: string[] = [];
const openServers: Array<{ stop: () => void }> = [];
const openClients: Array<{ dispose: () => void }> = [];
const openInstallations: PayswapDesktopConnectionsInstallation[] = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  for (const installation of openInstallations.splice(0)) installation.runtime.dispose();
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createPairedPorts(): { server: PayswapReaderBridgePort; client: PayswapReaderBridgePort } {
  const listeners = { server: new Set<(m: unknown) => void>(), client: new Set<(m: unknown) => void>() };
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

function createStubbedSandboxHttp() {
  const counts = {
    paystackBalance: 0,
    paystackInitialize: 0,
    paystackVerify: 0,
    paystackRefund: 0,
    paypalToken: 0,
    paypalOrderCreate: 0,
    paypalOrderGet: 0,
    paypalOrderCapture: 0,
    paypalRefund: 0,
  };
  const paystackTxs = new Map<string, { amount: number; currency: string; paid: boolean }>();
  const paystackRefunds = new Map<string, { amount: number; currency: string }>();
  let paystackRefundSeq = 100;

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
      const bodyStr = typeof init?.body === "string" ? init.body : "";

      // --- Paystack Test API (https://api.paystack.co) ---
      if (parsed.host === "api.paystack.co") {
        if (method === "GET" && parsed.pathname === "/balance") {
          counts.paystackBalance += 1;
          return new Response(JSON.stringify({ status: true, data: [{ currency: "GHS", balance: 0 }] }), {
            status: 200,
          });
        }
        if (method === "POST" && parsed.pathname === "/transaction/initialize") {
          counts.paystackInitialize += 1;
          const req = JSON.parse(bodyStr) as { amount: number; currency: string; reference: string };
          paystackTxs.set(req.reference, { amount: req.amount, currency: req.currency, paid: false });
          return new Response(
            JSON.stringify({
              status: true,
              data: {
                reference: req.reference,
                authorization_url: `https://checkout.paystack.com/${req.reference}`,
              },
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && parsed.pathname.startsWith("/transaction/verify/")) {
          counts.paystackVerify += 1;
          const ref = decodeURIComponent(parsed.pathname.slice("/transaction/verify/".length));
          const tx = paystackTxs.get(ref);
          if (!tx) return new Response(JSON.stringify({ status: false, message: "Transaction reference not found" }), { status: 404 });
          return new Response(
            JSON.stringify({
              status: true,
              data: {
                reference: ref,
                status: tx.paid ? "success" : "pending",
                amount: tx.amount,
                currency: tx.currency,
                paid_at: tx.paid ? NOW_ISO : null,
              },
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && parsed.pathname === "/refund") {
          counts.paystackRefund += 1;
          const req = JSON.parse(bodyStr) as { transaction: string; amount: number; currency: string };
          const id = String(++paystackRefundSeq);
          paystackRefunds.set(id, { amount: req.amount, currency: req.currency });
          return new Response(
            JSON.stringify({
              status: true,
              data: { id: Number(id), status: "processed", amount: req.amount, currency: req.currency, createdAt: NOW_ISO },
            }),
            { status: 200 },
          );
        }
        if (method === "GET" && parsed.pathname.startsWith("/refund/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/refund/".length));
          const r = paystackRefunds.get(id);
          if (!r) return new Response(JSON.stringify({ status: false }), { status: 404 });
          return new Response(
            JSON.stringify({
              status: true,
              data: { id: Number(id), status: "processed", amount: r.amount, currency: r.currency, updatedAt: NOW_ISO },
            }),
            { status: 200 },
          );
        }
      }

      // --- PayPal Sandbox API (https://api-m.sandbox.paypal.com) ---
      if (parsed.host === "api-m.sandbox.paypal.com") {
        if (method === "POST" && parsed.pathname === "/v1/oauth2/token") {
          counts.paypalToken += 1;
          return new Response(
            JSON.stringify({ access_token: "fixture_access_token_sandbox", app_id: "APP-SANDBOX-1" }),
            { status: 200 },
          );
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
          return new Response(
            JSON.stringify({
              id,
              status: "CREATED",
              links: [{ rel: "approve", href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` }],
            }),
            { status: 201 },
          );
        }
        if (method === "GET" && parsed.pathname.startsWith("/v2/checkout/orders/")) {
          counts.paypalOrderGet += 1;
          const id = decodeURIComponent(parsed.pathname.slice("/v2/checkout/orders/".length));
          const order = paypalOrders.get(id);
          if (!order) return new Response(JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), { status: 404 });
          return new Response(
            JSON.stringify({
              id,
              status: order.captured ? "COMPLETED" : order.approved ? "APPROVED" : "CREATED",
              update_time: NOW_ISO,
              purchase_units: [
                {
                  amount: { currency_code: order.currency, value: order.amountValue },
                  ...(order.captureId
                    ? {
                        payments: {
                          captures: [
                            {
                              id: order.captureId,
                              status: "COMPLETED",
                              amount: { currency_code: order.currency, value: order.amountValue },
                              create_time: NOW_ISO,
                            },
                          ],
                        },
                      }
                    : {}),
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && parsed.pathname.startsWith("/v2/checkout/orders/") && parsed.pathname.endsWith("/capture")) {
          counts.paypalOrderCapture += 1;
          const id = decodeURIComponent(
            parsed.pathname.slice("/v2/checkout/orders/".length, -"/capture".length),
          );
          const order = paypalOrders.get(id);
          if (!order) return new Response(JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), { status: 404 });
          order.captured = true;
          order.captureId = `CAP-${id}`;
          return new Response(
            JSON.stringify({
              id,
              status: "COMPLETED",
              update_time: NOW_ISO,
              purchase_units: [
                {
                  payments: {
                    captures: [
                      {
                        id: order.captureId,
                        status: "COMPLETED",
                        amount: { currency_code: order.currency, value: order.amountValue },
                        create_time: NOW_ISO,
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 201 },
          );
        }
        if (method === "POST" && parsed.pathname.startsWith("/v2/payments/captures/") && parsed.pathname.endsWith("/refund")) {
          counts.paypalRefund += 1;
          const req = JSON.parse(bodyStr) as { amount: { value: string; currency_code: string } };
          const id = `1JU08902SB${String(++paypalRefundSeq).padStart(4, "0")}`;
          paypalRefunds.set(id, { amountValue: req.amount.value, currency: req.amount.currency_code });
          return new Response(
            JSON.stringify({
              id,
              status: "COMPLETED",
              amount: req.amount,
              create_time: NOW_ISO,
            }),
            { status: 201 },
          );
        }
        if (method === "GET" && parsed.pathname.startsWith("/v2/payments/refunds/")) {
          const id = decodeURIComponent(parsed.pathname.slice("/v2/payments/refunds/".length));
          const r = paypalRefunds.get(id);
          if (!r) return new Response(JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), { status: 404 });
          return new Response(
            JSON.stringify({
              id,
              status: "COMPLETED",
              amount: { value: r.amountValue, currency_code: r.currency },
              update_time: NOW_ISO,
            }),
            { status: 200 },
          );
        }
      }

      throw new Error(`Unexpected HTTP request in stub: ${method} ${url}`);
    },
  };

  return {
    apiClient,
    counts,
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

async function assembleRealSandboxHost(apiClient: ApiClient) {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p8-real-sandbox-"));
  createdDirs.push(dir);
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

  let seq = 0;
  let connSeq = 0;
  let installation!: PayswapDesktopConnectionsInstallation;
  const live = createPayswapProductionIntentResolvers({
    resolveScope: () => OWNER_SCOPE,
    getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
    readWriteCapabilityEvidence: async (id) => (await installation.runtime.getRuntime()).writeCapabilityEvidence(id),
    now: () => NOW_ISO,
  });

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
      apiClient,
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      mintConnectionId: () => `conn-${++connSeq}`,
      now: () => NOW_ISO,
    },
    intentRuntimeOptions: {
      now: () => NOW_ISO,
      idMinter: () => `88888884-7777-7e70-9abc-00000000${String(++seq).padStart(4, "0")}`,
    },
    intentResolvers: live,
    writeExecution: {
      now: () => NOW_ISO,
      grantLedger: () => approval.grantLedger(),
      approvalProposals: () => approval.proposals(),
      resolveAdapterRegistry: () => createPayswapProviderAdapterRegistry(),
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
      resolveTransaction: async (input) =>
        (await installation.runtime.getRuntime()).transactionEvidence(input),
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
  openInstallations.push(installation);

  const ports = createPairedPorts();
  const server = installation.runtime.serve(ports.server);
  openServers.push(server);
  const client = createPayswapReaderBridgeClient({ port: ports.client, timeoutMs: 15_000 });
  openClients.push(client);

  function decideProposal(proposalId: string, decision: "approve" | "deny") {
    const proposal = approval.proposals().find((p) => p.proposalId === proposalId);
    if (!proposal) throw new Error(`proposal '${proposalId}' not found`);
    const challengeSecret = secrets.get(proposal.challengeId);
    if (!challengeSecret) throw new Error(`challenge secret for '${proposalId}' not found`);
    const frame = { url: TRUSTED_URL };
    const resolution = approval.handleApprovalResolution({
      ipcEvent: { sender: { id: 1, mainFrame: frame }, senderFrame: frame },
      payload: {
        proposalId,
        challengeId: proposal.challengeId,
        challengeSecret,
        decision,
      },
    });
    expect(resolution.status).toBe(decision === "approve" ? "approved" : "denied");
    return resolution;
  }

  return { dir, installation, client, decideProposal };
}

describe("PaySwap P8 — real sandbox provider transports wired in desktop", () => {
  it("Paystack: real sandbox transport handles decline=0, approve=1, replay=0, verify, refund, and pause", async () => {
    const stub = createStubbedSandboxHttp();
    const { installation, client, decideProposal } = await assembleRealSandboxHost(stub.apiClient);
    const rt = await installation.runtime.getRuntime();

    // 1. Connect built-in test-mode Paystack credentials (existing secure credential path).
    const baseConn = await rt.accountService.connect({
      providerId: "paystack",
      operatorSecret: FIXTURE_PAYSTACK_TEST_KEY,
    });
    expect(baseConn.kind).toBe("connected");

    // 2. Install signed Paystack Sandbox release and connect installed account.
    const installed = installation.runtime.durableState.installedReleases.install(PAYSTACK_SIGNED_PACKAGE);
    expect(installed.kind).toBe("installed");

    const adapterConn = await rt.accountService.connect({
      providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
      enabledOperations: ["payment_objects.read", "collections.create", "refunds.create"],
    });
    expect(adapterConn.kind).toBe("connected");
    if (adapterConn.kind !== "connected") throw new Error("expected connected");
    const connId = adapterConn.connection.connectionId;
    expect(stub.counts.paystackBalance).toBeGreaterThanOrEqual(1);

    // 3. Request GHS 500 collection -> decline -> 0 POSTs.
    const c1 = await client.compileIntent(
      {
        description: "Collect GHS 500.00 in Paystack for booking PS-500",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: connId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(c1.kind).toBe("compiled");
    if (c1.kind !== "compiled") throw new Error("expected compiled");

    const authDeny = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authDeny.kind).toBe("proposal_issued");
    if (authDeny.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authDeny.proposalId, "deny");
    const deniedOut = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authDeny.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(deniedOut.kind).toBe("refused");
    expect(stub.counts.paystackInitialize).toBe(0);

    // 4. Approve once -> exactly 1 POST to /transaction/initialize; replay -> 0 additional POSTs.
    const authCreate = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authCreate.kind).toBe("proposal_issued");
    if (authCreate.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authCreate.proposalId, "approve");
    const created = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(created.kind).toBe("executed");
    if (created.kind !== "executed") throw new Error("expected executed");
    expect(stub.counts.paystackInitialize).toBe(1);

    const replay = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(replay.kind).toBe("executed");
    expect(stub.counts.paystackInitialize).toBe(1);

    const txRef = created.legs[0]?.providerRef ?? "";
    expect(txRef).toMatch(/^psw-/);

    // 5. Customer pays -> verify read-back & reconcile -> GHS 100 partial refund (approve once = 1 POST).
    stub.markPaystackPaid(txRef);
    const lookup = await client.adapterLookup(
      { providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, paymentReference: txRef, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(lookup.kind).toBe("read");
    if (lookup.kind === "read") expect(lookup.fields.status).toBe("settled");

    const rec = await reconcileDesktopPayments(
      installation.runtime,
      () => createPayswapProviderAdapterRegistry(),
    );
    expect(rec.kind).toBe("reconciled");

    const refIntent = await client.compileIntent(
      {
        description: "Refund GHS 100.00 from Paystack transaction " + txRef,
        kind: "refund",
        amount: "100.00",
        currency: "GHS",
        senderConnectionId: connId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refIntent.kind).toBe("compiled");
    if (refIntent.kind !== "compiled") throw new Error("expected compiled");

    const authRefund = await client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, txRef);
    expect(authRefund.kind).toBe("proposal_issued");
    if (authRefund.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authRefund.proposalId, "approve");
    const refundOut = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authRefund.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refundOut.kind === "reconciled" || refundOut.kind === "executed").toBe(true);
    expect(stub.counts.paystackRefund).toBe(1);

    // 6. Pause the release -> subsequent write request refused with 0 provider calls.
    installation.runtime.durableState.installedReleases.pause(PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID);
    const afterPause = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(afterPause.kind).toBe("refused");
    expect(stub.counts.paystackInitialize).toBe(1);
  });

  it("PayPal: real sandbox transport handles decline=0, approve=1, replay=0, capture, refund, and pause", async () => {
    const stub = createStubbedSandboxHttp();
    const { installation, client, decideProposal } = await assembleRealSandboxHost(stub.apiClient);
    const rt = await installation.runtime.getRuntime();

    // 1. Connect built-in test-mode PayPal credentials.
    const baseConn = await rt.accountService.connect({
      providerId: "paypal",
      mode: "test",
      clientId: FIXTURE_PAYPAL_CLIENT_ID,
      operatorSecret: FIXTURE_PAYPAL_CLIENT_SECRET,
    });
    expect(baseConn.kind).toBe("connected");

    // 2. Install signed PayPal Sandbox release and connect installed account.
    const installed = installation.runtime.durableState.installedReleases.install(PAYPAL_SIGNED_PACKAGE);
    expect(installed.kind).toBe("installed");

    const adapterConn = await rt.accountService.connect({
      providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
      enabledOperations: [
        "payment_objects.read",
        "collections.create",
        "collections.confirm",
        "refunds.create",
      ],
    });
    expect(adapterConn.kind).toBe("connected");
    if (adapterConn.kind !== "connected") throw new Error("expected connected");
    const connId = adapterConn.connection.connectionId;
    expect(stub.counts.paypalToken).toBeGreaterThanOrEqual(1);

    // 3. Request USD 40 collection -> decline -> 0 POSTs.
    const c1 = await client.compileIntent(
      {
        description: "Collect USD 40.00 in PayPal for order PP-40",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: connId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(c1.kind).toBe("compiled");
    if (c1.kind !== "compiled") throw new Error("expected compiled");

    const authDeny = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authDeny.kind).toBe("proposal_issued");
    if (authDeny.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authDeny.proposalId, "deny");
    const denied = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authDeny.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(denied.kind).toBe("refused");
    expect(stub.counts.paypalOrderCreate).toBe(0);

    // 4. Approve once -> 1 POST to /v2/checkout/orders; replay -> 0 additional POSTs.
    const authCreate = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authCreate.kind).toBe("proposal_issued");
    if (authCreate.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authCreate.proposalId, "approve");
    const created = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(created.kind).toBe("executed");
    if (created.kind !== "executed") throw new Error("expected executed");
    expect(stub.counts.paypalOrderCreate).toBe(1);

    const replay = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(replay.kind).toBe("executed");
    expect(stub.counts.paypalOrderCreate).toBe(1);

    const orderId = created.legs[0]?.providerRef ?? "";
    expect(orderId).toMatch(/^5O190127SB/);

    // 5. Buyer approves -> separate capture -> 1 POST to /v2/checkout/orders/{id}/capture.
    stub.markPaypalApproved(orderId);
    const capIntent = await client.compileIntent(
      {
        description: "Capture USD 40.00 PayPal order " + orderId,
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: connId,
        operation: "collections.confirm",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(capIntent.kind).toBe("compiled");
    if (capIntent.kind !== "compiled") throw new Error("expected compiled");

    const authCap = await client.requestAuthorization(capIntent.intentId, SESSION, OWNER_SCOPE, orderId);
    expect(authCap.kind).toBe("proposal_issued");
    if (authCap.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authCap.proposalId, "approve");
    const captured = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCap.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(captured.kind === "reconciled" || captured.kind === "executed").toBe(true);
    expect(stub.counts.paypalOrderCapture).toBe(1);

    const capRec = await reconcileDesktopPayments(
      installation.runtime,
      () => createPayswapProviderAdapterRegistry(),
    );
    expect(capRec.kind).toBe("reconciled");

    // 6. Partial USD 8 refund -> 1 POST to /v2/payments/captures/{captureId}/refund.
    const refIntent = await client.compileIntent(
      {
        description: "Refund USD 8.00 from PayPal order " + orderId,
        kind: "refund",
        amount: "8.00",
        currency: "USD",
        senderConnectionId: connId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refIntent.kind).toBe("compiled");
    if (refIntent.kind !== "compiled") throw new Error("expected compiled");

    const authRef = await client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, orderId);
    expect(authRef.kind).toBe("proposal_issued");
    if (authRef.kind !== "proposal_issued") throw new Error("expected proposal_issued");
    decideProposal(authRef.proposalId, "approve");
    const refunded = await client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authRef.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refunded.kind === "reconciled" || refunded.kind === "executed").toBe(true);
    expect(stub.counts.paypalRefund).toBe(1);

    // 7. Pause -> subsequent write refused with 0 provider calls.
    installation.runtime.durableState.installedReleases.pause(PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID);
    const afterPause = await client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(afterPause.kind).toBe("refused");
    expect(stub.counts.paypalOrderCreate).toBe(1);
  });

  it("refuses live Paystack keys and live PayPal hosts before any HTTP call", async () => {
    const requestSpy = vi.fn();
    const apiClient: ApiClient = { request: requestSpy };

    const paystack = createPaystackSandboxInstalledTransport({
      connectionStore: {
        readAll: async () => [
          {
            connectionId: "conn-live-ps",
            providerId: "paystack",
            mode: "test",
            status: "connected",
            secretKinds: ["api-key"],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
      credentialPort: { load: async () => FIXTURE_PAYSTACK_LIVE_KEY },
      apiClient,
    });

    const verified = await paystack.accounts.verify({ connectionId: "c1", mode: "test" });
    expect(verified).toEqual({ kind: "auth-failed" });

    const createWrite = paystack.writeTransports.find((t) => t.profile === "hosted-collection-v1")!;
    const refused = await createWrite.write({
      adapter: {} as never,
      operation: {} as never,
      inputs: { amountMinor: "50000", currency: "GHS" },
      account: { connectionId: "c1", providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, mode: "test" },
      idempotencyKey: "idem-live-refused-1",
    });
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") expect(refused.code).toBe("live_key_refused");
    expect(requestSpy).not.toHaveBeenCalled();

    expect(() =>
      createPaypalSandboxInstalledTransport({
        connectionStore: { readAll: async () => [] },
        credentialPort: { load: async () => null },
        apiBase: "https://api-m.paypal.com",
      }),
    ).toThrow(/non-sandbox host/i);
  });

  it("routes custodian-marked credentials through paystackPost and paypalSandboxPost with zero plaintext", async () => {
    const apiClientSpy = vi.fn();
    const paystackPost = vi.fn(async () => ({
      status: 200,
      body: JSON.stringify({
        status: true,
        data: { reference: "psw-custodian", authorization_url: "https://checkout.paystack.com/psw-custodian" },
      }),
    }));
    const paypalSandboxPost = vi.fn(async () => ({
      status: 201,
      body: JSON.stringify({
        id: "5O190127CUST01",
        status: "CREATED",
        links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/checkoutnow?token=5O190127CUST01" }],
      }),
    }));
    const bridge: Pick<PayswapCustodianBridge, "get" | "post" | "tokenGet" | "paystackPost" | "paypalSandboxPost"> = {
      get: vi.fn(async () => ({ status: 200, body: "{}" })),
      post: vi.fn(async () => ({ status: 200, body: "{}" })),
      tokenGet: vi.fn(async () => ({ status: 200, body: "{}" })),
      paystackPost,
      paypalSandboxPost,
    };

    const ps = createPaystackSandboxInstalledTransport({
      connectionStore: {
        readAll: async () => [
          {
            connectionId: "conn-ps-cust",
            providerId: "paystack",
            mode: "test",
            status: "connected",
            secretKinds: ["api-key"],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
      credentialPort: { load: async (k) => `${CUSTODIAN_SECRET_MARKER}:${k}` },
      custodianBridge: bridge,
      apiClient: { request: apiClientSpy },
    });
    const psOut = await ps.writeTransports[0]!.write({
      adapter: {} as never,
      operation: {} as never,
      inputs: { amountMinor: "50000", currency: "GHS" },
      account: { connectionId: "c1", providerId: PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID, mode: "test" },
      idempotencyKey: "idem-cust-ps-123456",
    });
    expect(psOut.kind).toBe("created");
    expect(paystackPost).toHaveBeenCalledTimes(1);

    const pp = createPaypalSandboxInstalledTransport({
      connectionStore: {
        readAll: async () => [
          {
            connectionId: "conn-pp-cust",
            providerId: "paypal",
            mode: "test",
            status: "connected",
            secretKinds: ["client-id", "client-secret"],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
      credentialPort: { load: async (k) => `${CUSTODIAN_SECRET_MARKER}:${k}` },
      custodianBridge: bridge,
      apiClient: { request: apiClientSpy },
    });
    const ppOut = await pp.writeTransports[0]!.write({
      adapter: {} as never,
      operation: {} as never,
      inputs: { amountMinor: "4000", currency: "USD" },
      account: { connectionId: "c2", providerId: PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, mode: "test" },
      idempotencyKey: "idem-cust-pp-123456",
    });
    expect(ppOut.kind).toBe("created");
    expect(paypalSandboxPost).toHaveBeenCalledTimes(1);
    expect(apiClientSpy).not.toHaveBeenCalled();
  });

  it("loadPayswapReleaseTrustAnchors fails closed on missing or invalid files and parses valid anchors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "payswap-anchors-"));
    createdDirs.push(dir);

    expect(loadPayswapReleaseTrustAnchors(dir)).toEqual([]);
    await writeFile(join(dir, PAYSWAP_RELEASE_TRUST_ANCHORS_FILE_NAME), "not-json", "utf8");
    expect(loadPayswapReleaseTrustAnchors(dir)).toEqual([]);

    await writeFile(
      join(dir, PAYSWAP_RELEASE_TRUST_ANCHORS_FILE_NAME),
      JSON.stringify([signer.anchor]),
      "utf8",
    );
    expect(loadPayswapReleaseTrustAnchors(dir)).toEqual([signer.anchor]);
  });
});

// Live sandbox smoke tests — skipped unless operator env keys are explicitly provided.
const LIVE_PAYSTACK_KEY = (process.env.ZCODE_PAYSWAP_PAYSTACK_TEST_SECRET_KEY ?? "").trim();
const LIVE_PAYPAL_ID = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID ?? "").trim();
const LIVE_PAYPAL_SECRET = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_SECRET ?? "").trim();

(LIVE_PAYSTACK_KEY ? describe : describe.skip)(
  "PaySwap P8 — LIVE Paystack sandbox verification (env-provisioned sk_test_ only)",
  () => {
    it("verifies a real Paystack test account via GET /balance", async () => {
      expect(LIVE_PAYSTACK_KEY.startsWith("sk_test_")).toBe(true);
      const transport = createPaystackSandboxInstalledTransport({
        connectionStore: {
          readAll: async () => [
            {
              connectionId: "live-ps",
              providerId: "paystack",
              mode: "test",
              status: "connected",
              secretKinds: ["api-key"],
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
        },
        credentialPort: { load: async () => LIVE_PAYSTACK_KEY },
      });
      const res = await transport.accounts.verify({ connectionId: "live-ps", mode: "test" });
      expect(res.kind).toBe("verified");
    });
  },
);

(LIVE_PAYPAL_ID && LIVE_PAYPAL_SECRET ? describe : describe.skip)(
  "PaySwap P8 — LIVE PayPal sandbox verification (env-provisioned sandbox credentials only)",
  () => {
    it("verifies a real PayPal sandbox account via OAuth2 client_credentials", async () => {
      const transport = createPaypalSandboxInstalledTransport({
        connectionStore: {
          readAll: async () => [
            {
              connectionId: "live-pp",
              providerId: "paypal",
              mode: "test",
              status: "connected",
              secretKinds: ["client-id", "client-secret"],
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
        },
        credentialPort: {
          load: async (key) => (key.endsWith("client-id") ? LIVE_PAYPAL_ID : LIVE_PAYPAL_SECRET),
        },
      });
      const res = await transport.accounts.verify({ connectionId: "live-pp", mode: "test" });
      expect(res.kind).toBe("verified");
    });
  },
);
