/**
 * PaySwap release policy v1 —— 策略文档法则（封闭 schema）。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Release policy v1」；
 * 立法 = 本目录 CONTRACT.md「P8.3 —— release policy v1」。违反下列法则即实现缺陷。
 *
 * 1. **字节法则沿用定义解析器**（provider-definition-scan）：纯 ASCII、无转义、整数字面量、
 *    嵌套 ≤ 12、重复键与 `__proto__` 族键即拒；只报首个字节级故障。
 * 2. **内容法则不适用于策略文档**：策略由 release 授权方签名（release-policy.ts 先验签后解析），
 *    摘要与公钥天然是令牌形状 —— 信任来自签名，不来自启发式。
 * 3. **封闭 schema**：恰 19 键。issue 按 **schema 序**报告（评审人按成文顺序读），未知键
 *    列在其后（文档序）；路径沿用定义词表，永不回显非标识符。
 * 4. **只判形状**：摘要是否对得上、签名是否有效、时间是否新鲜、revision 是否单调，全部属于
 *    release-policy.ts —— 本模块对任何输入不授予任何信任。
 * 5. **纯函数**：不读时钟（只比较两个给定的时间戳）、不触网络；对任何输入不抛；代价线性。
 */

import { PAYSWAP_OPERATIONS, PAYSWAP_WRITE_OPERATIONS, type PayswapOperationId } from "./operation-ids.js";
import { payswapIsoTimestampSchema } from "./operation-contract.js";
import {
  isPayswapDefinitionProfileId,
  isPayswapDefinitionProviderId,
  isPayswapDefinitionPublisher,
  isPayswapDefinitionVersion,
} from "./provider-definition.js";
import { childPath, type ScanNode } from "./provider-definition-scan.js";
import { parsePayswapProviderId, type PayswapExtensionProviderId } from "./provider-identity.js";
import {
  PAYSWAP_RELEASE_ISSUE_CODES,
  addReleaseIssue,
  decodeCanonicalBase64,
  isBytes,
  releaseEntries,
  releaseUnknownKey,
  scanReleaseDocument,
  type PayswapReleaseIssue,
  type PayswapReleaseIssueCode,
} from "./release-policy-scan.js";

export { PAYSWAP_RELEASE_ISSUE_CODES };
export type { PayswapReleaseIssue, PayswapReleaseIssueCode };

export const PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION = 1 as const;

/** v1 上限（规范表 = provider-admission「Release policy v1」）。 */
export const PAYSWAP_RELEASE_POLICY_LIMITS = Object.freeze({
  /** 16 KiB：一份策略远小于此；上限只为让解析代价有界。 */
  maxBytes: 16 * 1024,
  maxPlatforms: 8,
  maxRegions: 250,
  maxScopes: 32,
  maxOperations: 32,
});

/** 平台名（`platforms[i]` 与宿主自报的 platform 同一文法）。 */
export const PAYSWAP_RELEASE_PLATFORM_PATTERN = /^[a-z0-9_]{2,16}$/;

export type PayswapReleaseDecision = "approve" | "revoke";

export interface PayswapReleasePolicyOperation {
  readonly operation: PayswapOperationId;
  readonly profile: string;
}

export interface PayswapReleasePolicy {
  readonly schemaVersion: typeof PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION;
  readonly decision: PayswapReleaseDecision;
  readonly providerId: PayswapExtensionProviderId;
  readonly publisher: string;
  readonly version: string;
  readonly definitionDigest: string;
  readonly bindingDigest: string;
  readonly contractVersion: string;
  readonly catalogueVersion: number;
  readonly platforms: readonly string[];
  readonly mode: "sandbox";
  readonly regions: readonly string[];
  readonly scopes: readonly string[];
  readonly operations: readonly PayswapReleasePolicyOperation[];
  /** 许可含写操作时必有；只读时为 null。 */
  readonly limits: { readonly maxAmountMinor: string } | null;
  /** publisher 的 Ed25519 公钥：raw 32 字节的规范 base64。 */
  readonly publisherKey: string;
  readonly revision: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export type PayswapReleasePolicyParse =
  | { readonly kind: "valid"; readonly policy: PayswapReleasePolicy }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapReleaseIssue[] };

