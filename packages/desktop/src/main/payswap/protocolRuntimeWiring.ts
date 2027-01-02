/**
 * PaySwap P8 — Desktop protocol tools dispatch wiring.
 *
 * Exposes protocol_describe, protocol_read, protocol_plan_action and protocol_action_status.
 * Low-level protocol_call remains OFF and is never dispatched.
 * Approval and submission are trusted-host entry points and are never exposed to the model.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  PAYSWAP_CURATED_PROTOCOL_MANIFESTS,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS,
  canonicalizePayswapProtocolManifest,
  computeAbiDigest,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import {
  createEthSimulateV1Simulator,
  createFetchContractHttpClient,
  createPayswapProtocolActionStatusStore,
  createPayswapProtocolToolsService,
  ProtocolTxHashError,
  fetchVerifiedContractAbi,
  type PayswapContractDailySpendLedger,
  type PayswapContractRpcClient,
  type PayswapContractSimulator,
  type PayswapProtocolActionStatusStore,
  type ProtocolActionBundleRecord,
  type ProtocolActionStepIntent,
} from "@zcode/services/node";
import type { Abi } from "viem";
import type { PrivyCredentialStore } from "./privyCredentialStore.js";
import type { PayswapProtocolReleaseSnapshot } from "./protocolInstalledReleases.js";
import { resolveConfiguredPrivyWallet } from "./configuredPrivyWallet.js";

export type ProtocolTaskToolRequest = Extract<
  PayswapChainTaskToolRequest,
  | { tool: "protocol_describe" }
  | { tool: "protocol_read" }
  | { tool: "protocol_plan_action" }
  | { tool: "protocol_action_status" }
>;

export type ProtocolBundleSubmitter = (
  bundle: ProtocolActionBundleRecord,
) => Promise<{ readonly txHashes?: Readonly<Record<string, string>> } | void>;

export type ProtocolBundleGuardResult =
  | { readonly ok: true; readonly bundle: ProtocolActionBundleRecord }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface PayswapProtocolRuntimeWiringDeps {
  readonly dataDir: string;
  readonly privyCredentialStore: PrivyCredentialStore;
  readonly dailySpendLedger: PayswapContractDailySpendLedger;
  readonly resolveAllowedRpcUrl: (
    chainId: string,
    purpose?: "read" | "write",
  ) => { readonly rpcUrl: string; readonly allowedHosts: readonly string[] } | null;
  readonly makeRpcClient: (rpcUrl: string, allowlistedHosts: readonly string[]) => PayswapContractRpcClient;
  readonly simulatorFactory?: (rpcClient: PayswapContractRpcClient) => PayswapContractSimulator;
  readonly readInstalledProtocolReleases?: () => PayswapProtocolReleaseSnapshot;
  /** Explicit host allowlist of curated protocols permitted without an installed release. Default: none. */
  readonly builtinProtocolIds?: readonly string[];
  readonly isEnabled?: () => boolean;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly submitProtocolBundleToChain?: ProtocolBundleSubmitter;
  readonly nowIso?: () => string;
}

type Refusal = { readonly code: string; readonly message: string };
type ResolvedProtocol =
  | { readonly ok: true; readonly manifest: PayswapProtocolManifestV1; readonly sourceDigest: string; readonly chainId?: string }
  | ({ readonly ok: false } & Refusal);

const KNOWN_ABIS = new Map<string, Abi>(
  Object.values(PAYSWAP_UNISWAP_V3_BASE_SEPOLIA_ABIS).map((abi) => [computeAbiDigest(abi), abi]),
);

