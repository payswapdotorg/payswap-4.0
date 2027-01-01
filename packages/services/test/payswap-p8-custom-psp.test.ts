import { describe, expect, it } from "vitest";
import {
  customPspDefinition,
  customPspSeed,
  parseCustomPsp,
  customPspCheckout,
  customPspLink,
  customPspPayment,
  customPspLookupPath,
  importCustomPspOperations,
  inspectProviderDraft,
  encodeProviderDraft,
} from "@zcode/shared/payswap-provider-draft";

const sample = {
  ...customPspSeed(
    "https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard",
  ),
  redirectUrl: "https://merchant.example/paid",
};
const ref = "PS-test-100";
const fields = { amountMinor: "5050", currency: "GHS", email: "guest@example.com", reference: ref };
const payment = {
  data: { tx_ref: ref, account_id: 17, amount: 50.5, currency: "GHS", status: "successful" },
};

describe("Merchant-authored PSP mapping", () => {
  it("maps Flutterwave Standard and verifies the same reference without loading the documentation", () => {
    const map = parseCustomPsp(JSON.stringify(sample));
    expect(customPspCheckout(map, fields)).toEqual({
      amount: "50.50",
      currency: "GHS",
      customer: { email: "guest@example.com" },
      tx_ref: ref,
      redirect_url: sample.redirectUrl,
    });
    expect(customPspLookupPath(map, ref)).toBe(
      "/v3/transactions/verify_by_reference?tx_ref=" + ref,
    );
    expect(customPspPayment(map, payment, ref, "17")).toEqual({
      reference: ref,
      amountMinor: "5050",
      currency: "GHS",
      status: "settled",
    });
    expect(inspectProviderDraft(encodeProviderDraft(customPspDefinition(map))).kind).toBe("ready");
  });
  it("uses only the Flutterwave v3 sandbox checkout host returned for the test account", () => {
    const m = parseCustomPsp(JSON.stringify(sample));
    const link = "https://checkout-v2.dev-flutterwave.com/v3/hosted/pay/test-checkout";
    expect(customPspLink(m, {status:"success",data:{link}})).toBe(link);
    expect(m.missingPaymentMessage).toBe("No transaction was found for this id");
    for (const host of ["checkout.flutterwave.com","checkout-v2.dev-flutterwave.com.elsewhere.example","other.example"]) {
      expect(()=>customPspLink(m, {data:{link:"https://"+host+"/v3/hosted/pay/x"}})).toThrow();
    }
  });
  it("a new provider can choose different endpoints, minor units, nested fields and status names", () => {
    const map = parseCustomPsp(
      JSON.stringify({
        ...customPspSeed("https://docs.river.example/api"),
        providerId: "lodge.river",
        apiOrigin: "https://api.river.example",
        checkoutOrigin: "https://pay.river.example",
        checkoutPath: "/pay",
        lookupPath: "/status/{reference}",
        unit: "minor",
        writeAmount: "order.cents",
        writeReference: "order.code",
        writeCurrency: "order.ccy",
        readStatus: "state",
        paid: "DONE",
        readReference: "code",
        readAmount: "cents",
        readCurrency: "ccy",
        readMerchant: "owner",
        link: "payment.page",
      }),
    );
    expect(customPspCheckout(map, fields)).toEqual({
      order: { cents: 5050, code: ref, ccy: "GHS" },
    });
    expect(
      customPspPayment(
        map,
        { code: ref, state: "DONE", cents: 5050, ccy: "GHS", owner: "A" },
        ref,
        "A",
      ),
    ).toMatchObject({ status: "settled", amountMinor: "5050" });
    expect(customPspLookupPath(map, ref)).toBe("/status/" + ref);
  });
  it.each([
    { apiOrigin: "http://localhost" },
    { apiOrigin: "https://[::1]" },
    { apiOrigin: "https://127.0.0.1" },
    { apiOrigin: "https://alice@example.com" },
    { checkoutPath: "/../private" },
    { checkoutPath: "//other.host" },
    { lookupPath: "/pay/{reference}/../" },
    { lookupPath: "/status" },
    { writeAmount: "customer" },
    { writeAmount: "prototype.foo" },
    { readAmount: "data.constructor" },
    { readAmount: "data.tx_ref" },
    { paid: "pending" },
    { missingPaymentMessage: ".*" },
    { missingPaymentMessage: "No transaction\nfound" },
    { missingPaymentMessage: "Not found " + "x".repeat(60) },
    { missingPaymentMessage: "No bearer token" },
    { providerId: "paystack-sandbox.paystack" },
    { key: "secret" },
    { docsUrl: "https://docs.example/api?key=abc" },
    { redirectUrl: "" },
  ])("refuses an unsafe or ambiguous mapping %j", (change) => {
    expect(() => parseCustomPsp(JSON.stringify({ ...sample, ...change }))).toThrow();
  });
  it("rejects duplicate keys before parsing", () => {
    expect(() => parseCustomPsp('{"version":"1.0.0",' + JSON.stringify(sample).slice(1))).toThrow();
  });
  it("does not invent missing email, accept path control or treat a mismatched answer as paid", () => {
    expect(() => customPspCheckout(sample, { ...fields, email: "" })).toThrow();
    expect(() => customPspLookupPath(sample, "../admin")).toThrow();
    for (const change of [
      { account_id: 18 },
      { tx_ref: "other" },
      { status: "ok" },
      { amount: "3.333" },
      { currency: "USD" },
    ]) {
      expect(() =>
        customPspPayment(sample, { data: { ...payment.data, ...change } }, ref, "17"),
      ).toThrow();
    }
  });
  it("imports candidate operations from local OpenAPI without following external references", () => {
    const paths = {
      "/payments": { post: {} },
      "/lookup/{id}": { get: {} },
      "/admin": { delete: {} },
    };
    expect(
      importCustomPspOperations(
        JSON.stringify({ openapi: "3.0.3", servers: [{ url: sample.apiOrigin }], paths }),
      ),
    ).toEqual({ origin: sample.apiOrigin, reads: ["/lookup/{reference}"], writes: ["/payments"], checks: [] });
    expect(() =>
      importCustomPspOperations(
        JSON.stringify({ openapi: "3.1.0", paths, extra: { $ref: "http://localhost" } }),
      ),
    ).toThrow();
  });
});
