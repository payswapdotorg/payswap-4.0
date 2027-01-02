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
  parseCustomPsp, customPspDefinition, payswapMinorUnitExponent,
  PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
  compilePayswapInstalledRelease,
  describePayswapInstalledWrites,
  parsePayswapReleasePolicy,
  parsePayswapReleaseTrustAnchor,
  verifyPayswapReleaseBundle,
} from "../../packages/shared/dist/payswap/index.js";
import {
  baseSepoliaUniswapQuoterSandboxDefinition, baseSepoliaUsdcContractSandboxDefinition,
  baseSepoliaUsdcSandboxDefinition,
  encodeProviderDraft, inspectProviderDraft, paypalSandboxDefinition, paystackSandboxDefinition, parseCustomPspReviewExport,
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

function customInput(bytes, reviewMetadata = false) {
  const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  const { mapping, requestedLimits } = reviewMetadata ? parseCustomPspReviewExport(text) : { mapping: parseCustomPsp(text) };
  const draft = customPspDefinition(mapping);
  return {draft, binding:Buffer.from(JSON.stringify(mapping)), region:mapping.region,
    catalogueVersion: PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION, allowChainRail: false,
    catalogue: PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS,
    scopes:["payments.read","checkouts.create"], maximum: Number.MAX_SAFE_INTEGER,
    ...(requestedLimits ? { requestedLimits } : {})};
}

function releaseFiles(definition, terms, custom) {
  const match = custom || providers.find(p => equalBytes(definition, encodeProviderDraft(p.draft)));
  check(match && inspectProviderDraft(definition, {
    includeChainRail: match.allowChainRail,
    includeContractAdapter: match.allowContractAdapter === true,
  }).kind === "ready" &&
    equalBytes(definition, encodeProviderDraft(match.draft)),
    "Expected a reviewed sandbox definition or a valid HTTPS JSON export.");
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
  const protocolManifest = contract.protocolManifest;
  const protocolBundle = protocolManifest !== undefined;
  check(contract.environment === "testnet" && contract.verificationPolicy === "require-verified" &&
    contract.contracts.length >= 1 && contract.contracts.length <= 16 &&
    contract.contracts.every(entry => entry.abiVerified === true) &&
    (protocolBundle || contract.contracts.length === 1),
    "Only verified Base Sepolia contract drafts can be reviewed.");
  const target = contract.contracts[0];
  check(typeof bundle.contractAddress === "string" && bundle.contractAddress.toLowerCase() === target.address.toLowerCase(),
    "Contract address does not match the binding.");
  if (protocolBundle) {
    const fixed = Array.isArray(protocolManifest.contracts)
      ? protocolManifest.contracts.filter(entry => entry.discoveryMode === "fixed")
      : [];
    check(fixed.length === contract.contracts.length, "Protocol manifest fixed contracts must match the binding contracts.");
    const book = protocolManifest.addressesByNetwork && protocolManifest.addressesByNetwork[bundle.chainId];
    check(plain(book), "Protocol manifest address book is missing the draft network.");
    fixed.forEach((entry, index) => {
      const booked = book[entry.contractId];
      check(booked && typeof booked.address === "string" &&
        booked.address.toLowerCase() === contract.contracts[index].address.toLowerCase(),
        "Protocol address book does not match binding contract " + entry.contractId + ".");
    });
  }
  const hasWrites = draft.requestedOperations.some(op => op.profile === "contract-call-write-v1");
  const enabled = contract.writePolicy ? contract.writePolicy.rules.filter(rule => rule.enabled) : [];
  if (target.allowedWriteSelectors.length > 0 || hasWrites) {
    check(plain(contract.writePolicy) && contract.writePolicy.unverifiedPolicy === "refuse_all",
      "Signed binding.contract.writePolicy is mandatory whenever writes are enabled.");
    check(JSON.stringify(contract.writePolicy.allowedTokens) === JSON.stringify(contract.allowlistedTokens),
      "Signed writePolicy token allowlist does not match contract.allowlistedTokens.");
    if (protocolBundle) {
      const keyed = enabled.map(rule => String(rule.contractId ?? "") + ":" + String(rule.selector).toLowerCase());
      check(enabled.every(rule => typeof rule.contractId === "string" && rule.contractId.length > 0) &&
        new Set(keyed).size === keyed.length,
        "Protocol bundle write rules must be keyed by contractId.");
      for (const entry of protocolManifest.contracts) {
        const expected = (entry.allowedWriteSelectors ?? []).map(x => String(x).toLowerCase()).sort();
        const actual = enabled.filter(rule => rule.contractId === entry.contractId).map(rule => String(rule.selector).toLowerCase()).sort();
        check(JSON.stringify(expected) === JSON.stringify(actual),
          "Enabled signed writePolicy rules do not match allowedWriteSelectors on " + entry.contractId + ".");
      }
      const bindingSelectors = contract.contracts.flatMap(entry => entry.allowedWriteSelectors.map(x => String(x).toLowerCase())).sort();
      const manifestSelectors = protocolManifest.contracts.flatMap(entry => (entry.allowedWriteSelectors ?? []).map(x => String(x).toLowerCase())).sort();
      check(JSON.stringify(bindingSelectors) === JSON.stringify(manifestSelectors),
        "Binding write selectors do not match the protocol manifest.");
    } else {
    const selectors = enabled.map(rule => String(rule.selector).toLowerCase());
    check(new Set(selectors).size === selectors.length &&
      JSON.stringify([...selectors].sort()) === JSON.stringify(target.allowedWriteSelectors.map(x => x.toLowerCase()).sort()),
      "Enabled signed writePolicy rules do not match allowedWriteSelectors.");
    }
    for (const rule of enabled) {
      check(!rule.allowedTokens || rule.allowedTokens.every(token => contract.allowlistedTokens.includes(token)),
        "Signed writePolicy rule contains a token outside contract.allowlistedTokens.");
    }
  }
  check(draft.requestedOperations.every(op => op.profile === "contract-call-read-v1" || op.profile === "contract-call-write-v1") &&
    hasWrites === (enabled.length > 0), "Requested operations do not match the signed contract writePolicy.");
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
  fresh(join(directory, "host-catalogue.json"), JSON.stringify(catalogue, null, 2) + "\n");
  fresh(join(directory, "contract-review.json"), input);
  return { definitionDigest: sha(definition), bindingDigest: sha(binding), policyDigest: sha(policy) };
}

export function prepare(exportPath, termsPath, directory) {
  const bytes = read(exportPath);
  const candidate = JSON.parse(bytes);
  const isPsp = candidate?.format === "sandbox-https-json-v1";
  if (plain(candidate) && candidate.unsigned === true && candidate.binding && candidate.definition) {
    check(!isPsp, "Conflicting provider and contract review formats.");
    return prepareContractDraft(exportPath, termsPath, directory);
  }
  const custom = isPsp ? customInput(bytes, true) : null;
  const definition = custom ? encodeProviderDraft(custom.draft) : bytes;
  const inputTerms = JSON.parse(read(termsPath));
  check(plain(inputTerms),
    "Supply only the five public review terms.");
  const requested = custom?.requestedLimits;
  const keys = Object.keys(inputTerms).sort().join(",");
  check(keys === "expiresAt,issuedAt,maxAmountMinor,publisherKey,revision" ||
    (requested && keys === "expiresAt,issuedAt,publisherKey,revision"),
    "Supply only the five public review terms.");
  const terms = { ...inputTerms };
  const prefilled = !!requested && (terms.maxAmountMinor === undefined || terms.maxAmountMinor === null);
  if (prefilled) terms.maxAmountMinor = requested.maxAmountMinor;
  const { policy, binding } = releaseFiles(definition, terms, custom);
  mkdirSync(directory);
  fresh(join(directory, "definition.json"), definition);
  fresh(join(directory, "binding.json"), binding);
  fresh(join(directory, "policy.json"), policy);
  if (!requested) return { definitionDigest: sha(definition), policyDigest: sha(policy) };
  const higher = BigInt(terms.maxAmountMinor) > BigInt(requested.maxAmountMinor);
  const warning = higher
    ? "Warning: the proposed signed limit (" + terms.maxAmountMinor + ") is higher than the merchant requested (" + requested.maxAmountMinor + " " + requested.currency + ", minor units)."
    : undefined;
  const metadata = {
    requestedLimits: requested,
    proposedMaxAmountMinor: terms.maxAmountMinor,
    limitSource: prefilled ? "merchant-request" : "reviewer",
    ...(warning ? { warning } : {}),
  };
  // Unsigned note for the reviewer. assemble does not include this file in the signed package.
  fresh(join(directory, "requested-limits.json"), JSON.stringify(metadata, null, 2) + "\n");
  return { definitionDigest: sha(definition), policyDigest: sha(policy), ...metadata };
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
  const contractPath = join(directory, "contract-review.json");
  const isContract = existsSync(contractPath);
  const custom = JSON.parse(binding)?.format === "sandbox-https-json-v1" ? customInput(binding) : null;
  check(!(custom && isContract), "Conflicting provider and contract review formats.");
  const terms = { ...parsed.policy, maxAmountMinor: parsed.policy.limits?.maxAmountMinor };
  const expected = isContract
    ? contractReviewRelease(JSON.parse(read(contractPath)), terms)
    : releaseFiles(definition, terms, custom);
  if (isContract) {
    check(equalBytes(definition, expected.definition) &&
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

// Public provisioning material only. A second operator checks this digest before entering a credential.
export function profile(packagePath, trustedAnchorPath, output) {
  const anchor = parsePayswapReleaseTrustAnchor(JSON.parse(read(trustedAnchorPath)));
  check(anchor, "Supply the trusted reviewer public key.");
  const result = verifyPayswapReleaseBundle(read(packagePath), {trustAnchors:[anchor],platform:"win32",now:Date.now()});
  check(result.kind === "resolved" && result.release.policy.publisherKey !== anchor.publicKeyBase64,
    "This package needs independent approval.");
  const compiled = compilePayswapInstalledRelease(result.release,PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS);
  check(compiled.kind === "compiled" && compiled.adapter.customPsp &&
    describePayswapInstalledWrites(compiled.adapter).some(item => item.kind === "served"),"Expected a reviewed sandbox adapter.");
  const a = compiled.adapter;
  const bytes = Buffer.from(JSON.stringify({
    mapping:a.customPsp, exponent:payswapMinorUnitExponent(a.customPsp.currency), bindingDigest:a.bindingDigest,
    policyDigest:a.policyDigest, revision:a.release.policyRevision, expiresAt:a.expiresAt, maxAmountMinor:a.maxAmountMinor,
  },null,2) + "\n");
  fresh(output,bytes);
  return {provider:a.providerId, policyDigest:a.policyDigest, profileSha256:sha(bytes)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , operation, ...args] = process.argv;
  const action = operation === "prepare" ? prepare : operation === "assemble" ? assemble : operation === "profile" ? profile : null;
  if (!action || args.length !== 3) {
    console.error("prepare <export.json> <terms.json> <new-directory> | assemble <directory> <trusted-anchor.json> <new-package.json> | profile <package.json> <trusted-anchor.json> <new-profile.json>");
    process.exitCode = 1;
  } else {
    try {
      const result = action(...args);
      if (operation === "prepare" && result.requestedLimits) {
        console.error("Merchant requested limit: " + result.requestedLimits.maxAmountMinor + " minor units (" + result.requestedLimits.currency + "). This is an unsigned request.");
        console.error("Proposed policy limit: " + result.proposedMaxAmountMinor + " minor units (" + result.limitSource + "). To lower or change it, set maxAmountMinor in the terms file and prepare again in a new directory. Only the signed policy limit is enforced.");
        if (result.warning) console.error(result.warning);
      }
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(error instanceof SyntaxError ? "Invalid JSON." : error.message);
      process.exitCode = 1;
    }
  }
}
