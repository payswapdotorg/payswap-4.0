**P8 write-path facts · retrieved 2026-12-08 · backs [p8/provider-matrix.md](../p8/provider-matrix.md) · research evidence, not an acceptance record**

# Stripe payment-write API: documented facts

> **18 December 2026 supplement.** The first Windows automatic collection uses a dedicated [Checkout Session](https://docs.stripe.com/api/checkout/sessions), with [fulfilment](https://docs.stripe.com/checkout/fulfillment), [webhooks](https://docs.stripe.com/webhooks) and [refunds](https://docs.stripe.com/refunds) handled as described in the [Windows procedure](../p8/windows-payment-journeys.md). The original PaymentIntent research below remains useful for linked payments and the distinct manual route. A Session ID is never a refund target.

Scope: the nine payment-write areas requested (PaymentIntents, idempotency, refunds, Connect transfers, payouts, sandbox, auth/permissions, country restrictions, read-back).
Method: read-only review of Stripe's official API reference and guides. Every row cites the page it came from; all sources accessed **2026-12-08**.
Rule applied: if the page did not state it, the entry says **NOT STATED**. Inference is labelled as such and kept out of the fact tables.

Version note: the API reference pages served a version banner during this run (for example `2026-11-18.endive` on PaymentIntent pages, `2026-07-29.dahlia` on the Refunds create page). Enums below are what the pages served on the access date.

---

## 1. PaymentIntent: create, confirm, capture

### 1.1 Endpoints and parameters

| Operation | Endpoint | Required | Documented optional (selection) | Source (accessed 2026-12-08) |
|---|---|---|---|---|
| Create | POST /v1/payment_intents | `amount`, `currency` | `automatic_payment_methods`, `capture_method`, `confirm`, `confirmation_method`, `customer`, `customer_account`, `description`, `metadata`, `payment_method`, `receipt_email`, `setup_future_usage`, `shipping`, `statement_descriptor`, `statement_descriptor_suffix`, `error_on_requires_action`, `return_url`, `off_session`, `payment_method_data`, `payment_method_options`, `confirmation_token`, `allowed_payment_method_types`, `excluded_payment_method_types`, and Connect-only `application_fee_amount`, `on_behalf_of`, `transfer_data`, `transfer_group` | [Create a PaymentIntent](https://docs.stripe.com/api/payment_intents/create) |
| Confirm | POST /v1/payment_intents/:id/confirm | path `id`; `client_secret` only when using a publishable key | `payment_method`, `return_url`, `receipt_email`, `setup_future_usage`, `shipping`, `amount_to_confirm`, `capture_method`, `error_on_requires_action`, `off_session`, `payment_method_data`, `payment_method_options`, `radar_options`, `mandate`, `mandate_data`, `confirmation_token`, `allowed_payment_method_types`, `excluded_payment_method_types` | [Confirm a PaymentIntent](https://docs.stripe.com/api/payment_intents/confirm) |
| Capture | POST /v1/payment_intents/:id/capture | path `id` only; every body parameter is documented as optional | `amount_to_capture`, `application_fee_amount`, `final_capture`, `metadata`, `statement_descriptor`, `statement_descriptor_suffix`, `transfer_data`, `amount_details`, `hooks`, `payment_details` | [Capture a PaymentIntent](https://docs.stripe.com/api/payment_intents/capture) |

Documented constraints on those parameters:

| Parameter | Documented behaviour | Source |
|---|---|---|
| `amount` | Positive integer in the smallest currency unit; minimum US$0.50 or currency equivalent; up to eight digits | [create](https://docs.stripe.com/api/payment_intents/create) |
| `capture_method` | `automatic`, `automatic_async` (documented default), `manual`; `manual` places a hold and does not capture until later; not all payment methods support it | [create](https://docs.stripe.com/api/payment_intents/create) |
| `confirm` | Defaults to `false`; `true` creates and confirms in one call and accepts any Confirm-API parameter | [create](https://docs.stripe.com/api/payment_intents/create) |
| `confirmation_method` | `automatic` (default; confirmable with a publishable key) or `manual` (all attempts must be initiated with a secret key) | [create](https://docs.stripe.com/api/payment_intents/create) |
| `amount_to_confirm` | "Defaults to `amount` if not provided"; secret-key only | [confirm](https://docs.stripe.com/api/payment_intents/confirm) |
| `amount_to_capture` | Must be ≤ original amount; defaults to the full `amount_capturable` | [capture](https://docs.stripe.com/api/payment_intents/capture) |
| `final_capture` | Defaults to `true`; `false` keeps the uncaptured remainder capturable and is usable only where multicapture is available | [capture](https://docs.stripe.com/api/payment_intents/capture) |
| `statement_descriptor` | Maximum 22 characters; setting it on a card charge returns an error (use `statement_descriptor_suffix` for cards) | [create](https://docs.stripe.com/api/payment_intents/create) |

State preconditions stated by the docs:

| Fact | Source |
|---|---|
| Capture only works while the PaymentIntent's status is `requires_capture`; it returns a PaymentIntent with `status="succeeded"` if capturable and an error otherwise | [capture](https://docs.stripe.com/api/payment_intents/capture) |
| Uncaptured PaymentIntents are cancelled "a set number of days (7 by default)" after creation | [capture](https://docs.stripe.com/api/payment_intents/capture) |
| Confirm moves to `requires_action` if authentication is needed, to `requires_payment_method` (or `canceled` at the confirmation limit) on failure, and to `succeeded` — or `requires_capture` when `capture_method=manual` — on success | [confirm](https://docs.stripe.com/api/payment_intents/confirm) |
| With `confirmation_method=manual`, the PaymentIntent returns to `requires_confirmation` after actions are handled and the server must re-confirm | [confirm](https://docs.stripe.com/api/payment_intents/confirm) |
| There is a variable upper limit on confirmations; further calls after it transition the PaymentIntent to `canceled` | [confirm](https://docs.stripe.com/api/payment_intents/confirm) |

### 1.2 `status` enum and money movement

Seven values, quoted verbatim from the object reference, with the lifecycle guide's meaning for funds.

| Value | Docs definition (object reference) | What it means for money | Source |
|---|---|---|---|
| `requires_payment_method` | "The PaymentIntent requires a payment method to be attached." | No successful attempt; nothing charged. A failed attempt returns here so the payment can be retried. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| `requires_confirmation` | "The PaymentIntent requires confirmation." | Payment method known, no attempt made; nothing charged. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| `requires_action` | "The PaymentIntent requires additional action from the customer." | Attempt paused for customer authentication (for example 3DS); no funds captured. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| `processing` | "The PaymentIntent is currently being processed." | Submitted on an asynchronous payment method; can take days; funds not yet settled. With separate capture, a capture attempt moves it to `processing` or `succeeded`. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| `requires_capture` | "The PaymentIntent has been confirmed and requires capture." | Authorization hold placed on the customer's funds, not captured; money has not moved. | [object](https://docs.stripe.com/api/payment_intents/object), [create](https://docs.stripe.com/api/payment_intents/create) |
| `succeeded` | "The PaymentIntent has succeeded." | "The funds are now in your account and you can confidently fulfill the order"; refundable via the Refunds API. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| `canceled` | "The PaymentIntent has been canceled." | Invalidated for future attempts, "releases any held funds", cannot be undone. | [object](https://docs.stripe.com/api/payment_intents/object), [lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |

The object reference also states the enum list in prose: "one of `requires_payment_method`, `requires_confirmation`, `requires_action`, `processing`, `requires_capture`, `canceled`, or `succeeded`" ([object](https://docs.stripe.com/api/payment_intents/object)). The lifecycle page notes that API versions before 2019-02-11 showed `requires_source` instead of `requires_payment_method` and `requires_source_action` instead of `requires_action` ([lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle)).

---

## 2. Idempotency

| Fact | Documented statement | Source |
|---|---|---|
| Header name | "Idempotency keys are sent in the `Idempotency-Key` header." Curl samples use `-H "Idempotency-Key: KG5LxwFBepaKHyUD"`. SDKs expose it as a request option (`IdempotencyKey`, `idempotency_key`, `idempotencyKey`, `SetIdempotencyKey`). | [advanced error handling](https://docs.stripe.com/error-low-level), [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| Which methods | "All `POST` requests accept idempotency keys." Keys on `GET`/`DELETE` have no effect because those are idempotent by definition. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| Mechanism | Stripe saves the status code and body of the first request made with a given key, "regardless of whether it succeeds or fails"; retries with the same key return the saved response, including `500` errors. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| When the result is saved | Only after endpoint execution begins. Validation failures and concurrent-request conflicts are not saved, so those requests can be retried. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| Key requirements | Client-generated, unique, up to 255 characters; V4 UUIDs suggested; avoid sensitive data such as emails or personal identifiers. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| Retention window | "Stripe retains keys for at least 24 hours and can remove them after that." The API reference phrases it as keys being removable "after they're at least 24 hours old". | [advanced error handling](https://docs.stripe.com/error-low-level), [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| Retry with the same key after expiry | "We generate a new request if a key is reused after the original is pruned"; stated again as "Reusing a key after it's removed can execute a new request" — i.e. the operation can run a second time. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests), [advanced error handling](https://docs.stripe.com/error-low-level) |
| Same key, different parameters | Errors: the idempotency layer compares incoming parameters with the original and errors when they differ; the error indicates the request did not match the original. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests), [advanced error handling](https://docs.stripe.com/error-low-level) |
| Same key while still executing | `409 Conflict`, defined as conflicting with another request "potentially due to using the same idempotent key"; documented action is to wait and retry with that key and the same parameters. | [advanced error handling](https://docs.stripe.com/error-low-level) |
| Detecting a replay | Response header `Idempotent-Replayed: true`. | [advanced error handling](https://docs.stripe.com/error-low-level) |
| Retry guidance after 24h | Stop retrying; retrieve the object, inspect the request in the Dashboard, reconcile via webhooks; if still unknown, contact support before repeating. | [advanced error handling](https://docs.stripe.com/error-low-level) |
| API v2 difference | v2 uses different replay behaviour and a 30-day window; v2 retries don't repeat successful operations and failed or partial work is retried to completion. | [advanced error handling](https://docs.stripe.com/error-low-level), [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |

---

## 3. Refunds

| Fact | Documented statement | Source |
|---|---|---|
| Endpoint | POST /v1/refunds | [Create a refund](https://docs.stripe.com/api/refunds/create) |
| Target requirement | "You must specify a Charge or a PaymentIntent object on which to create it" (`charge` or `payment_intent`) | [Create a refund](https://docs.stripe.com/api/refunds/create) |
| Partial refunds | `amount` is optional; positive integer in the smallest currency unit; "Can refund only up to the remaining, unrefunded amount"; partial refunds may be issued multiple times until the charge is fully refunded | [Create a refund](https://docs.stripe.com/api/refunds/create), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| Over-refund / already-refunded | Raises an error when called on an already-refunded charge or when refunding more than remains | [Create a refund](https://docs.stripe.com/api/refunds/create) |
| Other parameters | All documented parameters carry an "optional" marker: `charge`, `payment_intent`, `amount`, `currency`, `customer`, `instructions_email`, `metadata`, `origin`, `reason` (`duplicate`, `fraudulent`, `requested_by_customer`), `refund_application_fee`, `reverse_transfer`, `transfer_data` | [Create a refund](https://docs.stripe.com/api/refunds/create) |
| `reason` side effect | `fraudulent` adds the card and email to block lists and feeds fraud detection | [Create a refund](https://docs.stripe.com/api/refunds/create) |

### 3.1 Refund `status` enum

| Value | Documented meaning | Source |
|---|---|---|
| `pending` | Refund is processing. Reached after a customer submits bank details for a `requires_action` refund. Also the state when the available balance can't cover a card refund: Stripe "holds the refund as pending for card transactions ... until your Stripe balance becomes sufficient". | [Refund object](https://docs.stripe.com/api/refunds/object), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| `requires_action` | Refund needs more from the customer; `next_action` describes what (for example `display_details` with `email_sent_at`, `email_sent_to`, `expires_at`). Used for payment methods without native refund support (Konbini, PromptPay, Boleto, bank transfers). | [Refund object](https://docs.stripe.com/api/refunds/object), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| `succeeded` | Refund expected to arrive in the customer's bank | [Refund and cancel payments](https://docs.stripe.com/refunds) |
| `failed` | Bank returned the funds to Stripe; `failure_balance_transaction` and `failure_reason` are set. Documented reasons: `lost_or_stolen_card`, `expired_or_canceled_card`, `charge_for_pending_refund_disputed`, `insufficient_funds`, `declined`, `merchant_request`, `unknown`. Can take up to 30 days from the post date. | [Refund object](https://docs.stripe.com/api/refunds/object), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| `canceled` | Refund canceled before reaching the customer. "As cancellations are a type of refund failure", `failure_reason` and `failure_balance_transaction` are included. | [Refund and cancel payments](https://docs.stripe.com/refunds) |

The object reference states the set in prose: "This can be `pending`, `requires_action`, `succeeded`, `failed`, or `canceled`" ([Refund object](https://docs.stripe.com/api/refunds/object)).

### 3.2 Are refunds idempotent?

| Question | Answer | Source |
|---|---|---|
| Does the API reference describe refund creation as idempotent? | **NOT STATED.** No idempotency guarantee appears on the create-refund page or in the refunds guide. | [Create a refund](https://docs.stripe.com/api/refunds/create), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| What protection is documented? | The generic POST mechanism: "all `POST` requests accept idempotency keys", so a refund POST can carry `Idempotency-Key`. | [idempotent requests](https://docs.stripe.com/api/idempotent_requests) |
| What happens without a key? | Docs state multiple refunds against one charge are normal ("You can issue more than one refund against a charge") and each POST returns a Refund object; the only cap is the remaining unrefunded amount. A retry is therefore a second refund up to that cap. *(Interpretation of the two documented statements, not a documented sentence.)* | [Create a refund](https://docs.stripe.com/api/refunds/create), [Refund and cancel payments](https://docs.stripe.com/refunds) |

Related documented behaviour: a refund against a PaymentIntent that is still `requires_capture` is not possible — the charge is uncaptured and "you must cancel the PaymentIntent" instead ([Refund and cancel payments](https://docs.stripe.com/refunds)).

---

## 4. Connect transfers

| Fact | Documented statement | Source |
|---|---|---|
| Endpoint | POST /v1/transfers | [Create a transfer](https://docs.stripe.com/api/transfers/create) |
| Required parameters | `amount`, `currency`, `destination` (the connected account ID) | [Create a transfer](https://docs.stripe.com/api/transfers/create) |
| Optional parameters | `description`, `metadata`, `source_transaction`, `source_type` (`bank_account`, `card`, `fpx`), `transfer_group` | [Create a transfer](https://docs.stripe.com/api/transfers/create) |
| Balance precondition | "Your Stripe balance must be able to cover the transfer amount, or you'll receive an 'Insufficient Funds' error" | [Create a transfer](https://docs.stripe.com/api/transfers/create) |
| Return on success | "Returns a transfer object if there were no initial errors with the transfer creation (e.g., insufficient funds)" — i.e. the response confirms acceptance, not settlement | [Create a transfer](https://docs.stripe.com/api/transfers/create) |

### 4.1 Eligibility of the connected account

| Condition | Documented statement | Source |
|---|---|---|
| `transfers` capability | "You can transfer funds to connected accounts that have the `transfers` capability." | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |
| Capability must be active | "A capability must be active for a connected account to perform actions associated with that capability"; most capabilities require verification before Stripe enables them. | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |
| Country pairing | Cross-border transfers on the payments balance are supported only between the US, Canada, UK, EEA and Switzerland; "In other scenarios, your platform and any connected account must be in the same region. Attempting to transfer funds across unsupported borders or balances returns an error." | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |
| Sandbox caveat | "Sandboxes might not enforce some capabilities" and can allow capability-dependent actions while the capability is not `active`. | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |

### 4.2 Resulting object and status for read-back

| Fact | Documented statement | Source |
|---|---|---|
| Does a Transfer have a `status`? | **No.** The documented attribute list is `id`, `object`, `amount`, `amount_reversed`, `balance_transaction`, `created`, `currency`, `description`, `destination`, `destination_payment`, `livemode`, `metadata`, `reversals`, `reversed`, `source_transaction`, `source_type`, `transfer_group` — there is no `status` field. | [Transfer object](https://docs.stripe.com/api/transfers/object) |
| What evidences arrival on the connected account | `destination_payment`: "If the destination is a Stripe account, this will be the ID of the payment that the destination account received for the transfer." | [Transfer object](https://docs.stripe.com/api/transfers/object) |
| Reversal state | `reversed` is true only for a full reversal; `amount_reversed` can be less than `amount` after a partial reversal. | [Transfer object](https://docs.stripe.com/api/transfers/object) |
| Balance impact | `balance_transaction` "describes the impact of this transfer on your account balance". | [Transfer object](https://docs.stripe.com/api/transfers/object) |
| Reading the connected account's side | Connected-account requests pass the account ID "in the `Stripe-Account` header". | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |

---

## 5. Payouts

| Fact | Documented statement | Source |
|---|---|---|
| Endpoint | POST /v1/payouts | [Create a payout](https://docs.stripe.com/api/payouts/create) |
| Required parameters | `amount`, `currency` | [Create a payout](https://docs.stripe.com/api/payouts/create) |
| Optional parameters | `destination`, `description`, `metadata`, `method` (`standard` or `instant`), `source_type`, `statement_descriptor`, `payout_method` (a v2 FinancialAccount ID) | [Create a payout](https://docs.stripe.com/api/payouts/create) |
| Initial status | "We initially mark the status of the payout object as `pending`." | [Create a payout](https://docs.stripe.com/api/payouts/create) |
| Test mode | "If your API key is in test mode, money won't actually be sent, though every other action occurs as if you're in live mode." | [Create a payout](https://docs.stripe.com/api/payouts/create) |

### 5.1 Eligibility rules

| Rule | Documented statement | Source |
|---|---|---|
| Available balance must cover it | "Your Stripe balance must cover the payout amount. If it doesn't, you receive an 'Insufficient Funds' error." | [Create a payout](https://docs.stripe.com/api/payouts/create) |
| Minimum payout amount | Depends on banking partners, "typically one base unit of the local currency"; if the available balance is below the minimum it stays in the Stripe account. | [Receive payouts](https://docs.stripe.com/payouts) |
| `payouts_enabled` | Account field defined as "Whether the funds in this account can be paid out." | [Account object](https://docs.stripe.com/api/accounts/object) |
| `details_submitted` | "Accounts with Stripe Dashboard access, which includes Standard accounts, cannot receive payouts before this is true." | [Account object](https://docs.stripe.com/api/accounts/object) |
| Schedule field | `settings.payouts.schedule` carries `delay_days` and `interval` (for example `delay_days: 2`, `interval: "daily"`). | [Account object](https://docs.stripe.com/api/accounts/object) |
| Schedule semantics | "Choosing a payout schedule doesn't change how long it takes for your pending balance to become available. It only controls when payouts are sent." | [Receive payouts](https://docs.stripe.com/payouts) |
| Schedule options | Manual, daily, weekly or monthly; non-business days move to the next business day; monthly adjustments apply when a chosen day doesn't exist. | [Receive payouts](https://docs.stripe.com/payouts) |
| Country presets | Brazil and India: always automatic and daily. Japan: daily unavailable, default manual, weekly/monthly allowed. Thailand: default is daily automatic. | [Receive payouts](https://docs.stripe.com/payouts) |
| First live payout | "Stripe typically schedules your initial payout for 7-14 days after you successfully receive your first payment." | [Receive payouts](https://docs.stripe.com/payouts) |
| Instant Payouts | Separate eligibility; "New Stripe users aren't immediately eligible"; check eligibility in the Dashboard. | [Receive payouts](https://docs.stripe.com/payouts) |
| Negative payouts | A payout can be a debit with a negative `amount`, triggering the same `payout.*` events. | [Receive payouts](https://docs.stripe.com/payouts) |

### 5.2 Payout `status` enum and intermediate values

| Value | Documented definition | Money position | Source |
|---|---|---|---|
| `pending` | "The payout has been created and is waiting to be submitted to the bank. Funds haven't left Stripe yet." A payout is `pending` until submitted, when it becomes `in_transit`. | Still on the Stripe balance | [Connect payouts](https://docs.stripe.com/connect/payouts-connected-accounts), [Payout object](https://docs.stripe.com/api/payouts/object) |
| `in_transit` | "Funds have been submitted to the bank and are on their way to the external account." | Left Stripe, not yet at the bank account | [Connect payouts](https://docs.stripe.com/connect/payouts-connected-accounts) |
| `paid` | "The payout has arrived at the external account. For standard payouts, this typically occurs 1-2 business days after submission." | Settled at the destination | [Connect payouts](https://docs.stripe.com/connect/payouts-connected-accounts) |
| `failed` | "The payout couldn't be completed." `failure_code` gives the reason; on connected accounts the external account is disabled until details are updated. | Funds returned to the balance via `failure_balance_transaction` | [Connect payouts](https://docs.stripe.com/connect/payouts-connected-accounts), [Payout object](https://docs.stripe.com/api/payouts/object) |
| `canceled` | "The payout was canceled before funds were submitted to the bank." | Funds never left | [Connect payouts](https://docs.stripe.com/connect/payouts-connected-accounts) |

The object reference gives the same five values and timing: status changes "to `paid` if the transaction succeeds, or to `failed` or `canceled` (within 5 business days). Some payouts that fail might initially show as `paid`, then change to `failed`." ([Payout object](https://docs.stripe.com/api/payouts/object)).

---

## 6. Sandbox / test mode

| Fact | Documented statement | Source |
|---|---|---|
| What a sandbox is | "An isolated test environment"; payments created there "aren't processed by card networks or payment providers"; test transactions "don't move funds". | [Sandboxes](https://docs.stripe.com/sandboxes), [Testing](https://docs.stripe.com/testing) |
| Object behaviour | API calls return simulated objects (test Customer, PaymentIntent, Refund, Subscription); objects in one mode aren't accessible from the other. | [API keys](https://docs.stripe.com/keys) |
| Test key prefixes | `pk_test_` publishable, `rk_test_` restricted, `sk_test_` secret. Live equivalents are `pk_live_`, `rk_live_`, `sk_live_`. | [API keys](https://docs.stripe.com/keys) |
| How to obtain them | "Use the API keys page in the Dashboard to create, reveal, expire, and rotate keys for the account or sandbox you're viewing"; sandboxes are reached through the Dashboard account picker. In sandbox mode "you can always see all of your API keys, including restricted and secret keys." | [API keys](https://docs.stripe.com/keys), [Sandboxes](https://docs.stripe.com/sandboxes) |
| Identity in sandbox | "Identity doesn't perform any verification checks. Also, Connect account objects don't return sensitive fields." | [API keys](https://docs.stripe.com/keys) |
| Test card entry rules | Valid future date such as 12/34; any three-digit CVC (four for American Express); any value for other fields. | [Testing](https://docs.stripe.com/testing) |
| Test cards (selection) | Visa `4242424242424242`; Visa debit `4000056655665556`; Mastercard `5555555555554444`; Mastercard 2-series `2223003122003222`; Mastercard debit `5200828282828210`; Amex `378282246310005` and `371449635398431`; Discover `6011111111111117`; Diners `3056930009020004`; JCB `3566002020360505`; UnionPay `6200000000000005`. | [Testing](https://docs.stripe.com/testing) |
| Test PaymentMethods | `pm_card_visa`, `pm_card_visa_debit`, `pm_card_mastercard`, `pm_card_amex`, `pm_card_discover`, `pm_card_jcb`, `pm_card_unionpay`, plus per-country values such as `pm_card_gb`. Docs recommend PaymentMethods over raw card numbers in API calls. | [Testing](https://docs.stripe.com/testing) |
| Payout test data | Dedicated test bank accounts (routing `110-0000` with accounts such as `0001234` success, `1111116` `no_account`, `1111113` `account_closed`, `2222227` `insufficient_funds`) and test debit cards; usable only with test API keys. | [Receive payouts](https://docs.stripe.com/payouts) |

### 6.1 Operations unavailable or different in test mode

| Limitation | Documented statement | Source |
|---|---|---|
| IC+ pricing | "You can't test IC+ pricing in a sandbox." | [Sandboxes](https://docs.stripe.com/sandboxes) |
| Platform ↔ connected-account sandbox links | "You can't create connections between a Connect platform's sandbox and connected account sandboxes." | [Sandboxes](https://docs.stripe.com/sandboxes) |
| Payouts don't reach a bank | Test payouts "simulate a payout in live mode but aren't processed at the bank". | [Receive payouts](https://docs.stripe.com/payouts) |
| Test bank data on live connected accounts | "You can't use test bank and debit card numbers in the Stripe Dashboard on a live-mode connected account"; a sandbox can still be used to simulate. | [Receive payouts](https://docs.stripe.com/payouts) |
| Capability enforcement | Sandboxes "might not enforce some capabilities" and may allow capability-dependent actions while the capability is not `active`. | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |
| Exhaustive list of unavailable operations | **NOT STATED.** The sandbox page lists only the two limitations above; no complete list of unavailable operations is published there. | [Sandboxes](https://docs.stripe.com/sandboxes) |

Load testing in a sandbox is discouraged because of rate limits ([Testing](https://docs.stripe.com/testing)).

---

## 7. Auth and permissions

| Fact | Documented statement | Source |
|---|---|---|
| Transport | HTTP Basic auth with the key as username; every reference sample uses `-u sk_test_...:`. | [Idempotent requests](https://docs.stripe.com/api/idempotent_requests), [Create a PaymentIntent](https://docs.stripe.com/api/payment_intents/create) |
| Invalid key | A request without a valid key returns an invalid request error; an expired key returns an authentication error. | [API keys](https://docs.stripe.com/keys) |
| Connect requests | Pass the connected account ID in the `Stripe-Account` header. | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |

### 7.1 Key types

| Type | Prefix | Safe to expose | Documented capability | Source |
|---|---|---|---|---|
| Publishable | `pk_...` | Yes | Identifies the account, creates tokens or PaymentMethods; "can't perform sensitive operations such as creating charges or reading account data" | [API keys](https://docs.stripe.com/keys) |
| Restricted (RAK) | `rk_...` | No | Only the permissions assigned per resource; "All Stripe APIs support restricted API keys" | [API keys](https://docs.stripe.com/keys), [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Secret | `sk_...` | No | "Unrestricted permissions on all Stripe APIs" | [API keys](https://docs.stripe.com/keys) |
| Organization | `sk_org_...` | No | Same as account-level keys but at organization level, managing multiple accounts | [API keys](https://docs.stripe.com/keys) |
| Managed | — | No | Secret keys issued and rotated by a hosting platform | [API keys](https://docs.stripe.com/keys) |

### 7.2 Permission model and per-operation requirement

| Fact | Documented statement | Source |
|---|---|---|
| Permission granularity | Per resource: **None**, **Read**, or **Write**; default is None. | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Method mapping | `GET` = read; `POST` = write; `DELETE` = write. | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Write implies read | "Write permissions imply read permissions: any key that can write an API resource can also read that resource." | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Documented example | `PaymentIntent.create(...)` maps to **PaymentIntents: Write**; `Customer.retrieve(...)` to **Customers: Read**; `Dispute.list(...)` to **Disputes: Read**. | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Failure mode | Missing permission returns an invalid request error; the HTTP table defines `403` as "The API key doesn't have permissions to perform the request"; request logs show `403 ERR` and the response names the permission to add. | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys), [advanced error handling](https://docs.stripe.com/error-low-level) |
| Connect scope | For Connect, a RAK also carries a separate permission for "accessing connected accounts". | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Dormant-key restriction | A key's access can be limited "if it hasn't been used to create transfers, payouts, or update payout destinations for over 180 days", and a limited key can't create payouts or transfers until access is restored. | [API keys](https://docs.stripe.com/keys) |
| Agent-tagged keys | RAKs can be tagged for autonomous agents, which subjects them to approval rules covering high-risk actions such as payouts, refunds and account configuration changes. | [API keys](https://docs.stripe.com/keys) |

Applying the documented method mapping to this task's operations:

| Operation | Resource | Permission by the documented rule | Source for the rule |
|---|---|---|---|
| Create / confirm / capture PaymentIntent | PaymentIntents | Write (explicitly documented example) | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Retrieve PaymentIntent | PaymentIntents | Read | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Create / retrieve refund | Refunds | Write / Read | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Create / retrieve transfer | Transfers | Write / Read | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Create / retrieve payout | Payouts | Write / Read | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Exact Dashboard permission label for Refunds, Transfers, Payouts | — | **NOT STATED** — only the PaymentIntents label is printed as an example; the others follow the documented method mapping, not a printed per-endpoint table | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |

---

## 8. Country and account restrictions (Connect)

| Fact | Documented statement | Source |
|---|---|---|
| Governing rule | "The countries where you can have connected accounts depends on the business location of your platform's country." | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |
| Connected-account countries (general availability) | AE, AG, AL, AM, AR, AT, AU, BA, BE, BG, BH, BJ, BN, BO, BS, BW, CA, CH, CI, CL, CO, CR, CY, CZ, DE, DK, DO, EC, EE, EG, ES, ET, FI, FR, GB, GH, GM, GR, GT, GY, HK, HU, IE, IL, IS, IT, JM, JO, JP, KE, KH, KR, KW, LC, LK, LT, LU, LV, MA, MC, MD, MG, MK, MN, MO, MT, MU, MX, NA, NG, NL, NO, NZ, OM, PA, PE, PH, PK, PL, PT, PY, QA, RO, RS, RW, SA, SE, SG, SI, SK, SN, SV, TH, TN, TR, TT, TW, TZ, US, UY, UZ, VN, ZA | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |
| Available in preview | AO, AZ, BD, BR, BT, DZ, GA, GE, GI, HR, ID, IN, KZ, LA, LI, MY, MZ, NE, SM | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |
| Cross-border payouts | Where the platform qualifies, it can pay out connected accounts in their local currencies; "Stripe determines if your platform meets the criteria to support cross-border payouts." | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |
| Cross-border transfers | Supported on the payments balance only between the US, Canada, UK, EEA and Switzerland; otherwise platform and connected account must be in the same region, and unsupported crossings return an error. | [Account capabilities](https://docs.stripe.com/connect/account-capabilities) |
| Custom accounts: platform countries | Platforms in Australia, Austria, Belgium, Brazil, Bulgaria, Canada, Cyprus, Czech Republic, Denmark, Estonia, Finland, France, Germany, Greece, Hong Kong, Hungary, India, Ireland, Italy, Japan, Latvia, Lithuania, Luxembourg, Malta, Mexico, the Netherlands, New Zealand, Norway, Poland, Portugal, Romania, Singapore, Slovakia, Slovenia, Spain, Sweden, Switzerland, Thailand, the UK and the US "can create Custom accounts for any country Stripe supports". | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |
| UAE restriction | Platforms in the UAE "can only use Custom connected accounts based in the UAE" with `destination_charges` and separate charges and transfers; destination charges using `on_behalf_of` are not yet supported for UAE platforms. | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |
| No self-serve Custom accounts | UAE, India and Thailand platform users can't self-serve Custom connected accounts; onboarding requires contacting Stripe. | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |
| Mexico review | Platforms outside Mexico that create Mexican Custom accounts as settlement merchants require further review. | [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) |
| Payout schedule presets | Brazil and India: always automatic and daily. Japan: daily unavailable, default manual. Thailand: default daily automatic. | [Receive payouts](https://docs.stripe.com/payouts) |
| Currency/bank locality | "In most cases, bank accounts must be located in the country where the settlement currency is an official currency." | [Receive payouts](https://docs.stripe.com/payouts) |
| Exhaustive legal/eligibility matrix | **NOT STATED** on these pages — availability is given as country lists plus the cross-border eligibility rule, not a per-country eligibility matrix. | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |

The lists above are a snapshot of the page as served on 2026-12-08 and can change.

---

## 9. Authoritative read-back per object

| Operation | What the write response gives you | Authoritative retrieve | Fields that carry the settled truth | Why the write response isn't enough | Source |
|---|---|---|---|---|---|
| PaymentIntent | A PaymentIntent object; create returns `requires_payment_method`; capture returns `status="succeeded"` when capturable | GET /v1/payment_intents/:id (secret key; a publishable key returns only a subset of properties) | `status`, `amount_received`, `amount_capturable`, `latest_charge` | `status` can still move after the call (`processing`, async methods, `requires_capture`); `amount_received` is the captured figure | [Retrieve](https://docs.stripe.com/api/payment_intents/retrieve), [Object](https://docs.stripe.com/api/payment_intents/object), [Lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) |
| Payment settlement (charge level) | — | GET /v1/charges/:id (or expand `latest_charge`) | `captured`, `amount_captured`, `amount_refunded`, `refunded`, `status` (`succeeded`/`pending`/`failed`), `balance_transaction` | `amount_captured` reflects partial capture; `refunded` stays false on partial refunds | [Charge object](https://docs.stripe.com/api/charges/object) |
| Balance impact (ledger) | — | GET /v1/balance_transactions/:id (or expand `balance_transaction`) | `status` (`available` or `pending`), `available_on`, `amount`, `fee`, `net` | This is the object that says when money actually becomes available | [Balance Transaction object](https://docs.stripe.com/api/balance_transactions/object) |
| Refund | A Refund object | GET /v1/refunds/:id | `status`, `failure_reason`, `failure_balance_transaction`, `balance_transaction` | Refunds move `requires_action` → `pending` → `succeeded`, or to `failed`/`canceled` later | [Create](https://docs.stripe.com/api/refunds/create), [Object](https://docs.stripe.com/api/refunds/object), [Refunds guide](https://docs.stripe.com/refunds) |
| Transfer | A Transfer object with no status field | GET /v1/transfers/:id | `balance_transaction`, `reversed`, `amount_reversed`, `destination_payment`; read `destination_payment` on the connected account with `Stripe-Account` | Create success only means "no initial errors"; settlement is the balance transaction and the connected account's payment | [Create](https://docs.stripe.com/api/transfers/create), [Object](https://docs.stripe.com/api/transfers/object) |
| Payout | A Payout object, initially `pending` | GET /v1/payouts/:id | `status`, `arrival_date`, `failure_code`, `failure_message`, `failure_balance_transaction`, `balance_transaction` | Create always starts `pending`; status later moves to `in_transit`, `paid`, `failed` or `canceled` | [Create](https://docs.stripe.com/api/payouts/create), [Object](https://docs.stripe.com/api/payouts/object) |
| Connected account eligibility | Account object from create/update | GET /v1/accounts/:id | `payouts_enabled`, `charges_enabled`, `details_submitted`, `capabilities.transfers`, `requirements.disabled_reason`, `settings.payouts.schedule` | Capabilities and requirements change after onboarding and verification | [Account object](https://docs.stripe.com/api/accounts/object) |

---

## 10. Surprises and traps

1. **A payout can report `paid` and later flip to `failed`.** Documented twice: status changes to `failed` or `canceled` within 5 business days, and "Some payouts that fail might initially show as `paid`, then change to `failed`" — the guide adds that a failing payout's status "can initially appear as `paid`, but then change to `failed` within 5 business days". Treating `payout.paid` as final is unsafe. ([Payout object](https://docs.stripe.com/api/payouts/object), [Receive payouts](https://docs.stripe.com/payouts))

2. **A Transfer has no `status` field at all.** A successful create means only "no initial errors"; the read-back surface is `balance_transaction` (platform balance) plus `destination_payment` (the payment the connected account received). Any integration that polls a transfer for a status is polling a field that doesn't exist. ([Create a transfer](https://docs.stripe.com/api/transfers/create), [Transfer object](https://docs.stripe.com/api/transfers/object))

3. **Idempotency protection expires, and expiry re-executes.** Keys are retained "at least 24 hours" and can be removed after; reusing a pruned key "can execute a new request". The documented retry window is the first 24 hours only; after that, reconcile instead of retrying. ([advanced error handling](https://docs.stripe.com/error-low-level), [idempotent requests](https://docs.stripe.com/api/idempotent_requests))

4. **Idempotency caches failures as well as successes.** In API v1 a retry with the same key replays the cached `500`, and a cached `400` returns the same error. But errors raised before execution — invalid parameters, invalid API key, rate limiting — are not cached, so those are safe to retry. ([idempotent requests](https://docs.stripe.com/api/idempotent_requests), [advanced error handling](https://docs.stripe.com/error-low-level))

5. **Reusing a key with different parameters is an error, not a new request.** Changing the amount and keeping the key fails; the documented path is a new key only after establishing the original didn't succeed. ([advanced error handling](https://docs.stripe.com/error-low-level))

6. **Refunds are not documented as idempotent.** The only documented duplicate protection is the generic `Idempotency-Key` on POST; the refunds guide treats multiple refunds against one charge as normal, so an unkeyed retry is a second refund up to the remaining amount. ([Create a refund](https://docs.stripe.com/api/refunds/create), [idempotent requests](https://docs.stripe.com/api/idempotent_requests))

7. **Refund `canceled` is a failure state.** "As cancellations are a type of refund failure", the object carries `failure_reason` and `failure_balance_transaction`. Counting `canceled` as neutral will misstate refund outcomes. ([Refund and cancel payments](https://docs.stripe.com/refunds))

8. **A refund can sit `pending` because of your own balance.** Card refunds use the available balance (not pending amounts); if it's short, Stripe holds the refund pending until the balance is sufficient, while "refunds for other payment method types will fail". ([Refund and cancel payments](https://docs.stripe.com/refunds))

9. **You cannot refund an uncaptured PaymentIntent.** At `requires_capture` the charge is uncaptured and can't be refunded directly — the documented action is to cancel the PaymentIntent. ([Refund and cancel payments](https://docs.stripe.com/refunds))

10. **The capture window closes silently.** Uncaptured PaymentIntents are cancelled after 7 days by default, and an authorization sitting at `requires_capture` is a hold, not money. ([Capture a PaymentIntent](https://docs.stripe.com/api/payment_intents/capture), [Create a PaymentIntent](https://docs.stripe.com/api/payment_intents/create))

11. **Sandboxes can be more permissive than live.** "Sandboxes might not enforce some capabilities" and may let an account perform capability-dependent actions while `capabilities.transfers` is not `active` — a green test run does not prove live eligibility. ([Account capabilities](https://docs.stripe.com/connect/account-capabilities))

12. **Test-mode payouts never reach a bank, and some test data is Dashboard-blocked.** Test payouts simulate live ones without bank processing, and test bank/debit numbers can't be entered in the Dashboard on a live-mode connected account. ([Receive payouts](https://docs.stripe.com/payouts))

13. **Old keys can be silently limited.** A key unused for transfers, payouts or payout-destination updates for over 180 days may have access limited, and cannot create payouts or transfers until restored. ([API keys](https://docs.stripe.com/keys))

14. **v1 and v2 idempotency are different products.** v1 replays the stored status code and body for at least 24 hours; v2 uses a 30-day window and retries failed or partially failed work to completion rather than replaying blindly. Mixing guidance across versions produces wrong retry logic. ([idempotent requests](https://docs.stripe.com/api/idempotent_requests), [advanced error handling](https://docs.stripe.com/error-low-level))

15. **Payout eligibility is three separate gates, not one.** A payout needs balance coverage (else "Insufficient Funds"), an amount at or above the per-country minimum, and `payouts_enabled` true; for Dashboard-access accounts `details_submitted` must also be true. ([Create a payout](https://docs.stripe.com/api/payouts/create), [Receive payouts](https://docs.stripe.com/payouts), [Account object](https://docs.stripe.com/api/accounts/object))

---

## 11. Not stated / open items

| Item | Status | Where checked |
|---|---|---|
| Exhaustive list of operations unavailable in test mode | **NOT STATED** — only IC+ pricing and platform↔connected-account sandbox links are listed | [Sandboxes](https://docs.stripe.com/sandboxes) |
| Whether POST /v1/refunds is idempotent independent of a key | **NOT STATED** | [Create a refund](https://docs.stripe.com/api/refunds/create), [Refund and cancel payments](https://docs.stripe.com/refunds) |
| Printed RAK permission label per resource for Refunds, Transfers, Payouts | **NOT STATED** — only the PaymentIntents example is printed; the rest follow the GET=read / POST=write rule | [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys) |
| Per-value money semantics for refund `pending` on non-card methods | **NOT STATED** in detail; the guide gives `requires_action` transitions and the insufficient-balance pending case | [Refund and cancel payments](https://docs.stripe.com/refunds) |
| A per-country Connect eligibility matrix | **NOT STATED** — availability is a country list plus cross-border rules | [How Connect works](https://docs.stripe.com/connect/how-connect-works) |
| Whether Transfer creation is retriable without an idempotency key | **NOT STATED** — the generic POST idempotency rule applies | [Create a transfer](https://docs.stripe.com/api/transfers/create) |
| Connect platform sandbox ↔ connected account sandbox connections | Documented as unavailable (listed above) | [Sandboxes](https://docs.stripe.com/sandboxes) |

---

## 12. Source index (all accessed 2026-12-08)

API reference: [PaymentIntent create](https://docs.stripe.com/api/payment_intents/create) · [confirm](https://docs.stripe.com/api/payment_intents/confirm) · [capture](https://docs.stripe.com/api/payment_intents/capture) · [retrieve](https://docs.stripe.com/api/payment_intents/retrieve) · [PaymentIntent object](https://docs.stripe.com/api/payment_intents/object) · [Refund create](https://docs.stripe.com/api/refunds/create) · [Refund object](https://docs.stripe.com/api/refunds/object) · [Transfer create](https://docs.stripe.com/api/transfers/create) · [Transfer object](https://docs.stripe.com/api/transfers/object) · [Payout create](https://docs.stripe.com/api/payouts/create) · [Payout object](https://docs.stripe.com/api/payouts/object) · [Account object](https://docs.stripe.com/api/accounts/object) · [Charge object](https://docs.stripe.com/api/charges/object) · [Balance Transaction object](https://docs.stripe.com/api/balance_transactions/object) · [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)

Guides: [PaymentIntent lifecycle](https://docs.stripe.com/payments/paymentintents/lifecycle) · [Advanced error handling](https://docs.stripe.com/error-low-level) · [Refund and cancel payments](https://docs.stripe.com/refunds) · [Receive payouts](https://docs.stripe.com/payouts) · [Payouts to connected accounts](https://docs.stripe.com/connect/payouts-connected-accounts) · [Account capabilities](https://docs.stripe.com/connect/account-capabilities) · [How Connect works](https://docs.stripe.com/connect/how-connect-works) · [Custom connected accounts](https://docs.stripe.com/connect/custom-accounts) · [Sandboxes](https://docs.stripe.com/sandboxes) · [Testing](https://docs.stripe.com/testing) · [API keys](https://docs.stripe.com/keys) · [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys)
