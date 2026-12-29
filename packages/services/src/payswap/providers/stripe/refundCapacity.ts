/**
 * Stripe test checkout only. Resolve the provider charge from an owned receipt.
 * The caller never nominates a Charge, PaymentIntent, destination or credential.
 * All reads use the account runtime's existing transport and the same test slot.
 */
import type { ApiClient } from "@zcode/shared";
import {
  derivePayswapSecretKeyMode,
  PAYSWAP_STRIPE_AUTH_SPEC,
  payswapToMinorUnits,
  type PayswapProviderSubmission,
} from "@zcode/shared/payswap";
import { verifyCheckoutSessionChain } from "./stripeReadBackFaces.js";
import { createStripeTransactionEvidencePort } from "./transactionEvidence.js";

export interface StripeRefundReceipt {
  readonly plan: PayswapProviderSubmission;
  readonly session: string;
}

export interface StripeRefundCapacity {
  readonly charge: string;
  readonly refundable: string;
  readonly pending: boolean;
}

type Payload = Record<string, unknown>;

function object(value: unknown): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing evidence");
  return value as Payload;
}

export async function readStripeRefundCapacity(
  input: StripeRefundReceipt,
  secret: string,
  apiClient: ApiClient,
  apiBase: string,
): Promise<StripeRefundCapacity | null> {
  const { plan, session } = input;
  if (plan.provider !== "stripe" || plan.environment !== "sandbox" ||
      plan.operation !== "collections.create" || plan.captureMethod !== "automatic" ||
      !plan.amount || plan.amount.currency !== "USD" || !/^cs_test_[A-Za-z0-9_]+$/.test(session) ||
      !/^acct_[A-Za-z0-9]+$/.test(plan.providerAccountId) ||
      derivePayswapSecretKeyMode(secret, PAYSWAP_STRIPE_AUTH_SPEC) !== "test") return null;
  const minor = payswapToMinorUnits(plan.amount);
  if (!minor.ok) return null;
  const base = apiBase.replace(/\/+$/, "");
  async function get(path: string): Promise<Payload> {
    const response = await apiClient.request(base + path, {
      method: "GET", timeoutMs: 10_000, headers: { Authorization: "Bearer " + secret },
    });
    if (response.status !== 200) throw new Error("Provider evidence unavailable");
    return object(await response.json());
  }
  try {
    const merchant = await get("/v1/account");
    if (merchant.object !== "account" || merchant.id !== plan.providerAccountId) return null;
    const checkout = await get("/v1/checkout/sessions/" + session);
    if (String(checkout.amount_total) !== minor.value || checkout.currency !== "usd") return null;

    // Reuse the verified charge response for capacity, so a second charge fetch cannot
    // substitute the target between verification and refund accounting.
    const charges: Payload[] = [];
    const chain = await verifyCheckoutSessionChain(
      checkout, { canonicalKind: "collection", providerObjectId: session }, false,
      {
        approvedAmount: plan.amount, idempotency_key: plan.idempotencyKey,
        operation_id: plan.operationId, leg_id: plan.legId, authorization_id: plan.authorizationId,
      },
      async path => {
        const body = await get(path);
        if (path.startsWith("/v1/charges/")) charges.push(body);
        return { ok: true, body };
      },
    );
    const charge = charges[0];
    if (chain.kind !== "settled" || charges.length !== 1 || !charge ||
        typeof charge.id !== "string" || !/^ch_[A-Za-z0-9]+$/.test(charge.id)) return null;
    const chargeId = charge.id;
    let accounted = 0n;
    let pending = false;
    const scoped: ApiClient = {
      async request(url, init) {
        const path = String(url);
        if (init?.method !== "GET") throw new Error("Expected a provider read");
        if (path === base + "/v1/charges/" + chargeId) return Response.json(charge);
        const prefix = base + "/v1/refunds?charge=" + chargeId + "&limit=";
        if (!path.startsWith(prefix)) throw new Error("Unexpected refund read");
        const page = await get(path.slice(base.length));
        if (!Array.isArray(page.data)) throw new Error("Missing refund list");
        for (const raw of page.data) {
          const row = object(raw);
          if (row.object !== "refund" || row.charge !== chargeId || row.currency !== "usd" ||
              typeof row.id !== "string" || !/^re_[A-Za-z0-9]+$/.test(row.id) ||
              (row.livemode !== undefined && row.livemode !== false) ||
              typeof row.amount !== "number" || !Number.isSafeInteger(row.amount) || row.amount <= 0) {
            throw new Error("Refund does not belong to this charge");
          }
          if (row.status === "pending" || row.status === "requires_action") pending = true;
          if (row.status === "succeeded") accounted += BigInt(row.amount);
        }
        return Response.json(page);
      },
    };
    const result = await createStripeTransactionEvidencePort({ apiClient: scoped, apiBase: base })({
      providerId: "stripe", secretKind: "api-key", secret, mode: "test",
      canonicalKind: "charge", providerObjectId: chargeId,
    });
    if (result.kind !== "bound" || !result.transaction.owned ||
        !result.transaction.lifecyclePermitsRefund || result.transaction.currency !== "USD" ||
        result.transaction.providerObjectId !== chargeId || !result.transaction.remainingRefundable ||
        (!pending && String(charge.amount_refunded) !== String(accounted))) return null;
    return { charge: chargeId, refundable: result.transaction.remainingRefundable, pending };
  } catch {
    return null;
  }
}
