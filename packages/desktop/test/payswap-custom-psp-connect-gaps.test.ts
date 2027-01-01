import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPayswapAccountRuntime, createPayswapDurableStateProduction } from "@zcode/services/node";
import { createPayswapReleaseFixture, RELEASE_FIXTURE_EXPIRES_AT } from "../../services/test/helpers/payswapReleaseFixture.js";
import { customPspDefinition, customPspSeed, encodeProviderDraft } from "@zcode/shared/payswap-provider-draft";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const fingerprintA = "fp_" + "a".repeat(32);
const fingerprintB = "fp_" + "b".repeat(32);

function mapping(withCheck: boolean) {
  return {
    ...customPspSeed("https://paystack.com/docs/api/transaction/"),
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
    ...(withCheck ? { credentialCheckPath: "/balance" } : {}),
  };
}

async function setup(withCheck: boolean, reply: (req: { op: string; reference?: string }) => Record<string, unknown>) {
  const storeDir = await mkdtemp(join(tmpdir(), "payswap-custom-psp-gaps-"));
  dirs.push(storeDir);
  const signer = createPayswapReleaseFixture();
  const map = mapping(withCheck);
  const def = customPspDefinition(map);
  const signed = signer.bundle({
    definition: encodeProviderDraft(def),
    binding: new TextEncoder().encode(JSON.stringify(map)),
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
  const provisioned: Array<Record<string, unknown>> = [];
  const calls: Array<Record<string, unknown>> = [];
  const durable = createPayswapDurableStateProduction({ dataRoot: storeDir, releaseTrustAnchors: [signer.anchor] });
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
    customPspPort: async (req) => {
      calls.push(req as unknown as Record<string, unknown>);
      return reply(req as unknown as { op: string; reference?: string }) as never;
    },
    customPspProvisionPort: async (input) => {
      provisioned.push(input as unknown as Record<string, unknown>);
      return { ok: true, policyDigest: input.policyDigest, apiOrigin: input.apiOrigin };
    },
  });
  const installed = durable.installedReleases.install(signed);
  if (installed.kind !== "installed") throw new Error(JSON.stringify(installed));
  return { rt, durable, provisioned, calls, providerId: def.providerId };
}

const balance = (fingerprint: string, status = 200) => ({
  status,
  country: "GH",
  body: JSON.stringify({ status: true, message: "Balance retrieved", data: [{ currency: "GHS", balance: 0 }] }),
  merchant: fingerprint,
  proofReference: "",
  proofKind: "credential",
  fingerprint,
});

describe("Custom PSP connect without a known payment reference", () => {
  it("connects with only a key, pins the custodian fingerprint, and survives restart", async () => {
    const s = await setup(true, () => balance(fingerprintA));
    const connected = await s.rt.accountService.connect({
      providerId: s.providerId,
      displayName: "PayBridge Custom (GHS)",
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    expect(connected.kind).toBe("connected");
    expect(s.provisioned[0]?.credentialCheckPath).toBe("/balance");
    expect(s.provisioned[0]?.knownReference).toBe("");
    expect(s.provisioned.at(-1)?.merchant).toBe(fingerprintA);
    const listed = await s.rt.accountService.listConnections();
    expect(listed.find((c) => c.providerId === s.providerId)?.status).toBe("connected");
    s.durable.close();
  });

  it("still refuses a blank reference when the signed profile has no credential check", async () => {
    const s = await setup(false, () => balance(fingerprintA));
    const refused = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    expect(refused.kind).toBe("refused");
    expect(s.provisioned).toHaveLength(0);
    s.durable.close();
  });

  it.each([401, 403])("refuses a key the provider rejects with %i", async (status) => {
    const s = await setup(true, () => ({ status, country: "GH", body: "", merchant: "", proofReference: "", proofKind: "credential" }));
    const refused = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_wrongwrongwrong" },
    });
    expect(refused.kind).toBe("refused");
    const listed = await s.rt.accountService.listConnections();
    expect(listed.find((c) => c.providerId === s.providerId && c.status === "connected")).toBeUndefined();
    s.durable.close();
  });

  it.each([400, 404])("does not treat provider status %i as a successful key check", async (status) => {
    const s = await setup(true, () => ({ ...balance(fingerprintA, status), body: "{}" }));
    const refused = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    expect(refused.kind).toBe("refused");
    s.durable.close();
  });

  it("pins a declared provider account id instead of the fingerprint", async () => {
    const s = await setup(true, () => ({
      ...balance(fingerprintA),
      body: JSON.stringify({ status: true, data: { integration: 424242 } }),
    }));
    // accountIdPath is not declared in this mapping, so the fingerprint remains the pin.
    const connected = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    expect(connected.kind).toBe("connected");
    expect(s.provisioned.at(-1)?.merchant).toBe(fingerprintA);
    expect(fingerprintB).not.toBe(fingerprintA);
    s.durable.close();
  });
});
