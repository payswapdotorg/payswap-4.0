**P8 write-path facts · retrieved 2026-12-08 · backs [p8/provider-matrix.md](../p8/provider-matrix.md) · research evidence, not an acceptance record**

# PayPal payment-write operations — official documentation research

**Research date / access date:** 2026-12-08. **Scope:** Orders v2 (create, capture), idempotency, Refunds v2, Payouts v1, sandbox, OAuth2 scopes, country/currency limits, read-back endpoints, capture timing.

**Evidence tier.** Every fact below comes from PayPal's own developer documentation: the API reference pages and the OpenAPI 3 schemas those pages publish. PayPal states on each reference page that "the JSON and YAML schema are the preferred, authoritative source for exact parameters, request/response shapes, and validation rules" ([Orders v2 reference](https://developer.paypal.com/api/orders/v2/), accessed 2026-12-08). No third-party sources, blogs or forum posts were used. Where the docs are silent, the row says **NOT STATED**; nothing is inferred. The "Surprises and traps" section is analysis built only on the cited facts.

**Reading the citations.** Each table row carries the specific documentation URL; every URL in this file was accessed on 2026-12-08.

---

## 1. Orders v2

### 1.1 Endpoints and required inputs

| Operation | Method and path | Required inputs | Documented behaviour |
|---|---|---|---|
| Create order | `POST /v2/checkout/orders` | Body required. `intent` (enum `CAPTURE`, `AUTHORIZE`) and `purchase_units` (array, 1–10 entries). Each purchase unit requires `amount`, and `amount` requires `currency_code` + `value`. | `201 Created`. Default response is minimal (ID, status, HATEOAS links); full resource only with header `Prefer: return=representation`. |
| Capture order | `POST /v2/checkout/orders/{id}/capture` | Path `id` (1–36 chars, pattern `^[A-Z0-9]+$`). Body is optional; the only body field is `payment_source`. | "To successfully capture payment for an order, the buyer must first approve the order or a valid payment_source must be provided in the request." `201` on first success, `200` on idempotent replay, `202` when handled asynchronously, `207` for mixed multi-unit outcomes. |
| Show order details | `GET /v2/checkout/orders/{id}` | Path `id`. | Returns the order resource, including `status` and `purchase_units[].payments.captures[].status`. |

