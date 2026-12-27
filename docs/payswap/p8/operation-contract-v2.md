# P8 — closed provider-operation contract v2 (specification)

**Version guide · 18 December 2026.** This file preserves the original v2 design and its amendments. Resolve the effective version and wire shapes on the selected head from `packages/shared/src/payswap/operation-ids.ts`, `operation-contract.ts` and the registered tool schemas. Product baseline #188 declares 5.1.0 and reviewed #198 declares 5.2.0. Do not downgrade or hand-construct v2 requests. Use the [Windows procedure](windows-payment-journeys.md) for host continuation, typed Checkout references, explicit partial amounts and durable adjudication. See the [canonical roadmap](../p0/10-roadmap.md) for acceptance.

**Implementation target:** `packages/shared/src/payswap/operation-ids.ts`, `operation-contract.ts`,
`operation-capability.ts`, `operation-outcome.ts`, `operation-adapter.ts`, `operation-plan.ts`,
`operation-recovery.ts` — shared law modules, alongside `grant-ledger.ts` and `approval-card.ts`.
There is deliberately **no executor here**: dispatch, grant consumption and evidence belong to P7
(§8). Tests are registered in `scripts/engineering-test-files.json`.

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

The seven read ids exist only as **capability vocabulary** — capability records must be able to
describe what a provider allows us to read. The *request contract* accepts writes only: a read
operation is not constructible through it. Reads keep their existing path
(`readAccountData` / `readBackAccount`), because routing a balance query through the write
pipeline would make it collect an approval and a grant for an operation that never settles.

Per-operation requirements — kind, subject kind, whether an amount is required or merely allowed,
whether a beneficiary is required, whether the operation is settlement-capable, and whether approval
is mandatory — live in one table, `PAYSWAP_OPERATION_REQUIREMENTS`. The request schema derives its
required/forbidden fields from that table, so the schema and the plan cannot drift.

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

The adapter never receives the request. The plan derives a command carrying: contract version,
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
- **The key must be reproducible by the host.** The plan recomputes it from the exact tuple it is
  about to authorize and refuses `idempotency_key_not_derived` when the presented key differs. A
  caller cannot supply a fresh key to slip past replay detection.
- Same key + same fingerprint → the stored outcome is replayed and **nothing is submitted**. Same
  key + different fingerprint → `replay_detected`, refused before dispatch.
- **A fingerprint with no outcome is an unresolved attempt, not a fresh one.** The fingerprint is
  written before dispatch (that is the P7-D2 anchor), so "fingerprint present, outcome absent"
  means the provider may already have the request. The only permitted action is to read back under
  the same identity first (`read_back_before_submit`); never resubmit.
- **Concurrent attempts are mutually exclusive.** One attempt holds a reservation per idempotency
  key; a second one is refused `operation_in_flight`. A reservation older than the host's TTL is
  reclaimable, which is what makes crash recovery possible without allowing a double submit.
- The retry window is bounded by the provider's documented retention (matrix §7). Past it, a new
  approval and a new key are required, because the provider would treat the key as fresh.

## 7. Capability gate

Fixed order, first failure only, fail-closed: environment → beneficiary (registry-resolved) →
capability record presence and ownership → revision freshness → operation declared → operation
status → restrictions.

