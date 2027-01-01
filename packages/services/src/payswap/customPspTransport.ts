/** One transport for reviewed, data-only sandbox adapters. No general HTTP facility. */
import { createHash } from "node:crypto";
import {
  CUSTOM_PSP_SERVICE, coversPayswapAdapterConsent, customPspCheckout, customPspLink,
  customPspLookupPath, customPspPayment, customPspAccountId, CUSTOM_PSP_FINGERPRINT, deriveCustomPspSandboxPrefix, payswapMinorUnitExponent, payswapToMinorUnits,
  type CustomPspConnectCredentials, type CustomPspPort, type CustomPspProvisionPort, type PayswapCompiledAdapter, type PayswapCompiledOperation,
} from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./accounts/connectionRecordStore.js";
import type { PayswapInstalledServiceAccounts } from "./accounts/installedAdapterAccounts.js";
import type { PayswapAdapterConsentStore } from "./adapterConsentStore.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import type { PayswapProfileReadTransport } from "./installedAdapterReader.js";
import type { PayswapProfileWriteTransport } from "./installedWriteAdapter.js";

function referenceFor(key: string) {
  return "ps_" + createHash("sha256").update(key).digest("hex").slice(0,32);
}

function identity(adapter: PayswapCompiledAdapter) {
  return { policyDigest: adapter.policyDigest, bindingDigest: adapter.bindingDigest };
}

