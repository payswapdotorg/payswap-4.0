/**
 * PaySwap release policy v1 —— bundle 读取 + 信任链验证 + release 解析。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Release policy v1」；
 * 立法 = 本目录 CONTRACT.md「P8.3 —— release policy v1」。违反下列法则即实现缺陷。
 *
 * 1. **bundle 封闭**：恰六键的 JSON（`schemaVersion` / `definition` / `binding` / `publisherSignature` /
 *    `policy` / `release{keyId,signature}`）。字节法则沿用定义解析器；base64 必须规范；各分量
 *    解码后各有上限；签名恰 64 字节。
 * 2. **先验签后解析**：读 bundle → 按 `keyId` 查信任锚 → 对 policy **原始字节**验 release 签名 →
 *    此后才解析 policy 并做一切交叉检查。未经认证的 policy 内容对结果零影响；信任失败只报首个
 *    typed issue，不泄露任何内层细节。
 * 3. **两道独立签名**：release 签名证明 release 授权方批准了这份策略；publisher 签名证明策略钉住的
 *    publisher 密钥签署了定义的精确字节。缺一不可。
 * 4. **交叉检查全报、定序**：两个摘要 → 定义可解析 → 三个身份字段 → 契约版本 → 目录版本 → 平台 →
 *    许可操作（策略只收窄、永不放宽）→ 定义合目录 → publisher 签名 → 时间 → revision。依赖前一步
 *    的检查在前一步失败时跳过。
 * 5. **时间与平台是输入**：不读时钟、不读环境；有效期 = [issuedAt − 时钟容差, expiresAt)。
 * 6. **revision 单调**：同 provider 的当前策略摘要由调用方回调供给；更低、或同号异文 = 回滚。
 * 7. **信任锚 = 唯一信任源**：空集拒绝一切；配置错误的锚使整个验证器拒绝（绝不跳过）。
 * 8. **本模块只验证**：不签名、不持有私钥；对任何输入不抛；代价线性。
 */

import { createHash, verify } from "node:crypto";
import { parsePublicKeyBase64 } from "./broker-identity.js";
import { PAYSWAP_OPERATION_CONTRACT_VERSION } from "./operation-ids.js";
import { parsePayswapProviderDefinition, type PayswapProviderDefinition } from "./provider-definition.js";
import { childPath, type ScanNode } from "./provider-definition-scan.js";
import {
  parsePayswapExtensionReleaseRef,
  type PayswapExtensionProviderId,
  type PayswapExtensionReleaseRef,
} from "./provider-identity.js";
import { parsePayswapAdapterBinding } from "./chain-rail-binding.js";
import {
  PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION,
  checkPayswapDefinitionProfilesWithChainRail,
  isPayswapChainRailProfileId,
} from "./chain-rail-profiles.js";
import {
  PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION,
  checkPayswapDefinitionProfilesWithContract,
  isPayswapContractAdapterProfileId,
} from "./contract-adapter-profiles.js";
import { PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION } from "./provider-profiles.js";
import {
  PAYSWAP_RELEASE_POLICY_LIMITS,
  PAYSWAP_RELEASE_PLATFORM_PATTERN,
  parsePayswapReleasePolicy,
  type PayswapReleaseIssue,
  type PayswapReleaseIssueCode,
  type PayswapReleasePolicy,
} from "./release-policy-document.js";
import {
  addReleaseIssue,
  decodeCanonicalBase64,
  isBytes,
  releaseEntries,
  releaseUnknownKey,
  scanReleaseDocument,
} from "./release-policy-scan.js";

