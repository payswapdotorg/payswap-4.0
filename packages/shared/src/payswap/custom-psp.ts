/** Browser-safe data only. Neither preview nor import dereferences a URL. */
import { z } from "zod";
import { contentIssue, scanDocument } from "./provider-definition-scan.js";
import {
  isPayswapDefinitionVersion,
  type PayswapProviderDefinition,
} from "./provider-definition.js";
import { isPayswapExtensionProviderId } from "./provider-identity.js";
import { isPayswapPayerEmail } from "./provider-profiles.js";
import {
  payswapFromMinorUnits,
  payswapMinorUnitExponent,
  payswapToMinorUnits,
} from "./money-units.js";

export const CUSTOM_PSP_SERVICE = "Reviewed HTTPS JSON v1";
export const CUSTOM_PSP_LIMIT = 16_384;

// The caller cannot select a URL, method, credential, header or arbitrary body.
// An independently provisioned custodian resolves the reviewed profile from its digest.
export type CustomPspRequest = {
  policyDigest: string;
  bindingDigest: string;
} & (
  | { op: "proof" }
  | { op: "read"; reference: string; merchant: string }
  | { op: "checkout"; reference: string; merchant: string; amountMinor: string; currency: string; email?: string }
);
export interface CustomPspConnectCredentials {
  readonly secret: string;
  readonly merchant?: string;
  readonly knownReference?: string;
  readonly sandboxKeyPrefix?: string;
}
export interface CustomPspProvisionInput {
  readonly policyDigest: string;
  readonly bindingDigest: string;
  readonly expiresAt: string;
  readonly apiOrigin: string;
  readonly checkoutPath: string;
  readonly lookupPath: string;
  readonly region: string;
  readonly currency: string;
  readonly exponent: string;
  readonly unit: "major" | "minor";
  readonly maxAmountMinor: string;
  readonly merchant: string;
  readonly knownReference: string;
  readonly writeReference: string;
  readonly writeAmount: string;
  readonly writeCurrency: string;
  readonly writeEmail: string;
  readonly writeRedirect: string;
  readonly redirectUrl: string;
  readonly sandboxKeyPrefix: string;
  readonly secret: string;
  /** Signed no-input GET used to check the key when no test payment reference is known. */
  readonly credentialCheckPath?: string;
  /** Signed JSON path of a stable account identifier in the credential-check reply. */
  readonly accountIdPath?: string;
}
export type CustomPspProvisionPort = (input: CustomPspProvisionInput) => Promise<void>;
/** Inspect in memory only. No fallback to provisioning on older hosts. */
export type CustomPspProbePort = (input: CustomPspProvisionInput) => ReturnType<CustomPspPort>;

/**
 * Derives and validates a sandbox-only bearer key prefix. Refuses live keys and
 * keys without a documented test/sandbox/demo prefix on shared hostnames.
 */
