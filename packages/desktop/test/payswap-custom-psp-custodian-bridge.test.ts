/**
 * Desktop custodian bridge tests for custom-PSP operations:
 * - checkout NEVER retries on non-zero exit / lost reply (zero duplicate POSTs)
 * - proof/read encode 8-field base64 stdin and decode base64 response payload
 * - newline injection in any field is rejected before spawning helper
 * - malformed / incomplete replies fail closed without leaking secrets
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPayswapAccountRuntime, createPayswapDurableStateProduction, setDataBaseDir } from "@zcode/services/node";
import { createPayswapDesktopConnectionHost, deriveCustomPspSandboxPrefix } from "@zcode/shared/payswap";
import { createPayswapReleaseFixture, RELEASE_FIXTURE_EXPIRES_AT } from "../../services/test/helpers/payswapReleaseFixture.js";
import { customPspDefinition, customPspSeed, encodeProviderDraft } from "@zcode/shared/payswap-provider-draft";
import { provisionDesktopCustodianBridge } from "../src/main/payswap/custodianClient.js";

const createdDirs: string[] = [];

afterAll(async () => {
  for (const dir of createdDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

let dataDir: string;
let endpointFile: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "payswap-custom-psp-bridge-"));
  createdDirs.push(dataDir);
  setDataBaseDir(dataDir);
  endpointFile = join(dataDir, "custodian-endpoint.json");
  await writeFile(
    endpointFile,
    JSON.stringify({ pipe: "payswap-custom-psp-test", token: "t".repeat(64) }),
    "utf8",
  );
});

describe("provisionDesktopCustodianBridge().customPsp", () => {
  const policyDigest = "a".repeat(64);
  const bindingDigest = "b".repeat(64);

  it.each(["read","checkout"] as const)("continues a verified key-only account through %s with no historical reference", async op => {
    const merchant = "fp_" + "a".repeat(32);
    const prov = provisionDesktopCustodianBridge({
      endpointFile, helperPath:process.execPath,
      runClient: (_helper,args) => ({exitCode:0,stderr:"",stdout:JSON.stringify(args.includes("--custodian-register")
        ? {v:1,ok:true} : {v:1,status:200,merchant,country:"GH",proofReference:"",payload:Buffer.from("{}").toString("base64")})}),
    });
    if (prov.state !== "active") throw new Error("missing bridge");
    const base = {policyDigest,bindingDigest,merchant,reference:"ps_" + "2".repeat(32)};
    expect(await prov.bridge.customPsp!(op==="read" ? {...base,op} : {...base,op,currency:"GHS",amountMinor:"100"}))
      .toMatchObject({status:200,merchant,proofReference:""});
  });

  it("accepts only a digest for a missing transaction and only on a lookup", async () => {
    const merchant = "fp_" + "a".repeat(32);
    const digest = "1".repeat(64);
    const reply = { v:1,status:400,country:"GH",merchant,proofReference:"",missingMessageDigest:digest };
    const prov = provisionDesktopCustodianBridge({
      endpointFile,helperPath:process.execPath,
      runClient: (_helper,args) => ({exitCode:0,stderr:"",stdout:JSON.stringify(args.includes("--custodian-register")
        ? {v:1,ok:true} : reply)}),
    });
    if (prov.state !== "active") throw new Error("missing bridge");
    const request = {policyDigest,bindingDigest,merchant,reference:"ps_" + "2".repeat(32)};
    const call = prov.bridge.customPsp!;
    expect(await call({...request,op:"read"})).toMatchObject({status:400,body:"",missingMessageDigest:digest});
    await expect(call({...request,op:"checkout",currency:"GHS",amountMinor:"100"})).rejects.toThrow();
    await expect(call({policyDigest,bindingDigest,op:"proof"})).rejects.toThrow();
    reply.missingMessageDigest = "bad";
    await expect(call({...request,op:"read"})).rejects.toThrow();
  });

  it("never retries checkout when helper exits non-zero (lost reply safety)", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args, opts) => {
        calls.push({ args, stdin: opts?.stdin });
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return { exitCode: 70, stdout: "", stderr: "pipe broken" };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    await expect(
      prov.bridge.customPsp({
        policyDigest,
        bindingDigest,
        op: "checkout",
        reference: "ps_" + "1".repeat(32),
        merchant: "merch_1",
        amountMinor: "5000",
        currency: "GHS",
        email: "payer@example.com",
      }),
    ).rejects.toThrow("Sandbox account unavailable");

    const customPspCalls = calls.filter((c) => c.args.includes("--custodian-custom-psp"));
    expect(customPspCalls).toHaveLength(1);
    const decoded = Buffer.from(customPspCalls[0]!.stdin!, "base64").toString("utf8").split("\n");
    expect(decoded).toEqual([
      policyDigest,
      bindingDigest,
      "checkout",
      "ps_" + "1".repeat(32),
      "merch_1",
      "5000",
      "GHS",
      "payer@example.com",
    ]);
  });

  it("decodes proof and read responses and rejects newline injection before spawning helper", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const payload = JSON.stringify({ data: { status: "success", amount: 100 } });
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args, opts) => {
        calls.push({ args, stdin: opts?.stdin });
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            v: 1,
            status: 200,
            merchant: "merch_1",
            country: "GH",
            proofReference: "REF-1",
            fingerprint: "fp_" + "a".repeat(32),
            payload: Buffer.from(payload, "utf8").toString("base64"),
          }),
          stderr: "",
        };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    const reply = await prov.bridge.customPsp({
      policyDigest,
      bindingDigest,
      op: "proof",
    });
    expect(reply).toEqual({
      status: 200,
      merchant: "merch_1",
      proofReference: "REF-1",
      fingerprint: "fp_" + "a".repeat(32),
      country: "GH",
      body: payload,
    });

    const beforeCount = calls.length;
    await expect(
      prov.bridge.customPsp({
        policyDigest,
        bindingDigest,
        op: "read",
        reference: "bad\nref",
        merchant: "merch_1",
      }),
    ).rejects.toThrow("Invalid PSP request");
    expect(calls.length).toBe(beforeCount);
  });

  it("accepts an unpinned merchant only on initial proof and refuses it for reads", async () => {
    const payload = JSON.stringify({ data: { domain: "test", reference: "REF-1" } });
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args) => ({
        exitCode: 0,
        stdout: JSON.stringify(args.includes("--custodian-register")
          ? { v: 1, ok: true }
          : { v: 1, status: 200, merchant: "", country: "GH", proofReference: "REF-1",
              payload: Buffer.from(payload, "utf8").toString("base64") }),
        stderr: "",
      }),
    });
    if (prov.state !== "active") throw new Error("bridge inactive");
    await expect(prov.bridge.customPsp({ policyDigest, bindingDigest, op: "proof" }))
      .resolves.toMatchObject({ merchant: "", proofReference: "REF-1", body: payload });
    await expect(prov.bridge.customPsp({ policyDigest, bindingDigest, op: "read", reference: "REF-1", merchant: "test" }))
      .rejects.toThrow("Reviewed sandbox profile unavailable");
  });

  it("fails closed when custodian returns status 0 or missing fields", async () => {
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args) => {
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ v: 1, status: 0 }), stderr: "" };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    await expect(
      prov.bridge.customPsp({ policyDigest, bindingDigest, op: "proof" }),
    ).rejects.toThrow("Reviewed sandbox profile unavailable");
  });
});

describe("customPspCredentials IPC & sandbox prefix rules", () => {
  const frameUrl = "http://localhost:5173/index.html";
  const makeIpcEvent = () => {
    const frame = { url: frameUrl };
    return { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  };

  it("forwards customPspCredentials for extension providers and refuses built-in or mixed requests", async () => {
    const received: unknown[] = [];
    const host = createPayswapDesktopConnectionHost({
      getMainWindowFrameUrl: () => frameUrl,
      getAccountService: async () => ({
        connect: async (input) => {
          received.push(input);
          return { kind: "refused", refusal: { code: "read_back_unavailable", message: "test" } };
        },
        revoke: async () => ({ kind: "refused", refusal: { code: "unknown_connection", message: "test" } }),
        refreshEvidence: async () => ({ kind: "refused", refusal: { code: "unknown_connection", message: "test" } }),
        listConnections: async () => [],
        consent: async () => ({ kind: "refused", refusal: { code: "unknown_connection", message: "test" } }),
      }),
    });

    const okRes = await host.handleConnectionRequest({
      ipcEvent: makeIpcEvent() as never,
      payload: {
        op: "connect",
        providerId: "paybridge.paystack-custom",
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: {
          secret: "sk_test_1234567890abcdef",
          merchant: "test",
          knownReference: "399n9atbb8",
        },
      },
    });
    expect(okRes.ok).toBe(true);
    expect(received).toHaveLength(1);
    const automatic = await host.handleConnectionRequest({
      ipcEvent: makeIpcEvent() as never,
      payload: {
        op: "connect",
        providerId: "paybridge.paystack-custom",
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890abcdef", knownReference: "399n9atbb8" },
      },
    });
    expect(automatic.ok).toBe(true);
    expect(received).toHaveLength(2);
    received.pop();
    expect((received[0] as { customPspCredentials?: { merchant: string } }).customPspCredentials?.merchant).toBe("test");

    const builtInBad = await host.handleConnectionRequest({
      ipcEvent: makeIpcEvent() as never,
      payload: {
        op: "connect",
        providerId: "stripe",
        operatorSecret: "sk_test_1234567890abcdef",
        customPspCredentials: {
          secret: "sk_test_1234567890abcdef",
          merchant: "test",
          knownReference: "399n9atbb8",
        },
      },
    });
    expect(builtInBad).toMatchObject({ ok: false, code: "malformed_request" });
  });

  it("deriveCustomPspSandboxPrefix accepts sandbox keys and refuses live keys", () => {
    expect(deriveCustomPspSandboxPrefix("sk_test_1234567890abcdef", "https://api.paystack.co")).toBe("sk_test_");
    expect(deriveCustomPspSandboxPrefix("FLWSECK_TEST-1234567890", "https://api.flutterwave.com")).toBe("FLWSECK_TEST-");
    expect(deriveCustomPspSandboxPrefix("sk_live_1234567890abcdef", "https://api.paystack.co")).toBeNull();
    expect(deriveCustomPspSandboxPrefix("FLWSECK-1234567890abcdef", "https://api.flutterwave.com")).toBeNull();
    expect(deriveCustomPspSandboxPrefix("plain_key_1234567890", "https://api.paystack.co")).toBeNull();
    expect(deriveCustomPspSandboxPrefix("plain_key_1234567890", "https://sandbox.river.example")).toBe("plain_ke");
  });
});


describe("custom PSP in-app provisioning end-to-end & restart persistence", () => {
  it("refuses live keys, pins the Paystack credential rather than test mode, and keeps the account across restart", async ({ onTestFinished }) => {
    const fingerprint = "fp_" + "f".repeat(32);
    const storeDir = await mkdtemp(join(tmpdir(), "payswap-custom-psp-persist-"));
    createdDirs.push(storeDir);
    const signer = createPayswapReleaseFixture();
    const mapping = {
      ...customPspSeed("https://paystack.com/docs/api/transaction/"),
      writeEmail:"email",
      providerId: "paybridge.paystack-custom",
      version: "1.0.0",
      apiOrigin: "https://api.paystack.co",
      checkoutOrigin: "https://checkout.paystack.com",
      lookupPath: "/transaction/verify/{reference}",
      checkoutPath: "/transaction/initialize",
      readReference: "data.reference",
      readMerchant: "data.domain",
      readAmount: "data.amount",
      readCurrency: "data.currency",
      readStatus: "data.status",
      paid: "success",
      unit: "minor" as const,
      currency: "GHS",
      region: "GH",
      writeRedirect: "",
      redirectUrl: "",
      link: "data.authorization_url",
    };
    const def = customPspDefinition(mapping);
    const signedPkg = signer.bundle({
      definition: encodeProviderDraft(def),
      binding: new TextEncoder().encode(JSON.stringify(mapping)),
      policyOverrides: {
        providerId: def.providerId,
        publisher: def.publisher,
        version: def.version,
        mode: "sandbox",
        revision: 1,
        issuedAt: "2026-12-30T00:00:00.000Z",
        expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
        regions: ["GH"],
        limits: { maxAmountMinor: "10000" },
        scopes: ["payments.read", "checkouts.create"],
        operations: [
          { operation: "payment_objects.read", profile: "payment-lookup-v1" },
          { operation: "collections.create", profile: "hosted-collection-v1" },
        ],
      },
    });
    const provisionedCalls: Array<Record<string, unknown>> = [];
    const proofCalls: Array<Record<string, unknown>> = [];
    const openStates: Array<{ close(): void }> = [];
    onTestFinished(() => { for (const state of openStates.splice(0)) state.close(); });
    const makeRuntime = () => {
      const durable = createPayswapDurableStateProduction({
        dataRoot: storeDir,
        releaseTrustAnchors: [signer.anchor],
      });
      openStates.push(durable);
      const rt = createPayswapAccountRuntime({
        resolveStorePath: () => join(storeDir, "payswap-connections.json"),
        installedAdapters: {
          installedReleases: durable.installedReleases,
          catalogue: [],
          services: [],
          consents: durable.adapterConsents,
          transports: [],
          writeTransports: [],
        },
        customPspPort: async () => {throw new Error("must not inspect stored key");},
        customPspProbePort: async () => {
          proofCalls.push({op:"proof"});
          return {
            status: 200,
            country: "GH",
            body: JSON.stringify({
              status: true,
              data: {
                reference: "399n9atbb8",
                domain: "test",
                amount: 1000,
                currency: "GHS",
                status: "success",
              },
            }),
            merchant: "",
            proofReference: "399n9atbb8",
            fingerprint,
          };
        },
        customPspProvisionPort: async (input) => {
          provisionedCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, policyDigest: input.policyDigest, apiOrigin: input.apiOrigin };
        },
      });
      return { rt, releases: durable.installedReleases, durable };
    };

    const { rt: rt1, releases: rel1 } = makeRuntime();
    const installed = rel1.install(signedPkg);
    if (installed.kind !== "installed") throw new Error(JSON.stringify(installed));

    // 1. Live key refused before provisioning.
    const liveRefused = await rt1.accountService.connect({
      providerId: def.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: {
        secret: "sk_live_1234567890abcdef",
      },
    });
    expect(liveRefused.kind).toBe("refused");
    expect(provisionedCalls).toHaveLength(0);

    // The observed domain never serves as the merchant identity.
    const connected = await rt1.accountService.connect({
      providerId: def.providerId,
      displayName: "PayBridge Custom (GHS)",
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: {
        secret: "sk_test_1234567890abcdef",
        knownReference: "399n9atbb8",
      },
    });
    if (connected.kind !== "connected") { for (const st of openStates) st.close(); throw new Error(JSON.stringify(connected)); }
    expect(provisionedCalls).toHaveLength(1);
    expect(provisionedCalls[0]?.apiOrigin).toBe("https://api.paystack.co");
    expect(provisionedCalls[0]?.maxAmountMinor).toBe("10000");
    expect(provisionedCalls[0]?.sandboxKeyPrefix).toBe("sk_test_");
    expect(provisionedCalls[0]?.merchant).toBe(fingerprint);
    expect(proofCalls).toHaveLength(1);
    expect(proofCalls[0]?.op).toBe("proof");

    // 3. Restart persistence: a fresh runtime over the same storeDir sees the connected account.
    for (const s of openStates.splice(0)) s.close();
    const { rt: rt2 } = makeRuntime();
    const afterRestart = await rt2.accountService.listConnections();
    const found = afterRestart.find((c) => c.providerId === def.providerId);
    expect(found).toBeDefined();
    expect(found?.status).toBe("connected");
    expect(found?.displayName).toBe("PayBridge Custom (GHS)");
    expect(proofCalls).toHaveLength(1);
  });
});
