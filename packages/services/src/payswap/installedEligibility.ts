/**
 * PaySwap P8.3 — the write-capability evidence of an installed adapter's account.
 *
 * Law: CONTRACT.md "P8.3 · A write through an installed release — The capability record of
 * an installed adapter's account" (decided 29 December 2026, product owner). Violating any
 * rule below is an implementation defect.
 *
 * 1. **Evidence, never a declaration.** Every fact comes from the host's records or from the
 *    provider's own confirmation. The definition, the manifest and a merchant prompt supply
 *    nothing. A namespaced provider's connection has no overview read and keeps no secret, so
 *    this reader is the only source of its write evidence.
 * 2. **Five facts, each asked, in order.** The connection is connected and in test mode; the
 *    release is running and compiles against the catalogue; the provider is asked again and
 *    answers `verified`, naming the account and what it confirms the account supports; the
 *    write is served on this host; the account has permitted that write for this exact release
 *    and installation. Anything missing or refused leaves no evidence — hence no record, no
 *    card and no write.
 * 3. **One entry per served write.** `enabled` only where the account permitted it; otherwise
 *    `restricted` with that reason. The entry's currencies are what the provider confirmed,
 *    intersected with the host's verified ISO-4217 table; a provider that confirms no currency
 *    confirms no write, so the entry is `restricted`. The credential class is `unknown`: an
 *    installed adapter has no credential, and its operation-level authority is the account's
 *    own decision, carried per entry.
 * 4. **The record is not made here.** The caller hands the evidence to the same pure
 *    derivation a built-in's record passes through. No vocabulary grows.
 * 5. **The release is asked again** once the provider and the account have answered; a release
 *    that moved while they did leaves no evidence.
 * 6. **The limit travels beside the evidence.** The provider's confirmed limit, if any, is
 *    returned with the evidence: the strict evidence schema has no field for it, and a money
 *    bound is asked where the amount is known, not stored on a record.
 */

import {
  PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS,
  PAYSWAP_WRITE_OPERATIONS,
  comparePayswapAmount,
  compilePayswapInstalledRelease,
  describePayswapInstalledWrites,
  isPayswapExtensionProviderId,
  type PayswapAdapterDestination,
  type PayswapCompiledAdapter,
} from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./accounts/connectionRecordStore.js";
import type { PayswapInstalledServiceAccounts } from "./accounts/installedAdapterAccounts.js";
import type {
  PayswapInstalledAdapterReaderDependencies,
} from "./installedAdapterReader.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import type { PayswapProfileWriteTransport } from "./installedWriteAdapter.js";
import type { PayswapWriteCapabilityEvidence, PayswapWriteOperationEvidence } from "./capability/writeCapabilityEvidence.js";

/** What the reader needs: the installed write path, the host's services, and the connection records. */
export interface PayswapInstalledEligibilityPath {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">;
  readonly catalogue: readonly PayswapAdapterDestination[];
  readonly writeTransports: readonly PayswapProfileWriteTransport[];
  /** The host's table of which service holds an adapter's accounts and confirms them. */
  readonly services: readonly PayswapInstalledServiceAccounts[];
  readonly accounts: PayswapInstalledAdapterReaderDependencies["accounts"];
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "find">;
}

/** The evidence and the provider's confirmed limit, as the runtime answers it. */
export interface PayswapInstalledAccountWriteEvidence {
  readonly evidence: PayswapWriteCapabilityEvidence;
  /** The most the provider allows this account to move in one write, in minor units; null when it names none. */
  readonly providerLimitMinor: string | null;
}