/** v1 上限（规范「The bundle」）。 */
export const PAYSWAP_RELEASE_BUNDLE_LIMITS = Object.freeze({
  /** 512 KiB：最大的定义分量（256 KiB）的 base64 加其余分量仍有余量。 */
  maxBundleBytes: 512 * 1024,
  maxDefinitionBytes: 256 * 1024,
  maxBindingBytes: 64 * 1024,
  maxPolicyBytes: PAYSWAP_RELEASE_POLICY_LIMITS.maxBytes,
  /** Ed25519 签名恒为 64 字节。 */
  maxSignatureBytes: 64,
  /** 时钟容差：issuedAt 早于 now 不到 5 分钟仍视为有效。 */
  clockSkewMs: 5 * 60_000,
});

/** 信任锚的 keyId 文法。 */
export const PAYSWAP_RELEASE_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

const ED25519_RAW_PUBLIC_KEY_BYTES = 32;
const DIGEST = /^[0-9a-f]{64}$/;

/** release 授权方的公钥锚（宿主装配供给，永不来自 wire；空集 = 拒绝一切 bundle）。 */
export interface PayswapReleaseTrustAnchor {
  readonly keyId: string;
  /** raw 32 字节 Ed25519 公钥的规范 base64。 */
  readonly publicKeyBase64: string;
}

/** 一个已解析的 release：身份（既有的 release ref 形状）+ 策略 + 定义 + binding 原始字节。 */
export interface PayswapResolvedRelease {
  readonly ref: PayswapExtensionReleaseRef;
  readonly bindingDigest: string;
  /** 策略原始字节的 SHA-256 —— 记入已安装摘要，供日后的 revision 单调比对。 */
  readonly policyDigest: string;
  readonly policy: PayswapReleasePolicy;
  readonly definition: PayswapProviderDefinition;
  /** 对本法则不透明：由消费它的编译器按其自身法则解析。 */
  readonly binding: Uint8Array;
}

/**
 * 某 provider 当前策略的摘要 —— revision 单调法则的对照项。一个 revision 只能对应一份文档，
 * 所以对照的是**策略字节串的摘要**，而不是其中几个字段：同号而限额、范围、有效期有任何不同，
 * 都是另立一份文档。
 */
export interface PayswapReleasePolicySummary {
  readonly revision: number;
  readonly policyDigest: string;
}

export type PayswapReleaseVerification =
  | { readonly kind: "refused"; readonly issues: readonly PayswapReleaseIssue[] }
  | {
      readonly kind: "resolved";
      readonly status: "new" | "unchanged";
      readonly release: PayswapResolvedRelease;
    }
  | {
      readonly kind: "revoked";
      readonly status: "new" | "unchanged";
      readonly policy: PayswapReleasePolicy;
      readonly policyDigest: string;
    };

export interface PayswapReleaseBundle {
  readonly definition: Uint8Array;
  readonly binding: Uint8Array;
  readonly publisherSignature: Uint8Array;
  readonly policy: Uint8Array;
  readonly keyId: string;
  readonly releaseSignature: Uint8Array;
}

export type PayswapReleaseBundleRead =
  | { readonly kind: "bundle"; readonly bundle: PayswapReleaseBundle }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapReleaseIssue[] };

type Issues = PayswapReleaseIssue[];

const BUNDLE_KEYS = [
  "schemaVersion",
  "definition",
  "binding",
  "publisherSignature",
  "policy",
  "release",
] as const;
const BUNDLE_KEY_SET: ReadonlySet<string> = new Set(BUNDLE_KEYS);
const RELEASE_KEYS = ["keyId", "signature"] as const;
const RELEASE_KEY_SET: ReadonlySet<string> = new Set(RELEASE_KEYS);

function refused(issues: readonly PayswapReleaseIssue[]): PayswapReleaseVerification {
  return Object.freeze({ kind: "refused", issues: Object.freeze([...issues]) });
}

function refusedOne(code: PayswapReleaseIssueCode, path: string, detail: string): PayswapReleaseVerification {
  return refused([{ code, path, detail }]);
}

function invalidBundle(issues: readonly PayswapReleaseIssue[]): PayswapReleaseBundleRead {
  return { kind: "invalid", issues: [...issues] };
}