export function createPayswapProtocolToolDispatcher(deps: PayswapProtocolRuntimeWiringDeps) {
  const statusStore: PayswapProtocolActionStatusStore = createPayswapProtocolActionStatusStore({
    filePath: join(deps.dataDir, "protocol-actions.json"),
  });
  const now = () => deps.nowIso?.() ?? new Date().toISOString();
  let disposed = false;

  function load(): PayswapProtocolReleaseSnapshot {
    if (!deps.readInstalledProtocolReleases) return { ok: true, entries: [] };
    try {
      return deps.readInstalledProtocolReleases();
    } catch {
      return { ok: false, message: "Installed release store could not be read." };
    }
  }

  function resolveFrom(snapshot: PayswapProtocolReleaseSnapshot, protocolId: string): ResolvedProtocol {
    const fail = (code: string, message: string): ResolvedProtocol => ({ ok: false, code, message });
    if (!snapshot.ok) return fail("protocol_release_store_unavailable", snapshot.message);
    const matching = snapshot.entries.filter((e) => e.protocolId === protocolId || e.providerId === protocolId);
    if (matching.some((e) => e.state === "revoked")) {
      return fail("protocol_revoked", 'Protocol "' + protocolId + '" has a revoked installed release.');
    }
    if (matching.some((e) => e.state !== "active")) {
      return fail("protocol_not_enabled", 'Protocol "' + protocolId + '" is paused, removed, expired, or otherwise not enabled.');
    }
    if (matching.length > 1) {
      return fail("protocol_release_conflict", 'Multiple installed releases provide protocol "' + protocolId + '".');
    }
    const active = matching[0];
    if (active?.manifest && active.manifest.protocolId === protocolId) {
      return {
        ok: true,
        manifest: active.manifest,
        sourceDigest: "installed:" + active.providerId + ":" + active.bindingDigest,
        ...(active.chainId ? { chainId: active.chainId } : {}),
      };
    }
    if (deps.builtinProtocolIds?.includes(protocolId)) {
      const builtin = PAYSWAP_CURATED_PROTOCOL_MANIFESTS.find((m) => m.protocolId === protocolId);
      if (builtin) {
        return {
          ok: true,
          manifest: builtin,
          sourceDigest:
            "builtin:" + createHash("sha256").update(canonicalizePayswapProtocolManifest(builtin)).digest("hex"),
        };
      }
    }
    return fail("protocol_not_installed", 'Protocol "' + protocolId + '" is not installed.');
  }

  const resolve = (protocolId: string): ResolvedProtocol => resolveFrom(load(), protocolId);
  const refused = (tool: string, r: Refusal): PayswapChainTaskToolResponse => ({
    ok: false,
    tool,
    code: r.code,
    message: r.message,
  });

  async function serviceFor(
    source: Extract<ResolvedProtocol, { ok: true }>,
    chainId: string,
    rpcClient: PayswapContractRpcClient,
    simulator?: PayswapContractSimulator,
    onlyContractId?: string,
  ) {
    const abis: Record<string, Abi> = {};
    for (const c of source.manifest.contracts) {
      if (onlyContractId !== undefined && c.contractId !== onlyContractId) continue;
      const known = KNOWN_ABIS.get(c.abiDigest);
      if (known) {
        abis[c.contractId] = known;
        continue;
      }
      const address = source.manifest.addressesByNetwork[chainId]?.[c.contractId]?.address;
      if (address) {
        try {
          const fetched = await fetchVerifiedContractAbi({
            chainId,
            contractAddress: address,
            httpClient: createFetchContractHttpClient(),
            rpcClient,
          });
          if (fetched.kind === "verified" && computeAbiDigest(fetched.abi) === c.abiDigest) {
            abis[c.contractId] = fetched.abi;
          }
        } catch {
          // The protocol service fails closed when the required ABI is missing.
        }
      }
    }
    const recordingStore: PayswapProtocolActionStatusStore = {
      ...statusStore,
      saveBundle(record, options) {
        statusStore.saveBundle(Object.freeze({ ...record, protocolSourceDigest: source.sourceDigest }), options);
      },
    };
    return createPayswapProtocolToolsService({
      manifests: [source.manifest],
      abisByProtocol: { [source.manifest.protocolId]: abis },
      dailySpendLedger: deps.dailySpendLedger,
      statusStore: recordingStore,
      rpcClient,
      ...(simulator ? { simulator } : {}),
    });
  }

  function checkStillCurrent(protocolId: string, sourceDigest: string | undefined): Refusal | null {
    const current = resolve(protocolId);
    if (!current.ok) return current;
    if (current.sourceDigest !== sourceDigest) {
      return {
        code: "protocol_release_changed",
        message: 'The installed release for protocol "' + protocolId + '" changed. Create a new plan.',
      };
    }
    return null;
  }

  async function dispatchProtocolTool(request: ProtocolTaskToolRequest): Promise<PayswapChainTaskToolResponse> {
    const snapshot = load();
    if (!snapshot.ok) {
      return refused(request.tool, { code: "protocol_release_store_unavailable", message: snapshot.message });
    }

    if (request.tool === "protocol_describe") {
      if (request.protocolId) {
        const source = resolveFrom(snapshot, request.protocolId);
        if (!source.ok) return refused(request.tool, source);
        return createPayswapProtocolToolsService({ manifests: [source.manifest], statusStore }).describe();
      }
      const ids = new Set([...snapshot.entries.map((e) => e.protocolId), ...(deps.builtinProtocolIds ?? [])]);
      const manifests: PayswapProtocolManifestV1[] = [];
      for (const id of ids) {
        const source = resolveFrom(snapshot, id);
        if (source.ok) manifests.push(source.manifest);
      }
      return createPayswapProtocolToolsService({ manifests, statusStore }).describe();
    }

    if (request.tool === "protocol_action_status") {
      const base = createPayswapProtocolToolsService({ manifests: [], statusStore });
      if (request.bundleDigest !== undefined) {
        const bundle = statusStore.getBundle(request.bundleDigest);
        if (bundle) {
          const source = resolveFrom(snapshot, bundle.protocolId);
          if (!source.ok) return refused(request.tool, source);
        }
        return base.actionStatus({ bundleDigest: request.bundleDigest });
      }
      return {
        ok: true,
        tool: "protocol_action_status",
        bundles: statusStore.listBundles().filter((b) => resolveFrom(snapshot, b.protocolId).ok),
      };
    }

    const source = resolveFrom(snapshot, request.protocolId);
    if (!source.ok) return refused(request.tool, source);
    const chainId = request.chainId ?? source.chainId ?? PAYSWAP_PRIVY_CHAIN_ID;
    if (source.chainId && chainId !== source.chainId) {
      return refused(request.tool, {
        code: "unsupported_chain",
        message: 'The installed release for "' + request.protocolId + '" is signed for ' + source.chainId + ", not " + chainId + ".",
      });
    }

    if (request.tool === "protocol_read") {
      const rpcTarget = deps.resolveAllowedRpcUrl(chainId, "read");
      if (!rpcTarget) {
        return refused(request.tool, {
          code: "unsupported_chain",
          message: 'Chain "' + chainId + '" is not an approved testnet for reads in the network registry.',
        });
      }
      const rpcClient = deps.makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
      const svc = await serviceFor(source, chainId, rpcClient, undefined, request.contractId);
      const res = await svc.read({
        protocolId: request.protocolId,
        chainId,
        contractId: request.contractId,
        functionName: request.functionName,
        args: request.args,
        ...(request.blockTag !== undefined ? { blockTag: request.blockTag } : {}),
        ...(request.childPoolLookup !== undefined ? { childPoolLookup: request.childPoolLookup } : {}),
      });
      const changed = checkStillCurrent(request.protocolId, source.sourceDigest);
      if (changed) return refused(request.tool, changed);
      return res;
    }

    if (request.tool !== "protocol_plan_action") {
      return refused("unknown", { code: "unknown_tool", message: "Unknown PaySwap protocol tool." });
    }

    const rpcTarget = deps.resolveAllowedRpcUrl(chainId, "write");
    if (!rpcTarget) {
      return refused(request.tool, {
        code: "unsupported_chain",
        message: 'Chain "' + chainId + '" is not an approved testnet with contract writes enabled in the network registry.',
      });
    }
    const walletAddress = await resolveConfiguredPrivyWallet(deps.privyCredentialStore);
    if (!walletAddress) {
      return refused(request.tool, {
        code: "wallet_not_configured",
        message: "Privy wallet is not configured on this desktop. No sender is available.",
      });
    }
    const rpcClient = deps.makeRpcClient(rpcTarget.rpcUrl, rpcTarget.allowedHosts);
    const simulator = deps.simulatorFactory
      ? deps.simulatorFactory(rpcClient)
      : createEthSimulateV1Simulator(rpcClient);
    const svc = await serviceFor(source, chainId, rpcClient, simulator);
    const res = await svc.planAction({
      protocolId: request.protocolId,
      actionId: request.actionId,
      chainId,
      fromAddress: walletAddress,
      stepIntents: request.stepIntents as readonly ProtocolActionStepIntent[],
      ...(deps.nowIso ? { nowIso: deps.nowIso() } : {}),
    });
    const changed = checkStillCurrent(request.protocolId, source.sourceDigest);
    if (changed) {
      if (res.ok && "bundleDigest" in res && typeof res.bundleDigest === "string") {
        const bundle = statusStore.getBundle(res.bundleDigest);
        for (const step of bundle?.steps ?? []) {
          statusStore.updateStepStatus({
            bundleDigest: res.bundleDigest,
            stepId: step.stepId,
            status: "failed",
            error: changed.code,
            nowIso: now(),
          });
        }
      }
      return refused(request.tool, changed);
    }
    return res as PayswapChainTaskToolResponse;
  }

  function checkExpiry(bundleDigest: string): ProtocolBundleGuardResult {
    const expiry = statusStore.assertBundleNotExpired(bundleDigest, now());
    if (!expiry.ok) return expiry;
    if (!expiry.bundle.expiresAtIso) {
      return {
        ok: false,
        code: "bundle_expiry_missing",
        message: "This protocol bundle has no host expiry. Create a new plan.",
      };
    }
    return expiry;
  }

  async function guard(bundleDigest: string): Promise<ProtocolBundleGuardResult> {
    const first = checkExpiry(bundleDigest);
    if (!first.ok) return first;
    const wallet = await resolveConfiguredPrivyWallet(deps.privyCredentialStore);
    // Wallet lookup is asynchronous: re-check expiry and release state afterwards.
    const latest = checkExpiry(bundleDigest);
    if (!latest.ok) return latest;
    if (disposed || (deps.isEnabled && !deps.isEnabled())) {
      return { ok: false, code: "feature_disabled", message: "PaySwap protocol features are disabled." };
    }
    if (!wallet) {
      return { ok: false, code: "wallet_not_configured", message: "Privy wallet is not configured on this desktop." };
    }
    const bundle = latest.bundle;
    if (wallet.toLowerCase() !== bundle.fromAddress.toLowerCase()) {
      return {
        ok: false,
        code: "wallet_mismatch",
        message: "The protocol bundle sender does not match the configured Privy wallet.",
      };
    }
    const changed = checkStillCurrent(bundle.protocolId, bundle.protocolSourceDigest);
    if (changed) return { ok: false, code: changed.code, message: changed.message };
    if (!deps.resolveAllowedRpcUrl(bundle.chainId, "write")) {
      return {
        ok: false,
        code: "unsupported_chain",
        message: 'Chain "' + bundle.chainId + '" is not an approved testnet with contract writes enabled.',
      };
    }
    return { ok: true, bundle };
  }

  // Lock synchronously before the first await; an awaited guard result can otherwise be stale
  // when two approval or submission calls for the same bundle overlap.
  const bundlesInFlight = new Set<string>();
  async function exclusive(
    bundleDigest: string,
    fn: (bundleDigest: string) => Promise<ProtocolBundleGuardResult>,
  ): Promise<ProtocolBundleGuardResult> {
    if (bundlesInFlight.has(bundleDigest)) {
      return {
        ok: false,
        code: "invalid_bundle_state",
        message: "Another approval or submission for this protocol bundle is in progress.",
      };
    }
    bundlesInFlight.add(bundleDigest);
    try {
      return await fn(bundleDigest);
    } finally {
      bundlesInFlight.delete(bundleDigest);
    }
  }

  /** Trusted host approval. Every protocol bundle approval must pass through here. */
  async function approveProtocolBundle(bundleDigest: string): Promise<ProtocolBundleGuardResult> {
    const checked = await guard(bundleDigest);
    if (!checked.ok) return checked;
    const bundle = statusStore.getBundle(bundleDigest);
    if (!bundle) return { ok: false, code: "bundle_not_found", message: "Protocol bundle was not found." };
    if (bundle.supersededByBundleDigest) return supersededRefusal();
    if (bundle.status !== "pending_approval" || bundle.steps.some((s) => s.status !== "pending_approval")) {
      return { ok: false, code: "invalid_bundle_state", message: "Bundle is " + bundle.status + " and cannot be approved." };
    }
    const at = now();
    for (const step of bundle.steps) {
      if (!statusStore.updateStepStatus({ bundleDigest, stepId: step.stepId, status: "approved", nowIso: at })) {
        const expiry = checkExpiry(bundleDigest);
        return expiry.ok
          ? { ok: false, code: "invalid_bundle_state", message: "Could not record bundle approval." }
          : expiry;
      }
    }
    return { ok: true, bundle: statusStore.getBundle(bundleDigest)! };
  }

  function supersededRefusal(): ProtocolBundleGuardResult {
    return {
      ok: false,
      code: "invalid_bundle_state",
      message: "This protocol bundle was superseded by a newer plan. Review and approve the newer plan.",
    };
  }

  /** Trusted host submission. Every protocol bundle submission must pass through here. */
  async function submitProtocolBundle(bundleDigest: string): Promise<ProtocolBundleGuardResult> {
    const checked = await guard(bundleDigest);
    if (!checked.ok) return checked;
    const bundle = statusStore.getBundle(bundleDigest);
    if (!bundle) return { ok: false, code: "bundle_not_found", message: "Protocol bundle was not found." };
    if (bundle.supersededByBundleDigest) return supersededRefusal();
    if (bundle.status !== "approved" || bundle.steps.some((s) => s.status !== "approved")) {
      return {
        ok: false,
        code: "invalid_bundle_state",
        message: "Bundle is " + bundle.status + "; only an approved bundle can be submitted.",
      };
    }
    if (!deps.isLiveWritesEnabled?.()) {
      return { ok: false, code: "live_writes_disabled", message: "Live protocol writes are disabled." };
    }
    if (!deps.submitProtocolBundleToChain) {
      return {
        ok: false,
        code: "protocol_submission_unavailable",
        message: "Protocol bundle submission is not implemented in this host.",
      };
    }
    // Claim the bundle synchronously before any await to prevent duplicate submissions.
    const at = now();
    for (const step of bundle.steps) {
      if (!statusStore.updateStepStatus({ bundleDigest, stepId: step.stepId, status: "submitted", nowIso: at })) {
        for (const s of bundle.steps) {
          statusStore.updateStepStatus({ bundleDigest, stepId: s.stepId, status: "failed", error: "submission_claim_failed", nowIso: now() });
        }
        return { ok: false, code: "invalid_bundle_state", message: "Could not claim the bundle for submission." };
      }
    }
    let sent: Awaited<ReturnType<ProtocolBundleSubmitter>>;
    try {
      sent = await deps.submitProtocolBundleToChain(statusStore.getBundle(bundleDigest)!);
    } catch {
      for (const step of bundle.steps) {
        statusStore.updateStepStatus({
          bundleDigest,
          stepId: step.stepId,
          status: "failed",
          error: "protocol_submission_failed",
          nowIso: now(),
        });
      }
      return { ok: false, code: "protocol_submission_failed", message: "Protocol bundle submission failed." };
    }
    const txHashes = sent ? sent.txHashes : undefined;
    if (txHashes) {
      // The submitter has returned, so a refused hash must not mark a sent transaction as failed.
      try {
        const recorded = statusStore.recordStepTxHashes({ bundleDigest, txHashes, nowIso: now() });
        if (!recorded) {
          return { ok: false, code: "protocol_tx_hash_recording_failed", message: "Transaction hashes could not be recorded." };
        }
      } catch (error) {
        const code = error instanceof ProtocolTxHashError ? error.code : "unknown";
        return {
          ok: false,
          code: "protocol_tx_hash_recording_failed",
          message: "The protocol bundle was sent, but its transaction hashes could not be recorded (" + code + ").",
        };
      }
    }
    return { ok: true, bundle: statusStore.getBundle(bundleDigest)! };
  }

  return {
    statusStore,
    dispatchProtocolTool,
    approveProtocolBundle: (bundleDigest: string) => exclusive(bundleDigest, approveProtocolBundle),
    submitProtocolBundle: (bundleDigest: string) => exclusive(bundleDigest, submitProtocolBundle),
    dispose() {
      disposed = true;
    },
  };
}
