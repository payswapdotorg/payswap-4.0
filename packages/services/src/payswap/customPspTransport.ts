/** One transport for reviewed, data-only sandbox adapters. No general HTTP facility. */
import { createHash } from "node:crypto";
import {
  CUSTOM_PSP_SERVICE,
  coversPayswapAdapterConsent,
  customPspCheckout,
  customPspLink,
  customPspLookupPath,
  customPspSetup,
  customPspPayment,
  customPspAccountId,
  CUSTOM_PSP_FINGERPRINT,
  deriveCustomPspSandboxPrefix,
  payswapMinorUnitExponent,
  payswapToMinorUnits,
  type CustomPsp,
  type CustomPspPort,
  type CustomPspProvisionPort,
  type CustomPspProbePort,
  type CustomPspProvisionInput,
  customPspMerchant,
  type PayswapCompiledAdapter,
  type PayswapCompiledOperation,
} from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./accounts/connectionRecordStore.js";
import type { PayswapInstalledServiceAccounts } from "./accounts/installedAdapterAccounts.js";
import type { PayswapAdapterConsentStore } from "./adapterConsentStore.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import type { PayswapProfileReadTransport } from "./installedAdapterReader.js";
import type { PayswapProfileWriteTransport } from "./installedWriteAdapter.js";

function referenceFor(key: string) {
  return "ps_" + createHash("sha256").update(key).digest("hex").slice(0, 32);
}

function identity(adapter: PayswapCompiledAdapter) {
  return { policyDigest: adapter.policyDigest, bindingDigest: adapter.bindingDigest };
}

function decode(reply: Awaited<ReturnType<CustomPspPort>>) {
  if (
    reply.status < 200 ||
    reply.status >= 300 ||
    !Number.isInteger(reply.status) ||
    Buffer.byteLength(reply.body) > 262144
  )
    throw new Error("Provider reply unavailable");
  return JSON.parse(reply.body) as unknown;
}