function push(issues: Issues, issue: PayswapReleaseIssue): void {
  if (issues.length < 32) issues.push(issue);
}

/** 规范 base64 → 恰 N 字节；否则在 `path` 报形状不合或超限。 */
function decoded(
  node: ScanNode,
  path: string,
  exactBytes: number | null,
  maxBytes: number | null,
  what: string,
  issues: Issues,
): Uint8Array | null {
  if (node.t !== "string") {
    addReleaseIssue(issues, "release_invalid_field", path, "expected canonical base64");
    return null;
  }
  const bytes = decodeCanonicalBase64(node.value);
  if (bytes === null) {
    addReleaseIssue(issues, "release_invalid_field", path, "expected canonical base64");
    return null;
  }
  if (exactBytes !== null && bytes.length !== exactBytes) {
    addReleaseIssue(issues, "release_invalid_field", path, `expected the base64 of ${exactBytes} bytes`);
    return null;
  }
  if (maxBytes !== null && bytes.length > maxBytes) {
    addReleaseIssue(issues, "release_limit_exceeded", path, `${what} exceeds ${maxBytes} bytes`);
    return null;
  }
  return bytes;
}

function readRelease(
  node: ScanNode,
  issues: Issues,
  out: { keyId?: string; releaseSignature?: Uint8Array },
): void {
  const entries = releaseEntries(node);
  if (entries === null) {
    addReleaseIssue(issues, "release_invalid_field", "release", "expected an object with keyId and signature");
    return;
  }
  for (const key of RELEASE_KEYS) {
    const value = entries.get(key);
    if (value === undefined) {
      addReleaseIssue(
        issues,
        "release_field_missing",
        childPath("release", key),
        `missing required field ${key}`,
      );
      continue;
    }
    if (value.t !== "string") {
      addReleaseIssue(issues, "release_invalid_field", childPath("release", key), "expected a string");
      continue;
    }
    if (key === "keyId") {
      if (PAYSWAP_RELEASE_KEY_ID_PATTERN.test(value.value)) out.keyId = value.value;
      else addReleaseIssue(issues, "release_invalid_field", "release.keyId", "expected a key id");
      continue;
    }
    out.releaseSignature = decoded(value, "release.signature", PAYSWAP_RELEASE_BUNDLE_LIMITS.maxSignatureBytes, null, "a signature", issues) ?? undefined;
  }
  if (node.t === "object") {
    for (const [key] of node.entries) {
      if (!RELEASE_KEY_SET.has(key)) push(issues, releaseUnknownKey("release", key));
    }
  }
}

/**
 * 字节 → bundle 的六个分量（**未经认证**：只判字节法则与 schema，对内容不置一词）。
 * 对任何输入不抛；问题按 schema 序报告（未知键在其后），至多 32 条。
 */
