import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  customPspDefinition,
  customPspMappingText,
  customPspReviewFacts,
  customPspExportText,
  customPspReviewExportText,
  customPspRequestedLimitText,
  parseCustomPspReviewExport,
  customPspSeed,
  customPspTemplate,
  encodeProviderDraft,
  parseCustomPsp,
  searchCustomPspTemplates,
} from "@zcode/shared/payswap-provider-draft";

const provenPaystack = {
  format: "sandbox-https-json-v1",
  providerId: "paybridge.paystack-custom",
  version: "1.0.0",
  docsUrl: "https://paystack.com/docs/api/transaction/",
  apiOrigin: "https://api.paystack.co",
  checkoutOrigin: "https://checkout.paystack.com",
  currency: "GHS",
  region: "GH",
  unit: "minor",
  checkoutPath: "/transaction/initialize",
  lookupPath: "/transaction/verify/{reference}",
  writeReference: "reference",
  writeAmount: "amount",
  writeCurrency: "currency",
  writeEmail: "email",
  writeRedirect: "",
  redirectUrl: "",
  link: "data.authorization_url",
  readReference: "data.reference",
  readMerchant: "data.domain",
  readAmount: "data.amount",
  readCurrency: "data.currency",
  readStatus: "data.status",
  paid: "success",
  pending: "pending",
  failed: "failed",
  credentialCheckPath: "/balance",
};

function legacyMappingText(draft: Record<string, string>) { const { credentialCheckPath, accountIdPath, ...rest } = draft; return JSON.stringify({ ...rest, ...(credentialCheckPath?.trim() ? { credentialCheckPath: credentialCheckPath.trim() } : {}), ...(accountIdPath?.trim() ? { accountIdPath: accountIdPath.trim() } : {}) }); }