export function deriveCustomPspSandboxPrefix(
  secret: string,
  apiOrigin: string,
  explicitPrefix?: string,
): string | null {
  if (!/^[A-Za-z0-9._~+/=-]{12,512}$/.test(secret)) return null;
  if (/^(?:sk|pk|rk)_live_|^FLWSECK-(?!.*TEST)/i.test(secret)) return null;
  const hasSandboxHost = /^https:\/\/(?:sandbox|test|demo)[.-][a-z0-9.-]+\.[a-z]{2,63}$/.test(apiOrigin);
  if (explicitPrefix !== undefined) {
    if (!/^[A-Za-z0-9_.-]{4,48}$/.test(explicitPrefix) || !secret.startsWith(explicitPrefix)) return null;
    if (!/test|sandbox|demo/i.test(explicitPrefix) && !hasSandboxHost) return null;
    return explicitPrefix;
  }
  const matched = secret.match(/^([A-Za-z0-9_.-]{0,36}(?:test|sandbox|demo)[_-])/i);
  if (matched && matched[1]!.length >= 4 && matched[1]!.length <= 48) return matched[1]!;
  if (hasSandboxHost) {
    const fallback = secret.slice(0, 8);
    if (/^[A-Za-z0-9_.-]{4,48}$/.test(fallback)) return fallback;
  }
  return null;
}
export type CustomPspPort = (request: CustomPspRequest) => Promise<{
  status: number;
  body: string;
  merchant: string;
  proofReference: string;
  country: string;
  /** "credential" when the reply came from the signed no-input credential check. */
  proofKind?: string;
  knownBody?: string;
  /** Only a bounded, empty-data HTTP 400 lookup can supply this digest. */
  missingMessageDigest?: string;
  /** Non-reversible account fingerprint computed by the custodian; never the key. */
  fingerprint?: string;
}>;
const key = /^[A-Za-z_][A-Za-z0-9_-]{0,47}$/;
const unsafe = new Set(["__proto__", "constructor", "prototype"]);
function fieldPath(value: string) {
  const parts = value.split(".");
  return parts.length <= 5 && parts.every((part) => key.test(part) && !unsafe.has(part));
}
function path(value: string) {
  return (
    value.length <= 220 &&
    /^\/[a-zA-Z0-9_~-][a-zA-Z0-9_~.-]*(\/[a-zA-Z0-9_~-][a-zA-Z0-9_~.-]*)*$/.test(value)
  );
}
// A no-input read-only GET: a plain path, optionally with fixed query values. No placeholders.
function credentialCheck(value: string) {
  if (value.length > 220 || value.includes("{") || value.includes("}")) return false;
  const [route, query, ...rest] = value.split("?");
  if (rest.length || !path(route!)) return false;
  return (
    query === undefined ||
    query.split("&").every((pair) => /^[A-Za-z][A-Za-z0-9_]{0,39}=[A-Za-z0-9_.-]{1,40}$/.test(pair))
  );
}
function lookup(value: string) {
  const suffix = value.match(/(?:\/|\?[A-Za-z][A-Za-z0-9_]{0,39}=)\{reference\}$/);
  return !!suffix && path(value.slice(0, suffix.index));
}
function secure(value: string, origin: boolean) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      url.search ||
      host.length > 253 ||
      !/\.[a-z]{2,63}$/.test(host) ||
      /\.(local|internal|localhost|lan|home|invalid|arpa)$/.test(host) ||
      host
        .split(".")
        .some(
          (part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part) || part.startsWith("xn--"),
        )
    )
      return false;
    return origin
      ? value === url.origin
      : value === url.origin ||
          (url.href === value && (url.pathname === "/" || path(url.pathname.replace(/\/$/, ""))));
  } catch {
    return false;
  }
}

const field = z.string().refine(fieldPath);
const optionalField = z.union([z.literal(""), field]);
const word = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/);
const origin = z.string().refine((v) => secure(v, true));
const page = z
  .string()
  .max(350)
  .refine((v) => secure(v, false));
