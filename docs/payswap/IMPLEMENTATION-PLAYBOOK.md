# PaySwap 4.0 — autonomous TDD implementation playbook

**Audience:** TL, architect, implementation workers and coding agents.  
**Normative relationship:** the canonical roadmap `docs/payswap/p0/10-roadmap.md` owns milestone order, scope, acceptance criteria and current status. The architecture addendum `docs/payswap/p0/11-architecture-addendum.md` owns binding architecture and security constraints. This playbook defines how to execute them; it cannot weaken or replace either.

## 1. Delegated authority: do not ask for the next phase

The product owner has delegated execution of the approved P1–P9 roadmap to the TL. The TL must not stop after a milestone to ask whether it may begin the next milestone. When the previous milestone's defined gates have passed and the evidence-bearing change is merged to `main`, the TL automatically starts the next milestone and updates the canonical status register.

This authority includes ordinary engineering decisions inside the approved scope: task decomposition, worker assignment, implementation details, test selection, refactoring, sequencing of independent tasks, and reversible design choices that respect the existing contracts. Record material decisions in a short ADR in the relevant module/spec; do not ask for approval merely because a new wave is beginning. **Contract/ADR review and phase-gate acceptance are internal TL responsibilities.** The TL may request a worker's independent review, but must not wait for product-owner or ChatGPT sign-off for an in-scope contract, sub-wave, or next milestone. A PR statement such as “implementation is gated on contract approval” means the TL records a checklist-based acceptance against the P0 addendum and passing tests; it is not a new external approval gate.

The delegation does **not** permit:
- Enabling live money movement or submitting production provider writes. The canonical Windows journeys require genuine sandbox or test-mode API calls using authorised test credentials only. Verify the account, mode, endpoint, scope and human approval before dispatch. A live-only API is unavailable for this exercise. Never treat a simulated transport as provider proof.
- Using real customer or production provider credentials, moving real funds, or changing a sandbox integration to live mode.
- Weakening authentication, authorization, peer verification, replay protection, ledger integrity, auditability or a fail-closed rule.
- Changing the P0 normative architecture or expanding the product scope in a way that conflicts with the approved roadmap.
- Irreversible production data migrations/deletion, or accepting a destructive compatibility break.
- Committing to new paid infrastructure/services or external financial/legal obligations not already authorized.

For these cases, stop the affected operation, keep the safe/test path available, document the blocker and evidence, and request the specific operator decision. Continue unrelated work that does not depend on the reserved decision. A security or architecture contradiction is a stop-and-record decision, not permission to improvise a weaker design.

## 2. Authority order and document ownership

| Question | Controlling artifact |
|---|---|
| What milestone comes next? What is in scope? What makes it complete? What is its status? | `docs/payswap/p0/10-roadmap.md` only |
| What architecture/security invariants are mandatory? | `docs/payswap/p0/11-architecture-addendum.md` |
| Where does a financial domain live and who owns its state? | `docs/payswap/p0/06-financial-architecture.md` plus the affected module contract |
| What is the provider interface and evidence requirement? | `docs/payswap/p0/05-provider-plugin-contract.md` |
| How must the team implement and prove a change? | This playbook, subordinate to the artifacts above |
| What code actually exists? | The merged source tree, package scripts, tests, migrations and CI runs—not plans, PR claims or agent summaries |

Do not create another P1–P9 roadmap, status dashboard or shadow acceptance matrix. Task boards and issues are allowed only as task-level execution aids with a link to the canonical milestone. A task board cannot independently mark a milestone complete.

## 3. Team operating model