function decode(reply: Awaited<ReturnType<CustomPspPort>>) {
  if (reply.status < 200 || reply.status >= 300 || !Number.isInteger(reply.status) ||
      Buffer.byteLength(reply.body) > 262144) throw new Error("Provider reply unavailable");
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
) {
  const base = { service: CUSTOM_PSP_SERVICE, simulated: false };
  function running(adapter: PayswapCompiledAdapter) {
    const current = host.installedReleases.resolve(adapter.providerId);
    if (current.kind !== "active" || !adapter.customPsp || adapter.mode !== "sandbox" ||
        current.release.policyDigest !== adapter.policyDigest ||
        current.release.bindingDigest !== adapter.bindingDigest) throw new Error("Inactive adapter");
    return current;
  }

  function permitted(adapter: PayswapCompiledAdapter, connectionId: string, operation: PayswapCompiledOperation) {
    const current = running(adapter);
    const grant = host.consents.current(connectionId);
    return grant.kind === "consent" && grant.consent.providerId === adapter.providerId &&
      (grant.consent.consentBarrier ?? 0) === current.consentBarrier &&
      coversPayswapAdapterConsent(grant.consent,operation);
  }

  function readMerchantFromBody(body: unknown, path: string): string {
    let cur: unknown = body;
    for (const part of path.split(".")) {
      if (typeof cur !== "object" || cur === null || !Object.prototype.hasOwnProperty.call(cur, part)) return "";
      cur = (cur as Record<string, unknown>)[part];
    }
    const val = typeof cur === "string" || typeof cur === "number" ? String(cur).trim() : "";
    return /^[a-zA-Z0-9_-]{1,128}$/.test(val) ? val : "";
  }

  class InvalidKey extends Error {}

  function checkReply(reply: Awaited<ReturnType<CustomPspPort>>) {
    if (reply.status === 401 || reply.status === 403) throw new InvalidKey("invalid key");
    return decode(reply);
  }

  // Returns the account pin: a declared provider account id, else the custodian's key fingerprint,
  // else (legacy profiles proved by a known payment) the merchant field of that payment.
  async function proof(adapter: PayswapCompiledAdapter) {
    const mapping = adapter.customPsp;
    if (!mapping) throw new Error("Missing mapping");
    const before = running(adapter);
    const reply = await call({ ...identity(adapter), op: "proof" });
    if (running(adapter).sequence !== before.sequence || reply.country !== mapping.region) throw new Error("Stale proof");
    if (reply.proofKind === "credential" && mapping.credentialCheckPath) {
      const parsed = checkReply(reply);
      if (!parsed || typeof parsed !== "object") throw new Error("Provider reply unavailable");
      const declared = customPspAccountId(parsed, mapping.accountIdPath);
      const pin = declared || reply.fingerprint || "";
      if (!declared && !CUSTOM_PSP_FINGERPRINT.test(pin)) throw new Error("Missing account identity");
      if (reply.proofReference) {
        // Optional extra check: the known test payment must be readable with this key.
        const known = await call({ ...identity(adapter), op: "read", reference: reply.proofReference, merchant: reply.merchant });
        const body = checkReply(known);
        if (mapping.apiOrigin === "https://api.paystack.co" &&
            readMerchantFromBody(body, "data.domain") !== "test") throw new Error("Not a test payment");
        const seen = readMerchantFromBody(body, mapping.readMerchant);
        customPspPayment(mapping, body, reply.proofReference, seen);
      }
      return pin;
    }
    if (reply.proofReference) {
      const parsed = checkReply(reply);
      const merchant = reply.merchant || readMerchantFromBody(parsed, mapping.readMerchant);
      if (!merchant) throw new Error("Missing merchant identity");
      if (mapping.apiOrigin === "https://api.paystack.co" &&
          readMerchantFromBody(parsed, "data.domain") !== "test") throw new Error("Not a test payment");
      customPspPayment(mapping, parsed, reply.proofReference, merchant);
      return merchant;
    }
    throw new Error("Provider reply unavailable");
  }
  const accounts: PayswapInstalledServiceAccounts = {
    ...base,
    async provision({ adapter, credentials }: { adapter: PayswapCompiledAdapter; credentials: CustomPspConnectCredentials }) {
      if (!provisionPort) {
        return { ok: false as const, code: "read_back_unavailable" as const, message: "The Windows credential vault is unavailable. Check that PaySwap setup completed." };
      }
      const m = adapter.customPsp;
      if (!m || adapter.mode !== "sandbox") {
        return { ok: false as const, code: "validation_failed" as const, message: "This adapter is not a sandbox custom PSP." };
      }
      let current;
      try { current = running(adapter); } catch {
        return { ok: false as const, code: "adapter_not_running" as const, message: "This adapter is not running." };
      }
      const prefix = deriveCustomPspSandboxPrefix(credentials.secret, m.apiOrigin, credentials.sandboxKeyPrefix);
      if (!prefix) {
        return { ok: false as const, code: "validation_failed" as const, message: "Only sandbox or test API keys are allowed (for example sk_test_... or FLWSECK_TEST-...)." };
      }
      const exponent = payswapMinorUnitExponent(m.currency);
      if (exponent === null || exponent === undefined) {
        return { ok: false as const, code: "validation_failed" as const, message: "Unsupported currency in adapter profile." };
      }
      const maxAmountMinor = current.release.policy.limits?.maxAmountMinor;
      if (!maxAmountMinor || maxAmountMinor !== adapter.maxAmountMinor) {
        return { ok: false as const, code: "validation_failed" as const, message: "This adapter does not have a valid payment limit. Ask for a reviewed adapter." };
      }
      const knownReference = credentials.knownReference?.trim() ?? "";
      if (!knownReference && !m.credentialCheckPath) {
        return { ok: false as const, code: "validation_failed" as const, message: "This provider needs an existing test payment to check your key. Open Advanced options and enter its test payment reference." };
      }
      try {
      const pinned = (await store.readAll()).filter(record =>
        record.providerId === adapter.providerId && record.customPspBinding === adapter.bindingDigest &&
        record.status === "connected" && !!record.verifiedSourceAccountId,
      ).map(record => record.verifiedSourceAccountId!);
      const requestedMerchant = credentials.merchant?.trim() ?? "";
      if (pinned.some(value => value !== pinned[0]) ||
          (requestedMerchant && pinned.length > 0 && requestedMerchant !== pinned[0])) {
        return { ok: false as const, code: "validation_failed" as const, message: "This adapter is already connected to a different merchant." };
      }
        await provisionPort({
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
          merchant: requestedMerchant || pinned[0] || "",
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
        });
        return { ok: true as const };
      } catch (err) {
        return { ok: false as const, code: "read_back_unavailable" as const, message: (err as Error).message || "Could not store the sandbox API key securely." };
      }
    },
    async verify({ connectionId, mode, adapter }) {
      try {
        if (!adapter?.customPsp || mode !== "test") return {kind:"auth-failed"};
        const record = await store.find(connectionId);
        if (record && (record.status === "revoked" || record.providerId !== adapter.providerId ||
            record.customPspBinding !== adapter.bindingDigest)) return {kind:"auth-failed"};
        const merchant = await proof(adapter);
        if (record && record.verifiedSourceAccountId !== merchant) return {kind:"auth-failed"};
        return {kind:"verified",providerAccountId:merchant,currencies:[adapter.customPsp.currency],
          country:adapter.customPsp.region};
      } catch (error) {
        if (error instanceof InvalidKey) return {kind:"auth-failed"};
        return {kind:"unavailable",detail:"Could not verify this account. Check that your test key is correct, then try again."};
      }
    },
  };
  const readTransport: PayswapProfileReadTransport = {
    ...base, profile:"payment-lookup-v1",
    async read({adapter, operation, inputs, account}) {
      const m = adapter.customPsp;
      const reference = inputs.paymentReference;
      const record = await store.find(account.connectionId);
      if (!m || !reference || account.mode !== "test" || record?.status !== "connected" ||
          record.providerId !== adapter.providerId || record.customPspBinding !== adapter.bindingDigest ||
          !record.verifiedSourceAccountId || !permitted(adapter,account.connectionId,operation)) throw new Error("Inactive account");
      customPspLookupPath(m,reference);
      const merchant = record.verifiedSourceAccountId;
      const reply = await call({...identity(adapter),op:"read",reference,merchant});
      if (reply.merchant !== merchant || !permitted(adapter,account.connectionId,operation)) throw new Error("Stale account");
      const body = decode(reply);
      // A fingerprint or declared account id is not the payment's merchant field.
      const expected = m.credentialCheckPath ? readMerchantFromBody(body, m.readMerchant) : merchant;
      if (m.apiOrigin === "https://api.paystack.co" && m.credentialCheckPath &&
          readMerchantFromBody(body, "data.domain") !== "test") throw new Error("Not a test payment");
      return customPspPayment(m,body,reference,expected);
    },
  };
  const writeTransport: PayswapProfileWriteTransport = {
    ...base, profile:"hosted-collection-v1",
    async recoverReference({idempotencyKey}) { return referenceFor(idempotencyKey); },
    async write({adapter, operation, inputs, account, approvedAmount, approvedMerchant, idempotencyKey}) {
      const m = adapter.customPsp;
      const reference = referenceFor(idempotencyKey);
      const minor = approvedAmount && payswapToMinorUnits(approvedAmount);
      const refused = {kind:"refused",code:"custom_psp_preflight_failed"} as const;
      if (!m || !minor?.ok || !approvedMerchant || account.mode !== "test" ||
          inputs.currency !== m.currency || approvedAmount?.currency !== m.currency ||
          inputs.amountMinor !== minor.value || !!inputs.payerContactRef !== !!m.writeEmail) return refused;
      const material = {reference, amountMinor:minor.value, currency:m.currency,
        ...(inputs.payerContactRef ? {email:inputs.payerContactRef} : {})};
      try {
        customPspCheckout(m,material);
        const before = running(adapter);
        if (!permitted(adapter,account.connectionId,operation) || await proof(adapter) !== approvedMerchant) return refused;
        const record = await store.find(account.connectionId);
        if (record?.status !== "connected" || record.providerId !== adapter.providerId ||
            record.customPspBinding !== adapter.bindingDigest || record.verifiedSourceAccountId !== approvedMerchant ||
            running(adapter).sequence !== before.sequence || !permitted(adapter,account.connectionId,operation)) return refused;
      } catch { return refused; }
      try {
        const reply = await call({...identity(adapter),op:"checkout",merchant:approvedMerchant,...material});
        if (reply.merchant !== approvedMerchant) throw new Error("Merchant changed");
        return {kind:"created",fields:{reference,status:"pending",checkoutActionUrl:customPspLink(m,decode(reply))}};
      } catch {
        // No provider body or remote error is passed to a conversation. Never retry a POST here.
        throw new Error("Checkout outcome unknown. Verify the original reference.");
      }
    },
  };
  return {accounts,readTransport,writeTransport};
}