const POLICY_KEYS = [
  "schemaVersion",
  "decision",
  "providerId",
  "publisher",
  "version",
  "definitionDigest",
  "bindingDigest",
  "contractVersion",
  "catalogueVersion",
  "platforms",
  "mode",
  "regions",
  "scopes",
  "operations",
  "limits",
  "publisherKey",
  "revision",
  "issuedAt",
  "expiresAt",
] as const;
const POLICY_KEY_SET: ReadonlySet<string> = new Set(POLICY_KEYS);
const OPERATION_KEYS = ["operation", "profile"] as const;
const OPERATION_KEY_SET: ReadonlySet<string> = new Set(OPERATION_KEYS);

const REGION = /^[A-Z]{2}$/;
const SCOPE = /^[a-z][a-z0-9_.-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const INTEGER = /^(0|[1-9][0-9]{0,15})$/;
const ED25519_RAW_PUBLIC_KEY_BYTES = 32;
const DECISIONS: readonly string[] = ["approve", "revoke"];
const OPERATIONS: ReadonlySet<string> = new Set(PAYSWAP_OPERATIONS);
const WRITES: ReadonlySet<string> = new Set(PAYSWAP_WRITE_OPERATIONS);

type Issues = PayswapReleaseIssue[];

/** issue 入表（到达上限即停，输出有界）。 */
function push(issues: Issues, issue: PayswapReleaseIssue): void {
  if (issues.length < 32) issues.push(issue);
}

function invalid(issues: readonly PayswapReleaseIssue[]): PayswapReleasePolicyParse {
  return { kind: "invalid", issues: [...issues] };
}

function invalidOne(code: PayswapReleaseIssueCode, path: string, detail: string): PayswapReleasePolicyParse {
  return invalid([{ code, path, detail }]);
}

function stringValue(node: ScanNode, path: string, issues: Issues): string | null {
  if (node.t !== "string") {
    addReleaseIssue(issues, "release_invalid_field", path, "expected a string");
    return null;
  }
  return node.value;
}

function integerValue(node: ScanNode, path: string, issues: Issues): number | null {
  if (node.t !== "number") {
    addReleaseIssue(issues, "release_invalid_field", path, "expected an integer");
    return null;
  }
  return node.value;
}

function isTimestamp(value: string): boolean {
  return payswapIsoTimestampSchema.safeParse(value).success;
}

/** 唯一字符串列表：形状不合与重复项各在 `[i]` 报；条数越界在字段本身报。 */
function stringList(
  node: ScanNode,
  key: string,
  issues: Issues,
  limits: { readonly min: number; readonly max: number; readonly pattern: RegExp; readonly what: string },
): readonly string[] | null {
  if (node.t !== "array") {
    addReleaseIssue(issues, "release_invalid_field", key, "expected an array");
    return null;
  }
  if (node.items.length < limits.min || node.items.length > limits.max) {
    addReleaseIssue(
      issues,
      "release_invalid_field",
      key,
      `expected ${limits.min} to ${limits.max} ${limits.what}`,
    );
    return null;
  }
  const values: string[] = [];
  const seen = new Set<string>();
  node.items.forEach((item, index) => {
    if (item.t !== "string" || !limits.pattern.test(item.value)) {
      addReleaseIssue(issues, "release_invalid_field", `${key}[${index}]`, `expected ${limits.what}`);
      return;
    }
    if (seen.has(item.value)) {
      addReleaseIssue(issues, "release_duplicate_item", `${key}[${index}]`, "the same value is listed twice");
      return;
    }
    seen.add(item.value);
    values.push(item.value);
  });
  return Object.freeze(values);
}

function operationsList(node: ScanNode, issues: Issues): readonly PayswapReleasePolicyOperation[] | null {
  if (node.t !== "array") {
    addReleaseIssue(issues, "release_invalid_field", "operations", "expected an array");
    return null;
  }
  if (node.items.length < 1 || node.items.length > PAYSWAP_RELEASE_POLICY_LIMITS.maxOperations) {
    addReleaseIssue(
      issues,
      "release_invalid_field",
      "operations",
      `expected 1 to ${PAYSWAP_RELEASE_POLICY_LIMITS.maxOperations} operations`,
    );
    return null;
  }
  const permitted: PayswapReleasePolicyOperation[] = [];
  const seen = new Set<string>();
  node.items.forEach((item, index) => {
    const path = `operations[${index}]`;
    const entries = releaseEntries(item);
    if (entries === null) {
      addReleaseIssue(issues, "release_invalid_field", path, "expected an object");
      return;
    }
    const read: { operation?: string; profile?: string } = {};
    for (const key of OPERATION_KEYS) {
      const value = entries.get(key);
      if (value === undefined) {
        addReleaseIssue(issues, "release_field_missing", childPath(path, key), `missing required field ${key}`);
        continue;
      }
      const text = stringValue(value, childPath(path, key), issues);
      if (text === null) continue;
      const wellFormed =
        key === "operation" ? OPERATIONS.has(text) : isPayswapDefinitionProfileId(text);
      if (!wellFormed) {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          childPath(path, key),
          key === "operation" ? "unknown operation" : "expected a profile id",
        );
        continue;
      }
      read[key] = text;
    }
    if (item.t === "object") {
      for (const [key] of item.entries) {
        if (!OPERATION_KEY_SET.has(key)) push(issues, releaseUnknownKey(path, key));
      }
    }
    if (read.operation === undefined || read.profile === undefined) return;
    const identity = `${read.operation}|${read.profile}`;
    if (seen.has(identity)) {
      addReleaseIssue(issues, "release_duplicate_item", path, "operation is permitted twice under this profile");
      return;
    }
    seen.add(identity);
    permitted.push(Object.freeze({ operation: read.operation as PayswapOperationId, profile: read.profile }));
  });
  return Object.freeze(permitted);
}

