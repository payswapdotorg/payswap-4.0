/**
 * PaySwap P8 — Privy RFC 8785 JSON canonicalization & ECDSA P-256 request signer.
 *
 * Implements Privy's direct authorization-signature specification using Node's
 * built-in `node:crypto` (zero external dependencies).
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { extractPrivyAuthKeyBase64 } from "@zcode/shared/payswap";

/**
 * RFC 8785 (JCS) deterministic JSON canonicalization for Privy authorization signatures.
 * Object keys are sorted by UTF-16 code units; undefined properties are omitted.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return (
      "[" +
      value
        .map((item) => (item === undefined ? "null" : canonicalizeJson(item)))
        .join(",") +
      "]"
    );
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => JSON.stringify(k) + ":" + canonicalizeJson(obj[k]));
  return "{" + entries.join(",") + "}";
}

/**
 * Parses and validates a Privy P-256 authorization private key (wallet-auth:<b64>,
 * bare base64 PKCS#8, or PEM). Verifies it is an EC P-256 (prime256v1) key and can
 * sign + verify a test payload.
 */
export function parsePrivyP256PrivateKey(raw: string): KeyObject {
  const b64 = extractPrivyAuthKeyBase64(raw);
  if (!b64) {
    throw new Error("Invalid P-256 authorization private key format.");
  }
  const pem = `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)?.join("\n") ?? b64}\n-----END PRIVATE KEY-----`;
  let keyObj: KeyObject;
  try {
    keyObj = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw new Error("Authorization private key could not be parsed as a PKCS#8 private key.");
  }
  if (keyObj.asymmetricKeyType !== "ec") {
    throw new Error("Authorization private key must be an elliptic-curve (P-256) key.");
  }
  const details = keyObj.asymmetricKeyDetails;
  if (details?.namedCurve !== "prime256v1") {
    throw new Error(
      `Authorization private key must use the P-256 (prime256v1) curve (got ${details?.namedCurve ?? "unknown"}).`,
    );
  }
  const probe = Buffer.from("payswap-privy-p256-self-test");
  const sig = cryptoSign("sha256", probe, keyObj);
  const pub = createPublicKey(keyObj);
  if (!cryptoVerify("sha256", probe, pub, sig)) {
    throw new Error("Authorization private key failed P-256 signature self-test.");
  }
  return keyObj;
}

export interface PrivyAuthorizationSignInput {
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE";
  readonly url: string;
  readonly body: unknown;
  readonly appId: string;
  readonly privateKey: KeyObject;
  readonly idempotencyKey?: string;
  readonly requestExpiryMs?: number;
}

/**
 * Computes the `privy-authorization-signature` header per Privy's direct-signing spec.
 */
export function signPrivyRequest(input: PrivyAuthorizationSignInput): {
  readonly signature: string;
  readonly canonicalPayload: string;
  readonly requestExpiry?: string;
} {
  const normalizedUrl = input.url.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "privy-app-id": input.appId,
  };
  if (input.idempotencyKey) {
    headers["privy-idempotency-key"] = input.idempotencyKey;
  }
  const requestExpiry =
    input.requestExpiryMs !== undefined ? String(Math.floor(input.requestExpiryMs)) : undefined;
  if (requestExpiry) {
    headers["privy-request-expiry"] = requestExpiry;
  }

  const payload = {
    version: 1,
    method: input.method,
    url: normalizedUrl,
    body: input.body,
    headers,
  };
  const canonicalPayload = canonicalizeJson(payload);
  const signature = cryptoSign(
    "sha256",
    Buffer.from(canonicalPayload, "utf8"),
    input.privateKey,
  ).toString("base64");
  return { signature, canonicalPayload, requestExpiry };
}
