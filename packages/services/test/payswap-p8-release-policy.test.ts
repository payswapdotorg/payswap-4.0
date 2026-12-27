/**
 * P8.3 law battery — the signed review decision (release policy v1) and release resolution.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Release policy v1".
 * Law: packages/shared/src/payswap/CONTRACT.md "P8.3 —— release policy v1".
 *
 * What this battery pins:
 * - a bundle is one file with six keys, read under the definition's byte law, never thrown on;
 * - the policy document is a closed schema: unknown, missing, malformed and duplicated fields
 *   are refused at an exact path;
 * - trust: the release signature is verified before the policy is parsed, a key outside the
 *   host's anchors verifies nothing, and an empty anchor set refuses every bundle;
 * - binding: altered definition, altered binding, forged publisher, widened operations, another
 *   identity, contract, catalogue or platform are each refused by name, all reported in order;
 * - time is an argument, not a clock; revisions are monotonic and a rollback is refused.
 *
 * Every signature here is a real Ed25519 signature over real bytes: the trust chain is
 * exercised with genuine cryptography, never with a stub that says yes.
 */

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
  exportPublicKeyBase64,
} from "@zcode/shared/payswap";
// The law under test is new: a namespace import keeps RED honest (not a function, not a bad fixture).
import * as release from "@zcode/shared/payswap";

const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

// Three real keys: the release authority (anchored), the publisher (pinned by the policy), and
// an impostor that is neither.
const RELEASE_KEY = generateKeyPairSync("ed25519");
const PUBLISHER_KEY = generateKeyPairSync("ed25519");
const IMPOSTOR_KEY = generateKeyPairSync("ed25519");
const ANCHOR = { keyId: "payswap-release-test", publicKeyBase64: exportPublicKeyBase64(RELEASE_KEY.publicKey) };

const PROVIDER_ID = "example-labs.example-pay";
const ISSUED_AT = "2026-12-27T12:00:00.000Z";
const EXPIRES_AT = "2027-03-27T12:00:00.000Z";
const NOW = Date.parse("2027-01-15T12:00:00.000Z");

const LOOKUP = {
  operation: "payment_objects.read",
  environment: "sandbox",
  profile: "payment-lookup-v1",
  inputFields: ["paymentReference"],
  outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
};
const COLLECTION = {
  operation: "collections.create",
  environment: "sandbox",
  profile: "hosted-collection-v1",
  inputFields: ["amountMinor", "currency", "payerContactRef"],
  outputFields: ["reference", "status", "checkoutActionUrl"],
};

function definitionText(requestedOperations: unknown = [LOOKUP, COLLECTION], overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    publisher: "example-labs",
    providerId: PROVIDER_ID,
    version: "1.0.0",
    requestedOperations,
    ...overrides,
  });
}

const DEFINITION_TEXT = definitionText();
const DEFINITION = utf8(DEFINITION_TEXT);
const BINDING_TEXT = '{"schemaVersion":1,"providerId":"example-labs.example-pay"}';
const BINDING = utf8(BINDING_TEXT);

const signWith = (key: KeyObject, bytes: Uint8Array) =>
  new Uint8Array(sign(null, Buffer.from(bytes), key));

function policyDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    decision: "approve",
    providerId: PROVIDER_ID,
    publisher: "example-labs",
    version: "1.0.0",
    definitionDigest: sha256(DEFINITION),
    bindingDigest: sha256(BINDING),
    contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
    catalogueVersion: PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
    platforms: ["win32", "darwin", "linux"],
    mode: "sandbox",
    regions: ["GH", "US"],
    scopes: ["payments.read", "checkouts.create"],
    operations: [
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "collections.create", profile: "hosted-collection-v1" },
    ],
    limits: { maxAmountMinor: "250000" },
    publisherKey: exportPublicKeyBase64(PUBLISHER_KEY.publicKey),
    revision: 1,
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

interface Parts {
  readonly definition?: Uint8Array;
  readonly binding?: Uint8Array;
  readonly policy?: Uint8Array;
  readonly publisherKey?: KeyObject;
  readonly releaseKey?: KeyObject;
  readonly keyId?: string;
  readonly publisherSignature?: Uint8Array;
  readonly releaseSignature?: Uint8Array;
}