describe("Guided custom PSP templates", () => {
  it("prefills Flutterwave exactly as the existing documentation template", () => {
    const docs = "https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard";
    expect(customPspTemplate("flutterwave")?.mapping).toEqual(customPspSeed(docs));
  });

  it("prefills Paystack with the proven PayBridge Custom profile", () => {
    expect(customPspTemplate("paystack")?.mapping).toEqual(provenPaystack);
    expect(customPspTemplate("paystack")?.mapping.region).toBe("GH");
    expect(customPspTemplate("paystack")?.mapping.currency).toBe("GHS");
  });

  it("searches templates by name and keeps unlisted providers out of the list", () => {
    expect(searchCustomPspTemplates("").map((item) => item.id)).toEqual(["flutterwave", "paystack"]);
    expect(searchCustomPspTemplates("pay").map((item) => item.name)).toEqual(["Paystack"]);
    expect(searchCustomPspTemplates("FLUTTER").map((item) => item.id)).toEqual(["flutterwave"]);
    expect(searchCustomPspTemplates("river")).toEqual([]);
  });

  it("exports the same mapping and definition as the previous builder, plus only the requested limit", () => {
    for (const id of ["flutterwave", "paystack"] as const) {
      const mapping = customPspTemplate(id)!.mapping;
      const draft = { credentialCheckPath: "", accountIdPath: "", ...mapping, ...(id === "flutterwave" ? { writeRedirect: "redirect_url", redirectUrl: "https://merchant.example/thanks" } : {}) };
      const serialized = customPspMappingText(draft);
      expect(serialized).toBe(legacyMappingText(draft));
      const previousMapping = parseCustomPsp(legacyMappingText(draft));
      const previousExport = JSON.stringify(previousMapping, null, 2) + "\n";
      expect(customPspReviewExportText(parseCustomPsp(serialized))).toBe(previousExport);
      expect(customPspReviewExportText(parseCustomPsp(serialized), "   ")).toBe(previousExport);

      const exported = customPspReviewExportText(parseCustomPsp(serialized), "100");
      const { requestedLimits, ...remaining } = JSON.parse(exported);
      expect(requestedLimits).toEqual({ maxAmountMinor: "10000", currency: previousMapping.currency });
      expect(JSON.stringify(remaining, null, 2) + "\n").toBe(previousExport);
      const restored = parseCustomPspReviewExport(exported);
      expect(restored.mapping).toEqual(previousMapping);
      expect(encodeProviderDraft(customPspDefinition(restored.mapping))).toEqual(
        encodeProviderDraft(customPspDefinition(previousMapping)),
      );
    }
  });

  it("includes the requested limit in minor units in the export", () => {
    const mapping = parseCustomPsp(JSON.stringify(customPspTemplate("paystack")!.mapping));
    expect(JSON.parse(customPspReviewExportText(mapping, "100")).requestedLimits).toEqual({ maxAmountMinor: "10000", currency: "GHS" });
    expect(JSON.parse(customPspReviewExportText(mapping, "12.34")).requestedLimits).toEqual({ maxAmountMinor: "1234", currency: "GHS" });
    expect(JSON.parse(customPspReviewExportText({ ...mapping, currency: "JPY" }, "100")).requestedLimits).toEqual({ maxAmountMinor: "100", currency: "JPY" });
    const restored = parseCustomPspReviewExport(customPspReviewExportText(mapping, "12.50"));
    expect(customPspRequestedLimitText(restored.requestedLimits!)).toBe("12.5");
    for (const invalid of ["0", "-5", "nope", "1.234", "1e3"]) {
      expect(() => customPspReviewExportText(mapping, invalid)).toThrow("requestedLimits");
    }
  });

  it("restores old exports that have no requested limit", () => {
    const mapping = parseCustomPsp(JSON.stringify(provenPaystack));
    expect(parseCustomPspReviewExport(customPspExportText(mapping))).toEqual({ mapping });
  });

  it("describes the review in plain language while keeping the limit out of the mapping", () => {
    const mapping = customPspTemplate("paystack")!.mapping;
    expect(customPspReviewFacts(mapping, "100", "Paystack")).toEqual({
      providerName: "Paystack",
      region: "GH",
      currency: "GHS",
      limitText: "GHS 100",
      checksKeyWithoutPayment: true,
    });
    expect(customPspReviewFacts(mapping, "", "Paystack").limitText).toBeNull();
    expect(customPspReviewFacts(mapping, "nope", "Paystack").limitText).toBeNull();
    expect(customPspMappingText({ credentialCheckPath: "", accountIdPath: "", ...mapping })).not.toContain("100");
  });

  it("ships English and Chinese plain-language review and validation strings", () => {
    const en = readFileSync(new URL("../../ui/src/i18n/locales/en-US.ts", import.meta.url), "utf8");
    const zh = readFileSync(new URL("../../ui/src/i18n/locales/zh-CN.ts", import.meta.url), "utf8");
    for (const source of [en, zh]) {
      for (const key of ["intro", "guidedTechnicalRequirements", "guidedCan", "guidedCannot", "guidedCannotRefund", "plainGeneric", "guidedUnlisted", "guidedAdvanced"]) {
        expect(source).toContain('"payswap.builder.custom.' + key + '"');
      }
    }
    expect(en).toContain("Pick your payment provider, or add a new one. You'll only need its test (sandbox) account. Never paste a key here; you add it later when you connect your account.");
    expect(en).toContain("Supported providers use a sandbox account with bearer authentication, a JSON hosted checkout, and payment lookup by reference.");
    expect(en).not.toContain("Start with your provider’s API documentation.");
    expect(en).toContain("Your requested limit is sent to the reviewer, who sets the final limit when signing.");
    expect(zh).toContain("您请求的限额会发送给审核人，由审核人在签名时设定最终限额。");
    expect(en).not.toContain("The payment limit is not saved in the draft.");
    expect(en).toContain("create hosted checkout links up to");
    expect(en).toContain("refund or transfer money.");
  });
});