Sources: [Create order](https://developer.paypal.com/api/orders/v2/orders-create), [Capture order](https://developer.paypal.com/api/orders/v2/orders-capture), [Show order details](https://developer.paypal.com/api/orders/v2/orders-get), [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json).

Additional documented constraints:

- Order `intent=AUTHORIZE` "is not supported when you have more than one `purchase_unit` within your order" ([Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json)).
- "After you create an order, you have 3 hours to capture or modify that order. The order will remain in the `CREATED` state for only 3 hours. You can extend it up to 72 hours based on your use case." ([Orders guide](https://developer.paypal.com/whats-an-order)).
- Capture body is not required: the guide's sample capture sends an empty JSON body and receives `status: COMPLETED` ([Orders guide](https://developer.paypal.com/whats-an-order)).

### 1.2 Order `status` enum

Source for all rows: [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json) (`order_status`).

| Value | Documented meaning |
|---|---|
| `CREATED` | "The order was created with the specified context." |
| `SAVED` | Order saved and persisted; stays in progress until a capture with `final_capture = true` is made for all purchase units. |
| `APPROVED` | "The customer approved the payment through the PayPal wallet or another form of guest or unbranded payment." |
| `VOIDED` | "All purchase units in the order are voided." |
| `COMPLETED` | Intent completed and a `payments` resource created. Explicit warning: check `purchase_units[].payments.captures[].status` before fulfilling — a completed order can mean authorized, captured, or declined. |
| `PAYER_ACTION_REQUIRED` | Payer must act (e.g. 3DS); redirect to the `payer-action` HATEOAS link. |

### 1.3 Capture `status` enum (the field that matters for money)

Source for all rows: [Capture order reference](https://developer.paypal.com/api/orders/v2/orders-capture) / [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json) (`capture_status.status`).

| Value | Documented meaning |
|---|---|
| `COMPLETED` | "The funds for this captured payment were credited to the payee's PayPal account." |
| `DECLINED` | "The funds could not be captured." |
| `PARTIALLY_REFUNDED` | "An amount less than this captured payment's amount was partially refunded to the payer." |
| `PENDING` | "The funds for this captured payment was not yet credited to the payee's PayPal account. For more information, see `status.details`." |
| `REFUNDED` | "An amount greater than or equal to this captured payment's amount was refunded to the payer." |
| `FAILED` | "There was an error while capturing payment." |

### 1.4 `status_details.reason` (why a capture is `PENDING` or declined)

Source for all rows: [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json) (`capture_status_details.reason`). The schema describes this field as "The reason why the captured payment status is `PENDING` or `DENIED`."

| Reason | Documented meaning (condensed) |
|---|---|
| `BUYER_COMPLAINT` | Payer opened a dispute on this capture. |
| `CHARGEBACK` | Funds reversed after the payer disputed the capture with the card issuer. |
| `ECHECK` | "The payer paid by an eCheck that has not yet cleared." |
| `INTERNATIONAL_WITHDRAWAL` | Merchant must accept or deny the payment in the PayPal account. |
| `OTHER` | No specific reason available. |
| `PENDING_REVIEW` | "The captured payment is pending manual review." |
| `RECEIVING_PREFERENCE_MANDATES_MANUAL_ACTION` | Payee has not set receiving preferences (typically a currency mismatch with the primary holding currency). |
| `REFUNDED` | "The captured funds were refunded." |
| `TRANSACTION_APPROVED_AWAITING_FUNDING` | Payer must send funds; generally manual EFTs. |
| `UNILATERAL` | "The payee does not have a PayPal account." |
| `VERIFICATION_REQUIRED` | "The payee's PayPal account is not verified." |
| `DECLINED_BY_RISK_FRAUD_FILTERS` | Risk filter set by the payee failed. |

---

## 2. Idempotency (`PayPal-Request-Id`)

Primary source: [Idempotency](https://developer.paypal.com/api/rest/reference/idempotency/) ("Last updated: May 4, 2026"), plus each API's schema for per-endpoint support.

| Question | Documented answer |
|---|---|
| Header name and purpose | `PayPal-Request-Id`: "a unique user-generated ID that the server stores for a period of time" to enforce idempotency on REST `POST` calls. |
| Which APIs support it | "Not all APIs support this header." The doc directs readers to the individual API reference for support and storage duration. Orders v2 capture, refunds and payout creation all list the header as an optional parameter in their schemas. |
| Uniqueness rule | "The `PayPal-Request-Id` header value must be unique for both each request and an API call type." |
| Recommended format | UUID, "because it meets the 38 single-byte character limit." Note the schemas allow far longer: max 10,000 chars for Orders v2 and Payments v2, max 1,000 for Payouts v1. |
| Retention window — Orders v2 | **NOT STATED.** The Orders v2 schema describes the header only as "A unique ID identifying the request header for idempotency purposes"; no duration is given. |
| Retention window — Payments v2 / refunds | **NOT STATED.** Same one-line description, no duration. |
| Retention window — Payouts v1 | "The server stores keys for 30 days." ([Payouts v1 schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json)) |
| Server behaviour on duplicate | "when you include a previously specified `PayPal-Request-Id` header in a request, PayPal returns the latest status of the previous request that used that same header." |
| Server behaviour when header omitted | "when you omit the `PayPal-Request-Id` header from a request, PayPal duplicates the request." |
| Two simultaneous requests, same ID | "PayPal processes the first request and might fail the second request." The Payouts guide adds that the second "fails with an error indicating the duplicate key." |
| What a replay returns | "PayPal provides the status of a request at the current time and not the status of the original request." |
| HTTP status on replay | Capture: `201` for a non-idempotent success, `200` "If a duplicate response is retried". Refund lists both `200` and `201` as success codes; its schema example is literally named "Refund Captured Payment - 200 idempotent response". |
| Retry guidance | Retry idempotent calls that fail with network timeouts or HTTP `5xx` "for as long as the server stores the ID." |
| Separate dedupe mechanism (payouts) | `sender_batch_id` is independent of the header: reusing one from the last 30 days is rejected, with a HATEOAS link to the original payout. |

---

## 3. Refunds v2

| Item | Documented answer |
|---|---|
| Endpoint | `POST /v2/payments/captures/{capture_id}/refund` ([Refund captured payment](https://developer.paypal.com/api/payments/v2/captures-refund)). |
| Scope | `https://uri.paypal.com/services/payments/refund` ([Payments v2 schema](https://developer.paypal.com/api/payments/v2/schema.json)). |
| Request body | Optional (`requestBody.required = false`). "For a full refund, include an empty request body. For a partial refund, include an `amount` object in the request body." |
| Partial refund support | Yes. `amount`: "To refund a portion of the captured amount, specify an amount. If amount is not specified, an amount equal to `captured amount - previous refunds` is refunded. The amount must be a positive number and in the same currency as the one in which the payment was captured." |
| Over-refund behaviour | Documented error `REFUND_AMOUNT_EXCEEDED`; the guide instructs: "Check the refund amount doesn't exceed original payment or remaining refundable balance." |
| Refund `status` enum | `CANCELLED`, `FAILED`, `PENDING`, `COMPLETED` ([refund_status](https://developer.paypal.com/api/payments/v2/schema.json)). |
| Meaning of each refund status | **NOT STATED.** The schema gives only "The status of the refund." with no per-value descriptions, and no page fetched describes them. |
| `status_details.reason` | Only one documented value: `ECHECK`, described as "The reason why the refund has the `PENDING` or `FAILED` status." |
| Accepts a request id | Yes. The endpoint's parameter list includes `PayPal-Request-Id` (via `#/components/parameters/paypal_request_id`). Retention window: **NOT STATED**. |
| Success codes | `200` and `201` both documented as successful refund responses. |
| Time window to refund | "Process refunds within 180 days of the original capture date. Your customer's bank may have shorter windows." ([Refund a payment](https://developer.paypal.com/checkout/refund-payment)). |
| Processing time | "In sandbox mode, refunds complete instantly. In production, customers see refunds in their account within 3-5 business days, though timing varies by payment method." (same page). |
| Read-back | `GET /v2/payments/refunds/{refund_id}` → `status`, `status_details.reason` ([Show refund details](https://developer.paypal.com/api/payments/v2/refunds-get)). |

Why a refund can be `PENDING`: the webhook reference states `PAYMENT.REFUND.PENDING` "occurs when an `eCheck`-based refund takes a couple of days to process the refund from the merchant's bank account" ([Webhook event names](https://developer.paypal.com/api/rest/webhooks/event-names)).

---

## 4. Payouts v1

### 4.1 Endpoint and request body

`POST /v1/payments/payouts` — "Creates a batch payout. In the JSON request body, pass a `sender_batch_header` and an `items` array." ([Payouts v1 reference](https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-post); [schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json))

| Body element | Required | Documented notes |
|---|---|---|
| `sender_batch_header` | Yes (object) | Header for the batch. Its own fields are all optional at schema level, including `sender_batch_id`, `recipient_type`, `email_subject`, `email_message`, `note`. |
| `items` | Yes (array, 1–15,000) | One entry per recipient. |
| `items[].amount` | Yes | Currency + value. Can be a currency different from the recipient's; PayPal converts and applies fees. |
| `items[].receiver` | Yes | Email, phone, PayPal ID, or Venmo handle, matching `recipient_type`. |
| `items[].recipient_type` | No | `EMAIL` (default), `PHONE`, `PAYPAL_ID`, `USER_HANDLE`. |
| `items[].sender_item_id` | No | Sender-side tracking ID, max 63 chars. |
| `items[].recipient_wallet` | No | `PAYPAL` (default) or `Venmo`. |
| `items[].note`, `purpose`, `notification_language`, `alternate_notification_method` | No | Item-level metadata. |

Documented request-level behaviours:

- The `201` response returns the payout ID, and "If the initial scan that checks for syntax errors, missing or duplicated keywords, and more succeeds, the `batch_status` is `PENDING`." The same paragraph warns: "The API does not immediately validate some payout item values, such as the receiver phone numbers."
- Duplicate protection: reusing a `sender_batch_id` from the last 30 days is rejected; on HTTP `5nn` you can safely retry with the same `sender_batch_id`.
- "The Payouts API does not support build notation (BN) codes."
- Rate limit: 400 POST requests per minute, HTTP `429 RATE_LIMIT_REACHED` beyond that ([Use Payouts API](https://developer.paypal.com/api/payouts)).

### 4.2 Batch `batch_status` enum

Source for all rows: [Payouts v1 schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json) (`batch_enum`).

| Value | Documented meaning |
|---|---|
| `DENIED` | Payout requests denied and not processed; check error messages. |
| `PENDING` | "Your payout requests were received and will be processed soon." |
| `PROCESSING` | Received and now being processed. |
| `SUCCESS` | Batch processed and completed; "Check the status of each item for any holds or unclaimed transactions." |
| `CANCELED` | "The payouts file that was uploaded through the PayPal portal was cancelled by the sender." |

### 4.3 Item `transaction_status` enum

Source for all rows: [Payouts v1 schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json) (`transaction_enum`).

| Value | Documented meaning (condensed) |
|---|---|
| `SUCCESS` | Funds credited to the recipient's account. |
| `FAILED` | Request failed; funds not deducted from the sender. |
| `PENDING` | Submitted and being processed. |
| `UNCLAIMED` | Recipient has no PayPal account; funds returned if unclaimed after 30 days. |
| `RETURNED` | Funds returned (unclaimed, or sender cancelled). |
| `ONHOLD` | Request under review and on hold. |
| `BLOCKED` | Request blocked. |
| `REFUNDED` | Recipient (verified business account) refunded the payout. |
| `REVERSED` | "This payout request was reversed. This status is specific to web uploads." |

Note: for `POST /v1/payments/payouts-item/{payout_item_id}/cancel`, "the only possible `transaction_status` value is `RETURNED`" (same schema).

### 4.4 Eligibility to call Payouts

| Requirement | Documented statement |
|---|---|
| Account type | "To use PayPal Payouts, you need a verified PayPal business account." ([Set up accounts for payouts](https://developer.paypal.com/payouts/use-payouts/set-up)). |
| Activation | "Request payouts activation: Contact PayPal support to enable Payouts on your account." (same page). |
| Verification steps | Identity verification, email verification, and a linked bank account or credit card (same page). |
| Funding | The account must hold sufficient funds; auto-funding is recommended (same page). |
| Country | The merchant's country must have a feature set that includes sending (see §7). |
| Sandbox | Developer account creates a sandbox environment with a business account (to send) and personal account (to receive); an app of type `Merchant` is created under Apps & Credentials (same page). |

---

## 5. Sandbox

| Item | Documented answer |
|---|---|
| Sandbox REST base URL | `https://api-m.sandbox.paypal.com` — used in every sample and listed as the server in the Orders v2 and Payouts v1 schemas. |
| Live REST base URL | `https://api-m.paypal.com`. Go-live instruction: "Change the base URL for all your REST API calls from `https://api-m.sandbox.paypal.com` to `https://api-m.paypal.com`." ([Test and go live](https://developer.paypal.com/api/payouts/test-go-live)). |
| Token endpoint (sandbox) | `POST https://api-m.sandbox.paypal.com/v1/oauth2/token` ([Get started with REST](https://developer.paypal.com/api/rest)). |
| Where to get sandbox client ID/secret | Developer Dashboard → **Apps & Credentials** → the pre-existing **Default Application** (or **Create App**) → copy client ID and client secret (same page). |
| Sandbox business and personal accounts | By default a developer account has 2 sandbox accounts: "a personal account for buying and a business account for selling." Login details: **Testing Tools → Sandbox Accounts → View/Edit Account** (same page). |
| Sandbox account email formats | Personal: `sb-[random-string]@personal.example.com`; business: `sb-RANDOM-STRING@business.example.com` ([Sandbox accounts](https://developer.paypal.com/sandbox-testing/accounts)). |
| Sandbox site | `https://www.sandbox.paypal.com/` ([Sandbox testing guide](https://developer.paypal.com/sandbox-testing/overview)). |
| Documented sandbox gaps | Payouts `recipient_type=PHONE`: "The PayPal sandbox does not support the `PHONE` recipient type." ([Payouts v1 schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json)). |
| Features that do not apply to sandbox | "closing an account, issuing monthly statements, storing shipping preferences, and PayPal Shops support"; otherwise "the sandbox has the same PayPal API feature set as the live environment" ([Sandbox testing guide](https://developer.paypal.com/sandbox-testing/overview)). |
| Notifications | Sandbox email notifications "are *never* sent outside the sandbox environment"; they appear on the sandbox account's Notifications page ([Make test requests](https://developer.paypal.com/sandbox-testing/calls)). |
| Refund timing in sandbox | Refunds "complete instantly" in sandbox versus 3–5 business days in production ([Refund a payment](https://developer.paypal.com/checkout/refund-payment)). |
| Other operations unavailable in sandbox | **NOT STATED.** No page fetched lists any other API operation as sandbox-unavailable. |

---

## 6. Authentication and scopes

### 6.1 OAuth2 client-credentials token

| Item | Documented answer |
|---|---|
| Endpoint | `POST /v1/oauth2/token` (sandbox: `https://api-m.sandbox.paypal.com/v1/oauth2/token`). |
| Grant type | `grant_type=client_credentials`, sent as `application/x-www-form-urlencoded`. |
| Client authentication | HTTP Basic with `CLIENT_ID:CLIENT_SECRET`; the doc notes "Encode `CLIENT_ID:CLIENT_SECRET` in Base64 before sending it in the API call." |
| Response | `access_token`, `token_type: Bearer`, `expires_in` (sample shows `31668` seconds), plus the granted `scope` string and `app_id`. |
| Usage | Present the access token in the `Authorization` HTTP request header using the Bearer scheme; request a new token after expiry. |

Source: [Get started with PayPal REST APIs](https://developer.paypal.com/api/rest).

### 6.2 Scope required by each operation

Taken from each endpoint's `security` block in the published schemas.

| Operation | Scope(s) listed | Source |
|---|---|---|
| Create order, show order, update order | `https://uri.paypal.com/services/payments/payment` and `https://uri.paypal.com/services/payments/orders/deprecating-jssdk-migration-for-limited-merchants` | [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json) |
| Capture order | Same two scopes as above | [Capture order](https://developer.paypal.com/api/orders/v2/orders-capture) |
| Show captured payment | `https://uri.paypal.com/services/payments/payment/authcapture` | [Payments v2 schema](https://developer.paypal.com/api/payments/v2/schema.json) |
| Refund captured payment; show refund | `https://uri.paypal.com/services/payments/refund` | [Payments v2 schema](https://developer.paypal.com/api/payments/v2/schema.json) |
| Create batch payout; show batch; show item; cancel item | `https://uri.paypal.com/payments/payouts` | [Payouts v1 schema](https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json) |

Note: the Orders v2 reference page displays the same two scopes for capture, including the JSSDK-migration scope whose name suggests a limited-merchant migration; the schema lists both with no conditional wording, so both are reported as listed.

---

## 7. Country, account and currency restrictions

| Topic | Documented answer |
|---|---|
| Business account requirement (REST generally) | PayPal's warning lists two reasons a PayPal Business account is needed: going live with integrations, and testing integrations outside the US ([Get started with REST](https://developer.paypal.com/api/rest)). |
| Business account requirement (Payouts) | Verified PayPal business account plus Payouts activation (§4.4). |
| Payout country coverage | Standard Payouts: "96" supported countries and regions ([Payouts overview](https://developer.paypal.com/payouts/overview)). Contradiction: the Payouts FAQ says "Payouts are supported in over 156 countries in over 23 currencies" ([Payouts FAQ](https://developer.paypal.com/payouts/faqs)). |
| Who can receive | All countries in the feature-set table can receive and withdraw. Four feature sets: "Send, receive, and withdraw"; "Send, receive, and withdraw in local currency"; "Fully localized"; "Receive and withdraw" — the last means "Merchants cannot send payouts from this country." ([Countries and supported features](https://developer.paypal.com/payouts/supported-features)). |
| Send-ineligible examples | `IN` (India) and `MX` (Mexico) are listed as "Receive and withdraw" only (same page). |
| Venmo restriction | "You can use Venmo as a payout method only for recipients in the United States." (same page). |
| Currency — Brazil | `BRL`: supported "as a payout and balance for in-country PayPal accounts only"; cross-border recipients get conversion with PayPal's spread. |
| Currency — Malaysia | `MYR`: Malaysian users can send MYR to Malaysian users and other currencies to all users; "cannot send payouts that require exchange to or from `MYR`". |
| Currency — China, Colombia, Monaco | `CNY`: PayPal China Platform receives cross-border payouts settling in CNY. `COP` / `EUR`: cross-border payouts only. |
| Currency conversion exclusions | Not available for payouts to China, India, South Korea, Taiwan, Thailand, Turkey; the Caribbean list (e.g. Bahamas, Bermuda, Cayman Islands, Jamaica); and much of Latin America (e.g. Argentina, Chile, Colombia, Peru, Uruguay). For the Caribbean and Latin America, "you can send payouts in `USD`". |
| Currencies supported for automatic conversion | 20 listed: AUD, CAD, EUR, MXN, GBP, USD, CHF, SEK, PLN, NOK, HUF, DKK, CZK, ILS, HKD, NZD, IDR, PHP, JPY, SGD (same page). |
| Orders currency restriction | **NOT STATED** beyond `amount.currency_code` being required and the reference to PayPal's currency-codes list for decimal precision ([Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json)). |

---

## 8. Authoritative read-back per operation

Write responses can be minimal and can precede settlement. The table gives the GET call and field to trust.

| Operation | Write response (what it tells you) | Read-back endpoint | Field(s) to trust |
|---|---|---|---|
| Create order | `201`, minimal by default: ID, status, links. `status` reflects order state only and says nothing about money. | `GET /v2/checkout/orders/{id}` | `status` plus `purchase_units[].payments.captures[].status` — the schema explicitly warns an order `COMPLETED` can mean authorized, captured, or declined. |
| Capture order | `201` (or `200` replay) with captured payment details; may be minimal unless `Prefer: return=representation`. | `GET /v2/payments/captures/{capture_id}` | `status` and `status_details.reason`. |
| Refund | `201`/`200` with refund details; refund can still move to `PENDING`/`FAILED`. | `GET /v2/payments/refunds/{refund_id}` | `status`, `status_details.reason` (only `ECHECK` documented). |
| Create payout batch | `201` with `payout_batch_id`; `batch_status` is `PENDING` by design after the initial syntax scan. | `GET /v1/payments/payouts/{payout_batch_id}` | `batch_header.batch_status`, and `items[].transaction_status` in the same response. |
| Payout item | No item-level write call; items are created with the batch. | `GET /v1/payments/payouts-item/{payout_item_id}` | `transaction_status`. |

Sources: [Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json), [Payments v2 schema](https://developer.paypal.com/api/payments/v2/schema.json), [Payouts v1 reference](https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-get), [Show payout item details](https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-item-get).

Event-driven alternative (documented, not a GET): `PAYMENT.CAPTURE.PENDING` / `COMPLETED` / `DECLINED` (Payments v2), `PAYMENT.REFUND.PENDING` / `FAILED`, `PAYMENT.PAYOUTSBATCH.*`, `PAYMENT.PAYOUTS-ITEM.*`. Caveat: "The `PAYOUTSBATCH` webhooks do not contain item-related information" ([Webhook event names](https://developer.paypal.com/api/rest/webhooks/event-names)).

---

## 9. Is capture synchronous, and how does a `PENDING` capture finish?

| Question | Documented answer |
|---|---|
| Is the capture call synchronous? | The endpoint is documented to return the captured payment on success (`201`), but the API reference also defines `202 Accepted`: "The request has been accepted for processing, but the processing has not been completed yet… the request is valid and will be handled asynchronously." So asynchronous handling is explicitly documented; a blanket "synchronous" claim is **NOT STATED**. |
| Can a capture return `PENDING`? | Yes. `PENDING` is in the capture `status` enum: "The funds for this captured payment was not yet credited to the payee's PayPal account." |
| What makes it `PENDING`? | `status_details.reason`, e.g. `ECHECK`, `PENDING_REVIEW`, `RECEIVING_PREFERENCE_MANDATES_MANUAL_ACTION`, `UNILATERAL`, `VERIFICATION_REQUIRED` (§1.4). |
| How does it later become final? | The documented state transitions are signalled by the capture webhooks: `PAYMENT.CAPTURE.PENDING` means "payment initiation was successful but payment completion is still pending. Do not fulfill the order until payment completion is successful"; then `PAYMENT.CAPTURE.COMPLETED` ("then fulfill the order") or `PAYMENT.CAPTURE.DENIED` ("then cancel fulfilling the order") ([Checkout webhooks](https://developer.paypal.com/payment-methods/webhooks)). `GET /v2/payments/captures/{capture_id}` returns the current `status` and `status_details.reason`. |
| How long until it resolves? | **NOT STATED.** No page fetched gives a timeout, SLA, or maximum pending duration for a card/wallet capture. |
| Multi-unit orders | `207 Multi-Status` when "one or more purchase units were processed successfully while others failed"; the body gives a per-unit result. |

---

## Surprises and traps

1. **Order `COMPLETED` does not mean paid.** The schema's own description says a completed order "can indicate a payment was authorized, an authorized payment was captured, or a payment was declined", and tells you to read `purchase_units[].payments.captures[].status` ([Orders v2 schema](https://developer.paypal.com/api/orders/v2/schema.json)). Fulfilling on order status alone is the classic failure mode.
2. **Idempotency retention is documented only for payouts.** The general page says "the server stores the ID for a period of time" and defers to the API reference; the Orders v2 and Payments v2 references give no duration, while Payouts says 30 days. Any assumed uniform window for orders or refunds is an assumption, not a documented value.
3. **A replay is not a cached response.** PayPal "provides the status of a request at the current time and not the status of the original request", and the HTTP code can differ (`200` instead of `201` on capture replay). Code that asserts `201` on every attempt will misclassify legitimate replays.
4. **`DECLINED` vs `DENIED` is inconsistent inside PayPal's own materials.** The capture enum value is `DECLINED`; the reason field is described as applying to "`PENDING` or `DENIED`"; the Payments v2 webhook is `PAYMENT.CAPTURE.DECLINED`, while `PAYMENT.CAPTURE.DENIED` belongs to the deprecated Payments v1 list. Matching on the string "DENIED" for v2 misses declines.
5. **`PENDING` is a first-class capture outcome, and the endpoint has a `202`.** The reference explicitly describes asynchronous handling, so a success branch alone does not cover the documented outcomes.
6. **Payouts are `PENDING` immediately by design.** A `201` from `POST /v1/payments/payouts` is not a completed payout: "the `batch_status` is `PENDING`" after the initial scan, and some item values (e.g. receiver phone numbers) are not validated at that point.
7. **Batch `SUCCESS` is not item success.** The enum tells you to "Check the status of each item for any holds or unclaimed transactions"; `UNCLAIMED` funds return after 30 days.
8. **Two different duplicate guards for payouts.** `PayPal-Request-Id` (30-day key storage) and `sender_batch_id` (30-day rejection with a link to the original) are separate mechanisms; relying on only one leaves a gap if the other is reused.
9. **Sandbox does not support phone payouts.** `recipient_type=PHONE` is explicitly unsupported in sandbox, so a sandbox-only test suite will never exercise that path.
10. **PayPal publishes two different payout country counts.** 96 countries on the overview and supported-features table versus "over 156 countries" in the FAQ. The feature-set table is the one that names countries and send/receive rights.
11. **Orders expire.** An order stays `CREATED` for 3 hours (extendable to 72 by request), so capture attempts after that window fall outside the documented order lifetime.
12. **Refund status values are undocumented.** `CANCELLED`, `FAILED`, `PENDING`, `COMPLETED` are listed with no per-value meaning; only the single reason `ECHECK` explains a pending/failed refund.
13. **Refund window is 180 days, but production visibility is 3–5 business days.** Sandbox completes refunds instantly, which hides the production delay from tests.
14. **Capture can be called with an empty body** — but only after buyer approval or with a `payment_source`; an empty body is not a substitute for approval.

---

## NOT STATED register

| Item | Status |
|---|---|
| `PayPal-Request-Id` retention window for Orders v2 and Payments v2/refunds | NOT STATED (payouts: 30 days). |
| Per-value meanings of refund `status` | NOT STATED. |
| Time for a `PENDING` capture to become final, or a maximum pending duration | NOT STATED. |
| Explicit "capture is synchronous" statement | NOT STATED; asynchronous `202` handling is documented instead. |
| Any sandbox-unavailable operation beyond payouts `PHONE` and the non-applicable account features | NOT STATED. |
| Orders currency restrictions beyond `currency_code` being required | NOT STATED. |
| Whether the two Orders scopes are alternatives or both mandatory | NOT STATED; both are listed on the endpoint. |

---

## Sources (all accessed 2026-12-08)

| Page | URL | Used for |
|---|---|---|
| Orders v2 reference | https://developer.paypal.com/api/orders/v2/ | Endpoint list, authoritative-schema statement |
| Create / capture / show order | https://developer.paypal.com/api/orders/v2/orders-create · https://developer.paypal.com/api/orders/v2/orders-capture · https://developer.paypal.com/api/orders/v2/orders-get | Inputs, 200/201/202/207, scopes, read-back |
| Orders v2 schema (JSON) | https://developer.paypal.com/api/orders/v2/schema.json | Required fields, enums, reasons, scopes |
| Orders guide | https://developer.paypal.com/whats-an-order | 3-hour order window, capture flow |
| Idempotency | https://developer.paypal.com/api/rest/reference/idempotency/ | Header semantics, replay behaviour |
| Payments v2 reference | https://developer.paypal.com/api/payments/v2/ | Refund/capture endpoint list |
| Refund captured payment | https://developer.paypal.com/api/payments/v2/captures-refund | Refund endpoint, headers |
| Show refund details | https://developer.paypal.com/api/payments/v2/refunds-get | Refund read-back |
| Payments v2 schema (JSON) | https://developer.paypal.com/api/payments/v2/schema.json | Refund body/status enums, scopes |
| Refund guide | https://developer.paypal.com/checkout/refund-payment | 180-day window, 3–5 day timing, sandbox instant |
| Payouts v1 reference | https://developer.paypal.com/api/payments.payouts-batch/v1 | Endpoint list, base URL |
| Create batch payout | https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-post | Body shape, 201/PENDING behaviour |
| Show payout batch / item | https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-get · https://developer.paypal.com/api/payments.payouts-batch/v1/payouts-item-get | Read-back endpoints |
| Payouts v1 schema (JSON) | https://developer.paypal.com/api/payments.payouts-batch/v1/schema.json | Enums, required fields, PHONE sandbox gap, 30-day key storage |
| Use Payouts API | https://developer.paypal.com/api/payouts | Request parameters, rate limit |
| Customize Payouts | https://developer.paypal.com/api/payouts/customize | Idempotency, sender_batch_id dedupe |
| Set up payouts | https://developer.paypal.com/payouts/use-payouts/set-up | Business account, activation, sandbox accounts |
| Countries and supported features | https://developer.paypal.com/payouts/supported-features | Country feature sets, currency rules |
| Payouts overview | https://developer.paypal.com/payouts/overview | 96 supported countries |
| Payouts FAQ | https://developer.paypal.com/payouts/faqs | Conflicting "156 countries" claim |
| Test and go live | https://developer.paypal.com/api/payouts/test-go-live | Sandbox → live base URL change |
| Sandbox testing guide / accounts / test requests | https://developer.paypal.com/sandbox-testing/overview · https://developer.paypal.com/sandbox-testing/accounts · https://developer.paypal.com/sandbox-testing/calls | Feature gaps, test accounts, notifications |
| Get started with REST | https://developer.paypal.com/api/rest | Token endpoint, credentials, business-account warning |
| Webhook event names | https://developer.paypal.com/api/rest/webhooks/event-names | Capture/refund/payout events, DENIED vs DECLINED |
| Checkout webhooks | https://developer.paypal.com/payment-methods/webhooks | PENDING → COMPLETED/DENIED handling |
