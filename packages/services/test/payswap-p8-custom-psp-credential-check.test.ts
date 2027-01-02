import { describe, expect, it } from "vitest";
import {
  customPspAccountId,
  customPspSeed,
  importCustomPspOperations,
  parseCustomPsp,
} from "@zcode/shared/payswap-provider-draft";
import { CUSTOM_PSP_FINGERPRINT } from "@zcode/shared/payswap";

const paystack = {
  ...customPspSeed("https://paystack.com/docs/api/transaction/"),
  providerId: "paybridge.paystack-custom",
  apiOrigin: "https://api.paystack.co",
  checkoutOrigin: "https://checkout.paystack.com",
  checkoutPath: "/transaction/initialize",
  lookupPath: "/transaction/verify/{reference}",
  unit: "minor" as const,
  readMerchant: "data.domain",
  paid: "success",
  link: "data.authorization_url",
  writeEmail: "email",
};

describe("Custom PSP no-input credential check and account pin", () => {
  it("accepts a signed no-input GET, with or without fixed query values, and an account id path", () => {
    const map = parseCustomPsp(JSON.stringify({ ...paystack, credentialCheckPath: "/balance", accountIdPath: "data.integration" }));
    expect(map.credentialCheckPath).toBe("/balance");
    expect(map.accountIdPath).toBe("data.integration");
    expect(parseCustomPsp(JSON.stringify({ ...paystack, credentialCheckPath: "/transaction?perPage=1" })).credentialCheckPath)
      .toBe("/transaction?perPage=1");
  });

  it.each([
    { credentialCheckPath: "/transaction/verify/{reference}" },
    { credentialCheckPath: "https://api.paystack.co/balance" },
    { credentialCheckPath: "/../balance" },
    { credentialCheckPath: "//evil.example/balance" },
    { credentialCheckPath: "/balance#x" },
    { credentialCheckPath: "/balance?a=1&" },
    { credentialCheckPath: "" },
    { accountIdPath: "data.id" },
    { credentialCheckPath: "/balance", accountIdPath: "__proto__.x" },
  ])("refuses an unsafe credential check %j", (change) => {
    expect(() => parseCustomPsp(JSON.stringify({ ...paystack, ...change }))).toThrow();
  });

  it("offers Flutterwave's wallet check and keeps older Flutterwave and River mappings valid", () => {
    const flutterwave = customPspSeed("https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard");
    expect(parseCustomPsp(JSON.stringify({ ...flutterwave, redirectUrl: "https://merchant.example/paid" })).credentialCheckPath)
      .toBe("/v3/balances");
    expect(parseCustomPsp(JSON.stringify({...flutterwave,credentialCheckPath:undefined,redirectUrl:"https://merchant.example/paid"}))
      .credentialCheckPath).toBeUndefined();
    const river = parseCustomPsp(JSON.stringify({
      ...customPspSeed("https://docs.river.example/api"),
      providerId: "lodge.river",
      apiOrigin: "https://api.river.example",
      checkoutOrigin: "https://pay.river.example",
      checkoutPath: "/pay",
      lookupPath: "/status/{reference}",
    }));
    expect(river.credentialCheckPath).toBeUndefined();
  });

  it("offers no-input GET routes from OpenAPI as credential-check choices", () => {
    const result = importCustomPspOperations(JSON.stringify({
      openapi: "3.0.3",
      servers: [{ url: "https://api.paystack.co" }],
      paths: { "/balance": { get: {} }, "/transaction": { get: {}, post: {} }, "/transaction/verify/{reference}": { get: {} } },
    }));
    expect(result.checks).toEqual(["/balance", "/transaction"]);
  });

  it("reads a declared account id and ignores missing or unsuitable values", () => {
    expect(customPspAccountId({ data: { integration: 123456 } }, "data.integration")).toBe("123456");
    expect(customPspAccountId({ data: { integration: "shop_1" } }, "data.integration")).toBe("shop_1");
    expect(customPspAccountId({ data: [{ integration: 1 }] }, "data.integration")).toBe("");
    expect(customPspAccountId({ data: {} }, "data.integration")).toBe("");
    expect(customPspAccountId({ data: { domain: "test" } }, undefined)).toBe("");
    expect(CUSTOM_PSP_FINGERPRINT.test("fp_" + "a".repeat(32))).toBe(true);
    expect(CUSTOM_PSP_FINGERPRINT.test("test")).toBe(false);
  });
});
