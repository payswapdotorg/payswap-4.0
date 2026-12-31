/**
 * PaySwap P8.5 — Combined-route experience demo (simulated, zero network, zero secrets).
 *
 * Demonstrates two core combined-route guarantees end-to-end:
 * 1. Deterministic route comparison (docs/payswap/p9/payment-routes.md GHS 500 guesthouse
 *    fixture: Wallet A 505, Card B 510, Offer C 494 short -> rejected, GHS 507 ceiling ->
 *    zero eligible offers, and no silent fallback when a selected route becomes unavailable).
 * 2. Simultaneous multi-provider execution on ONE desktop production runtime with both
 *    Ed25519-signed Paystack (GHS 500 -> verify -> GHS 100 refund) and PayPal (USD 40 ->
 *    buyer approve -> separate capture -> USD 8 refund) adapters installed side-by-side,
 *    proving cross-provider target isolation and independent pause blast-radius.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain } from "electron";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapGrantLedger,
  createPayswapProviderAdapterRegistry,
  createPayswapReaderBridgeClient,
  type PayswapAdapterDestination,
  type PayswapDesktopApprovalHost,
  type PayswapReaderBridgePort,
} from "@zcode/shared/payswap";
import {
  encodeProviderDraft,
  paypalSandboxDefinition,
  paystackSandboxDefinition,
} from "@zcode/shared/payswap-provider-draft";
import { payswapRouteEvaluationSchema, setDataBaseDir } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapProductionIntentResolvers,
  installDesktopPayswapConnections,
  type InstallDesktopPayswapConnectionsOptions,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
import { evaluateGuesthouseComparison } from "../../services/test/helpers/payswapCombinedRouteFixture.js";
import { createPayswapControlledPayPal } from "../../services/test/helpers/payswapControlledPayPal.js";
import { createPayswapControlledPaystack } from "../../services/test/helpers/payswapControlledPaystack.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  createPayswapReleaseFixture,
  sha256Hex,
  utf8,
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

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w-combined";
const NOW_ISO = "2026-12-30T14:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const PAYSTACK_PROVIDER = "paystack-sandbox.paystack";
const PAYPAL_PROVIDER = "paypal-sandbox.paypal";
const PAYSTACK_SERVICE = "Paystack Sandbox";
const PAYPAL_SERVICE = "PayPal Sandbox";
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-combined" };
const SESSION = "sess-combined";

const signer = createPayswapReleaseFixture();
const PAYSTACK_BINDING = utf8(JSON.stringify({ schemaVersion: 1, providerId: PAYSTACK_PROVIDER }));
const PAYPAL_BINDING = utf8(JSON.stringify({ schemaVersion: 1, providerId: PAYPAL_PROVIDER }));

const PAYSTACK_SIGNED_PACKAGE = signer.bundle({
  definition: encodeProviderDraft(paystackSandboxDefinition()),
  binding: PAYSTACK_BINDING,
  policyOverrides: {
    providerId: PAYSTACK_PROVIDER,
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
  binding: PAYPAL_BINDING,
  policyOverrides: {
    providerId: PAYPAL_PROVIDER,
    publisher: "paypal-sandbox",
    version: "1.0.0",
    revision: 1,
    issuedAt: "2026-12-30T00:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["US", "GB"],
    scopes: ["payments.read", "checkouts.create", "orders.capture", "refunds.create"],
    operations: [
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "collections.create", profile: "hosted-collection-v1" },
      { operation: "collections.confirm", profile: "order-capture-v1" },
      { operation: "refunds.create", profile: "payment-refund-v1" },
    ],
    limits: { maxAmountMinor: "50000" },
  },
});

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PAYSTACK_PROVIDER,
    bindingDigest: sha256Hex(PAYSTACK_BINDING),
    service: PAYSTACK_SERVICE,
    destinations: ["Controlled Paystack sandbox ledger"],
    domains: [],
    simulated: true,
  },
  {
    providerId: PAYPAL_PROVIDER,
    bindingDigest: sha256Hex(PAYPAL_BINDING),
    service: PAYPAL_SERVICE,
    destinations: ["Controlled PayPal sandbox ledger"],
    domains: [],
    simulated: true,
  },
];

const createdDirs: string[] = [];
const openServers: Array<{ stop: () => void }> = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];
const openInstallations: PayswapDesktopConnectionsInstallation[] = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  for (const installation of openInstallations.splice(0)) installation.runtime.dispose();
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createPairedPorts(): { server: PayswapReaderBridgePort; client: PayswapReaderBridgePort } {
  const listeners: { server: Set<(m: unknown) => void>; client: Set<(m: unknown) => void> } = {
    server: new Set(),
    client: new Set(),
  };
  function makeSide(self: "server" | "client"): PayswapReaderBridgePort {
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
  }
  return { server: makeSide("server"), client: makeSide("client") };
}

function fakeIpcMain() {
  return {
    handle: () => undefined,
    removeHandler: () => undefined,
  } as unknown as Pick<IpcMain, "handle" | "removeHandler">;
}

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

async function assembleCombinedHost() {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p85-combined-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);

  const paystack = createPayswapControlledPaystack({ service: PAYSTACK_SERVICE, now: () => NOW_ISO });
  const paypal = createPayswapControlledPayPal({ service: PAYPAL_SERVICE, now: () => NOW_ISO });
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

  let connSeq = 0;
  let intentSeq = 0;
  let installation!: PayswapDesktopConnectionsInstallation;
  const live = createPayswapProductionIntentResolvers({
    resolveScope: () => OWNER_SCOPE,
    getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
    readWriteCapabilityEvidence: async (id) => (await installation.runtime.getRuntime()).writeCapabilityEvidence(id),
    now: () => NOW_ISO,
  });

  const options: InstallDesktopPayswapConnectionsOptions = {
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
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      mintConnectionId: () => `conn-combined-${++connSeq}`,
      now: () => NOW_ISO,
    },
    intentRuntimeOptions: {
      now: () => NOW_ISO,
      idMinter: () => `77777886-7777-7e70-9abc-00000000${String(++intentSeq).padStart(4, "0")}`,
    },
    intentResolvers: live,
    writeExecution: {
      now: () => NOW_ISO,
      grantLedger: () => approval.grantLedger(),
      approvalProposals: () => approval.proposals(),
      resolveAdapterRegistry: () => createPayswapProviderAdapterRegistry(),
      resolveConnectionFacts: async (id) => {
        const service = await installation.runtime.getRuntime();
        const row = (await service.accountService.listConnections()).find((x) => x.connectionId === id);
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
        paystack.resolveTransaction(input) ?? paypal.resolveTransaction(input),
    },
    requestAuthorizationIssuer: { issueProposal: approval.issueProposal },
    resolveCardTarget: () => 1,
    decisionWaitMs: 250,
    adapterCatalogue: {
      trustAnchors: [signer.anchor],
      bindings: CATALOGUE,
      transports: [paystack.readTransport, paypal.readTransport],
      writeTransports: [...paystack.writeTransports, ...paypal.writeTransports],
      services: [paystack.accounts, paypal.accounts],
    },
  };

  installation = installDesktopPayswapConnections(options);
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
      payload: { proposalId, challengeId: proposal.challengeId, challengeSecret, decision },
    });
    expect(resolution.status, JSON.stringify(resolution)).toBe(decision === "approve" ? "approved" : "denied");
    return resolution;
  }

  return { dir, installation, client, paystack, paypal, approval, decideProposal };
}

describe("PaySwap P8.5 — Combined-route experience demo", () => {
  it("evaluates the GHS 500 guesthouse comparison fixture deterministically (Wallet A 505, Card B 510, Offer C 494 short, GHS 507 ceiling)", () => {
    // 1. All routes available: Wallet A (505) wins over Card B (510); Offer C (494) is rejected as short.
    const allOpen = evaluateGuesthouseComparison({ walletAAvailable: true, cardBAvailable: true });
    expect(payswapRouteEvaluationSchema.safeParse(allOpen.evaluation).success).toBe(true);
    expect(allOpen.evaluation.verdicts.map((v) => v.routeId)).toEqual([
      "route-wallet-a",
      "route-card-b",
      "route-offer-c",
    ]);
    expect(allOpen.evaluation.verdicts[0]).toMatchObject({
      routeId: "route-wallet-a",
      feasible: true,
      cost: { principalAmount: "500.00", feeCeilingTotal: "5.00", currency: "GHS" },
    });
    expect(allOpen.evaluation.verdicts[1]).toMatchObject({
      routeId: "route-card-b",
      feasible: true,
      cost: { principalAmount: "500.00", feeCeilingTotal: "10.00", currency: "GHS" },
    });
    expect(allOpen.evaluation.verdicts[2]?.feasible).toBe(false);
    expect(allOpen.evaluation.verdicts[2]?.blockers.map((b) => b.code)).toContain("route_mutates_original");

    // 2. Wallet A unavailable: Card B is promoted; GHS 507 ceiling leaves zero eligible routes.
    const cardOnly = evaluateGuesthouseComparison({ walletAAvailable: false, cardBAvailable: true });
    expect(cardOnly.evaluation.verdicts[0]).toMatchObject({ routeId: "route-card-b", feasible: true });
    expect(cardOnly.evaluation.verdicts.find((v) => v.routeId === "route-wallet-a")?.feasible).toBe(false);

    const capped = evaluateGuesthouseComparison({
      walletAAvailable: false,
      cardBAvailable: true,
      maxPayerCostGhs: "507.00",
    });
    expect(capped.withinCeiling).toEqual([]);
  });

  it("runs Paystack (GHS 500 -> verify -> GHS 100 refund) and PayPal (USD 40 -> approve -> capture -> USD 8 refund) side-by-side with cross-provider isolation and independent pause", async () => {
    const host = await assembleCombinedHost();
    const runtime = await host.installation.runtime.getRuntime();
    const releases = host.installation.runtime.durableState.installedReleases;

    // 1. Install both Ed25519-signed releases into the same desktop runtime.
    expect(releases.install(PAYSTACK_SIGNED_PACKAGE).kind).toBe("installed");
    expect(releases.install(PAYPAL_SIGNED_PACKAGE).kind).toBe("installed");

    const psConn = await runtime.accountService.connect({
      providerId: PAYSTACK_PROVIDER,
      displayName: "Accra Guesthouse (Paystack GHS)",
      enabledOperations: ["payment_objects.read", "collections.create", "refunds.create"],
    });
    const ppConn = await runtime.accountService.connect({
      providerId: PAYPAL_PROVIDER,
      displayName: "Accra Guesthouse (PayPal USD)",
      enabledOperations: ["payment_objects.read", "collections.create", "collections.confirm", "refunds.create"],
    });
    expect(psConn.kind).toBe("connected");
    expect(ppConn.kind).toBe("connected");
    if (psConn.kind !== "connected" || ppConn.kind !== "connected") return;
    const paystackConnId = psConn.connection.connectionId;
    const paypalConnId = ppConn.connection.connectionId;

    // 2. Local guest leg — Paystack GHS 500.00 -> customer pays -> verify -> GHS 100.00 refund.
    const psCreateIntent = await host.client.compileIntent(
      {
        description: "Local guest GHS 500.00 deposit via Paystack",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: paystackConnId,
        operation: "collections.create",
        payerEmail: "guest@example.test",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psCreateIntent.kind).toBe("compiled");
    if (psCreateIntent.kind !== "compiled") return;

    const psAuth = await host.client.requestAuthorization(psCreateIntent.intentId, SESSION, OWNER_SCOPE);
    expect(psAuth.kind).toBe("proposal_issued");
    if (psAuth.kind !== "proposal_issued") return;
    host.decideProposal(psAuth.proposalId, "approve");
    const psCreated = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: psAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psCreated.kind).toBe("executed");
    if (psCreated.kind !== "executed") return;
    const psRef = psCreated.legs[0]!.providerRef!;
    expect(psRef).toMatch(/^psw-gh-/);

    host.paystack.completeCheckout(psRef);
    const psVerified = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: psAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psVerified.kind).toBe("executed");
    if (psVerified.kind === "executed") expect(psVerified.finalStatus.status).toBe("settled");

    const psRefIntent = await host.client.compileIntent(
      {
        description: `Refund GHS 100.00 from Paystack ${psRef}`,
        kind: "refund",
        amount: "100.00",
        currency: "GHS",
        senderConnectionId: paystackConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psRefIntent.kind).toBe("compiled");
    if (psRefIntent.kind !== "compiled") return;
    const psRefAuth = await host.client.requestAuthorization(psRefIntent.intentId, SESSION, OWNER_SCOPE, psRef);
    expect(psRefAuth.kind).toBe("proposal_issued");
    if (psRefAuth.kind !== "proposal_issued") return;
    host.decideProposal(psRefAuth.proposalId, "approve");
    const psRefunded = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: psRefAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psRefunded.kind).toBe("reconciled");
    if (psRefunded.kind === "reconciled") expect(psRefunded.finalStatus.status).toBe("settled");

    // 3. International guest leg — PayPal USD 40.00 -> buyer approve -> capture -> USD 8.00 refund.
    const ppCreateIntent = await host.client.compileIntent(
      {
        description: "International guest USD 40.00 deposit via PayPal",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: paypalConnId,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCreateIntent.kind).toBe("compiled");
    if (ppCreateIntent.kind !== "compiled") return;
    const ppAuth = await host.client.requestAuthorization(ppCreateIntent.intentId, SESSION, OWNER_SCOPE);
    expect(ppAuth.kind).toBe("proposal_issued");
    if (ppAuth.kind !== "proposal_issued") return;
    host.decideProposal(ppAuth.proposalId, "approve");
    const ppCreated = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: ppAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCreated.kind).toBe("executed");
    if (ppCreated.kind !== "executed") return;
    const ppOrderId = ppCreated.legs[0]!.providerRef!;
    expect(ppOrderId).toMatch(/^5O190127PP/);

    host.paypal.approveOrder(ppOrderId);
    const ppCapIntent = await host.client.compileIntent(
      {
        description: `Capture PayPal order ${ppOrderId}`,
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: paypalConnId,
        operation: "collections.confirm",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCapIntent.kind).toBe("compiled");
    if (ppCapIntent.kind !== "compiled") return;
    const ppCapAuth = await host.client.requestAuthorization(ppCapIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId);
    expect(ppCapAuth.kind).toBe("proposal_issued");
    if (ppCapAuth.kind !== "proposal_issued") return;
    host.decideProposal(ppCapAuth.proposalId, "approve");
    const ppCaptured = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: ppCapAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppCaptured.kind).toBe("reconciled");
    if (ppCaptured.kind === "reconciled") expect(ppCaptured.finalStatus.status).toBe("settled");

    const ppRefIntent = await host.client.compileIntent(
      {
        description: `Refund USD 8.00 from PayPal order ${ppOrderId}`,
        kind: "refund",
        amount: "8.00",
        currency: "USD",
        senderConnectionId: paypalConnId,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppRefIntent.kind).toBe("compiled");
    if (ppRefIntent.kind !== "compiled") return;
    const ppRefAuth = await host.client.requestAuthorization(ppRefIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId);
    expect(ppRefAuth.kind).toBe("proposal_issued");
    if (ppRefAuth.kind !== "proposal_issued") return;
    host.decideProposal(ppRefAuth.proposalId, "approve");
    const ppRefunded = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: ppRefAuth.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppRefunded.kind).toBe("reconciled");
    if (ppRefunded.kind === "reconciled") expect(ppRefunded.finalStatus.status).toBe("settled");

    // 4. Cross-provider isolation: a Paystack ref cannot be refunded on PayPal, nor vice versa.
    const crossPsOnPp = await host.client.requestAuthorization(ppRefIntent.intentId, SESSION, OWNER_SCOPE, psRef);
    expect(crossPsOnPp.kind).toBe("refused");
    if (crossPsOnPp.kind === "refused") expect(crossPsOnPp.refusal.code).toBe("refund_target_unknown");

    const crossPpOnPs = await host.client.requestAuthorization(psRefIntent.intentId, SESSION, OWNER_SCOPE, ppOrderId);
    expect(crossPpOnPs.kind).toBe("refused");
    if (crossPpOnPs.kind === "refused") expect(crossPpOnPs.refusal.code).toBe("refund_target_unknown");

    // 5. Independent pause blast-radius: pausing Paystack stops Paystack while PayPal stays active.
    expect(releases.pause(PAYSTACK_PROVIDER).kind).toBe("changed");
    const psReadsBefore = host.paystack.counts().reads;
    const psPausedLookup = await host.client.adapterLookup(
      { providerId: PAYSTACK_PROVIDER, paymentReference: psRef, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(psPausedLookup.kind).toBe("refused");
    expect(host.paystack.counts().reads).toBe(psReadsBefore);

    const ppStillLive = await host.client.adapterLookup(
      { providerId: PAYPAL_PROVIDER, paymentReference: ppOrderId, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(ppStillLive.kind).toBe("read");
    if (ppStillLive.kind === "read") {
      expect(ppStillLive.fields.status).toBe("settled");
      expect(ppStillLive.fields.amountMinor).toBe("4000");
      expect(ppStillLive.fields.currency).toBe("USD");
    }

    // Final exact provider counts: 1 create + 1 refund on Paystack; 1 create + 1 capture + 1 refund on PayPal.
    expect(host.paystack.counts().creates).toBe(1);
    expect(host.paystack.counts().refunds).toBe(1);
    expect(host.paypal.counts().creates).toBe(1);
    expect(host.paypal.counts().captures).toBe(1);
    expect(host.paypal.counts().refunds).toBe(1);
  }, 60_000);
});
