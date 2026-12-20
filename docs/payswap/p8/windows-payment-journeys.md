# New Task payment journeys on Windows

> **First build.** Use the [first Windows MVP decision](../p0/10-roadmap.md#first-windows-mvp) and the [blocker procedure](00-takeover.md#when-progress-stops). Choose one eligible path. Prove the shared safeguards and that path through payment, reconciliation and restart. Refunds, payouts, additional providers and combined scenarios below guide full P8 work after delivery.

Procedures for [the P8 decision](../p0/10-roadmap.md#p8--unified-psp-operations-workspace-and-money-movement-control-surface). See [takeover](00-takeover.md) for setup and evidence, [provider matrix](provider-matrix.md) for endpoint constraints and [examples](../customer-journeys.md) for customer roles. This file translates the 18 December 2026 Stripe investigation and provider research into reproducible engineering tasks.

## One durable verdict

**First regression.** Approve 2,500 USD minor units. Supply an authenticated-looking payment of 2,400 USD minor units for the expected Session through a controlled engineering fixture. At [the reviewed snapshot](https://github.com/payswapdotorg/payswap-4.0/commit/00749d3269c739ee33780755e354446afd64fddf) an isolated replay returned operator review initially, then settled on status and same-key replay. Recovery without a saved verdict could report settled while the ledger still said submitted. The research used extracted production functions with synthetic inputs. Reproduce on the selected branch and keep the failing test before changing the implementation.

| Input variant | Response, status, duplicate request, restart and evidence export |
|---|---|
| Matching paid Session, paid amount, test mode, account, metadata and verified capture | One paid receipt and no repeat submission. Bank settlement remains a separate fact. |
| USD 24 against USD 25, or EUR against USD | Retain observed values and contradiction. No paid receipt or automatic write. |
| Wrong Session ID, wrong object type, account, operation or explicit live mode | Reject identity mismatch and preserve the investigation trail. Never relabel the result as belonging to this payment. |
| Missing mode, missing identity, absent or ambiguous verdict, broken ledger or lost reply | Keep unresolved or under review. Only validated recovery may advance it. |
| Open, expired unpaid, complete but unpaid, asynchronous or late event | Await payment, expire or keep processing as appropriate. No fulfilment without current verified payment evidence. |

Use the existing reconciler and append-only ledger. Give `contradiction_needs_operator` precedence over raw provider success. All readers must use the same reconciled meaning. A new observation cannot erase a conflict by replay. Only an authorised resolution with evidence may clear it. Recovery may append a newly verified verdict but must not invent one from a submitted leg. On any append failure retain reservations, expose a recovery requirement and prevent resubmission.

### Preview 2 regression contract

The durable ledger owns the result. Join a verdict to its actual read-back by sequence and operation key. A recorded contradiction wins over later retries. An orphaned read-back cannot prove payment. Only an open checkout permits open/copy. Apply the same rules to the card, execution status, recovery and duplicate request. The append-only history preserves the original provider observation.

Use the window-specific host bridge for approval and the initiating principal and workspace for the checkout action. Closing or navigating the window invalidates its authority. Never redirect an orphaned card. Reloading the renderer revokes its previous approvals. After the trusted session syncs again, a fresh approval must work even when the host process survives the reload. After restart recover only for a uniquely identifiable owner. The desktop checks the requesting main frame, current consent, durable action and payment state on every list, open and copy.

For Checkout, require matching Session, PaymentIntent and Charge IDs and object kinds, explicit mode on each, operation metadata, consistent currency, amount received, amount captured and reverse link. Missing identity or a broken chain keeps the request unresolved. No automatic retry.

### Preview 2 follow-up checks

- Pin the sandbox return to the public, immutable [payer instructions](../checkout-return.md). No Session ID, query, fragment, app launch or payment claim. Verify signed-out HTTPS access on the payer device. This preview page is for test mode only.
- Derive the approval from the registered test merchant and approved collection. Show the masked merchant, incoming total, capture, payer action and approval deadline. Scope zero to the PaySwap fee on the supported no-fee path. Keep Stripe processing costs unknown. Recheck those terms before dispatch.
- For automatic Stripe collection require the original Checkout Session. Reject a substituted PaymentIntent even if it succeeded. Check all four top-level Session fields against the durable plan on pending and paid reads. Missing, empty, changed, or unverified evidence cannot unlock a receipt. A status or repeat submission must never create another Session.
- Compare the original Session with the original plan privately, using retained request history for historical claims. Never patch the object. An automated reproduction or a later GET cannot prove what Stripe returned earlier. Keep installation, two-window isolation and the independent payment separate in the evidence.

### Code map

Paths are relative to the repository root on the research head. Confirm them after fetching. Extend existing owners.

| Symptom | Inspect and change |
|---|---|
| Divergent answers | `packages/services/src/payswap/execution/readBack.ts` plus `packages/desktop/src/main/payswap/{writeFaceOutcomeHelpers,accountRuntimeWiring,writeExecutionFace}.ts`. Project the persisted decision, including status, raw observation and verdict in their separate roles. |
| Incorrect approval target or unavailable secret | `packages/desktop/src/main/index.ts` production composition, `payswap/authorizationRequestFace.ts` under the same directory and `apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs`. |
| Wrong direction, sender or eligibility | `packages/services/src/payswap/intent/directOperationDecision.ts`, the intent compiler and `packages/services/src/payswap/runtime.ts`. Use current account evidence for the specific action. |
| Missing continuation | `apps/zcode-cli/packages/payswap-plugin/src/{contract,server}.ts`, registered broker operation and desktop write face. Keep `payswap_submit_provider_write` as the single money-affecting tool. |
| Wrong object or refund target | `packages/services/src/payswap/providers/stripe/{writeOperations,stripeReadBackFaces}.ts`, typed shared reference schemas and the refund resolution, pagination, accounting and reservation suites. |
| Other PSPs missing in the desktop | Inspect the same desktop registration, beneficiary resolver, credential broker, `packages/shared/src/payswap/{operation-ids,operation-contract,provider-auth-specs,customer-next-action}.ts` and the respective `providers/<id>/writeOperations.ts`. |

## Approval and recovery across all providers

```mermaid
sequenceDiagram
    participant U as New Task
    participant H as Trusted host
    participant L as P7 and ledger
    participant P as PSP via custodian
    U->>H: Request and scoped account
    H->>H: Resolve principal, evidence, decision and terms
    H->>U: Card in initiating trusted window
    alt Denied, stale or unbound
        H-->>U: Refuse before dispatch
    else Human approves exact terms
        U->>H: Decision for scoped proposal
        H->>L: Revalidate and persist approved plan
        L->>P: Submit once under reservation
        P-->>L: Reference or uncertainty
        L->>L: Persist outcome before UI delivery
        L-->>U: Scoped action or pending state
    end
    Note over U,P: Payer may finish with PSP while desktop is closed
    U->>H: Reopen or refresh
    H->>L: Resume owned attempt
    L->>P: Authenticated read-back
    P-->>L: Current object and associated evidence
    L->>L: Verify identity, append and reconcile
    L-->>U: Receipt, pending or review
```

1. Bind the authenticated principal, workspace identity, remote session where applicable, initiating session and live trusted main frame. Two windows A and B (7 and 9) must never receive each other's cards. Reopen B as 12, reverse order and focus, navigate, close, try two sessions in one workspace and try an unowned session. Refuse missing or ambiguous ownership before a challenge with `card_target_unresolved`. Invalidate stale bindings. Test the production resolver, not just an injected mapping.
2. Resolve the exact connection and credential revision, capabilities, country, currency, purpose, channel, fees and limits before rendering. Ask if several accounts match. Display direction from the account owner's perspective. Unknown fees remain unknown. Refuse if a required cap cannot be verified. A direct collection needs no fabricated recipient or competing send opportunity.
3. The trusted host continues the approved proposal. Resolve its stored decision, route and leg, canonical amount, account, beneficiary or original object, fee, mode, revision, expiry and operation key. Recheck at dispatch. Keep intent and approved tuple digests distinct. No grant, identity or guessed ID may come from chat. Use the existing P7 bridge and approved command. A leg alone loses destination, object reference and capture method. Never reconstruct them by guessing.
4. A duplicate, revoked grant, altered amount, destination, expiry, fee, account, route or mode must leave the provider untouched. Test a slow decision beyond the observed 15 s inner approval and 30 s bridge timeouts, and a delayed write reply beyond the outer wait. The inner write can run for 300 s on the reviewed build. Clear a stuck busy state by checking durable state. Extending a timeout does not establish the result.
5. Persist intent, owner, operation, plan and reservation in the existing durable system before dispatch. Preserve provider identity before delivering any action. Unknown outcomes lock retries and method switching. Recover by authenticated lookup even after the original in-memory intent, proposal and grant disappear. A new idempotency key means a new attempt. A key alone never proves non-execution.
6. Use the installed Windows custodian for typed requests. No legacy fallback or raw-secret return. Restrict host, method, validated path segments, query and body fields per operation. Separate test and live credentials even on a shared API origin. Never expose payment URLs to the agent. Give it an opaque action handle. Revoke access to rendered data and outstanding actions on opt-out.

## Stripe · ST01–ST08

> Create a $25 payment request using my Stripe account.

- Start with one USD-default test merchant. Inspect masked health, available balance and recent payments. Compile `collections.create` explicitly. The default read resolution cannot create a request. The card must show **Receive USD 25.00**, test merchant, single-use hosted checkout, automatic capture, fees or limits, expiry and next payer action.
- Choose a single merchant context. A merchant key uses its own account. Connect direct charges require the same verified `Stripe-Account` throughout create, retrieve, verify and refund. Reject a cross-account association at every step.
- Authorise one `POST /v1/checkout/sessions`, payment mode, one card line, quantity 1, currency USD, unit amount 2500, automatic capture, non-secret operation correlation and approved HTTPS return page. Keep the manual PaymentIntent route separate. The returned open `cs_` is a request. Do not require a PaymentIntent at creation.
- Persist the reference before calling any optional action sink. Interrupt delivery immediately after acceptance. Reopen and recover the same active Session via `GET /v1/checkout/sessions/{id}`. Show **Awaiting payment**, expiry, **Open checkout** and **Copy payment link** on trusted UI after validating the HTTPS host. If the response was lost before persistence, use saved attempt identity and authenticated evidence or keep under review. Never open a replacement while the old one might complete.
- Close the merchant desktop. Pay this exact Session using Stripe test data on a second device with no PaySwap client. Verify a neutral return page works even if the buyer never returns. On startup and explicit refresh retrieve the Session, check exact type, ID, test flag, account, operation metadata, paid status, amount and currency. Expand or fetch the linked `pi_` at `GET /v1/payment_intents/{id}`, then its `latest_charge` at `GET /v1/charges/{id}`. Verify the reverse link, successful capture, amount and merchant. Persist the typed relationship. Show one paid receipt after restart.
- Fix `payswap-stripe-write-live-conformance.test.ts` where the automatic flow expects a `pi_` and moves on to a different manual payment. Keep manual coverage distinct. The direct-decision harness also bypassed the actual button and read grants by hand. Neither approach proves this journey.

**Full P8 follow-up after the first build**

> Refund $5 of the $25 Stripe payment I just received.

Resolve an owned paid receipt. If ambiguous, show masked candidates and ask which one. The reversal returns through the original payment method. Never ask for an unrelated recipient or serialize a Session as a PaymentIntent. Read the verified charge and **every page** of `GET /v1/refunds?charge={id}`. Correlate pending reservations to avoid counting one twice. Display the original charge, explicit partial amount 500 minor units and capacity. Refuse a missing amount, changed target or concurrent over-refund.

Require a fresh approval, reserve against the charge and recheck capacity under the existing lock. Submit one `POST /v1/refunds` against the verified charge and retrieve `GET /v1/refunds/{id}`. Verify `re_`, charge, currency, amount, status and account. Pending or action-required remains open. Refresh capacity after failure or cancellation. A clean success leaves **USD 20.00 refundable**. Test full-refund replay at zero remaining, two same-value receipts, racing partial refunds and failure between provider acceptance and local display. Recover the existing result before considering a new request.

## PayPal · PP01–PP10

> Request USD 40 for order 317 using my PayPal sandbox business.

Use separate sandbox buyer and seller identities. Verify seller ID, scopes, reporting/balance and transaction access. Read the selected business and its activity. Keep OAuth credentials and tokens in custody. Use the sandbox host only. Map `collections.create` to `POST /v2/checkout/orders` with intent CAPTURE and a stable PayPal-Request-Id. Open only the authenticated provider approval link through the trusted action surface. Handle buyer cancellation, expiry and approval without calling any of them paid.

> Capture the approved USD 40 for order 317.

Retrieve `GET /v2/checkout/orders/{id}`. Verify order, payee, currency, approved amount and state. Require exact seller approval. In this adapter `collections.confirm` maps to `POST /v2/checkout/orders/{id}/capture`. Never use the deferred AUTHORIZE flow for this case. Retrieve the actual capture at `GET /v2/payments/captures/{id}`, verify its order relationship and completed amount. If pending or timed out, query both objects and retain the hold.

**Full P8 follow-up after the first build**

> Refund USD 8 of shipping from that capture.

Approve separately, check remaining capacity and call `POST /v2/payments/captures/{capture_id}/refund`. Verify the original capture and `GET /v2/payments/refunds/{id}` before showing **USD 32 refundable**. Test mismatched order or payer, stale links, lost capture reply, duplicate refund and late reporting. Each distinct POST gets its own stable supported key.

## Paystack · PS01–PS09 and PS16–PS18

> Collect GHS 500 for booking AC-42 through Paystack.

Verify the business, allowed currency, balance, activity, channel and operation entitlement. Require trusted payer email and a unique stable transaction reference. The reviewed runtime returned no Paystack write capability evidence. Define a reviewed operation-specific evidence source and expiry, with refusal on unknowns. Never infer access from possession of a secret. The earlier starter business refused transfers. Use an eligible test business for the positive case.

Map `collections.create` to `POST /transaction/initialize` with 50000 minor units. Open the protected `authorization_url` and let the payer complete a supported test method. The payer authenticates privately. No server-side confirm operation. Retrieve `GET /transaction/verify/{reference}`. Match verified business context, test environment, reference, transaction ID, currency, amount and successful payment state. Treat unpaid or abandoned checkout as unresolved until verified. A screenshot, redirect or duplicate reference cannot establish payment.

**Full P8 follow-up after the first build**

> Return GHS 100 against that booking.

Approve 10000 minor units against the verified original transaction via `POST /refund`. Fetch `GET /refund/{id}`. Pending, processing and needs-attention stay open. Verify processed amount, reference and target before showing **GHS 400 refundable**. No documented refund idempotency parameter means no blind retry. Search by transaction and reconcile or escalate if identity is uncertain.

## Outbound and combined proof

Use an eligible test business with available balance and verified receiver. For Paystack, verify the wallet operator or bank and beneficiary, invoice, GHS amount and limits, then approve `transfers.create` for `POST /transfer` with known recipient code and stable reference. Handle OTP only in trusted provider UI. Reconcile `GET /transfer/verify/{reference}` including pending, failed, reversed and lost replies. A simulated success proves only sandbox behaviour. If access is unavailable, test an eligible PayPal Payouts sandbox via `POST /v1/payments/payouts` with a stable batch ID and verify each item. Block ineligible paths with the reason. Never resend a batch because one item is unknown.

Exercise [MX01–MX10](../customer-journeys.md#cross-provider) with route and consent requirements from the roadmap. Separate provider acceptance, paid receipt, remaining refundable amount, funds available and bank settlement. Compare a direct request with a composed route and participant commitment. Simulate a failed second leg, verify earlier evidence, display recourse and require new authority for any compensation. Revoke the connection and workspace opt-in during a request. Preserve safe ordinary ZCode chat.

## Sources and evidence

For desktop recovery use startup and explicit authenticated refresh. Unattended event processing needs a reachable reviewed service, authenticated raw events, duplicate and ordering tests, and current read-back. Redirects and event payloads alone never close a receipt. Each run uses the [checkpoint fields](00-takeover.md#leave-a-checkpoint-another-machine-can-use).

Research reviewed 18 December 2026. Revalidate permissions, endpoint versions and retention against the actual test product. See [provider facts](../provider-facts/README.md) and these primary references.

[Stripe countries](https://stripe.com/global) · [Ghana channels](https://paystack.com/docs/v2/gh/payments/channels) · [PayPal markets](https://www.paypal.com/us/webapps/mpp/country-worldwide) · [Payout countries](https://developer.paypal.com/payouts/supported-features/) · [Checkout](https://docs.stripe.com/api/checkout/sessions) · [Fulfilment](https://docs.stripe.com/checkout/fulfillment.md?ui=full-page) · [Stripe refunds](https://docs.stripe.com/refunds) · [Orders](https://developer.paypal.com/api/rest/integration/orders-api) · [Capture & refund](https://developer.paypal.com/docs/api/payments/v2/) · [Verification](https://paystack.com/docs/payments/verify-payments/) · [Paystack refunds](https://paystack.com/docs/payments/refunds/) · [Transfers](https://paystack.com/docs/transfers/single-transfers/)
