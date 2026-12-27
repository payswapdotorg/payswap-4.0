/**
 * PaySwap P8.3 — 用户适配器定义（provider definition）v1：封闭 schema 与严格解析器。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Frozen v1 definition」；
 * 立法 = 本模块 CONTRACT.md「P8.3 —— provider definition v1」。违反下列法则即实现缺陷。
 *
 * 1. **纯函数、零权限**：输入是字节（签名面日后验证的摘要与本次校验读的是同一份字节），
 *    不做任何 IO，不对不可信输入抛裸错误。合法输出是深冻结的**不可信但形状合法**的
 *    数据 —— profile 存在性、字段与 profile 的相容性、发布者核验、签名、策略、安装与
 *    一切权限都不在本面裁决。未知 profile 因此被接受（builder 得以保存草稿并导出
 *    评审请求）。
 * 2. **字节级先行**（先于任何内容与结构判断，只报首错）：≤ 256 KiB；其余字节法则与
 *    内容法则由同目录内部模块 provider-definition-scan.ts 承载（零 import、不进 barrel；
 *    拆分只为守住单文件 800 行上限 —— 法则原样，公开导出面不变）。
 * 3. **封闭 schema**：根恰五键；`providerId` 必须落在 `publisher` 的命名空间下；
 *    `payswap*` / `zcode*` 发布者保留；`operation` 恒取既有闭集词表；`environment`
 *    恒为 `sandbox`；`profile` 只判形状。
 * 4. **内容法则**（形状合法也不放行，对一切键与值生效）：形似凭据或 URL 即拒 ——
 *    标识符是单词不是令牌。
 * 5. **typed 拒绝面**：每个 issue = 闭集码 + 字段路径 + 固定说明；绝不回显输入值
 *    （本身合规的短标识符除外；不合规的键在路径里记作 `<key>`）；内容问题与结构问题
 *    都报、各自文档序；任何 issue 在场即整体拒绝。
 * 6. **有界代价**：每个字节只被扫描常数次；形状检测不得使用会二次回溯的模式。
 */

import { isPayswapOperationId, type PayswapOperationId } from "./operation-ids.js";
import {
  PAYSWAP_PROVIDER_DEFINITION_LIMITS,
  ScanAbort,
  checkContent,
  childPath,
  safeLabel,
  scanDocument,
  type PayswapProviderDefinitionIssue,
  type PayswapProviderDefinitionIssueCode,
  type ScanNode,
} from "./provider-definition-scan.js";

// 拒绝词表、上限与拒绝形状由不可信文本层承载（它是首个拒绝的产地）；公开法则面在此
// 同名再导出 —— 使用方只认本模块。
export {
  PAYSWAP_PROVIDER_DEFINITION_ISSUE_CODES,
  PAYSWAP_PROVIDER_DEFINITION_LIMITS,
} from "./provider-definition-scan.js";
export type {
  PayswapProviderDefinitionIssue,
  PayswapProviderDefinitionIssueCode,
} from "./provider-definition-scan.js";

export const PAYSWAP_PROVIDER_DEFINITION_SCHEMA_VERSION = 1 as const;

/** 保留发布者：内置身份归其批准的属主；其连字符前缀族一并保留。 */
export const PAYSWAP_PROVIDER_DEFINITION_RESERVED_PUBLISHERS = ["payswap", "zcode"] as const;

/** 一条操作请求 —— 只是「选用哪个已评审 profile 的哪些字段」，不是任何权限。 */
export interface PayswapProviderDefinitionOperation {
  readonly operation: PayswapOperationId;
  readonly environment: "sandbox";
  readonly profile: string;
  readonly inputFields: readonly string[];
  readonly outputFields: readonly string[];
}

/** 合法定义：形状合法、深冻结、**不可信** —— 裁决在 release policy 面。 */
export interface PayswapProviderDefinition {
  readonly schemaVersion: typeof PAYSWAP_PROVIDER_DEFINITION_SCHEMA_VERSION;
  readonly publisher: string;
  readonly providerId: string;
  readonly version: string;
  readonly requestedOperations: readonly PayswapProviderDefinitionOperation[];
}

export type PayswapProviderDefinitionParse =
  | { readonly kind: "valid"; readonly definition: PayswapProviderDefinition }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapProviderDefinitionIssue[] };

