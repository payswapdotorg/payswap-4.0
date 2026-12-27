/**
 * PaySwap provider definition v1 —— 不可信文本层：字节扫描器 + 内容法则 + 拒绝词表。
 *
 * 从 provider-definition.ts 拆出（该文件越过 800 行架构上限）。法则原样，规范全文 =
 * docs/payswap/p9/provider-admission.md「Frozen v1 definition」，立法 = 本目录 CONTRACT.md
 * 「P8.3 —— provider definition v1」。本模块不进 barrel：公开导出面不变（provider-definition
 * 同名再导出）。依赖方向单向 —— 本模块零 import，只依赖字节数组与自身的常量。
 *
 * 1. **字节级先行**（先于任何内容与结构判断，只报首错）：仅 ASCII（BOM 与一切 > 0x7F 的
 *    字节即拒 —— 即含一切非法 UTF-8）；字符串内不允许任何转义序列；数字只收安全范围内的
 *    整数字面量；容器嵌套 ≤ 12 层；重复键与 `__proto__` 族键即拒；扫描期对象以条目数组
 *    承载 —— 不可信键永不成为普通对象的属性名。大小上限由调用方在扫描前裁决。
 * 2. **内容法则**（形状合法也不放行，对一切键与值生效）：形似凭据或 URL 即拒 ——
 *    标识符是单词不是令牌。
 * 3. **有界代价**：每个字节只被扫描常数次；形状检测不得使用会二次回溯的模式
 *    （JWT 形状因此走有界扫描，见 looksLikeJwt）。
 * 4. **不回显**：路径段与说明只放行合规短标识符；其余键记作 `<key>`。
 */

/** v1 冻结上限（规范表 = provider-admission「Frozen v1 definition」）。 */
export const PAYSWAP_PROVIDER_DEFINITION_LIMITS = Object.freeze({
  /** 256 KiB。 */
  maxBytes: 256 * 1024,
  maxDepth: 12,
  maxOperations: 32,
  maxFieldsPerList: 64,
  maxIdentifierLength: 63,
  maxVersionLength: 32,
  maxFieldNameLength: 64,
  maxWordLength: 20,
  maxIssues: 32,
});

/** typed 拒绝码闭集（定义面专用；与执行面 / 规划面的拒绝码族永不混用）。 */
export const PAYSWAP_PROVIDER_DEFINITION_ISSUE_CODES = [
  "definition_invalid_input",
  "definition_too_large",
  "definition_invalid_encoding",
  "definition_invalid_json",
  "definition_escape_not_allowed",
  "definition_number_unsafe",
  "definition_too_deep",
  "definition_duplicate_key",
  "definition_forbidden_key",
  "definition_schema_version_unsupported",
  "definition_unknown_field",
  "definition_field_missing",
  "definition_invalid_field",
  "definition_limit_exceeded",
  "definition_operation_unsupported",
  "definition_environment_unsupported",
  "definition_duplicate_operation",
  "definition_duplicate_field",
  "definition_identity_mismatch",
  "definition_reserved_identity",
  "definition_embedded_secret",
  "definition_url",
] as const;
export type PayswapProviderDefinitionIssueCode =
  (typeof PAYSWAP_PROVIDER_DEFINITION_ISSUE_CODES)[number];

export interface PayswapProviderDefinitionIssue {
  readonly code: PayswapProviderDefinitionIssueCode;
  /** 字段路径（`requestedOperations[2].inputFields[4]`；根 = 空串）。 */
  readonly path: string;
  /** 固定说明 —— 永不回显输入值（本身合规的短标识符除外）。 */
  readonly detail: string;
  /** 字节级问题的字节偏移；结构问题为 null。 */
  readonly offset: number | null;
}

/** 扫描出的值树：对象以条目数组承载 —— 不可信键永不成为普通对象的属性名。 */
export type ScanNode =
  | { readonly t: "object"; readonly entries: readonly (readonly [string, ScanNode])[] }
  | { readonly t: "array"; readonly items: readonly ScanNode[] }
  | { readonly t: "string"; readonly value: string }
  | { readonly t: "number"; readonly value: number }
  | { readonly t: "boolean"; readonly value: boolean }
  | { readonly t: "null" };

interface ScanState {
  readonly bytes: Uint8Array;
  pos: number;
}

/** 扫描器的 unwinding 信号 —— 只在 parsePayswapProviderDefinition 内被捕获。 */
export class ScanAbort {
  readonly issue: PayswapProviderDefinitionIssue;
  constructor(issue: PayswapProviderDefinitionIssue) {
    this.issue = issue;
  }
}

