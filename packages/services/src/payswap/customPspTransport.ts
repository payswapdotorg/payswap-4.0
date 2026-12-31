/** One transport for reviewed, data-only sandbox adapters. No general HTTP facility. */
import { createHash } from "node:crypto";
import {
  CUSTOM_PSP_SERVICE, coversPayswapAdapterConsent, customPspCheckout, customPspLink,
  customPspLookupPath, customPspPayment, payswapToMinorUnits,
  type CustomPspPort, type PayswapCompiledAdapter, type PayswapCompiledOperation,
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

  async function proof(adapter: PayswapCompiledAdapter) {
    const mapping = adapter.customPsp;
    if (!mapping) throw new Error("Missing mapping");
    const before = running(adapter);
    const reply = await call({ ...identity(adapter), op: "proof" });
    if (running(adapter).sequence !== before.sequence || reply.country !== mapping.region) throw new Error("Stale proof");
    customPspPayment(mapping, decode(reply), reply.proofReference, reply.merchant);
    return reply.merchant;
  }
  const accounts: PayswapInstalledServiceAccounts = {
    ...base,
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
      } catch {
        return {kind:"unavailable",detail:"Could not verify this reviewed sandbox account."};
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
      return customPspPayment(m,decode(reply),reference,merchant);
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
