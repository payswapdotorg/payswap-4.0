# P8 — provider operation matrix (read/write MVP)

**Base revision:** `5a67add6314b3f8375e46d01620ea7dbfc3bec95` (PR #170 merge) · **Facts retrieved:**
2026-12-08 · **Owner:** TL

> **Status: P8 is `in_progress`.** No sandbox call has been made against any provider: there are
> no credentials in the build environment, so every provider response in the code path so far
> came from a fake transport. The matrix below is a support/constraint record, not a proof of
> working writes. Take-over state — what is proven, what is not, and the open owner decisions —
> is in `docs/payswap/p8/00-takeover.md` on branch `feat/p8-operation-contract` (PR #172).

This file is the P8 provider matrix the roadmap's P8 section requires before implementation can be
declared complete. It records, per provider and per write operation: the exact operation ID,
endpoint, permission/scope, eligibility and amount/currency/beneficiary/fee constraints, sandbox
availability, idempotency and retry behaviour, and the authoritative read-back evidence — plus a
status of `supported`, `conditional` (with the exact condition) or `unavailable` (with a typed
reason).

**This document records no acceptance and grants no progress credit.** P8 remains `in_progress`;
`execution_not_provisioned` remains the honest answer until the write path lands and is proven.
Every classification here is documentation-derived — **no provider sandbox call has been made**.
The sandbox is the acceptance truth; where observation contradicts this table, the table is wrong.

Per-fact evidence with quoted sentences and URLs: [`docs/payswap/provider-facts/`](../provider-facts/)
(`stripe-write.md`, `paypal-write.md`, `paystack-write.md`).

## 1. Operation IDs selected

Operation IDs extend the existing capability vocabulary
(`packages/services/src/payswap/capability/capabilityRegistry.ts`,
`PAYSWAP_CAPABILITY_OPERATION_VOCABULARY`) rather than introducing a second naming scheme. Reads
keep their existing spelling verbatim; writes are new members of the same `<resource>.<verb>` form.

| Operation | Kind | Subject | Settlement-capable |
|---|---|---|---|
| `collections.create` | initiation | `new_collection` | no — creates a provider object, no funds move |
| `collections.confirm` | authorization | `existing_object` | yes |
| `collections.capture` | capture | `existing_object` | yes |
| `refunds.create` | reversal | `existing_object` | yes |
| `transfers.create` | outbound | `outbound` + beneficiary | yes |
| `payouts.create` | outbound | `outbound` + beneficiary | yes |
| `collections.read`, `payment_objects.read`, `transfers.read`, `payouts.read`, `balances.read`, `customers.read`, `disputes.read` | read | `read_scope` | no |

The closed contract, its typed outcomes and its fail-closed pipeline are specified in
[`operation-contract-v2.md`](operation-contract-v2.md). `collections.confirm` and
`collections.capture` are kept distinct because only Stripe separates authorization from capture;
where a provider has no such split the operation is `unavailable`, not silently merged.

`collections.create` alone never satisfies the provider write floor: it moves no funds.

## 2. Credential source and custody boundary

Identical for the cohort; recorded once and referenced per provider.

| Aspect | Rule |
|---|---|
| Store | The existing PSP credential store, key `payswap:psp:<providerId>:<connectionId>:<secretKind>` |
| Custody | Windows DPAPI-backed secure storage; the secret is decrypted in the host process only |
| Who may read | The provider adapter, immediately before the HTTP call. Never the agent, the model, the plugin, the renderer, the evidence ledger or a log |
| Exposure | No secret in tool results, evidence payloads, error messages, screenshots or CI output |
| Rotation | Connection revoke deletes the secret first-class; a revoked connection can never produce a write |

## 3. Stripe

Restricted-key permissions are per resource with **None / Read / Write** granularity (`POST` =
write, and write implies read on that resource). A missing permission returns `403` naming the
permission to add. Connect adds a separate permission for accessing connected accounts. A key
unused for creating transfers/payouts for over 180 days can be limited.

| Operation | Status | Endpoint | Permission | Sandbox |
|---|---|---|---|---|
| `collections.create` | supported | `POST /v1/payment_intents` | PaymentIntents: Write | test mode (`sk_test_…`) |
| `collections.confirm` | supported | `POST /v1/payment_intents/{id}/confirm` | PaymentIntents: Write | test mode |
| `collections.capture` | conditional — intent must be `capture_method=manual` / status `requires_capture` | `POST /v1/payment_intents/{id}/capture` | PaymentIntents: Write | test mode |
| `refunds.create` | supported | `POST /v1/refunds` | Refunds: Write | test mode |
| `transfers.create` | conditional — Connect platform, connected account with `capabilities.transfers` active | `POST /v1/transfers` | Transfers: Write + connected-account access | test mode **plus** a connected test account |
| `payouts.create` | conditional — `payouts_enabled`, available balance covering the amount, payout schedule reached | `POST /v1/payouts` | Payouts: Write | test mode; requires available balance |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` | amount in minor units; currency supported by the connected account; `capture_method` decides whether confirmation will settle; no beneficiary; fee is provider pricing on the account, not disclosed per-intent at create | `Idempotency-Key` header; retained **at least 24 h**, then prunable and a reuse **executes a new request**; `409` while in flight; same key + different params errors | `GET /v1/payment_intents/{id}` → `status`, `amount_received` |
| `collections.confirm` | `automatic` → `succeeded` (settles); `manual` → `requires_capture` (**authorization only, not settlement**); uncaptured intents expire (7 days by default) | as above | `GET /v1/payment_intents/{id}`; charge `captured` / `amount_captured` |
| `collections.capture` | amount may be less than authorized (partial capture); `amount_received` is the settled figure | as above | `GET /v1/payment_intents/{id}` → `status=succeeded`, `amount_received` |
| `refunds.create` | partial refunds allowed; refund can sit `pending` when the platform's available balance cannot cover it — card refunds wait for balance, other methods fail | as above | `GET /v1/refunds/{id}` → `status`, `failure_reason` |
| `transfers.create` | `destination` = connected account; amount in minor units; currency must match the connected account's settlement currency; **the create response has no status field** | as above | `GET /v1/transfers/{id}` → `balance_transaction`, `reversed`, `amount_reversed`, `destination_payment` |
| `payouts.create` | amount ≤ available balance (else `Insufficient Funds`); minimum payout typically one base unit; created `pending` by design | as above | `GET /v1/payouts/{id}` → `status` (`pending`/`in_transit`/`paid`/`failed`/`canceled`), `arrival_date`, `failure_code` |

## 4. PayPal

Scopes below are taken from each endpoint's `security` block in the published schemas. Order
operations list two scopes, one of which names a limited-merchant JSSDK migration; the schema
states no condition, so both are recorded as listed.

| Operation | Status | Endpoint | Scope | Sandbox |
|---|---|---|---|---|
| `collections.create` | supported | `POST /v2/checkout/orders` | `https://uri.paypal.com/services/payments/payment` + `…/orders/deprecating-jssdk-migration-for-limited-merchants` | `api-m.sandbox.paypal.com`, sandbox business + personal accounts |
| `collections.confirm` | supported | `POST /v2/checkout/orders/{id}/capture` | same two scopes | sandbox |
| `collections.capture` | conditional — only for orders created with `intent=AUTHORIZE` | `POST /v2/payments/authorizations/{id}/capture` | `…/payments/payment` (authorization family) | sandbox |
| `refunds.create` | supported | `POST /v2/payments/captures/{capture_id}/refund` | `https://uri.paypal.com/services/payments/refund` | sandbox |
| `transfers.create` | **unavailable** — PayPal has no connected-account transfer concept; outbound money is Payouts. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `payouts.create` | conditional — verified business account with Payouts **activated**, supported country, sufficient/auto-funded balance | `POST /v1/payments/payouts` | `https://uri.paypal.com/payments/payouts` | sandbox; **`recipient_type=PHONE` is unsupported in sandbox** |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` | `intent=CAPTURE` or `AUTHORIZE`; amount/currency per order schema; no funds move; beneficiary not used | `PayPal-Request-Id` on **every** POST — omitting it makes PayPal **duplicate the request**; retention **NOT STATED** for Orders v2 | `GET /v2/checkout/orders/{id}` → order `status` **and** `purchase_units[].payments.captures[].status` (an order `COMPLETED` can mean authorized, captured or declined) |
| `collections.confirm` | capture may return `201` with details, `200` on replay, or `202` asynchronous; capture `PENDING` is first-class with `status_details.reason` (`ECHECK`, `PENDING_REVIEW`, …) | as above; a replay returns the **current** status, not the original | `GET /v2/payments/captures/{id}` → `status`, `status_details.reason` |
| `collections.capture` | only after an `AUTHORIZE`-intent order and its authorization; partial capture supported per authorization | as above | `GET /v2/payments/captures/{id}` |
| `refunds.create` | partial refunds supported; refund may move to `PENDING` or `FAILED` after creation | `PayPal-Request-Id`; retention **NOT STATED** | `GET /v2/payments/refunds/{id}` → `status` |
| `payouts.create` | verified business account + activation; sender must hold funds; `items[].receiver` matched by `recipient_type` (`EMAIL`/`PHONE`/`PAYPAL_ID`/`USER_HANDLE`); batch starts `PENDING` after the syntax scan | `PayPal-Request-Id` (30-day storage) **and** `sender_batch_id` (independent 30-day dedupe) | `GET /v1/payments/payouts/{batch_id}` → `batch_header.batch_status`, `items[].transaction_status`; `GET /v1/payments/payouts-item/{id}` |

## 5. Paystack

Paystack documents only `Authorization: Bearer <secret key>`, and a secret key "calls every
endpoint in the Paystack API" — there is **no scope or permission model**. Treat the key as
account-wide, and therefore as the highest-blast-radius credential in the cohort.

| Operation | Status | Endpoint | Permission | Sandbox |
|---|---|---|---|---|
| `collections.create` | supported | `POST /transaction/initialize` | account-wide secret key | test mode (`sk_test_…`) |
| `collections.confirm` | **unavailable** — no server-side confirmation; completion happens in the customer's checkout and only `verify` speaks authoritatively. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `collections.capture` | **unavailable** — no authorization/capture split. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `refunds.create` | supported | `POST /refund` | account-wide secret key | test mode |
| `transfers.create` | supported | `POST /transfer` (`source: balance`) | account-wide secret key | test mode; requires a funded test balance and an existing recipient. **Test transfers always return `success`** — the sandbox proves the call shape, never processing, failure or reversal. A **starter business** is refused at the account level (HTTP 400, live 2026-12-12), so on one the sandbox proves the call shape and the typed refusal, never a settlement |
| `payouts.create` | **unavailable** — no payout object distinct from a transfer to your own recipient. Typed reason: `operation_not_supported_by_provider` | — | — | — |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` | `email` + `amount` required; currency per account country (and per merchant: a currency the merchant has not enabled is refused, live 2026-12-11); returns `authorization_url`, `access_code`, `reference` and **no status field** — no funds move | **No idempotency header exists.** Dedupe rests on a caller-supplied unique `reference`; a duplicate `reference` **errors** rather than replaying | `GET /transaction/verify/{reference}` → `data.status`, `data.amount`, `paid_at`. `abandoned` is the standing state of an unpaid session (non-final); after a refund the transaction reads `reversal-pending`, then `reversed` (live 2026-12-11/12) |
| `refunds.create` | refund by `transaction` id or `reference`; partial supported; refund dedupe **NOT STATED** — a retried refund can double-refund | no `reference` parameter, no documented dedupe | `GET /refund/{id}` → `data.status` (`pending` / `processing` non-final, `processed` settled, `failed` nothing moved; `needs-attention` stays `unknown`). Corrected 2026-12-12: an earlier revision said refunds had no read-back endpoint; Fetch and List Refund are documented and answered live |
| `transfers.create` | requires an existing recipient (`recipient_code`); `source: balance`; sufficient balance; corridor/currency limits apply; `reason` required | unique `reference` — same reference is a retry, new reference is a **new transfer** | `GET /transfer/verify/{reference}` → `data.status` (`pending` / `success` / `failed` / `otp` / `abandoned` / `reversed` / `blocked` / `rejected` / `received` — `queued` is a response message, not a status); webhooks `transfer.success`/`failed`/`reversed` |

## 6. Unsupported and conditional — required typed refusals

| Case | Required typed outcome |
|---|---|
| `transfers.create` on PayPal | `operation_not_supported_by_provider` |
| `collections.confirm` on Paystack | `operation_not_supported_by_provider` |
| `collections.capture` on Paystack | `operation_not_supported_by_provider` |
| `payouts.create` on Paystack | `operation_not_supported_by_provider` |
| `collections.capture` on Stripe with `capture_method=automatic` | `operation_not_applicable` (nothing to capture) |
| `transfers.create` on Stripe without `capabilities.transfers` | `capability_restricted` |
| `payouts.create` on Stripe with `payouts_enabled=false` or insufficient balance | `capability_restricted` |
| `payouts.create` on PayPal without activation or outside a supported country | `capability_restricted` |
| any operation with `environment=live` | `live_gate_closed` |

`operation_not_supported_by_provider`, `operation_not_applicable`, `capability_restricted` and
`live_gate_closed` are the TL-proposed code names; `operation-contract-v2.md` owns the closed enum,
and a worker may not introduce a new code.

## 7. Idempotency and retry windows

| Provider | Carrier | Documented retention | Maximum safe retry |
|---|---|---|---|
| Stripe | `Idempotency-Key` header | at least 24 h | 24 h |
| PayPal payouts | `PayPal-Request-Id` + `sender_batch_id` | 30 days | 30 days |
| PayPal orders / refunds | `PayPal-Request-Id` | **NOT STATED** | 24 h (conservative cap) |
| Paystack | none — unique `reference` | no stated expiry | 24 h (conservative cap) |

A retry past the retention window is not a retry: it is a **second financial effect**. The host
owns the attempt counter (P7's saga and grant tuple) and must refuse past the window rather than
resubmit.

## 8. What this document does not claim

| Not claimed | Why |
|---|---|
| Any sandbox observation | No call has been made from this environment; credentials are not available to the TL |
| That every conditional row is reachable in your sandbox | Stripe Connect, PayPal Payouts activation and Paystack balance seeding all depend on account state |
| Provider webhook handling | Read-back is specified as the authoritative path; webhooks are recorded as an alternative where documented, and duplicate-webhook handling remains unproven |
| Live-money behaviour | The operator live gate is closed and remains closed |
| Fee accuracy | Stripe fees are account pricing, not per-object facts; only provider-quoted or host-estimated fees may be displayed, labelled accordingly |
| That a Paystack test transfer proves settlement | Paystack documents that "test transfers always return success, because there is no processing involved". A green sandbox transfer proves we call the right endpoint with the right shape; it proves nothing about bank settlement, failure, reversal or timing. Those paths need deterministic failure tests against the documented `failed`/`reversed`/`otp` statuses, not a happy-path sandbox response |
| That a PayPal sandbox refund exercises production timing | PayPal refunds "complete instantly" in sandbox and take 3–5 business days in production, so sandbox cannot evidence the `PENDING` path that matters operationally |