export function readPayswapReleaseBundle(bytes: Uint8Array): PayswapReleaseBundleRead {
  if (!isBytes(bytes)) return invalidBundle([inputProblem("the bundle must be supplied as bytes")]);
  if (bytes.length > PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBundleBytes) {
    return invalidBundle([
      {
        code: "release_too_large",
        path: "",
        detail: `the bundle exceeds ${PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBundleBytes} bytes`,
      },
    ]);
  }
  const scanned = scanReleaseDocument(bytes);
  if (scanned.kind === "invalid") return invalidBundle([scanned.issue]);
  const entries = releaseEntries(scanned.root);
  if (entries === null) {
    return invalidBundle([{ code: "release_invalid_field", path: "", detail: "expected an object" }]);
  }
  const issues: Issues = [];
  const out: { definition?: Uint8Array; binding?: Uint8Array; publisherSignature?: Uint8Array; policy?: Uint8Array; keyId?: string; releaseSignature?: Uint8Array } = {};
  for (const key of BUNDLE_KEYS) {
    const node = entries.get(key);
    if (node === undefined) {
      addReleaseIssue(issues, "release_field_missing", key, `missing required field ${key}`);
      continue;
    }
    switch (key) {
      case "schemaVersion": {
        if (node.t !== "number") {
          addReleaseIssue(issues, "release_invalid_field", key, "expected an integer");
          break;
        }
        if (node.value !== 1) {
          addReleaseIssue(issues, "release_schema_version_unsupported", key, "this host reads bundle version 1");
          break;
        }
        break;
      }
      case "definition":
        out.definition = decoded(node, key, null, PAYSWAP_RELEASE_BUNDLE_LIMITS.maxDefinitionBytes, "the definition", issues) ?? undefined;
        break;
      case "binding":
        out.binding = decoded(node, key, null, PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBindingBytes, "the binding", issues) ?? undefined;
        break;
      case "publisherSignature":
        out.publisherSignature = decoded(node, key, PAYSWAP_RELEASE_BUNDLE_LIMITS.maxSignatureBytes, null, "a signature", issues) ?? undefined;
        break;
      case "policy":
        out.policy = decoded(node, key, null, PAYSWAP_RELEASE_BUNDLE_LIMITS.maxPolicyBytes, "the policy", issues) ?? undefined;
        break;
      case "release":
        readRelease(node, issues, out);
        break;
    }
  }
  if (scanned.root.t === "object") {
    for (const [key] of scanned.root.entries) {
      if (!BUNDLE_KEY_SET.has(key)) push(issues, releaseUnknownKey("", key));
    }
  }
  if (
    issues.length > 0 ||
    out.definition === undefined ||
    out.binding === undefined ||
    out.publisherSignature === undefined ||
    out.policy === undefined ||
    out.keyId === undefined ||
    out.releaseSignature === undefined
  ) {
    return invalidBundle(issues);
  }
  return {
    kind: "bundle",
    bundle: Object.freeze({
      definition: out.definition,
      binding: out.binding,
      publisherSignature: out.publisherSignature,
      policy: out.policy,
      keyId: out.keyId,
      releaseSignature: out.releaseSignature,
    }),
  };
}

function inputProblem(detail: string): PayswapReleaseIssue {
  return { code: "release_invalid_input", path: "", detail };
}

/** 信任锚的形状法则：恰两个键；keyId 合文法；公钥是 raw 32 字节的规范 base64。任何不合 = null。 */
export function parsePayswapReleaseTrustAnchor(value: unknown): PayswapReleaseTrustAnchor | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !("keyId" in record) || !("publicKeyBase64" in record)) return null;
  const { keyId, publicKeyBase64 } = record;
  if (typeof keyId !== "string" || !PAYSWAP_RELEASE_KEY_ID_PATTERN.test(keyId)) return null;
  if (typeof publicKeyBase64 !== "string") return null;
  if (decodeCanonicalBase64(publicKeyBase64)?.length !== ED25519_RAW_PUBLIC_KEY_BYTES) return null;
  return Object.freeze({ keyId, publicKeyBase64 });
}

function anchorsOf(value: unknown): readonly PayswapReleaseTrustAnchor[] | null {
  if (!Array.isArray(value)) return null;
  const anchors: PayswapReleaseTrustAnchor[] = [];
  for (const entry of value) {
    const anchor = parsePayswapReleaseTrustAnchor(entry);
    // 一个 keyId 只能指一把钥匙；两把钥匙同名 = 宿主配置自相矛盾，整体拒绝。
    if (anchor === null || anchors.some((known) => known.keyId === anchor.keyId)) return null;
    anchors.push(anchor);
  }
  return anchors;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Ed25519 验签（原始字节）；公钥不合或验签抛错一律 false —— 永不向上抛。 */
function signatureValid(publicKeyBase64: string, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    return verify(null, data, parsePublicKeyBase64(publicKeyBase64), signature);
  } catch {
    return false;
  }
}

