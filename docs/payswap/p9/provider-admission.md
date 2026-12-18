# Adding a payment provider safely

Implementation specification for the [canonical P9 scope](../p0/10-roadmap.md#p9--wider-payment-network-corridor-coverage-and-launch-readiness). Read the [plugin contract](../p0/05-provider-plugin-contract.md), [security addendum](../p0/11-architecture-addendum.md) and [Windows payment procedure](../p8/windows-payment-journeys.md) first. This design extends the existing capability authority. It grants no access by itself.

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

The trusted host separately pins the publisher identity and issuer, PSP identity, content digest, API revision, release metadata version and expiry, permitted regions and modes, operation, required scopes, caps, origin, method, path pattern, query/body fields, secret placement, redirect policy, status semantics and read-back verifier. A new provider whose API cannot fit an existing profile needs a reviewed host change. A community definition cannot map a response to paid, choose a credential, change the beneficiary or author a grant.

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
