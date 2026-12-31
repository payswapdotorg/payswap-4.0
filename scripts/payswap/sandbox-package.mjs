// Run after building shared and services. This offline tool accepts public material
// and detached signatures only. It cannot trust a key on behalf of the desktop.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalizePayswapAdapterBinding,
  parsePayswapAdapterBinding,
  PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION,
  PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
  compilePayswapInstalledRelease,
  describePayswapInstalledWrites,
  parsePayswapReleasePolicy,
  parsePayswapReleaseTrustAnchor,
  verifyPayswapReleaseBundle,
} from "../../packages/shared/dist/payswap/index.js";
import {
  baseSepoliaUniswapQuoterSandboxDefinition, baseSepoliaUsdcContractSandboxDefinition, baseSepoliaUsdcSandboxDefinition, encodeProviderDraft, inspectProviderDraft, paypalSandboxDefinition, paystackSandboxDefinition,
} from "../../packages/shared/dist/payswap/provider-draft.js";
import {
  PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES, PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
  PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS,
} from "../../packages/services/dist/payswap/sandboxAdapterCatalogue.js";
import {
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES,
  PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS,
} from "../../packages/services/dist/payswap/chainRailCatalogue.js";
import {
  PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES,
  PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS,
} from "../../packages/services/dist/payswap/contractAdapter/contractCatalogue.js";

const providers = [
  { draft: paypalSandboxDefinition(), binding: PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
    scopes: ["payments.read", "checkouts.create", "orders.capture", "refunds.create"], region: "US", maximum: 4000,
    catalogueVersion: PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION, allowChainRail: false, catalogue: PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS },
  { draft: paystackSandboxDefinition(), binding: PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
    scopes: ["payments.read", "checkouts.create", "refunds.create"], region: "GH", maximum: 50000,
    catalogueVersion: PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION, allowChainRail: false, catalogue: PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS },
  { draft: baseSepoliaUsdcSandboxDefinition(), binding: PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES,
    scopes: ["chain.read", "payment-requests.create", "returns.create"], region: "GH", maximum: 4000,
    catalogueVersion: PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION, allowChainRail: true, allowContractAdapter: false, catalogue: PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS },
  { draft: baseSepoliaUsdcContractSandboxDefinition(), binding: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES,
    scopes: ["contract.read", "contract.write"], region: "GH", maximum: 5000,
    catalogueVersion: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION, allowChainRail: true, allowContractAdapter: true, catalogue: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS },
  { draft: baseSepoliaUniswapQuoterSandboxDefinition(), binding: PAYSWAP_BASE_SEPOLIA_UNISWAP_QUOTER_BINDING_BYTES,
    scopes: ["contract.read"], region: "GH", maximum: 5000,
    catalogueVersion: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION, allowChainRail: true, allowContractAdapter: true, catalogue: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS },
];

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function read(file) {
  const info = statSync(file);
  check(info.isFile() && info.size > 0 && info.size <= 65536, "Invalid or oversized input.");
  return readFileSync(file);
}
function equalBytes(a, b) {
  return Buffer.from(a).equals(Buffer.from(b));
}
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const b64 = bytes => Buffer.from(bytes).toString("base64");
const fresh = (file, data) => writeFileSync(file, data, { flag: "wx" });