function versionParts(value: string): readonly [number, number] {
  const [major, minor] = value.split(".").map(Number);
  return [major ?? Number.NaN, minor ?? Number.NaN];
}

/** 契约版本相容：major 相等且 minor 不超过 host（补加的非破坏字段走 minor）。 */
function contractSupported(value: string): boolean {
  const [major, minor] = versionParts(value);
  const [hostMajor, hostMinor] = versionParts(PAYSWAP_OPERATION_CONTRACT_VERSION);
  return major === hostMajor && minor <= hostMinor;
}

function locationOf(path: string): string {
  return path === "" ? "the document root" : path;
}

function isSummary(value: unknown): value is PayswapReleasePolicySummary {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(record.revision) &&
    (record.revision as number) >= 0 &&
    typeof record.policyDigest === "string" &&
    DIGEST.test(record.policyDigest)
  );
}

export interface PayswapReleaseVerificationOptions {
  readonly trustAnchors: readonly PayswapReleaseTrustAnchor[];
  /** 毫秒纪元时间（有限非负安全整数）。验证器不读时钟。 */
  readonly now: number;
  /** 宿主平台（`PAYSWAP_RELEASE_PLATFORM_PATTERN` 文法）。 */
  readonly platform: string;
  /**
   * 某 provider 当前策略的摘要，无则 null。只在其余一切检查通过之后才被询问，且恰询问一次。
   */
  readonly currentFor?: (
    providerId: PayswapExtensionProviderId,
  ) => PayswapReleasePolicySummary | null | undefined;
  /** Opt-in gate for blockchain rail adapters (catalogue v2 + binding v2). Default false. */
  readonly allowChainRail?: boolean;
  readonly allowContractAdapter?: boolean;
}

/**
 * 一个 bundle 字节串 → 已解析的 release，或 typed 拒绝。次序见模块头第 2、4 条。
 * 对任何输入不抛。
 */
