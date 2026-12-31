import type { PayswapConnectionRecord } from "@zcode/shared/payswap";
import { PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID, PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID } from "./sandboxAdapterCatalogue.js";

// A namespaced connection owns consent. Only its pinned test account owns credentials.
// Only initial verification can name a built-in connection directly.
export function sandboxCredentialSource(
  records: readonly PayswapConnectionRecord[], connectionId: string,
  provider: "paypal" | "paystack", verifying: boolean,
): PayswapConnectionRecord | undefined {
  if (!connectionId) return;
  const one = (id: string) => {
    const hits = records.filter((r) => r.connectionId === id);
    return hits.length === 1 ? hits[0] : undefined;
  };
  const row = one(connectionId);
  if (!row || row.mode !== "test" || (row.status !== "connected" && !(verifying && row.status === "expired"))) return;
  const alias = provider === "paypal" ? PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID : PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID;
  const source = row.providerId === alias && row.sourceConnectionId
    ? one(row.sourceConnectionId)
    : verifying ? row : undefined;
  return source?.status === "connected" && source.mode === "test" && source.providerId === provider &&
    source.sourceConnectionId === undefined ? source : undefined;
}