function releaseFiles(definition, terms) {
  const match = providers.find(p => equalBytes(definition, encodeProviderDraft(p.draft)));
  check(match && inspectProviderDraft(definition, { includeChainRail: match.allowChainRail, includeContractAdapter: match.allowContractAdapter === true }).kind === "ready",
    "Expected an exact PayPal Sandbox, Paystack Test, Base Sepolia USDC, or Base Sepolia Smart-Contract export. Review any edited definition separately.");
  const { draft, binding, scopes, region, maximum, catalogueVersion, allowChainRail, allowContractAdapter = false, catalogue } = match;
  const { revision, issuedAt, expiresAt, publisherKey, maxAmountMinor } = terms;
  check(typeof maxAmountMinor === "string" && /^[1-9][0-9]*$/.test(maxAmountMinor)
    && Number(maxAmountMinor) <= maximum, "Amount limit exceeds this sandbox journey.");
  const policy = Buffer.from(JSON.stringify({
    schemaVersion: 1, decision: "approve", providerId: draft.providerId, publisher: draft.publisher,
    version: draft.version, definitionDigest: sha(definition), bindingDigest: sha(binding),
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION, catalogueVersion,
    platforms: ["win32"], mode: "sandbox", regions: [region], scopes,
    operations: draft.requestedOperations.map(({ operation, profile }) => ({ operation, profile })),
    limits: { maxAmountMinor }, publisherKey, revision, issuedAt, expiresAt,
  }, null, 2) + "\n");
  check(parsePayswapReleasePolicy(policy).kind === "valid", "Invalid approval terms or publisher key.");
  return { policy, binding, allowChainRail, allowContractAdapter, catalogue };
}


