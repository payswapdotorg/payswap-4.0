/**
 * PaySwap P8 — Address-ownership challenge verifier & merchant identity binding check
 * (Addendum §13.2).
 *
 * A verified challenge produces a P4 wave 5 `PayswapWalletAddressControlEvidence` record
 * proving control of an address for the challenge window ONLY. Zero spending permission,
 * zero key material, replay-resistant and expiry-bound.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  formatPayswapChainOwnershipChallengeMessage,
  normalizePayswapEvmAddress,
  payswapCanonicalChainIdSchema,
  payswapWalletAddressControlEvidenceSchema,
  type PayswapChainOwnershipChallenge,
  type PayswapWalletAddressControlEvidence,
} from "@zcode/shared/payswap";

export type PayswapChainSignatureVerifier = (input: {
  readonly address: string;
  readonly chainId: string;
  readonly message: string;
  readonly signature: string;
}) => boolean | Promise<boolean>;

export interface PayswapChainMerchantIdentity {
  readonly chainId: string;
  readonly address: string;
}

export type PayswapChainOwnershipVerifyRefusalCode =
  | "invalid_address"
  | "invalid_chain_id"
  | "challenge_expired"
  | "challenge_not_yet_valid"
  | "challenge_replayed"
  | "challenge_context_mismatch"
  | "signature_invalid";

export type PayswapChainOwnershipVerifyResult =
  | {
      readonly kind: "verified";
      readonly evidence: PayswapWalletAddressControlEvidence;
      readonly identity: PayswapChainMerchantIdentity;
    }
  | {
      readonly kind: "refused";
      readonly code: PayswapChainOwnershipVerifyRefusalCode;
      readonly message: string;
    };

export function createPayswapChainOwnershipChallenge(input: {
  readonly address: string;
  readonly chainId: string;
  readonly domain: string;
  readonly origin: string;
  readonly audience: string;
  readonly nowMs: number;
  readonly ttlMs?: number;
  readonly challengeId?: string;
  readonly nonce?: string;
}): { readonly challenge: PayswapChainOwnershipChallenge; readonly message: string } | null {
  const normalizedAddress = normalizePayswapEvmAddress(input.address);
  if (normalizedAddress === null) return null;
  if (!payswapCanonicalChainIdSchema.safeParse(input.chainId).success) return null;
  if (!input.domain || !input.origin || !input.audience) return null;
  const ttlMs = input.ttlMs ?? 5 * 60_000;
  if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 3_600_000) return null;

  const challenge: PayswapChainOwnershipChallenge = Object.freeze({
    challengeId: input.challengeId ?? `chal-${randomUUID()}`,
    address: normalizedAddress,
    chainId: input.chainId,
    domain: input.domain,
    origin: input.origin,
    audience: input.audience,
    nonce: input.nonce ?? randomBytes(16).toString("hex"),
    issuedAt: new Date(input.nowMs).toISOString(),
    expiresAt: new Date(input.nowMs + ttlMs).toISOString(),
  });
  return {
    challenge,
    message: formatPayswapChainOwnershipChallengeMessage(challenge),
  };
}

export async function verifyPayswapChainOwnershipChallenge(input: {
  readonly challenge: PayswapChainOwnershipChallenge;
  readonly signature: string;
  readonly expectedAddress: string;
  readonly expectedChainId: string;
  readonly expectedDomain: string;
  readonly expectedOrigin: string;
  readonly expectedAudience: string;
  readonly nowMs: number;
  readonly consumedChallengeIds: Set<string>;
  readonly verifySignature: PayswapChainSignatureVerifier;
  readonly freshnessBoundMs?: number;
  readonly evidenceRef?: string;
}): Promise<PayswapChainOwnershipVerifyResult> {
  const { challenge } = input;
  const expectedAddr = normalizePayswapEvmAddress(input.expectedAddress);
  const challengeAddr = normalizePayswapEvmAddress(challenge.address);
  if (expectedAddr === null || challengeAddr === null) {
    return { kind: "refused", code: "invalid_address", message: "address must be a valid 20-byte EVM hex address" };
  }
  if (
    !payswapCanonicalChainIdSchema.safeParse(input.expectedChainId).success ||
    !payswapCanonicalChainIdSchema.safeParse(challenge.chainId).success
  ) {
    return { kind: "refused", code: "invalid_chain_id", message: "chainId must be a canonical CAIP-2 identifier" };
  }

  if (
    challengeAddr !== expectedAddr ||
    challenge.chainId !== input.expectedChainId ||
    challenge.domain !== input.expectedDomain ||
    challenge.origin !== input.expectedOrigin ||
    challenge.audience !== input.expectedAudience
  ) {
    return {
      kind: "refused",
      code: "challenge_context_mismatch",
      message: "challenge address, chainId, domain, origin, or audience does not match host expectations",
    };
  }

  const issuedMs = Date.parse(challenge.issuedAt);
  const expiresMs = Date.parse(challenge.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return { kind: "refused", code: "challenge_expired", message: "challenge timestamps are invalid" };
  }
  if (input.nowMs < issuedMs) {
    return { kind: "refused", code: "challenge_not_yet_valid", message: "challenge issuedAt is in the future" };
  }
  if (input.nowMs > expiresMs) {
    return { kind: "refused", code: "challenge_expired", message: "challenge has expired" };
  }
  if (input.consumedChallengeIds.has(challenge.challengeId)) {
    return { kind: "refused", code: "challenge_replayed", message: "challenge has already been consumed" };
  }

  const message = formatPayswapChainOwnershipChallengeMessage(challenge);
  const sigValid = Boolean(
    await input.verifySignature({
      address: challengeAddr,
      chainId: challenge.chainId,
      message,
      signature: input.signature,
    }),
  );
  if (!sigValid) {
    return { kind: "refused", code: "signature_invalid", message: "challenge signature failed verification" };
  }

  // Consume single-use challenge before returning verified evidence.
  input.consumedChallengeIds.add(challenge.challengeId);

  const verifiedAt = new Date(input.nowMs).toISOString();
  const evidence = payswapWalletAddressControlEvidenceSchema.parse({
    kind: "wallet-address-control",
    wallet: {
      address: challengeAddr,
      chainId: challenge.chainId,
    },
    proof: {
      evidenceRef: input.evidenceRef ?? `evd-${challenge.challengeId}`,
      source: "address-proof-of-control",
      verifiedAt,
      challengeId: challenge.challengeId,
    },
    freshnessBoundMs: input.freshnessBoundMs ?? 3_600_000,
  });

  return {
    kind: "verified",
    evidence,
    identity: Object.freeze({ chainId: challenge.chainId, address: challengeAddr }),
  };
}

export type PayswapChainMerchantBindingResult =
  | { readonly kind: "matched" }
  | { readonly kind: "refused"; readonly code: "merchant_identity_mismatch"; readonly message: string };

/**
 * Blocks payment access before any money moves if the verified merchant address or chain
 * no longer matches the identity recorded when the connection was linked.
 */
export function verifyPayswapChainMerchantBinding(input: {
  readonly recorded: PayswapChainMerchantIdentity;
  readonly verified: PayswapChainMerchantIdentity;
}): PayswapChainMerchantBindingResult {
  const recAddr = normalizePayswapEvmAddress(input.recorded.address);
  const verAddr = normalizePayswapEvmAddress(input.verified.address);
  if (
    recAddr === null ||
    verAddr === null ||
    recAddr !== verAddr ||
    input.recorded.chainId !== input.verified.chainId
  ) {
    return {
      kind: "refused",
      code: "merchant_identity_mismatch",
      message: "connected merchant chain address does not match the recorded connection identity",
    };
  }
  return { kind: "matched" };
}
