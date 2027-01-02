/**
 * PaySwap P8 — Protocol adapter bundle authoring (migration step 6).
 *
 * Builds an UNSIGNED multi-contract protocol draft (1..16 contracts) for the
 * existing offline review path: each fixed contract is inspected through the same
 * verified-ABI / proxy flow as single-contract authoring, the manifest (roles,
 * per-network address book, child rules, actions, contract-keyed write rules,
 * per-action and per-protocol daily limits) is embedded in
 * binding.contract.protocolManifest, and the binding is re-parsed so the
 * bindingDigest covers the manifest. Never signs or installs anything.
 */

import { getAddress, isAddress } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  canonicalizePayswapProtocolManifest,
  parsePayswapAdapterBinding,
  computeAbiDigest,
  parsePayswapProtocolManifest,
  sha256PrefixedHex,
  type PayswapAdapterBindingV2,
  type PayswapContractTarget,
  type PayswapContractWriteRule,
  type PayswapExtensionProviderId,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import { createContractAdapterDraftFromAddress, type PayswapContractAdapterDraftBundle } from "./createFromAddress.js";
import { getReviewedStaticCallReadSelectors } from "./contractCatalogue.js";
import type { PayswapContractHttpClient, PayswapContractRpcClient } from "./abiFetcher.js";

export interface ProtocolDraftContractInput {
  readonly contractId: string;
  readonly label?: string;
  readonly role: string;
  readonly discoveryMode?: "fixed" | "discovered";
  /** Primary-network address (fixed contracts). */
  readonly address?: string;
  /** Extra per-network addresses: CAIP-2 -> address. */
  readonly addressesByNetwork?: Readonly<Record<string, string>>;
  readonly deployerAddress?: string;
}

export interface ProtocolDraftWriteRuleInput {
  readonly contractId: string;
  readonly selector: string;
  readonly functionName: string;
  readonly maxAmountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
  readonly allowedTokens: readonly string[];
  readonly maxSlippageBps?: number;
  readonly maxDeadlineSeconds?: number;
}

export interface CreateProtocolAdapterDraftInput {
  readonly chainId: string;
  readonly providerId: string;
  readonly publisher: string;
  readonly version: string;
  readonly protocolId: string;
  readonly protocolName: string;
  readonly protocolVersionLabel: string;
  readonly ownAddress?: string;
  readonly contracts: readonly ProtocolDraftContractInput[];
  readonly childRules?: readonly Record<string, unknown>[];
  readonly actions?: readonly Record<string, unknown>[];
  readonly writeRules: readonly ProtocolDraftWriteRuleInput[];
  readonly protocolDailyMaxAmountBaseUnits?: string;
  readonly httpClient: PayswapContractHttpClient;
  readonly rpcClientForChain: (chainId: string) => PayswapContractRpcClient | null;
  readonly sourcifyBaseUrl?: string;
  readonly explorerBaseUrl?: string;
}

export type CreateProtocolAdapterDraftResult =
  | {
      readonly kind: "created";
      readonly definition: PayswapContractAdapterDraftBundle["definition"];
      readonly binding: PayswapAdapterBindingV2;
      readonly bindingDigest: string;
      readonly manifestDigest: string;
      readonly manifest: PayswapProtocolManifestV1;
      readonly contractAddress: string;
      readonly abiVerified: boolean;
    }
  | { readonly kind: "refused"; readonly code: string; readonly message: string };

export interface InspectedProtocolContract {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly label?: string;
  readonly proxyKind: string;
  readonly implementationAddress?: string;
  readonly abiVerified: boolean;
  readonly abiSource: string;
  readonly abiDigest: string;
  readonly readFunctions: readonly { name: string; signature: string; selector: string }[];
  readonly writeCandidates: readonly { name: string; signature: string; selector: string }[];
}

