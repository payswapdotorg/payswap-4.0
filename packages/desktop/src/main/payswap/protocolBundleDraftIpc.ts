import { getAddress, isAddress } from "viem";
import { encodeProviderDraft, inspectProviderDraft } from "@zcode/shared/payswap-provider-draft";
import type {
  PayswapContractAdapterChainOption,
  PayswapContractAdapterDraftRequest,
  PayswapContractAdapterDraftRefusalCode,
  PayswapContractAdapterDraftResponse,
  PayswapContractWriteRuleDraftInput,
} from "@zcode/shared/payswap";
import {
  createProtocolAdapterDraft,
  inspectProtocolContract,
  type PayswapContractHttpClient,
  type PayswapContractRpcClient,
} from "@zcode/services/node";

export async function handleProtocolBundleIpc(
  req: PayswapContractAdapterDraftRequest,
  deps: {
    chains: readonly PayswapContractAdapterChainOption[];
    parseChain: (chainId: string, chains: readonly PayswapContractAdapterChainOption[]) => PayswapContractAdapterChainOption | null;
    getHttp: () => PayswapContractHttpClient;
    getRpc: (chain: PayswapContractAdapterChainOption) => PayswapContractRpcClient;
    sourcifyBaseUrl?: string;
    explorerBaseUrl?: string;
    isPlainObject: (v: unknown) => v is Record<string, unknown>;
    isSwapLikeFunctionName: (name: string) => boolean;
    validateWriteRules: (
      rules: readonly PayswapContractWriteRuleDraftInput[],
      ownAddress?: string,
    ) => { readonly ok: true } | { readonly ok: false; readonly code: "unlimited_approval_forbidden" | "invalid_write_policy"; readonly message: string };
    normalizeTokens: (tokens: readonly string[], chainId: string) => string[];
    providerIdRe: RegExp;
    publisherRe: RegExp;
    semverRe: RegExp;
  },
): Promise<PayswapContractAdapterDraftResponse | null> {
  const { chains, parseChain, getHttp, getRpc, isPlainObject, isSwapLikeFunctionName, validateWriteRules, normalizeTokens } = deps;
  const options = { sourcifyBaseUrl: deps.sourcifyBaseUrl, explorerBaseUrl: deps.explorerBaseUrl };
  const PROVIDER_ID_RE = deps.providerIdRe;
  const PUBLISHER_RE = deps.publisherRe;
  const SEMVER_RE = deps.semverRe;
        if (req.kind === "protocolInspectContract") {
          const chain = parseChain(req.chainId, chains);
          if (!chain) {
            return { kind: "refused", code: "unsupported_chain", message: "Unsupported chain: " + req.chainId };
          }
          if (typeof req.contractAddress !== "string" || !isAddress(req.contractAddress.trim())) {
            return { kind: "refused", code: "invalid_contract_address", message: "Invalid EVM contract address" };
          }
          const inspected = await inspectProtocolContract({
            chainId: chain.id,
            contractAddress: getAddress(req.contractAddress.trim()),
            httpClient: getHttp(),
            rpcClient: getRpc(chain),
            sourcifyBaseUrl: options.sourcifyBaseUrl,
            explorerBaseUrl: options.explorerBaseUrl,
          });
          if (inspected.kind === "refused") {
            return {
              kind: "refused",
              code: (inspected.code === "invalid_contract_address" || inspected.code === "unverified_contract_refused" || inspected.code === "invalid_abi"
                ? inspected.code
                : "unavailable") as PayswapContractAdapterDraftRefusalCode,
              message: inspected.message,
            };
          }
          const c = inspected.contract;
          return {
            kind: "inspected",
            chainId: c.chainId,
            contractAddress: c.contractAddress,
            proxyKind: c.proxyKind as Extract<PayswapContractAdapterDraftResponse, { kind: "inspected" }>["proxyKind"],
            ...(c.implementationAddress ? { implementationAddress: c.implementationAddress } : {}),
            abiVerified: c.abiVerified,
            abiSource: c.abiSource as Extract<PayswapContractAdapterDraftResponse, { kind: "inspected" }>["abiSource"],
            ...(c.label ? { contractName: c.label } : {}),
            readFunctions: c.readFunctions.map((op) => ({ name: op.name, signature: op.signature, selector: op.selector, stateMutability: "view" as const })),
            events: [],
            writeCandidates: c.writeCandidates.map((cand) => ({
              name: cand.name,
              signature: cand.signature,
              selector: cand.selector,
              stateMutability: "nonpayable" as const,
              enabledByDefault: false as const,
              riskFlags: [],
              slippageRelevant: isSwapLikeFunctionName(cand.name),
            })),
          };
        }

        if (req.kind === "protocolExportDraft") {
          const chain = parseChain(req.chainId, chains);
          if (!chain) {
            return { kind: "refused", code: "unsupported_chain", message: "Unsupported chain: " + req.chainId };
          }
          if (!PROVIDER_ID_RE.test(req.providerId) || !PUBLISHER_RE.test(req.publisher) || !SEMVER_RE.test(req.version)) {
            return {
              kind: "refused",
              code: "invalid_provider_identity",
              message: "Provider ID must be <namespace>.<slug> (lowercase), publisher must be lowercase slug, and version must be semver (e.g. 1.0.0)",
            };
          }
          if (!Array.isArray(req.contracts) || req.contracts.length < 1 || req.contracts.length > 16) {
            return { kind: "refused", code: "invalid_protocol_manifest", message: "A protocol bundle must contain 1 to 16 contracts." };
          }
          if (!Array.isArray(req.writeRules) || req.writeRules.length > 64) {
            return { kind: "refused", code: "invalid_write_policy", message: "Invalid write rules" };
          }
          for (const rule of req.writeRules) {
            if (
              !isPlainObject(rule) ||
              typeof rule.contractId !== "string" ||
              typeof rule.selector !== "string" ||
              typeof rule.functionName !== "string" ||
              typeof rule.maxAmountBaseUnits !== "string" ||
              typeof rule.dailyMaxAmountBaseUnits !== "string" ||
              !Array.isArray(rule.allowedTokens) ||
              rule.allowedTokens.length > 64
            ) {
              return { kind: "refused", code: "invalid_write_policy", message: "Invalid write rule" };
            }
            for (const token of rule.allowedTokens) {
              const prefix = chain.id + "/erc20:";
              if (typeof token !== "string" || !token.trim().startsWith(prefix) || !isAddress(token.trim().slice(prefix.length))) {
                return {
                  kind: "refused",
                  code: "invalid_write_policy",
                  message: "Token allowlist must contain valid ERC-20 CAIP-19 identifiers on the selected chain",
                };
              }
            }
          }
          const ruleCheck = validateWriteRules(req.writeRules, req.ownAddress?.trim());
          if (!ruleCheck.ok) return { kind: "refused", code: ruleCheck.code, message: ruleCheck.message };
          if (req.writeRules.some((rule) => rule.functionName.trim().toLowerCase() === "setapprovalforall")) {
            return { kind: "refused", code: "unlimited_approval_forbidden", message: "NFT setApprovalForAll cannot be enabled" };
          }

          const normalizedWriteRules = req.writeRules.map((rule) => ({
            contractId: rule.contractId,
            selector: rule.selector,
            functionName: rule.functionName,
            maxAmountBaseUnits: rule.maxAmountBaseUnits,
            dailyMaxAmountBaseUnits: rule.dailyMaxAmountBaseUnits,
            allowedTokens: normalizeTokens(rule.allowedTokens, chain.id),
            ...(rule.maxSlippageBps !== undefined ? { maxSlippageBps: rule.maxSlippageBps } : {}),
            ...(rule.maxDeadlineSeconds !== undefined ? { maxDeadlineSeconds: rule.maxDeadlineSeconds } : {}),
          }));

          const created = await createProtocolAdapterDraft({
            chainId: chain.id,
            providerId: req.providerId,
            publisher: req.publisher,
            version: req.version,
            protocolId: req.protocolId,
            protocolName: req.protocolName,
            protocolVersionLabel: req.protocolVersionLabel,
            ...(req.ownAddress ? { ownAddress: req.ownAddress } : {}),
            contracts: req.contracts,
            ...(req.childRules ? { childRules: req.childRules } : {}),
            ...(req.actions ? { actions: req.actions } : {}),
            writeRules: normalizedWriteRules,
            ...(req.protocolDailyMaxAmountBaseUnits ? { protocolDailyMaxAmountBaseUnits: req.protocolDailyMaxAmountBaseUnits } : {}),
            httpClient: getHttp(),
            rpcClientForChain: (id) => {
              const option = parseChain(id, chains);
              return option ? getRpc(option) : null;
            },
            sourcifyBaseUrl: options.sourcifyBaseUrl,
            explorerBaseUrl: options.explorerBaseUrl,
          });
          if (created.kind === "refused") {
            const code = created.code;
            const allowed = ["unsupported_chain", "invalid_contract_address", "unverified_contract_refused", "invalid_write_policy", "unknown_write_function", "invalid_binding", "invalid_protocol_manifest", "unavailable"];
            return {
              kind: "refused",
              code: (allowed.includes(code) ? code : "invalid_protocol_manifest") as PayswapContractAdapterDraftRefusalCode,
              message: created.message,
            };
          }

          const inspectedDefinition = inspectProviderDraft(
            encodeProviderDraft({
              ...created.definition,
              requestedOperations: created.definition.requestedOperations.map((op: { inputFields: readonly string[]; outputFields: readonly string[] }) => ({
                ...op,
                inputFields: [...op.inputFields],
                outputFields: [...op.outputFields],
              })),
            } as unknown as Parameters<typeof encodeProviderDraft>[0]),
            { includeChainRail: true, includeContractAdapter: true },
          );
          if (inspectedDefinition.kind !== "ready") {
            return {
              kind: "refused",
              code: "invalid_provider_identity",
              message: "Invalid adapter definition. Use a non-reserved publisher and a provider ID under that publisher, for example community.my-protocol.",
            };
          }

          const unsignedExport = {
            schemaVersion: 1,
            unsigned: true,
            requiresReviewerSignature: true,
            protocolBundle: true,
            note: "Unsigned PaySwap protocol adapter draft. The multi-contract manifest is embedded inside binding.contract.protocolManifest and covered by bindingDigest + reviewer release.sig. PaySwap does not auto-sign or auto-install.",
            chainId: chain.id,
            contractAddress: created.contractAddress,
            abiVerified: true,
            definition: created.definition,
            binding: created.binding,
            bindingDigest: created.bindingDigest,
            manifestDigest: created.manifestDigest,
          };
          return {
            kind: "exported",
            filename: req.providerId + ".protocol-draft.review.json",
            draftJson: JSON.stringify(unsignedExport, null, 2),
            bindingDigest: created.bindingDigest,
            manifestDigest: created.manifestDigest,
            enabledWriteCount: normalizedWriteRules.length,
            contractCount: created.binding.contract?.contracts.length ?? 0,
          };
        }

  return null;
}