type Issue = PayswapProviderDefinitionIssue;
type Issues = Issue[];

/**
 * 解析一份适配器定义（纯函数）。报告序 = 首个字节级故障 → 内容问题（文档序）→
 * 结构问题（文档序），总数上限 32；任何 issue 在场即整体拒绝。
 */
export function parsePayswapProviderDefinition(bytes: Uint8Array): PayswapProviderDefinitionParse {
  if (!isBytes(bytes)) {
    return invalid([
      {
        code: "definition_invalid_input",
        path: "",
        detail: "the definition must be supplied as bytes",
        offset: null,
      },
    ]);
  }
  if (bytes.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxBytes) {
    return invalid([
      {
        code: "definition_too_large",
        path: "",
        detail: `the definition exceeds ${PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxBytes} bytes`,
        offset: 0,
      },
    ]);
  }
  let root: ScanNode;
  try {
    root = scanDocument(bytes);
  } catch (error) {
    if (error instanceof ScanAbort) return invalid([error.issue]);
    throw error;
  }
  // 内容问题与结构问题都报（各自文档序），一次离线测试给出完整诊断；总数上限 32。
  const issues: Issues = [];
  checkContent(root, "", issues);
  const definition = validateDocument(root, issues);
  if (definition === null || issues.length > 0) return invalid(issues);
  return { kind: "valid", definition };
}

/** 字节 = `Uint8Array`（含 Node 的 Buffer）；字符串、普通数组与其他视图一律拒绝。 */
function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function invalid(issues: readonly Issue[]): PayswapProviderDefinitionParse {
  return { kind: "invalid", issues: [...issues] };
}

// ---------------------------------------------------------------------------
// 结构校验：封闭 schema + 身份法则 + 操作 / 字段表闭集
// ---------------------------------------------------------------------------

const KEBAB_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PROFILE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-v[1-9][0-9]*$/;
const FIELD_NAME = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)*$/;
const SEMANTIC_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ROOT_KEYS: readonly string[] = [
  "schemaVersion",
  "publisher",
  "providerId",
  "version",
  "requestedOperations",
];
const OPERATION_KEYS: readonly string[] = [
  "operation",
  "environment",
  "profile",
  "inputFields",
  "outputFields",
];

type Fields = ReadonlyMap<string, ScanNode>;

function addIssue(
  issues: Issues,
  code: PayswapProviderDefinitionIssueCode,
  path: string,
  detail: string,
): void {
  if (issues.length < PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxIssues) {
    issues.push({ code, path, detail, offset: null });
  }
}

function isKebabId(value: string): boolean {
  return (
    value.length >= 2 &&
    value.length <= PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxIdentifierLength &&
    KEBAB_ID.test(value)
  );
}

function isProviderId(value: string): boolean {
  const dot = value.indexOf(".");
  if (dot === -1 || value.indexOf(".", dot + 1) !== -1) return false;
  return isKebabId(value.slice(0, dot)) && isKebabId(value.slice(dot + 1));
}

// 三条文法谓词对外：provider identity 法则复用同一份文法，仓库里不出现第二份。

/** `providerId` 文法：`<publisher>.<name>`，两段各为 2–63 字符的小写连字符标识符。 */
export function isPayswapDefinitionProviderId(value: string): boolean {
  return isProviderId(value);
}

/** `version` 文法：`MAJOR.MINOR.PATCH`，无前导零、预发布或构建段，至多 32 字符。 */
export function isPayswapDefinitionVersion(value: string): boolean {
  return (
    value.length <= PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxVersionLength && SEMANTIC_VERSION.test(value)
  );
}

/** `profile` 文法：小写连字符标识符，以 `-v<正整数>` 结尾，至多 63 字符（只判形状；是否存在由目录裁决）。 */
export function isPayswapDefinitionProfileId(value: string): boolean {
  return (
    value.length <= PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxIdentifierLength && PROFILE_ID.test(value)
  );
}

/** 保留发布者：`payswap` / `zcode` 及其连字符前缀族。 */
export function isPayswapReservedPublisher(value: string): boolean {
  return PAYSWAP_PROVIDER_DEFINITION_RESERVED_PUBLISHERS.some(
    (reserved) => value === reserved || value.startsWith(`${reserved}-`),
  );
}

