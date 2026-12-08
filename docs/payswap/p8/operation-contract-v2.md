# P8 — closed provider-operation contract v2 (specification)

**Status:** specification, TL-owned. **No implementation is merged.** This document is written
before code, per the implementation playbook §4.1, and the code wave must land against it.

**Implementation target:** `packages/shared/src/payswap/operation-ids.ts`, `operation-contract.ts`,
`operation-capability.ts`, `operation-outcome.ts`, `operation-adapter.ts`,
`operation-authority.ts` — shared law modules, alongside `grant-ledger.ts` and `approval-card.ts`.
Tests are registered in `scripts/engineering-test-files.json`.

**Relationship to P7:** v2 is an extension of the P7 leg contract, not a replacement. The existing
`PayswapExecutionLegPort` (`packages/services/src/payswap/execution/executionPort.ts`) keeps its
three-outcome shape; `submitted`/`failed`/`unknown` retain their meaning, and `declined` maps to
`failed{reason:"provider_declined:<code>"}` at that boundary. `PayswapReadBackOutcome` and
`PayswapReconciliationVerdict` are reused verbatim — v2 adds no second verdict vocabulary.

## 1. Why a versioned contract is required

The existing port takes `providerOperation: string`. An open string lets any worker spell an
operation freely and lets a model name an operation nobody classified. v2 closes the set, so three
independent provider workers cannot invent three architectures, and an unclassified operation fails
at the contract boundary rather than at the provider.

## 2. Closed sets

**Providers:** `stripe`, `paypal`, `paystack`. **Environments:** `sandbox`, `live` — `live` is
refused for every operation until the operator gate opens.

**Writes (6):** `collections.create`, `collections.confirm`, `collections.capture`,
`refunds.create`, `transfers.create`, `payouts.create`.
**Reads (7, spelling unchanged from `PAYSWAP_CAPABILITY_OPERATION_VOCABULARY`):** `collections.read`,
`payment_objects.read`, `transfers.read`, `payouts.read`, `balances.read`, `customers.read`,
`disputes.read`.

Per-operation requirements — kind, subject kind, whether an amount is required or merely allowed,
whether a beneficiary is required, whether the operation is settlement-capable, and whether approval
is mandatory — live in one table, `PAYSWAP_OPERATION_REQUIREMENTS`. The request schema derives its
required/forbidden fields from that table, so the schema and the executor cannot drift.

`collections.confirm` and `collections.capture` stay distinct because only Stripe separates
authorization from capture; where a provider has no split, the operation is `unavailable`
(see the matrix), never silently folded into its neighbour.

## 3. Request envelope

`PayswapOperationRequest`, strict at every level. Every field names its authority source:

| Field | Authority source | Model may set |
|---|---|---|
| `operation`, `provider`, `environment` | contract + host account record | chooses the operation only, from the closed set |
| `principal` `{principalId, workspaceId}` | host session | asserted only; mismatch is refused |
| `account` `{connectionId, providerAccountId, capabilityRevision}` | connection store + capability registry | asserted only |
| `subject` — `new_collection` / `existing_object` / `outbound` / `read_scope` | intent compilation | yes — this is what the human approves |
| `fees` `{basis, amount, disclosedAt}` | host quote | no |
| `intent` `{intentId, intentRevision, routeId, legId, factsDigest}` | route/decision record | no |
| `authorization` `{authorizationId, grantId, grantSequence}` | P7 grant ledger | reference only |
| `approval` `{approvalId, cardDigest}` | Class-B approval card | reference only |
| `idempotency` `{key, derivationVersion}` | P7-A derivation law | no |

Money crosses this boundary as the shared `payswapMoneySchema` decimal string — the same
`{value, currency}` shape doc 06 §2.1 already uses elsewhere. Conversions to a provider's own
representation (Stripe and Paystack take integer minor units; PayPal takes a decimal string and a
currency code) happen **inside the adapter**, from the derived submission command, and are covered
by that adapter's conformance tests. Neither the model nor the request ever carries minor units, so
"12.34" cannot arrive at a provider as 1234 unless the adapter's conversion law says so.

Deliberate absences, each a law rather than an omission:

- **No credentials, keys or scopes.** Secrets exist only under
  `payswap:psp:<providerId>:<connectionId>:<secretKind>`.
- **No `verified` flag on the beneficiary.** The request carries `{beneficiaryId, revision}` only;
  verification is read from the recipient registry at gate time, and `revision` is an optimistic
  lock. "No model-supplied beneficiary verification may be trusted" becomes structurally true.
- **No `grantValid` boolean.** Validity is derived from the ledger.
- **No raw provider parameters.** Unknown keys are rejected, so an endpoint parameter cannot be
  smuggled beside the contract fields.

## 4. Derivation: request → adapter command

The adapter never receives the request. The authority derives a command carrying: contract version,
operation, provider, environment, `idempotencyKey`, `attempt`, `connectedAccountId`,
`providerAccountId`, `principalId`, `legId`, `operationId`, `authorizationId`, the route tuple,
`amount | null`, a resolved `beneficiary | null` (including the provider destination id),
`object | null` and `captureMethod | null`.