**An unevaluated restriction is a refusal, not a pass.** The gate evaluates `amount`, `currency`,
`country`, `destination`, `recipientKind`, `purpose` and `feeCap`. Any other declared kind —
`method`, `chain`, `token`, `wallet`, `contractOperation`, `finality`, `product`, `entitlement`,
`rate-limit`, `other` — refuses with `capability_restriction_not_evaluated`. A provider whose
conformance work actually enforces one of those must model it as an evaluated kind (or drop the
record's claim), not rely on the gate guessing.

**A missing fact needed to evaluate a restriction is a refusal, not a pass.** Separate codes make
the gap actionable: `capability_country_unknown`, `capability_amount_unknown`,
`capability_currency_unknown`, `capability_destination_unknown`, `capability_fee_unknown`,
`capability_purpose_unknown`. A `restricted` operation with no restriction detail at all is
`capability_operation_restricted`.

**The gate must be satisfiable together with eligibility (3.0.0).** The P5 eligibility engine
requires a same-kind structured restriction for every constraint a settlement leg queries, and every
leg the intent compiler and the opportunity assembly produce queries `purpose` (the intent's purpose
code) and `recipientKind=verified-recipient`. Both laws read the *same* operation entry, so a gate
that refused those two kinds made them unsatisfiable at once: with the restriction the write gate
refused, without it eligibility refused `eligibility_constraint_unevidenced` — no capability record
could carry a write through a discovery-derived leg. The gate therefore evaluates:

- `purpose` — against the purpose code of the authoritative intent, which the host takes from the
  bound leg's eligibility query. The request has no purpose field and cannot influence the verdict.
  A `purpose` restriction with no host-resolved purpose is `capability_purpose_unknown`; a denied or
  unlisted purpose is `capability_purpose_not_allowed`.
- `recipientKind` — in PaySwap's recipient-kind domain (`verified-recipient`), the same domain the
  eligibility engine adjudicates, and only for a beneficiary the host has verified. The beneficiary's
  provider destination kind is not a recipient kind; `destination` remains the kind that carries it.

Agreement with the eligibility engine is an invariant (I23), not a coincidence: an operation entry
the engine answers `eligible` for a leg's query must not be refused by the write gate as unevaluated.

Amount comparison is decimal-string comparison, never floating point — `9.99 < 10.00` and
`10.0 == 10.00` must both hold, and amounts above 2^53 must not compare silently wrong. The fee
fed to `feeCap` is the **host's** quote; the request's fee field is display material that the host
overwrites.

## 8. Two faces: plan here, execute in P7

P8 does not own a second executor. The split is deliberate and structural:

| Face | Where | What it does |
|---|---|---|
| **Plan** (`planPayswapWrite`, pure) | this contract | identity → environment (host-derived) → capability gate → approval digest → idempotency derivation → adapter support → a `PayswapProviderSubmission`. No IO, no dispatch, no ledger writes |
| **Recover** (`decidePayswapRecovery`, pure) | this contract | reads the prior attempt projection and decides `submit` / `read_back_before_submit` / `replay_stored_outcome` / `do_not_resubmit` |
| **Execute** | P7 `PayswapExecutionSaga` | calls `PayswapGrantLedger.authorizeOperation` (atomic consumption per payer), submits through `PayswapExecutionLegPort`, appends evidence, halts the whole run on any evidence failure |
| **Dispatch** | provider adapter | implements the P7 leg port; maps the derived submission to provider HTTP; never selects the account, never decides authorization, never reports settlement |

Two consequences worth stating plainly:

- **Grant validity and consumption are P7's, not P8's.** A read-only "is this grant green" check
  followed by our own submit would let two concurrent operations observe the same unconsumed grant;
  `authorizeOperation` is the existing exactly-once mechanism and it stays the only one.
- **Evidence failure after dispatch is not a refusal.** The saga already forces a recovery-required
  verdict when an append fails, so no caller can report `settled` on evidence that was not durably
  recorded. P8's status derivation reads the saga's verdict; it does not invent one.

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
| I8 | Grant authorization and atomic consumption belong to P7 (`authorizeOperation`); the P8 plan never decides authorization and never consumes a grant |
| I9 | A thrown adapter is `unknown`, never `failed`, and read-back still runs with the same key |
| I10 | An acknowledgement is never rendered as settlement |
| I11 | Settlement requires both the verdict and the read-back evidence |
| I12 | Local failure plus provider settlement is a contradiction, not a settlement |
| I13 | A duplicate replays the stored outcome and submits nothing |
| I14 | Same key with a different fingerprint is refused as a replay |
| I15 | A retry preserves the key |
| I16 | Evidence failure after dispatch forces a recovery-required verdict (`unknown_do_not_resubmit`); the saga refuses `executed` on any append failure |
| I17 | The environment comes from the host connection record; a request that disagrees is `environment_mismatch` and never selects an adapter or credential store |
| I18 | A restriction kind the gate does not evaluate refuses (`capability_restriction_not_evaluated`), never "satisfied" |
| I19 | A missing fact needed to evaluate a restriction refuses with its own code (`capability_country_unknown`, `…_amount_unknown`, `…_currency_unknown`, `…_destination_unknown`, `…_fee_unknown`, `…_purpose_unknown`) |
| I20 | A fingerprint with no recorded outcome reads back under the same identity first and never resubmits |
| I21 | Concurrent attempts on one idempotency key are mutually exclusive (`operation_in_flight`); a stale reservation is reclaimable |
| I22 | The shared package exports no executor: dispatch, grant consumption and evidence remain P7's |
| I23 | Gate/eligibility agreement: an operation entry the P5 eligibility engine answers `eligible` for a settlement leg's query (`currency`, `purpose`, `recipientKind`) is not refused by the capability gate as unevaluated when the host supplies the same facts — one record must be able to satisfy both laws |
| I24 | A `purpose` restriction is evaluated against the host-resolved intent purpose only; the request carries no purpose, and a record carrying the restriction refuses `capability_purpose_unknown` when the host resolved none |

## 10. Change control

Additive non-breaking field → minor version. A new operation, a new outcome member, a new refusal
code, or any changed meaning → major version, and all three adapters re-run against conformance.

**3.0.0 (2026-12-11)** — two new refusal codes (`capability_purpose_not_allowed`,
`capability_purpose_unknown`); `purpose` moved from the unevaluated set into the evaluated set; the
`recipientKind` value domain was corrected to PaySwap's recipient kind. New codes and changed
meaning make this a major version under the rule above. It was found by the first decision-bound
write to run end to end through the §6 New Task pipe (refused
`capability_restriction_not_evaluated` on a record the eligibility engine accepts); the gate battery
and the eligibility battery had each been self-consistent in isolation and never met on one record.
Adapters map submissions and outcomes and never read gate verdicts, so no adapter code changed; the
adapter batteries re-run against the bumped contract version as the conformance re-check.

**6.0.0 (2026-12-27)** — the `provider` field of the write request widens from the three built-in ids
to any well-formed provider id: a built-in id, or a namespaced id `<publisher>.<name>` under the frozen
identity law in `p9/provider-admission.md`. The meaning changed, because a provider is no longer
necessarily a built-in PSP, which makes this a major version under the rule above. A namespaced id is
untrusted text until the current signed release policy resolves it to an approved release; until then
every consumer refuses it as an unknown provider and nothing falls back to a built-in adapter. The
customer next action record and the desktop card payload widen the same field in the same change, and
the official checkout host table stays keyed by the three built-ins. Stored plans written under
`5.2.0` are read unchanged. Adapters map submissions and outcomes and never read the provider domain,
so no adapter code changed; the three adapter batteries re-run against the bumped contract version as
the conformance re-check.

**Known gap, stated rather than implied:** the JSON Schema emitter from the first draft did not move
into the repository, so there is no `check:schema` gate yet and the schema is not CI-guarded. Until
that lands, the source of truth for shape is the zod schema in `operation-contract.ts` plus these
invariants — not a generated artifact.