/** `publisher` 文法：2–63 字符的小写连字符标识符，且不在保留族内（与 `providerId` 的前缀段同一文法）。 */
export function isPayswapDefinitionPublisher(value: string): boolean {
  return isKebabId(value) && !isPayswapReservedPublisher(value);
}

function textField(fields: Fields, key: string, path: string, issues: Issues): string | null {
  const node = fields.get(key);
  if (node === undefined) return null;
  if (node.t !== "string") {
    addIssue(issues, "definition_invalid_field", childPath(path, key), "expected a string");
    return null;
  }
  return node.value;
}

function fieldList(
  fields: Fields,
  key: string,
  path: string,
  minimum: number,
  issues: Issues,
): readonly string[] | null {
  const node = fields.get(key);
  if (node === undefined) return null;
  const listPath = childPath(path, key);
  if (node.t !== "array") {
    addIssue(issues, "definition_invalid_field", listPath, "expected an array of field names");
    return null;
  }
  if (
    node.items.length < minimum ||
    node.items.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxFieldsPerList
  ) {
    addIssue(
      issues,
      "definition_limit_exceeded",
      listPath,
      `the list must hold between ${minimum} and ${PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxFieldsPerList} field names`,
    );
  }
  const seen = new Set<string>();
  const names: string[] = [];
  node.items.forEach((item, index) => {
    const itemPath = `${listPath}[${index}]`;
    if (item.t !== "string") {
      addIssue(issues, "definition_invalid_field", itemPath, "a field name must be a string");
      return;
    }
    if (
      item.value.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxFieldNameLength ||
      !FIELD_NAME.test(item.value)
    ) {
      addIssue(issues, "definition_invalid_field", itemPath, "expected a lowercase camelCase field name");
      return;
    }
    if (seen.has(item.value)) {
      addIssue(issues, "definition_duplicate_field", itemPath, "duplicate field name in one list");
      return;
    }
    seen.add(item.value);
    names.push(item.value);
  });
  return names;
}

function validateOperation(
  item: ScanNode,
  path: string,
  seenOperations: ReadonlySet<string>,
  issues: Issues,
): PayswapProviderDefinitionOperation | null {
  if (item.t !== "object") {
    addIssue(issues, "definition_invalid_field", path, "an operation request must be an object");
    return null;
  }
  const before = issues.length;
  const fields = new Map(item.entries);
  for (const [key] of item.entries) {
    if (!OPERATION_KEYS.includes(key)) {
      addIssue(issues, "definition_unknown_field", path, `unknown field ${safeLabel(key)}`);
    }
  }
  for (const key of OPERATION_KEYS) {
    if (!fields.has(key)) {
      addIssue(issues, "definition_field_missing", childPath(path, key), `missing required field ${key}`);
    }
  }
  const operation = textField(fields, "operation", path, issues);
  const operationId = operation !== null && isPayswapOperationId(operation) ? operation : null;
  if (operation !== null && operationId === null) {
    addIssue(issues, "definition_operation_unsupported", childPath(path, "operation"), "operation is outside the closed vocabulary");
  }
  const environment = textField(fields, "environment", path, issues);
  if (environment === "live") {
    addIssue(issues, "definition_environment_unsupported", childPath(path, "environment"), "live is operator-gated and cannot be requested by a definition");
  } else if (environment !== null && environment !== "sandbox") {
    addIssue(issues, "definition_invalid_field", childPath(path, "environment"), 'environment must be "sandbox"');
  }
  const profile = textField(fields, "profile", path, issues);
  if (
    profile !== null &&
    (profile.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxIdentifierLength || !PROFILE_ID.test(profile))
  ) {
    addIssue(issues, "definition_invalid_field", childPath(path, "profile"), "expected a lowercase profile id ending in -v<number>");
  }
  const inputFields = fieldList(fields, "inputFields", path, 0, issues);
  const outputFields = fieldList(fields, "outputFields", path, 1, issues);
  if (operationId !== null && seenOperations.has(operationId)) {
    addIssue(issues, "definition_duplicate_operation", childPath(path, "operation"), "operation is requested twice");
  }
  if (issues.length > before) return null;
  if (operationId === null || profile === null || inputFields === null || outputFields === null) {
    return null;
  }
  return {
    operation: operationId,
    environment: "sandbox",
    profile,
    inputFields,
    outputFields,
  };
}