const EOF = -1;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const COMMA = 0x2c;
const MINUS = 0x2d;
const DOT = 0x2e;
const DIGIT_ZERO = 0x30;
const DIGIT_NINE = 0x39;
const COLON = 0x3a;
const LETTER_E = 0x45;
const LEFT_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const LOWER_E = 0x65;
const LOWER_F = 0x66;
const LOWER_N = 0x6e;
const LOWER_T = 0x74;
const DELETE = 0x7f;
const ASCII_MAX = 0x7f;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;
const TRUE_BYTES: readonly number[] = [0x74, 0x72, 0x75, 0x65];
const FALSE_BYTES: readonly number[] = [0x66, 0x61, 0x6c, 0x73, 0x65];
const NULL_BYTES: readonly number[] = [0x6e, 0x75, 0x6c, 0x6c];

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function abort(
  code: PayswapProviderDefinitionIssueCode,
  path: string,
  detail: string,
  offset: number,
): never {
  throw new ScanAbort({ code, path, detail, offset });
}

function peek(state: ScanState): number {
  return state.pos < state.bytes.length ? (state.bytes[state.pos] ?? EOF) : EOF;
}

function skipWhitespace(state: ScanState): void {
  while (state.pos < state.bytes.length) {
    const byte = state.bytes[state.pos] ?? EOF;
    if (byte !== SPACE && byte !== TAB && byte !== LINE_FEED && byte !== CARRIAGE_RETURN) return;
    state.pos += 1;
  }
}

/** 路径段只回显合规短标识符；其余键（可能就是一枚凭据）一律记作 `<key>`。 */
const IDENTIFIER_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function childPath(path: string, key: string): string {
  const segment =
    IDENTIFIER_KEY.test(key) && contentIssue(key, "") === null ? key : "<key>";
  return path === "" ? segment : `${path}.${segment}`;
}

/** 字节 → 值树。只报首个字节级故障（以 ScanAbort 上抛，由调用方转成 typed 拒绝）。 */
export function scanDocument(bytes: Uint8Array): ScanNode {
  // 仅 ASCII：一个线性预扫描同时挡住 BOM、同形字与一切非法 UTF-8。
  for (let index = 0; index < bytes.length; index += 1) {
    if ((bytes[index] ?? 0) > ASCII_MAX) {
      const bom = index === 0 && bytes[1] === 0xbb && bytes[2] === 0xbf;
      abort(
        "definition_invalid_encoding",
        "",
        bom ? "a byte order mark is not allowed" : "the definition must be ASCII only",
        index,
      );
    }
  }
  const state: ScanState = { bytes, pos: 0 };
  skipWhitespace(state);
  if (state.pos >= bytes.length) {
    abort("definition_invalid_json", "", "the document is empty", state.pos);
  }
  const root = scanValue(state, 1, "");
  skipWhitespace(state);
  if (state.pos < bytes.length) {
    abort("definition_invalid_json", "", "trailing content after the document", state.pos);
  }
  return root;
}

function scanValue(state: ScanState, depth: number, path: string): ScanNode {
  const byte = peek(state);
  if (byte === LEFT_BRACE) return scanObject(state, depth, path);
  if (byte === LEFT_BRACKET) return scanArray(state, depth, path);
  if (byte === QUOTE) return { t: "string", value: scanString(state, path) };
  if (byte === MINUS || (byte >= DIGIT_ZERO && byte <= DIGIT_NINE)) {
    return scanNumber(state, path);
  }
  if (byte === LOWER_T) return scanLiteral(state, TRUE_BYTES, { t: "boolean", value: true }, path);
  if (byte === LOWER_F) return scanLiteral(state, FALSE_BYTES, { t: "boolean", value: false }, path);
  if (byte === LOWER_N) return scanLiteral(state, NULL_BYTES, { t: "null" }, path);
  return abort("definition_invalid_json", path, "expected a JSON value", state.pos);
}

function scanLiteral(
  state: ScanState,
  literal: readonly number[],
  node: ScanNode,
  path: string,
): ScanNode {
  for (const expected of literal) {
    if (peek(state) !== expected) {
      abort("definition_invalid_json", path, "invalid JSON literal", state.pos);
    }
    state.pos += 1;
  }
  return node;
}

function scanString(state: ScanState, path: string): string {
  const start = state.pos;
  state.pos += 1;
  let value = "";
  for (;;) {
    const byte = peek(state);
    if (byte === QUOTE) {
      state.pos += 1;
      return value;
    }
    if (byte === EOF) abort("definition_invalid_json", path, "unterminated string", start);
    if (byte === BACKSLASH) {
      abort(
        "definition_escape_not_allowed",
        path,
        "escape sequences are not allowed in strings",
        state.pos,
      );
    }
    if (byte < SPACE || byte === DELETE) {
      abort("definition_invalid_json", path, "control character in a string", state.pos);
    }
    value += String.fromCharCode(byte);
    state.pos += 1;
  }
}