export function createCustomPspTransport(
  call: CustomPspPort,
  store: PayswapConnectionRecordStore,
  host: {
    installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">;
    consents: PayswapAdapterConsentStore;
  },
  provisionPort?: CustomPspProvisionPort,
  probe?: CustomPspProbePort,
) {
  const base = { service: CUSTOM_PSP_SERVICE, simulated: false };
  function running(adapter: PayswapCompiledAdapter) {
    const current = host.installedReleases.resolve(adapter.providerId);
    if (
      current.kind !== "active" ||
      !adapter.customPsp ||
      adapter.mode !== "sandbox" ||
      current.release.policyDigest !== adapter.policyDigest ||
      current.release.bindingDigest !== adapter.bindingDigest
    )
      throw new Error("Inactive adapter");
    return current;
  }

  function permitted(
    adapter: PayswapCompiledAdapter,
    connectionId: string,
    operation: PayswapCompiledOperation,
  ) {
    const current = running(adapter);
    const grant = host.consents.current(connectionId);
    return (
      grant.kind === "consent" &&
      grant.consent.providerId === adapter.providerId &&
      grant.consent.policyDigest === adapter.policyDigest &&
      (grant.consent.consentBarrier ?? 0) === current.consentBarrier &&
      coversPayswapAdapterConsent(grant.consent, operation)
    );
  }

  function superseded(connectionId: string, adapter: PayswapCompiledAdapter) {
    const grant = host.consents.current(connectionId);
    return grant.kind === "consent" && grant.consent.providerId === adapter.providerId &&
      grant.consent.policyDigest !== adapter.policyDigest;
  }

  class InvalidKey extends Error {}

  type Reply = Awaited<ReturnType<CustomPspPort>>;
  type AccountProof = { pin: string; paymentOwner: string };

  // Paystack's data.domain is a mode, not an account ID. Its scoped test endpoint
  // is usable only with the independently pinned key and a literal test domain.
  function scopedTestDomain(m: CustomPsp) {
    return customPspSetup(m).scoped;
  }

  function checkProof(m: CustomPsp, reply: Reply, owner?: string): AccountProof {
    if (reply.status === 401 || reply.status === 403) throw new InvalidKey();
    if (reply.country !== m.region) throw new Error("Stale proof");
    const response = decode(reply);
    if (!m.credentialCheckPath) {
      if (reply.proofKind === "credential" || !reply.proofReference)
        throw new Error("Missing reference");
      if (scopedTestDomain(m)) {
        const pin = reply.fingerprint;
        if (
          !pin ||
          !CUSTOM_PSP_FINGERPRINT.test(pin) ||
          (reply.merchant && reply.merchant !== pin) ||
          (owner && owner !== "test")
        ) throw new Error("Unverified test account");
        customPspPayment(m, response, reply.proofReference, "test");
        return { pin, paymentOwner: "test" };
      }
      const observed = customPspMerchant(m, response, reply.proofReference);
      const expected = owner || reply.merchant || observed;
      if (reply.merchant && reply.merchant !== expected) throw new Error("Merchant changed");
      if (
        m.apiOrigin === "https://api.paystack.co" &&
        (m.readMerchant === "data.domain" || customPspAccountId(response, "data.domain") !== "test")
      )
        throw new Error("Test payments only");
      customPspPayment(m, response, reply.proofReference, expected);
      return { pin: expected, paymentOwner: expected };
    }
    if (
      reply.proofKind !== "credential" ||
      !response ||
      typeof response !== "object" ||
      Array.isArray(response)
    )
      throw new Error("Missing credential evidence");
    const status = (response as Record<string, unknown>).status;
    if (status === false || status === "error" || status === "failed") throw new InvalidKey();
    const declared = customPspAccountId(response, m.accountIdPath);
    const pin = m.accountIdPath ? declared : reply.fingerprint;
    if (!pin || pin !== reply.merchant || (!m.accountIdPath && !CUSTOM_PSP_FINGERPRINT.test(pin)))
      throw new Error("Missing account identity");
    let paymentOwner = declared || (scopedTestDomain(m) ? "test" : owner);
    if (reply.proofReference) {
      if (!reply.knownBody || Buffer.byteLength(reply.knownBody) > 131072)
        throw new Error("Missing prior payment");
      const known: unknown = JSON.parse(reply.knownBody);
      paymentOwner ??= customPspMerchant(m, known, reply.proofReference);
      customPspPayment(m, known, reply.proofReference, paymentOwner);
    }
    if (
      !paymentOwner ||
      !/^[0-9a-zA-Z_-]{1,128}$/.test(paymentOwner) ||
      (owner && owner !== paymentOwner)
    )
      throw new Error("Unverified payment owner");
    return { pin, paymentOwner };
  }

  async function proof(adapter: PayswapCompiledAdapter, owner?: string) {
    const m = adapter.customPsp;
    if (!m) throw new Error("Missing mapping");
    const before = running(adapter);
    const reply = await call({ ...identity(adapter), op: "proof" });
    if (running(adapter).sequence !== before.sequence) throw new Error("Stale proof");
    return checkProof(m, reply, owner);
  }
  const accounts: PayswapInstalledServiceAccounts = {
    ...base,
    async provision({ adapter, credentials, sequence }) {
      if (!provisionPort || !probe) {
        return {
          ok: false as const,
          code: "read_back_unavailable" as const,
          message:
            "The Windows credential vault is unavailable. Check that PaySwap setup completed.",
        };
      }
      const m = adapter.customPsp;
      if (!m || adapter.mode !== "sandbox") {
        return {
          ok: false as const,
          code: "validation_failed" as const,
          message: "This adapter is not a sandbox custom PSP.",
        };
      }
      let current;
      try {
        current = running(adapter);
      } catch {
        return {
          ok: false as const,
          code: "adapter_not_running" as const,
          message: "This adapter is not running.",
        };
      }
      const prefix = deriveCustomPspSandboxPrefix(
        credentials.secret,
        m.apiOrigin,
        credentials.sandboxKeyPrefix,
      );
      if (!prefix) {
        return {
          ok: false as const,
          code: "validation_failed" as const,
          message:
            "Only sandbox or test API keys are allowed (for example sk_test_... or FLWSECK_TEST-...).",
        };
      }
      const exponent = payswapMinorUnitExponent(m.currency);
      if (exponent === null || exponent === undefined) {
        return {
          ok: false as const,
          code: "validation_failed" as const,
          message: "Unsupported currency in adapter profile.",
        };
      }
      const maxAmountMinor = current.release.policy.limits?.maxAmountMinor;
      if (!maxAmountMinor || maxAmountMinor !== adapter.maxAmountMinor) {
        return {
          ok: false as const,
          code: "validation_failed" as const,
          message: "This adapter does not have a valid payment limit. Ask for a reviewed adapter.",
        };
      }
      const knownReference = credentials.knownReference?.trim() ?? "";
      if (!knownReference && !m.credentialCheckPath) {
        return {
          ok: false as const,
          code: "validation_failed" as const,
          message:
            "This provider needs an existing test payment to check your key. Open Advanced options and enter its test payment reference.",
        };
      }
      try {
        const requestedOwner = credentials.merchant?.trim() || undefined;
        if (customPspSetup(m).evidence === "merchantOrReference" && !requestedOwner && !knownReference)
          return {ok:false,code:"validation_failed",message:"Enter the merchant ID from your dashboard or a known test reference."};
        const input: CustomPspProvisionInput = {
          policyDigest: adapter.policyDigest,
          bindingDigest: adapter.bindingDigest,
          expiresAt: current.release.policy.expiresAt,
          apiOrigin: m.apiOrigin,
          checkoutPath: m.checkoutPath,
          lookupPath: m.lookupPath,
          region: m.region,
          currency: m.currency,
          exponent: String(exponent),
          unit: m.unit,
          maxAmountMinor,
          merchant: "",
          knownReference,
          writeReference: m.writeReference,
          writeAmount: m.writeAmount,
          writeCurrency: m.writeCurrency,
          writeEmail: m.writeEmail,
          writeRedirect: m.writeRedirect,
          redirectUrl: m.redirectUrl,
          sandboxKeyPrefix: prefix,
          secret: credentials.secret,
          ...(m.credentialCheckPath ? { credentialCheckPath: m.credentialCheckPath } : {}),
          ...(m.accountIdPath ? { accountIdPath: m.accountIdPath } : {}),
        };
        // The candidate is only in memory. A failed check must leave the active key usable.
        if (current.sequence !== sequence) throw new Error("Stale release");
        const evidence = await probe(input);
        if (evidence.proofReference !== knownReference) throw new Error("Wrong reference");
        const verified = checkProof(m, evidence, requestedOwner);
        const existing = (await store.readAll()).filter(
          (record) =>
            record.providerId === adapter.providerId &&
            record.customPspBinding === adapter.bindingDigest &&
            record.status !== "revoked" &&
            !superseded(record.connectionId, adapter),
        );
        if (
          existing.some(
            (record) =>
              record.verifiedSourceAccountId !== verified.pin ||
              (record.customPspPaymentOwner &&
                record.customPspPaymentOwner !== verified.paymentOwner),
          )
        ) {
          return {
            ok: false,
            code: "validation_failed",
            message: "A different merchant is already connected to this adapter.",
          };
        }
        if (running(adapter).sequence !== sequence)
          return {
            ok: false,
            code: "adapter_not_running",
            message: "Review the current adapter again.",
          };
        await provisionPort({ ...input, merchant: verified.pin });
        return {
          ok: true,
          verification: {
            kind: "verified",
            providerAccountId: verified.pin,
            paymentOwner: verified.paymentOwner,
            currencies: [m.currency],
            country: m.region,
          },
        };
      } catch (error) {
        return {
          ok: false,
          code: "read_back_unavailable",
          message:
            error instanceof InvalidKey
              ? "The provider rejected this test key."
              : "Could not verify the test key and payment owner. Check the account details.",
        };
      }
    },
    async verify({ connectionId, mode, adapter }) {
      try {
        if (!adapter?.customPsp || mode !== "test") return { kind: "auth-failed" };
        const record = await store.find(connectionId);
        if (
          record &&
          (record.status === "revoked" ||
            record.providerId !== adapter.providerId ||
            record.customPspBinding !== adapter.bindingDigest ||
            superseded(record.connectionId, adapter))
        )
          return { kind: "auth-failed" };
        const { pin, paymentOwner } = await proof(adapter, record?.customPspPaymentOwner);
        if (record && record.verifiedSourceAccountId !== pin) return { kind: "auth-failed" };
        return {
          kind: "verified",
          providerAccountId: pin,
          paymentOwner,
          currencies: [adapter.customPsp.currency],
          country: adapter.customPsp.region,
        };
      } catch (error) {
        if (error instanceof InvalidKey) return { kind: "auth-failed" };
        return {
          kind: "unavailable",
          detail:
            "Could not verify this account. Check that your test key is correct, then try again.",
        };
      }
    },
  };
  const readTransport: PayswapProfileReadTransport = {
    ...base,
    profile: "payment-lookup-v1",
    async read({ adapter, operation, inputs, account }) {
      const m = adapter.customPsp;
      const reference = inputs.paymentReference;
      const record = await store.find(account.connectionId);
      if (
        !m ||
        !reference ||
        account.mode !== "test" ||
        record?.status !== "connected" ||
        record.providerId !== adapter.providerId ||
        record.customPspBinding !== adapter.bindingDigest ||
        !record.verifiedSourceAccountId ||
        !permitted(adapter, account.connectionId, operation)
      )
        throw new Error("Inactive account");
      customPspLookupPath(m, reference);
      const merchant = record.verifiedSourceAccountId;
      if (scopedTestDomain(m) && !CUSTOM_PSP_FINGERPRINT.test(merchant))
        throw new Error("Reconnect the test account");
      // The expected owner must come from the connection, never from this payment.
      const expected =
        record.customPspPaymentOwner ??
        (scopedTestDomain(m) && CUSTOM_PSP_FINGERPRINT.test(merchant)
          ? "test"
          : !m.credentialCheckPath || m.accountIdPath
            ? merchant
            : undefined);
      if (!expected || (m.accountIdPath && expected !== merchant))
        throw new Error("Unverified payment owner");
      const reply = await call({ ...identity(adapter), op: "read", reference, merchant });
      if (reply.merchant !== merchant || !permitted(adapter, account.connectionId, operation))
        throw new Error("Stale account");
      // 仅接受签名映射中明确声明的未找到消息。普通 400、鉴权失败和未知错误不能当成无记录。
      if (reply.status === 400 && reply.country === m.region && !reply.body && m.missingPaymentMessage &&
          reply.missingMessageDigest === createHash("sha256").update(m.missingPaymentMessage).digest("hex")) {
        return { reference, status: "no-record" };
      }
      return customPspPayment(m, decode(reply), reference, expected);
    },
  };
  const writeTransport: PayswapProfileWriteTransport = {
    ...base,
    profile: "hosted-collection-v1",
    async recoverReference({ idempotencyKey }) {
      return referenceFor(idempotencyKey);
    },
    async write({
      adapter,
      operation,
      inputs,
      account,
      approvedAmount,
      approvedMerchant,
      idempotencyKey,
    }) {
      const m = adapter.customPsp;
      const reference = referenceFor(idempotencyKey);
      const minor = approvedAmount && payswapToMinorUnits(approvedAmount);
      const refused = { kind: "refused", code: "custom_psp_preflight_failed" } as const;
      if (
        !m ||
        !minor?.ok ||
        !approvedMerchant ||
        account.mode !== "test" ||
        inputs.currency !== m.currency ||
        approvedAmount?.currency !== m.currency ||
        inputs.amountMinor !== minor.value ||
        !!inputs.payerContactRef !== !!m.writeEmail
      )
        return refused;
      const material = {
        reference,
        amountMinor: minor.value,
        currency: m.currency,
        ...(inputs.payerContactRef ? { email: inputs.payerContactRef } : {}),
      };
      try {
        customPspCheckout(m, material);
        const before = running(adapter);
        if (!permitted(adapter, account.connectionId, operation)) return refused;
        const original = await store.find(account.connectionId);
        if (
          original?.verifiedSourceAccountId !== approvedMerchant ||
          (await proof(adapter, original.customPspPaymentOwner)).pin !== approvedMerchant
        )
          return refused;
        const record = await store.find(account.connectionId);
        if (
          record?.status !== "connected" ||
          record.providerId !== adapter.providerId ||
          record.customPspBinding !== adapter.bindingDigest ||
          record.verifiedSourceAccountId !== approvedMerchant ||
          running(adapter).sequence !== before.sequence ||
          !permitted(adapter, account.connectionId, operation)
        )
          return refused;
      } catch {
        return refused;
      }
      try {
        const reply = await call({
          ...identity(adapter),
          op: "checkout",
          merchant: approvedMerchant,
          ...material,
        });
        if (reply.merchant !== approvedMerchant) throw new Error("Merchant changed");
        return {
          kind: "created",
          fields: {
            reference,
            status: "pending",
            checkoutActionUrl: customPspLink(m, decode(reply)),
          },
        };
      } catch {
        // No provider body or remote error is passed to a conversation. Never retry a POST here.
        throw new Error("Checkout outcome unknown. Verify the original reference.");
      }
    },
  };
  return { accounts, readTransport, writeTransport };
}