function limitsValue(
  node: ScanNode,
  issues: Issues,
  out: Record<string, unknown>,
): void {
  if (node.t === "null") {
    out.limits = null;
    return;
  }
  const entries = releaseEntries(node);
  if (entries === null) {
    addReleaseIssue(
      issues,
      "release_invalid_field",
      "limits",
      "expected an object with maxAmountMinor, or null when no write is permitted",
    );
    return;
  }
  const value = entries.get("maxAmountMinor");
  if (value === undefined) {
    addReleaseIssue(issues, "release_field_missing", "limits.maxAmountMinor", "missing required field maxAmountMinor");
  } else {
    const text = stringValue(value, "limits.maxAmountMinor", issues);
    if (text !== null) {
      if (INTEGER.test(text)) out.limits = Object.freeze({ maxAmountMinor: text });
      else {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          "limits.maxAmountMinor",
          "expected a canonical integer string",
        );
      }
    }
  }
  if (node.t === "object") {
    for (const [key] of node.entries) {
      if (key !== "maxAmountMinor") push(issues, releaseUnknownKey("limits", key));
    }
  }
}

/** 一个顶层键的值法则；读出的值写入 `out`，问题写入 `issues`。 */
function validateField(
  key: (typeof POLICY_KEYS)[number],
  node: ScanNode,
  issues: Issues,
  out: Record<string, unknown>,
): void {
  switch (key) {
    case "schemaVersion": {
      const value = integerValue(node, key, issues);
      if (value === null) return;
      if (value !== PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION) {
        addReleaseIssue(
          issues,
          "release_schema_version_unsupported",
          key,
          `unsupported policy schema version; this host reads version ${PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION}`,
        );
        return;
      }
      out.schemaVersion = PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION;
      return;
    }
    case "decision": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (!DECISIONS.includes(value)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected approve or revoke");
        return;
      }
      out.decision = value;
      return;
    }
    case "providerId": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      // 内置三家是第一方适配器，没有 release policy：这里只认命名空间 id。
      if (!isPayswapDefinitionProviderId(value)) {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          key,
          "expected a namespaced provider id; a built-in provider cannot have a release policy",
        );
        return;
      }
      const identity = parsePayswapProviderId(value);
      if (identity === null || identity.kind !== "extension") {
        addReleaseIssue(issues, "release_invalid_field", key, "expected a namespaced provider id");
        return;
      }
      out.providerId = identity.providerId;
      out.publisherOfProviderId = identity.publisher;
      return;
    }
    case "publisher": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (!isPayswapDefinitionPublisher(value)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected a publisher outside the reserved family");
        return;
      }
      const namespace = out.publisherOfProviderId;
      if (typeof namespace === "string" && namespace !== value) {
        addReleaseIssue(
          issues,
          "release_identity_mismatch",
          key,
          "the publisher must be the namespace of providerId",
        );
        return;
      }
      out.publisher = value;
      return;
    }
    case "version":
    case "contractVersion": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (!isPayswapDefinitionVersion(value)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected MAJOR.MINOR.PATCH");
        return;
      }
      out[key] = value;
      return;
    }
    case "definitionDigest":
    case "bindingDigest": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (!DIGEST.test(value)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected 64 lowercase hexadecimal characters");
        return;
      }
      out[key] = value;
      return;
    }
    case "catalogueVersion": {
      const value = integerValue(node, key, issues);
      if (value === null) return;
      if (value < 1) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected a positive integer");
        return;
      }
      out.catalogueVersion = value;
      return;
    }
    case "platforms": {
      const value = stringList(node, key, issues, {
        min: 1,
        max: PAYSWAP_RELEASE_POLICY_LIMITS.maxPlatforms,
        pattern: PAYSWAP_RELEASE_PLATFORM_PATTERN,
        what: "platform names",
      });
      if (value !== null) out.platforms = value;
      return;
    }
    case "mode": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (value !== "sandbox") {
        addReleaseIssue(issues, "release_invalid_field", key, "a release policy is sandbox only");
        return;
      }
      out.mode = value;
      return;
    }
    case "regions": {
      const value = stringList(node, key, issues, {
        min: 1,
        max: PAYSWAP_RELEASE_POLICY_LIMITS.maxRegions,
        pattern: REGION,
        what: "two-letter region codes",
      });
      if (value !== null) out.regions = value;
      return;
    }
    case "scopes": {
      const value = stringList(node, key, issues, {
        min: 0,
        max: PAYSWAP_RELEASE_POLICY_LIMITS.maxScopes,
        pattern: SCOPE,
        what: "scope names",
      });
      if (value !== null) out.scopes = value;
      return;
    }
    case "operations": {
      const value = operationsList(node, issues);
      if (value !== null) out.operations = value;
      return;
    }
    case "limits": {
      limitsValue(node, issues, out);
      return;
    }
    case "publisherKey": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (decodeCanonicalBase64(value)?.length !== ED25519_RAW_PUBLIC_KEY_BYTES) {
        addReleaseIssue(
          issues,
          "release_invalid_field",
          key,
          "expected the canonical base64 of a raw 32-byte Ed25519 public key",
        );
        return;
      }
      out.publisherKey = value;
      return;
    }
    case "revision": {
      const value = integerValue(node, key, issues);
      if (value === null) return;
      if (value < 1) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected a positive integer");
        return;
      }
      out.revision = value;
      return;
    }
    case "issuedAt":
    case "expiresAt": {
      const value = stringValue(node, key, issues);
      if (value === null) return;
      if (!isTimestamp(value)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expected an ISO-8601 UTC timestamp");
        return;
      }
      if (key === "expiresAt" && typeof out.issuedAt === "string" && Date.parse(value) <= Date.parse(out.issuedAt)) {
        addReleaseIssue(issues, "release_invalid_field", key, "expiresAt must be later than issuedAt");
        return;
      }
      out[key] = value;
      return;
    }
  }
}

