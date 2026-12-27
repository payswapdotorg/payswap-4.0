/**
 * PaySwap release policy v1 —— 内部工具层（不进 barrel）：字节扫描适配 + 规范 base64 +
 * issue 工具。公开导出面在 release-policy.ts 与 release-policy-document.ts。
 *
 * 字节法则不在本模块重写：直接复用 provider-definition-scan 的线性扫描器（纯 ASCII、无转义、
 * 整数字面量、嵌套 ≤ 12、重复键即拒、只报首错），只把它抛出的**定义面**拒绝码映射为
 * **release 面**拒绝码 —— 两套词表永不混用。本模块对任何输入不授予信任、不触网络、不读时钟。
 */

import { childPath, safeLabel, scanDocument, ScanAbort, type ScanNode } from "./provider-definition-scan.js";

/** typed 拒绝码闭集（release 面专用；与定义面 / profile 面 / 执行面的拒绝码族永不混用）。 */
export const PAYSWAP_RELEASE_ISSUE_CODES = [
  "release_invalid_input",
  "release_too_large",
  "release_invalid_encoding",
  "release_invalid_json",
  "release_escape_not_allowed",
  "release_number_unsafe",
  "release_too_deep",
  "release_duplicate_key",
  "release_forbidden_key",
  "release_schema_version_unsupported",
  "release_field_missing",
  "release_unknown_field",
  "release_invalid_field",
  "release_limit_exceeded",
  "release_duplicate_item",
  "release_key_unknown",
  "release_signature_invalid",
  "release_digest_mismatch",
  "release_identity_mismatch",
  "release_contract_unsupported",
  "release_catalogue_unsupported",
  "release_platform_unsupported",
  "release_operation_not_requested",
  "release_definition_invalid",
  "release_profile_incompatible",
  "release_publisher_signature_invalid",
  "release_not_yet_valid",
  "release_expired",
  "release_rollback",
] as const;
export type PayswapReleaseIssueCode = (typeof PAYSWAP_RELEASE_ISSUE_CODES)[number];

export interface PayswapReleaseIssue {
  readonly code: PayswapReleaseIssueCode;
  /** 字段路径：bundle 面 = `release.signature`；策略文档面 = `operations[0].profile`；根 = 空串。 */
  readonly path: string;
  /** 固定说明 —— 永不回显非标识符的输入值。 */
  readonly detail: string;
}

/** 字节级故障的码映射：定义面 → release 面（一一对应；其余定义面专用码不该从扫描器出来）。 */
const SCAN_CODES: ReadonlyMap<string, PayswapReleaseIssueCode> = new Map([
  ["definition_invalid_encoding", "release_invalid_encoding"],
  ["definition_invalid_json", "release_invalid_json"],
  ["definition_escape_not_allowed", "release_escape_not_allowed"],
  ["definition_number_unsafe", "release_number_unsafe"],
  ["definition_too_deep", "release_too_deep"],
  ["definition_duplicate_key", "release_duplicate_key"],
  ["definition_forbidden_key", "release_forbidden_key"],
]);

export type PayswapReleaseScan =
  | { readonly kind: "scanned"; readonly root: ScanNode }
  | { readonly kind: "invalid"; readonly issue: PayswapReleaseIssue };

/** 字节 → 值树；首个字节级故障即返回 typed issue（把定义面的措辞换成中性的「document」）。 */
export function scanReleaseDocument(bytes: Uint8Array): PayswapReleaseScan {
  try {
    return { kind: "scanned", root: scanDocument(bytes) };
  } catch (error) {
    if (!(error instanceof ScanAbort)) throw error;
    const code = SCAN_CODES.get(error.issue.code);
    if (code === undefined) throw error;
    return {
      kind: "invalid",
      issue: {
        code,
        path: error.issue.path,
        detail: error.issue.detail.replace("the definition", "the document"),
      },
    };
  }
}

/** 字节 = `Uint8Array`（含 Node 的 Buffer）；字符串、普通数组与其他视图一律拒绝。 */
export function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

export function addReleaseIssue(
  issues: PayswapReleaseIssue[],
  code: PayswapReleaseIssueCode,
  path: string,
  detail: string,
): void {
  if (issues.length < 32) issues.push({ code, path, detail });
}

/** 对象节点 → 条目表；非对象返回 null（是否报错由调用方决定）。 */
export function releaseEntries(node: ScanNode): ReadonlyMap<string, ScanNode> | null {
  return node.t === "object" ? new Map(node.entries) : null;
}

/** 未知键的路径段与说明：路径沿用定义词表（合规短标识符回显，否则 `<key>`），说明只放行安全标签。 */
export function releaseUnknownKey(path: string, key: string): PayswapReleaseIssue {
  return {
    code: "release_unknown_field",
    path: childPath(path, key),
    detail: `unknown field ${safeLabel(key)}`,
  };
}

const BASE64_DATA = 4;

function isBase64Char(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f
  );
}

/**
 * 规范 base64 解码：标准字母表、长度为 4 的倍数、尾部补位，且解码再编码必须得到同一文本
 * （Node 的解码器宽容 —— 多余的补位、混入的字符都会被静默忽略，这里一律拒绝）。任何其它
 * 形状返回 null：不修补、不猜测。每个字符只看一次。
 */
export function decodeCanonicalBase64(value: string): Uint8Array | null {
  const length = value.length;
  if (length === 0 || length % BASE64_DATA !== 0) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  for (let index = 0; index < length - padding; index += 1) {
    if (!isBase64Char(value.charCodeAt(index))) return null;
  }
  const decoded = Buffer.from(value, "base64");
  return decoded.length > 0 && decoded.toString("base64") === value ? new Uint8Array(decoded) : null;
}