export async function inspectProtocolContract(input: {
  readonly chainId: string;
  readonly contractAddress: string;
  readonly httpClient: PayswapContractHttpClient;
  readonly rpcClient: PayswapContractRpcClient;
  readonly sourcifyBaseUrl?: string;
  readonly explorerBaseUrl?: string;
}): Promise<{ readonly kind: "inspected"; readonly contract: InspectedProtocolContract } | { readonly kind: "refused"; readonly code: string; readonly message: string }> {
  const res = await createContractAdapterDraftFromAddress({
    chainId: input.chainId,
    contractAddress: input.contractAddress,
    providerId: "draft-preview.contract-inspect" as PayswapExtensionProviderId,
    publisher: "draft-preview",
    verificationPolicy: "require-verified",
    staticCallReadSelectors: getReviewedStaticCallReadSelectors(input.chainId, input.contractAddress),
    enabledWriteFunctions: [],
    httpClient: input.httpClient,
    rpcClient: input.rpcClient,
    sourcifyBaseUrl: input.sourcifyBaseUrl,
    explorerBaseUrl: input.explorerBaseUrl,
  });
  if (res.kind === "refused") return { kind: "refused", code: res.code, message: res.message };
  const d = res.draft;
  const target = d.binding.contract!.contracts[0]!;
  const proxyDiff = d.proxyResolution.resolvedAddress.toLowerCase() !== d.proxyResolution.proxyAddress.toLowerCase();
  return {
    kind: "inspected",
    contract: {
      chainId: input.chainId,
      contractAddress: target.address,
      ...(target.label ? { label: target.label } : {}),
      proxyKind: d.proxyResolution.proxyKind,
      ...(proxyDiff ? { implementationAddress: d.proxyResolution.resolvedAddress } : {}),
      abiVerified: d.abiVerified,
      abiSource: d.abiSource,
      abiDigest: target.abiDigest,
      readFunctions: d.classification.readOperations.map((op) => ({ name: op.name, signature: op.signature, selector: op.selector })),
      writeCandidates: d.classification.writeCandidates.map((c) => ({ name: c.name, signature: c.signature, selector: c.selector })),
    },
  };
}

function refused(code: string, message: string): CreateProtocolAdapterDraftResult {
  return { kind: "refused", code, message };
}

