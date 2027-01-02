import type { IpcMain } from "electron";
import { PAYSWAP_PRIVY_CHAIN_ID, PAYSWAP_PRIVY_LIVE_WRITES_ENV } from "@zcode/shared/payswap";
import type { PayswapEvmNetworkRegistry } from "@zcode/services/node";
import type { PrivyCredentialStore } from "./privyCredentialStore.js";
import { handleNetworkIpcRequest, isNetworkIpcRequest, resolveRegistryChainOptions } from "./networkRegistryIpc.js";
import { encodeProviderDraft, inspectProviderDraft } from "@zcode/shared/payswap-provider-draft";
import { getAddress, isAddress } from "viem";
import {
  canonicalizePayswapAdapterBinding,
  derivePayswapTrustedAppOrigins,
  evaluatePayswapApprovalSender,
  mapPayswapDesktopApprovalSender,
  parsePayswapAdapterBinding,
  sha256PrefixedHex,
  PAYSWAP_CONTRACT_ADAPTER_CHAINS,
  PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  type PayswapContractAdapterChainOption,
  type PayswapContractAdapterDraftRequest,
  type PayswapContractAdapterDraftResponse,
  type PayswapContractAdapterDraftRefusalCode,
  type PayswapContractWriteRule,
  type PayswapContractWriteRuleDraftInput,
  type PayswapExtensionProviderId,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
  createContractAdapterDraftFromAddress,
  createProtocolAdapterDraft,
  inspectProtocolContract,
  getReviewedStaticCallReadSelectors,
  createFetchContractHttpClient,
  createJsonRpcContractClient,
  type PayswapContractHttpClient,
  type PayswapContractRpcClient,
} from "@zcode/services/node";

const UNLIMITED_APPROVAL_THRESHOLD = 1n << 255n;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,77}$/;

// Only Base Sepolia entries reviewed in the chain-rail catalogue are offered.
const REVIEWED_CHAINS: readonly PayswapContractAdapterChainOption[] = Object.freeze(
  PAYSWAP_CONTRACT_ADAPTER_CHAINS.filter((chain) => {
    const rail = PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail;
    return chain.id === rail.chainId && chain.defaultTokenCaip19 === rail.asset &&
      rail.infrastructure.includes(new URL(chain.rpcUrl).hostname);
  }),
);

function recipientParameter(inputs: readonly { readonly name?: string; readonly type: string }[]): string | undefined {
  const candidates = inputs.filter((p) => p.type === "address" && typeof p.name === "string" && /^(to|_to|recipient|_recipient|receiver|_receiver|destination|dst)$/i.test(p.name));
  return candidates.length === 1 ? candidates[0]!.name : undefined;
}
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}\.[a-z0-9][a-z0-9-]{1,31}$/;
const PUBLISHER_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function isSwapLikeFunctionName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes("swap") ||
    lower.includes("exchange") ||
    lower.includes("trade") ||
    lower.includes("exactinput") ||
    lower.includes("exactoutput") ||
    lower.includes("multicall")
  );
}