const CURRENCY = /^[A-Z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MINOR = /^[1-9][0-9]{0,15}$/;

function serviceFor(
  adapter: PayswapCompiledAdapter,
  services: readonly PayswapInstalledServiceAccounts[],
): PayswapInstalledServiceAccounts | undefined {
  return services.find(
    (candidate) => candidate.service === adapter.service && candidate.simulated === adapter.simulated,
  );
}

/**
 * The write-capability evidence of one connected account of an installed adapter, or null
 * when any fact is missing. The provider is asked once, here; nothing is sent but that
 * question, and nothing is written.
 */
export async function readPayswapInstalledAccountWriteEvidence(
  path: PayswapInstalledEligibilityPath,
  connectionId: string,
): Promise<PayswapInstalledAccountWriteEvidence | null> {
  const record = await path.connectionStore.find(connectionId);
  if (record === null || record.status !== "connected" || record.mode !== "test") return null;
  if (!isPayswapExtensionProviderId(record.providerId)) return null;
  const providerId: string = record.providerId;

  const current = path.installedReleases.resolve(providerId);
  if (current.kind !== "active") return null;
  const compiled = compilePayswapInstalledRelease(current.release, path.catalogue);
  if (compiled.kind === "refused") return null;
  const adapter = compiled.adapter;
  const service = serviceFor(adapter, path.services);
  if (service === undefined) return null;

  if (record.customPspBinding !== (adapter.customPsp ? adapter.bindingDigest : undefined)) return null;
  const account = { connectionId: record.connectionId, mode: record.mode };
  let verification: Awaited<ReturnType<PayswapInstalledServiceAccounts["verify"]>>;
  try {
    verification = await service.verify(adapter.customPsp ? { ...account, adapter } : account);
  } catch {
    return null;
  }
  if (verification.kind !== "verified" || verification.providerAccountId.trim().length === 0) return null;

  // Only what the provider confirmed, and only what the host's verified table can express.
  const confirmed = (verification.currencies ?? []).filter(
    (currency): currency is string => CURRENCY.test(currency) && Object.hasOwn(PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS, currency),
  );
  const country = verification.country !== undefined && COUNTRY.test(verification.country) ? verification.country : null;
  const providerLimitMinor =
    verification.maxAmountMinor !== undefined && MINOR.test(verification.maxAmountMinor)
      ? verification.maxAmountMinor
      : null;

  const transports = [...path.writeTransports];
  const operations: PayswapWriteOperationEvidence[] = [];
  for (const write of describePayswapInstalledWrites(adapter)) {
    if (write.kind !== "served") continue;
    // The compiler declares writes only; the operation type is the wide one, so it is narrowed here.
    const writeOperation = PAYSWAP_WRITE_OPERATIONS.find((candidate) => candidate === write.operation.operation);
    if (writeOperation === undefined) continue;
    if (!transports.some((t) => t.service === adapter.service && t.profile === write.operation.profile && t.simulated === adapter.simulated)) {
      continue;
    }
    const permitted = await path.accounts.consents({
      account,
      adapter,
      operation: write.operation,
      consentBarrier: current.consentBarrier,
    });
    if (!permitted) {
      operations.push({
        operation: writeOperation,
        status: "restricted",
        reason: `the account has not permitted ${write.operation.operation} for '${providerId}' in this installation`,
      });
      continue;
    }
    if (confirmed.length === 0) {
      operations.push({
        operation: writeOperation,
        status: "restricted",
        reason: `${adapter.service} confirmed no currency for this account, so no ${write.operation.operation} can be evidenced`,
      });
      continue;
    }
    operations.push({ operation: writeOperation, status: "enabled", currencyAllow: [...confirmed] });
  }
  if (operations.length === 0) return null;

  // The release is asked again once the provider and the account have answered.
  const latest = path.installedReleases.resolve(providerId);
  if (latest.kind !== "active" || latest.sequence !== current.sequence) return null;

  return {
    evidence: {
      providerId,
      providerAccountId: verification.providerAccountId,
      credential: { class: "unknown" },
      defaultCurrency: null,
      country,
      operations,
    },
    providerLimitMinor,
  };
}

/**
 * The most one write may move under this release for this account: the smaller of the policy's
 * `maxAmountMinor` and the limit the provider confirmed, in minor units. Null when neither
 * names one. `comparePayswapAmount` is not used: both bounds are already minor-unit integers.
 */
export function payswapInstalledWriteLimitMinor(
  adapter: PayswapCompiledAdapter,
  evidence: PayswapInstalledAccountWriteEvidence,
): string | null {
  const policy = adapter.maxAmountMinor;
  const provider = evidence.providerLimitMinor;
  if (policy === null) return provider;
  if (provider === null) return policy;
  return comparePayswapAmount(policy, provider) <= 0 ? policy : provider;
}
