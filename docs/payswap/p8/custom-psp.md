# Bring a new payment provider to PaySwap

## Acceptance

A merchant opens Settings → Custom payment adapters → New provider. They enter a documentation link, provide an OpenAPI 3 JSON file or describe the two API calls, and see a preview of a hosted checkout and verification by reference. They can export and reopen that work, have its exact mapping reviewed, install the signed version, authorize the account and approve one payment. A second provider with different paths, field names, amount units and payment states must work without a code change. No model, network, credentials or real payer data are needed to author a mapping.

## Version 1 boundary

This is a sandbox-only, reviewed HTTPS JSON binding for an unknown provider. It is separate from the existing closed five-key provider definition. It cannot override a shipped binding. The creator exports a data file. The package tool derives the existing two operations and signs the canonical mapping through the binding digest under independent release review. The package never contains code, credentials or arbitrary headers. The same parser drives preview, review and runtime. Documentation links are metadata only. OpenAPI is local JSON with no remote fetching or reference expansion. No free-form URL becomes a network capability through preview or import.

The first supported pattern uses bearer authentication, one approved HTTPS API origin, a POST that accepts a merchant-generated unique reference and returns a hosted checkout, and a GET by reference returning merchant, reference, status, currency and amount. A definition selects field names, amount units and exact provider statuses. The host supplies every material value and its own deterministic reference. An email field requires per-payment consent. A redirect, if required, is pinned in the reviewed map. A returned link must belong to the reviewed checkout origin. No direct card collection, unconstrained API caller, arbitrary transformation, OAuth inference, live mode, payout or refund is implied.

An operator must confirm the provider's test mode, merchant-account evidence, reference uniqueness, amount units and status semantics independently. The custodian alone holds authorization material. An active independently reviewed credential profile must match provider, binding digest and revision. Another provider cannot borrow the credential. Changing the mapping requires review and a fresh account binding. An absent transport, missing proof, unrecognized status or expired policy never yields a confirmed payment. A new checkout is pending. Only an authenticated lookup for the same merchant and reference can prove a result. On lost reply, query that reference and keep the request locked.

## Account evidence and replacement

The connection service owns one credential per reviewed profile. Inspect a candidate by a read-only call in the custodian. Do not modify the active credential during inspection. Check the release sequence, merchant, currency, proof reference, pinned account identity and existing connections before committing the verified candidate once. A failed probe, new merchant, withdrawn release or stale attempt must leave the previous account usable. A helper without inspection support cannot change a credential.

A signed account ID path is mandatory evidence when present. Its absence in a response is a refusal. A fingerprint identifies a key, never the merchant field of a payment. Without an account ID in the provider's credential response, bind the owner separately from a known test payment or the merchant's dashboard ID. On Paystack's key-scoped test verification endpoint the domain field proves only test mode. Require the same key fingerprint at the custodian. A normal lookup may never choose its own expected merchant. Reject a foreign payment even if reference, amount and currency match. Without a historical reference, the read and checkout replies still need to work.

The older Paystack mapping verifies a known payment instead of checking a balance. It still needs the key fingerprint as its account pin and a response in the test domain. An old connection pinned only to the word “test” must be reconnected before it can run. A missing fingerprint or a change of key must never silently move an approval to a different account.

## Settings for a new account

Show the verified API origin next to the masked test key. Use the signed mapping to request the minimum evidence. A profile that uses lookup for its proof needs an existing test payment reference. A profile whose credential response includes the mapped account ID can use the key alone. Other credential profiles need a dashboard merchant ID or an existing test reference, except the specifically reviewed credential-scoped Paystack test endpoint.

The editable Flutterwave v3 preset checks the key with GET /v3/balances. That response contains balances. Verify a payment's data.account_id separately against the dashboard ID or a known payment. Checkout requires a merchant-owned return URL, the payer's authorized email, currency, amount and a host-issued reference. Preview and import must not fetch documentation, contact a provider or include credentials.

## Check a signed copy against the merchant's draft

From the offline preview, let a merchant select the signed package returned by the reviewer. A merchant who left Settings can reopen the exported draft first. The host checks the usual signatures and release constraints, then compares every parsed mapping field against the reviewed release. Whitespace and object key order are immaterial. Changes to the destination, fields, return URL or credential check must stop the review without an install ticket. The draft never supplies a destination or a trust anchor at execution.

A successful comparison is labelled as a mapping match only. Present the publisher, requested permissions, payment limit and expiry for a separate decision. Ordinary signed packages can still be reviewed directly. Comparison, review and installation never authorize a payment or connect an account.

## Reconnect after a new review

Windows stores the test credential under the signed policy digest. A newly signed policy needs a fresh connection even when the mapping is unchanged. A prior connection becomes inactive and remains visible for its history. Settings must offer Connect account for the current release and must not offer a permission change on the superseded connection. No planning, payment, lookup or credential check may use the old record under the new policy. A same-package reinstall still requires fresh consent. Other kinds of adapters retain their existing update rules.

## Guided setup and a checkout before the first payment

In the guided builder, ask for the merchant's return URL when the preset sends it. An unlisted provider must let the merchant edit the missing technical fields before validation. After preview, compare the returned signed package with the current mapping and refuse a signed ceiling higher than the amount requested in that draft. The signed policy remains authoritative. No preview, comparison or installation grants an account or authorizes a payment.

The Flutterwave v3 sandbox template accepts checkout links only on https://checkout-v2.dev-flutterwave.com, observed on a successful test checkout on 1 January 2027. The bearer key goes only to the API origin. No domain wildcard, fallback hostname or unsigned change to an installed binding is permitted. Older packages require a reviewed update.

An adapter may declare an exact English missing-payment message for an HTTP 400 lookup. The Windows helper examines only bounded JSON for the read operation. It requires exactly status equal to error, a short literal message and null data. A matching envelope crosses the helper boundary as a SHA-256 message digest only. No raw error body crosses that boundary. The service must match the digest to the signed message after checking permission and the same merchant pin. Ordinary lookup then returns the requested reference and no-record. All other errors remain unavailable. Credential checks and checkout submissions never use this rule.

An unpaid hosted checkout can legitimately have no transaction yet. Keep a previously accepted checkout pending when its exact reference has this response. A lost checkout reply without a confirmed reference stays unknown. Neither condition authorizes a second POST. A subsequent provider read can still confirm settlement after checking the amount, currency, owner and reference. The normal pause, consent, release and recovery gates remain in force.

## Evidence

Prove successful independent read and write, deny, no credentials in the profile, missing contact, altered fields, unknown response, lost reply with no second checkout, merchant substitution, response destination substitution, revoked or replaced mapping, restart and isolation. Keep fixture, customer sandbox and installed New Task evidence separate. Do not claim support for providers outside this pattern.
