# P8 Offline Combined Payment-Routing Acceptance Matrix

> **Status note:** All automated offline checks below run with zero network, zero real keys, and zero checkout links. The actual **New Task** customer journeys through the installed Windows Preview remain **yellow / pending** until demonstrated live on the installed application after the model subscription renews.

## AC-CR-04 · Carry a collection comparison into checkout

An operator comparing hosted collections for GHS 500 can use a host-supplied estimate for each eligible connection. Compare maximum payer costs of GHS 505 and GHS 510. Exclude a GHS 494 delivery. The first eligible route must agree with the named connection before approval. A changed winner requires a fresh decision. The GHS 5 ceiling is a disclosure only. The provider request stays at GHS 500. The approval tuple, execution plan and recovered receipt must agree on the same leg and account. Withdrawing eligibility or changing the approved quote before dispatch must cause zero writes to any provider.

The controlled source supplies estimates only. It cannot assert eligibility, supply a merchant credential or authorize a payment. An account comparison does not guarantee a specific payer funding method on a hosted page. Keep real fee sourcing and Windows New Task evidence open.

## Acceptance Criteria to Test Mapping

| ID | Acceptance criterion | Primary offline test(s) | Supporting existing test(s) | Offline status | Installed New Task status |
|---|---|---|---|---|---|
| **AC-CR-01** | Combined routing picks the right provider per currency/route (GHS 500 → Paystack, USD 40 → PayPal, USD 25 → Stripe) with deterministic fee comparison and zero silent fallback | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-01`) | `packages/desktop/test/payswap-p8-combined-route-demo.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-02a** | Stripe: USD 25 collected, refund USD 5 via custodian-marked transport, USD 20 remaining, over-refund refused, receipt & remaining balance persist across restart | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-02`) | `packages/desktop/test/payswap-p8-stripe-session-refund.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-02b** | Paystack: GHS 500 collect, verify, refund GHS 100, restart shows GHS 400; missing payer email refused with `payer_email_missing` / clarification and 0 HTTP calls | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-02`) | `packages/desktop/test/payswap-p8-sandbox-provider-transports.test.ts`, `packages/desktop/test/payswap-p8-paystack-adapter-journey.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-02c** | PayPal: USD 40 collect, buyer approval, separate capture, refund USD 8, restart shows USD 32; no false settlement before capture | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-02`) | `packages/desktop/test/payswap-p8-sandbox-provider-transports.test.ts`, `packages/desktop/test/payswap-p8-paypal-adapter-journey.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-02d** | Approval safety across all 3 providers: decline produces 0 refunds, approve-once produces exactly 1 refund, duplicate approval / replay produces 0 additional refunds | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-02`) | `packages/desktop/test/payswap-p8-sandbox-provider-transports.test.ts`, `packages/desktop/test/payswap-p8-stripe-session-refund.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-02e** | Simulated restart preserves installed signed adapters, receipts, cross-provider target isolation, and accurate remaining refundable balances (Stripe USD 20, Paystack GHS 400, PayPal USD 32) | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-02`) | `packages/desktop/test/payswap-p8-sandbox-provider-transports.test.ts`, `packages/desktop/test/payswap-p8-stripe-session-refund.test.ts` | Green (offline) | Yellow / pending |
| **AC-CR-03** | Merchant identity verified before payments; connected merchant change blocks payment access before card issuance or write HTTP calls on Stripe, Paystack, and PayPal | `packages/desktop/test/payswap-p8-combined-routing-acceptance.test.ts` (`AC-CR-03`) | `packages/desktop/test/payswap-p8-sandbox-provider-transports.test.ts`, `packages/desktop/test/payswap-p8-stripe-session-refund.test.ts` | Green (offline) | Yellow / pending |

## What Remains Live-Only

Offline tests verify wiring, durable state, restart reconstruction, approval/replay guards, merchant-identity pinning, and transport contracts against recorded HTTP shapes. The following can only be proven live:

1. **Installed Windows Preview New Task journeys** (Stripe USD 25 → USD 5 refund, Paystack GHS 500 → GHS 100 refund, PayPal USD 40 → buyer approval → capture → USD 8 refund, and combined routing) using the real model picker, real approval card clicks, and real app restarts.
2. **Live provider sandbox connectivity** against real Stripe Test, Paystack Test, and PayPal Sandbox endpoints (real OAuth2 token exchange, real hosted checkout / buyer approval pages, real webhook/read-back timing, and real merchant account IDs).
3. **Windows SYSTEM custodian service + DPAPI/credential vault** on a live Windows host with official production-signed adapter packages and a clean Windows install check.