**During the [first Windows MVP](p0/10-roadmap.md#first-windows-mvp), keep one customer payment in focus.** Start from the [Windows takeover](p8/00-takeover.md) and last verified action. Each change must unblock the chosen path, prove its safety or deliver the build. Stop repeating failures under the [blocker procedure](p8/00-takeover.md#when-progress-stops). Preserve successful evidence. Delegate only genuinely independent work on this path. One TL can own the entire loop. Do not wait to form a team, commission another general review, work through the whole catalogue or build unused infrastructure.

The TL is accountable for integration, interfaces, dependency ordering, acceptance evidence, status updates and automatic advancement. Use three concurrent workers where parallel work is real:

- **Worker A — Trust/runtime/participant authority:** broker, process identity, peer verification, sessions, server principals, payment-participant identity/consent, per-principal authorization and delegation boundaries.
- **Worker B — Financial domain/protocols:** typed payment contracts, PSP account/capability/eligibility/intent, payment-rail graph, single- and multi-intent route/opportunity discovery, protocol adapters, execution, ledger and reconciliation.
- **Worker C — PSP operations/product:** PSP adapter contracts and sandbox conformance, unified payment-operations surface, route/participant UX, New Task integration, browser acceptance and evidence surfaces.

**Windows MVP ownership:** TL1 owns all active P1–P9 implementation and native Windows acceptance. TL2 is paused from Linux-only implementation and P2-Linux acceptance until after P9; preserve the existing Linux branch and evidence, but do not spend execution cycles on that leg during the MVP. Do not create a second Linux delivery stream or ask Linux results to stand in for Windows proof.

Workers may work concurrently only after the TL freezes the relevant interface, state owner, event ordering and test contract. Do not allow two workers to create writers for the same state, competing registries, alternative runtimes or overlapping provider execution paths. For dependencies that are not yet implemented, workers may produce research, specs, threat models and contract-first tests; do not prematurely enable downstream runtime behavior.

The TL keeps integration small and continuous: one concern per PR/commit series, short-lived branches, real upstream boundaries, and no giant end-of-phase merge. Every worker returns changed paths, contracts, tests, commands, actual output, commit SHA and known gaps.

## 4. Mandatory TDD loop — RED → GREEN → REFACTOR → PROVE

Every behavior change follows this sequence. A PR that implements behavior before its expected behavior and failure cases are specified is out of process.

### 4.1 Specify the behavior first

Before code, update the existing spec/contract that owns the behavior. State:
- User-visible behavior and explicit non-goals.
- The single owner of every mutable state item.
- Public interface/schema, error/refusal codes and side effects.
- Event order, authorization point, idempotency key, cancellation/expiry and recovery semantics where applicable.
- Positive, negative, boundary, concurrency/replay and failure/recovery scenarios.
- Which existing ZCode behavior must remain unchanged.

Use the existing P0 deliverables and module contracts; do not create duplicate feature specifications when an existing spec is authoritative.

### 4.2 RED — write and run the failing test before implementation

Write the narrowest test at the correct boundary. Run it against the current implementation and record:
- Exact test path and case name.
- Exact command.
- Expected failure showing the missing/incorrect behavior.
- Confirmation that the failure is an assertion about the intended behavior, not a broken fixture, missing dependency, bad environment or unrelated baseline failure.

For security changes, write the negative/bypass tests before the positive path. A test that passes before the implementation is not proof of the new behavior. If a reliable red test cannot be produced, explain why and create a reproducible harness before coding.

### 4.3 GREEN — smallest implementation that makes the test pass

Implement only enough behavior to satisfy the contract. Keep external side effects in host-owned services/adapters; domain decisions remain deterministic and testable. No provider write path may be introduced before P7. Do not expand scope to make a test easier.

### 4.4 REFACTOR — preserve the evidence

Refactor only after the red/green pair exists. Re-run the new test, then all directly affected tests. Keep the public contract stable unless the spec and decision record are intentionally updated. Remove dead branches and duplicated ownership rather than adding speculative fallback paths.

### 4.5 PROVE — integrate across the actual boundary

For cross-process, provider, browser, UI, storage, permissions or remote behavior, add an integration/E2E test through the real production boundary. Test adapters or deterministic local fakes may isolate an external dependency, but mocked-only tests cannot close a provider, broker, authorization, persistence or browser acceptance criterion. Use provider sandbox/test mode for provider integration; never place real secrets in fixtures, logs, screenshots or CI output.

## 5. Test selection rules for this repository

Follow root `AGENTS.md`, `docs/testing/unit-test-quality.md`, `docs/testing/pre-push-hook.md` and `apps/zcode-cli/AGENTS.md`. In particular, App business unit tests and module `contract.test.ts` files have been retired. **Do not add or restore them.** Use the repository's supported test classes:

1. **Pure financial rules:** schema/runtime validation, property-based or engineering tests in the approved engineering harness; test invariants and counterexamples, not implementation details.
2. **CLI/plugin/process behavior:** the owning CLI/package test entry points, real built artifacts and stdio/process tests.
3. **Cross-module host services/RPC/storage:** engineering integration tests through public contracts and the actual persistence/IPC boundary.
4. **UI/New Task behavior:** browser/E2E acceptance against the running application; include desktop and remote modes where the changed contract affects them.
5. **Native OS security:** platform-specific integration tests for Linux, macOS and Windows. A platform that cannot be executed in the current environment is explicitly unverified; a mock does not turn it green.
6. **Provider behavior:** contract conformance plus official sandbox/test-mode integration. Record the provider API/version, official documentation URL and retrieval date for capability/auth facts.

A phase gate is not green when a test was skipped, not collected, environment-blocked, marked todo, run only against a mock where a real boundary is required, or failed on a baseline. Baseline failures must be reproduced on the unmodified base commit and reported separately; they remain unresolved evidence, not passes.

## 6. Required risk-based test matrix

Every behavior change includes the applicable rows; financial/security/persistence work must address all relevant rows.

| Risk | Minimum proof |
|---|---|
| Input/schema | Valid input; malformed, missing, extra and boundary values; stable typed refusal |
| Identity/authorization | Unauthenticated, wrong principal, wrong role, cross-workspace, revoked/expired and forged caller |
| Money movement | No provider write on every refusal/bypass path; exact authorized tuple; changed tuple requires reauthorization |
| Duplicate/retry | Duplicate request, concurrent duplicate, retry after timeout, reconnect/replay and idempotency behavior |
| Async/remote | Ordering, cancellation, stale result, reconnect/resume, bounded queue/gap and timeout ownership |
| Persistence/ledger | Crash/restart, migration, corruption, hash-chain verification, single-writer fencing and restore |
| Provider | Capability read-back, country/currency/amount/product restriction, declined/refused response, timeout/unknown outcome, webhook duplication and reconciliation |
| UI/surfaces | Trusted origin, no data leakage, opt-out/disable/uninstall, renderer retention disposal and unchanged upstream controls |
| Platform | Prove the target Windows behavior, permissions/ACLs, paths, process identity and helper lifecycle on the real Windows runtime. Existing Linux/macOS code and CI regression checks remain; no new Linux/macOS acceptance, packaging or platform-hardening work is scheduled before P9. |
| Preservation | Relevant rows from the ZCode preservation matrix and regression battery; ordinary non-financial mode unchanged |

For P1, the P0 N1–N42 and T1–T7 identifiers are the governing security/transition matrix; do not replace them with a smaller locally invented list. For later milestones, the milestone section in the canonical roadmap is authoritative.

## 7. P1 execution breakdown — ordered work packages

PR #3 is only the initial Wave 1 plugin scaffold. It is not completion of P1. After that PR is merged, continue the work packages below without asking the user to authorize each one. Their detailed acceptance is already defined by P1 in the canonical roadmap and the N/T matrix in the addendum.

| Order | Work package | TDD-first emphasis | Dependency / exit |
|---|---|---|---|
| P1.0 | Official plugin scaffold and production host-launch path | Manifest/lifecycle, official seed, resolver, real CLI host dispatch, six tools, static Class-A surfaces and typed refusal tests | PR #3 merge; scaffold only |
| P1.1 | Broker protocol, host ownership and threat model | Contract schemas, caller trust assumptions, closed operation names, typed failures, trust-boundary negative tests | TL records contract acceptance against P0; no product-owner sign-off; then P1.2 proceeds |
| P1.2 | Trusted instance registration and per-instance credentials | Unknown instance, forged identity, credential substitution/rotation/revocation, endpoint replacement and private socket directory | P1.1 |
| P1.3 | OS peer verification | Impostor process, wrong PID/image, ACL/DACL and owner mismatch; Unix peer credentials; Windows native helper parent/process binding | P1.2; fail closed on all supported OSes |
| P1.4 | Closed six-operation dispatch and authoritative session binding | Unknown operation, malformed payload, cross-instance token, forged session/workspace, wrong role; no unregistered dispatch | P1.3 |
| P1.5 | Broker replay protection | Duplicate and concurrent requests; reconnect; out-of-order completion; contiguous watermark, retained completed sequences and bounded gap | P1.4; N19–N22, N33–N35, N39 |
| P1.6 | Server operator-principal model | Two-level /ws handshake; deployment credential vs operator credential; lifecycle, rotation/revocation, workspace role bindings and cross-user isolation | Contract may be prepared in parallel; integration depends on trusted session path |
| P1.7 | Transaction grants and trusted Class-B approval | Exact tuple/digest binding, single-use challenge, expiry, trusted renderer origin, model/plugin forgery, material-change reauthorization | P1.4 and P1.6 |
| P1.8 | Surface lifecycle, hook admission, Browser authorization and preservation | T1–T7, both arms of T7, S0a/S0b/S1/S2/S3, delta-equivalence, E1/E3, full ZCode regression battery | P1.7; complete N1–N42/T1–T7 and P1 acceptance |

Do not implement a shortcut broker that accepts token-only trust for money. Do not expose credentials to arbitrary plugin servers. Do not use user-controlled plugin identity, model arguments or renderer messages as authoritative identity. The authoritative principal/session must be resolved by the host/server.

## 8. TDD focus by later milestone

The following is an execution checklist, not a second definition of milestone scope. Use the corresponding acceptance section in the canonical roadmap as the release gate.

- **P2-Windows — Stripe read-only vertical (P2 closure):** P2-Windows is complete on the merged native-Windows evidence recorded in the canonical roadmap. Preserve its no-write tool surface, DPAPI secure-storage and five-stage/13-step acceptance evidence. Do not reopen it for optional hardening during P1–P9; address only an immediate issue that makes the enabled Windows path unsafe.
- **P2-Linux — post-P9 follow-on:** TL2's Linux implementation and native five-stage acceptance are paused until after P9. Preserve the current branch, partial results and historical Linux evidence. Linux CI regression jobs may continue, but they do not authorize more Linux implementation or make P2-Linux a gate for P3–P9. Resume the remaining native Linux acceptance after the Windows MVP completes P9.
- **P3 — Paystack/PayPal plus protocol contracts:** run the P2 provider contract separately for each provider; test actual authentication, onboarding, beneficiary and read-back models. Freeze the distinct PaymentProtocolAdapter contract and dated AP2/x402/MPP facts; record Visa/Mastercard initiatives as partner-dependent until source/spec/access exists. No provider writes, credentials in agents, or live transfers.
- **P4 — Payment-party capability graph, PSP operations and money-movement intent:** test evidence-backed sender/recipient/participant rails, connected-account capabilities, provider-supported payment operation schemas, intent compilation, eligibility, unknown/stale evidence, and route constraints. Keep PSP, participant and protocol evidence distinct; no general agent/service catalog.
- **P5 — Single-intent composed route discovery:** test direct baselines, multi-leg routes, payment-rail bridging, participant availability/offers, route continuity, total fees/FX/deadline/reliability/risk, explicit preconditions and executor-shared leg validation. Card-only merchant/mobile-money and other incompatible-rail cases must either produce a fully evidenced route or a typed infeasibility result.
- **P6 — Multi-intent opportunity discovery and protocol-aware routing:** test opportunity search across independently submitted intents, obligation evidence, netting/cycles, participant compensation, each affected principal's benefit/cost, AP2/x402/MPP input verification, original-intent immutability and explicit consent. INV-30 remains machine-asserted; agents may propose candidates but cannot make a route eligible.
- **P7 — Per-party authorization, coordinated execution and reconciliation:** test direct Class-B exact approval and host grant derivation under a human-signed envelope; per-principal commitments/grants; no cross-principal authority; exact route digest; expiry/revocation; aggregate budgets; per-leg idempotency; saga ordering; partial failure; crash recovery; duplicate webhooks; timeout/unknown and no unsafe retry. Preserve one append-only ledger and one execution authority; prove no custody/customer-balance ledger; provider read-back—not API acceptance—closes settlement.
- **P8 — Unified PSP operations workspace:** browser-test connected PSP account overview, supported payment reads/writes, intent creation, route/opportunity inspection, participant commitment/authorization, sandbox execution, reconciliation and evidence export. Expand only versioned closed typed tools and host surfaces; preserve the upstream New Task experience. Automations remain payment-scoped, revocable and budget-bounded.
- **P9 — Wider payment network and launch readiness:** expand PSPs, rails and corridors only after capability, authorization, failure, participant-consent and reconciliation conformance. Verify Ghana and each corridor's legal perimeter, PSP capabilities, cash/offline rail boundaries and licensed-partner obligations. Verify monitoring, incident response, audit export, revocation and rollback; no unsupported network or production certification claims.

## 9. Phase exit, evidence and automatic advancement

The first installable MVP is an interim release inside P8. Record its artifact and evidence in the canonical P8 row. The entire milestone exit below applies to advancing to P9. Never mark P8 complete on one provider or withhold the first verified release pending full P8.

For each milestone, the TL prepares an evidence record in the PR description (not a duplicate roadmap). It must include:
- Canonical milestone ID and the exact acceptance criteria being closed.
- Spec/contract paths changed before implementation.
- RED evidence: test path/case, command and expected pre-fix failure.
- GREEN evidence: implementation commit and exact passing test output.
- Integration/browser/provider-sandbox evidence where required.
- Full gate commands, CI workflow/run URL and exact tested head SHA.
- Tests skipped, not collected, environment-blocked or baseline-failing, with reproduction evidence and owner.
- Security N/T/E rows closed by exact test names and paths.
- Preservation/regression results and remaining risks.
- Confirmation that the canonical status register is updated in the same change.

**Advance automatically only when all are true:**
1. Every acceptance criterion in the canonical milestone section has source-backed evidence.
2. All required tests passed on the exact PR head; no relevant test is skipped or replaced by a mock-only proof.
3. Required security negative tests and ZCode preservation checks are green.
4. Required CI checks are green and the merge obeys branch protection.
5. The evidence-bearing change is merged to `main`.
6. The status row in `docs/payswap/p0/10-roadmap.md` is changed to `complete`, and the next milestone is changed to `in_progress` in the same merged change or immediate status-only follow-up.

The TL then starts the next milestone automatically. Do not wait for a user response or request permission to begin it. Contract acceptance, architecture review within the approved P0 boundary, and merge readiness are TL-owned quality gates—not a request for the user or ChatGPT to approve the next step. If a PR is ready but not yet merged, keep the milestone at `gate_passed` (or `in_progress` if any gate remains) and do not claim the dependent milestone is complete.

## 10. PR and implementation discipline

- Keep every PR scoped to a coherent contract or work package; include its test-first evidence.
- Update the existing spec before code. Update the canonical roadmap only for milestone status/acceptance changes; do not copy acceptance text into another tracker.
- Build the production path, not a second implementation of the same launcher, broker, credential store, registry or ledger.
- Preserve all unrelated local changes. Do not reset or rewrite shared refs to make a gate green.
- Pin the source commit, tool versions and provider documentation retrieval date when evidence depends on them.
- Redact credentials and financial/customer data from logs, artifacts, CI and screenshots.
- A successful typecheck, lint, unit/engineering test or mock integration cannot substitute for browser, provider, security, cross-platform or settlement acceptance that the roadmap explicitly requires.
- Report precisely what is implemented, what has passed, what has been skipped and what remains. Do not call a scaffold a milestone.

## 11. First delivery and full product

Ship the first tested Windows installer as soon as [the first Windows MVP](p0/10-roadmap.md#first-windows-mvp) passes. Keep working automatically on further providers, refunds and the remaining [full P8 criteria](p0/10-roadmap.md#full-p8), then P9. P2-Linux, Darwin packaging and deferred hardening remain after P9. The existing non-custodial architecture, controlled approvals and production activation restrictions apply at every release.