export async function createProtocolAdapterDraft(
  input: CreateProtocolAdapterDraftInput,
): Promise<CreateProtocolAdapterDraftResult> {
  if (!Array.isArray(input.contracts) || input.contracts.length < 1 || input.contracts.length > 16) {
    return refused("invalid_protocol_manifest", "A protocol bundle must contain 1 to 16 contracts.");
  }
  const ids = input.contracts.map((c) => c.contractId);
  if (new Set(ids).size !== ids.length) return refused("invalid_protocol_manifest", "Contract IDs must be unique.");
  const fixed = input.contracts.filter((c) => (c.discoveryMode ?? "fixed") === "fixed");
  if (fixed.length === 0) return refused("invalid_protocol_manifest", "A protocol bundle needs at least one fixed contract.");

  const primaryRpc = input.rpcClientForChain(input.chainId);
  if (!primaryRpc) return refused("unsupported_chain", "Unsupported chain: " + input.chainId);

  // Inspect every fixed contract on the primary network through the verified-ABI flow.
  const targets: PayswapContractTarget[] = [];
  const drafts: Array<Extract<Awaited<ReturnType<typeof createContractAdapterDraftFromAddress>>, { kind: "created" }>["draft"]> = [];
  const writeCandidatesById = new Map<string, readonly { name: string; selector: string }[]>();
  for (const c of fixed) {
    if (typeof c.address !== "string" || !isAddress(c.address.trim())) {
      return refused("invalid_contract_address", "Contract " + c.contractId + " needs a valid EVM address on " + input.chainId + ".");
    }
    const address = getAddress(c.address.trim());
    const res = await createContractAdapterDraftFromAddress({
      chainId: input.chainId,
      contractAddress: address,
      providerId: input.providerId as PayswapExtensionProviderId,
      publisher: input.publisher,
      version: input.version,
      ...(c.label ? { label: c.label } : {}),
      verificationPolicy: "require-verified",
      staticCallReadSelectors: getReviewedStaticCallReadSelectors(input.chainId, address),
      enabledWriteFunctions: [],
      httpClient: input.httpClient,
      rpcClient: primaryRpc,
      sourcifyBaseUrl: input.sourcifyBaseUrl,
      explorerBaseUrl: input.explorerBaseUrl,
    });
    if (res.kind === "refused") {
      return refused(res.code, "Contract " + c.contractId + ": " + res.message);
    }
    drafts.push(res.draft);
    targets.push(res.draft.binding.contract!.contracts[0]!);
    writeCandidatesById.set(c.contractId, res.draft.classification.writeCandidates);
  }
  if (drafts.some((d) => !d.abiVerified)) {
    return refused("unverified_contract_refused", "Every fixed contract in a protocol bundle must have a verified ABI.");
  }

  // Address book: primary network from inspected addresses, plus extra networks (verified by eth_getCode there).
  const addressesByNetwork: Record<string, Record<string, { address: string; deployerAddress?: string }>> = {};
  addressesByNetwork[input.chainId] = {};
  fixed.forEach((c, i) => {
    addressesByNetwork[input.chainId]![c.contractId] = {
      address: targets[i]!.address,
      ...(c.deployerAddress && isAddress(c.deployerAddress) ? { deployerAddress: getAddress(c.deployerAddress) } : {}),
    };
  });
  for (const c of fixed) {
    for (const [net, addr] of Object.entries(c.addressesByNetwork ?? {})) {
      if (net === input.chainId) continue;
      if (typeof addr !== "string" || !isAddress(addr.trim())) {
        return refused("invalid_contract_address", "Contract " + c.contractId + " has an invalid address on " + net + ".");
      }
      const rpc = input.rpcClientForChain(net);
      if (!rpc) return refused("unsupported_chain", "Network " + net + " is not an approved testnet in the network registry.");
      try {
        const code = await rpc.call("eth_getCode", [getAddress(addr.trim()), "latest"]);
        if (typeof code !== "string" || code === "0x" || code.length <= 2) {
          return refused("invalid_contract_address", "No contract code at " + addr + " on " + net + ".");
        }
      } catch (err) {
        return refused("unavailable", "Could not check " + addr + " on " + net + ": " + (err instanceof Error ? err.message : String(err)));
      }
      addressesByNetwork[net] = addressesByNetwork[net] ?? {};
      addressesByNetwork[net]![c.contractId] = { address: getAddress(addr.trim()) };
    }
  }

  // Contract-keyed write rules, matched against each contract's verified ABI.
  const rules: PayswapContractWriteRule[] = [];
  const manifestRules: Record<string, unknown>[] = [];
  const enabledByContract = new Map<string, string[]>();
  const allTokens = new Set<string>();
  for (const r of input.writeRules) {
    const cands = writeCandidatesById.get(r.contractId);
    if (!cands) return refused("invalid_write_policy", "Write rule names unknown or discovered contract " + r.contractId + ".");
    const cand = cands.find((x) => x.selector.toLowerCase() === String(r.selector).toLowerCase());
    if (!cand || cand.name !== r.functionName) {
      return refused("unknown_write_function", "Write rule " + r.functionName + " does not match the verified ABI of " + r.contractId + ".");
    }
    const sel = cand.selector.toLowerCase();
    const list = enabledByContract.get(r.contractId) ?? [];
    if (list.includes(sel)) return refused("invalid_write_policy", "Duplicate write rule for " + r.contractId + " " + sel + ".");
    list.push(sel);
    enabledByContract.set(r.contractId, list);
    for (const t of r.allowedTokens) allTokens.add(t);
    rules.push({
      contractId: r.contractId,
      enabled: true,
      selector: sel,
      functionName: cand.name,
      maxAmountBaseUnits: String(r.maxAmountBaseUnits).trim(),
      dailyMaxAmountBaseUnits: String(r.dailyMaxAmountBaseUnits).trim(),
      allowedTokens: [...r.allowedTokens],
      ...(r.maxSlippageBps !== undefined ? { maxSlippageBps: r.maxSlippageBps } : {}),
    });
    manifestRules.push({
      contractId: r.contractId,
      selector: sel,
      functionName: cand.name,
      enabled: true,
      maxAmountBaseUnits: String(r.maxAmountBaseUnits).trim(),
      dailyMaxAmountBaseUnits: String(r.dailyMaxAmountBaseUnits).trim(),
      allowedTokens: [...r.allowedTokens],
      ...(r.maxSlippageBps !== undefined ? { maxSlippageBps: r.maxSlippageBps } : {}),
      ...(r.maxDeadlineSeconds !== undefined ? { maxDeadlineSeconds: r.maxDeadlineSeconds } : {}),
    });
  }

  const manifestContracts = input.contracts.map((c) => {
    const fixedIdx = fixed.indexOf(c);
    const t = fixedIdx >= 0 ? targets[fixedIdx] : undefined;
    const discovered = (c.discoveryMode ?? "fixed") === "discovered";
    return {
      contractId: c.contractId,
      label: c.label ?? t?.label ?? c.contractId,
      role: c.role,
      discoveryMode: discovered ? "discovered" : "fixed",
      abiDigest: t?.abiDigest ?? computeAbiDigest([]),
      abiVerified: t ? t.abiVerified : false,
      ...(t ? { proxyKind: t.proxyKind } : {}),
      ...(t?.implementationAddress ? { implementationAddress: t.implementationAddress } : {}),
      allowedReadSelectors: t ? [...t.readSelectors] : [],
      allowedWriteSelectors: discovered ? [] : [...(enabledByContract.get(c.contractId) ?? [])],
    };
  });

  const manifestCandidate = {
    schemaVersion: 1,
    protocolId: input.protocolId,
    protocolName: input.protocolName,
    publisher: input.publisher,
    manifestVersion: input.version,
    protocolVersionLabel: input.protocolVersionLabel,
    contracts: manifestContracts,
    addressesByNetwork,
    childRules: [...(input.childRules ?? [])],
    actions: [...(input.actions ?? [])],
    writeRules: manifestRules,
    ...(input.protocolDailyMaxAmountBaseUnits ? { protocolDailyMaxAmountBaseUnits: input.protocolDailyMaxAmountBaseUnits } : {}),
    allowPermit2TypedData: false,
  };
  const pm = parsePayswapProtocolManifest(manifestCandidate);
  if (pm.kind === "invalid") {
    return refused("invalid_protocol_manifest", pm.issues.map((i) => (i.path ? i.path + ": " : "") + i.message).join("; "));
  }

  const base = drafts[0]!;
  const baseContract = base.binding.contract!;
  const bindingTargets = fixed.map((c, i) => ({ ...targets[i]!, allowedWriteSelectors: [...(enabledByContract.get(c.contractId) ?? [])] }));
  const tokens = [...new Set([...baseContract.allowlistedTokens, ...allTokens])];
  const ownAddress = input.ownAddress && isAddress(input.ownAddress.trim())
    ? getAddress(input.ownAddress.trim())
    : "0x0000000000000000000000000000000000000000";
  if (input.ownAddress && !isAddress(input.ownAddress.trim())) {
    return refused("invalid_write_policy", "Own address must be a valid EVM address.");
  }
  const bindingCandidate = {
    ...base.binding,
    contract: {
      ...baseContract,
      contracts: bindingTargets,
      allowlistedTokens: tokens,
      ...(rules.length > 0
        ? {
            writePolicy: {
              unverifiedPolicy: "refuse_all" as const,
              ownAddress,
              allowedTokens: tokens,
              rules,
            },
          }
        : {}),
      protocolManifest: pm.manifest,
    },
  };
  const reparsed = parsePayswapAdapterBinding(new TextEncoder().encode(JSON.stringify(bindingCandidate)));
  if (reparsed.kind !== "valid" || reparsed.binding.schemaVersion !== 2) {
    return refused(
      "invalid_binding",
      reparsed.kind === "invalid" ? reparsed.issues.map((i) => i.path + ": " + i.detail).join("; ") : "invalid binding",
    );
  }
  const primaryBook = pm.manifest.addressesByNetwork[input.chainId] ?? {};
  for (let i = 0; i < fixed.length; i++) {
    const booked = primaryBook[fixed[i]!.contractId]?.address;
    if (!booked || booked.toLowerCase() !== targets[i]!.address.toLowerCase()) {
      return refused("invalid_protocol_manifest", "Address book for " + fixed[i]!.contractId + " on " + input.chainId + " does not match the inspected contract.");
    }
  }
  const bytes = canonicalizePayswapAdapterBinding(reparsed.binding);

  const finalCheck = parsePayswapAdapterBinding(bytes);
  if (finalCheck.kind !== "valid" || finalCheck.binding.schemaVersion !== 2 || !finalCheck.binding.contract?.protocolManifest) {
    return refused("invalid_binding", "protocol manifest was not preserved by canonicalization");
  }

  const definition = {
    ...base.definition,
    requestedOperations: [
      base.definition.requestedOperations.find((op) => op.profile === "contract-call-read-v1")!,
      ...(rules.length > 0
        ? [{
            operation: "transfers.create" as const,
            environment: "sandbox" as const,
            profile: "contract-call-write-v1" as const,
            inputFields: ["contractAddress", "functionName", "argsJson", "amountMinor", "currency"],
            outputFields: ["reference", "status", "amountMinor", "currency"],
          }]
        : []),
    ],
  };

  return {
    kind: "created",
    definition,
    binding: finalCheck.binding,
    bindingDigest: sha256PrefixedHex(bytes),
    manifestDigest: sha256PrefixedHex(canonicalizePayswapProtocolManifest(finalCheck.binding.contract!.protocolManifest!)),
    manifest: finalCheck.binding.contract!.protocolManifest!,
    contractAddress: bindingTargets[0]!.address,
    abiVerified: true,
  };
}