## 5. Outcome model — three axes, one derived status

1. **Submission:** `submitted` (provider object exists — this is *acknowledgement*), `declined`
   (provider refused), `failed` (this side failed before the provider could act), `unknown`
   (submitted, outcome unknown). A thrown adapter is **always** `unknown`: the request may already
   have reached the provider.
2. **Read-back** (P7 vocabulary): `settled`, `failed`, `no-record`, `pending`, `unknown`.
3. **Reconciliation** (P7 vocabulary): `settled`, `failed`, `no-provider-record`, `open-pending`,
   `indeterminate`, plus a `contradiction` flag.

Derived final status, in strict priority order:

| Final status | Condition | Settled | Retry |
|---|---|---|---|
| `contradiction_needs_operator` | contradiction flag; or `no-provider-record`; or a settled read-back against a local `failed`/`declined` | no | none |
| `settled` | verdict `settled` **and** read-back `settled` | **yes** | none |
| `failed_not_settled` | verdict `failed`, or submission `failed` | no | new key after re-approval |
| `pending_at_provider` | verdict `open-pending`, or read-back `pending` | no | same key after read-back |
| `unknown_do_not_resubmit` | submission `unknown` with an indeterminate or absent read-back | no | same key after read-back |
| `submitted_awaiting_readback` | settled verdict without settled read-back; indeterminate with a successful submission | no | same key after read-back |
| `provider_acknowledged_not_settled` | submission `submitted`, no read-back yet | no | same key after read-back |
| `declined` | submission `declined`, no read-back | no | new key after re-approval |

`settled` is the only status that may be rendered as settlement. This is what implements
"distinguish provider acknowledgement from confirmed settlement": a `201` from any provider is an
acknowledgement, and only read-back closes a leg.

## 6. Idempotency law

- The key is derived from the grant tuple (P7-A). It is stable across retries of one grant and
  distinct across distinct grants; `attempt` is not part of the key.
- Advancing an attempt is possible only through the contract's own helper; a retry that mints a new
  key throws a typed violation.
- Same key + same fingerprint → `duplicate`: the stored status is replayed and **nothing is
  submitted**. Same key + different fingerprint → `replay_detected`, refused before dispatch.
- The retry window is bounded by the provider's documented retention (matrix §7). Past it, a new
  approval and a new key are required, because the provider would treat the key as fresh.

## 7. Capability gate

Fixed order, first failure only, fail-closed: environment → beneficiary (registry-resolved) →
capability record presence and ownership → revision freshness → operation declared → operation
status → restrictions (amount, currency, country, destination, fee cap). Amount comparison is
decimal-string comparison, never floating point — amounts above 2^53 must not compare silently
wrong.

## 8. The single pipeline

`execute(request, hostContext)` runs ten stages in this order: identity → beneficiary → capability →
approval → grant → dispatch eligibility → replay → evidence (fingerprint, before dispatch) →
submit once → read-back and reconcile.

Two disciplines matter more than the order:

- **Approval is bound to the exact tuple.** The host recomputes the disclosure digest from its own
  state and compares it with the approved card; a changed amount cannot reuse an approval.
- **Evidence failure after dispatch is not a refusal.** If the outcome cannot be persisted after the
  provider was called, the status is forced to `unknown_do_not_resubmit`. Claiming `failed` there
  would be a lie that invites a resubmit.

## 9. Invariants the code wave must prove

| # | Invariant |
|---|---|
| I1 | An operation outside the closed set is rejected |
| I2 | Raw provider parameters are rejected |
| I3 | A beneficiary cannot assert its own verification |
| I4 | Money is the shared `payswapMoneySchema` decimal string (doc 06 §2.1), never minor units and never a float; comparison is decimal-string so `9.99 < 10.00` and `10.0 == 10.00` hold without precision loss |
| I5 | The requirement table, not the schema prose, decides required fields |
| I6 | A model-supplied principal never wins over the host-resolved one |
| I7 | A changed amount cannot reuse an approval |
| I8 | Grant validity comes from the ledger (missing / consumed / expired / wrong principal) |
| I9 | A thrown adapter is `unknown`, never `failed`, and read-back still runs with the same key |
| I10 | An acknowledgement is never rendered as settlement |
| I11 | Settlement requires both the verdict and the read-back evidence |
| I12 | Local failure plus provider settlement is a contradiction, not a settlement |
| I13 | A duplicate replays the stored outcome and submits nothing |
| I14 | Same key with a different fingerprint is refused as a replay |
| I15 | A retry preserves the key |
| I16 | Evidence failure after dispatch forces `unknown_do_not_resubmit` |

## 10. Change control

Additive non-breaking field → minor version. A new operation, a new outcome member, a new refusal
code, or any changed meaning → major version, and all three adapters re-run against conformance.
The compiled JSON Schema is generated, never hand-edited; CI regenerates and fails on drift.
