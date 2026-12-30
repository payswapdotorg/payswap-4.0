import type { PayswapCardPresentation, PayswapConnectionStatusProjection } from "@zcode/shared/payswap";

/**
 * The card in the merchant's own terms (shared CONTRACT, "The card names what is approved").
 * Every value here is the host's: the provider's name is its identifier made readable, the
 * account's name is the one on its connection record, and the environment is how the
 * provider is reached — the catalogue's mark for an installed release, the mode otherwise.
 * Nothing a tool or a model said supplies any of it.
 */
export function payswapProviderLabel(providerId: string): string {
  const name = providerId.includes(".") ? providerId.slice(providerId.lastIndexOf(".") + 1) : providerId;
  const words = name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length > 0 ? words.join(" ") : providerId;
}

export async function presentPayswapCard(
  input: { connectionId: string; providerId: string; mode: "test" | "live"; purpose: string },
  deps: {
    accounts: () => Promise<readonly PayswapConnectionStatusProjection[]>;
    environmentOf: (providerId: string, mode: "test" | "live") => PayswapCardPresentation["environment"];
  },
): Promise<PayswapCardPresentation | null> {
  const account = (await deps.accounts()).find((row) => row.connectionId === input.connectionId);
  if (!account) return null;
  return {
    provider: payswapProviderLabel(input.providerId),
    account: account.displayName,
    purpose: input.purpose,
    environment: deps.environmentOf(input.providerId, input.mode),
  };
}