function scanNumber(state: ScanState, path: string): ScanNode {
  const start = state.pos;
  let negative = false;
  if (peek(state) === MINUS) {
    negative = true;
    state.pos += 1;
  }
  const first = peek(state);
  if (first === DIGIT_ZERO) {
    state.pos += 1;
    const next = peek(state);
    if (next >= DIGIT_ZERO && next <= DIGIT_NINE) {
      abort("definition_invalid_json", path, "leading zeros are not allowed", start);
    }
  } else if (first > DIGIT_ZERO && first <= DIGIT_NINE) {
    while (peek(state) >= DIGIT_ZERO && peek(state) <= DIGIT_NINE) state.pos += 1;
  } else {
    abort("definition_invalid_json", path, "expected a number", start);
  }
  const next = peek(state);
  if (next === DOT || next === LETTER_E || next === LOWER_E) {
    abort("definition_number_unsafe", path, "only integer literals are allowed", start);
  }
  let value = 0;
  for (let index = start + (negative ? 1 : 0); index < state.pos; index += 1) {
    const digit = (state.bytes[index] ?? DIGIT_ZERO) - DIGIT_ZERO;
    // 逐位累加前先判界：一旦越界立即拒绝，绝不接受一个已被舍入的数。
    if (value > Math.floor((Number.MAX_SAFE_INTEGER - digit) / 10)) {
      abort("definition_number_unsafe", path, "number outside the safe integer range", start);
    }
    value = value * 10 + digit;
  }
  if (negative && value === 0) abort("definition_invalid_json", path, "-0 is not allowed", start);
  return { t: "number", value: negative ? -value : value };
}

function scanObject(state: ScanState, depth: number, path: string): ScanNode {
  if (depth > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxDepth) {
    abort("definition_too_deep", path, "nesting deeper than 12 containers", state.pos);
  }
  state.pos += 1;
  const entries: [string, ScanNode][] = [];
  const seen = new Set<string>();
  skipWhitespace(state);
  if (peek(state) === RIGHT_BRACE) {
    state.pos += 1;
    return { t: "object", entries };
  }
  for (;;) {
    skipWhitespace(state);
    if (peek(state) !== QUOTE) {
      abort("definition_invalid_json", path, "expected an object key", state.pos);
    }
    const keyOffset = state.pos;
    const key = scanString(state, path);
    if (FORBIDDEN_KEYS.has(key)) {
      abort("definition_forbidden_key", childPath(path, key), "forbidden object key", keyOffset);
    }
    // 同键两解是歧义输入：拒绝，而不是像 JSON.parse 那样静默取末值。
    if (seen.has(key)) {
      abort("definition_duplicate_key", path, `duplicate key ${safeLabel(key)}`, keyOffset);
    }
    seen.add(key);
    skipWhitespace(state);
    if (peek(state) !== COLON) {
      abort("definition_invalid_json", path, "expected ':' after an object key", state.pos);
    }
    state.pos += 1;
    skipWhitespace(state);
    entries.push([key, scanValue(state, depth + 1, childPath(path, key))]);
    skipWhitespace(state);
    const next = peek(state);
    if (next === COMMA) {
      state.pos += 1;
      continue;
    }
    if (next === RIGHT_BRACE) {
      state.pos += 1;
      return { t: "object", entries };
    }
    abort("definition_invalid_json", path, "expected ',' or '}' in an object", state.pos);
  }
}

function scanArray(state: ScanState, depth: number, path: string): ScanNode {
  if (depth > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxDepth) {
    abort("definition_too_deep", path, "nesting deeper than 12 containers", state.pos);
  }
  state.pos += 1;
  const items: ScanNode[] = [];
  skipWhitespace(state);
  if (peek(state) === RIGHT_BRACKET) {
    state.pos += 1;
    return { t: "array", items };
  }
  for (;;) {
    skipWhitespace(state);
    items.push(scanValue(state, depth + 1, `${path}[${items.length}]`));
    skipWhitespace(state);
    const next = peek(state);
    if (next === COMMA) {
      state.pos += 1;
      continue;
    }
    if (next === RIGHT_BRACKET) {
      state.pos += 1;
      return { t: "array", items };
    }
    abort("definition_invalid_json", path, "expected ',' or ']' in an array", state.pos);
  }
}

// ---------------------------------------------------------------------------
// 内容法则：标识符是单词不是令牌（对一切键与值生效）
// ---------------------------------------------------------------------------

