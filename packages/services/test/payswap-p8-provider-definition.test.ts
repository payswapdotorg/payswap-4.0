/**
 * PaySwap P8.3 —— 用户适配器定义（provider definition）v1 严格解析器法则电池
 * （TL handoff 2026-12-27 §4；规范 = docs/payswap/p9/provider-admission.md
 * 「Frozen v1 definition」；立法 = shared payswap CONTRACT.md「P8.3 —— provider
 * definition v1」；RED 先行）。
 *
 * 解析器是纯函数、零权限。本电池钉住：
 * 1. 合法输出 = 深冻结的**不可信**形状（与 handoff 示例逐字段相等）；
 * 2. 字节级拒绝面先于结构（大小 / 编码 / 转义 / 数字 / 深度 / JSON 语法）；
 * 3. 重复键与原型键（同键两解 = 歧义输入；原型污染结构性关闭）；
 * 4. 封闭 schema 与 typed 拒绝面（路径、文档序、32 条上限、不回显）；
 * 5. 身份法则（命名空间绑定、保留发布者、严格版本号）；
 * 6. 操作 / 环境 / profile / 字段表的闭集与上限；
 * 7. 内容法则（形状合法的凭据与 URL 也不放行）与隔离（源码零宿主模块导入）。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as shared from "@zcode/shared/payswap";

type ParseResult = ReturnType<typeof shared.parsePayswapProviderDefinition>;
type Issue = ParseResult extends { readonly issues: readonly (infer I)[] } ? I : never;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const parseText = (text: string): ParseResult =>
  shared.parsePayswapProviderDefinition(encode(text));
const parseJson = (value: unknown): ParseResult => parseText(JSON.stringify(value));
const codesOf = (result: ParseResult): readonly string[] =>
  result.kind === "invalid" ? result.issues.map((issue) => issue.code) : [];
const issuesOf = (result: ParseResult): readonly Issue[] =>
  result.kind === "invalid" ? result.issues : [];
const textOf = (issues: readonly Issue[]): string => JSON.stringify(issues);

const SAMPLE = {
  schemaVersion: 1,
  publisher: "example-labs",
  providerId: "example-labs.example-pay",
  version: "1.0.0",
  requestedOperations: [
    {
      operation: "payment_objects.read",
      environment: "sandbox",
      profile: "payment-lookup-v1",
      inputFields: ["paymentReference"],
      outputFields: ["reference", "amountMinor", "currency", "status"],
    },
  ],
};
const LOOKUP = SAMPLE.requestedOperations[0];
const doc = (overrides: Record<string, unknown> = {}): unknown => ({ ...SAMPLE, ...overrides });
const withOperation = (overrides: Record<string, unknown>): unknown => ({
  ...SAMPLE,
  requestedOperations: [{ ...LOOKUP, ...overrides }],
});
const without = (key: string): unknown => {
  const rest: Record<string, unknown> = { ...SAMPLE };
  delete rest[key];
  return rest;
};

describe("accepts the frozen v1 shape", () => {
  it("parses the handoff's illustrative definition into a frozen untrusted value", () => {
    const result = parseJson(SAMPLE);
    expect(result).toEqual({ kind: "valid", definition: SAMPLE });
    if (result.kind !== "valid") throw new Error("expected a valid definition");
    expect(Object.isFrozen(result.definition)).toBe(true);
    expect(Object.isFrozen(result.definition.requestedOperations)).toBe(true);
    expect(Object.isFrozen(result.definition.requestedOperations[0])).toBe(true);
    expect(Object.isFrozen(result.definition.requestedOperations[0]?.outputFields)).toBe(true);
  });

  it("ignores insignificant whitespace and key order", () => {
    const reordered = JSON.stringify(
      {
        requestedOperations: [
          {
            outputFields: ["reference", "amountMinor", "currency", "status"],
            inputFields: ["paymentReference"],
            profile: "payment-lookup-v1",
            environment: "sandbox",
            operation: "payment_objects.read",
          },
        ],
        version: "1.0.0",
        providerId: "example-labs.example-pay",
        publisher: "example-labs",
        schemaVersion: 1,
      },
      null,
      4,
    );
    expect(parseText(reordered)).toEqual({ kind: "valid", definition: SAMPLE });
  });

  it("is deterministic: the same bytes give a deep-equal result", () => {
    const bytes = encode(JSON.stringify(doc()));
    expect(shared.parsePayswapProviderDefinition(bytes)).toEqual(
      shared.parsePayswapProviderDefinition(bytes),
    );
  });
});

describe("byte-level refusals come before structure", () => {
  it("refuses an empty document and non-byte input without throwing", () => {
    expect(codesOf(parseText(""))).toEqual(["definition_invalid_json"]);
    for (const input of [undefined, null, "{}", ["{"]]) {
      expect(
        codesOf(shared.parsePayswapProviderDefinition(input as never)),
      ).toEqual(["definition_invalid_input"]);
    }
  });

  it("refuses more than 262144 bytes and accepts exactly that many", () => {
    const base = JSON.stringify(SAMPLE);
    const padded = (size: number): string => `${base}${" ".repeat(size - base.length)}`;
    expect(parseText(padded(262_144)).kind).toBe("valid");
    const oversized = parseText(padded(262_145));
    expect(codesOf(oversized)).toEqual(["definition_too_large"]);
  });

  it("refuses a byte order mark, non-ASCII text and invalid UTF-8", () => {
    const base = encode(JSON.stringify(SAMPLE));
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...base]);
    expect(codesOf(shared.parsePayswapProviderDefinition(bom))).toEqual([
      "definition_invalid_encoding",
    ]);
    expect(codesOf(parseJson(doc({ note: "caf\u00e9" })))).toEqual([
      "definition_invalid_encoding",
    ]);
    // 西里尔同形字：看起来是 paypal，码位却不是。
    expect(codesOf(parseJson(doc({ publisher: "\u0440\u0430ypal" })))).toEqual([
      "definition_invalid_encoding",
    ]);
    const invalidUtf8 = new Uint8Array([...encode('{"x":"'), 0xff, ...encode('"}')]);
    expect(codesOf(shared.parsePayswapProviderDefinition(invalidUtf8))).toEqual([
      "definition_invalid_encoding",
    ]);
  });

  it("refuses every escape sequence in a string", () => {
    const head = '{"schemaVersion":1,"publisher":"example';
    const tail = 'labs"}';
    for (const escaped of [`${head}\\u002d${tail}`, `${head}\\n${tail}`, `${head}\\"${tail}`, `${head}\\\\${tail}`]) {
      expect(codesOf(parseText(escaped))).toEqual(["definition_escape_not_allowed"]);
    }
  });

  it("refuses non-integer and unsafe numbers", () => {
    const base = JSON.stringify(SAMPLE);
    for (const [literal, code] of [
      ["1.0", "definition_number_unsafe"],
      ["1e0", "definition_number_unsafe"],
      ["99999999999999999999", "definition_number_unsafe"],
      // 2^53 and 2^53 + 1: JSON.parse reads both as the same double. They are refused, never rounded.
      ["9007199254740992", "definition_number_unsafe"],
      ["9007199254740993", "definition_number_unsafe"],
      ["9007199254740991", "definition_schema_version_unsupported"],
      ["01", "definition_invalid_json"],
      ["-0", "definition_invalid_json"],
      ["+1", "definition_invalid_json"],
    ] as const) {
      const text = base.replace('"schemaVersion":1', `"schemaVersion":${literal}`);
      expect(text).not.toBe(base);
      expect(codesOf(parseText(text)), literal).toEqual([code]);
    }
  });

  it("refuses more than 12 nested containers and accepts 12", () => {
    const nest = (containers: number): string =>
      `{"x":${"[".repeat(containers - 1)}0${"]".repeat(containers - 1)}}`;
    const twelve = codesOf(parseText(nest(12)));
    expect(twelve).toContain("definition_unknown_field");
    expect(twelve).not.toContain("definition_too_deep");
    expect(codesOf(parseText(nest(13)))).toEqual(["definition_too_deep"]);
  });

  it("refuses the JSON syntax JSON.parse rejects and the syntax it silently accepts", () => {
    const base = JSON.stringify(SAMPLE);
    for (const text of [
      '{"schemaVersion":1,}',
      base.replace("{", "{/* comment */"),
      "{'schemaVersion':1}",
      '{"x":NaN}',
      `${base}${base}`,
      `${base} trailing`,
      '{"x":"unterminated',
      '{"x":[1,2',
      `{"x":"a${String.fromCharCode(9)}b"}`,
      `{"x":"a${String.fromCharCode(127)}b"}`,
      '{"x":[1,]}',
    ]) {
      expect(codesOf(parseText(text)), text).toEqual(["definition_invalid_json"]);
    }
  });
});