function validateDocument(root: ScanNode, issues: Issues): PayswapProviderDefinition | null {
  if (root.t !== "object") {
    addIssue(issues, "definition_invalid_field", "", "the document must be a JSON object");
    return null;
  }
  const fields = new Map(root.entries);
  for (const [key] of root.entries) {
    if (!ROOT_KEYS.includes(key)) {
      addIssue(issues, "definition_unknown_field", "", `unknown field ${safeLabel(key)}`);
    }
  }
  for (const key of ROOT_KEYS) {
    if (!fields.has(key)) addIssue(issues, "definition_field_missing", key, `missing required field ${key}`);
  }
  const schemaVersion = fields.get("schemaVersion");
  if (schemaVersion !== undefined) {
    if (schemaVersion.t !== "number") {
      addIssue(issues, "definition_invalid_field", "schemaVersion", "expected an integer");
    } else if (schemaVersion.value !== PAYSWAP_PROVIDER_DEFINITION_SCHEMA_VERSION) {
      addIssue(
        issues,
        "definition_schema_version_unsupported",
        "schemaVersion",
        `only schemaVersion ${PAYSWAP_PROVIDER_DEFINITION_SCHEMA_VERSION} is supported`,
      );
    }
  }
  const publisher = textField(fields, "publisher", "", issues);
  const publisherValid = publisher !== null && isKebabId(publisher);
  if (publisher !== null && !publisherValid) {
    addIssue(issues, "definition_invalid_field", "publisher", "expected a lowercase hyphenated identifier of 2 to 63 characters");
  } else if (publisher !== null && isPayswapReservedPublisher(publisher)) {
    addIssue(issues, "definition_reserved_identity", "publisher", "publisher is reserved");
  }
  const providerId = textField(fields, "providerId", "", issues);
  const providerIdValid = providerId !== null && isProviderId(providerId);
  if (providerId !== null && !providerIdValid) {
    addIssue(issues, "definition_invalid_field", "providerId", "expected <publisher>.<name>, both lowercase hyphenated identifiers");
  }
  if (publisherValid && providerIdValid && !providerId.startsWith(`${publisher}.`)) {
    addIssue(issues, "definition_identity_mismatch", "providerId", "providerId must sit under its publisher");
  }
  const version = textField(fields, "version", "", issues);
  if (version !== null && !isPayswapDefinitionVersion(version)) {
    addIssue(issues, "definition_invalid_field", "version", "expected MAJOR.MINOR.PATCH without leading zeros");
  }
  const requested = fields.get("requestedOperations");
  const operations: PayswapProviderDefinitionOperation[] = [];
  const seenOperations = new Set<string>();
  if (requested !== undefined) {
    if (requested.t !== "array") {
      addIssue(issues, "definition_invalid_field", "requestedOperations", "expected an array of operation requests");
    } else {
      if (
        requested.items.length < 1 ||
        requested.items.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxOperations
      ) {
        addIssue(
          issues,
          "definition_limit_exceeded",
          "requestedOperations",
          `between 1 and ${PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxOperations} operations must be requested`,
        );
      }
      requested.items.forEach((item, index) => {
        const validated = validateOperation(item, `requestedOperations[${index}]`, seenOperations, issues);
        if (validated === null) return;
        seenOperations.add(validated.operation);
        operations.push(validated);
      });
    }
  }
  if (issues.length > 0) return null;
  if (publisher === null || providerId === null || version === null) {
    // 结构上不可达：任一必需字段缺席或非法都已在上面留下 issue。
    throw new Error("provider definition validator desynchronized");
  }
  return Object.freeze({
    schemaVersion: PAYSWAP_PROVIDER_DEFINITION_SCHEMA_VERSION,
    publisher,
    providerId,
    version,
    requestedOperations: Object.freeze(
      operations.map((operation) =>
        Object.freeze({
          operation: operation.operation,
          environment: "sandbox",
          profile: operation.profile,
          inputFields: Object.freeze([...operation.inputFields]),
          outputFields: Object.freeze([...operation.outputFields]),
        }),
      ),
    ),
  });
}
