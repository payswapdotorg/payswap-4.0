/**
 * Signed release fixtures for the PaySwap P8.3 batteries.
 *
 * Real Ed25519 keys, a real policy document and real signatures over real bytes: nothing here
 * is a stub that says yes. Every fixture is synthetic: no real account, person or payment.
 */

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
  exportPublicKeyBase64,
} from "@zcode/shared/payswap";

export const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
export const bytesText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");
export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export const RELEASE_FIXTURE_PROVIDER_ID = "example-labs.example-pay";
export const RELEASE_FIXTURE_ISSUED_AT = "2026-12-27T12:00:00.000Z";
export const RELEASE_FIXTURE_EXPIRES_AT = "2027-03-27T12:00:00.000Z";
/** A moment at which the default policy is valid. */
export const RELEASE_FIXTURE_NOW = Date.parse("2027-01-15T12:00:00.000Z");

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

export function releaseFixtureDefinitionText(
  requestedOperations: unknown = [LOOKUP, COLLECTION],
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    schemaVersion: 1,
    publisher: "example-labs",
    providerId: RELEASE_FIXTURE_PROVIDER_ID,
    version: "1.0.0",
    requestedOperations,
    ...overrides,
  });
}

export interface PayswapReleaseFixture {
  /** The release authority's anchor: the only public key the host is to trust. */
  readonly anchor: { readonly keyId: string; publicKeyBase64: string };
  readonly releaseKey: KeyObject;
  readonly publisherKey: KeyObject;
  readonly impostorKey: KeyObject;
  readonly definition: Uint8Array;
  readonly binding: Uint8Array;
  /** The policy document as a plain object; digests follow `definition` and `binding` unless overridden. */
  readonly policyDocument: (overrides?: Record<string, unknown>) => Record<string, unknown>;
  readonly policyBytes: (overrides?: Record<string, unknown>) => Uint8Array;
  readonly bundle: (options?: {
    readonly policyOverrides?: Record<string, unknown>;
    readonly definition?: Uint8Array;
    readonly binding?: Uint8Array;
    /** Sign with a key that is not the anchored one. */
    readonly unanchored?: boolean;
  }) => Uint8Array;
}

const signWith = (key: KeyObject, bytes: Uint8Array): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(bytes), key));

export function createPayswapReleaseFixture(): PayswapReleaseFixture {
  const keyPair = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519");
  const impostor = generateKeyPairSync("ed25519");
  const definition = utf8(releaseFixtureDefinitionText());
  const binding = utf8('{"schemaVersion":1,"providerId":"example-labs.example-pay"}');

  const policyDocument = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schemaVersion: 1,
    decision: "approve",
    providerId: RELEASE_FIXTURE_PROVIDER_ID,
    publisher: "example-labs",
    version: "1.0.0",
    definitionDigest: sha256Hex(definition),
    bindingDigest: sha256Hex(binding),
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
    publisherKey: exportPublicKeyBase64(publisher.publicKey),
    revision: 1,
    issuedAt: RELEASE_FIXTURE_ISSUED_AT,
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    ...overrides,
  });

  return {
    anchor: { keyId: "payswap-release-test", publicKeyBase64: exportPublicKeyBase64(keyPair.publicKey) },
    releaseKey: keyPair.privateKey,
    publisherKey: publisher.privateKey,
    impostorKey: impostor.privateKey,
    definition,
    binding,
    policyDocument,
    policyBytes: (overrides) => utf8(JSON.stringify(policyDocument(overrides))),
    bundle: ({ policyOverrides, definition: innerDefinition = definition, binding: innerBinding = binding, unanchored = false } = {}) => {
      const policy = utf8(
        JSON.stringify(
          policyDocument({
            definitionDigest: sha256Hex(innerDefinition),
            bindingDigest: sha256Hex(innerBinding),
            ...policyOverrides,
          }),
        ),
      );
      return utf8(
        JSON.stringify({
          schemaVersion: 1,
          definition: base64(innerDefinition),
          binding: base64(innerBinding),
          publisherSignature: base64(signWith(publisher.privateKey, innerDefinition)),
          policy: base64(policy),
          release: {
            keyId: "payswap-release-test",
            signature: base64(signWith(unanchored ? impostor.privateKey : keyPair.privateKey, policy)),
          },
        }),
      );
    },
  };
}
