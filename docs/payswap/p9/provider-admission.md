# Adding a payment provider safely

Implementation specification for the [canonical P9 scope](../p0/10-roadmap.md#p9--wider-payment-network-corridor-coverage-and-launch-readiness). Read the [plugin contract](../p0/05-provider-plugin-contract.md), [security addendum](../p0/11-architecture-addendum.md) and [Windows payment procedure](../p8/windows-payment-journeys.md) first. This design extends the existing capability authority. It grants no access by itself.

## Selecting a sandbox merchant on Windows

The host binds consent to the selected test connection and the provider's own
account ID. A reconnection requires fresh permission. The host checks both
again before allowing access. For [PayPal balances](https://developer.paypal.com/api/transaction-search/v1/balances-get/),
use the reported account and currencies. For [Paystack balances and ledger](https://paystack.com/docs/api/transfer-control/),
use the test ledger's integration ID and the currencies in the balance.
A merchant without a test ledger entry needs one before connecting. Refuse
unverified or changing evidence. Never infer jurisdiction from the release.
Keep the private key outside the host. Offline review and verification can
use the same exported bytes and the same installer as Settings.

For Paystack Test checkout, v1.0.1 explicitly includes the payment-specific
email in the review and consent fields. The host asks for missing information
before approval. A definition that omits this field cannot request a Paystack
checkout. The release still permits any independently approved reads.

## Customer experience

In Settings → Plugins → PaySwap → Providers, offer **Browse verified providers**, **Import definition** and **Request a provider**. Display the actual PSP, publisher and affiliation separately, verified domains, version, region, permissions, last review, limits, test/live mode, data destinations and revocation state. Show why any action is unavailable and what evidence is missing. Add inspect, update, pause, revoke and remove actions. Keep the existing New Task interface.

| User action | Trusted check | Effect |
|---|---|---|
| Import a local file | Bounded, strict data validation in isolation | Quarantined preview using synthetic data only. No automatic registration, API calls, accounts, opening links or hooks. |
| Request review | Verify legal identity, domain control and product rights with the PSP independently of the publisher. Verify any claimed partnership. | Reserve a collision-resistant publisher and provider identity. Identity verification alone permits no account access. |
| Install reviewed release | Verify signed artifact, publisher, build provenance and separately signed host policy. Show permission differences. | Install the exact reviewed version. Only explicitly permitted sandbox actions may be tested after separate account connection. |
| Connect | Trusted settings or approved delegated authentication. Verify merchant, account, mode, revision, tenant, country and scopes. | Grant the smallest user-selected scope for this account. Show masked test identity and reconnect or revoke controls. |
| Enable a read or write | Require current product eligibility, conformance for this operation and mode, user permission and per-request policy. | Reads are field-limited. Every write also needs an exact P7 grant. Live remains independently disabled. |
| Change, disable or revoke | Recompute permissions, invalidate authorisations and refresh trust metadata. | Stop new affected requests, retain auditable history and route in-flight uncertainties to trusted recovery. |

## First package format

Start with one bounded UTF-8 JSON document and a separate signed distribution envelope. For example, this is a **request** for a test-only payment lookup. The identifier is fictional. A fresh import cannot grant itself this permission.

```json
{
  "schemaVersion": 1,
  "publisher": "example-labs",
  "providerId": "example-labs.example-pay",
  "version": "1.0.0",
  "requestedOperations": [
    {
      "operation": "payment_objects.read",
      "environment": "sandbox",
      "profile": "payment-lookup-v1",
      "inputFields": ["paymentReference"],
      "outputFields": ["reference", "amountMinor", "currency", "status"]
    }
  ]
}
```

Freeze the versioned schema and fixture limits in the shared contract before implementation. Reject duplicate keys at parse time, unknown fields, ambiguous Unicode identifiers, collisions with built-ins, unbounded nesting, excessive sizes, invalid encodings, source code, executable templates, inline credentials and arbitrary URLs. Exclude install hooks, archives and native libraries from the first format. An unknown profile can generate a review request only. Allow explicit bounded field mappings by approved profile, never an expression evaluator.

#### Frozen v1 definition · 27 December 2026

The law is `parsePayswapProviderDefinition(bytes)` in `packages/shared/src/payswap/provider-definition.ts`, legislated in that module's `CONTRACT.md`. The parser is pure: it reads bytes, performs no I/O and grants nothing. The byte scanner and the content law sit in the internal sibling `provider-definition-scan.ts`, which imports nothing and is not exported from the package barrel; `provider-definition.ts` re-exports the refusal vocabulary under the same names. Its valid output is an **untrusted, well-formed** definition until a release policy resolves it.

| Field | Rule |
|---|---|
| `schemaVersion` | Integer literal `1`. Any other integer is refused as an unsupported version. |
| `publisher` | 2–63 characters: lowercase letters, digits and single hyphens; starts with a letter, ends with a letter or digit. Each hyphen-separated segment is at most 20 characters. |
| `providerId` | The `publisher`, one dot, then a name with the same grammar. The prefix must equal `publisher`, so one publisher cannot file under another's namespace. |
| `version` | `MAJOR.MINOR.PATCH` with no leading zeros, pre-release or build part, at most 32 characters. |
| `requestedOperations` | 1–32 items, each an object with the five keys below. `operation` is unique across items. |
| `operation` | A member of the existing closed vocabulary `PAYSWAP_OPERATIONS`: seven reads and six writes. The vocabulary does not grow through definitions. |
| `environment` | Exactly `sandbox`. `live` is refused as unsupported; the operator live gate stays a separate decision. |
| `profile` | 2–63 characters: lowercase segments joined by single hyphens, ending in `-v` and a positive integer. The parser judges only the form. Whether the profile exists, and whether the fields fit it, are host decisions. |
| `inputFields` | 0–64 unique field names. |
| `outputFields` | 1–64 unique field names. |

A field name is 1–64 characters, starts with a lowercase letter and continues with letters and digits. Each word, split at uppercase letters, is at most 20 characters.

**Byte and document rules.** At most 262,144 bytes. ASCII only: a byte order mark and any byte above `0x7F`, which includes every invalid UTF-8 sequence, are refused. Strings hold printable ASCII without escape sequences. Numbers are integer literals of at most 16 digits within the safe range; a fraction, an exponent, a leading zero or `-0` is refused. Nesting reaches at most 12 containers. Duplicate object keys, `__proto__`, `constructor` and `prototype` keys, trailing content and comments are refused.

**Content rules that apply even to a well-formed identifier.** A key or value shaped like a credential is refused: a `sk-`, `rk-` or `pk-` key with a test or live marker, a private-key block, a webhook secret, a known token prefix, a JSON web token, a run of 32 or more hexadecimal characters, or a single word longer than 20 characters. A key or value shaped like a URL is refused: a scheme, `//`, or a leading `www.`. Identifiers are words, not tokens. The publisher names `payswap` and `zcode`, and anything they prefix with a hyphen, are reserved.

**Refusals.** Every refusal is typed: a closed code, a field path such as `requestedOperations[2].inputFields[4]`, and a fixed explanation. The parser never echoes an input value unless that value is itself a well-formed short identifier; an object key that is not one appears in a path as `<key>` and in an explanation as `(name withheld)`. It reports the first byte-level fault, then content issues, then structural issues, each group in document order, and at most 32 in total. A valid result is frozen. The parser never throws on untrusted input, and its cost is linear in the input: no detection pattern may backtrack quadratically.

**Not decided here.** Profile existence, field compatibility with the profile, publisher verification, signatures, policy, installation and every permission. An unknown profile is therefore accepted by the parser, so the builder can save the draft and export a review request.

The trusted host separately pins the publisher identity and issuer, PSP identity, content digest, API revision, release metadata version and expiry, permitted regions and modes, operation, required scopes, caps, origin, method, path pattern, query/body fields, secret placement, redirect policy, status semantics and read-back verifier. A new provider whose API cannot fit an existing profile needs a reviewed host change. A community definition cannot map a response to paid, choose a credential, change the beneficiary or author a grant.

#### Frozen identity law · 27 December 2026

A provider is named on the wire, in storage, in tools and in the UI by one **provider id**. The law is `parsePayswapProviderId(value)` in `packages/shared/src/payswap/provider-identity.ts`, legislated in that module's `CONTRACT.md`.

| Kind | Form | Rule |
|---|---|---|
| Built-in | `stripe`, `paypal`, `paystack` | The closed set `PAYSWAP_PSP_PROVIDERS` is unchanged. Its members remain first-party adapters with their historical readers and ledger bytes. |
| Namespaced | `<publisher>.<name>` | The `providerId` grammar of the frozen v1 definition and nothing else: two hyphenated identifiers of 2–63 characters joined by exactly one dot, the publisher outside the reserved family. |

**Untrusted until resolved.** Parsing judges shape only. A namespaced id on the wire, in a proposal, in a plan or in a connection record is a request to be resolved, never a fact. It becomes usable only when the current signed release policy resolves it to one approved release. Until that resolution exists, every consumer answers the typed refusal it already uses for an unknown provider. No consumer infers a PSP from a prefix, a name or a substring: `stripe-labs.example-pay` is not Stripe.

**One adapter per provider id.** The write adapter registry is keyed by provider id, one adapter per id across both kinds. A namespaced adapter carries the release it was compiled from (provider id, version, definition digest, policy revision). An adapter for a namespaced id without a well-formed release bound to that same id is refused at registration, and a built-in adapter carries no release. Only trusted host code registers, after policy resolution.

**Historical bytes.** Stored plans, grants, evidence and receipts keep the ids and contract version they were written with. Readers accept them unchanged; no stored record is rewritten.

**Contract version.** Widening `provider` changes its meaning, so the operation contract moves from `5.2.0` to `6.0.0` under the change rule in `p8/operation-contract-v2.md` §10. `operation-ids.ts`, `operation-contract.ts`, `operation-adapter.ts`, `customer-next-action.ts`, `customer-action-desktop.ts` and the desktop continuation are versioned together. The adapter batteries re-run against the new version as the conformance re-check.

**Checkout destinations stay closed.** The official checkout host table is keyed by the three built-ins. A namespaced provider has no entry, so its checkout actions are refused `customer_action_destination_refused` until the release policy supplies approved destinations. The record schemas accept a namespaced id now, so that the write-path slice needs no second contract bump.

#### Catalogue v1 · 27 December 2026

A **profile** is the host's reviewed description of one payment operation: what it takes, what it returns, and how its result is read back. A definition only selects profiles and fields; it never describes one. The catalogue is the closed list of profiles a definition may name. The law is `checkPayswapDefinitionProfiles(definition)` and `projectPayswapProfileFields(…)` in `packages/shared/src/payswap/provider-profiles.ts`, legislated in that module's `CONTRACT.md`.

| Profile | Operation | Takes | Returns |
|---|---|---|---|
| `payment-lookup-v1` | `payment_objects.read` | `paymentReference` | `reference`*, `status`*, `amountMinor`, `currency`, `settledAt` |
| `hosted-collection-v1` | `collections.create` | `amountMinor`†, `currency`†, `payerContactRef` | `reference`*, `status`*, `checkoutActionUrl`*, `expiresAt` |

\* mandatory: a definition must select it. † material: the host binds it from the approved plan. A definition may list a material field and can neither supply nor alter it.

**Field kinds.** `string`, `integer`, `currency`, `status`, `httpsUrl` and `timestamp`. Every value is a string, and the field limits refuse a number where a string is required. Each kind has one rule, and a value of the wrong kind is never coerced:

| Kind | Rule |
|---|---|
| `string` | 1 to 256 printable ASCII characters |
| `integer` | a canonical non-negative decimal string of at most 16 digits: no sign, no decimal point, no leading zero |
| `currency` | exactly three uppercase ASCII letters |
| `status` | one of `settled`, `failed`, `no-record`, `pending` and `unknown`, the read-back outcome kinds, so a profile's status means the same thing as the authority's verdict |
| `httpsUrl` | an `https` URL of 12 to 2048 characters, with a host and without user information or a non-default port |
| `timestamp` | ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SS` with optional milliseconds and a `Z` suffix, the same rule as the operation contract's timestamp |

**Compatibility.** Every requested operation is checked against its profile: the profile exists; it serves that operation; every listed input and output field is a field of that profile; every mandatory output is selected. Issues are typed (`profile_unknown`, `profile_operation_mismatch`, `profile_field_unknown`, `profile_field_mandatory`), carry the definition's field paths, and are all reported in document order. Material inputs are bound by the host whether or not a definition lists them.

**Field limits.** `projectPayswapProfileFields` reduces a profile's values to the selected fields and checks each value against its kind. A value of the wrong kind is refused (`profile_field_value_invalid`): it is never passed through and never repaired. The builder's synthetic preview and the compiled adapter use the same function, so what a user tests offline is what runs.

**Synthetic examples.** Each profile carries one reviewed synthetic example: inputs and outputs, with no real account, person or payment in it. It is the only data an unsigned definition ever sees.

**Not decided here.** Which PSP serves a profile, and its endpoints, authentication and status mapping, belong to the reviewed profile implementations. Whether a release is approved belongs to the release policy. Adding a profile is a reviewed host change; a new financial primitive never arrives through a definition.

#### Release policy v1 · 27 December 2026

A definition that parses and fits the catalogue is still untrusted. It becomes an approved release only through a **release policy**: a small document that the release authority signs for the exact bytes it reviewed. The reviewer's decision and the policy are one artifact, so "a reviewer decision signed for the exact bytes installs one version" has exactly one implementation. The law is `verifyPayswapReleaseBundle(…)` in `packages/shared/src/payswap/release-policy.ts`, with the document grammar in `release-policy-document.ts`, legislated in that module's `CONTRACT.md`.

**The bundle.** A user installs one file. It is a JSON object with exactly six keys: `schemaVersion` (the integer `1`); `definition`, `binding`, `publisherSignature` and `policy`, each the standard base64 of the bytes it names; and `release`, an object with `keyId` and `signature`. Base64 is canonical: encoding the decoded bytes again yields the same text. The bundle is read under the byte law of the definition parser (ASCII only, no escape sequences, integer literals, nesting of at most 12 containers, duplicate keys refused) and may be at most 512 KiB. Signatures are detached: each is over the raw bytes of the document it signs. Nothing is canonicalised between review and verification, so any change to the file, even a reformatting, invalidates a signature.

| Signature | Over | By | Proves |
|---|---|---|---|
| `publisherSignature` | the definition bytes | the publisher key that the policy pins | the publisher the reviewer verified authored these exact bytes |
| `release.signature` | the policy bytes | a key among the host's release trust anchors | the release authority approved this exact policy |

**The policy document.** One JSON object with exactly the keys below. No other key is accepted.

| Field | Rule |
|---|---|---|
| `schemaVersion` | The integer `1`. |
| `decision` | `approve` or `revoke`. |
| `providerId`, `publisher`, `version` | A namespaced provider id in the frozen identity law, its publisher and the release's version. A built-in provider cannot have a policy. Each must equal the definition's. |
| `definitionDigest`, `bindingDigest` | The SHA-256 of the definition bytes and of the binding bytes: 64 lowercase hexadecimal characters. |
| `contractVersion` | The operation contract the release was reviewed against. Its major must equal the host's and its minor must not exceed the host's. |
| `catalogueVersion` | The profile catalogue version. It must equal the host's. |
| `platforms` | 1 to 8 unique platform names. The host's platform must be among them. |
| `mode` | Exactly `sandbox`. |
| `regions` | 1 to 250 unique two-letter region codes. |
| `scopes` | 0 to 32 unique provider scope names. |
| `operations` | 1 to 32 unique pairs of `operation` and `profile`. Every pair must be among the definition's requested operations. A policy narrows a definition; it never widens one. |
| `limits` | `maxAmountMinor`, a canonical integer string. Required whenever a permitted operation is a write. |
| `publisherKey` | The publisher's Ed25519 public key: the raw 32 bytes in base64. |
| `revision` | A positive integer. A higher number means a later decision. |
| `issuedAt`, `expiresAt` | ISO-8601 UTC timestamps. `expiresAt` is later than `issuedAt`. |

The binding is opaque to this law beyond its size and its digest. It describes how the provider's API serves each operation, and its grammar is legislated with the compiler that consumes it.

**Verification order.** The bundle is read, then the key is looked up, then the release signature is verified over the policy bytes. Only then is the policy document parsed and every other check made, so nothing inside an unauthenticated policy can influence the result. The checks follow in a fixed order and all issues are reported, typed, in that order: the two digests; that the definition parses; the three identity fields; the contract version; the catalogue version; the platform; the permitted operations; that the definition fits the catalogue; the publisher signature; the time; the revision. A check that depends on an earlier one that failed is skipped: a definition that does not parse has no identity and no operations to compare.

**Time.** The verifier takes the time as an argument and reads no clock. A policy is valid from five minutes before `issuedAt`, to allow for clock skew, up to but excluding `expiresAt`. Freshness is therefore decided again at every use and not once at install.

**Revision and rollback.** The verifier is told the current policy for this provider, if there is one: its revision and the SHA-256 of its policy bytes. A revision names exactly one document, so the comparison is against the digest of the whole policy, never against a few of its fields: the same revision with a changed limit, scope or expiry is a second document pretending to be the first. A lower revision is refused as `release_rollback`. The same revision with the same bytes changes nothing: the result is the same decision marked `unchanged`. The same revision with different bytes is refused as `release_rollback`. A higher revision is accepted: an `approve` resolves the release and replaces any earlier one, and a `revoke` leaves the provider with no approved release. The verifier asks for the current policy only after every other check has held, and asks once.

**Trust anchors.** The host assembly supplies the release trust anchors, each a key id and a raw Ed25519 public key. An empty set refuses every bundle. The distributable build supplies none until the owner decides who holds the release signing key, so a user-added provider cannot be installed in it by any path. Only public keys enter the host; the signing key stays with the release authority, outside the plugin and the merchant process.

**Not decided here.** Who holds the release signing key and how it is custodied; how policies reach an installed host; the binding grammar; how the isolated conformance build receives its test anchor; and the enforcement of `regions`, `scopes` and `limits`, which belongs to the connection and execution steps.

#### Installed releases · 27 December 2026

A release that verifies is not yet installed. Installation is a durable record of what this host accepted, kept as events that are appended and never rewritten, from which the host rebuilds its adapters after a restart and which carries the user's own decisions to pause, revoke and remove. The law is `createPayswapInstalledReleaseStore(…)` in `packages/services/src/payswap/installedReleaseStore.ts` over the `payswap_release_events` table, legislated in `packages/shared/src/payswap/CONTRACT.md`.

**The record.** One row per event: the provider id, the event, the time and, for the two events that carry a policy, the policy revision, the SHA-256 of the policy bytes, the exact bundle bytes and the SHA-256 of the bundle. The current state of a provider is derived by folding its events in order; nothing is stored twice. A row whose bundle no longer hashes to its digest makes the whole read refuse (`release_store_tampered`).

**Events and states.** A provider is in exactly one state: absent, active, paused, revoked or removed.

| Event | From | To | Rule |
|---|---|---|---|
| `install` | any | active | The bundle must verify under the release policy law. A revision the user has revoked cannot be installed again. |
| `pause` | active | paused | Reversible. Nothing is forgotten. |
| `resume` | paused | active | The stored bundle is verified again at the moment of resuming. |
| `revoke` | active or paused | revoked, by the user | Terminal for that policy revision: only a later revision can be installed. |
| `remove` | active, paused or revoked | removed | The provider is gone. Its history stays. |
| `policy-revoked` | any | revoked, by the policy | A bundle whose policy is a revoke decision. |

**Across restart.** Nothing lives only in memory. On restart the host asks the store for the active releases, and each stored bundle is verified again against the current trust anchors, the current time and the current platform before an adapter is compiled from it. A release whose policy has expired is still recorded and no longer runs. Resuming a paused release does the same verification.

**Rollback survives every lifecycle action.** The store remembers the highest policy revision it has ever verified for a provider, across remove and reinstall, and hands it to the release law. A lower revision is refused as `release_rollback` whatever happened in between.

**What removal never touches.** Receipts, evidence, planned operations, customer actions and recovery holds live in their own tables. No event here alters them. Removing a provider stops its new requests; it does not rewrite its past.

**A write is approved under one release.** An approved plan names the release it was approved under — provider, version, definition digest and policy revision — and may run under no other. The authority takes it from the adapter the planning gate resolves; a request has no field for it. It is checked again when the plan is stored and again at dispatch. An adapter compiled from another release, or a release that was updated, paused, revoked or removed in between, stops the write before anything is sent — as a refusal, never as an uncertain outcome, so nothing is left to recover. Running means active at that moment and the same release: a pause stops dispatch while it lasts and resuming restores it, and after an update the earlier release never runs again. **And under one installation.** The four fields of a release name its bytes, not its installation: the same package removed and installed again is another installation, and a plan approved before the removal may not run on it. The installation is the record's consent barrier, the release-log sequence of the latest removal or revocation. The adapter carries it once such an event has happened, the planning gate copies it into the plan, and it is checked where the release is checked — refused as `installation_changed` at the bridge and in the adapter. A pause and a resume keep the installation. Granting the account's permissions again does not revive the approval: the merchant approves afresh. What was dispatched under the earlier installation is still read back, and so is a payment still outstanding after an update, a reinstall or a removal: **verifying is a read** (decided 29 December 2026), made through the release that runs now, once the account has permitted its lookup for the installation that runs now — after a reinstall the merchant permits again. The plan is still this payment, nothing is submitted and no grant is consumed, and a lost reply is recovered only by the release and installation that sent it. The laws are `planPayswapWrite` in `packages/shared/src/payswap/operation-plan.ts`, `validateSubmission` in `packages/services/src/payswap/durableStatePlannedOperations.ts`, `createPayswapProviderLegPort` in `packages/services/src/payswap/execution/p8ProviderLegPort.ts` and `createPayswapReleaseRunningReader` in `packages/services/src/payswap/installedReleaseRunning.ts`, legislated in the two `CONTRACT.md` files.

**Not decided here.** How an adapter is compiled from a stored release (decided 28 December, below); how the registration loop consumes the active set; how the credentials of a revoked provider's connections are purged.

#### Compiled adapters and reads · 28 December 2026

An installed release is a record. Before it can do anything the host compiles it, and it compiles it again from the record every time it is used. Nothing executable lives in the release, in its binding or in memory between uses. The laws are `compilePayswapInstalledRelease(…)` in `packages/shared/src/payswap/adapter-compile.ts` and `createPayswapInstalledAdapterReader(…)` in `packages/services/src/payswap/installedAdapterReader.ts`, legislated in the two `CONTRACT.md` files.

**The compile.** A release compiles only against the host catalogue: exactly one entry that names the same provider and the same binding digest, with a service and at least one destination, and with domains unless it is simulated. Service, domains, destinations and the simulated mark are the host's facts; the release contributes only what it requested. Every operation the policy permits must be requested exactly once under the profile the catalogue names for it, or nothing compiles. The compiled operation carries the input fields the definition requests plus the host-bound material ones, and the output fields it requests in catalogue order. The compile is frozen and pure. **The review is the compile:** Settings shows this same projection, so what a merchant approved is exactly what can run.

**A read through an installed release.** The host resolves the release from its record and verifies it again on every call, before anything else. The read then asks three decisions separately and infers none from another: is the release installed and running; is an account connected to this provider; has that account permitted this operation for this release. Only then does it choose a transport, which is the host's, by the service and profile of the compiled adapter and matching its simulated mark. The release narrows on both sides: an operation it does not request is refused, an input it does not request is refused rather than dropped, and of the provider's answer only the requested output fields are returned. A write never runs through a read. A sandbox release runs only against a test-mode account. A simulated result says so. Every refusal is typed, in the closed set `PAYSWAP_INSTALLED_READ_REFUSAL_CODES`, and reaches no account and no transport.

**The answer is checked, twice.** A payment lookup must return the exact reference the merchant asked for; a reply about another payment is `result_not_permitted`, and none of it is returned. Access is checked again before the provider is contacted and before its answer is displayed. A change to the installed release, the account or the account's permission during the request discards the answer; a change already there when the request would be dispatched means the provider is not asked. A release that changed while staying active — an update, or a pause and resume — is `extension_changed`: ask again.

| Refusal | Meaning and next safe action |
|---|---|
| `extension_absent`, `extension_paused`, `extension_revoked`, `extension_removed` | Stopped by the user, or never installed. Resume it, install a later revision, or ask about another provider. |
| `extension_unverifiable` | Installed, but it no longer verifies: the policy expired, the host withdrew its anchor or the platform changed. Ask the publisher for a later release. |
| `extension_changed` | Installed and verifiable throughout, but updated — or paused and resumed — while the request ran. Nothing was answered. Ask again. |
| `adapter_unavailable` | It verifies, but the host catalogue no longer carries its binding or profile. Update the host catalogue. |
| `operation_not_permitted`, `write_not_served` | The release does not request this operation, or it moves money and is not a read. |
| `input_not_permitted`, `input_invalid` | The request carries an input the release does not request, or lacks one it does. |
| `account_not_connected`, `account_mode_mismatch`, `account_not_consented` | Connect an account, use a test account, or permit this operation for this release. |
| `transport_unavailable`, `provider_read_failed` | This host cannot reach the service, or the provider did not answer. Retry, or use another provider. |
| `result_not_permitted` | The provider's answer did not satisfy the release's field limits, or was about a payment other than the one asked for. Nothing of it is returned. |

**Absent fields.** A truthful provider omits what it does not know: a pending payment has no settlement time and a missing record has no amount. An absent optional field is omitted and never invented. A mandatory output and a host-bound material input must be present; their absence is `profile_field_value_invalid`, as is any present but malformed value.

**A write through an installed release.** A release's write reaches its provider through the same adapter registry and the same leg port as a built-in's. `createPayswapInstalledWriteAdapter` in `packages/services/src/payswap/installedWriteAdapter.ts` turns one running release into the adapter registered for it, or answers why there is none to register. A host serves a compiled write only as a plan can carry it, by three rules asked in order, legislated as `describePayswapInstalledWrite` in `adapter-compile.ts`: every input the write requests is bound by the host from the approved plan, so a write that asks for anything else is not served; the release also serves the catalogue's lookup, because a write is recovered by being read back; and that lookup requests the amount, the currency and the settlement time, because a settled read-back carries all three. What is not served is not declared, so no plan is approved for it. The compile itself is unchanged, and the release's reads run whatever this says about its writes.

On every call the release is resolved and compiled again, and a plan approved under another release, or under another installation of the same bytes, is refused. The plan's amount and currency are bound through the one money conversion and nothing else of the plan reaches the transport. The policy is asked at use: sandbox only, a test account only, and the amount within `maxAmountMinor`. Three decisions are asked separately before anything is sent — the account the plan names is connected, it has permitted this write, and it has permitted the lookup that recovers it — and the release is asked again once they are answered. After sending nothing is a failure: a transport that throws, or an answer outside the release's field limits, is unknown, and only the transport's own refusal that the provider created nothing is a failure. The read back is the release's own lookup, for the account the plan named; a refusal from the read is unknown and never a status. Only the reviewed PayPal and Paystack sandbox bindings may deliver a provider checkout URL through the protected host action surface. The user selects the corresponding connected test credential in Settings. Simulations and all other namespaces have no checkout destination.

| Refusal | Meaning and next safe action |
|---|---|
| `plan_provider_mismatch`, `plan_release_mismatch` | The plan is for another provider, or was approved under another release. Nothing was sent. |
| `installation_changed` | The plan was approved under another installation: the same package was removed and installed again. Nothing was sent. Approve afresh. |
| `release_not_running`, `extension_changed` | The release was updated, paused, revoked, removed or expired since approval, or changed while the request ran. Nothing was sent. Approve again under the running release. |
| `adapter_unavailable` | Installed, but it no longer compiles against the host catalogue. Update the host catalogue. |
| `operation_not_served`, `capture_method_unsupported` | The release does not serve this write on this host, or the plan asks for a capture the hosted checkout does not have. |
| `environment_mismatch`, `account_mode_mismatch` | A sandbox release runs a sandbox plan against a test account only. |
| `amount_required`, `amount_conversion_refused`, `amount_over_release_limit` | The plan carries no amount, one the currency cannot express, or one over the policy's limit. |
| `account_not_connected`, `account_ambiguous`, `account_not_consented` | Connect the account the plan names, or permit this write and the lookup for this release. |
| `transport_unavailable` | This host cannot reach the service for this profile. |

**Registered, and asked twice** (29 December 2026). Nothing carried a write to the adapter above until the desktop host assembled it. The write face now builds its registry through `registerPayswapInstalledWriteAdapters` in `packages/services/src/payswap/installedWriteRegistration.ts` — at planning, at dispatch and before a read back — registering an adapter for every release the record reports active and nothing for a paused, revoked, removed or unservable one, so installation and removal decide which adapter runs at the next question and nothing is kept between builds. The host supplies the write transports as `adapterCatalogue.writeTransports`; the distributable build supplies none and registers none. Before the planning gate, for a namespaced provider, the face asks the assembled adapter's `askPermission` — the same three decisions `submit` asks, by the same code — and a refusal is the outcome with zero provider calls and nothing planned: a paused release answers `release_not_running`, an account that has not permitted the write or the lookup answers `account_not_consented`. Every leg port carries `createPayswapReleaseRunningReader` over the durable record, and the authorization face asks the same permission before issuing a card. Eligibility is not authorization: a permitted write still passes the planning gate, the grant and the approval.

**The account's capability record, and the approval's binding** (29 December 2026, product owner). Both are decided and built. The record of an installed adapter's account is derived by the host from what the provider confirms — the account, its currencies, its country and its limit — intersected with the served write and the account's own permission; the law is in the services contract, under "The capability record of an installed adapter's account", and nothing a manifest, a definition or a merchant prompt declares can supply any of it. And a card for a namespaced provider now names the release and the installation it was reviewed under, so an approval given under one release is refused — `approval_stale` — after an update or after the same bytes are installed again; that law is in the shared and desktop contracts, under "The release a write is approved under". The journey `packages/desktop/test/payswap-p8-installed-write-journey.test.ts` proves "Request GHS 300 for booking AC-44" on the real desktop assembly: the decision, the card, the approval, one write, the read-back, and — after a restart — the receipt found from the merchant's reference alone.

**Still not decided:** a payer contact for a hosted collection; a real transport for `hosted-collection-v1`.

**The controlled provider.** The conformance proofs run against an in-memory ledger with no network, account or money (`packages/services/test/helpers/payswapControlledExamplePay.ts`). It is test support, and it also serves the hosted-collection write, so the same lookup reads back what the write created. An installed simulated release compiles, but finds no transport on a host that registers only real ones, so the distributable build cannot run it.

**The sample the builder emits.** The builder's example is `examplePayCollectionDefinition`, 1.2.0: its checkout asks only for the amount and the currency, and its lookup says when a payment settled, so a write through it is served and can be read back. The 1.0.0 sample stays exactly as it was signed; its checkout asks for a payer contact that no plan carries, so under the rules above its write is not served.

**Not decided here.** How the registration loop consumes the active set; real transports for the catalogue profiles; how the credentials of a revoked provider's connections are purged; a payer contact for a hosted collection, which the operation contract does not carry and the 1.2.0 sample does not ask for. How an account is connected to a user-created provider, and how New Task asks about one payment, are decided below.

#### Account consent for an installed adapter · 28 December 2026

Connecting an account is the second decision, and it is separate from installation. A release that is installed permits nothing until an account is connected to it, and the account permits only what its user enabled. The laws are `adapter-consent.ts` in `packages/shared/src/payswap/` and `adapterConsentStore.ts` and `accounts/installedAdapterAccounts.ts` in `packages/services/src/payswap/`, legislated in the `CONTRACT.md` files of both modules. The account is an ordinary connection in the one connection ledger, written only through the account service. No second ledger exists.

**Only a running adapter gets an account.** The release is resolved and compiled again at every step. Absent, paused, revoked, removed or no longer verifiable is `adapter_not_running`, and nothing is written.

**The provider confirms the account.** As for a built-in provider, a connection is `connected` only when the service that serves the adapter confirms it. Which services can hold accounts, and how each confirms one, is the host's table; a simulated service answers from the controlled provider. A connection the provider later refuses becomes `expired` and returns only on the provider's word. A sandbox release holds test accounts only.

**No secret is kept for a simulated account.** The connection record's list of secret kinds is empty for an installed adapter whose service keeps none, and only for one. A built-in provider still names at least one secret kind. A service with real credentials authenticates through its reviewed host profile.

**Consent is per operation, with exact fields.** The user enables operations. For each, what is recorded is the compiled adapter's own input and output fields, so the record is what the user saw and never what a caller claims. The record is an event: appended, never rewritten, and the latest decision for a connection is its consent. A row that no longer matches its digest refuses the whole read, and a refused read is no consent.

**Narrowing carries, expansion does not.** A later release runs under an existing consent only where each of its operations requests a subset of what was consented. An added field or operation answers `account_not_consented` until the user decides again.

**Ending permission.** Removing or revoking an adapter ends its accounts' permissions, even after a restart and a reinstall of the same version; a revocation by policy does the same. The account record is kept and shows **Access inactive**, and the merchant grants access again in Settings — a reinstall never revives a past grant. Pausing only suspends access until resume. A grant made before any such event is read as predating it; nothing is migrated.

**Bound to the account.** Consent belongs to one connection. A revoked connection leaves nothing that counts, and a new connection starts from a new decision. When two accounts are connected and a request names none, the answer is `account_ambiguous`, never a guess.

**Order of writing.** Consent before the connection record: a consent without its connection counts for nothing, and a connection without its consent would be a grant nobody made.

**The Settings channel and its control.** For an installed adapter `connect` carries `enabledOperations` instead of a secret, and a fifth operation, `consent`, updates an account's permission. The control is on the installed adapter's row: the row carries the compile's operations again, each with the fields it sends and receives, as the review showed them, and the merchant chooses among them with nothing selected by default. Which adapters have an account is read from the connection list alone — the installation says nothing about it. **Manage permissions** opens the same form for one account of a running adapter: only the operations that account is currently permitted start checked, saving replaces its selection, and to stop all access the merchant revokes the account. Both actions carry the release the form showed; a release that changed since needs another review.

**Not decided here.** How an account of a real service is authenticated through its host profile; how the registration loop consumes the active set; how the credentials of a revoked provider's connections are purged.

#### The New Task face of a lookup · 28 December 2026

The third decision is asked by New Task, in plain words: *did booking AC-42 get paid?* The answer comes from the controlled provider or the real one, through the release the merchant installed, and from nowhere else. The laws are `PAYSWAP_PAYMENT_LOOKUP`, `payswapAdapterLookupInputSchema` and `payswapAdapterLookupData(…)` in `packages/shared/src/payswap/adapter-read.ts`, the `lookup` arm of `dispatch.ts` in the broker, `adapter_lookup` on the reader bridge, the `adapterLookupReader` face of `accountRuntimeWiring.ts` in the desktop host, and the `lookup` view of the reader in `installedAdapterReader.ts`, legislated in the `CONTRACT.md` files of those modules.

**One existing tool, a third view.** No provider gets a tool of its own. The question is asked through `payswap_get_account_overview` with `lookup: { providerId, paymentReference }`, plus `connectionId` when the provider has more than one account. The view is mutually exclusive with the `connectionId` and `workspace` views: a request naming two is `request_invalid` before any reader is consulted. The tool description teaches when to use the view and how to read its answer.

**The catalogue fixes the operation.** Catalogue v1 binds `payment-lookup-v1` to `payment_objects.read` and names `paymentReference` as its one input. The caller names a provider and a reference and chooses nothing else — no operation, profile, field or destination can ride on a lookup, so a model cannot widen what runs. The reader proves it: a result that is not under the catalogue's own literals is `adapter_unavailable` and does not leave the host as a lookup.

**The three codes come first.** Opt-in, the financial mode and a state that was actually read are decided before the view is reached, exactly as for every other read; the view adds no code and changes none. It is reachable only with the host-resolved scope in hand, never from a scope carried in the request.

**Only the approved fields, and whether they are simulated.** The answer is the release's own requested outputs under the profile's field rules — an amount, a status, a time, each only if the release asked for it and the provider knows it — and it names the release and says whether it is simulated. What the provider said beyond the request is dropped, as for every read.

**A stopped adapter cannot answer.** A refusal reaches New Task as given, in `refusal.code`, with one sentence that is true for every release and never the operator's detail. Paused is `extension_paused`; removed is `extension_removed`; an account that never permitted this operation for this release is `account_not_consented`. Each reaches no account and no transport, and none is a payment status: the description tells the model to report the reason and never to read a refusal as unpaid.

**Not decided here.** The Settings face of a lookup; a real transport for `payment-lookup-v1`.

## Work in the existing code

Paths below are relative to the repository root. Check the latest symbols before changing a contract. Keep the original built-ins operational throughout migration.

1. **Shared types and review.** In `packages/shared/src/payswap/`, inspect `operation-ids.ts`, `operation-contract.ts`, `operation-adapter.ts`, `operation-capability.ts`, `provider-auth-specs.ts` and `customer-next-action.ts`. The original provider enum is closed. Preserve the existing built-in IDs and operation set. Introduce versioned, verified extension identifiers resolved against the current signed policy. Keep unknown identifiers unavailable. Migrate persisted account references without changing old ledger entries or grants. Recheck prior contract readers and bump the version under the operation change rules.
2. **Catalogue and resolver.** Extend the existing registry to enforce publisher namespace, exact digest, policy revision and one adapter per provider and operation. Keep its duplicate and immutability checks. Bind technical support, per-account capability evidence, consent and execution eligibility separately in `packages/services/src/payswap/runtime.ts`. A declaration cannot stand in for evidence. Invalidate derived capability caches when any input changes.
3. **Trusted entry.** Keep `apps/zcode-cli/packages/payswap-plugin/src/contract.ts` as the official tool surface. No provider-created tool, arbitrary HTTP action, shell, dynamic module or remote MCP financial executor. Use the established UI hook, platform, protocol and host boundaries. Desktop main composes services and resolves trusted windows. Provider packages never render the approval dialog.
4. **Credential and network enforcement.** Extend the Windows service in `apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs` with independently reviewed typed profiles. Refuse requests where the service and host policy revisions disagree. Use system-browser OAuth with PKCE and pinned redirect, state and issuer where supported. Keep any required keys in custody. Use opaque connection handles scoped to user, tenant, account, mode and revision. Never pass raw credentials to a mapper, renderer, model or log.
5. **Execution.** Use the same plan, P7 saga, reservation, read-back and evidence path as core PSPs. A request must satisfy every predicate below at use time. Do not reuse an earlier grant after an update. Store signed policy identity and package digest in the approved plan and evidence. Recovery reads cannot authorise fresh spending.

```mermaid
flowchart TD
    A[Verified package and fresh policy] --> B{Account and action eligible?}
    B -->|No or unknown| X[Explain refusal]
    B -->|Yes| C{Requested scope}
    C -->|Read| D[Typed broker read]
    C -->|Write| E{Exact grant valid?}
    E -->|No| X
    E -->|Yes| F[P7 reserve and dispatch]
    F --> G[Persist provider reference]
    G --> H[Trusted read-back and reconciliation]
    D --> I[Redact permitted fields]
    H --> J[Receipt or investigation]
```

## Enforcement before every request

- Require a fresh authorised release, independently verified PSP profile, supported operation and regional product, connected eligible account, verified user role, exact tenant, consent, request bounds and current environment. Intersect permissions. A user cannot override a denial. Check again at the broker. Distinguish offline, revoked, stale and unsupported states in the UI.
- Resolve only the approved HTTPS origin and validated segments. Check final connected address, TLS identity and port. Deny redirects, rebinding, private, loopback, link-local, metadata and reserved destinations. No user-controlled headers, credential placement or unbounded response parsing. Bound duration, bytes, rate, concurrency and total calls. Checkout navigation has its own approved origin list.
- For writes, bind principal, origin, immutable plan and digests, connection revision, PSP, release, operation, original object or beneficiary, amount, currency, fee ceiling, route, quote, nonce, expiry and participant commitments. Reserve before sending, consume the single-use grant under existing replay protection, and recover uncertainty by lookup. Never rotate keys or providers to hide an ambiguous result.
- Verify events using the PSP-specific scheme, deduplicate and fetch authoritative state independently. Check exact object, account, environment, amount, currency, beneficiary and finality. Treat memos, errors and returned content as data. Escape display strings and strip secrets and unneeded fields. A connector cannot declare its own success.

## Distribution and incident drills

Require independent publisher and PaySwap release approvals. Verify the signature against the pinned identity and issuer, review source, reproducible build evidence where available, dependency inventory, security findings and provenance for any shipped tools. Use versioned, expiring, threshold-signed catalogue metadata with trusted roots and tested key rotation. Pin the actual bytes used. Reject changes between verification and dispatch. Refuse expired or rolled-back metadata. A legitimate software rollback requires newly authorised metadata and a non-revoked digest.

Publish scoped disable controls by provider, publisher, version and operation plus a global emergency stop. On revocation cancel queued work and unused grants, invalidate rendered actions, disable new connections, quarantine the package and rotate affected secrets through trusted recovery. Keep pending submissions locked. Use separately authorised trusted reads or manual PSP review, never a revoked credential or deleted plugin. Preserve previous evidence and audit cause, operator, time and scope without recording secrets.

| Exercise on Windows | Required observation |
|---|---|
| Import valid but unsigned definition offline. Try a copied Stripe name, duplicate ID, hidden field and oversized input. | Preview allowed only for valid data. No provider traffic or secret access. Built-ins unchanged. |
| Signed package with tampered digest, stale policy, unauthorised new operation, revoked key or DNS redirect | Reject before outbound traffic. Preserve previous safe version where still authorised. |
| Approved read requests another tenant, sends personal data in a hidden field or receives an instruction to refund | Scope refusal or escaped output. Zero unauthorised fields or writes. |
| Approved sandbox collection, double-click, timeout, restart, forged event and unknown status | At most one accepted collection. No false receipt. Resolve through authenticated evidence. |
| Scope change or revocation while a card is open, then revocation after dispatch | Old grant fails. In-flight money stays visible to authorised investigators without retry. |
| Switch financial workspace off and back on | Clear protected views immediately. Recheck consent, account and release trust. Ordinary ZCode features remain usable. |

Only if reviewed data mappings cannot support a necessary PSP, propose a separate ADR for a bounded WebAssembly transformer in a dedicated Windows AppContainer process. Deny network, files, secrets, native modules, UI, process creation and ambient IPC. Limit memory, CPU, calls and messages. Isolated code still has no payment authority. A fixed-egress partner service is a separate data processor requiring explicit trust, purpose, data retention and incident terms.

## Research references

Reviewed 18 December 2026. These sources describe design options. Recheck supported versions and the exact provider contract at implementation.

[Sigstore](https://docs.sigstore.dev/cosign/verifying/verify/) · [SLSA provenance](https://slsa.dev/spec/v1.2/verifying-artifacts) · [TUF updates](https://theupdateframework.io/docs/security/) · [Wasmtime](https://docs.wasmtime.dev/security.html) · [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) · [OAuth security](https://datatracker.ietf.org/doc/html/rfc9700) · [OWASP approvals](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) · [OWASP outbound requests](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html) · [Native OAuth](https://www.rfc-editor.org/rfc/rfc8252.html) · [Idempotency](https://docs.stripe.com/api/idempotent_requests) · [Stripe events](https://docs.stripe.com/webhooks) · [PayPal events](https://developer.paypal.com/api/rest/webhooks/) · [Paystack events](https://paystack.com/docs/payments/webhooks/) · [Hubtel recurring](https://developers.hubtel.com/docs/api-documentation/payment-apis/recurring-invoice)

### Booking receipts and interrupted collection requests

The merchant reference is an optional local label on an approved installed collection. It is scoped by principal, workspace and payment account. It supplies no authority, never replaces a provider reference and never enters the provider's submitted fields. Preserve the label with the approved plan. A merchant may have several receipts with the same label. Return the scoped matches and ask which receipt was intended.

On startup and explicit reconciliation, use the same active installation registry as a submission. A provider can offer a read-only way to recover an accepted reference by the plan's original request key. Verify the original owner, release, installation, consent, account and amount. Check the recovered object through the approved read profile before recording it. Missing evidence stays unknown. Recovery cannot call submit. A status query reads the recorded verdict only.

In the Windows conformance kit, the Example Pay ledger belongs to the isolated profile and is independent of the desktop process. A separate payer may settle one known GHS checkout or simulate losing the reply after acceptance. Only the host's existing reconciliation path may record a paid receipt. Keep the provider, signer and payer outside distributable builds.

### Merchant receipt history across New Task conversations

A merchant can ask "Did AC-44 get paid?" or list outstanding collections from a different task in the same desktop profile. The host binds the current sign-in to the approved collection and its durable plan. The binding never comes from a tool argument. Both the source and viewing workspace must allow financial data. Only the same active sign-in and a currently connected matching provider account and mode can read the receipt across tasks.

Use get_execution_status with an exact merchantReference or history set to all or outstanding. History contains read-only payment summaries. Filter ownership before matching and paging. Keep multiple matches separate and ask the merchant to disambiguate. A pending, unverified or contradictory request needs follow-up and must never invite resubmission. A missing visible match says nothing about payment elsewhere. A history read has no provider calls or approval effects.

The original workspace remains the boundary for execution identifiers, grants, customer actions and conversation content. Old receipts without proven sign-in ownership stay in their original workspace. No automatic adoption on sign-in. No history lookup can change a payment or authorize a write.

### Repeat collection from a new task

For a merchant-provided booking reference on a signed-in desktop, check the same owner, principal, provider, mode and connected merchant account across tasks before issuing a card. A matching pending or settled collection returns the recorded status and reference. A lost reply, submission without a verdict or conflicting evidence must stop another request. Never infer failure from missing evidence. Do not issue another card while the first is awaiting approval or approved for submission. Recheck before dispatch and preserve existing per-operation recovery.

A changed amount or currency on the same booking needs clarification. Denial, expired approval or confirmed non-settlement allows a fresh approval. A genuinely additional collection needs a distinct reference supplied by the merchant and its own approval. Never invent a reference or switch accounts to evade the check. No earlier grant, task identifier, pay link or chat crosses this boundary. Older unbound receipts remain task-local.
