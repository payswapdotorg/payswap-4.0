import { describe, expect, it } from "vitest";
import {
  examplePayDefinition,
  inspectProviderDraft,
  previewProviderDraft,
  encodeProviderDraft,
  PAYSWAP_PROVIDER_DEFINITION_LIMITS,
} from "@zcode/shared/payswap-provider-draft";

const example = examplePayDefinition();
const lookup = example.requestedOperations[0]!;
const collect = example.requestedOperations[1]!;
const bytes = (value: string) => new TextEncoder().encode(value);
const inspect = (op: typeof lookup) =>
  inspectProviderDraft(encodeProviderDraft({ ...example, requestedOperations: [op] }));

describe("P8.3 merchant authoring without installation", () => {
  it("round-trips the unsigned fourth provider with both operations", () => {
    const checked = inspectProviderDraft(encodeProviderDraft(example));
    expect(checked.kind).toBe("ready");
    if (checked.kind !== "ready") throw new Error("Example Pay should be testable");
    expect(checked.definition).toEqual(example);
    expect(checked.definition.providerId).toBe("example-labs.example-pay");
    const preview = previewProviderDraft(checked);
    expect(preview.kind).toBe("preview");
    if (preview.kind !== "preview") throw new Error("Expected synthetic results");
    expect(preview.examples).toMatchObject([
      { operation: "payment_objects.read", outputs: { status: "settled", amountMinor: "2500" } },
      { operation: "collections.create", outputs: { status: "pending", checkoutActionUrl: null } },
    ]);
    expect(JSON.stringify(preview)).not.toContain("https://");
  });

  it("shows only requested data plus the amount and currency the host binds", () => {
    const checked = inspect({ ...collect, inputFields: [] });
    if (checked.kind !== "ready") throw new Error("Expected a supported profile");
    const result = previewProviderDraft(checked);
    if (result.kind !== "preview") throw new Error("Expected a preview");
    expect(result.examples[0]?.inputs).toEqual({ amountMinor: "2500", currency: "USD" });
    expect(result.examples[0]?.outputs).not.toHaveProperty("expiresAt");
    const limited = inspect({ ...lookup, outputFields: ["reference", "status"] });
    if (limited.kind !== "ready") throw new Error("Expected a supported lookup");
    const read = previewProviderDraft(limited);
    if (read.kind !== "preview") throw new Error("Expected a preview");
    expect(Object.keys(read.examples[0]?.outputs ?? {}).sort()).toEqual(["reference", "status"]);
  });

  it("pinpoints the missing protected checkout field and blocks the test", () => {
    const result = inspect({ ...collect, outputFields: ["reference", "status"] });
    expect(result).toMatchObject({
      kind: "incompatible",
      issue: { code: "profile_field_mandatory" },
    });
    if (result.kind === "incompatible") expect(result.issue.detail).toContain("checkoutActionUrl");
  });

  it("limits unknown profiles to review and refuses mixed incompatibilities", () => {
    const unknown = { ...lookup, profile: "future-lookup-v1" };
    expect(inspect(unknown).kind).toBe("review");
    expect(
      inspectProviderDraft(
        encodeProviderDraft({
          ...example,
          requestedOperations: [unknown, { ...collect, outputFields: ["reference"] }],
        }),
      ).kind,
    ).toBe("incompatible");
    expect(inspect({ ...collect, profile: lookup.profile }).kind).toBe("incompatible");
  });

  it("checks original bytes and returns no rejected content", () => {
    const raw = JSON.stringify(example);
    for (const input of [
      bytes(raw.replace("{", '{"version":"9.9.9",')),
      bytes(raw.replace("{", '{"secret":"DO_NOT_ECHO",')),
      bytes('{"DO_NOT_ECHO": [!]}'),
      bytes(raw.replace("sandbox", "live")),
      new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(raw)]),
      new Uint8Array([0xc0, 0xaf]),
      new Uint8Array(PAYSWAP_PROVIDER_DEFINITION_LIMITS.maxBytes + 1),
    ]) {
      const result = inspectProviderDraft(input);
      expect(result.kind).toBe("invalid");
      expect(JSON.stringify(result)).not.toContain("DO_NOT_ECHO");
    }
  });
});