function validateWriteRules(
  rules: readonly PayswapContractWriteRuleDraftInput[],
  ownAddress?: string,
): { readonly ok: true } | { readonly ok: false; readonly code: "unlimited_approval_forbidden" | "invalid_write_policy"; readonly message: string } {
  for (const rule of rules) {
    const fnLower = rule.functionName.trim().toLowerCase();
    if (fnLower === "setapprovalforall") {
      return {
        ok: false,
        code: "unlimited_approval_forbidden",
        message: "Unlimited NFT setApprovalForAll is unconditionally forbidden in PaySwap contract adapters",
      };
    }

    const maxStr = rule.maxAmountBaseUnits.trim();
    const dailyStr = rule.dailyMaxAmountBaseUnits.trim();
    if (
      (fnLower === "approve" || fnLower === "increaseallowance") &&
      (maxStr.toUpperCase() === "MAX_UINT256" || dailyStr.toUpperCase() === "MAX_UINT256")
    ) {
      return {
        ok: false,
        code: "unlimited_approval_forbidden",
        message: `Unlimited ERC-20 approval on "${rule.functionName}" is forbidden; set an exact bounded cap`,
      };
    }

    if (!POSITIVE_INT_RE.test(maxStr) || !POSITIVE_INT_RE.test(dailyStr)) {
      return {
        ok: false,
        code: "invalid_write_policy",
        message: `Write rule "${rule.functionName}" requires positive integer per-call and daily base-unit caps`,
      };
    }

    const maxVal = BigInt(maxStr);
    const dailyVal = BigInt(dailyStr);

    if (
      (fnLower === "approve" || fnLower === "increaseallowance") &&
      (maxVal >= UNLIMITED_APPROVAL_THRESHOLD || dailyVal >= UNLIMITED_APPROVAL_THRESHOLD)
    ) {
      return {
        ok: false,
        code: "unlimited_approval_forbidden",
        message: `Approval cap on "${rule.functionName}" is >= 2^255 (unlimited approval forbidden)`,
      };
    }

    if (dailyVal < maxVal) {
      return {
        ok: false,
        code: "invalid_write_policy",
        message: `Daily limit for "${rule.functionName}" must be >= per-call limit`,
      };
    }

    if (rule.maxSlippageBps !== undefined) {
      if (
        !Number.isInteger(rule.maxSlippageBps) ||
        rule.maxSlippageBps < 1 ||
        rule.maxSlippageBps > 5000
      ) {
        return {
          ok: false,
          code: "invalid_write_policy",
          message: `Max slippage for "${rule.functionName}" must be an integer between 1 and 5000 bps`,
        };
      }
    }

    if (rule.recipientMustBeOwnAddress && (!ownAddress || !isAddress(ownAddress))) {
      return {
        ok: false,
        code: "invalid_write_policy",
        message: `Rule "${rule.functionName}" requires recipient === own address, so a valid own address must be provided`,
      };
    }
  }
  return { ok: true };
}


function normalizeToken(token: string, chainId: string): string {
  return chainId + "/erc20:" + getAddress(token.trim().slice((chainId + "/erc20:").length));
}
function normalizeTokens(tokens: readonly string[], chainId: string): string[] {
  return [...new Set(tokens.map((t) => normalizeToken(t, chainId)))];
}