/**
 * 字节 → 策略文档（**形状合法**，仅此而已：是否可信由 release-policy.ts 的签名验证裁决）。
 * 对任何输入不抛；问题按 schema 序报告（未知键在其后，文档序），至多 32 条。
 */
export function parsePayswapReleasePolicy(bytes: Uint8Array): PayswapReleasePolicyParse {
  if (!isBytes(bytes)) {
    return invalidOne("release_invalid_input", "", "the policy must be supplied as bytes");
  }
  if (bytes.length > PAYSWAP_RELEASE_POLICY_LIMITS.maxBytes) {
    return invalidOne(
      "release_too_large",
      "",
      `the policy exceeds ${PAYSWAP_RELEASE_POLICY_LIMITS.maxBytes} bytes`,
    );
  }
  const scanned = scanReleaseDocument(bytes);
  if (scanned.kind === "invalid") return invalid([scanned.issue]);
  const entries = releaseEntries(scanned.root);
  if (entries === null) {
    return invalidOne("release_invalid_field", "", "expected an object");
  }
  const issues: Issues = [];
  const out: Record<string, unknown> = {};
  for (const key of POLICY_KEYS) {
    const node = entries.get(key);
    if (node === undefined) {
      addReleaseIssue(issues, "release_field_missing", key, `missing required field ${key}`);
      continue;
    }
    validateField(key, node, issues, out);
  }
  if (scanned.root.t === "object") {
    for (const [key] of scanned.root.entries) {
      if (!POLICY_KEY_SET.has(key)) push(issues, releaseUnknownKey("", key));
    }
  }
  // 许可含写操作却没有上限 = 策略对金额不设界：拒绝（只读策略的 limits 为 null）。
  if (issues.length === 0 && out.limits == null && writesPermitted(out.operations)) {
    addReleaseIssue(
      issues,
      "release_invalid_field",
      "limits",
      "a policy that permits a write must set maxAmountMinor",
    );
  }
  if (issues.length > 0) return invalid(issues);
  return { kind: "valid", policy: assemble(out) };
}

