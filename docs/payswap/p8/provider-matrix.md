# P8 — provider operation matrix for the full cohort

For the [first Windows MVP](../p0/10-roadmap.md#first-windows-mvp) prove the operations on one chosen path. Use this matrix for capability decisions. Missing access to another provider cannot block that build. The full cohort applies to [P8 closure](../p0/10-roadmap.md#full-p8).

**Base revision:** `5a67add6314b3f8375e46d01620ea7dbfc3bec95` (PR #170 merge) · **Facts retrieved:**
2026-12-08, §5 corrected 2026-12-27 · **Owner:** TL

> **Interpretation · 18 December 2026.** The [canonical register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register) owns status. Start with the [takeover](00-takeover.md) and [packaged Windows journeys](windows-payment-journeys.md). The table describes API candidates and conditions. No row authorises a connection or asserts that its Windows journey passed.

This file is the P8 provider matrix the roadmap's P8 section requires before implementation can be
declared complete. It records, per provider and per write operation: the exact operation ID,
endpoint, permission/scope, eligibility and amount/currency/beneficiary/fee constraints, sandbox
availability, idempotency and retry behaviour, and the authoritative read-back evidence — plus a
status of `supported`, `conditional` (with the exact condition) or `unavailable` (with a typed
reason).

**Evidence rule.** Separate documentation, isolated tests, provider test calls and installed New Task evidence. For each enabled action record provider API version, account class, country, test mode, scope and capability revision, test ID, exact SHA and masked result. Unsupported or unverified actions must return a typed reason. Adapter calls and previous Paystack test observations are useful inputs. Only the complete journey satisfies the roadmap.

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

Resolve the effective contract from the checked-out shared schemas. [The original contract](operation-contract-v2.md) records design history. Keep confirmation and capture distinct. PayPal's CAPTURE-intent order completes through `collections.confirm`. Its AUTHORIZE flow needs separate support. Paystack completes at hosted checkout and has no server-side confirm in this contract.

`collections.create` alone never satisfies the provider write floor: it moves no funds.

## 2. Credential source and custody boundary

Identical for the cohort; recorded once and referenced per provider.

| Aspect | Rule |
|---|---|
| Store | Windows custodian, pinned to the selected connection, account, credential revision, principal and mode |
| Custody | Submit typed requests through the Windows broker. No legacy secret-store fallback or generic authenticated HTTP. |
| Who may read | The custodian alone handles secret material on Windows. Adapter, plugin, renderer, model and ledger receive no raw secrets. |
| Exposure | No secret in tool results, evidence payloads, error messages, screenshots or CI output |
| Rotation | Connection revoke deletes the secret first-class; a revoked connection can never produce a write |

## 3. Stripe

Restricted-key permissions are per resource with **None / Read / Write** granularity (`POST` =
write, and write implies read on that resource). A missing permission returns `403` naming the
permission to add. Connect adds a separate permission for accessing connected accounts. A key
unused for creating transfers/payouts for over 180 days can be limited.

| Operation | Status | Endpoint | Permission | Sandbox |
|---|---|---|---|---|
| `collections.create` | automatic hosted collection | `POST /v1/checkout/sessions` | Verify Checkout creation and read-back, PaymentIntent and charge lookup | single test merchant, automatic card capture |
| `collections.create` | separate manual path | `POST /v1/payment_intents` | PaymentIntents write access | test mode |
| `collections.confirm` | supported | `POST /v1/payment_intents/{id}/confirm` | PaymentIntents: Write | test mode |
| `collections.capture` | conditional — intent must be `capture_method=manual` / status `requires_capture` | `POST /v1/payment_intents/{id}/capture` | PaymentIntents: Write | test mode |
| `refunds.create` | supported | `POST /v1/refunds` | Refunds: Write | test mode |
| `transfers.create` | conditional — Connect platform, connected account with `capabilities.transfers` active | `POST /v1/transfers` | Transfers: Write + connected-account access | test mode **plus** a connected test account |
| `payouts.create` | conditional — `payouts_enabled`, available balance covering the amount, payout schedule reached | `POST /v1/payouts` | Payouts: Write | test mode; requires available balance |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` automatic | Card payment, one line and quantity, approved amount and currency, no guessed recipient | Stable operation and Stripe idempotency key. Persist Session before delivering any URL. | `GET /v1/checkout/sessions/{id}`, linked PaymentIntent and charge. Check exact account, test flag, object, metadata and paid amount. |
| `collections.create` manual | Separate authorisation and capture where eligible | Same key discipline within the documented retention window | `GET /v1/payment_intents/{id}` and verified charge. An authorisation alone is unpaid. |
| `collections.confirm` | `automatic` → `succeeded` (settles); `manual` → `requires_capture` (**authorization only, not settlement**); uncaptured intents expire (7 days by default) | as above | `GET /v1/payment_intents/{id}`; charge `captured` / `amount_captured` |
| `collections.capture` | amount may be less than authorized (partial capture); `amount_received` is the settled figure | as above | `GET /v1/payment_intents/{id}` → `status=succeeded`, `amount_received` |
| `refunds.create` | Resolve Session → PaymentIntent → captured charge. Bind explicit partial amount and recheck capacity across all refund pages. | Separate approval and stable key under charge reservation | `GET /v1/refunds/{id}`, amount, currency, charge and state. Hold pending outcomes. |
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
| `collections.capture` | unavailable on the reviewed CAPTURE adapter, conditional on separate AUTHORIZE support | `POST /v2/payments/authorizations/{id}/capture` | `…/payments/payment` (authorization family) | sandbox |
| `refunds.create` | supported | `POST /v2/payments/captures/{capture_id}/refund` | `https://uri.paypal.com/services/payments/refund` | sandbox |
| `transfers.create` | **unavailable** — PayPal has no connected-account transfer concept; outbound money is Payouts. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `payouts.create` | conditional — verified business account with Payouts **activated**, supported country, sufficient/auto-funded balance | `POST /v1/payments/payouts` | `https://uri.paypal.com/payments/payouts` | sandbox; **`recipient_type=PHONE` is unsupported in sandbox** |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` | `intent=CAPTURE` for this journey; amount/currency per order schema; no funds move; beneficiary not used | `PayPal-Request-Id` on **every** POST — omitting it risks duplicate submission; retention **NOT STATED** for Orders v2 | `GET /v2/checkout/orders/{id}` → order `status` **and** `purchase_units[].payments.captures[].status` (an order `COMPLETED` can mean authorized, captured or declined) |
| `collections.confirm` | capture may return `201` with details, `200` on replay, or `202` asynchronous; capture `PENDING` is first-class with `status_details.reason` (`ECHECK`, `PENDING_REVIEW`, …) | as above; a replay returns the **current** status, not the original | `GET /v2/payments/captures/{id}` → `status`, `status_details.reason` |
| `collections.capture` | only after an `AUTHORIZE`-intent order and its authorization; partial capture supported per authorization | as above | `GET /v2/payments/captures/{id}` |
| `refunds.create` | partial refunds supported; refund may move to `PENDING` or `FAILED` after creation | `PayPal-Request-Id`; retention **NOT STATED** | `GET /v2/payments/refunds/{id}` → `status` |
| `payouts.create` | verified business account + activation; sender must hold funds; `items[].receiver` matched by `recipient_type` (`EMAIL`/`PHONE`/`PAYPAL_ID`/`USER_HANDLE`); batch starts `PENDING` after the syntax scan | `PayPal-Request-Id` (30-day storage) **and** `sender_batch_id` (independent 30-day dedupe) | `GET /v1/payments/payouts/{batch_id}` → `batch_header.batch_status`, `items[].transaction_status`; `GET /v1/payments/payouts-item/{id}` |

## 5. Paystack

**Correction · 27 December 2026.** Until this date this section said Paystack has no scope or
permission model. That was wrong: the [facts file §9](../provider-facts/paystack-write.md#9-authentication-and-permissions)
had already recorded restricted keys. A secret key (`sk_`) "calls every endpoint in the Paystack API"
and stays the highest-blast-radius credential in the cohort. A restricted key (`rk_`, `rk_test_` in
test mode) carries only the permissions chosen for it, as `resource:read` or `resource:write`, and
write includes read. Connect with a restricted test key holding the smallest scopes for the selected
operations. The test business used for the journeys did not yet offer restricted keys in its dashboard
(2026-12-27; facts §9), so this stays the target until Paystack enables it there. Never select a PSP
from a key prefix, try a key on another service, or fall back to a
full secret key. `disputes_refunds:write` also permits dispute responses: disclose that and deny any
unwanted operation inside PaySwap. The exact scope each endpoint requires, and the separate answers
for an invalid or expired key (401), a missing scope (403) and a product restriction, are tested per
operation before P8.4 enables it.

| Operation | Status | Endpoint | Permission | Sandbox |
|---|---|---|---|---|
| `collections.create` | supported | `POST /transaction/initialize` | `transactions:write`, or the secret key | test mode (`sk_test_…`, or a restricted `rk_test_…` key) |
| `collections.confirm` | **unavailable** — no server-side confirmation; completion happens in the customer's checkout and only `verify` speaks authoritatively. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `collections.capture` | **unavailable** — no authorization/capture split. Typed reason: `operation_not_supported_by_provider` | — | — | — |
| `refunds.create` | supported | `POST /refund` | `disputes_refunds:write` (also permits dispute responses), or the secret key | test mode |
| `transfers.create` | conditional on eligible business | `POST /transfer` (`source: balance`) | `transfers:write`, or the secret key | test mode; requires a funded test balance and an existing recipient. **Test transfers always return `success`** — the sandbox proves the call shape, never processing, failure or reversal. A **starter business** is refused at the account level (HTTP 400, live 2026-12-12), so on one the sandbox proves the call shape and the typed refusal, never a settlement |
| `payouts.create` | **unavailable** — no payout object distinct from a transfer to your own recipient. Typed reason: `operation_not_supported_by_provider` | — | — | — |

| Operation | Eligibility, amount, currency, beneficiary, fee constraints | Idempotency & retry | Read-back evidence |
|---|---|---|---|
| `collections.create` | `email` + `amount` required; currency per account country (and per merchant: a currency the merchant has not enabled is refused, live 2026-12-11); returns `authorization_url`, `access_code`, `reference` and **no status field** — no funds move | **No idempotency header exists.** Dedupe rests on a caller-supplied unique `reference`; a duplicate `reference` **errors** rather than replaying | `GET /transaction/verify/{reference}` → `data.status`, `data.amount`, `paid_at`. `abandoned` is the standing state of an unpaid session (non-final); after a refund the transaction reads `reversal-pending`, then `reversed` (live 2026-12-11/12) |
| `refunds.create` | refund by `transaction` id or `reference`; partial supported; refund dedupe **NOT STATED** — a retried refund can double-refund | no `reference` parameter, no documented dedupe | `GET /refund/{id}` → `data.status` (`pending` / `processing` non-final, `processed` settled, `failed` nothing moved; `needs-attention` stays `unknown`). Corrected 2026-12-12: an earlier revision said refunds had no read-back endpoint; Fetch and List Refund are documented and answered live |
| `transfers.create` | requires an existing recipient (`recipient_code`); `source: balance`; sufficient balance; corridor/currency limits apply; `reason` required | unique `reference`, 16–50 characters of lowercase letters, digits, `-` and `_` per the v2 guide retrieved 2026-12-27 (the legacy guide says no more than 100; see facts §6) — same reference is a retry, new reference is a **new transfer**. Corrected 2026-12-27: each new transfer carries `psw-` + a UUID (40 characters), minted once when the operation is planned, persisted with the planned operation before the first send and reused verbatim on recovery; the adapter refuses a persisted reference outside the documented constraint before the network and never mints a fresh one at submit time; stored 68-character references from before the correction stay verifiable (legacy lookup); the transfer limit is never applied to transaction initialization | `GET /transfer/verify/{reference}` → `data.status` (`pending` / `success` / `failed` / `otp` / `abandoned` / `reversed` / `blocked` / `rejected` / `received` — `queued` is a response message, not a status); webhooks `transfer.success`/`failed`/`reversed` |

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

| Provider | Carrier | Recovery rule |
|---|---|---|
| Stripe | `Idempotency-Key` | Keys can be pruned after 24 hours. Read back first. Never rely on a key indefinitely. |
| PayPal payouts | Supported request key and `sender_batch_id` | Read the original batch and each item. Verify retention against the exact endpoint. |
| PayPal orders and refunds | `PayPal-Request-Id` | Verify the endpoint-specific guarantee. No assumed retry window. |
| Paystack transactions and transfers | Stable provider `reference` | Query the original reference. A duplicate reference is not proof of failure. |
| Paystack refunds | No documented client deduplication key | Never automatically resubmit an ambiguous refund. Resolve the original transaction and refund evidence or escalate. |

P7 owns attempt identity, reservations and recovery. Unknown outcomes block a second dispatch. A provider retention claim alone cannot authorise retries.

## 8. What this document does not claim

| Not claimed | Why |
|---|---|
| That a sandbox response proves the installed product | Link each test-mode observation to the exact operation and keep the Windows proof separate. |
| That every conditional row is reachable in your sandbox | Stripe Connect, PayPal Payouts activation and Paystack balance seeding all depend on account state |
| Provider webhook handling | Read-back is specified as the authoritative path; webhooks are recorded as an alternative where documented, and duplicate-webhook handling remains unproven |
| Live-money behaviour | The operator live gate is closed and remains closed |
| Fee accuracy | Stripe fees are account pricing, not per-object facts; only provider-quoted or host-estimated fees may be displayed, labelled accordingly |
| That a Paystack test transfer proves settlement | Paystack documents that "test transfers always return success, because there is no processing involved". A green sandbox transfer proves we call the right endpoint with the right shape; it proves nothing about bank settlement, failure, reversal or timing. Those paths need deterministic failure tests against the documented `failed`/`reversed`/`otp` statuses, not a happy-path sandbox response |
| That a PayPal sandbox refund exercises production timing | PayPal refunds "complete instantly" in sandbox and take 3–5 business days in production, so sandbox cannot evidence the `PENDING` path that matters operationally |