/** Assembles a bundle; anything not supplied is the well-formed value, signed with the real keys. */
function bundleText(parts: Parts = {}): string {
  const definition = parts.definition ?? DEFINITION;
  const binding = parts.binding ?? BINDING;
  const policy = parts.policy ?? utf8(JSON.stringify(policyDocument()));
  return JSON.stringify({
    schemaVersion: 1,
    definition: b64(definition),
    binding: b64(binding),
    publisherSignature: b64(parts.publisherSignature ?? signWith(parts.publisherKey ?? PUBLISHER_KEY.privateKey, definition)),
    policy: b64(policy),
    release: {
      keyId: parts.keyId ?? ANCHOR.keyId,
      signature: b64(parts.releaseSignature ?? signWith(parts.releaseKey ?? RELEASE_KEY.privateKey, policy)),
    },
  });
}

/** A bundle whose policy carries the given overrides, digests recomputed, signed with the real keys. */
function bundleWithPolicy(overrides: Record<string, unknown>, parts: Parts = {}): string {
  const definition = parts.definition ?? DEFINITION;
  const binding = parts.binding ?? BINDING;
  const policy = policyDocument({
    definitionDigest: sha256(definition),
    bindingDigest: sha256(binding),
    ...overrides,
  });
  return bundleText({ ...parts, definition, binding, policy: utf8(JSON.stringify(policy)) });
}

interface Options {
  readonly trustAnchors?: unknown;
  readonly now?: unknown;
  readonly platform?: unknown;
  readonly currentFor?: unknown;
}

const NO_CURRENT = () => null;

function verify(bundle: string, options: Options = {}) {
  // The options are deliberately untyped here: several cases hand the law values its own types
  // forbid (a misconfigured anchor, a fractional time), to prove the law refuses them instead of
  // leaving the job to the compiler.
  return release.verifyPayswapReleaseBundle(utf8(bundle), {
    trustAnchors: (options.trustAnchors ?? [ANCHOR]) as readonly release.PayswapReleaseTrustAnchor[],
    now: (options.now ?? NOW) as number,
    platform: (options.platform ?? "win32") as string,
    currentFor: (options.currentFor ?? NO_CURRENT) as (
      providerId: string,
    ) => release.PayswapReleasePolicySummary | null,
  });
}

const codes = (result: release.PayswapReleaseVerification): readonly string[] =>
  result.kind === "refused" ? result.issues.map((issue) => issue.code) : [];

