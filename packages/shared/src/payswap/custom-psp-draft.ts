import { type CustomPsp } from "./custom-psp.js";

// Examples are editable data. Neither a URL nor a matching name grants network access.
export function customPspSeed(docsUrl = ""): CustomPsp {
  const initial: CustomPsp = {
    format: "sandbox-https-json-v1",
    providerId: "",
    version: "1.0.0",
    docsUrl,
    apiOrigin: "",
    checkoutOrigin: "",
    checkoutPath: "",
    lookupPath: "",
    region: "GH",
    currency: "GHS",
    unit: "major",
    writeReference: "reference",
    writeAmount: "amount",
    writeCurrency: "currency",
    writeEmail: "",
    writeRedirect: "",
    redirectUrl: "",
    link: "data.url",
    readReference: "data.reference",
    readMerchant: "data.merchant_id",
    readAmount: "data.amount",
    readCurrency: "data.currency",
    readStatus: "data.status",
    paid: "paid",
    pending: "pending",
    failed: "failed",
  };
  if (!/^https:\/\/(?:developer\.|www\.)?flutterwave\.com(?:\/|$)/.test(docsUrl)) return initial;
  return {
    ...initial,
    providerId: "my-shop.flutterwave",
    apiOrigin: "https://api.flutterwave.com",
    // 测试密钥返回独立的结账域名。只接受审核过的精确地址。
    checkoutOrigin: "https://checkout-v2.dev-flutterwave.com",
    checkoutPath: "/v3/payments",
    credentialCheckPath: "/v3/balances",
    lookupPath: "/v3/transactions/verify_by_reference?tx_ref={reference}",
    writeReference: "tx_ref",
    writeEmail: "customer.email",
    writeRedirect: "redirect_url",
    link: "data.link",
    readReference: "data.tx_ref",
    readMerchant: "data.account_id",
    missingPaymentMessage: "No transaction was found for this id",
    paid: "successful",
  };
}

// Import operation hints only. Never evaluate extensions, examples, server variables or external references.
export function importCustomPspOperations(text: string) {
  if (text.length > 1_048_576) throw new Error("size");
  const doc = JSON.parse(text, (name, value: unknown) => {
    if (
      ["__proto__", "prototype", "constructor"].includes(name) ||
      (name === "$ref" && (typeof value !== "string" || !value.startsWith("#/")))
    )
      throw new Error("openapi");
    return value;
  });
  if (
    typeof doc?.openapi !== "string" ||
    !/^3\.[01]\.\d+$/.test(doc.openapi) ||
    !doc.paths ||
    typeof doc.paths !== "object" ||
    Array.isArray(doc.paths)
  )
    throw new Error("openapi");
  const writes: string[] = [];
  const reads: string[] = [];
  const checks: string[] = [];
  const server = doc.servers?.[0]?.url;
  const origin =
    typeof server === "string" && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,63}\/?$/.test(server)
      ? server.replace(/\/$/, "")
      : "";
  for (const [key, op] of Object.entries(doc.paths)) {
    if (
      !op ||
      typeof op !== "object" ||
      key.length > 200 ||
      !/^\/[a-zA-Z0-9_./{}-]+$/.test(key) ||
      key.includes("..") ||
      key.includes("//")
    )
      continue;
    if ("post" in op && !key.includes("{")) writes.push(key);
    if ("get" in op && !key.includes("{")) checks.push(key);
    if ("get" in op) {
      if (/\/\{\w+\}$/.test(key)) reads.push(key.replace(/\{\w+\}$/, "{reference}"));
      const params = (op.get as { parameters?: unknown } | null)?.parameters;
      if (Array.isArray(params))
        for (const p of params) {
          if (
            p?.in === "query" &&
            typeof p.name === "string" &&
            /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(p.name)
          ) {
            reads.push(key + "?" + p.name + "={reference}");
          }
        }
    }
    if (reads.length + writes.length > 300) throw new Error("size");
  }
  return { origin, reads, writes, checks };
}
