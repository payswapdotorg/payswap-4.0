/**
 * PaySwap P8 — Shared address proof-of-control challenge shapes & canonical message
 * formatting (Addendum §13.2).
 *
 * A verified challenge proves control of an address for the challenge window ONLY.
 * It carries zero spending permission, allowance, contract approval, or mandate.
 */

export interface PayswapChainOwnershipChallenge {
  readonly challengeId: string;
  readonly address: string;
  readonly chainId: string;
  readonly domain: string;
  readonly origin: string;
  readonly audience: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Normalize an EVM 20-byte hex address to lowercase, or null if malformed. */
export function normalizePayswapEvmAddress(address: string): string | null {
  if (typeof address !== "string" || !EVM_ADDRESS.test(address)) return null;
  return address.toLowerCase();
}

/**
 * Deterministic, human-readable challenge message bound to domain, address, chain,
 * origin, audience, nonce, challengeId, issuedAt, and expiresAt.
 */
export function formatPayswapChainOwnershipChallengeMessage(
  challenge: PayswapChainOwnershipChallenge,
): string {
  return [
    `${challenge.domain} requests proof of address control.`,
    "This signature proves address ownership only and grants no spending permission.",
    `Address: ${challenge.address}`,
    `Chain: ${challenge.chainId}`,
    `Origin: ${challenge.origin}`,
    `Audience: ${challenge.audience}`,
    `Challenge ID: ${challenge.challengeId}`,
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${challenge.issuedAt}`,
    `Expires At: ${challenge.expiresAt}`,
  ].join("\n");
}