describe("reading a bundle", () => {
  it("reads a well-formed bundle into its six parts", () => {
    const result = release.readPayswapReleaseBundle(utf8(bundleText()));
    expect(result.kind).toBe("bundle");
    if (result.kind !== "bundle") return;
    expect(text(result.bundle.definition)).toBe(DEFINITION_TEXT);
    expect(text(result.bundle.binding)).toBe(BINDING_TEXT);
    expect(text(result.bundle.policy)).toBe(JSON.stringify(policyDocument()));
    expect(result.bundle.keyId).toBe(ANCHOR.keyId);
    expect(result.bundle.releaseSignature).toHaveLength(64);
    expect(result.bundle.publisherSignature).toHaveLength(64);
  });

  it("refuses byte-level faults with typed codes before looking at any content", () => {
    const nonAscii = utf8(bundleText());
    nonAscii[10] = 0x80;
    const nonAsciiResult = release.readPayswapReleaseBundle(nonAscii);
    expect(nonAsciiResult.kind === "invalid" && nonAsciiResult.issues[0]?.code).toBe("release_invalid_encoding");
    const cases: readonly [string, string][] = [
      [bundleText().replace('"schemaVersion"', '"schema\\u0056ersion"'), "release_escape_not_allowed"],
      [`${bundleText()} x`, "release_invalid_json"],
      [bundleText().replace('{"schemaVersion":1,', '{"schemaVersion":1,"schemaVersion":1,'), "release_duplicate_key"],
      ["", "release_invalid_json"],
    ];
    for (const [input, code] of cases) {
      const result = release.readPayswapReleaseBundle(utf8(input));
      expect(result.kind, code).toBe("invalid");
      if (result.kind !== "invalid") continue;
      expect(result.issues.map((issue) => issue.code), code).toEqual([code]);
    }
  });

  it("refuses schema faults at the exact path", () => {
    const parsed = JSON.parse(bundleText()) as Record<string, unknown>;
    const withExtra = (extra: Record<string, unknown>) => JSON.stringify({ ...parsed, ...extra });
    const without = (key: string) => {
      const copy = { ...parsed };
      delete copy[key];
      return JSON.stringify(copy);
    };
    const cases: readonly [string, string, string][] = [
      [withExtra({ note: "x" }), "release_unknown_field", "note"],
      [without("policy"), "release_field_missing", "policy"],
      [withExtra({ schemaVersion: 2 }), "release_schema_version_unsupported", "schemaVersion"],
      [withExtra({ definition: `${b64(DEFINITION)}=` }), "release_invalid_field", "definition"],
      [withExtra({ publisherSignature: b64(new Uint8Array(10)) }), "release_invalid_field", "publisherSignature"],
      [withExtra({ definition: b64(new Uint8Array(256 * 1024 + 1)) }), "release_limit_exceeded", "definition"],
      [withExtra({ release: { keyId: "payswap-release-test" } }), "release_field_missing", "release.signature"],
      [withExtra({ release: { keyId: "payswap-release-test", signature: b64(new Uint8Array(63)) } }), "release_invalid_field", "release.signature"],
    ];
    for (const [input, code, path] of cases) {
      const result = release.readPayswapReleaseBundle(utf8(input));
      expect(result.kind, path).toBe("invalid");
      if (result.kind !== "invalid") continue;
      expect(result.issues[0], path).toMatchObject({ code, path });
    }
  });

  it("refuses a bundle over 512 KiB and an input that is not bytes", () => {
    const oversized = release.readPayswapReleaseBundle(new Uint8Array(512 * 1024 + 1));
    expect(oversized.kind).toBe("invalid");
    if (oversized.kind === "invalid") expect(oversized.issues[0]?.code).toBe("release_too_large");
    for (const input of ["not bytes", null, undefined, {}, 42, new DataView(new ArrayBuffer(8))]) {
      const result = release.readPayswapReleaseBundle(input as Uint8Array);
      expect(result.kind, String(input)).toBe("invalid");
      if (result.kind === "invalid") expect(result.issues[0]?.code).toBe("release_invalid_input");
    }
  });

  it("never throws on arbitrary input", () => {
    // A deterministic generator: the same bytes every run, so a failure is reproducible.
    let state = 0x2f6e2b1;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % 256;
    };
    const wellFormed = utf8(bundleText());
    for (let round = 0; round < 200; round += 1) {
      const bytes = new Uint8Array(round % 2 === 0 ? round : wellFormed.length);
      if (round % 2 === 0) {
        for (let index = 0; index < bytes.length; index += 1) bytes[index] = next();
      } else {
        bytes.set(wellFormed);
        bytes[next() % bytes.length] = next();
      }
      expect(() => release.readPayswapReleaseBundle(bytes), `round ${round}`).not.toThrow();
    }
  });
});

