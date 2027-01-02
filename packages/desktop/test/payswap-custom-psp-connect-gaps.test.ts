import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createPayswapAccountRuntime,
  createPayswapDurableStateProduction,
} from "@zcode/services/node";
import {
  createPayswapReleaseFixture,
  RELEASE_FIXTURE_EXPIRES_AT,
} from "../../services/test/helpers/payswapReleaseFixture.js";
import {
  customPspDefinition,
  customPspSeed,
  encodeProviderDraft,
} from "@zcode/shared/payswap-provider-draft";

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

async function setup(
  withCheck: boolean,
  reply: (req: { op: string; reference?: string }) => Record<string, unknown>,
  declared = false,
) {
  const storeDir = await mkdtemp(join(tmpdir(), "payswap-custom-psp-gaps-"));
  dirs.push(storeDir);
  const signer = createPayswapReleaseFixture();
  const map = declared
    ? {
        ...mapping(true),
        providerId: "lodge.river",
        apiOrigin: "https://api.river.example",
        checkoutOrigin: "https://pay.river.example",
        accountIdPath: "data.integration",
        readMerchant: "data.owner",
      }
    : mapping(withCheck);
  const def = customPspDefinition(map);
  const release = (revision = 1, newOrigin = false) => signer.bundle({
    definition: encodeProviderDraft(def),
    binding: new TextEncoder().encode(JSON.stringify(newOrigin ? {...map, docsUrl: "https://paystack.com/docs/review"} : map)),
    policyOverrides: {
      providerId: def.providerId,
      publisher: def.publisher,
      version: def.version,
      mode: "sandbox",
      revision,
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
  const durable = createPayswapDurableStateProduction({
    dataRoot: storeDir,
    releaseTrustAnchors: [signer.anchor],
  });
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
    customPspProbePort: async () => reply({ op: "proof" }) as never,
    customPspProvisionPort: async (input) => {
      provisioned.push(input as unknown as Record<string, unknown>);
      return { ok: true, policyDigest: input.policyDigest, apiOrigin: input.apiOrigin };
    },
  });
  const installed = durable.installedReleases.install(release());
  if (installed.kind !== "installed") throw new Error(JSON.stringify(installed));
  return { rt, durable, provisioned, calls, providerId: def.providerId, release };
}

const balance = (fingerprint: string, status = 200) => ({
  status,
  country: "GH",
  body: JSON.stringify({
    status: true,
    message: "Balance retrieved",
    data: [{ currency: "GHS", balance: 0 }],
  }),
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

  it.each([false, true])("offers a fresh connection after re-signing (mapping changed: %s)", async change => {
    let key = fingerprintA;
    const s = await setup(true, () => balance(key));
    const connect = () => s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    try {
      const first = await connect();
      if (first.kind !== "connected") throw new Error(first.kind);
      const connectionId = first.connection.connectionId;
      expect(s.durable.installedReleases.install(s.release(2, change)).kind).toBe("installed");
      const listed = await s.rt.accountService.listConnections();
      expect(listed).toMatchObject([{connectionId, adapterReconnectRequired:true, adapterOperations:[]}]);
      expect(JSON.stringify(listed)).not.toContain(fingerprintA);
      const old = await s.rt.accountService.consent({connectionId, enabledOperations:["payment_objects.read"]});
      expect(old.kind).toBe("refused");
      expect(s.calls).toHaveLength(0);
      key = fingerprintB;
      const next = await connect();
      if (next.kind !== "connected") throw new Error(next.kind);
      expect(next.connection.connectionId).not.toBe(connectionId);
      const current = await s.rt.accountService.listConnections();
      expect(current.filter(c=>c.adapterOperations?.length)).toMatchObject([
        {connectionId:next.connection.connectionId,adapterOperations:["payment_objects.read"]},
      ]);
      expect(s.provisioned).toHaveLength(2);
    } finally {
      s.durable.close();
    }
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

  it("does not let a second key take over a legacy Paystack test account", async () => {
    let key: string | undefined;
    let domain = "test";
    const s = await setup(false, () => ({
      merchant: "", country: "GH", status: 200, proofReference: "LEGACY", fingerprint: key,
      body: JSON.stringify({data:{domain,reference:"LEGACY",amount:1000,currency:"GHS",status:"success"}}),
    }));
    const connect = () => s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: {secret:"sk_test_1234567890abcdef",knownReference:"LEGACY"},
    });
    try {
      expect((await connect()).kind).toBe("refused");
      key = fingerprintA;
      domain = "live";
      expect((await connect()).kind).toBe("refused");
      domain = "test";
      expect((await connect()).kind).toBe("connected");
      key = fingerprintB;
      expect((await connect()).kind).toBe("refused");
      expect(s.provisioned.map(({merchant})=>merchant)).toEqual([fingerprintA]);
    } finally {
      s.durable.close();
    }
  });

  it.each([401, 403])("refuses a key the provider rejects with %i", async (status) => {
    const s = await setup(true, () => ({
      status,
      country: "GH",
      body: "",
      merchant: "",
      proofReference: "",
      proofKind: "credential",
    }));
    const refused = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_wrongwrongwrong" },
    });
    expect(refused.kind).toBe("refused");
    const listed = await s.rt.accountService.listConnections();
    expect(
      listed.find((c) => c.providerId === s.providerId && c.status === "connected"),
    ).toBeUndefined();
    s.durable.close();
  });

  it.each([400, 404])(
    "does not treat provider status %i as a successful key check",
    async (status) => {
      const s = await setup(true, () => ({ ...balance(fingerprintA, status), body: "{}" }));
      const refused = await s.rt.accountService.connect({
        providerId: s.providerId,
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890abcdef" },
      });
      expect(refused.kind).toBe("refused");
      s.durable.close();
    },
  );

  it("keeps a working credential after a bad key or another merchant tries to replace it", async () => {
    let proof = balance(fingerprintA);
    const s = await setup(true, () => proof);
    const connect = (suffix: string) =>
      s.rt.accountService.connect({
        providerId: s.providerId,
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890" + suffix },
      });
    try {
      expect((await connect("abc")).kind).toBe("connected");
      const committed = [...s.provisioned];
      proof = balance(fingerprintB, 401);
      expect((await connect("def")).kind).toBe("refused");
      expect(s.provisioned).toEqual(committed);
      proof = balance(fingerprintB);
      expect((await connect("ghi")).kind).toBe("refused");
      expect(s.provisioned).toEqual(committed);
      expect(await s.rt.accountService.listConnections()).toHaveLength(1);
    } finally {
      s.durable.close();
    }
  });

  it("a pause during credential inspection leaves the vault untouched", async () => {
    const s = await setup(true, () => {
      s.durable.installedReleases.pause(s.providerId);
      return balance(fingerprintA);
    });
    try {
      const result = await s.rt.accountService.connect({
        providerId: s.providerId,
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890abcdef" },
      });
      expect(result.kind).toBe("refused");
      expect(s.provisioned).toEqual([]);
      expect(await s.rt.accountService.listConnections()).toHaveLength(0);
    } finally {
      s.durable.close();
    }
  });

  it("rejects a known payment belonging to another declared account before saving the key", async () => {
    const s = await setup(
      true,
      () => ({
        ...balance(fingerprintA),
        merchant: "42",
        proofReference: "AC-1",
        body: JSON.stringify({ status: true, data: { integration: 42 } }),
        knownBody: JSON.stringify({
          data: { owner: 84, amount: 500, currency: "GHS", status: "success", reference: "AC-1" },
        }),
      }),
      true,
    );
    try {
      const result = await s.rt.accountService.connect({
        providerId: s.providerId,
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890abcdef", knownReference: "AC-1" },
      });
      expect(result.kind).toBe("refused");
      expect(s.provisioned).toEqual([]);
    } finally {
      s.durable.close();
    }
  });

  it("declared account id is mandatory even if a fingerprint is present", async () => {
    const s = await setup(true, () => balance(fingerprintA), true);
    try {
      expect(
        (
          await s.rt.accountService.connect({
            providerId: s.providerId,
            enabledOperations: ["payment_objects.read"],
            customPspCredentials: { secret: "sk_test_1234567890abcdef" },
          })
        ).kind,
      ).toBe("refused");
      expect(s.provisioned).toHaveLength(0);
    } finally {
      s.durable.close();
    }
  });

  it("refuses a foreign merchant for the same booking and amount", async () => {
    let owner = "424242";
    const s = await setup(
      true,
      (req) => ({
        ...balance(fingerprintA),
        merchant: "424242",
        body: JSON.stringify({
          status: true,
          data:
            req.op === "proof"
              ? { integration: 424242 }
              : { reference: "AC-42", status: "success", amount: 50000, currency: "GHS", owner },
        }),
      }),
      true,
    );
    try {
      const connected = await s.rt.accountService.connect({
        providerId: s.providerId,
        enabledOperations: ["payment_objects.read"],
        customPspCredentials: { secret: "sk_test_1234567890abcdef" },
      });
      expect(connected.kind).toBe("connected");
      const read = () =>
        s.rt.installedAdapterReader!.lookup({
          providerId: s.providerId,
          paymentReference: "AC-42",
        });
      expect(await read()).toMatchObject({
        kind: "read",
        fields: { status: "settled", amountMinor: "50000" },
      });
      owner = "987654";
      expect(await read()).toMatchObject({ kind: "refused", code: "provider_read_failed" });
    } finally {
      s.durable.close();
    }
  });

  it("pins a declared provider account id instead of the fingerprint", async () => {
    const s = await setup(
      true,
      () => ({
        ...balance(fingerprintA),
        merchant: "424242",
        body: JSON.stringify({ status: true, data: { integration: 424242 } }),
      }),
      true,
    );
    const connected = await s.rt.accountService.connect({
      providerId: s.providerId,
      enabledOperations: ["payment_objects.read"],
      customPspCredentials: { secret: "sk_test_1234567890abcdef" },
    });
    expect(connected.kind).toBe("connected");
    expect(s.provisioned.at(-1)?.merchant).toBe("424242");
    s.durable.close();
  });
});
