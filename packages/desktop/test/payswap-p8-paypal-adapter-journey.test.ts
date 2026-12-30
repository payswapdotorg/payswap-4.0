/**
 * PaySwap P8.4 — PayPal journey through the adapter creator:
 *   USD 40 collection → buyer approval → separate capture → USD 8 partial refund.
 *
 * Every step runs through the real adapter creator (draft → inspect → offline preview →
 * unsigned refusal → Ed25519-signed release install → separate account connect & consent →
 * production intent runtime, bridge, authorization cards, and host-driven continuation)
 * against a deterministic simulated PayPal sandbox transport (zero network, zero secrets).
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
  inspectProviderDraft,
  paypalSandboxDefinition,
  previewProviderDraft,
} from "@zcode/shared/payswap-provider-draft";
import { setDataBaseDir } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapProductionIntentResolvers,
  installDesktopPayswapConnections,
  type InstallDesktopPayswapConnectionsOptions,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
import { createPayswapControlledPayPal } from "../../services/test/helpers/payswapControlledPayPal.js";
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

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w-paypal";
const NOW_ISO = "2026-12-30T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const PROVIDER = "paypal-sandbox.paypal";
const SERVICE = "PayPal Sandbox";
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-paypal" };
const SESSION = "sess-paypal";
const CONNECTION_ID = "conn-paypal-sandbox";

const signer = createPayswapReleaseFixture();
const PAYPAL_BINDING = utf8(JSON.stringify({ schemaVersion: 1, providerId: PROVIDER }));
const PAYPAL_DEFINITION_BYTES = encodeProviderDraft(paypalSandboxDefinition());
const PAYPAL_SIGNED_PACKAGE = signer.bundle({
  definition: PAYPAL_DEFINITION_BYTES,
  binding: PAYPAL_BINDING,
  policyOverrides: {
    providerId: PROVIDER,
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

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(PAYPAL_BINDING),
    service: SERVICE,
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

async function assemblePayPalHost() {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p84-paypal-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);

  const paypal = createPayswapControlledPayPal({ service: SERVICE, now: () => NOW_ISO });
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
      mintConnectionId: () => CONNECTION_ID,
      now: () => NOW_ISO,
    },
    intentRuntimeOptions: {
      now: () => NOW_ISO,
      idMinter: () => `77777884-7777-7e70-9abc-00000000${String(++seq).padStart(4, "0")}`,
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
      resolveTransaction: async (input) => paypal.resolveTransaction(input),
    },
    requestAuthorizationIssuer: { issueProposal: approval.issueProposal },
    resolveCardTarget: () => 1,
    decisionWaitMs: 250,
    adapterCatalogue: {
      trustAnchors: [signer.anchor],
      bindings: CATALOGUE,
      transports: [paypal.readTransport],
      writeTransports: [...paypal.writeTransports],
      services: [paypal.accounts],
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
      payload: {
        proposalId,
        challengeId: proposal.challengeId,
        challengeSecret,
        decision,
      },
    });
    expect(resolution.status, JSON.stringify(resolution)).toBe(decision === "approve" ? "approved" : "denied");
    return resolution;
  }

  return { dir, installation, client, paypal, approval, decideProposal };
}

describe("PayPal journey through the adapter creator (P8.4)", () => {
  it("runs USD 40 collection -> buyer approval -> separate capture -> USD 8 partial refund, with declines, replays, and removal safety",
    () => runJourney("normal"), 60_000);
  it("refuses a USD 39 authorization for an approved USD 40 order before a card or capture",
    () => runJourney("different-amount"), 60_000);
  it("refuses to present a completed refund as the original payment for a new refund",
    () => runJourney("refund-as-original"), 60_000);

  async function runJourney(scenario: "normal" | "different-amount" | "refund-as-original") {
    // 1. Authoring in the adapter creator: inspect + offline synthetic preview of all 4 operations.
    const draftCheck = inspectProviderDraft(PAYPAL_DEFINITION_BYTES);
    expect(draftCheck.kind).toBe("ready");
    if (draftCheck.kind !== "ready") return;
    const preview = previewProviderDraft(draftCheck);
    expect(preview.kind).toBe("preview");
    if (preview.kind !== "preview") return;
    expect(preview.examples.map((e) => e.operation)).toEqual([
      "payment_objects.read",
      "collections.create",
      "collections.confirm",
      "refunds.create",
    ]);
    // Checkout URL is withheld in the offline preview.
    expect(preview.examples[1]?.outputs.checkoutActionUrl).toBeNull();

    const host = await assemblePayPalHost();
    const runtime = await host.installation.runtime.getRuntime();

    // 2. Unsigned draft is refused by the installer; signed release installs cleanly.
    const releases = host.installation.runtime.durableState.installedReleases;
    const unsignedInstall = releases.install(PAYPAL_DEFINITION_BYTES);
    expect(unsignedInstall.kind).toBe("refused");

    const installed = releases.install(PAYPAL_SIGNED_PACKAGE);
    expect(installed.kind).toBe("installed");

    // 3. Connect test account & separately consent to all 4 operations.
    const connected = await runtime.accountService.connect({
      providerId: PROVIDER,
      displayName: "PayPal Sandbox Store",
      enabledOperations: ["payment_objects.read", "collections.create", "collections.confirm", "refunds.create"],
    });
    expect(connected.kind).toBe("connected");
    if (connected.kind !== "connected") return;
    expect(connected.connection.connectionId).toBe(CONNECTION_ID);

    // 4. Seller lookup read on unknown reference -> honest no-record.
    const missing = await host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference: "ORDER-NONE", profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(missing.kind).toBe("read");
    if (missing.kind === "read") expect(missing.fields.status).toBe("no-record");

    // 5. USD 40.00 collection: decline -> zero writes; approve once -> 1 PayPal order (pending).
    const c1 = await host.client.compileIntent(
      {
        description: "Collect USD 40.00 in PayPal for order PP-40",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "collections.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(c1.kind).toBe("compiled");
    if (c1.kind !== "compiled") return;

    const authDeny = await host.client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authDeny.kind).toBe("proposal_issued");
    if (authDeny.kind !== "proposal_issued") return;
    host.decideProposal(authDeny.proposalId, "deny");
    const deniedWrite = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authDeny.proposalId }, SESSION, OWNER_SCOPE);
    expect(deniedWrite.kind).toBe("refused");
    if (deniedWrite.kind === "refused") expect(deniedWrite.refusal.code).toBe("approval_denied");
    expect(host.paypal.counts().creates).toBe(0);

    const authCreate = await host.client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authCreate.kind).toBe("proposal_issued");
    if (authCreate.kind !== "proposal_issued") return;
    const createProposal = host.approval.proposals().find((p) => p.proposalId === authCreate.proposalId);
    expect(createProposal?.tuple.release?.providerId).toBe(PROVIDER);

    host.decideProposal(authCreate.proposalId, "approve");
    const created = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId }, SESSION, OWNER_SCOPE);
    expect(created.kind).toBe("executed");
    if (created.kind !== "executed") return;
    expect(created.finalStatus.status).toBe("pending_at_provider");
    const orderId = created.legs[0]?.providerRef;
    expect(orderId).toMatch(/^5O190127PP/);
    expect(host.paypal.counts().creates).toBe(1);

    // 6. Buyer approval gate: capture BEFORE buyer approves refuses cleanly (nothing settled).
    const capPre = await host.client.compileIntent(
      {
        description: "Capture PayPal order before buyer approval",
        kind: "collect",
        amount: "40.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "collections.confirm",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(capPre.kind).toBe("compiled");
    if (capPre.kind !== "compiled") return;

    // Unknown order reference refuses capture_target_unknown without issuing a card.
    const badCap = await host.client.requestAuthorization(capPre.intentId, SESSION, OWNER_SCOPE, "5O-UNKNOWN");
    expect(badCap.kind).toBe("refused");
    if (badCap.kind === "refused") expect(badCap.refusal.code).toBe("capture_target_unknown");

    const authCapPre = await host.client.requestAuthorization(capPre.intentId, SESSION, OWNER_SCOPE, orderId!);
    expect(authCapPre.kind).toBe("proposal_issued");
    if (authCapPre.kind !== "proposal_issued") return;
    host.decideProposal(authCapPre.proposalId, "approve");
    const preCapResult = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authCapPre.proposalId }, SESSION, OWNER_SCOPE);
    expect(preCapResult.kind).toBe("halted");
    expect(host.paypal.counts().captures).toBe(0);
    expect(host.paypal.getOrder(orderId!)?.captured).toBe(false);

    // 7. Buyer approves order in PayPal Checkout -> separate capture (USD 40.00) succeeds & settles!
    host.paypal.approveOrder(orderId!);

    const capIntent = await host.client.compileIntent(
      {
        description: `Capture approved PayPal order ${orderId}`,
        kind: "collect",
        amount: scenario === "different-amount" ? "39.00" : "40.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "collections.confirm",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(capIntent.kind).toBe("compiled");
    if (capIntent.kind !== "compiled") return;

    const beforeCaptureCards = host.approval.proposals().length;
    const authCap = await host.client.requestAuthorization(capIntent.intentId, SESSION, OWNER_SCOPE, orderId!);
    if (scenario === "different-amount") {
      expect(host.paypal.getOrder(orderId!)?.amountMinor).toBe("4000");
      expect(host.paypal.counts().captures).toBe(0);
      expect(authCap).toMatchObject({ kind: "refused", refusal: { code: "capture_target_unknown" } });
      expect(host.approval.proposals()).toHaveLength(beforeCaptureCards);
      return;
    }
    expect(authCap.kind).toBe("proposal_issued");
    if (authCap.kind !== "proposal_issued") return;
    const capProposal = host.approval.proposals().find((p) => p.proposalId === authCap.proposalId);
    expect(capProposal?.tuple.target).toEqual({ canonicalKind: "collection", providerObjectId: orderId });
    expect(capProposal?.presentation?.action).toBe("capture");
    expect(capProposal?.presentation?.original).toBe(orderId);

    host.decideProposal(authCap.proposalId, "approve");
    const captured = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authCap.proposalId }, SESSION, OWNER_SCOPE);
    expect(captured.kind).toBe("reconciled");
    if (captured.kind !== "reconciled") return;
    expect(captured.finalStatus.status).toBe("settled");
    expect(host.paypal.counts().captures).toBe(1);
    expect(host.paypal.getOrder(orderId!)?.captured).toBe(true);

    // Replay of the approved capture answers from the ledger with zero second capture.
    const capturedReplay = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authCap.proposalId }, SESSION, OWNER_SCOPE);
    expect(capturedReplay.kind).toBe("executed");
    if (capturedReplay.kind === "executed") expect(capturedReplay.finalStatus.status).toBe("settled");
    expect(host.paypal.counts().captures).toBe(1);

    // 8. USD 8.00 partial refund bound to the settled original (reusing M3 refund target binding).
    const refIntent = await host.client.compileIntent(
      {
        description: `Refund USD 8.00 from PayPal order ${orderId}`,
        kind: "refund",
        amount: "8.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refIntent.kind).toBe("compiled");
    if (refIntent.kind !== "compiled") return;

    // Decline refund -> zero refunds dispatched.
    const authRefDeny = await host.client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, orderId!);
    expect(authRefDeny.kind).toBe("proposal_issued");
    if (authRefDeny.kind !== "proposal_issued") return;
    host.decideProposal(authRefDeny.proposalId, "deny");
    const deniedRef = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authRefDeny.proposalId }, SESSION, OWNER_SCOPE);
    expect(deniedRef.kind).toBe("refused");
    expect(host.paypal.counts().refunds).toBe(0);

    // Approve refund -> exactly one USD 8.00 refund settled, USD 32.00 remaining.
    const authRef = await host.client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, orderId!);
    expect(authRef.kind).toBe("proposal_issued");
    if (authRef.kind !== "proposal_issued") return;
    const refProposal = host.approval.proposals().find((p) => p.proposalId === authRef.proposalId);
    expect(refProposal?.tuple.target).toEqual({ canonicalKind: "collection", providerObjectId: orderId });
    expect(refProposal?.presentation?.original).toBe(orderId);
    expect(refProposal?.presentation?.original).toBe(orderId);

    host.decideProposal(authRef.proposalId, "approve");
    const refunded = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authRef.proposalId }, SESSION, OWNER_SCOPE);
    expect(refunded.kind).toBe("reconciled");
    if (refunded.kind !== "reconciled") return;
    expect(refunded.finalStatus.status).toBe("settled");
    expect(host.paypal.counts().refunds).toBe(1);
    expect(host.paypal.getOrder(orderId!)?.refundedMinor).toBe(800n);

    // Ledger replay of refund -> zero second dispatch.
    const refundReplay = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authRef.proposalId }, SESSION, OWNER_SCOPE);
    expect(refundReplay.kind).toBe("executed");
    if (refundReplay.kind === "executed") expect(refundReplay.finalStatus.status).toBe("settled");
    expect(host.paypal.counts().refunds).toBe(1);

    if (scenario === "refund-as-original") {
      const refundId = refunded.legs[0]?.providerRef;
      expect(refundId).toBeTruthy();
      expect(host.paypal.getRefund(refundId!)).toBeTruthy();
      const extra = await host.client.compileIntent({
        description: "Check the original receipt for a USD 1 refund",
        kind: "refund",
        amount: "1.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      }, SESSION, OWNER_SCOPE);
      expect(extra.kind).toBe("compiled");
      if (extra.kind !== "compiled") return;
      const cardCount = host.approval.proposals().length;
      const verdict = await host.client.requestAuthorization(extra.intentId, SESSION, OWNER_SCOPE, refundId!);
      expect(host.paypal.counts().refunds).toBe(1);
      expect(verdict).toMatchObject({ kind: "refused", refusal: { code: "refund_target_unknown" } });
      expect(host.approval.proposals()).toHaveLength(cardCount);
      return;
    }

    // 9. Provider's-own-book remaining-refundable boundary: USD 33.00 refuses refund_exceeds_remaining.
    const overRefIntent = await host.client.compileIntent(
      {
        description: `Refund USD 33.00 from PayPal order ${orderId}`,
        kind: "refund",
        amount: "33.00",
        currency: "USD",
        senderConnectionId: CONNECTION_ID,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(overRefIntent.kind).toBe("compiled");
    if (overRefIntent.kind !== "compiled") return;
    const authOver = await host.client.requestAuthorization(overRefIntent.intentId, SESSION, OWNER_SCOPE, orderId!);
    expect(authOver.kind).toBe("proposal_issued");
    if (authOver.kind !== "proposal_issued") return;
    host.decideProposal(authOver.proposalId, "approve");
    const overResult = await host.client.submitProviderWrite({ contractVersion: "6.0.0" as const, proposalId: authOver.proposalId }, SESSION, OWNER_SCOPE);
    expect(overResult.kind).toBe("refused");
    if (overResult.kind === "refused") expect(overResult.refusal.code).toBe("refund_exceeds_remaining");
    expect(host.paypal.counts().refunds).toBe(1);

    // 10. Pause the installed PayPal adapter -> new requests stop immediately with zero transport calls.
    const paused = releases.pause(PROVIDER);
    expect(paused.kind).toBe("changed");
    const readsBefore = host.paypal.counts().reads;
    const afterPause = await host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference: orderId!, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(afterPause.kind).toBe("refused");
    expect(host.paypal.counts().reads).toBe(readsBefore);
  }
});