const schema = z
  .object({
    format: z.literal("sandbox-https-json-v1"),
    providerId: z
      .string()
      .refine(
        (id) =>
          isPayswapExtensionProviderId(id) &&
          !["paypal-sandbox", "paystack-sandbox", "example-labs"].includes(id.split(".")[0]!),
      ),
    version: z.string().refine(isPayswapDefinitionVersion),
    docsUrl: page,
    apiOrigin: origin,
    checkoutOrigin: origin,
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .refine((code) => payswapMinorUnitExponent(code) !== null),
    region: z.string().regex(/^[A-Z]{2}$/),
    unit: z.enum(["minor", "major"]),
    checkoutPath: z.string().refine(path),
    lookupPath: z.string().refine(lookup),
    writeReference: field,
    writeAmount: field,
    writeCurrency: field,
    writeEmail: optionalField,
    writeRedirect: optionalField,
    redirectUrl: z.union([z.literal(""), page]),
    link: field,
    readReference: field,
    readMerchant: field,
    readAmount: field,
    readCurrency: field,
    readStatus: field,
    credentialCheckPath: z.string().refine(credentialCheck).optional(),
    accountIdPath: field.optional(),
    missingPaymentMessage: z.string().regex(/^[A-Za-z][A-Za-z0-9 .,'!?_-]{2,95}$/).refine((v) => v === v.trim()).optional(),
    paid: word,
    pending: word,
    failed: word,
  })
  .strict();
export type CustomPsp = z.infer<typeof schema>;

/** One signed description drives both Settings and the host's account evidence gate. */
export function customPspSetup(m: CustomPsp) {
  const scoped = m.apiOrigin === "https://api.paystack.co" && m.readMerchant === "data.domain" &&
    m.lookupPath === "/transaction/verify/{reference}" &&
    (!m.credentialCheckPath || m.credentialCheckPath === "/balance") && !m.accountIdPath;
  const evidence = !m.credentialCheckPath ? "reference" as const :
    m.accountIdPath || scoped ? "key" as const : "merchantOrReference" as const;
  return {origin:m.apiOrigin,evidence,scoped};
}

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error(label);
}

export function parseCustomPsp(text: string): CustomPsp {
  check(text.length <= CUSTOM_PSP_LIMIT, "size");
  let raw: unknown;
  try {
    scanDocument(new TextEncoder().encode(text));
    raw = JSON.parse(text);
  } catch {
    throw new Error("json");
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error(String(result.error.issues[0]?.path[0] ?? "mapping"));
  const m = result.data;
  for (const [name, v] of Object.entries(m)) {
    // Do not echo untrusted keys, values, URLs or credentials in errors.
    const value = v.replace(/^https:\/\//, "");
    check(
      value
        // 缺失提示是短句，逐词检查，避免把整句误判成长密钥。
        .split(name === "missingPaymentMessage" ? / +/ : /[/?={}]/)
        .every((token) => contentIssue(token, name)?.code !== "definition_embedded_secret"),
      name,
    );
    check(
      !/(?:api[-_]?key|private[-_]?key|secret[-_]?key|authorization(?!_url\b)|password|bearer|sk_live|FLWSECK|access_token)/i.test(
        value,
      ),
      name,
    );
  }
  check(!!m.writeRedirect === !!m.redirectUrl, "redirectUrl");
  for (const fields of [
    [m.writeAmount, m.writeReference, m.writeCurrency, m.writeEmail, m.writeRedirect],
    [m.readReference, m.readMerchant, m.readAmount, m.readCurrency, m.readStatus],
  ]) {
    const names = fields.filter(Boolean);
    check(
      names.every((a, i) => names.every((b, j) => i === j || !(a === b || a.startsWith(b + ".")))),
      "mapping",
    );
  }
  check(new Set([m.paid, m.pending, m.failed]).size === 3, "paid");
  check(!m.accountIdPath || !!m.credentialCheckPath, "accountIdPath");
  return Object.freeze(m);
}

export function customPspDefinition(m: CustomPsp): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    providerId: m.providerId,
    publisher: m.providerId.split(".")[0]!,
    version: m.version,
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "payment-lookup-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
      {
        operation: "collections.create",
        environment: "sandbox",
        profile: "hosted-collection-v1",
        inputFields: ["amountMinor", "currency", ...(m.writeEmail ? ["payerContactRef"] : [])],
        outputFields: ["reference", "status", "checkoutActionUrl"],
      },
    ],
  };
}

function put(target: Record<string, unknown>, name: string, value: string | number) {
  check(fieldPath(name), "mapping");
  const parts = name.split(".");
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(target, part)) target[part] = Object.create(null);
    target = target[part] as Record<string, unknown>;
  }
  target[parts.at(-1)!] = value;
}

