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

type SandboxReply = { status: number; body: string };
type MerchantEvidence = {
  kind: "verified";
  providerAccountId: string;
  currencies: string[];
};
type Unavailable = { kind: "unavailable"; detail: string };
type Verification = MerchantEvidence | Unavailable | { kind: "auth-failed" };

function unavailable(detail: string): Unavailable {
  return { kind: "unavailable", detail };
}

function object(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

// Reduce responses in memory. Never put a token, a balance, a ledger row or raw provider errors in a refusal.
async function readMerchant(
  provider: "paypal" | "paystack", get: (path: string) => Promise<SandboxReply>,
): Promise<Verification> {
  const paypal = provider === "paypal";
  const response = await get(paypal ? "/v1/reporting/balances" : "/balance");
  if (response.status === 401) return { kind: "auth-failed" };
  if (response.status !== 200) return unavailable(paypal
    ? "Allow PayPal sandbox balance reporting for this account, then reconnect."
    : "Paystack could not verify the test balance.");
  const body = object(JSON.parse(response.body));
  const rows = paypal ? body?.balances : body?.status === true ? body.data : null;
  if (!Array.isArray(rows) || !rows.length) return unavailable("No account currencies were returned.");
  const currencies = new Set<string>();
  for (const row of rows) {
    const code = object(row)?.currency;
    if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code)) return unavailable("Invalid balance currency.");
    currencies.add(code);
  }
  if (paypal) {
    const id = body?.account_id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9]{1,160}$/.test(id)) {
      return unavailable("PayPal did not confirm the sandbox seller.");
    }
    return { kind: "verified", providerAccountId: id, currencies: [...currencies].sort() };
  }

  const ledger = await get("/balance/ledger");
  if (ledger.status === 401) return { kind: "auth-failed" };
  if (ledger.status !== 200) return unavailable("Paystack test ledger access is required.");
  const history = object(JSON.parse(ledger.body));
  if (history?.status !== true || !Array.isArray(history.data) || !history.data.length) {
    return unavailable("Connect a Paystack test business with an existing test balance ledger entry.");
  }
  let business: number | undefined;
  for (const entry of history.data) {
    const row = object(entry);
    const id = row?.integration;
    if (row?.domain !== "test" || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 ||
        (business !== undefined && id !== business)) {
      return unavailable("Paystack did not confirm a single test business.");
    }
    business = id;
  }
  return { kind: "verified", providerAccountId: String(business), currencies: [...currencies].sort() };
}

export async function confirmSandboxMerchant(
  store: { readAll(): Promise<readonly PayswapConnectionRecord[]> },
  provider: "paypal" | "paystack",
  connectionId: string,
  credentialId: string,
  verifying: boolean,
  get: (path: string) => Promise<SandboxReply>,
): Promise<Verification> {
  try {
    const proof = await readMerchant(provider, get);
    if (proof.kind !== "verified") return proof;
    // A credential may have been withdrawn during the remote read. Recheck the same
    // connection before trusting that response. Only initial connect uses the source directly.
    const records = await store.readAll();
    const source = sandboxCredentialSource(records, connectionId, provider, verifying);
    if (!source || source.connectionId !== credentialId) return unavailable("Reconnect the selected test account.");
    if (credentialId !== connectionId) {
      const connection = records.find(row => row.connectionId === connectionId);
      if (connection?.verifiedSourceAccountId !== proof.providerAccountId) {
        return unavailable("This merchant could not be matched. Reconnect the test account and grant access again.");
      }
    }
    return proof;
  } catch {
    return unavailable("The payment provider could not confirm this merchant. Check test account access.");
  }
}