function writesPermitted(operations: unknown): boolean {
  return (
    Array.isArray(operations) &&
    operations.some((item) => WRITES.has((item as PayswapReleasePolicyOperation).operation))
  );
}

/** 零 issue 时 19 个值齐备且各自合法 —— 此处只做装配与冻结。 */
function assemble(out: Record<string, unknown>): PayswapReleasePolicy {
  return Object.freeze({
    schemaVersion: PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION,
    decision: out.decision as PayswapReleaseDecision,
    providerId: out.providerId as PayswapExtensionProviderId,
    publisher: out.publisher as string,
    version: out.version as string,
    definitionDigest: out.definitionDigest as string,
    bindingDigest: out.bindingDigest as string,
    contractVersion: out.contractVersion as string,
    catalogueVersion: out.catalogueVersion as number,
    platforms: out.platforms as readonly string[],
    mode: "sandbox",
    regions: out.regions as readonly string[],
    scopes: out.scopes as readonly string[],
    operations: out.operations as readonly PayswapReleasePolicyOperation[],
    limits: (out.limits as { readonly maxAmountMinor: string } | null) ?? null,
    publisherKey: out.publisherKey as string,
    revision: out.revision as number,
    issuedAt: out.issuedAt as string,
    expiresAt: out.expiresAt as string,
  });
}