function parseChain(
  chainId: string,
  chains: readonly PayswapContractAdapterChainOption[],
): PayswapContractAdapterChainOption | null {
  return chains.find((c) => c.id === chainId) ?? null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Installs the opt-in "Create from contract address" Settings IPC handler.
 * Enforces the same main-window origin/pathname guard as adapterInstallIpc.
 * Never auto-signs or auto-installs adapters.
 */
export function installContractAdapterDraftIpc(options: {
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  getMainWindowFrameUrl: () => string;
  isEnabled?: () => boolean;
  chains?: readonly PayswapContractAdapterChainOption[];
  createHttpClient?: () => PayswapContractHttpClient;
  createRpcClient?: (chain: PayswapContractAdapterChainOption) => PayswapContractRpcClient;
  sourcifyBaseUrl?: string;
  explorerBaseUrl?: string;
  privyCredentialStore?: PrivyCredentialStore;
  networkRegistry?: PayswapEvmNetworkRegistry;
}) {
  const isEnabled =
    options.isEnabled ?? (() => process.env[PAYSWAP_CONTRACT_ADAPTER_UI_ENV] === "1");
  const fallbackChains = options.chains ?? REVIEWED_CHAINS;
  const getChains = () => resolveRegistryChainOptions(options.networkRegistry, fallbackChains);
  const getHttp = options.createHttpClient ?? (() => createFetchContractHttpClient());
  const getRpc = options.createRpcClient ?? ((chain) => createJsonRpcContractClient(chain.rpcUrl));

  options.ipcMain.handle(
    PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL,
    async (event, payload: unknown): Promise<PayswapContractAdapterDraftResponse> => {
      try {
        const sender = mapPayswapDesktopApprovalSender(event);
        const trusted = options.getMainWindowFrameUrl();
        const verdict = evaluatePayswapApprovalSender({
          sender,
          trustedAppOrigins: derivePayswapTrustedAppOrigins(trusted),
        });
        if (
          verdict.status === "rejected" ||
          new URL(sender.frameUrl).pathname !== new URL(trusted).pathname
        ) {
          return {
            kind: "refused",
            code: "unauthorized_origin",
            message: "Unauthorized IPC origin",
          };
        }

        if (!isPlainObject(payload) || typeof payload.kind !== "string") {
          return {
            kind: "refused",
            code: "unavailable",
            message: "Invalid request payload",
          };
        }

        const req = payload as unknown as PayswapContractAdapterDraftRequest;
        const enabled = isEnabled();
        const chains = getChains();

        if (isNetworkIpcRequest(req)) {
          if (!enabled) {
            return {
              kind: "refused",
              code: "disabled",
              message: `Smart-contract adapter UI is disabled. Set ${PAYSWAP_CONTRACT_ADAPTER_UI_ENV}=1 to enable.`,
            };
          }
          return handleNetworkIpcRequest(req, options.networkRegistry);
        }

        if (req.kind === "privyStatus") {
          if (!options.privyCredentialStore) {
            return {
              kind: "privyStatus",
              status: {
                configured: false,
                appSecretStored: false,
                authKeyStored: false,
                chainId: PAYSWAP_PRIVY_CHAIN_ID,
                liveWritesEnabled: process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1",
                custodianAvailable: false,
              },
            };
          }
          return { kind: "privyStatus", status: await options.privyCredentialStore.getStatus() };
        }

        if (req.kind === "privySaveAndCheck") {
          if (!options.privyCredentialStore) {
            return {
              kind: "privyCheckResult",
              ok: false,
              code: "custodian_unavailable",
              message: "PaySwap's secure key store is not configured in this host.",
              status: {
                configured: false,
                appSecretStored: false,
                authKeyStored: false,
                chainId: PAYSWAP_PRIVY_CHAIN_ID,
                liveWritesEnabled: process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1",
                custodianAvailable: false,
              },
            };
          }
          const result = await options.privyCredentialStore.saveAndCheck({
            appId: typeof req.appId === "string" ? req.appId : "",
            appSecret: typeof req.appSecret === "string" ? req.appSecret : "",
            authPrivateKey: typeof req.authPrivateKey === "string" ? req.authPrivateKey : "",
          });
          return result.ok
            ? {
                kind: "privyCheckResult",
                ok: true,
                walletCount: result.walletCount,
                message: result.message,
                status: result.status,
              }
            : {
                kind: "privyCheckResult",
                ok: false,
                code: result.code,
                message: result.message,
                status: result.status,
              };
        }

        if (req.kind === "privyManagedSendOtp") {
          if (!options.privyCredentialStore) {
            return {
              kind: "privyManagedOtpSent",
              ok: false,
              code: "invalid_input",
              message: "PaySwap-run Privy App ID is not configured in this host.",
            };
          }
          const r = await options.privyCredentialStore.sendManagedEmailOtp(
            typeof req.email === "string" ? req.email : "",
          );
          return r.ok
            ? { kind: "privyManagedOtpSent", ok: true, challengeId: r.challengeId, message: r.message }
            : { kind: "privyManagedOtpSent", ok: false, code: r.code, message: r.message };
        }

        if (req.kind === "privyManagedVerifyOtp") {
          if (!options.privyCredentialStore) {
            return {
              kind: "privyManagedVerified",
              ok: false,
              code: "invalid_input",
              message: "PaySwap-run Privy App ID is not configured in this host.",
              status: {
                configured: false,
                appSecretStored: false,
                authKeyStored: false,
                chainId: PAYSWAP_PRIVY_CHAIN_ID,
                liveWritesEnabled: process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1",
                custodianAvailable: false,
                managedAppConfigured: false,
              },
            };
          }
          const r = await options.privyCredentialStore.verifyManagedEmailOtp({
            challengeId: typeof req.challengeId === "string" ? req.challengeId : "",
            email: typeof req.email === "string" ? req.email : "",
            code: typeof req.code === "string" ? req.code : "",
          });
          return r.ok
            ? { kind: "privyManagedVerified", ok: true, status: r.status, message: r.message }
            : { kind: "privyManagedVerified", ok: false, code: r.code, message: r.message, status: r.status };
        }

                if (req.kind === "privyClearCredentials") {
          if (!options.privyCredentialStore) {
            return {
              kind: "privyCleared",
              status: {
                configured: false,
                appSecretStored: false,
                authKeyStored: false,
                chainId: PAYSWAP_PRIVY_CHAIN_ID,
                liveWritesEnabled: process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1",
                custodianAvailable: false,
              },
            };
          }
          return {
            kind: "privyCleared",
            status: await options.privyCredentialStore.clearCredentials(),
          };
        }

        if (req.kind === "status") {
          return {
            kind: "status",
            enabled,
            chains: enabled ? chains : [],
          };
        }

        if (!enabled) {
          return {
            kind: "refused",
            code: "disabled",
            message: `Smart-contract adapter authoring is disabled. Set ${PAYSWAP_CONTRACT_ADAPTER_UI_ENV}=1 to enable.`,
          };
        }

        if (req.kind === "inspect") {
          const chain = parseChain(req.chainId, chains);
          if (!chain) {
            return {
              kind: "refused",
              code: "unsupported_chain",
              message: `Unsupported chain: ${req.chainId}. Only Base Sepolia is currently supported.`,
            };
          }
          if (typeof req.contractAddress !== "string" || !isAddress(req.contractAddress.trim())) {
            return {
              kind: "refused",
              code: "invalid_contract_address",
              message: "Enter a valid EIP-55 checksummed or lowercase 0x EVM contract address",
            };
          }
          const checksummed = getAddress(req.contractAddress.trim());
          const result = await createContractAdapterDraftFromAddress({
            chainId: chain.id,
            contractAddress: checksummed,
            providerId: "draft-preview.contract-inspect" as PayswapExtensionProviderId,
            publisher: "draft-preview",
            verificationPolicy: req.verificationPolicy ?? "require-verified",
            staticCallReadSelectors: getReviewedStaticCallReadSelectors(chain.id, checksummed),
            enabledWriteFunctions: [],
            httpClient: getHttp(),
            rpcClient: getRpc(chain),
            sourcifyBaseUrl: options.sourcifyBaseUrl,
            explorerBaseUrl: options.explorerBaseUrl,
          });
          if (result.kind === "refused") {
            return {
              kind: "refused",
              code: result.code,
              message: result.message,
            };
          }
          const { draft } = result;
          const proxyResolvedDifferent =
            draft.proxyResolution.resolvedAddress.toLowerCase() !==
            draft.proxyResolution.proxyAddress.toLowerCase();
          return {
            kind: "inspected",
            chainId: chain.id,
            contractAddress: checksummed,
            proxyKind: draft.proxyResolution.proxyKind,
            ...(proxyResolvedDifferent
              ? { implementationAddress: draft.proxyResolution.resolvedAddress }
              : {}),
            abiVerified: draft.abiVerified,
            abiSource: draft.abiSource,
            ...(draft.binding.contract?.contracts[0]?.label
              ? { contractName: draft.binding.contract.contracts[0].label }
              : {}),
            readFunctions: draft.classification.readOperations.map((op) => ({
              name: op.name,
              signature: op.signature,
              selector: op.selector,
              stateMutability: op.stateMutability,
              ...(op.staticCallOnly ? { staticCallOnly: true as const } : {}),
            })),
            events: draft.classification.events.map((ev) => ({
              name: ev.name,
              signature: ev.signature,
              topic0: ev.topic0,
              indexedAddressParams: ev.inputs
                .filter(
                  (inp) =>
                    "indexed" in inp && (inp as { indexed?: boolean }).indexed === true &&
                    inp.type === "address" &&
                    typeof inp.name === "string" &&
                    inp.name.length > 0,
                )
                .map((inp) => inp.name as string),
            })),
            writeCandidates: draft.classification.writeCandidates.map((cand) => ({
              name: cand.name,
              signature: cand.signature,
              selector: cand.selector,
              stateMutability: cand.stateMutability,
              enabledByDefault: false as const,
              riskFlags: [...cand.riskFlags],
              slippageRelevant: isSwapLikeFunctionName(cand.name),
              ...(recipientParameter(cand.inputs) ? { recipientParam: recipientParameter(cand.inputs) } : {}),
            })),
          };
        }

        if (req.kind === "exportDraft") {
          const chain = parseChain(req.chainId, chains);
          if (!chain) {
            return {
              kind: "refused",
              code: "unsupported_chain",
              message: `Unsupported chain: ${req.chainId}`,
            };
          }
          if (typeof req.contractAddress !== "string" || !isAddress(req.contractAddress.trim())) {
            return {
              kind: "refused",
              code: "invalid_contract_address",
              message: "Invalid EVM contract address",
            };
          }
          if (
            !PROVIDER_ID_RE.test(req.providerId) ||
            !PUBLISHER_RE.test(req.publisher) ||
            !SEMVER_RE.test(req.version)
          ) {
            return {
              kind: "refused",
              code: "invalid_provider_identity",
              message:
                "Provider ID must be <namespace>.<slug> (lowercase), publisher must be lowercase slug, and version must be semver (e.g. 1.0.0)",
            };
          }
          if (req.ownAddress && !isAddress(req.ownAddress.trim())) {
            return {
              kind: "refused",
              code: "invalid_write_policy",
              message: "Own address must be a valid EVM address",
            };
          }

          if (!Array.isArray(req.enabledWrites) || req.enabledWrites.length > 256) {
            return { kind: "refused", code: "invalid_write_policy", message: "Invalid write rules" };
          }
          const enabledWrites = req.enabledWrites;
          for (const rule of enabledWrites) {
            if (
              !isPlainObject(rule) ||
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
              if (
                typeof token !== "string" ||
                !token.trim().startsWith(prefix) ||
                !isAddress(token.trim().slice(prefix.length))
              ) {
                return {
                  kind: "refused",
                  code: "invalid_write_policy",
                  message: "Token allowlist must contain valid ERC-20 CAIP-19 identifiers on the selected chain",
                };
              }
            }
          }
          if (new Set(enabledWrites.map((w) => w.selector.toLowerCase())).size !== enabledWrites.length) {
            return { kind: "refused", code: "invalid_write_policy", message: "Duplicate write rules are not allowed" };
          }
          const ruleCheck = validateWriteRules(enabledWrites, req.ownAddress?.trim());
          if (!ruleCheck.ok) {
            return {
              kind: "refused",
              code: ruleCheck.code,
              message: ruleCheck.message,
            };
          }

          const checksummed = getAddress(req.contractAddress.trim());
          const allTokens = new Set<string>();
          for (const rule of enabledWrites) {
            for (const tok of rule.allowedTokens) {
              allTokens.add(normalizeToken(tok, chain.id));
            }
          }

          const result = await createContractAdapterDraftFromAddress({
            chainId: chain.id,
            contractAddress: checksummed,
            providerId: req.providerId as PayswapExtensionProviderId,
            publisher: req.publisher,
            version: req.version,
            ...(req.label ? { label: req.label } : {}),
            ...(req.ownAddress ? { ownAddress: getAddress(req.ownAddress.trim()) } : {}),
            verificationPolicy: "require-verified",
            staticCallReadSelectors: getReviewedStaticCallReadSelectors(chain.id, checksummed),
            enabledWriteFunctions: enabledWrites.map((w) => w.selector),
            allowlistedTokens: [...allTokens],
            ...(Array.isArray(req.alertEventTopics) && req.alertEventTopics.length > 0
              ? { alertEventTopics: req.alertEventTopics }
              : {}),
            httpClient: getHttp(),
            rpcClient: getRpc(chain),
            sourcifyBaseUrl: options.sourcifyBaseUrl,
            explorerBaseUrl: options.explorerBaseUrl,
          });
          if (result.kind === "refused") {
            return {
              kind: "refused",
              code: result.code,
              message: result.message,
            };
          }

          const { draft } = result;
          const inspectedDefinition = inspectProviderDraft(
            encodeProviderDraft({ ...draft.definition, requestedOperations: draft.definition.requestedOperations.map((op) => ({
              ...op, inputFields: [...op.inputFields], outputFields: [...op.outputFields],
            })) } as Parameters<typeof encodeProviderDraft>[0]),
            { includeChainRail: true, includeContractAdapter: true },
          );
          if (inspectedDefinition.kind !== "ready") {
            return {
              kind: "refused",
              code: "invalid_provider_identity",
              message: "Invalid adapter definition. Use a non-reserved publisher and a provider ID under that publisher, for example community.my-contract.",
            };
          }
          if (draft.classification.writeCandidates.some((c) =>
            c.name.toLowerCase() === "setapprovalforall" &&
            enabledWrites.some((w) => w.selector.toLowerCase() === c.selector.toLowerCase()))) {
            return { kind: "refused", code: "unlimited_approval_forbidden", message: "NFT setApprovalForAll cannot be enabled" };
          }
          const normalizedRules = new Map<string, PayswapContractWriteRule>();
          for (const w of enabledWrites) {
            const cand = draft.classification.writeCandidates.find(
              (c) => c.selector.toLowerCase() === w.selector.toLowerCase(),
            );
            if (!cand || cand.name !== w.functionName) {
              return {
                kind: "refused",
                code: "unknown_write_function",
                message: "Write rule does not match the verified contract ABI",
              };
            }
            const recipient = recipientParameter(cand.inputs);
            if (w.recipientMustBeOwnAddress && !recipient) {
              return {
                kind: "refused",
                code: "invalid_write_policy",
                message: `Function "${cand.name}" has no supported recipient address parameter`,
              };
            }
            normalizedRules.set(cand.selector, {
              enabled: true,
              selector: cand.selector,
              functionName: cand.name,
              maxAmountBaseUnits: w.maxAmountBaseUnits.trim(),
              dailyMaxAmountBaseUnits: w.dailyMaxAmountBaseUnits.trim(),
              allowedTokens: normalizeTokens(w.allowedTokens, chain.id),
              ...(w.maxSlippageBps !== undefined ? { maxSlippageBps: w.maxSlippageBps } : {}),
              ...(w.recipientMustBeOwnAddress && recipient
                ? { argumentConstraints: [{ paramName: recipient, kind: "must_equal_own_address" as const }] }
                : {}),
            });
          }
          const signedWritePolicy = {
            unverifiedPolicy: draft.writePolicyTemplate.unverifiedPolicy,
            ownAddress: req.ownAddress ? getAddress(req.ownAddress.trim()) : draft.writePolicyTemplate.ownAddress,
            allowedTokens: [...allTokens],
            rules: [...normalizedRules.values()],
          };
          const bindingWithSignedPolicy = {
            ...draft.binding,
            contract: draft.binding.contract
              ? {
                  ...draft.binding.contract,
                  ...(enabledWrites.length > 0 ? { writePolicy: signedWritePolicy } : {}),
                }
              : undefined,
          };
          const finalBindingBytes = canonicalizePayswapAdapterBinding(bindingWithSignedPolicy);
          const finalBindingCheck = parsePayswapAdapterBinding(finalBindingBytes);
          if (finalBindingCheck.kind !== "valid" || finalBindingCheck.binding.schemaVersion !== 2) {
            return {
              kind: "refused",
              code: "invalid_binding",
              message: finalBindingCheck.kind === "invalid"
                ? finalBindingCheck.issues.map((i) => `${i.path}: ${i.detail}`).join("; ")
                : "invalid signed binding with writePolicy",
            };
          }
          const finalBindingDigest = sha256PrefixedHex(finalBindingBytes);

          const unsignedExport = {
            schemaVersion: 1,
            unsigned: true,
            requiresReviewerSignature: true,
            note: "Unsigned PaySwap smart-contract adapter draft. Per-function writePolicy is embedded inside binding.contract and covered by bindingDigest + reviewer release.sig. PaySwap does not auto-sign or auto-install.",
            chainId: chain.id,
            contractAddress: checksummed,
            proxyResolution: draft.proxyResolution,
            abiVerified: draft.abiVerified,
            abiSource: draft.abiSource,
            definition: draft.definition,
            binding: finalBindingCheck.binding,
            bindingDigest: finalBindingDigest,
          };

          return {
            kind: "exported",
            filename: `${req.providerId}.contract-draft.review.json`,
            draftJson: JSON.stringify(unsignedExport, null, 2),
            bindingDigest: finalBindingDigest,
            enabledWriteCount: enabledWrites.length,
          };
        }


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

        return {
          kind: "refused",
          code: "unavailable",
          message: "Unsupported request kind",
        };
      } catch {
        return {
          kind: "refused",
          code: "unavailable",
          message: "Contract adapter service unavailable",
        };
      }
    },
  );

  return () => {
    options.ipcMain.removeHandler(PAYSWAP_CONTRACT_ADAPTER_DRAFT_CHANNEL);
  };
}
