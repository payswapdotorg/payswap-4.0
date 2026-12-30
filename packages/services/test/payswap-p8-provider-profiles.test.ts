/**
 * P8.3 law battery — the host-owned profile catalogue and definition compatibility.
 *
 * Spec: docs/payswap/p9/provider-admission.md "Catalogue v1".
 * Law: packages/shared/src/payswap/CONTRACT.md "P8.3 —— profile 目录 v1".
 *
 * What this battery pins:
 * - the catalogue is closed: two profiles, each serving one operation, with its fields;
 * - a definition may only select a profile and its fields; the handoff's example is compatible;
 * - every incompatibility is typed, carries the definition's field path and is reported in order;
 * - field limits: values are cut to the selected fields and checked against their kind, never
 *   passed through and never repaired;
 * - a profile's status is the authority's read-back vocabulary, not a second one.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_READ_BACK_OUTCOMES,
  parsePayswapProviderDefinition,
  payswapIsoTimestampSchema,
  type PayswapProviderDefinition,
} from "@zcode/shared/payswap";
// The law under test is new: a namespace import keeps RED honest (not a function, not a bad fixture).
import * as profiles from "@zcode/shared/payswap";

function definition(requestedOperations: unknown, overrides: Record<string, unknown> = {}): PayswapProviderDefinition {
  const parsed = parsePayswapProviderDefinition(
    new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        publisher: "example-labs",
        providerId: "example-labs.example-pay",
        version: "1.0.0",
        requestedOperations,
        ...overrides,
      }),
    ),
  );
  if (parsed.kind !== "valid") throw new Error(`fixture must parse: ${JSON.stringify(parsed.issues)}`);
  return parsed.definition;
}

const LOOKUP = {
  operation: "payment_objects.read",
  environment: "sandbox",
  profile: "payment-lookup-v1",
  inputFields: ["paymentReference"],
  outputFields: ["reference", "amountMinor", "currency", "status"],
};
const COLLECTION = {
  operation: "collections.create",
  environment: "sandbox",
  profile: "hosted-collection-v1",
  inputFields: ["amountMinor", "currency", "payerContactRef"],
  outputFields: ["reference", "status", "checkoutActionUrl"],
};

function check(requestedOperations: unknown, overrides: Record<string, unknown> = {}) {
  return profiles.checkPayswapDefinitionProfiles(definition(requestedOperations, overrides));
}

describe("the profile catalogue", () => {
  it("is closed: two profiles, each serving one operation, deeply frozen", () => {
    expect(profiles.PAYSWAP_PROVIDER_PROFILE_IDS).toEqual(["payment-lookup-v1", "hosted-collection-v1", "order-capture-v1", "payment-refund-v1"]);
    expect(profiles.PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION).toBe(1);
    const catalogue = profiles.PAYSWAP_PROVIDER_PROFILES;
    expect(catalogue.map((profile) => [profile.id, profile.operation])).toEqual([
      ["payment-lookup-v1", "payment_objects.read"],
      ["hosted-collection-v1", "collections.create"],
      ["order-capture-v1", "collections.confirm"],
      ["payment-refund-v1", "refunds.create"],
    ]);
    for (const profile of catalogue) {
      expect(Object.isFrozen(profile), profile.id).toBe(true);
      expect(Object.isFrozen(profile.inputs), profile.id).toBe(true);
      expect(Object.isFrozen(profile.outputs), profile.id).toBe(true);
      expect(Object.isFrozen(profile.example), profile.id).toBe(true);
      expect(Object.isFrozen(profile.example.outputs), profile.id).toBe(true);
    }
  });

  it("names the fields, the mandatory outputs and the material inputs as the spec table does", () => {
    const [lookup, collection] = profiles.PAYSWAP_PROVIDER_PROFILES;
    const names = (fields: readonly { readonly name: string }[]) => fields.map((field) => field.name);
    expect(names(lookup!.inputs)).toEqual(["paymentReference"]);
    expect(names(lookup!.outputs)).toEqual(["reference", "status", "amountMinor", "currency", "settledAt"]);
    expect(lookup!.outputs.filter((field) => field.mandatory).map((field) => field.name)).toEqual([
      "reference",
      "status",
    ]);
    expect(names(collection!.inputs)).toEqual(["amountMinor", "currency", "payerContactRef"]);
    expect(collection!.inputs.filter((field) => field.material).map((field) => field.name)).toEqual([
      "amountMinor",
      "currency",
    ]);
    expect(names(collection!.outputs)).toEqual(["reference", "status", "checkoutActionUrl", "expiresAt"]);
    expect(collection!.outputs.filter((field) => field.mandatory).map((field) => field.name)).toEqual([
      "reference",
      "status",
      "checkoutActionUrl",
    ]);
    expect(profiles.PAYSWAP_PROFILE_FIELD_KINDS).toEqual([
      "string",
      "integer",
      "currency",
      "status",
      "httpsUrl",
      "timestamp",
    ]);
  });

  it("uses the authority's read-back vocabulary for status, not a second one", () => {
    expect(profiles.PAYSWAP_PROFILE_PAYMENT_STATUSES).toEqual(PAYSWAP_READ_BACK_OUTCOMES);
    for (const profile of profiles.PAYSWAP_PROVIDER_PROFILES) {
      expect(profile.outputs.find((field) => field.name === "status")?.kind, profile.id).toBe("status");
    }
  });

  it("resolves a profile by its exact id and nothing else", () => {
    for (const id of profiles.PAYSWAP_PROVIDER_PROFILE_IDS) {
      expect(profiles.resolvePayswapProviderProfile(id)?.id).toBe(id);
    }
    for (const value of ["payment-lookup", "Payment-Lookup-v1", "payment-lookup-v1 ", "refund-v1", "", null, 1, {}]) {
      expect(profiles.resolvePayswapProviderProfile(value), String(value)).toBeNull();
    }
  });

  it("carries one synthetic example per profile that passes its own field limits", () => {
    for (const profile of profiles.PAYSWAP_PROVIDER_PROFILES) {
      const inputs = profiles.projectPayswapProfileFields({
        profile,
        side: "inputs",
        selectedFields: profile.inputs.map((field) => field.name),
        values: profile.example.inputs,
      });
      expect(inputs, profile.id).toEqual({ kind: "projected", fields: profile.example.inputs });
      const outputs = profiles.projectPayswapProfileFields({
        profile,
        side: "outputs",
        selectedFields: profile.outputs.map((field) => field.name),
        values: profile.example.outputs,
      });
      expect(outputs, profile.id).toEqual({ kind: "projected", fields: profile.example.outputs });
    }
  });
});

describe("a definition against the catalogue", () => {
  it("accepts the handoff's example and compiles each selection in catalogue order", () => {
    const result = check([LOOKUP, COLLECTION]);
    expect(result.kind).toBe("compatible");
    if (result.kind !== "compatible") return;
    expect(result.requests).toHaveLength(2);
    const [lookup, collection] = result.requests;
    expect(lookup).toMatchObject({
      operation: "payment_objects.read",
      environment: "sandbox",
      profile: { id: "payment-lookup-v1" },
      inputFields: ["paymentReference"],
      // Selected in a different order than the catalogue: the compiled selection follows the catalogue.
      outputFields: ["reference", "status", "amountMinor", "currency"],
    });
    expect(collection).toMatchObject({
      operation: "collections.create",
      environment: "sandbox",
      profile: { id: "hosted-collection-v1" },
      inputFields: ["amountMinor", "currency", "payerContactRef"],
      outputFields: ["reference", "status", "checkoutActionUrl"],
    });
    expect(result.requests.map((request) => request.environment)).toEqual(["sandbox", "sandbox"]);
  });

  it("binds a material input whether or not the definition lists it", () => {
    const result = check([{ ...COLLECTION, inputFields: ["payerContactRef"], outputFields: ["reference", "status", "checkoutActionUrl"] }]);
    expect(result.kind).toBe("compatible");
    if (result.kind !== "compatible") return;
    // amountMinor and currency come from the approved plan; omitting them from the list removes nothing.
    expect(result.requests[0]?.inputFields).toEqual(["amountMinor", "currency", "payerContactRef"]);
  });

  it("refuses a profile the catalogue does not hold, at the profile's path", () => {
    const result = check([{ ...LOOKUP, profile: "payment-lookup-v2" }]);
    expect(result).toMatchObject({
      kind: "incompatible",
      issues: [{ code: "profile_unknown", path: "requestedOperations[0].profile" }],
    });
    // A definition may still parse with an unknown profile; the catalogue is where it is refused.
    expect(definition([{ ...LOOKUP, profile: "payment-lookup-v2" }]).requestedOperations[0]?.profile).toBe(
      "payment-lookup-v2",
    );
  });

  it("refuses a profile that serves another operation", () => {
    expect(check([{ ...COLLECTION, operation: "payment_objects.read" }])).toMatchObject({
      kind: "incompatible",
      issues: [{ code: "profile_operation_mismatch", path: "requestedOperations[0].operation" }],
    });
  });

  it("refuses a field the profile does not have, input or output, at the field's path", () => {
    const result = check([
      {
        ...LOOKUP,
        inputFields: ["paymentReference", "payerContactRef"],
        // checkoutActionUrl belongs to the other profile: a lookup that returns it is not a lookup.
        outputFields: ["reference", "status", "checkoutActionUrl"],
      },
    ]);
    expect(result).toMatchObject({
      kind: "incompatible",
      issues: [
        { code: "profile_field_unknown", path: "requestedOperations[0].inputFields[1]" },
        { code: "profile_field_unknown", path: "requestedOperations[0].outputFields[2]" },
      ],
    });
  });

  it("refuses a definition that drops a mandatory output", () => {
    const result = check([{ ...COLLECTION, outputFields: ["reference", "status"] }]);
    // checkoutActionUrl is mandatory for a hosted collection: without it the payer has nothing to open.
    expect(result).toMatchObject({
      kind: "incompatible",
      issues: [{ code: "profile_field_mandatory", path: "requestedOperations[0].outputFields" }],
    });
  });

  it("reports every issue across operations in document order", () => {
    // Each line is its own operation: the definition law refuses one operation requested twice.
    const result = check([
      { ...LOOKUP, profile: "refund-v1" },
      { ...COLLECTION, inputFields: ["amount"], outputFields: ["reference", "status"] },
      { ...COLLECTION, operation: "refunds.create" },
    ]);
    expect(result).toMatchObject({
      kind: "incompatible",
      issues: [
        { code: "profile_unknown", path: "requestedOperations[0].profile" },
        { code: "profile_field_unknown", path: "requestedOperations[1].inputFields[0]" },
        { code: "profile_field_mandatory", path: "requestedOperations[1].outputFields" },
        { code: "profile_operation_mismatch", path: "requestedOperations[2].operation" },
      ],
    });
  });

  it("judges shape only: the verdict takes nothing but the definition", () => {
    // Trust is not an input here. Compatibility never depends on the publisher, the version or any
    // review state; the release policy decides those.
    expect(profiles.checkPayswapDefinitionProfiles).toHaveLength(1);
    expect(check([LOOKUP], { version: "9.9.9" }).kind).toBe("compatible");
    expect(check([LOOKUP], { version: "0.0.1" }).kind).toBe("compatible");
  });
});

describe("field limits", () => {
  const collection = () => profiles.PAYSWAP_PROVIDER_PROFILES[1]!;
  const outputs = ["reference", "status", "checkoutActionUrl"];
  const values = {
    reference: "col_example001",
    status: "pending",
    checkoutActionUrl: "https://checkout.example.test/col_example001",
    expiresAt: "2026-12-27T12:30:00.000Z",
  };

  it("cuts values to the selected fields in catalogue order and drops everything else", () => {
    const result = profiles.projectPayswapProfileFields({
      profile: collection(),
      side: "outputs",
      selectedFields: outputs,
      values: { ...values, internalNote: "never leaves the host", Authorization: "Bearer sk-test-abcdefghijklmnop" },
    });
    expect(result).toEqual({
      kind: "projected",
      fields: {
        reference: "col_example001",
        status: "pending",
        checkoutActionUrl: "https://checkout.example.test/col_example001",
      },
    });
  });

  it("refuses a missing or malformed value instead of passing it through or repairing it", () => {
    const project = (values: Record<string, unknown>) =>
      profiles.projectPayswapProfileFields({ profile: collection(), side: "outputs", selectedFields: outputs, values });
    expect(project({ ...values, reference: undefined })).toMatchObject({
      kind: "refused",
      issue: { code: "profile_field_value_invalid", path: "reference" },
    });
    for (const [field, bad] of [
      ["reference", 42],
      ["reference", ""],
      ["reference", "a".repeat(257)],
      ["reference", "col\nexample001"],
      ["reference", "col_exámple001"],
      ["status", "paid"],
      ["status", "settled "],
      ["checkoutActionUrl", "http://checkout.example.test/x"],
      ["checkoutActionUrl", "https://user:pw@checkout.example.test/x"],
      ["checkoutActionUrl", "https://checkout.example.test:8443/x"],
      ["checkoutActionUrl", "checkout.example.test/x"],
      ["checkoutActionUrl", 7],
    ] as const) {
      expect(project({ ...values, [field]: bad }), `${field}=${String(bad)}`).toMatchObject({
        kind: "refused",
        issue: { code: "profile_field_value_invalid", path: field },
      });
    }
  });

  it("omits an absent optional field and never invents it, but requires what the catalogue requires", () => {
    // A pending payment has no settlement time and a missing record has no amount: a truthful
    // provider omits what it does not know. Absence is honest for an optional field. It is not
    // honest for a mandatory output or for a host-bound material input.
    const lookup = profiles.PAYSWAP_PROVIDER_PROFILES[0]!;
    const settled = {
      reference: "cs_test_example001",
      status: "settled",
      amountMinor: "2500",
      currency: "USD",
      settledAt: "2026-12-27T12:00:00.000Z",
    };
    const lookupOutputs = (values: Record<string, unknown>) =>
      profiles.projectPayswapProfileFields({
        profile: lookup,
        side: "outputs",
        selectedFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
        values,
      });
    expect(lookupOutputs({ ...settled, settledAt: undefined })).toEqual({
      kind: "projected",
      fields: { reference: "cs_test_example001", status: "settled", amountMinor: "2500", currency: "USD" },
    });
    expect(lookupOutputs({ reference: "cs_test_none", status: "no-record" })).toEqual({
      kind: "projected",
      fields: { reference: "cs_test_none", status: "no-record" },
    });
    for (const absent of ["reference", "status"]) {
      expect(lookupOutputs({ ...settled, [absent]: undefined }), absent).toMatchObject({
        kind: "refused",
        issue: { code: "profile_field_value_invalid", path: absent },
      });
    }
    // Present but malformed is still refused: absence is honest, a bad value is not.
    expect(lookupOutputs({ ...settled, amountMinor: null })).toMatchObject({
      kind: "refused",
      issue: { code: "profile_field_value_invalid", path: "amountMinor" },
    });
    const collectionInputs = (values: Record<string, unknown>) =>
      profiles.projectPayswapProfileFields({
        profile: collection(),
        side: "inputs",
        selectedFields: ["amountMinor", "currency", "payerContactRef"],
        values,
      });
    expect(collectionInputs({ amountMinor: "2500", currency: "USD" })).toEqual({
      kind: "projected",
      fields: { amountMinor: "2500", currency: "USD" },
    });
    expect(collectionInputs({ currency: "USD", payerContactRef: "contact_example001" })).toMatchObject({
      kind: "refused",
      issue: { code: "profile_field_value_invalid", path: "amountMinor" },
    });
  });

  it("checks each field kind by its own rule", () => {
    const lookup = profiles.PAYSWAP_PROVIDER_PROFILES[0]!;
    const project = (selectedFields: readonly string[], values: Record<string, unknown>) =>
      profiles.projectPayswapProfileFields({ profile: lookup, side: "outputs", selectedFields, values });
    const good = {
      reference: "cs_test_example001",
      status: "settled",
      amountMinor: "2500",
      currency: "USD",
      settledAt: "2026-12-27T12:00:00.000Z",
    };
    const selected = ["reference", "status", "amountMinor", "currency", "settledAt"];
    expect(project(selected, good)).toEqual({ kind: "projected", fields: good });
    for (const [bad, path] of [
      [{ amountMinor: "25.00" }, "amountMinor"],
      [{ amountMinor: "02500" }, "amountMinor"],
      [{ amountMinor: 2500 }, "amountMinor"],
      [{ amountMinor: "1".repeat(17) }, "amountMinor"],
      [{ currency: "usd" }, "currency"],
      [{ currency: "US" }, "currency"],
      [{ currency: "USDT" }, "currency"],
      [{ settledAt: "2026-12-27 12:00:00.000Z" }, "settledAt"],
      [{ settledAt: "2026-12-27T12:00:00.000+00:00" }, "settledAt"],
      [{ settledAt: "2026-12-27" }, "settledAt"],
    ] as const) {
      expect(project(selected, { ...good, ...bad }), JSON.stringify(bad)).toMatchObject({
        kind: "refused",
        issue: { code: "profile_field_value_invalid", path },
      });
    }
  });

  it("applies the operation contract's own timestamp rule, not a variant of it", () => {
    // The catalogue keeps its own copy of the pattern so that it stays free of runtime imports;
    // this pins the two to each other.
    const lookup = profiles.PAYSWAP_PROVIDER_PROFILES[0]!;
    const values = {
      reference: "cs_test_example001",
      status: "settled",
      amountMinor: "2500",
      currency: "USD",
    };
    for (const settledAt of [
      "2026-12-27T12:00:00.000Z",
      "2026-12-27T12:00:00Z",
      "2026-12-27 12:00:00.000Z",
      "2026-12-27T12:00:00.000+00:00",
      "2026-12-27T12:00:00",
      "",
      "26-12-27T12:00:00.000Z",
    ]) {
      const result = profiles.projectPayswapProfileFields({
        profile: lookup,
        side: "outputs",
        selectedFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
        values: { ...values, settledAt },
      });
      expect(result.kind === "projected", settledAt).toBe(payswapIsoTimestampSchema.safeParse(settledAt).success);
    }
  });

  it("refuses a selected field the profile does not have and a dropped mandatory output", () => {
    expect(
      profiles.projectPayswapProfileFields({
        profile: collection(),
        side: "outputs",
        selectedFields: ["reference", "status"],
        values: values,
      }),
    ).toMatchObject({ kind: "refused", issue: { code: "profile_field_mandatory", path: "outputFields" } });
    expect(
      profiles.projectPayswapProfileFields({
        profile: collection(),
        side: "outputs",
        selectedFields: [...outputs, "internalNote"],
        values: { ...values, internalNote: "x" },
      }),
    ).toMatchObject({ kind: "refused", issue: { code: "profile_field_unknown", path: "internalNote" } });
  });

  it("applies the same limits to inputs: a material input is still required by kind", () => {
    const result = profiles.projectPayswapProfileFields({
      profile: collection(),
      side: "inputs",
      selectedFields: ["amountMinor", "currency", "payerContactRef"],
      values: { amountMinor: "2500", currency: "GHS", payerContactRef: "contact_example001" },
    });
    expect(result).toEqual({
      kind: "projected",
      fields: { amountMinor: "2500", currency: "GHS", payerContactRef: "contact_example001" },
    });
    expect(
      profiles.projectPayswapProfileFields({
        profile: collection(),
        side: "inputs",
        selectedFields: ["amountMinor", "currency", "payerContactRef"],
        values: { amountMinor: "-2500", currency: "GHS", payerContactRef: "contact_example001" },
      }),
    ).toMatchObject({ kind: "refused", issue: { code: "profile_field_value_invalid", path: "amountMinor" } });
  });

  it("imports nothing from the host: the catalogue is pure", () => {
    const source = readFileSync(
      new URL("../../shared/src/payswap/provider-profiles.ts", import.meta.url),
      "utf8",
    );
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(new Set(specifiers)).toEqual(new Set(["./operation-ids.js", "./operation-outcome.js", "./provider-definition.js"]));
    expect(source).toMatch(/^import type \{[^}]*\} from "\.\/(operation-outcome|provider-definition)\.js";/m);
    for (const forbidden of [/\brequire\(/, /\bimport\s*\(/, /\bprocess\./, /\bfetch\(/, /\bglobalThis\b/, /\bBuffer\b/, /\bnode:/]) {
      expect(source.match(forbidden), String(forbidden)).toBeNull();
    }
  });
});