describe("the policy document", () => {
  const parse = (overrides: Record<string, unknown> = {}) =>
    release.parsePayswapReleasePolicy(utf8(JSON.stringify(policyDocument(overrides))));
  const issueAt = (result: ReturnType<typeof parse>, index = 0) =>
    result.kind === "invalid" ? result.issues[index] : undefined;

  it("parses a well-formed policy into a frozen document", () => {
    const result = parse();
    expect(result.kind).toBe("valid");
    if (result.kind !== "valid") return;
    const { policy } = result;
    expect(policy.providerId).toBe(PROVIDER_ID);
    expect(policy.decision).toBe("approve");
    expect(policy.mode).toBe("sandbox");
    expect(policy.limits).toEqual({ maxAmountMinor: "250000" });
    expect(policy.operations).toEqual([
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "collections.create", profile: "hosted-collection-v1" },
    ]);
    expect(policy.publisherKey).toBe(exportPublicKeyBase64(PUBLISHER_KEY.publicKey));
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.operations)).toBe(true);
    expect(Object.isFrozen(policy.operations[0])).toBe(true);
    expect(Object.isFrozen(policy.platforms)).toBe(true);
  });

  it("accepts a policy without limits when no write is permitted, and refuses a write without them", () => {
    const readOnly = parse({ operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v1" }], limits: null });
    expect(readOnly.kind).toBe("valid");
    if (readOnly.kind === "valid") expect(readOnly.policy.limits).toBeNull();
    const writeWithoutLimit = parse({ limits: null });
    expect(writeWithoutLimit.kind).toBe("invalid");
    expect(issueAt(writeWithoutLimit)).toMatchObject({ code: "release_invalid_field", path: "limits" });
    const badLimit = parse({ limits: { maxAmountMinor: "2500.00" } });
    expect(issueAt(badLimit)).toMatchObject({ code: "release_invalid_field", path: "limits.maxAmountMinor" });
  });

  it("refuses a built-in provider, a reserved publisher and a publisher that is not the namespace", () => {
    expect(issueAt(parse({ providerId: "stripe", publisher: "stripe" }))).toMatchObject({
      code: "release_invalid_field",
      path: "providerId",
    });
    const reserved = parse({ providerId: "payswap.example-pay", publisher: "payswap" });
    expect(reserved.kind === "invalid" && reserved.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_invalid_field", "providerId"],
      ["release_invalid_field", "publisher"],
    ]);
    expect(issueAt(parse({ publisher: "other-labs" }))).toMatchObject({
      code: "release_identity_mismatch",
      path: "publisher",
    });
  });

  it("refuses malformed digests, keys, timestamps and enumerations at the exact path", () => {
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ definitionDigest: sha256(DEFINITION).toUpperCase() }, "definitionDigest"],
      [{ bindingDigest: "ab".repeat(31) }, "bindingDigest"],
      [{ publisherKey: "not-base64" }, "publisherKey"],
      [{ publisherKey: b64(new Uint8Array(31)) }, "publisherKey"],
      [{ version: "1.0" }, "version"],
      [{ issuedAt: "2026-12-27" }, "issuedAt"],
      [{ expiresAt: "2026-12-27T11:00:00.000Z" }, "expiresAt"],
      [{ mode: "live" }, "mode"],
      [{ decision: "approved" }, "decision"],
      [{ revision: 0 }, "revision"],
      [{ catalogueVersion: 0 }, "catalogueVersion"],
      [{ platforms: ["Windows"] }, "platforms[0]"],
      [{ platforms: [] }, "platforms"],
      [{ regions: ["Ghana"] }, "regions[0]"],
      [{ scopes: ["Payments Read"] }, "scopes[0]"],
      [{ operations: [] }, "operations"],
      [{ operations: [{ operation: "refunds.erase", profile: "payment-lookup-v1" }] }, "operations[0].operation"],
      [{ operations: [{ operation: "payment_objects.read", profile: "payment-lookup" }] }, "operations[0].profile"],
    ];
    for (const [overrides, path] of cases) {
      expect(issueAt(parse(overrides)), path).toMatchObject({ code: "release_invalid_field", path });
    }
    expect(issueAt(parse({ revision: 1.5 }))).toMatchObject({ code: "release_number_unsafe", path: "revision" });
  });

  it("refuses unknown, missing and duplicated entries in schema order, unknown keys last", () => {
    const document = JSON.parse(JSON.stringify(policyDocument())) as Record<string, unknown>;
    document.note = "x";
    delete document.regions;
    document.platforms = ["win32", "win32"];
    document.operations = [
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
      { operation: "payment_objects.read", profile: "payment-lookup-v1" },
    ];
    const result = release.parsePayswapReleasePolicy(utf8(JSON.stringify(document)));
    expect(result.kind).toBe("invalid");
    if (result.kind !== "invalid") return;
    expect(result.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_duplicate_item", "platforms[1]"],
      ["release_field_missing", "regions"],
      ["release_duplicate_item", "operations[1]"],
      ["release_unknown_field", "note"],
    ]);
    const extraKey = release.parsePayswapReleasePolicy(
      utf8(JSON.stringify(policyDocument({ operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v1", limits: 1 }] }))),
    );
    expect(issueAt(extraKey)).toMatchObject({ code: "release_unknown_field", path: "operations[0].limits" });
  });

  it("never throws on arbitrary input", () => {
    let state = 0x1b3d5f7;
    const next = () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state % 256;
    };
    for (let round = 0; round < 120; round += 1) {
      const bytes = new Uint8Array(round * 7);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = next();
      expect(() => release.parsePayswapReleasePolicy(bytes), `round ${round}`).not.toThrow();
      const parsed = release.parsePayswapReleasePolicy(bytes);
      expect(parsed.kind === "valid" || parsed.kind === "invalid", `round ${round}`).toBe(true);
    }
    const oversized = release.parsePayswapReleasePolicy(new Uint8Array(16 * 1024 + 1));
    if (oversized.kind === "invalid") expect(oversized.issues[0]?.code).toBe("release_too_large");
    else throw new Error("an oversized policy parsed");
  });
});

