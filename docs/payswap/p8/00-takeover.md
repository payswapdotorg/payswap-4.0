# P8 take-over note

Written 2026-12-08 by the P8 TL. Read this before touching anything: it states what is
proven, what is only written down, and what is still a decision for the owner. If a claim
here is not backed by a commit or a command you can re-run, treat it as unproven.

## Where the work lives

| Thing | Where |
| --- | --- |
| Contract + capability gate + plan/recovery + outcome | `packages/shared/src/payswap/` |
| P7 leg-port bridge (the single execution path) | `packages/services/src/payswap/execution/p8ProviderLegPort.ts` |
| Stripe write adapter | `packages/services/src/payswap/providers/stripe/writeOperations.ts` |
| ISO 4217 minor-unit conversion (single implementation) | `packages/shared/src/payswap/money-units.ts` |
| Contract + provider matrix (docs, PR #171) | `docs/payswap/p8/`, `docs/payswap/provider-facts/*-write.md` |
| Canonical status register | `docs/payswap/p0/10-roadmap.md` — **P8 is still `in_progress` and its row must not be edited by anyone but the TL in the change that proves the work** |

Branch `feat/p8-operation-contract` carries the code; branch `docs/p8-provider-write-matrix`
carries the docs. Both are open PRs (#172, #171). Neither is merged.

**On `main` today, none of this exists.** A fresh clone has no P8 contract, no adapter, no
`docs/payswap/p8/` beyond the two matrix files in #171. If you are taking over and `main` looks
empty of P8 work, that is why — do not start over, review and land the two PRs.

Both branches are green on `gates`, `gates-windows`, `desktop-e2e` and `roadmap-integrity` at
the heads named above. `gates-macos` is cancelled without a runner, so the `ci` workflow still
reports `failure`; that is the only red check and it is not a code failure.

## What is proven, and how

Proven means: a test asserts it, and the test runs in CI's engineering project.

- **Contract v2.0.0** — request schema, six closed write operations, refusal codes, capability
  gate, outcome/status derivation, plan and recovery decisions. 98 tests across the shared
  modules.
- **One execution path** — `payswap-execution-saga` remains the only executor. The shared
  package exports a plan function, never a dispatcher (regression test asserts this).
- **Leg-port bridge** — 13 tests. Every mismatch (leg, operation, authorization, amount,
  currency) refuses with zero provider calls.
- **Stripe request mapping and outcome mapping** — 36 tests against a fake transport: minor-unit conversion, the
  `Idempotency-Key` header, `Stripe-Account` placement, confirm/capture/refund/payout/
  transfer bodies, and every refusal that must happen before the network.
- **Outcome mapping** (inside those 36) — decline, `400/401/403/404` → failed, and `409/429/5xx`/transport
  failure → `unknown`. The `unknown` cases are the ones that matter: reporting `failed` there
  would invite a second money movement.
- **Money conversion** — 11 tests, including `JPY` (exponent 0) and `KWD` (3), trailing-zero
  handling, and refusal of sub-unit precision rather than silent rounding.

Commands (the repo has no `node_modules` installed on this machine; these are the ones that
worked):

```
pnpm typecheck && pnpm lint          # what CI runs; needs an install
node scripts/architecture/architecture-check.mjs check
pnpm test:engineering                # the engineering project, includes the files below
```

New test files, all registered in `scripts/engineering-test-files.json`:

- `packages/services/test/payswap-p8-provider-leg-port.test.ts`
- `packages/services/test/payswap-stripe-write-adapter.test.ts`
- `apps/zcode-cli/packages/bootstrap/tests/payswap-money-units.test.ts`

## What is NOT proven

Say this out loud in any status report; it is the honest part of the handover.

1. **No sandbox call has ever been made.** There are no Stripe/PayPal/Paystack sandbox
   credentials in this environment. Every provider interaction above was tested against a
   fake transport. No §6 proof row can close, and P8 cannot reach `gate_passed`.
2. **macOS coverage is unproven.** The `gates-macos` job receives no runner (job starts, zero
   steps, cancelled), so the `ci` workflow reports `failure` even when `gates`,
   `gates-windows`, `desktop-e2e` and `roadmap-integrity` pass. That is an infrastructure
   question, not a code question — confirm before assuming a red check means broken code.
3. **No New Task tool surface.** The ZCode New Task integration does not exist yet.
4. **PayPal and Paystack write adapters do not exist.** Only Stripe has one.

## The one design fact that will bite you

`PayswapExecutionLegSubmission` (P7) and `PayswapProviderSubmission` (P8) are **not** the
same shape. The leg carries eight fields; the approved command also carries the beneficiary
destination, the canonical object reference and `captureMethod`. The bridge therefore
registers the approved command under its idempotency key and **verifies** it against the leg
before dispatch. Do not "simplify" this into a field-by-field translation: reconstructing
those three fields from the leg means guessing, and guessing is how a route leg spends money
under a different approval.

The reservations/plans store is in-process. Crash recovery needs it on a durable ledger
keyed by idempotency key, or a restart will (correctly) refuse with
`p8_bridge:plan_missing_for_leg`.

## Open decisions — owner, not implementer

1. **Decision-record resolution.** `executeRoute` wants
   `PayswapExecutionAttemptInput` with `attemptedIntent` and
   `decisionRecord.settlementRoute`; a P8 request carries only
   `{intentId, intentRevision, routeId, legId, factsDigest}`. Either the host that owns the
   decision store resolves one from the other, or the request surface grows. Do not let a
   worker improvise this.
2. **Amount-less legs.** `collections.confirm` and a full `refunds.create` have no amount of
   their own. The bridge does not compare an amount for those and no `0` enters the evidence
   chain — the route's expectation is checked at read-back. If P7's port later makes
   `amount` optional, that is a P7 change with its own review.
3. **Broker operation extension (D11).** Still needs agreement before any read/write op is
   added to the closed broker set.

## Next steps in order

1. Merge docs (#171) and code (#172) — no register row change in either.
2. Worker 1: Stripe, alone, against the landed contract, against a **fake** transport first.
   Freeze any correction Stripe forces into the contract before Workers 2/3 start.
3. The moment sandbox credentials exist: one genuine Stripe sandbox write, read-back,
   evidence, and only then the register row moves.
4. PayPal and Paystack adapters, then the New Task tool, then P8-I-b reconciliation, then
   native Windows acceptance.

## Rules that are not negotiable

- No live-money activation. The operator gate is closed.
- No model-supplied credentials, principals, grants or beneficiary verification.
- One concern per PR. RED → GREEN → PROVE; no milestone closure on mocks or green unit tests.
- `unknown` is never `failed`. `409/429/5xx`/timeouts all mean "read back first".
- Never commit, log or echo a secret. Credentials stay in the host store.

## Handover hygiene

A previous turn received a pasted credential dump in this workspace. It must be treated as
compromised: the GitHub PAT used for pushing should be rotated to a fine-grained token scoped
to this repository only (Contents + Pull requests write), and the attachment deleted. Do not
reuse any key from it.
