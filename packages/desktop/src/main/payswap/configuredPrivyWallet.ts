import { getAddress, isAddress } from "viem";
import type { PrivyCredentialStore } from "./privyCredentialStore.js";

/** The only sender a model-facing chain or protocol tool may use. */
export function walletNotConfiguredResponse(tool: string): {
  readonly ok: false;
  readonly tool: string;
  readonly code: "wallet_not_configured";
  readonly message: string;
} {
  return {
    ok: false,
    tool,
    code: "wallet_not_configured",
    message: "Privy wallet is not configured on this desktop. No sender is available.",
  };
}

export async function resolveConfiguredPrivyWallet(store: PrivyCredentialStore): Promise<string | null> {
  try {
    const status = await store.getStatus();
    if (
      !status.configured ||
      typeof status.walletAddress !== "string" ||
      !isAddress(status.walletAddress) ||
      /^0x0{40}$/i.test(status.walletAddress)
    ) {
      return null;
    }
    return getAddress(status.walletAddress);
  } catch {
    return null;
  }
}