describe("the trust chain", () => {
  it("resolves a bundle signed by an anchored release key and the pinned publisher", () => {
    const result = verify(bundleText());
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.status).toBe("new");
    expect(result.release.ref).toEqual({
      providerId: PROVIDER_ID,
      version: "1.0.0",
      definitionDigest: sha256(DEFINITION),
      policyRevision: 1,
    });
    expect(result.release.bindingDigest).toBe(sha256(BINDING));
    expect(result.release.policyDigest).toBe(sha256(utf8(JSON.stringify(policyDocument()))));
    expect(result.release.policy.decision).toBe("approve");
    expect(result.release.definition.requestedOperations).toHaveLength(2);
    expect(text(result.release.binding)).toBe(BINDING_TEXT);
    expect(Object.isFrozen(result.release)).toBe(true);
    expect(Object.isFrozen(result.release.ref)).toBe(true);
  });

  it("hands the caller bytes it owns: later changes to the input cannot reach a resolved release", () => {
    const input = utf8(bundleText());
    const result = release.verifyPayswapReleaseBundle(input, {
      trustAnchors: [ANCHOR],
      now: NOW,
      platform: "win32",
      currentFor: NO_CURRENT,
    });
    expect(result.kind).toBe("resolved");
    input.fill(0);
    if (result.kind !== "resolved") return;
    expect(text(result.release.binding)).toBe(BINDING_TEXT);
    expect(result.release.definition.requestedOperations).toHaveLength(2);
    expect(result.release.ref.definitionDigest).toBe(sha256(DEFINITION));
  });

  it("refuses a release key that is not an anchor, and says nothing else", () => {
    const unknownKey = verify(bundleText({ releaseKey: IMPOSTOR_KEY.privateKey, keyId: "somebody-else" }), {
      trustAnchors: [ANCHOR],
    });
    expect(codes(unknownKey)).toEqual(["release_key_unknown"]);
    expect(unknownKey.kind === "refused" && unknownKey.issues[0]?.path).toBe("release.keyId");
  });

  it("refuses a signature that does not verify under the key it names", () => {
    expect(codes(verify(bundleText({ releaseKey: IMPOSTOR_KEY.privateKey })))).toEqual(["release_signature_invalid"]);
    expect(codes(verify(bundleText({ releaseSignature: new Uint8Array(64) })))).toEqual(["release_signature_invalid"]);
  });

  it("refuses an empty anchor set: no bundle has a path around it", () => {
    expect(codes(verify(bundleText(), { trustAnchors: [] }))).toEqual(["release_key_unknown"]);
  });

  it("refuses a tampered policy byte and reports nothing from inside the policy", () => {
    const signed = JSON.stringify(policyDocument());
    // The content is a perfectly valid policy; only the bytes no longer match the signature.
    const tampered = bundleText({
      policy: utf8(signed.replace('"revision":1', '"revision":2')),
      releaseSignature: signWith(RELEASE_KEY.privateKey, utf8(signed)),
    });
    expect(codes(verify(tampered))).toEqual(["release_signature_invalid"]);
    // And garbage behind a real signature over different bytes is still only a signature failure.
    const garbage = bundleText({ policy: utf8("not json at all"), releaseSignature: signWith(RELEASE_KEY.privateKey, utf8(signed)) });
    expect(codes(verify(garbage))).toEqual(["release_signature_invalid"]);
  });

  it("refuses a definition altered after review, reporting every consequence in order", () => {
    const altered = utf8(definitionText([LOOKUP, COLLECTION], { version: "1.1.0" }));
    // The publisher signed the original bytes; whoever altered them could not sign again.
    const result = verify(
      bundleText({ definition: altered, publisherSignature: signWith(PUBLISHER_KEY.privateKey, DEFINITION) }),
    );
    expect(result.kind === "refused" && result.issues.map((issue) => issue.code)).toEqual([
      "release_digest_mismatch",
      "release_identity_mismatch",
      "release_publisher_signature_invalid",
    ]);
    if (result.kind === "refused") {
      expect(result.issues.map((issue) => issue.path)).toEqual(["definitionDigest", "version", "publisherSignature"]);
    }
  });

  it("refuses an altered binding", () => {
    const result = verify(bundleText({ binding: utf8('{"schemaVersion":1,"providerId":"example-labs.example-pay","extra":true}') }));
    expect(result.kind === "refused" && result.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_digest_mismatch", "bindingDigest"],
    ]);
  });

  it("refuses a forged publisher signature", () => {
    expect(codes(verify(bundleText({ publisherKey: IMPOSTOR_KEY.privateKey })))).toEqual([
      "release_publisher_signature_invalid",
    ]);
    // The publisher signing something other than the definition is equally worthless.
    expect(codes(verify(bundleText({ publisherSignature: signWith(PUBLISHER_KEY.privateKey, BINDING) })))).toEqual([
      "release_publisher_signature_invalid",
    ]);
  });

  it("refuses a definition that does not parse, and skips what depends on it", () => {
    const broken = utf8('{"schemaVersion":1,"publisher":"example-labs"');
    const result = verify(bundleWithPolicy({}, { definition: broken }));
    expect(codes(result)).toEqual(["release_definition_invalid"]);
  });

  it("refuses a definition that does not fit the catalogue", () => {
    const result = verify(
      bundleWithPolicy(
        { operations: [{ operation: "payment_objects.read", profile: "payment-lookup-v9" }] },
        { definition: utf8(definitionText([{ ...LOOKUP, profile: "payment-lookup-v9" }])) },
      ),
    );
    expect(codes(result)).toEqual(["release_profile_incompatible"]);
  });

  it("refuses a policy that widens the definition", () => {
    const lookupOnly = [{ operation: "payment_objects.read", profile: "payment-lookup-v1" }];
    const widened = verify(bundleWithPolicy({ operations: lookupOnly }, { definition: utf8(definitionText([COLLECTION])) }));
    expect(widened.kind === "refused" && widened.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_operation_not_requested", "operations[0]"],
    ]);
    // The same operation under another profile is a different operation to this law.
    const otherProfile = verify(
      bundleWithPolicy(
        { operations: [{ operation: "payment_objects.read", profile: "hosted-collection-v1" }] },
        { definition: utf8(definitionText([LOOKUP])) },
      ),
    );
    expect(codes(otherProfile)).toEqual(["release_operation_not_requested"]);
    // Narrowing is what a policy is for.
    expect(verify(bundleWithPolicy({ operations: lookupOnly })).kind).toBe("resolved");
  });

  it("refuses a contract or catalogue the host does not run", () => {
    for (const contractVersion of ["7.0.0", "6.1.0", "5.2.0"]) {
      expect(codes(verify(bundleWithPolicy({ contractVersion }))), contractVersion).toEqual([
        "release_contract_unsupported",
      ]);
    }
    expect(verify(bundleWithPolicy({ contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION })).kind).toBe("resolved");
    expect(codes(verify(bundleWithPolicy({ catalogueVersion: PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION + 1 })))).toEqual([
      "release_catalogue_unsupported",
    ]);
  });

  it("refuses a platform the policy does not name", () => {
    const result = verify(bundleWithPolicy({ platforms: ["darwin"] }), { platform: "win32" });
    expect(result.kind === "refused" && result.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_platform_unsupported", "platforms"],
    ]);
    expect(verify(bundleWithPolicy({ platforms: ["win32"] }), { platform: "win32" }).kind).toBe("resolved");
  });

  it("takes the time as an argument", () => {
    const bundle = bundleText();
    const at = (now: number) => verify(bundle, { now }).kind;
    expect(at(Date.parse(ISSUED_AT))).toBe("resolved");
    expect(at(Date.parse(ISSUED_AT) - 4 * 60_000)).toBe("resolved");
    const early = verify(bundle, { now: Date.parse(ISSUED_AT) - 6 * 60_000 });
    expect(early.kind === "refused" && early.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_not_yet_valid", "issuedAt"],
    ]);
    expect(at(Date.parse(EXPIRES_AT) - 1)).toBe("resolved");
    // The same bundle: fresh, then expired. Freshness is decided at every use, not once at install.
    const expired = verify(bundle, { now: Date.parse(EXPIRES_AT) });
    expect(expired.kind === "refused" && expired.issues.map((issue) => [issue.code, issue.path])).toEqual([
      ["release_expired", "expiresAt"],
    ]);
  });

  it("refuses options it cannot trust instead of guessing", () => {
    for (const now of [Number.NaN, 1.5, Number.POSITIVE_INFINITY, -1]) {
      expect(codes(verify(bundleText(), { now })), String(now)).toEqual(["release_invalid_input"]);
    }
    expect(codes(verify(bundleText(), { platform: "" }))).toEqual(["release_invalid_input"]);
    expect(codes(verify(bundleText(), { platform: "Win32" }))).toEqual(["release_invalid_input"]);
    expect(codes(verify(bundleText(), { trustAnchors: "none" }))).toEqual(["release_invalid_input"]);
    // A misconfigured anchor is refused, never skipped: the host that cannot name its trust verifies nothing.
    expect(codes(verify(bundleText(), { trustAnchors: [ANCHOR, { keyId: "broken", publicKeyBase64: "zzz" }] }))).toEqual([
      "release_invalid_input",
    ]);
  });
});

