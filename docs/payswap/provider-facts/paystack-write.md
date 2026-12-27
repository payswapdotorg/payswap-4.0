**P8 write-path facts · retrieved 2026-12-08 · corrected against the live test-mode API 2026-12-11/12 (§12) and against Paystack documentation 2026-12-27 (§6 transfer reference length, §9 restricted keys) · backs [p8/provider-matrix.md](../p8/provider-matrix.md) · research evidence, not an acceptance record**

# Paystack payment-write operations — documented facts

Official Paystack developer documentation only. All URLs accessed **2026-12-08**. Where the docs are silent this file says **NOT STATED**; nothing is inferred.
Later retrievals and live observations are dated inline and collected in [§12](#12-live-verification-log-test-mode--sk_test_-key-no-real-funds). An observation is labelled as one and is never folded into a documented table as if the docs said it. One earlier entry of this file was wrong: §4 recorded no refund read-back endpoint (corrected 2026-12-12). One reader of this file was wrong too: the matrix's §5 said Paystack has no permission model until 2026-12-27, although §9 below had recorded restricted keys since 2026-12-08.
Two official hosts are in use: `paystack.com/docs/...` (guides + older reference, often without required flags) and `paystack.com/docs/v2/api/...` (newer reference with explicit `required` markers). Conflicts are quoted, not reconciled.

## 1. Initialize transaction

`POST https://api.paystack.co/transaction/initialize`
Source: https://paystack.com/docs/v2/api/transaction, https://paystack.com/docs/api/transaction/ (accessed 2026-12-08)

| Parameter | Required | Documented meaning |
|---|---|---|
| `email` | **Yes** | Customer's email address |
| `amount` | **Yes** | "Amount should be in smallest denomination of the currency" |
| `currency` | No | Enum `GHS KES NGN ZAR USD`; defaults to integration currency |
| `reference` | No | "Unique transaction reference. Only `-`, `.`, `=` and alphanumeric characters allowed." |
| `callback_url` | No | Overrides the dashboard callback URL for this transaction |
| `channels` | No | `card`, `bank`, `apple_pay`, `ussd`, `qr`, `mobile_money`, `bank_transfer`, `eft`, `capitec_pay`, `payattitude` |
| `plan` | No | Plan code; "would invalidate the value provided in `amount`" |
| `metadata` | No | JSON object of custom data |
| `split_code`, `subaccount`, `transaction_charge`, `bearer` | No | Split and subaccount controls |

The guide agrees: "Email and amount are required." (https://paystack.com/docs/payments/accept-payments/, accessed 2026-12-08)

**Observed live (test mode, 2026-12-11):** on one Ghanaian test business, `currency: KES` and `currency: ZAR` were refused — HTTP 403, `status: false`, `message: "Currency not supported by merchant"` — although both are in the documented enum. The enum says what the endpoint accepts; which of them one merchant can collect is merchant configuration, and **NOT STATED** is where that is configured. A restricted key's missing scope also answers 403 (§9), so the status code alone does not tell the two apart; the `message` does.

**Role of `reference`.** Unique transaction identifier, used by Verify and the timeline endpoint. Optional: if omitted, Paystack generates one and returns it as `data.reference`. Must be unique per integration. The docs never describe it as a general-purpose idempotency key.

| Submitting the same reference twice | Documented meaning | Documented solution |
|---|---|---|
| `Duplicate Transaction Reference` | "This transaction reference has already been used on this integration" | "use a unique reference for every transaction. Alternatively, leave the reference field blank and we'll auto-generate one for you" |
| `Duplicate charge request for reference` | "You passed the same reference while trying to initialize a transaction using the Inline or Popup method" | "Generate and pass a new transaction reference for every transaction" |

Source: https://paystack.com/docs/api/errors/transaction/ (accessed 2026-12-08). **NOT STATED:** the HTTP status code, and whether the original `authorization_url` appears in the error body.

## 2. Verify transaction and the `status` enum

`GET https://api.paystack.co/transaction/verify/{reference}`
Source: https://paystack.com/docs/payments/verify-payments/, https://paystack.com/docs/api/transaction/ (accessed 2026-12-08)

The envelope is `status` / `message` / `data`; the transaction state is `data.status`, not the top-level `status`.

| `data.status` | Documented meaning |
|---|---|
| `abandoned` | "The customer hasn't completed the transaction." |
| `failed` | "The transaction failed. For more information on why, refer to the message/gateway response." |
| `ongoing` | "The customer is currently trying to carry out an action... waiting on the customer to enter an otp or to make a transfer." |
| `pending` | "The transaction is currently in progress." |
| `processing` | "Same as `pending`, but for direct debit transactions." |
| `queued` | "The transaction has been queued to be processed later. Only possible on bulk charge transactions." |
| `reversed` | "The transaction was reversed. This could mean the transaction was refunded, or a chargeback was successfully logged for this transaction." |
| `success` | "The transaction was successfully processed." |

Complete published table: no `refunded` value (a refunded payment surfaces as `reversed`), no `cancelled`, no `expired`. The List Transactions `status` filter is narrower — `success failed abandoned reversed` on v2, only `failed success abandoned` on the older reference — so `pending`, `ongoing`, `processing` and `queued` cannot be filtered.

**Observed live, absent from the published table (test mode, 2026-12-11/12):** a paid transaction reads `reversal-pending` while a refund on it is in flight, and `reversed` once the refund is `processed`. §4's refund table names this state in its "Resulting transaction status" column ("Reversal Pending") without listing it as a `data.status` value. It is non-final in both directions — refund `processed` → `reversed`, refund `failed` → back to `success`. Observed for one GHS 10.00 test payment: refund created 2026-12-11T23:29:42Z; `reversal-pending` read at about 23:30Z; `refunded_at` 23:45:05Z; `reversed` read 2026-12-12T10:01Z. Whether the filter enum accepts it is **NOT STATED**.

**Observed live (test mode, 2026-12-11):** a freshly initialized, unpaid session reads `abandoned` at once, and the same session was paid at the hosted checkout afterwards. `abandoned` is the standing state of a payable session, not a verdict that it can no longer be paid.

## 3. Payment completion: initialize does not move money

Source: https://paystack.com/docs/payments/accept-payments/ (accessed 2026-12-08)

| Step | Called | What it proves |
|---|---|---|
| 1. Initialize | `POST /transaction/initialize` from the backend | Only that a checkout session exists. Response is `authorization_url`, `access_code`, `reference` — **no status field** |
| 2. Complete | Customer opens `authorization_url`, Popup `resumeTransaction(access_code)`, or an SDK | The customer is choosing a channel and authorizing payment |
| 3. Verify | `GET /transaction/verify/{reference}`, or `charge.success` webhook | Whether value may be delivered |

Quoted: "Every transaction includes a link that can be used to complete payment"; the response "contains an `access_code` parameter that's needed to complete the transaction"; "Just because the `callback_url` was visited doesn't prove that transaction was successful"; "call the Verify endpoint to confirm the status of the transactions before delivering value."

**The honest status between initialize and authorization: NOT STATED as a dedicated value.** Initialize has no status field and there is no `initialized` or `awaiting_payment` state. The closest defined states:

| Window | Closest status | Why |
|---|---|---|
| Customer never paid | `abandoned` | "The customer hasn't completed the transaction" |
| Customer mid-flow (OTP, transfer, USSD) | `ongoing` | Waiting on a customer action |
| Payment submitted, unsettled | `pending` / `processing` | "currently in progress" |

Saying initialize returns `pending` would be an inference; the docs do not say it.

## 4. Refunds

`POST https://api.paystack.co/refund`
Sources: https://paystack.com/docs/api/refund/, https://paystack.com/docs/payments/refunds/, https://paystack.com/docs/v2/api/refund (accessed 2026-12-08)

| Parameter | Required | Documented meaning |
|---|---|---|
| `transaction` | **Yes** | "Transaction reference or id" / "reference of a previously completed transaction" |
| `amount` | No | "in the subunit... defaults to original transaction amount... cannot be more than the original transaction amount" |
| `currency` | No | ISO code; enum `GHS KES NGN USD ZAR` |
| `customer_note` / `merchant_note` | No | Customer-facing / merchant-facing reason |

**Partial refunds:** supported. Omit `amount` for full, pass `amount` for partial; "The refund amount must not be more than the original transaction amount." v2 types `amount` as integer while the guide's example passes a string.

| Refund `status` | Documented description | Resulting transaction status |
|---|---|---|
| `pending` | "Refund initiated, waiting for response from the processor" | Reversal Pending |
| `processing` | "Refund has been received by the processor." | Reversal Pending |
| `failed` | "Refund cannot be processed. Your account is credited with refund amount." | Success |
| `processed` | "Refund has successfully been processed by the processor." | Reversed |

Plus `needs-attention`, referenced only by the retry endpoint ("Retry a refund with a `needs-attention` status"; validation error `Invalid Refund state, refund status should be "needs-attention"`) and absent from that table. `reversed` is **not** a documented refund status, despite the `reversed_at` field.

Timing: "When a refund is marked as `processed`, it may still take up to 10 business days for customers to receive their funds."

**Read-back endpoints (correction, 2026-12-12).** The 2026-12-08 retrieval of this section recorded `POST /refund` only, and the adapter treated every refund read-back as `unknown`. That was wrong. https://paystack.com/docs/api/refund/ retrieved 2026-12-12 lists four endpoints: Create Refund, Retry Refund (`POST /refund/retry_with_customer_details/{id}`), **List Refunds** and **Fetch Refund**. Which of the two readings matched the page on 2026-12-08 cannot be established; the live API answered both read endpoints on 2026-12-12.

| Refund read-back | Documented (page retrieved 2026-12-12) | Observed live (test mode, 2026-12-12) |
|---|---|---|
| Fetch | `GET https://api.paystack.co/refund/:id` — "Get details of a refund on your integration"; path parameter "The ID of the initiated refund" | HTTP 200, `status: true`, `message: "Refund retrieved"`; `data.status` `processed`, `data.amount` `1000`, `data.currency` `GHS`, `data.refunded_at` set, `data.transaction` the transaction's numeric id |
| List | `GET https://api.paystack.co/refund` — "List refunds available on your integration"; query filters described as "The transaction ID of the refunded transaction", two date bounds, a page size (default 50) and a page number | HTTP 200 with `data[]` and a `meta` object (`total`, `perPage`, `page`, `pageCount`, …) |
| Unknown id | — | HTTP 404, `status: false`, `message: "Refund not found"` |

Fetch and List carry the same `data.status` as the create response; the page's sample responses show `pending` and `processed`. A sample `pending` row carries a non-null `refunded_at`, so `refunded_at` alone is not a settlement signal — the status is. **NOT STATED:** whether List and Fetch are immediately consistent with Create.

**Deduplication: NOT STATED.** The create body has no `reference` and no idempotency parameter; the only identifiers are `transaction` (input) and the refund `id` (output). The v2 response *example* shows `"reference": "my-refund-001"`, but `reference` is not in the request schema or field list — an inconsistency, not a key. **NOT STATED:** what happens if the same transaction is refunded twice.

## 5. Transfer recipients

`POST https://api.paystack.co/transferrecipient`
Sources: https://paystack.com/docs/v2/api/transfer-recipient, https://paystack.com/docs/transfers/creating-transfer-recipients/ (accessed 2026-12-08)

| Parameter | Required | Documented meaning |
|---|---|---|
| `type` | **Yes** | `nuban`, `ghipss`, `mobile_money`, `basa`, `authorization`; guide also documents `kepss`, `mobile_money_business` |
| `name` | **Yes** | "The recipient's name according to their account registration" |
| `account_number` | **Yes** | Bank account number (mobile number for mobile money) |
| `bank_code` | **Yes** | From List Banks; telco code for mobile money (`MTN`, `MPESA`, `MPTILL`) |
| `currency` | No | Currency of the receiving account |
| `authorization_code` | No | Required only for `type: authorization` |
| `description`, `metadata` | No | Free-text description; JSON object |

Conflict: the older reference says `account_number` and `bank_code` are "Required for all recipient types except `authorization`", while v2 marks both unconditionally required.

**Duplicates:** "A duplicate account number will lead to the retrieval of the existing record" — silent reuse, not an error.

**Verification requirement:** an obligation, not a suggestion — "You need to collect the destination account number and confirm that it's valid... to ensure you don't send money to the wrong or invalid account." Method by currency: `NGN`/`GHS` → Resolve Account Number; `ZAR` → Validate Account. `KES` is missing from that table.

**NOT STATED:** whether creation fails on an unverified account; whether the account name is re-checked against `name` at transfer time; how KES accounts are verified.

## 6. Transfers

`POST https://api.paystack.co/transfer`
Sources: https://paystack.com/docs/api/transfer/, https://paystack.com/docs/transfers/single-transfers/, https://paystack.com/docs/transfers/how-transfers-work/ (accessed 2026-12-08)

The reference prints no required/optional column. The canonical sample sends `source`, `reason`, `amount`, `recipient`.

| Parameter | Docs constraint |
|---|---|
| `source` | "Where should we transfer from? Only `balance` for now" |
| `amount` | Integer, "**kobo** if currency is `NGN` and **pesewas** if currency is `GHS`" |
| `recipient` | "Code for transfer recipient" (`RCP_...`) |
| `reason` | "The reason for the transfer" |
| `currency` | "Defaults to NGN" |
| `reference` | "unique identifier (in lowercase)... Only `-`, `_` and alphanumeric characters allowed" |

**NOT STATED:** which of `reason`, `currency`, `reference` are rejected if omitted. `source` is the only value-constrained field.

**`reference` as the dedupe mechanism** — the strongest idempotency statement in the docs:
- "Transfer references allow you to prevent double crediting as you can retry a non-conclusive transfer rather than initiate a new request."
- "If there is an error with the transfer request, kindly retry the transaction with the same `reference` in order to avoid double crediting. If a new `reference` is used, the transfer would be treated as a new request."
- "Before retrying a transfer, ensure you've gotten a conclusive status... you should use the same transfer reference."
- Recommended: a v4 UUID of no more than 100 characters, or at least 16 alphanumerics. Omitted reference → Paystack generates one, which "defeats the purpose of the transfer reference."

**Retrieved 2026-12-27 — the two guides disagree on length.** The v2 guide https://paystack.com/docs/v2/gh/disbursements/transfers/single-transfers says: "We recommend generating a v4 UUID reference of no more than 50 characters. However, here are the constraints to take note of regardless of the logic you decide to implement: 1. The reference can only contain lowercase letters (`a-z`), digits (`0-9`) and these symbols: underscore (`_`) and dash [...]. 2. The minimum length should be 16 characters. 3. The maximum length should be 50 characters." (The page prints the dash as `_`; its troubleshooting table names "hyphen (`-`) and underscore (`_`)".) The legacy guide quoted above still says "no more than 100 characters", and https://paystack.com/docs/api/transfer/ states no length: "If specified, the field should be a unique identifier (in lowercase) for the object. Only `-`,`_` and alphanumeric characters allowed." Take the stricter v2 rule: 16–50 characters. The adapter used to derive `psw-` + 64 hex (68 characters) against the legacy figure — it satisfied the legacy recommendation and broke the v2 maximum. Whether the live API rejects 68 characters is **NOT STATED** and unobserved: every transfer on the test business was refused at the account level (see below and §12), so no reference reached validation.

**Corrected 2026-12-27 (implemented).** Each new transfer now carries a reference of `psw-` + a UUID — 40 characters, inside the v2 range — minted once when the operation is planned (`mintPayswapPaystackTransferReference`), persisted with the planned operation before the first send (the planned-operation store; INSERT-only, the first write wins) and reused verbatim on recovery. The adapter validates the persisted reference against the documented constraint (16–50 characters, lowercase, `-`/`_`) and refuses anything else before the network (`transfer_reference_invalid`); it never mints a fresh reference at submit time, because a new reference makes Paystack treat the retry as a **new** transfer. Transfers registered before the correction keep the derived 68-character value they were sent with: read-back still verifies and looks it up (legacy lookup), and a re-dispatch of such a stored plan reuses the same 68-character value. No length is recorded for the transaction `reference` (§1); the transfer limit is not applied to transaction initialization — initialize keeps the deterministic 68-character reference it always derived.

Character set differs from payments: transfers allow `-`, `_` + lowercase alphanumerics; payments allow `-`, `.`, `=` + alphanumerics.

| Transfer `status` | Documented meaning | Conclusive? |
|---|---|---|
| `pending` | "Transfer is being processed." | No |
| `success` | "successfully processed. A successfully processed transfer doesn't equate to instant credit to the customer." | Yes |
| `reversed` | "customer's bank is unable to receive money at that moment. The transfer amount is returned. Merchant can retry later." | Yes |
| `failed` | "could not be processed. This typically happens when the processor is down. You can retry again." | Yes |
| `otp` | "requires an addition approval step... OTP is sent to email and/or phone number." | No |
| `abandoned` | "OTP is not provided within 30 mins. Transfer won't be processed afterwards." | Yes |
| `blocked` | "merchant's server fails to perform either an approval or rejection on the transfer request." | Yes |
| `rejected` | "merchant's server declines a transfer request." | Yes |
| `received` | "requires approval from the merchants server and the approval request has been sent." | No |

The v2 filter enum matches exactly: `pending success failed otp abandoned reversed blocked rejected received` (https://paystack.com/docs/v2/api/transfer, accessed 2026-12-08).

**Trap:** `queued` is **not** a transfer status, even though responses say `message: "Transfer has been queued"`. Approval flow: `received` → your URL returns 200 → `pending`, or 400 → `rejected`; no response in "a few seconds" → `blocked`. Wrong OTP → `failed`; OTP unused 30 minutes → `abandoned`.

**Observed live (test mode, 2026-12-12): a starter business cannot initiate third-party payouts.** `POST /transfer` for a test-domain `ghipss` recipient (GHS 1.00) answered HTTP 400, `status: false`, no `data` object, `message: "You cannot initiate third party payouts as a starter business"`. The balance was unchanged. The pages retrieved 2026-12-08 do not say that business type gates transfers — **NOT STATED**. It is an account-level restriction: no request shape changes it, so on such an account a transfer's request mapping and its typed refusal can be exercised, but never its settlement.

## 7. Idempotency

**No dedicated idempotency-key header is documented.** Paystack is reference-based, not key-based.

| Check | Result |
|---|---|
| Initialize headers | Only `Authorization: Bearer SECRET_KEY` and `Content-Type: application/json` |
| Authentication page | `Authorization` only; no idempotency or retry-safety header |
| Transfer headers | `authorization`, `content-type` only |
| Docs site map (`llms.txt`) | No idempotency page or section |

Sources: https://paystack.com/docs/api/transaction/, https://paystack.com/docs/api/authentication/, https://paystack.com/docs/api/transfer/, https://paystack.com/docs/llms.txt (accessed 2026-12-08)

| Operation | Documented protection | Behavior |
|---|---|---|
| Initialize / charge authorization | Unique `reference` | Duplicate → error; no replay |
| Create refund | **NOT STATED** | No `reference` parameter, no dedupe |
| Create recipient | Duplicate account number | Returns the existing record |
| Initiate transfer | Unique `reference` | Same reference = retry, prevents double credit; new reference = new transfer |

**Precise statement:** Paystack documents no `Idempotency-Key` or equivalent header. It relies on a caller-supplied unique `reference` for payments and transfers, on duplicate-account lookup for recipients, and documents nothing for refunds. Weaker than a true idempotency key: a retried initialize with the same reference fails instead of returning the first result, so the client must reconcile the error itself.

## 8. Sandbox / test mode

Sources: https://paystack.com/docs/api/authentication/, https://paystack.com/docs/developer-tools/api-keys, https://paystack.com/docs/payments/test-payments/, https://paystack.com/docs/v2/api/authentication (accessed 2026-12-08)

| Fact | Documented statement |
|---|---|
| Mechanism | A dashboard mode switch, not an API flag: "Switch your dashboard to test or live mode first" |
| Keys | `pk_test_` / `sk_test_` vs `pk_live_` / `sk_live_`; "Each environment has its own set of public and secret keys" |
| Meaning | "For development and quality assurance. Transactions and API calls here don't involve real money" |
| Base URL | Same `https://api.paystack.co`; the key selects the environment |

**NOT STATED:** any parameter, header or endpoint that toggles test mode — the dashboard mode is the only documented switch.

| Test card | CVV | Extra | Behavior |
|---|---|---|---|
| `408 408 408 408 408 1` | `408` | — | Success, no validation, reusable |
| `5078 5078 5078 5078 12` | `081` | PIN `1111` | Success, PIN |
| `5060 6666 6666 6666 666` | `123` | PIN `1234`, OTP `123456` | Success, PIN + OTP |
| `5078 5078 5078 5078 04` | `884` | PIN `0000`, OTP `123456` | Success, PIN + phone + OTP |
| `4084 0800 0000 0409` | `000` | — | Bank auth simulation, reusable |
| `4084 0800 0000 5408` | `001` | — | Declined |
| `5078 5078 5078 5078 53` | `082` | PIN `0000` | Token not generated |
| `5060 6600 0000 0064` | `606` | — | Timeout error |
| `5060 6650 6066 5060 67` | `060` | — | 500 error |

"Card expiry date: any date in the future." Insufficient funds: pass an amount of 1 million or above in the default currency.

| Test-mode difference | Documented behavior |
|---|---|
| Settlements | "settlements aren't processed in test mode" |
| Channels | "some payment channels are unavailable" — which ones **NOT STATED** |
| Transfers | "Test transfers always return success, because there is no processing involved" |
| Recipients (NG) | "Nigerian merchants can use a regular bank account to create a transfer recipient when testing in test mode" |

The caveat is non-exhaustive: "The test environment aims to closely mirror live behavior, but not all features are available."

Two differences the caveat covers but the table did not list (observed live 2026-12-11/12, not documented):

| Test-mode difference | Observed behavior |
|---|---|
| Transfers on a starter business | Not always a success: HTTP 400, `status: false`, "You cannot initiate third party payouts as a starter business" (§6) |
| A currency the merchant has not enabled | Initialize answers HTTP 403, "Currency not supported by merchant" (§1) |

## 9. Authentication and permissions

Sources: https://paystack.com/docs/api/authentication/, https://paystack.com/docs/developer-tools/api-keys, https://paystack.com/docs/v2/api/authentication (accessed 2026-12-08)

| Fact | Documented statement |
|---|---|
| Header | `Authorization: Bearer SECRET_KEY` |
| Secret key scope | "calls every endpoint in the Paystack API" |
| Where it runs | Backend only: "Don't commit your secret keys to git, or use them in client-side code"; "Never call the Paystack API directly from your frontend" |
| Public key | `pk_`, frontend only, "can only initiate transactions to your account" |
| Unauthenticated | `401: Unauthorized` |
| Transport | HTTPS only; "Do not set `VERIFY_PEER` to `FALSE`" |
| Rotation | Dashboard-generated; old keys expire immediately, in 30 minutes, or in 2 hours |

**Key-level scoping exists**, via restricted keys:

| Property | Documented detail |
|---|---|
| Prefix / format | `rk_` (`rk_test_` in test mode); scope is `resource:level`, e.g. `transactions:read` |
| Levels | `read`, `write`; `write` includes `read` for the same resource |
| Resources | `transactions`, `transfers`, `disputes_refunds`, `payouts`, `customers`, `balance`, `banks`, and others |
| Expiry / limit | 7/30/60/90 days, custom date, or none — "at most a year away"; "up to **50 active restricted keys**" |
| Cannot | "manage API keys or change your integration settings, apart from the payment session timeout" |
| Errors | `401` invalid/expired; `403` missing scope; `400` invalid body |
| IP allowlist | 10 public IPv4 addresses per environment; applies to secret and restricted keys |

**NOT STATED:** per-endpoint, per-amount, per-recipient or per-country scoping. Scopes are resource-level only (`payouts` is `write`-only, the closest thing to a transfers-only key).

**Retrieved 2026-12-27 — restricted keys, from the support centre.** https://support.paystack.com/en/articles/11633026 ("Restricted API keys and webhook signing secrets"). Quoted statements: a restricted key "can only perform the actions you allow"; each permission covers one area with Read or Write access, and "Write access includes read access"; "If a key tries something outside its permissions, the request fails with the message 'This restricted key is not permitted to perform this action.'"; "You can never give a restricted key access to manage API keys, your account settings or your team members"; "Refunds and disputes share one permission. A key that can create refunds can also respond to disputes."; a restricted key cannot verify webhooks, which need a separate `whsec_` signing secret; "Test keys and live keys are separate"; expiry is "up to a year, or no expiration"; on rotation the old key works "up to 24 hours", and a revoke "stops on the next request"; the IP allowlist "applies to your secret key and all your restricted keys". Its permission table maps the selections: accept payments → Transactions: Write; confirm payments only → Transactions: Read; issue refunds → Disputes & Refunds: Write; send transfers → Transfers: Write; the balance is read only.

**Consequence for PaySwap (2026-12-27).** The matrix's §5 statement that Paystack has no permission model was wrong and is corrected. Prefer a restricted test key per connection with the smallest scopes for the selected operations, and never fall back to a full secret key. A refund key can also answer disputes: disclose that and refuse unwanted operations inside PaySwap. The exact scope each endpoint requires, and the separate answers for an invalid or expired key (401), a missing scope (403) and a product restriction, are tested per operation before P8.4 enables it; they are **NOT STATED** per endpoint here.

**Observed in the dashboard 2026-12-27 (test mode, one Ghanaian starter business whose compliance review was still open).** The API Configuration page offered a secret key, a public key, callback and webhook URLs and an IP whitelist. It offered no restricted-key creation. Whether that depends on the business type, a completed review or a staged rollout is **NOT STATED**. Until the account offers restricted keys, a missing-scope refusal (403) cannot be observed live on it, and `rk_` handling in custody rests on tests.

## 10. Countries, currencies and limits

Sources: https://paystack.com/docs/api/, https://paystack.com/docs/llms.txt, https://paystack.com/docs/payments/payment-channels/, https://paystack.com/docs/api/errors/transaction/ (accessed 2026-12-08)

**Markets:** the docs' own summary states "Paystack operates in Nigeria, Ghana, South Africa, Kenya, and Côte d'Ivoire." Payment Channels corroborates: Verve = Nigeria; Amex = "Nigeria, South Africa and Kenya"; mobile money = "Ghana, Kenya, and Côte d'Ivoire". So: **NG, GH, ZA, KE, CI**. **NOT STATED:** a per-country feature matrix, or whether every product is live in all five.

| Currency | Subunit | Transaction minimum |
|---|---|---|
| `NGN` | Kobo | ₦ 50.00 |
| `USD` | Cent | $ 2.00 |
| `GHS` | Pesewa | ₵ 0.10 |
| `ZAR` | Cent | R 1.00 |
| `KES` | Cent | Ksh. 3.00 |
| `XOF` | — (none) | XOF 1.00 |

Amounts are sent in subunits. XOF has no subunit but "developers **must** multiply the amount by 100 regardless"; fractional parts are ignored.

| Limit | Value |
|---|---|
| Transaction maximum | "10,000,000 (for all supported currencies)" |
| Transaction minimum | Per-currency table above |
| Zero amount | Rejected — "You must specify a valid amount"; integer greater than 0 |
| Pay with Transfer minimum | "not currently supported for transactions less than NGN 100.00" |
| Recurring first charge (recommended) | NGN 50.00, GHS 0.10, ZAR 1.00, KES 3.00, USD 2.00 |
| Transfer minimum / maximum | **NOT STATED** — docs reference "minimum transfer amount" and "maximum transfer amount" but publish no numbers |
| Refund maximum | Original transaction amount |

**Documented inconsistency:** `XOF` is in the currency table and in the Côte d'Ivoire channel list, but the Initialize `currency` enum is `GHS KES NGN ZAR USD` only. **NOT STATED:** whether XOF transactions can be initialized through this endpoint.

## 11. Authoritative read-back

Sources: https://paystack.com/docs/payments/verify-payments/, https://paystack.com/docs/api/transaction/, https://paystack.com/docs/transfers/how-transfers-work/ (accessed 2026-12-08)

| Payments | Documented answer |
|---|---|
| Endpoint | `GET https://api.paystack.co/transaction/verify/{reference}` |
| Field | `data.status` — "indicates if the payment is successful or not" |
| Second check | `data.amount` — "verify the amount to ensure it matches the value of the service you are delivering" |
| Also returned | `paid_at`, `gateway_response`, `channel`, `currency`, `fees`, `reference`, `id` |
| Push | `charge.success` webhook — "the preferred option", but "we currently send webhook events for just successful transactions" |
| By id | `GET /transaction/{id}` returns the same transaction object |

Distinct from initialize, which returns only `authorization_url`, `access_code`, `reference` — no status, no amount paid, no `paid_at`.

| Transfers | Documented answer |
|---|---|
| Endpoint | `GET https://api.paystack.co/transfer/verify/{reference}` |
| Field | `data.status` |
| Alternative | `GET /transfer/{id_or_code}` with `transfer_code` (`TRF_...`) |
| Push | `transfer.success`, `transfer.failed`, `transfer.reversed` |
| Caveat | Verify during validation fails because "the transfer hasn't been created"; webhooks are recommended over polling |

| Refunds | Documented answer (page retrieved 2026-12-12; see §4) |
|---|---|
| Fetch | `GET https://api.paystack.co/refund/:id` — by the refund id the create call returned |
| List | `GET https://api.paystack.co/refund` — filterable by the refunded transaction's id |
| Field | `data.status` — the refund status table in §4 |
| Indirect | The refunded transaction itself reads `reversal-pending`, then `reversed` (§2): it says that a refund is in flight or done, never how much was refunded |

The 2026-12-08 retrieval of this section listed payments and transfers only; refunds were added on 2026-12-12.

Trust rules: a callback visit is not proof of payment; top-level `status: true` "is **not** the status of the transaction"; and "always confirm that you haven't already delivered value for that transaction to avoid double fulfillments."

## Surprises and traps

1. **`status: true` is not payment success.** It is the API call's result; the payment result is `data.status`. Initialize returning 200 with an `authorization_url` means "checkout created", nothing more.
2. **A duplicate reference is an error, not a replay.** Retrying initialize with the same reference yields `Duplicate Transaction Reference`, not the original `authorization_url`.
3. **No idempotency-key header exists in the docs at all.** Protection is a unique `reference` for payments/transfers, duplicate-account lookup for recipients, and nothing for refunds.
4. **Refunds have no documented dedupe key.** The body has `transaction` and `amount`; the `reference` in the v2 response example is not in the schema.
5. **Refund `processed` ≠ customer has funds.** Up to 10 business days may follow.
6. **`needs-attention` is a real refund state missing from the refund status table**, appearing only in the retry endpoint.
7. **Transfer `queued` is a message, not a status.** `data.status` is `pending`, `otp`, etc.; the filter enum has no `queued`.
8. **Retry semantics are inverted between payments and transfers.** Transfers require reusing the reference to avoid double credit; payments reject a reused reference. One shared retry helper will break one of them.
9. **Test transfers always succeed**, so failure, reversal and OTP paths cannot be exercised via transfers in test mode; and test mode is a dashboard switch with no API equivalent. That holds only for an account allowed to transfer at all: a starter business is refused before any processing (§6, observed 2026-12-12).
10. **XOF is in the currency table but not in the initialize enum** — the only subunit-less currency is also the only one missing.
11. **Recipient creation silently reuses duplicates.** A second create with a different `name` returns the old recipient, so a name change can appear to succeed while changing nothing.
12. **Account verification is an obligation, not a gate.** Docs require it but never state that creation or transfer fails without it.
13. **The two doc hosts disagree on recipient required fields.** v2 requires `account_number` and `bank_code` unconditionally; the older page exempts `type: authorization`.
14. **Reference character sets differ.** Payments allow `- . =` + alphanumerics; transfers allow `- _` + lowercase alphanumerics. One shared generator will emit invalid transfers when it uses uppercase or `.`/`=`.

The traps below come from the live test-mode runs of 2026-12-11/12 (§12), not from the docs:

15. **A refund rewrites the refunded transaction's status.** After a full refund the paid transaction no longer reads `success`: it reads `reversal-pending`, then `reversed`. A read of a collection made after refunding it answers "reversed", not "settled" (§2). Anything that re-reads an already-reconciled collection must not re-judge it from that answer.
16. **`reversal-pending` is a real transaction state missing from the status table.** Only the refund guide's "Resulting transaction status" column names it.
17. **Merchant-level refusals arrive as ordinary API errors.** A currency the merchant has not enabled → HTTP 403 with "Currency not supported by merchant" (KES and ZAR on a Ghanaian test business, 2026-12-11); a starter business's transfer → HTTP 400 (2026-12-12). Neither is a key problem, and reading the 403 as "permission denied" would misreport the first.
18. **`abandoned` does not mean unpayable.** A session that read `abandoned` right after initialize was paid at the checkout afterwards (2026-12-11). Treating it as a final failure closes a session the customer can still complete.
19. **A refund is readable, and this file said it was not.** Fetch and List Refund are documented (§4, corrected 2026-12-12). An adapter note that repeated the old claim made every refund read-back `unknown`.
20. **The two transfer guides disagree on reference length** (documentation, retrieved 2026-12-27). The v2 guide sets 16–50 characters as a constraint; the legacy guide recommends no more than 100. The adapter derived 68 — corrected 2026-12-27: new transfers carry a 40-character reference minted at plan time and persisted before the first send (§6), and the stored 68-character values remain verifiable as legacy lookups. Use the stricter rule and record the disagreement rather than one range (§6).

## Gaps recorded as NOT STATED

| # | Question | Status |
|---|---|---|
| 1 | HTTP status for a duplicate transaction reference; whether the original URL is echoed | NOT STATED |
| 2 | A status value for "initialized but not authorized" | NOT STATED — no such value exists |
| 3 | Refund dedupe identifier / double-refund behavior | NOT STATED |
| 4 | Whether the refund `reference` in the response example is a real field | NOT STATED — absent from request schema and field list |
| 5 | Mandatory fields on Initiate Transfer if omitted | NOT STATED — no required flags published |
| 6 | Transfer minimum and maximum per currency | NOT STATED — referenced, never published |
| 7 | How KES bank accounts are verified before recipient creation | NOT STATED — table covers NGN/GHS/ZAR only |
| 8 | Complete list of test-mode unavailable features/channels | NOT STATED |
| 9 | Whether XOF can be passed to Initialize Transaction | NOT STATED — enum omits it |
| 10 | Per-endpoint/per-amount scoping for restricted keys | NOT STATED — resource-level only |
| 11 | Whether recipient creation fails on unverified accounts | NOT STATED |
| 12 | Which business types may initiate transfers, and whether test mode can simulate it | NOT STATED — observed: a starter business is refused (§6) |
| 13 | Whether `reversal-pending` is accepted by the List Transactions `status` filter | NOT STATED — absent from the published table |
| 14 | Whether List / Fetch Refund are immediately consistent with Create | NOT STATED |
| 15 | Where a merchant enables additional currencies | NOT STATED in the API docs — observed: KES and ZAR refused for one merchant |
| 16 | Whether the live API enforces the v2 50-character maximum for transfer references | NOT STATED — the guides disagree (v2: 50, legacy: 100); never observed, because every test transfer was refused at the account level (§6) |

## Suggested next checks

- Read Paystack's linked OpenAPI spec (`github.com/PaystackOSS/openapi`) for refund `reference`, transfer required flags, or an idempotency header — that would resolve gaps 3, 4 and 5 from a machine-readable official artifact.
- Check the API changelog for transfer `queued` or refund `needs-attention`, to date when the doc tables fell behind the API.
- Transfer min/max is not in the developer docs; the dashboard or support centre is the only likely source.
- Gap 1 closes on the next live run by recording the raw HTTP status of a duplicate initialize (the adapter reconciles by the documented message on any status).
- A transfer's settlement can only be exercised once the account owner upgrades the business from starter (§6). That is an account action, not a code change.

## 12. Live verification log (test mode — `sk_test_` key, no real funds)

Not documentation: what the API answered to `payswap-paystack-write-live-conformance.test.ts` and to read-only probes. One Ghanaian Paystack **test** business (a starter business). Amounts are test money. Keys, headers and URLs with credentials were never written down; only outcome shapes were.

| Date (UTC) | Call | Answer |
|---|---|---|
| 2026-12-11 | `POST /transaction/initialize`, GHS 10.00 | `authorization_url`, `access_code`, `reference` echoed; no status field |
| 2026-12-11 | The same `reference` again | Duplicate-reference error, no replay; verify by the same reference finds the original session (no second session created) |
| 2026-12-11 | `GET /transaction/verify/{reference}` of the unpaid session | `data.status` `abandoned` |
| 2026-12-11 | `POST /transaction/initialize`, KES 10.00 and ZAR 10.00 | HTTP 403, `status: false`, "Currency not supported by merchant" |
| 2026-12-11 | Test card at the hosted checkout, on a session that had read `abandoned` | Paid; verify reads `success`, `amount` 1000, `currency` `GHS`, `paid_at` 2026-12-11T23:29:25Z |
| 2026-12-11 | `POST /refund` (full; `transaction` = the reference) | Refund created (`id` returned), `status` `pending` |
| 2026-12-11 | `GET /transaction/verify/{reference}` right after | `data.status` `reversal-pending` |
| 2026-12-12 | `GET /refund/{id}` | HTTP 200; `status` `processed`, `amount` 1000, `currency` `GHS`, `refunded_at` 2026-12-11T23:45:05.000Z, `fully_deducted` 1 |
| 2026-12-12 | `GET /refund?perPage=50` | HTTP 200; `data[]` and a `meta` object; one row at that time |
| 2026-12-12 | `GET /refund/1` (no such refund) | HTTP 404; `status: false`; "Refund not found" |
| 2026-12-12 | `GET /transaction/verify/{reference}` | `data.status` `reversed` |
| 2026-12-12 | `POST /transfer`, GHS 1.00, test-domain recipient | HTTP 400; `status: false`; "You cannot initiate third party payouts as a starter business"; no `data` |
| 2026-12-12 | `GET /balance` after the transfer attempts | GHS 12.00, unchanged |
| 2026-12-12 | A second session: initialize → the same `reference` again → unpaid verify → KES and ZAR | The same answers as the 2026-12-11 rows above, this time recorded as outcome shapes by the journey itself |
| 2026-12-12 | The second session paid at the hosted checkout, then `GET /transaction/verify/{reference}` | `success`, `amount` 1000, `currency` `GHS` |
| 2026-12-12 10:14:38Z | `POST /refund` on it (full), then `GET /refund/{id}` and the transaction one second later | Refund `id` returned, `status` `pending`, `refunded_at` null; transaction `reversal-pending` |
| 2026-12-12 | The same phase run again on that session | Nothing submitted: `GET /refund?perPage=50` lists two refunds for two paid sessions |
| 2026-12-12 10:25:58Z | `GET /refund/{id}` of the second refund | `status` `processing`, `refunded_at` null; the transaction still `reversal-pending` |
| 2026-12-12 | The second refund and its transaction, after `refunded_at` | `status` `processed`, `refunded_at` 10:30:05Z (created 10:14:38Z — 15 min 27 s, against 15 min 23 s for the first); transaction `reversed` |

What the runs did **not** establish: a transfer that settles (refused at the account level); the refund states `failed` and `needs-attention` (never produced); a partial refund; a chargeback reversal; the raw HTTP status of the duplicate-reference error; any KES, ZAR or NGN collection. The adapter's rows for those rest on the documented tables and on unit fixtures, not on a live answer.