describe("duplicate keys and prototype keys", () => {
  it("refuses a duplicate key at the root and names it", () => {
    const result = parseText(
      JSON.stringify(SAMPLE).replace('{"schemaVersion":1,', '{"schemaVersion":1,"schemaVersion":1,'),
    );
    expect(codesOf(result)).toEqual(["definition_duplicate_key"]);
    const [issue] = issuesOf(result);
    expect(issue?.path).toBe("");
    expect(issue?.detail).toContain("schemaVersion");
  });

  it("refuses a duplicate key inside an operation and names the operation", () => {
    const operation = JSON.stringify({ ...LOOKUP, profile: "hosted-collection-v1" }).replace(
      '"profile":"hosted-collection-v1"',
      '"profile":"payment-lookup-v1","profile":"hosted-collection-v1"',
    );
    const result = parseText(`{"schemaVersion":1,"publisher":"a-b","providerId":"a-b.c-d","version":"1.0.0","requestedOperations":[${operation}]}`);
    expect(codesOf(result)).toEqual(["definition_duplicate_key"]);
    expect(issuesOf(result)[0]?.path).toBe("requestedOperations[0]");
  });

  it("refuses __proto__, constructor and prototype keys and never pollutes a prototype", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const result = parseText(
        JSON.stringify(SAMPLE).replace("{", `{"${key}":{"polluted":true},`),
      );
      expect(codesOf(result), key).toEqual(["definition_forbidden_key"]);
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("closed schema and typed refusals", () => {
  it("refuses unknown fields at the root and inside an operation, with paths", () => {
    const root = issuesOf(parseJson(doc({ note: "hello" })))[0];
    expect(root?.code).toBe("definition_unknown_field");
    expect(root?.path).toBe("");
    expect(root?.detail).toContain("note");
    const nested = issuesOf(parseJson(withOperation({ hooks: [] })))[0];
    expect(nested?.code).toBe("definition_unknown_field");
    expect(nested?.path).toBe("requestedOperations[0]");
  });

  it("refuses a missing required field with its path", () => {
    for (const key of ["schemaVersion", "publisher", "providerId", "version", "requestedOperations"]) {
      const result = parseJson(without(key));
      expect(codesOf(result), key).toEqual(["definition_field_missing"]);
      expect(issuesOf(result)[0]?.path, key).toBe(key);
    }
    const missingProfile = issuesOf(
      parseText(JSON.stringify(withOperation({})).replace('"profile":"payment-lookup-v1",', "")),
    )[0];
    expect(missingProfile?.code).toBe("definition_field_missing");
    expect(missingProfile?.path).toBe("requestedOperations[0].profile");
  });

  it("refuses wrong types with a typed code and path", () => {
    const cases: readonly [unknown, string][] = [
      [doc({ publisher: 5 }), "publisher"],
      [doc({ providerId: null }), "providerId"],
      [doc({ version: ["1.0.0"] }), "version"],
      [doc({ requestedOperations: "collections.read" }), "requestedOperations"],
      [withOperation({ inputFields: "amountMinor" }), "requestedOperations[0].inputFields"],
      [withOperation({ outputFields: [7] }), "requestedOperations[0].outputFields[0]"],
      [[SAMPLE], ""],
    ];
    for (const [value, path] of cases) {
      const [issue] = issuesOf(parseJson(value));
      expect(issue?.code, path).toBe("definition_invalid_field");
      expect(issue?.path, path).toBe(path);
    }
  });

  it("refuses any schemaVersion other than 1", () => {
    for (const schemaVersion of [0, 2, -1]) {
      const result = parseJson(doc({ schemaVersion }));
      expect(codesOf(result), String(schemaVersion)).toEqual([
        "definition_schema_version_unsupported",
      ]);
      expect(issuesOf(result)[0]?.path).toBe("schemaVersion");
    }
  });

  it("reports issues in document order and caps them at 32", () => {
    const extra: Record<string, unknown> = {};
    for (let index = 0; index < 40; index += 1) extra[`x${index}`] = index;
    const issues = issuesOf(parseJson(doc(extra)));
    expect(issues).toHaveLength(32);
    issues.slice(0, 4).forEach((issue, index) => {
      expect(issue.code).toBe("definition_unknown_field");
      expect(issue.detail).toContain(`x${index}`);
    });
  });
});

describe("identity law", () => {
  it("enforces the identifier grammar on the publisher", () => {
    for (const publisher of [
      "Example-Labs",
      "-example",
      "example-",
      "example--labs",
      "example_labs",
      "1example",
      "e",
      // 64 字符，但每个分段都是短单词 —— 这里钉的是长度，不是内容法则。
      `${"ab-".repeat(21)}a`,
    ]) {
      const result = parseJson(doc({ publisher, providerId: `${publisher}.example-pay` }));
      // 发布者不合法时 providerId 往往随之不合法 —— 这里钉的是首错落在 publisher 上。
      expect(issuesOf(result)[0], publisher).toEqual(
        expect.objectContaining({ code: "definition_invalid_field", path: "publisher" }),
      );
    }
    for (const publisher of ["ab", `${"ab-".repeat(20)}abc`, "a1-b2-c3", `${"a".repeat(20)}-bc`]) {
      expect(parseJson(doc({ publisher, providerId: `${publisher}.example-pay` })).kind, publisher).toBe(
        "valid",
      );
    }
  });

  it("requires providerId to sit under its publisher", () => {
    const mismatch = parseJson(doc({ providerId: "other-labs.example-pay" }));
    expect(codesOf(mismatch)).toEqual(["definition_identity_mismatch"]);
    expect(issuesOf(mismatch)[0]?.path).toBe("providerId");
    for (const providerId of ["example-labs.example-pay.extra", "example-pay", ".example-pay"]) {
      expect(codesOf(parseJson(doc({ providerId }))), providerId).toEqual([
        "definition_invalid_field",
      ]);
    }
  });

  it("refuses the reserved publishers and their hyphenated family", () => {
    for (const publisher of ["payswap", "payswap-org", "zcode", "zcode-labs"]) {
      const result = parseJson(doc({ publisher, providerId: `${publisher}.example-pay` }));
      expect(codesOf(result), publisher).toEqual(["definition_reserved_identity"]);
    }
    expect(
      parseJson(doc({ publisher: "payswapper", providerId: "payswapper.example-pay" })).kind,
    ).toBe("valid");
  });

  it("requires a strict three-part version", () => {
    for (const version of ["1.0", "v1.0.0", "1.0.0.0", "1.0.0-rc1", "1.0.0+build", "01.0.0", "1.0.00", "1.0.0 "]) {
      const result = parseJson(doc({ version }));
      expect(codesOf(result), version).toEqual(["definition_invalid_field"]);
      expect(issuesOf(result)[0]?.path, version).toBe("version");
    }
    for (const version of ["1.0.0", "0.0.1", "10.20.30"]) {
      expect(parseJson(doc({ version })).kind, version).toBe("valid");
    }
  });
});

describe("operations, environment, profiles and field lists", () => {
  it("accepts every operation in the closed vocabulary and nothing else", () => {
    expect(shared.PAYSWAP_OPERATIONS).toHaveLength(13);
    for (const operation of shared.PAYSWAP_OPERATIONS) {
      expect(parseJson(withOperation({ operation })).kind, operation).toBe("valid");
    }
    const unknown = parseJson(withOperation({ operation: "payment_links.create" }));
    expect(codesOf(unknown)).toEqual(["definition_operation_unsupported"]);
    expect(issuesOf(unknown)[0]?.path).toBe("requestedOperations[0].operation");
  });

  it("refuses a duplicate operation and names the second entry", () => {
    const collect = { ...LOOKUP, operation: "collections.create", profile: "hosted-collection-v1" };
    const result = parseJson({ ...SAMPLE, requestedOperations: [LOOKUP, collect, LOOKUP] });
    expect(codesOf(result)).toEqual(["definition_duplicate_operation"]);
    expect(issuesOf(result)[0]?.path).toBe("requestedOperations[2].operation");
  });

  it("allows between 1 and 32 operations", () => {
    expect(codesOf(parseJson(doc({ requestedOperations: [] })))).toEqual([
      "definition_limit_exceeded",
    ]);
    expect(parseJson(doc({ requestedOperations: [LOOKUP] })).kind).toBe("valid");
    expect(shared.PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxOperations).toBe(32);
  });

  it("refuses live and any environment other than sandbox", () => {
    expect(codesOf(parseJson(withOperation({ environment: "live" })))).toEqual([
      "definition_environment_unsupported",
    ]);
    for (const environment of ["test", "production", "Sandbox"]) {
      expect(codesOf(parseJson(withOperation({ environment }))), environment).toEqual([
        "definition_invalid_field",
      ]);
    }
  });

  it("judges only the form of a profile", () => {
    for (const profile of ["payment-lookup-v1", "hosted-collection-v1", "a-v1", "x-402-v12", "teleport-money-v1"]) {
      expect(parseJson(withOperation({ profile })).kind, profile).toBe("valid");
    }
    for (const profile of ["payment-lookup", "Hosted-Collection-v1", "hosted--collection-v1", "x-v0", "x-v01", "-v1", "v1"]) {
      const result = parseJson(withOperation({ profile }));
      expect(codesOf(result), profile).toEqual(["definition_invalid_field"]);
      expect(issuesOf(result)[0]?.path, profile).toBe("requestedOperations[0].profile");
    }
  });

  it("enforces the field-name grammar", () => {
    // The last case is grammar-valid camelCase over the 64-character cap: its words are
    // short and it holds no hex run, so only the structural law can refuse it.
    for (const field of ["Amount", "amount_minor", "amount-minor", "2amount", "HTTPClient", "amountMinor".repeat(6)]) {
      const result = parseJson(withOperation({ inputFields: [field] }));
      expect(codesOf(result), field).toEqual(["definition_invalid_field"]);
      expect(issuesOf(result)[0]?.path, field).toBe("requestedOperations[0].inputFields[0]");
    }
    for (const field of ["amount", "amountMinor", "addressLine2", "sha256Hash", "httpClientRef"]) {
      expect(parseJson(withOperation({ inputFields: [field] })).kind, field).toBe("valid");
    }
  });

  it("refuses duplicate field names in one list and names the duplicate", () => {
    const result = parseJson(
      withOperation({ outputFields: ["reference", "amountMinor", "reference"] }),
    );
    expect(codesOf(result)).toEqual(["definition_duplicate_field"]);
    expect(issuesOf(result)[0]?.path).toBe("requestedOperations[0].outputFields[2]");
    const sameNameInAnotherList = withOperation({ inputFields: ["reference"] });
    expect(parseJson(sameNameInAnotherList).kind).toBe("valid");
  });

  it("allows no input fields, requires an output field and caps each list at 64", () => {
    expect(parseJson(withOperation({ inputFields: [] })).kind).toBe("valid");
    expect(codesOf(parseJson(withOperation({ outputFields: [] })))).toEqual([
      "definition_limit_exceeded",
    ]);
    const sixtyFour = Array.from({ length: 64 }, (_, index) => `field${index}`);
    expect(parseJson(withOperation({ outputFields: sixtyFour })).kind).toBe("valid");
    const sixtyFive = [...sixtyFour, "field64"];
    const oversized = parseJson(withOperation({ outputFields: sixtyFive, inputFields: sixtyFive }));
    expect(new Set(codesOf(oversized))).toEqual(new Set(["definition_limit_exceeded"]));
    expect(issuesOf(oversized).map((issue) => issue.path)).toEqual([
      "requestedOperations[0].inputFields",
      "requestedOperations[0].outputFields",
    ]);
  });
});

describe("content law inside well-formed identifiers", () => {
  it("refuses credential-shaped values as embedded secrets", () => {
    for (const [value, path] of [
      [doc({ publisher: "sk-test-abcdefghijklmnop", providerId: "sk-test-abcdefghijklmnop.x" }), "publisher"],
      [withOperation({ profile: "a1b2c3d4e5f60718293a4b5c6d7e8f90-v1" }), "requestedOperations[0].profile"],
      [withOperation({ inputFields: ["a".repeat(25)] }), "requestedOperations[0].inputFields[0]"],
      [doc({ version: "1.0.0", note: "-----BEGIN PRIVATE KEY-----" }), "note"],
      [
        doc({
          version: "1.0.0",
          note: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ",
        }),
        "note",
      ],
    ] as const) {
      const result = parseJson(value);
      expect(codesOf(result)[0], path).toBe("definition_embedded_secret");
      expect(issuesOf(result)[0]?.path, path).toBe(path);
    }
  });

  it("refuses URL-shaped values", () => {
    const host = parseJson(doc({ providerId: "www.example-com" }));
    expect(codesOf(host)[0]).toBe("definition_url");
    const scheme = parseJson(withOperation({ profile: "https://api.example.com/v1" }));
    expect(codesOf(scheme)).toContain("definition_url");
  });

  it("never echoes a refused value that is not a safe identifier", () => {
    const secret = "sk-test-abcdefghijklmnop";
    const asKey = parseText(JSON.stringify(SAMPLE).replace("{", `{"${secret}":1,`));
    for (const result of [parseJson(doc({ publisher: secret, providerId: `${secret}.x` })), asKey]) {
      expect(codesOf(result)[0]).toBe("definition_embedded_secret");
      expect(textOf(issuesOf(result))).not.toContain(secret);
      expect(textOf(issuesOf(result))).not.toContain("abcdefghijklmnop");
    }
    // A key that is not a well-formed short identifier never reaches a path either.
    expect(issuesOf(asKey)[0]?.path).toBe("<key>");
    const hexKey = parseText(
      JSON.stringify(SAMPLE).replace("{", '{"0123456789abcdef0123456789abcdef01234567":1,'),
    );
    expect(textOf(issuesOf(hexKey))).not.toContain("0123456789abcdef");
  });

  it("stays bounded on values shaped to make the content law backtrack", () => {
    // Each value is near the 256 KiB cap. With an unbounded `eyJ[a-z0-9_-]{8,}\\.` pattern the
    // first took 7.5 s (measured 2026-12-27): every start backtracked to the end of the value.
    const dense = "eyJ".repeat(50_000);
    // 170 starts sit inside each header window, and the next dot is just past the payload window.
    const earlyDot = `${"eyJ".repeat(170)}.${"a-".repeat(4_096)}a`.repeat(23);
    const dotPairs = ("eyJ" + "a".repeat(20) + "." + "a".repeat(20) + ".").repeat(2_000);
    for (const [value, codes] of [
      [dense, ["definition_unknown_field"]],
      [earlyDot, ["definition_unknown_field"]],
      [dotPairs, ["definition_embedded_secret", "definition_unknown_field"]],
    ] as const) {
      const started = performance.now();
      const result = parseJson(doc({ note: value }));
      expect(codesOf(result)).toEqual(codes);
      expect(performance.now() - started, `value of ${value.length} characters`).toBeLessThan(2_000);
    }
  });

  it("imports nothing from the host: only sibling law modules", () => {
    const read = (file: string) =>
      readFileSync(new URL(`../../shared/src/payswap/${file}`, import.meta.url), "utf8");
    const specifiersOf = (source: string) =>
      [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1] ?? "");
    const law = read("provider-definition.ts");
    const scan = read("provider-definition-scan.ts");
    expect(new Set(specifiersOf(law))).toEqual(
      new Set(["./operation-ids.js", "./provider-definition-scan.js"]),
    );
    // The untrusted-text layer is the bottom of the graph: it imports nothing at all.
    expect(specifiersOf(scan)).toEqual([]);
    for (const forbidden of [/\brequire\(/, /\bimport\s*\(/, /\bprocess\./, /\bfetch\(/, /\bglobalThis\b/]) {
      expect(law.match(forbidden), String(forbidden)).toBeNull();
      expect(scan.match(forbidden), String(forbidden)).toBeNull();
    }
    // It is internal: the public surface stays provider-definition.ts alone.
    expect(read("index.ts")).not.toContain("provider-definition-scan");
  });
});