describe("revision and rollback", () => {
  // What the store would hold for the default bundle: revision 1 and the digest of its policy bytes.
  const summary = (overrides: Record<string, unknown> = {}) => ({
    revision: 1,
    policyDigest: sha256(utf8(JSON.stringify(policyDocument()))),
    ...overrides,
  });
  const withCurrent = (current: unknown) => ({ currentFor: () => current });

  it("accepts a higher revision as the later word", () => {
    const later = verify(bundleWithPolicy({ revision: 2, limits: { maxAmountMinor: "100000" } }), withCurrent(summary()));
    expect(later.kind === "resolved" && later.status).toBe("new");
    const revoked = verify(bundleWithPolicy({ revision: 2, decision: "revoke" }), withCurrent(summary()));
    expect(revoked.kind === "revoked" && revoked.status).toBe("new");
    if (revoked.kind === "revoked") {
      expect(revoked.policy.revision).toBe(2);
      expect(revoked.policyDigest).toBe(sha256(utf8(JSON.stringify(policyDocument({ revision: 2, decision: "revoke" })))));
    }
  });

  it("reports the same revision with the same content as unchanged", () => {
    const same = verify(bundleText(), withCurrent(summary()));
    expect(same.kind === "resolved" && same.status).toBe("unchanged");
  });

  it("refuses the same revision with any different content", () => {
    // A revision names exactly one document. A changed limit under the same number is a second
    // document pretending to be the first: this is what the rollback rule exists for.
    expect(codes(verify(bundleWithPolicy({ limits: { maxAmountMinor: "100000" } }), withCurrent(summary())))).toEqual([
      "release_rollback",
    ]);
    expect(codes(verify(bundleWithPolicy({ scopes: ["payments.read"] }), withCurrent(summary())))).toEqual([
      "release_rollback",
    ]);
    expect(codes(verify(bundleWithPolicy({ expiresAt: "2027-06-27T12:00:00.000Z" }), withCurrent(summary())))).toEqual([
      "release_rollback",
    ]);
    expect(codes(verify(bundleWithPolicy({ decision: "revoke" }), withCurrent(summary())))).toEqual([
      "release_rollback",
    ]);
  });

  it("refuses a lower revision", () => {
    expect(codes(verify(bundleText(), withCurrent(summary({ revision: 3 }))))).toEqual(["release_rollback"]);
    expect(verify(bundleText(), withCurrent(null)).kind).toBe("resolved");
  });

  it("refuses a current summary it cannot compare against", () => {
    for (const malformed of [
      { revision: 1 },
      { policyDigest: sha256(utf8(JSON.stringify(policyDocument()))) },
      { revision: 1.5, policyDigest: "ab".repeat(32) },
      "none",
    ]) {
      expect(codes(verify(bundleText(), withCurrent(malformed))), JSON.stringify(malformed)).toEqual([
        "release_invalid_input",
      ]);
    }
  });

  it("asks about the provider the policy names, once, and only when everything else held", () => {
    const asked: string[] = [];
    const record = (providerId: string) => (asked.push(providerId), null);
    verify(bundleText(), { currentFor: record });
    expect(asked).toEqual([PROVIDER_ID]);
    const tampered = bundleText({ releaseKey: IMPOSTOR_KEY.privateKey, keyId: "somebody-else" });
    verify(tampered, { currentFor: record });
    expect(asked).toEqual([PROVIDER_ID]);
  });
});

