/**
 * PaySwap P8.4 — Paystack journey through the adapter creator:
 *   GHS 500 hosted collection → verify (via payment-lookup-v1 read-back) → GHS 100 partial refund.
 *
 * Paystack has no server-side capture step: completion happens on hosted checkout and is
 * confirmed via authoritative read-back (`payment-lookup-v1`). Every step runs through the
 * real adapter creator, Ed25519-signed installer, production intent runtime, bridge,
 * authorization cards, and host-driven continuation against a deterministic simulated
 * Paystack sandbox transport (zero network, zero secrets).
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
  paystackSandboxDefinition,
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

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w-paystack";
const NOW_ISO = "2026-12-30T13:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const PROVIDER = "paystack-sandbox.paystack";
const SERVICE = "Paystack Sandbox";
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-paystack" };
const SESSION = "sess-paystack";
const CONNECTION_ID = "conn-paystack-sandbox";

const signer = createPayswapReleaseFixture();
const PAYSTACK_BINDING = utf8(JSON.stringify({ schemaVersion: 1, providerId: PROVIDER }));
const PAYSTACK_DEFINITION_BYTES = encodeProviderDraft(paystackSandboxDefinition());
const PAYSTACK_SIGNED_PACKAGE = signer.bundle({
  definition: PAYSTACK_DEFINITION_BYTES,
  binding: PAYSTACK_BINDING,
  policyOverrides: {
    providerId: PROVIDER,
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

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(PAYSTACK_BINDING),
    service: SERVICE,
    destinations: ["Controlled Paystack sandbox ledger"],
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

async function assemblePaystackHost() {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p84-paystack-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);

  const paystack = createPayswapControlledPaystack({ service: SERVICE, now: () => NOW_ISO });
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
      idMinter: () => `77777885-7777-7e70-9abc-00000000${String(++seq).padStart(4, "0")}`,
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
      resolveTransaction: async (input) => paystack.resolveTransaction(input),
    },
    requestAuthorizationIssuer: { issueProposal: approval.issueProposal },
    resolveCardTarget: () => 1,
    decisionWaitMs: 250,
    adapterCatalogue: {
      trustAnchors: [signer.anchor],
      bindings: CATALOGUE,
      transports: [paystack.readTransport],
      writeTransports: [...paystack.writeTransports],
      services: [paystack.accounts],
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

  return { dir, installation, client, paystack, approval, decideProposal };
}

describe("Paystack journey through the adapter creator (P8.4)", () => {
  it("runs GHS 500 collection -> verify via payment-lookup-v1 -> GHS 100 partial refund, with declines, replays, over-refund refusal, and pause safety", async () => {
    // 1. Authoring in the adapter creator: inspect + offline synthetic preview of all 3 operations.
    const draftCheck = inspectProviderDraft(PAYSTACK_DEFINITION_BYTES);
    expect(draftCheck.kind).toBe("ready");
    if (draftCheck.kind !== "ready") return;
    const preview = previewProviderDraft(draftCheck);
    expect(preview.kind).toBe("preview");
    if (preview.kind !== "preview") return;
    expect(preview.examples.map((e) => e.operation)).toEqual([
      "payment_objects.read",
      "collections.create",
      "refunds.create",
    ]);
    // Checkout URL is withheld in the offline preview.
    expect(preview.examples[1]?.outputs.checkoutActionUrl).toBeNull();

    const host = await assemblePaystackHost();
    const runtime = await host.installation.runtime.getRuntime();
    const releases = host.installation.runtime.durableState.installedReleases;

    // 2. Unsigned draft is refused; Ed25519-signed release installs cleanly.
    expect(releases.install(PAYSTACK_DEFINITION_BYTES).kind).toBe("refused");
    expect(releases.install(PAYSTACK_SIGNED_PACKAGE).kind).toBe("installed");

    // 3. Separate account connect & 3-operation consent.
    const connected = await runtime.accountService.connect({
      providerId: PROVIDER,
      displayName: "Accra Guest House",
      enabledOperations: ["payment_objects.read", "collections.create", "refunds.create"],
    });
    expect(connected.kind).toBe("connected");
    if (connected.kind !== "connected") return;
    expect(connected.connection.connectionId).toBe(CONNECTION_ID);

    // 4. Business lookup read on unknown reference -> honest no-record.
    const missing = await host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference: "psw-gh-missing", profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(missing.kind).toBe("read");
    if (missing.kind === "read") expect(missing.fields.status).toBe("no-record");

    // 5. GHS 500.00 hosted collection: decline -> zero writes; approve once -> 1 checkout initialized (pending).
    const c1 = await host.client.compileIntent(
      {
        description: "Collect GHS 500.00 in Paystack for booking PS-500",
        kind: "collect",
        amount: "500.00",
        currency: "GHS",
        senderConnectionId: CONNECTION_ID,
        operation: "collections.create",
        payerEmail: "guest@example.test",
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
    const deniedWrite = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authDeny.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(deniedWrite.kind).toBe("refused");
    if (deniedWrite.kind === "refused") expect(deniedWrite.refusal.code).toBe("approval_denied");
    expect(host.paystack.counts().creates).toBe(0);

    const authCreate = await host.client.requestAuthorization(c1.intentId, SESSION, OWNER_SCOPE);
    expect(authCreate.kind).toBe("proposal_issued");
    if (authCreate.kind !== "proposal_issued") return;
    const createProposal = host.approval.proposals().find((p) => p.proposalId === authCreate.proposalId);
    expect(createProposal?.tuple.release?.providerId).toBe(PROVIDER);

    host.decideProposal(authCreate.proposalId, "approve");
    const created = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(created.kind).toBe("executed");
    if (created.kind !== "executed") return;
    expect(created.finalStatus.status).toBe("pending_at_provider");
    const txRef = created.legs[0]?.providerRef;
    expect(txRef).toMatch(/^psw-gh-/);
    expect(host.paystack.counts().creates).toBe(1);

    // 6. Unsettled refund gate: before verification settles the ledger, refund refuses refund_target_unknown.
    const refIntent = await host.client.compileIntent(
      {
        description: `Refund GHS 100.00 from Paystack transaction ${txRef}`,
        kind: "refund",
        amount: "100.00",
        currency: "GHS",
        senderConnectionId: CONNECTION_ID,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refIntent.kind).toBe("compiled");
    if (refIntent.kind !== "compiled") return;

    const preVerifyRef = await host.client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, txRef!);
    expect(preVerifyRef.kind).toBe("refused");
    if (preVerifyRef.kind === "refused") expect(preVerifyRef.refusal.code).toBe("refund_target_unknown");

    // 7. Customer pays on Paystack hosted checkout -> verify via payment-lookup-v1 settles the ledger without a second write.
    host.paystack.completeCheckout(txRef!);

    const verifiedLookup = await host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference: txRef!, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(verifiedLookup.kind).toBe("read");
    if (verifiedLookup.kind === "read") {
      expect(verifiedLookup.fields.status).toBe("settled");
      expect(verifiedLookup.fields.amountMinor).toBe("50000");
      expect(verifiedLookup.fields.currency).toBe("GHS");
    }

    // Re-asking the approved collection reconciles via read-back (payment-lookup-v1) -> settled, zero second initialize.
    const verified = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(verified.kind).toBe("executed");
    if (verified.kind === "executed") expect(verified.finalStatus.status).toBe("settled");
    expect(host.paystack.counts().creates).toBe(1);

    // Replay after settlement answers from ledger with zero second initialize.
    const createReplay = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authCreate.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(createReplay.kind).toBe("executed");
    if (createReplay.kind === "executed") expect(createReplay.finalStatus.status).toBe("settled");
    expect(host.paystack.counts().creates).toBe(1);

    // 8. GHS 100.00 partial refund bound to the verified settled transaction (reusing M3 + payment-refund-v1).
    const authRefDeny = await host.client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, txRef!);
    expect(authRefDeny.kind).toBe("proposal_issued");
    if (authRefDeny.kind !== "proposal_issued") return;
    host.decideProposal(authRefDeny.proposalId, "deny");
    const deniedRef = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authRefDeny.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(deniedRef.kind).toBe("refused");
    if (deniedRef.kind === "refused") expect(deniedRef.refusal.code).toBe("approval_denied");
    expect(host.paystack.counts().refunds).toBe(0);

    const authRef = await host.client.requestAuthorization(refIntent.intentId, SESSION, OWNER_SCOPE, txRef!);
    expect(authRef.kind).toBe("proposal_issued");
    if (authRef.kind !== "proposal_issued") return;
    const refProposal = host.approval.proposals().find((p) => p.proposalId === authRef.proposalId);
    expect(refProposal?.tuple.target).toEqual({ canonicalKind: "collection", providerObjectId: txRef });
    expect(refProposal?.presentation?.original).toBe(txRef);

    host.decideProposal(authRef.proposalId, "approve");
    const refunded = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authRef.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refunded.kind).toBe("reconciled");
    if (refunded.kind === "reconciled") expect(refunded.finalStatus.status).toBe("settled");
    expect(host.paystack.counts().refunds).toBe(1);
    expect(host.paystack.getTransaction(txRef!)?.refundedMinor).toBe(10000n);

    // Replay of the approved refund answers from the ledger with zero second dispatch.
    const refundReplay = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authRef.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(refundReplay.kind).toBe("executed");
    if (refundReplay.kind === "executed") expect(refundReplay.finalStatus.status).toBe("settled");
    expect(host.paystack.counts().refunds).toBe(1);

    // 9. Over-refund boundary: GHS 401.00 refuses refund_exceeds_remaining with zero extra dispatch.
    const overRefIntent = await host.client.compileIntent(
      {
        description: `Refund GHS 401.00 from Paystack transaction ${txRef}`,
        kind: "refund",
        amount: "401.00",
        currency: "GHS",
        senderConnectionId: CONNECTION_ID,
        operation: "refunds.create",
        purpose: { code: "business_payment" },
      },
      SESSION,
      OWNER_SCOPE,
    );
    expect(overRefIntent.kind).toBe("compiled");
    if (overRefIntent.kind !== "compiled") return;
    const authOver = await host.client.requestAuthorization(overRefIntent.intentId, SESSION, OWNER_SCOPE, txRef!);
    expect(authOver.kind).toBe("proposal_issued");
    if (authOver.kind !== "proposal_issued") return;
    host.decideProposal(authOver.proposalId, "approve");
    const overResult = await host.client.submitProviderWrite(
      { contractVersion: "6.0.0" as const, proposalId: authOver.proposalId },
      SESSION,
      OWNER_SCOPE,
    );
    expect(overResult.kind).toBe("refused");
    if (overResult.kind === "refused") expect(overResult.refusal.code).toBe("refund_exceeds_remaining");
    expect(host.paystack.counts().refunds).toBe(1);

    // 10. Pause the installed Paystack adapter -> new requests stop immediately with zero transport calls.
    const paused = releases.pause(PROVIDER);
    expect(paused.kind).toBe("changed");
    const readsBefore = host.paystack.counts().reads;
    const afterPause = await host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference: txRef!, profile: "payment-lookup-v1" },
      SESSION,
      OWNER_SCOPE,
    );
    expect(afterPause.kind).toBe("refused");
    expect(host.paystack.counts().reads).toBe(readsBefore);
  }, 60_000);
});