export function verifyPayswapReleaseBundle(
  bytes: Uint8Array,
  options: PayswapReleaseVerificationOptions,
): PayswapReleaseVerification {
  // 0. 选项：宿主说不清自己的信任、时间或平台时，什么都不验证。
  const anchors =
    options !== null && typeof options === "object" ? anchorsOf(options.trustAnchors) : null;
  const platform = options?.platform;
  if (
    anchors === null ||
    !Number.isSafeInteger(options?.now) ||
    (options?.now as number) < 0 ||
    typeof platform !== "string" ||
    !PAYSWAP_RELEASE_PLATFORM_PATTERN.test(platform)
  ) {
    return refusedOne(
      "release_invalid_input",
      "",
      "the options must name the trust anchors, a time and a platform",
    );
  }
  const now = options.now;
  // 1. 读 bundle（未经认证）。
  const read = readPayswapReleaseBundle(bytes);
  if (read.kind === "invalid") return refused(read.issues);
  const { bundle } = read;
  // 2. 信任锚：bundle 命名的 keyId 必须是宿主供给的锚。
  const anchor = anchors.find((candidate) => candidate.keyId === bundle.keyId);
  if (anchor === undefined) {
    return refusedOne(
      "release_key_unknown",
      "release.keyId",
      "no release trust anchor carries the key id this bundle names",
    );
  }
  // 3. release 签名：对 policy 的原始字节。此前不解析 policy 的任何一字节。
  if (!signatureValid(anchor.publicKeyBase64, bundle.policy, bundle.releaseSignature)) {
    return refusedOne(
      "release_signature_invalid",
      "release.signature",
      "the release signature does not verify over the policy bytes",
    );
  }
  // 4. 此刻起策略是经认证的。
  const parsed = parsePayswapReleasePolicy(bundle.policy);
  if (parsed.kind === "invalid") return refused(parsed.issues);
  const { policy } = parsed;
  // 5. 交叉检查（定序、全报）。
  const issues: Issues = [];
  if (sha256Hex(bundle.definition) !== policy.definitionDigest) {
    addReleaseIssue(
      issues,
      "release_digest_mismatch",
      "definitionDigest",
      "the definition bytes do not hash to the digest the policy pins",
    );
  }
  if (sha256Hex(bundle.binding) !== policy.bindingDigest) {
    addReleaseIssue(
      issues,
      "release_digest_mismatch",
      "bindingDigest",
      "the binding bytes do not hash to the digest the policy pins",
    );
  }
  const definition = parsePayswapProviderDefinition(bundle.definition);
  if (definition.kind !== "valid") {
    const first = definition.issues[0];
    addReleaseIssue(
      issues,
      "release_definition_invalid",
      "",
      `the definition is not valid: ${definition.issues.length} issue(s); the first is at ${locationOf(first?.path ?? "")}`,
    );
  } else {
    // 解析不了的定义没有身份与操作可比：以下三项与许可操作、目录检查都依赖它。
    const { definition: document } = definition;
    if (document.providerId !== policy.providerId) {
      addReleaseIssue(issues, "release_identity_mismatch", "providerId", "the definition names another provider");
    }
    if (document.publisher !== policy.publisher) {
      addReleaseIssue(issues, "release_identity_mismatch", "publisher", "the definition names another publisher");
    }
    if (document.version !== policy.version) {
      addReleaseIssue(issues, "release_identity_mismatch", "version", "the definition names another version");
    }
  }
  if (!contractSupported(policy.contractVersion)) {
    addReleaseIssue(
      issues,
      "release_contract_unsupported",
      "contractVersion",
      `the release was reviewed against another contract; this host runs ${PAYSWAP_OPERATION_CONTRACT_VERSION}`,
    );
  }
  const allowContractAdapter = options.allowContractAdapter === true;
  const allowChainRail = options.allowChainRail === true || allowContractAdapter;
  const usesContractAdapter =
    definition.kind === "valid" &&
    definition.definition.requestedOperations.some((item) => isPayswapContractAdapterProfileId(item.profile));
  const usesChainRail =
    definition.kind === "valid" &&
    definition.definition.requestedOperations.some((item) => isPayswapChainRailProfileId(item.profile));
  const catalogueOk = allowContractAdapter && usesContractAdapter
    ? policy.catalogueVersion === PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION
    : allowChainRail
      ? usesChainRail
        ? policy.catalogueVersion === PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION
        : policy.catalogueVersion === PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION ||
          policy.catalogueVersion === PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION ||
          (allowContractAdapter && policy.catalogueVersion === PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION)
      : policy.catalogueVersion === PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION;
  if (!catalogueOk) {
    const expectedVersion = allowContractAdapter && usesContractAdapter
      ? PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_VERSION
      : allowChainRail && usesChainRail
        ? PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION
        : PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION;
    addReleaseIssue(
      issues,
      "release_catalogue_unsupported",
      "catalogueVersion",
      `the release was reviewed against another catalogue; this host runs version ${expectedVersion}`,
    );
  }
  if (!policy.platforms.includes(platform)) {
    addReleaseIssue(
      issues,
      "release_platform_unsupported",
      "platforms",
      "the policy does not name this platform",
    );
  }
  if (definition.kind === "valid") {
    const requested = new Set(
      definition.definition.requestedOperations.map((item) => `${item.operation}|${item.profile}`),
    );
    policy.operations.forEach((permitted, index) => {
      if (!requested.has(`${permitted.operation}|${permitted.profile}`)) {
        addReleaseIssue(
          issues,
          "release_operation_not_requested",
          `operations[${index}]`,
          "the policy permits an operation the definition does not request under that profile",
        );
      }
    });
    const compatibility = allowContractAdapter
      ? checkPayswapDefinitionProfilesWithContract(definition.definition, {
          includeChainRail: allowChainRail,
          includeContractAdapter: allowContractAdapter,
        })
      : checkPayswapDefinitionProfilesWithChainRail(definition.definition, {
          includeChainRail: allowChainRail,
        });
    if (compatibility.kind === "incompatible") {
      addReleaseIssue(
        issues,
        "release_profile_incompatible",
        "",
        `the definition does not fit the profile catalogue: ${compatibility.issues.map((issue) => issue.code).join(", ")}`,
      );
    }
    if ((allowChainRail && usesChainRail) || (allowContractAdapter && usesContractAdapter)) {
      const parsedBinding = parsePayswapAdapterBinding(bundle.binding);
      if (parsedBinding.kind !== "valid" || parsedBinding.binding.schemaVersion !== 2) {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          "binding",
          "chain rail and contract adapters require a valid schemaVersion 2 binding",
        );
      } else if (parsedBinding.binding.providerId !== policy.providerId) {
        addReleaseIssue(
          issues,
          "release_identity_mismatch",
          "binding.providerId",
          "the binding names another provider",
        );
      } else if (usesContractAdapter && !parsedBinding.binding.contract) {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          "binding.contract",
          "smart-contract adapters require a reviewed contract profile block in binding v2",
        );
      }
    }
  }
  if (!signatureValid(policy.publisherKey, bundle.definition, bundle.publisherSignature)) {
    addReleaseIssue(
      issues,
      "release_publisher_signature_invalid",
      "publisherSignature",
      "the publisher signature does not verify over the definition bytes",
    );
  }
  if (now < Date.parse(policy.issuedAt) - PAYSWAP_RELEASE_BUNDLE_LIMITS.clockSkewMs) {
    addReleaseIssue(issues, "release_not_yet_valid", "issuedAt", "the policy is not valid yet");
  }
  if (now >= Date.parse(policy.expiresAt)) {
    addReleaseIssue(issues, "release_expired", "expiresAt", "the policy has expired");
  }
  if (issues.length > 0 || definition.kind !== "valid") return refused(issues);
  // 6. revision：此前一切成立，才问该 provider 的当前策略。一个 revision 只对应一份文档：
  //    对照的是策略字节串的摘要。
  let status: "new" | "unchanged" = "new";
  const policyDigest = sha256Hex(bundle.policy);
  const current = options.currentFor?.(policy.providerId) ?? null;
  if (current !== null && !isSummary(current)) {
    return refusedOne("release_invalid_input", "", "the current policy summary is malformed");
  }
  if (current !== null) {
    const sameRevision = policy.revision === current.revision;
    if (policy.revision < current.revision || (sameRevision && policyDigest !== current.policyDigest)) {
      return refusedOne(
        "release_rollback",
        "revision",
        `revision ${policy.revision} does not follow the current revision ${current.revision}`,
      );
    }
    if (sameRevision) status = "unchanged";
  }
  if (policy.decision === "revoke") {
    return Object.freeze({ kind: "revoked", status, policy, policyDigest });
  }
  const ref = parsePayswapExtensionReleaseRef({
    providerId: policy.providerId,
    version: policy.version,
    definitionDigest: policy.definitionDigest,
    policyRevision: policy.revision,
  });
  // 字段已逐一校验，此处只是 fail-closed 的兜底。
  if (ref === null) {
    return refusedOne("release_invalid_field", "", "the policy does not describe a release");
  }
  return Object.freeze({
    kind: "resolved",
    status,
    release: Object.freeze({
      ref,
      bindingDigest: policy.bindingDigest,
      policyDigest,
      policy,
      definition: definition.definition,
      // 每次解码都产出一个崭新的缓冲区：这份字节由此结果独占，输入串的后续改动触及不到它。
      // （字节数组不可冻结 —— 引擎对带元素的视图直接抛错 —— 所以用独占副本而非 freeze。）
      binding: bundle.binding,
    }),
  });
}