function plain(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contractReviewRelease(bundle, terms) {
  check(plain(bundle) && bundle.schemaVersion === 1 && bundle.unsigned === true &&
    bundle.requiresReviewerSignature === true && bundle.abiVerified === true,
    "Invalid unsigned smart-contract review export.");
  const definition = Buffer.from(encodeProviderDraft(bundle.definition));
  const inspected = inspectProviderDraft(definition, { includeChainRail: true, includeContractAdapter: true });
  check(inspected.kind === "ready", "Invalid contract adapter definition.");
  const parsed = parsePayswapAdapterBinding(Buffer.from(JSON.stringify(bundle.binding ?? null)));
  check(parsed.kind === "valid" && parsed.binding.schemaVersion === 2 && parsed.binding.contract,
    "Invalid contract adapter binding.");
  const bindingObj = parsed.binding;
  const binding = Buffer.from(canonicalizePayswapAdapterBinding(bindingObj));
  const draft = inspected.definition;
  check(bindingObj.providerId === draft.providerId &&
    bindingObj.rail.chainId === "eip155:84532" && bundle.chainId === bindingObj.rail.chainId &&
    bundle.bindingDigest === "sha256:" + sha(binding),
    "Contract draft identity, chain or binding digest does not match.");
  check(bindingObj.rail.infrastructure.every(host => host === "sepolia.base.org" || host === "sourcify.dev"),
    "Contract draft names an unapproved infrastructure host.");
  const contract = bindingObj.contract;
  check(contract.environment === "testnet" && contract.verificationPolicy === "require-verified" &&
    contract.contracts.length === 1 && contract.contracts[0].abiVerified === true,
    "Only verified Base Sepolia contract drafts can be reviewed.");
  const target = contract.contracts[0];
  check(typeof bundle.contractAddress === "string" && bundle.contractAddress.toLowerCase() === target.address.toLowerCase(),
    "Contract address does not match the binding.");
  const wp = bundle.writePolicy;
  check(plain(wp) && wp.unverifiedPolicy === "refuse_all" && Array.isArray(wp.rules) &&
    Array.isArray(wp.allowedTokens), "Invalid contract write policy.");
  check(JSON.stringify(wp.allowedTokens) === JSON.stringify(contract.allowlistedTokens),
    "Write policy token allowlist does not match the binding.");
  check(wp.rules.every(rule => plain(rule) && typeof rule.enabled === "boolean"), "Invalid contract write rule.");
  const enabled = wp.rules.filter(rule => rule.enabled);
  const selectors = enabled.map(rule => String(rule.selector).toLowerCase());
  check(new Set(selectors).size === selectors.length &&
    JSON.stringify([...selectors].sort()) === JSON.stringify(target.allowedWriteSelectors.map(x => x.toLowerCase()).sort()),
    "Enabled write rules do not match the binding.");
  const positive = value => typeof value === "string" && /^[1-9][0-9]{0,77}$/.test(value);
  for (const rule of enabled) {
    check(typeof rule.functionName === "string" && positive(rule.maxAmountBaseUnits) &&
      positive(rule.dailyMaxAmountBaseUnits) &&
      BigInt(rule.dailyMaxAmountBaseUnits) >= BigInt(rule.maxAmountBaseUnits), "Invalid contract write limits.");
    const fn = rule.functionName.toLowerCase();
    check(fn !== "setapprovalforall", "NFT setApprovalForAll cannot be enabled.");
    if (fn === "approve" || fn === "increaseallowance") {
      check(BigInt(rule.maxAmountBaseUnits) < (1n << 255n) && BigInt(rule.dailyMaxAmountBaseUnits) < (1n << 255n),
        "Unlimited token approvals are forbidden.");
    }
    check(Array.isArray(rule.allowedTokens) && rule.allowedTokens.every(token => contract.allowlistedTokens.includes(token)),
      "Write rule contains a token outside the binding allowlist.");
  }
  const hasWrites = draft.requestedOperations.some(op => op.profile === "contract-call-write-v1");
  check(draft.requestedOperations.every(op => op.profile === "contract-call-read-v1" || op.profile === "contract-call-write-v1") &&
    hasWrites === (enabled.length > 0), "Requested operations do not match the contract write rules.");
  const { revision, issuedAt, expiresAt, publisherKey, maxAmountMinor } = terms;
  check(typeof maxAmountMinor === "string" && /^[1-9][0-9]*$/.test(maxAmountMinor) && Number(maxAmountMinor) <= 5000,
    "Amount limit exceeds this sandbox journey.");
  const policy = Buffer.from(JSON.stringify({
    schemaVersion: 1, decision: "approve", providerId: draft.providerId, publisher: draft.publisher,
    version: draft.version, definitionDigest: sha(definition), bindingDigest: sha(binding),
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION, catalogueVersion: PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION,
    platforms: ["win32"], mode: "sandbox", regions: ["GH"],
    scopes: hasWrites ? ["contract.read", "contract.write"] : ["contract.read"],
    operations: draft.requestedOperations.map(({ operation, profile }) => ({ operation, profile })),
    limits: { maxAmountMinor }, publisherKey, revision, issuedAt, expiresAt,
  }, null, 2) + "\n");
  check(parsePayswapReleasePolicy(policy).kind === "valid", "Invalid approval terms or publisher key.");
  const catalogue = [{
    ...PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS[0],
    providerId: draft.providerId,
    bindingDigest: sha(binding),
    service: target.label,
  }];
  return { definition, binding, policy, catalogue, allowChainRail: true, allowContractAdapter: true };
}

export function prepareContractDraft(exportPath, termsPath, directory) {
  const input = read(exportPath);
  const terms = JSON.parse(read(termsPath));
  check(plain(terms) && Object.keys(terms).sort().join(",") === "expiresAt,issuedAt,maxAmountMinor,publisherKey,revision",
    "Supply only the five public review terms.");
  const bundle = JSON.parse(input);
  const { definition, binding, policy, catalogue } = contractReviewRelease(bundle, terms);
  mkdirSync(directory);
  fresh(join(directory, "definition.json"), definition);
  fresh(join(directory, "binding.json"), binding);
  fresh(join(directory, "policy.json"), policy);
  fresh(join(directory, "write-policy.json"), JSON.stringify(bundle.writePolicy, null, 2) + "\n");
  fresh(join(directory, "host-catalogue.json"), JSON.stringify(catalogue, null, 2) + "\n");
  fresh(join(directory, "contract-review.json"), input);
  return { definitionDigest: sha(definition), bindingDigest: sha(binding), policyDigest: sha(policy) };
}

export function prepare(exportPath, termsPath, directory) {
  let candidate;
  try { candidate = JSON.parse(read(exportPath)); } catch { candidate = null; }
  if (plain(candidate) && candidate.unsigned === true && candidate.binding && candidate.definition) {
    return prepareContractDraft(exportPath, termsPath, directory);
  }
  const definition = read(exportPath);
  const terms = JSON.parse(read(termsPath));
  check(Object.keys(terms).sort().join(",") === "expiresAt,issuedAt,maxAmountMinor,publisherKey,revision",
    "Supply only the five public review terms.");
  const { policy, binding } = releaseFiles(definition, terms);
  mkdirSync(directory);
  fresh(join(directory, "definition.json"), definition);
  fresh(join(directory, "binding.json"), binding);
  fresh(join(directory, "policy.json"), policy);
  return { definitionDigest: sha(definition), policyDigest: sha(policy) };
}

export function assemble(directory, trustedAnchorPath, output) {
  const anchor = parsePayswapReleaseTrustAnchor(JSON.parse(read(trustedAnchorPath)));
  check(anchor, "Supply an independent, trusted public release anchor.");
  const definition = read(join(directory, "definition.json"));
  const binding = read(join(directory, "binding.json"));
  const policy = read(join(directory, "policy.json"));
  const parsed = parsePayswapReleasePolicy(policy);
  check(parsed.kind === "valid", "Invalid release policy.");
  check(parsed.policy.publisherKey !== anchor.publicKeyBase64, "Independent approval is required.");
  const customPath = join(directory, "contract-review.json");
  const custom = existsSync(customPath);
  const expected = custom
    ? contractReviewRelease(JSON.parse(read(customPath)), { ...parsed.policy, maxAmountMinor: parsed.policy.limits?.maxAmountMinor })
    : releaseFiles(definition, { ...parsed.policy, maxAmountMinor: parsed.policy.limits?.maxAmountMinor });
  if (custom) {
    const bundle = JSON.parse(read(customPath));
    check(equalBytes(definition, expected.definition) &&
      equalBytes(read(join(directory, "write-policy.json")), Buffer.from(JSON.stringify(bundle.writePolicy, null, 2) + "\n")) &&
      equalBytes(read(join(directory, "host-catalogue.json")), Buffer.from(JSON.stringify(expected.catalogue, null, 2) + "\n")),
      "The review bytes changed. Prepare and review the exact export again.");
  }
  check(equalBytes(binding, expected.binding) && equalBytes(policy, expected.policy),
    "The review bytes changed. Prepare and review the exact export again.");
  const publisherSignature = read(join(directory, "publisher.sig"));
  const signature = read(join(directory, "release.sig"));
  check(publisherSignature.length === 64 && signature.length === 64, "Expected two detached Ed25519 signatures.");
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, definition: b64(definition), binding: b64(binding), policy: b64(policy),
    publisherSignature: b64(publisherSignature), release: { keyId: anchor.keyId, signature: b64(signature) },
  }));
  const result = verifyPayswapReleaseBundle(bytes, { trustAnchors: [anchor], platform: "win32", now: Date.now(), allowChainRail: expected.allowChainRail, allowContractAdapter: expected.allowContractAdapter });
  check(result.kind === "resolved", "Review the signatures, trusted key and validity dates.");
  const compiled = compilePayswapInstalledRelease(result.release, expected.catalogue, { allowChainRail: expected.allowChainRail, allowContractAdapter: expected.allowContractAdapter });
  check(compiled.kind === "compiled" && !compiled.adapter.simulated &&
    describePayswapInstalledWrites(compiled.adapter).every(item => item.kind === "served"),
    "The desktop cannot serve all requested operations.");
  fresh(output, bytes);
  return { provider: compiled.adapter.providerId, revision: parsed.policy.revision, packageDigest: sha(bytes) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , operation, ...args] = process.argv;
  const action = operation === "prepare" ? prepare : operation === "assemble" ? assemble : null;
  if (!action || args.length !== 3) {
    console.error("prepare <export.json> <terms.json> <new-directory> or assemble <directory> <trusted-anchor.json> <new-package.json>");
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(action(...args)));
    } catch (error) {
      console.error(error instanceof SyntaxError ? "Invalid JSON." : error.message);
      process.exitCode = 1;
    }
  }
}