// 每个模式在每个起点上要么 O(1) 失败、要么立即成功；唯一会二次回溯的形状（JWT 的无界
// 贪婪段）改用有界扫描 looksLikeJwt。新增模式必须保持这一性质。
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /(?:^|[.-])(?:sk|rk|pk)[-_](?:live|test)?[-_][a-z0-9-]{8,}/i,
  /-----BEGIN|PRIVATE KEY|whsec[_-]/i,
  /(?:^|[.-])(?:ghp|gho|ghu|ghs|ghr|xox[baprs]|github_pat)[-_][a-z0-9-]{8,}/i,
  /(?:^|[.-])(?:akia|asia)[a-z0-9]{16}(?![a-z0-9])/i,
  /(?:^|[^a-z0-9])[0-9a-f]{32,}(?![a-z0-9])/i,
];
const URL_PATTERNS: readonly RegExp[] = [/^[a-z][a-z0-9+.-]*:/i, /\/\//, /^www\./i];
const BASE64URL_SEGMENT = /^[a-z0-9_-]+$/i;
/** JWT 头段 / 载荷段的扫描窗口 —— 超出窗口即不认此形状。 */
const JWT_HEADER_SPAN = 512;
const JWT_PAYLOAD_SPAN = 8192;

/**
 * JWT 形状：`eyJ` + base64url 头段 · 载荷段 · 签名段。逐出现点做有界扫描而不用正则：
 * `eyJ[a-z0-9_-]{8,}\.` 在无点的 `eyJeyJ…` 长串上每个起点都回溯到串尾（实测 150 KB
 * 耗时 7.5 s）；有界扫描的代价 = 出现点数 × 窗口。
 */
function looksLikeJwt(value: string): boolean {
  const text = value.toLowerCase();
  for (let start = text.indexOf("eyj"); start !== -1; start = text.indexOf("eyj", start)) {
    const headerEnd = dotWithin(text, start + 3, JWT_HEADER_SPAN);
    if (headerEnd === -1) {
      start += 3;
      continue;
    }
    const payloadEnd = dotWithin(text, headerEnd + 1, JWT_PAYLOAD_SPAN);
    const header = text.slice(start + 3, headerEnd);
    const payload = payloadEnd === -1 ? "" : text.slice(headerEnd + 1, payloadEnd);
    const headerIsSegment = header.length >= 8 && BASE64URL_SEGMENT.test(header);
    if (headerIsSegment && payload.length >= 4 && BASE64URL_SEGMENT.test(payload)) return true;
    // 头段内无点：若头段本身是 base64url，落在其中的其余出现点的头段是它的后缀、
    // 载荷扫描相同 —— 必然同结论，直接跳到该点之后。
    start = headerIsSegment ? headerEnd : start + 3;
  }
  return false;
}

function dotWithin(text: string, from: number, span: number): number {
  const end = Math.min(text.length, from + span);
  for (let index = from; index < end; index += 1) {
    if (text.charCodeAt(index) === DOT) return index;
  }
  return -1;
}

/** 单词 = 连字符 / 点分隔的段，或驼峰里的小写词。 */
function wordsOf(value: string): readonly string[] {
  return value.split(/[-.]+|(?=[A-Z])/).filter((word) => word !== "");
}

/** 一个键或字符串值触犯的内容法则；合规则 null。 */
export function contentIssue(value: string, path: string): PayswapProviderDefinitionIssue | null {
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(value)) || looksLikeJwt(value)) {
    return { code: "definition_embedded_secret", path, detail: "value is shaped like a credential", offset: null };
  }
  if (wordsOf(value).some((word) => word.length > PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxWordLength)) {
    return {
      code: "definition_embedded_secret",
      path,
      detail: `a single word is longer than ${PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxWordLength} characters`,
      offset: null,
    };
  }
  if (URL_PATTERNS.some((pattern) => pattern.test(value))) {
    return { code: "definition_url", path, detail: "value is shaped like a URL", offset: null };
  }
  return null;
}

/** 说明里唯一允许出现的输入值：合规的短标识符，且自身未触发内容法则。 */
export function safeLabel(value: string): string {
  const safe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && contentIssue(value, "") === null;
  return safe ? `"${value}"` : "(name withheld)";
}

/** 文档序遍历一切键与字符串值，把触犯内容法则的键与值记入 issues；到达上限即停。 */
export function checkContent(node: ScanNode, path: string, issues: PayswapProviderDefinitionIssue[]): void {
  if (issues.length >= PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxIssues) return;
  if (node.t === "string") {
    const issue = contentIssue(node.value, path);
    if (issue !== null) issues.push(issue);
    return;
  }
  if (node.t === "array") {
    node.items.forEach((item, index) => checkContent(item, `${path}[${index}]`, issues));
    return;
  }
  if (node.t === "object") {
    for (const [key, value] of node.entries) {
      const keyIssue = contentIssue(key, childPath(path, key));
      if (keyIssue !== null) issues.push(keyIssue);
      checkContent(value, childPath(path, key), issues);
    }
  }
}