describe("the law itself", () => {
  it("is bounded in cost on a maximal bundle", () => {
    // 256 KiB of definition is the largest component; the whole bundle stays under 512 KiB.
    const filler = new Uint8Array(256 * 1024);
    const bundle = utf8(bundleText({ definition: filler, policy: utf8("x".repeat(16 * 1024)) }));
    const started = performance.now();
    const result = verify(text(bundle));
    const elapsed = performance.now() - started;
    expect(result.kind).toBe("refused");
    expect(elapsed, `${elapsed.toFixed(0)} ms`).toBeLessThan(2000);
  });

  it("reads no clock, no environment and no network", () => {
    const directory = new URL("../../shared/src/payswap/", import.meta.url);
    const sources = ["release-policy.ts", "release-policy-document.ts", "release-policy-scan.ts"]
      .map((name) => readFileSync(new URL(name, directory), "utf8"))
      .join("\n");
    for (const forbidden of [
      /\bDate\.now\b/,
      /\bnew Date\(\)/,
      /\bprocess\./,
      /\bfetch\(/,
      /\brequire\(/,
      /\bimport\s*\(/,
      /from\s+"(?!node:crypto"|\.\/)/,
      /createSecretKey|createPrivateKey|generateKeyPair|\bsignSync\b/,
    ]) {
      expect(sources.match(forbidden), String(forbidden)).toBeNull();
    }
    // The law verifies; it never signs and never handles a private key.
    expect(sources).not.toMatch(/\bsign\(/);
  });

  it("names every refusal in a closed list", () => {
    expect(release.PAYSWAP_RELEASE_ISSUE_CODES).toEqual([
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
    ]);
    expect(new Set(release.PAYSWAP_RELEASE_ISSUE_CODES).size).toBe(release.PAYSWAP_RELEASE_ISSUE_CODES.length);
    expect(release.PAYSWAP_RELEASE_POLICY_SCHEMA_VERSION).toBe(1);
    expect(release.PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBundleBytes).toBe(512 * 1024);
    expect(release.PAYSWAP_RELEASE_BUNDLE_LIMITS.maxPolicyBytes).toBe(16 * 1024);
    expect(release.PAYSWAP_RELEASE_BUNDLE_LIMITS.clockSkewMs).toBe(5 * 60_000);
  });

  it("parses a trust anchor strictly", () => {
    expect(release.parsePayswapReleaseTrustAnchor(ANCHOR)).toEqual(ANCHOR);
    for (const value of [
      null,
      "x",
      {},
      { ...ANCHOR, keyId: "" },
      { ...ANCHOR, keyId: "Payswap Release" },
      { ...ANCHOR, publicKeyBase64: "zzz" },
      { ...ANCHOR, publicKeyBase64: b64(new Uint8Array(31)) },
      { ...ANCHOR, publicKeyBase64: b64(new Uint8Array(32)) + "=" },
      { ...ANCHOR, extra: true },
      { keyId: "payswap-release-test" },
    ]) {
      expect(release.parsePayswapReleaseTrustAnchor(value), JSON.stringify(value)).toBeNull();
    }
  });
});