function take(input: unknown, name: string): string {
  let current = input;
  for (const part of name.split(".")) {
    check(
      current &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        Object.hasOwn(current, part),
      "response",
    );
    current = (current as Record<string, unknown>)[part];
  }
  check(
    (typeof current === "string" && current.length <= 2048) ||
      (typeof current === "number" &&
        Number.isFinite(current) &&
        Math.abs(current) <= Number.MAX_SAFE_INTEGER),
    "response",
  );
  return String(current);
}
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
export function customPspLookupPath(m: CustomPsp, reference: string) {
  check(referencePattern.test(reference), "reference");
  return m.lookupPath.replace("{reference}", reference);
}
export function customPspCheckout(
  m: CustomPsp,
  input: {
    reference: string;
    currency: string;
    amountMinor: string;
    email?: string;
  },
) {
  const { reference, currency, amountMinor, email } = input;
  check(
    referencePattern.test(reference) &&
      currency === m.currency &&
      /^[1-9][0-9]{0,14}$/.test(amountMinor),
    "payment",
  );
  const amount = payswapFromMinorUnits(amountMinor, currency);
  check(amount.ok, "amount");
  const body: Record<string, unknown> = Object.create(null);
  put(body, m.writeReference, reference);
  put(body, m.writeAmount, m.unit === "major" ? amount.value : Number(amountMinor));
  put(body, m.writeCurrency, currency);
  if (m.writeEmail) {
    check(email && isPayswapPayerEmail(email), "writeEmail");
    put(body, m.writeEmail, email);
  }
  if (m.writeRedirect) put(body, m.writeRedirect, m.redirectUrl);
  return body;
}
export function customPspLink(m: CustomPsp, response: unknown) {
  const value = take(response, m.link);
  const url = new URL(value);
  check(
    url.href === value &&
      url.origin === m.checkoutOrigin &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname !== "/",
    "link",
  );
  return value;
}
export function customPspMerchant(m: CustomPsp, response: unknown, reference: string) {
  check(
    referencePattern.test(reference) && take(response, m.readReference) === reference,
    "reference",
  );
  const merchant = take(response, m.readMerchant);
  check(
    /^[A-Za-z0-9_-]{1,128}$/.test(merchant) && take(response, m.readCurrency) === m.currency,
    "merchant",
  );
  return merchant;
}
/** Reads a declared account identifier; "" when the reply does not carry one. */
export function customPspAccountId(response: unknown, accountIdPath: string | undefined) {
  if (!accountIdPath) return "";
  let current = response;
  for (const part of accountIdPath.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, part))
      return "";
    current = (current as Record<string, unknown>)[part];
  }
  const value =
    typeof current === "string" || (typeof current === "number" && Number.isSafeInteger(current))
      ? String(current).trim()
      : "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : "";
}
export const CUSTOM_PSP_FINGERPRINT = /^fp_[a-f0-9]{32}$/;
export function customPspPayment(
  m: CustomPsp,
  response: unknown,
  reference: string,
  merchantId: string,
) {
  check(customPspMerchant(m, response, reference) === merchantId, "merchant");
  const state = take(response, m.readStatus);
  const status =
    state === m.paid
      ? "settled"
      : state === m.pending
        ? "pending"
        : state === m.failed
          ? "failed"
          : null;
  check(status, "status");
  const value = take(response, m.readAmount);
  check(/^\d{1,15}(\.\d{1,6})?$/.test(value), "amount");
  const amount =
    m.unit === "major"
      ? payswapToMinorUnits({ value, currency: m.currency })
      : { ok: true as const, value };
  check(amount.ok && /^[1-9][0-9]{0,14}$/.test(amount.value), "amount");
  return { reference, status, amountMinor: amount.value, currency: m.currency };
}

export function previewCustomPsp(m: CustomPsp) {
  const reference = "PS-test-100";
  const request = customPspCheckout(m, {
    reference,
    currency: m.currency,
    amountMinor: "5000",
    email: "payer@example.com",
  });
  const result: Record<string, unknown> = Object.create(null);
  const amount = payswapFromMinorUnits("5000", m.currency);
  check(amount.ok, "currency");
  put(result, m.readMerchant, "test-shop");
  put(result, m.readReference, reference);
  put(result, m.readCurrency, m.currency);
  put(result, m.readAmount, m.unit === "major" ? amount.value : 5000);
  put(result, m.readStatus, m.paid);
  return {
    post: m.apiOrigin + m.checkoutPath,
    request,
    get: m.apiOrigin + customPspLookupPath(m, reference),
    response: result,
    payment: customPspPayment(m, result, reference, "test-shop"),
  };
}
