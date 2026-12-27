# Windows TL takeover

**First task** — deliver the [first Windows MVP](../p0/10-roadmap.md#first-windows-mvp). Use one request, one eligible provider or test rail and the real installed app. Return to the last customer-visible step after every fix. If a first build already exists, replay it and address the next shortest supported journey. Never start a new payment to recover a lost reply.

**Order after the first release (27 December 2026, product direction).** Follow the fixed dependency in the [cohort order](../p0/10-roadmap.md#completing-the-cohort-after-the-first-release): build and prove the user adapter workflow (P8.3) first, then deliver the PayPal and Paystack definitions (P8.4) through it. [Provider admission](../p9/provider-admission.md) is the implementation reference. Pause unrelated expansion. Keep the PR #201 candidate checks and their release evidence separate.

Continue on the current Windows PC. Preserve its profile, payment history and custodian. The [canonical register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register) is the only status owner. Follow its current row over any dated example. Read [architecture and security](../p0/11-architecture-addendum.md), the [implementation playbook](../IMPLEMENTATION-PLAYBOOK.md), [root instructions](../../../AGENTS.md), [operation matrix](provider-matrix.md) and [Windows procedure](windows-payment-journeys.md). Use GitHub evidence and the checked-out code. No previous conversation is needed.

## Recover the correct working tree

The old 8 December takeover described #171 and #172 before merge. Do not restart those tasks. The 18 December investigation compared the product at `63565280` on main (operation contract 5.1.0) with [PR #198](https://github.com/payswapdotorg/payswap-4.0/pull/198) at `00749d3269c739ee33780755e354446afd64fddf` (5.2.0). Those are research pins, never reset targets. Older code branches can still contain the obsolete handoff. Read the latest main copy of these documents before changing a stacked branch.

Run from a fresh clone or an existing checkout with the correct remote. Keep unrelated local changes in place.

```powershell
git remote get-url origin  # inspect locally only, redact any embedded credentials
git status --short --branch
git fetch origin --prune
git log -1 --oneline origin/main
git show origin/main:docs/payswap/p8/00-takeover.md
git diff --stat HEAD origin/main -- AGENTS.md docs/payswap scripts/payswap
gh pr view 198 --json state,headRefName,headRefOid,baseRefName,mergedAt,url
```

If the GitHub CLI is absent use the PR link. Check for successor PRs. If merged, branch from current main and check for subsequent fixes even after a squash. If replaced, follow the verified successor. If open at this lineage, inspect the latest head before making a new worktree. Resolve differences in the scope of the task before integrating. A local branch name or pre-existing worktree may already exist.

```powershell
git fetch origin refs/pull/198/head
git log -1 --oneline FETCH_HEAD
git log --oneline origin/main..FETCH_HEAD
git diff --stat origin/main...FETCH_HEAD
git worktree add -b fix/p8-first-payment ../payswap-p8-windows FETCH_HEAD
Set-Location ../payswap-p8-windows
node scripts/check-workspace-freshness.mjs
```

Verify the fetched SHA matches GitHub. Use the worktree only for a still-open #198. Integrate the latest roadmap from main through a normal merge if missing. Check the diffs of #189–198 against the integrated head and main. Review or land the fix into the active lineage. Preserve uncovered changes and reconcile superseded PRs only after verifying what actually merged. Never merge a stack just to obtain its docs. Do not rewrite the TL’s existing branch.

## First working session

1. Run the existing build immediately if available. Identify its exact source and plugin. Otherwise build the integrated head using the commands below. Check access to one authorised test account, Windows custody and a second payer device. Missing credentials are an access blocker. No production workaround. Run `node scripts/payswap/mvp-next.mjs` for the initial recommendation. It needs only Node. It does not access accounts or remember state.
2. From New Task, verify the masked connection, environment, balance and recent payments. Start with **Create a $25 payment request using my Stripe account.** Record the first failing UI step and the exact refusal, then trace that boundary only. Use a PayPal or Paystack prompt below if it has a shorter testable route. Never spend a session rebuilding completed P1–P7 functionality.
3. Before enabling submission, run [the contradiction regression](windows-payment-journeys.md#one-durable-verdict) and the two-window refusal using the production resolver. Reuse existing passing fixes. Work outward from the first broken boundary. For a repeated tool or approval fault, capture a redacted trace from registered tool to broker, host, grant, P7 and evidence. Isolate the earliest missing handoff. Fix and run the customer action again. A synthetic test can identify the fault but cannot close the payment.
4. Follow the chosen [Windows journey](windows-payment-journeys.md) up to a paid, verified, restart-safe receipt. For the first build stop before the partial-refund section. For an eligible testnet transfer with no hosted checkout use the same host checks and the [external-wallet procedure](../p9/payment-routes.md#external-wallet-experiments). PayPal requires its buyer approval and seller capture. Prove the negative and recovery cases for the enabled path. Disable incomplete neighbouring writes in both the UI and host. Deliver the build before expanding scope.
5. Preserve the proof against owner leakage after 70 foreign records. Reuse the official tools, direct decision, durable ledger and Windows broker. Freeze the affected spec and regression first. Share only one integration head for this payment. Keep fixes small. Any independent worker must remove a demonstrated blocker or verify the same path.

## How to choose a provider

These are findings from [the integrated source at 00749d32](https://github.com/payswapdotorg/payswap-4.0/tree/00749d3269c739ee33780755e354446afd64fddf), not results of a Windows run. Check current code before implementing. Prioritise available test access and the furthest verified step. If candidates are equally advanced, choose the one with fewer remaining dependencies.

| Candidate and prompt | What is reusable | Shortest missing work to check |
|---|---|---|
| Stripe · Create a USD 25 payment request | Only registered desktop write adapter at the reviewed head. Hosted Session creation and a read-back path exist. | Check exact approval, typed custodian create/retrieve, protected action sink, authenticated Session → payment → charge and durable verdict. Exclude refund operations from the first proof. |
| PayPal · Request USD 40 for order 317 | Order, capture and capability evidence code exists. | Verify two sandbox identities. Bind the desktop adapter, typed credentials, trusted payer approval action, merchant capture approval and capture lookup. Buyer approval alone leaves work to do. |
| Paystack · Collect GHS 500 for booking AC-42 | Reference-based initialise and verify adapter. Hosted completion needs no separate merchant capture call. | Prove operation-specific capability, merchant GHS access, trusted payer email, desktop registration, custodian, hosted action and verification. No transfer-enabled account is needed for collection. |
| External wallet · Send a small test transfer to my verified test recipient | Address-control and network evidence types exist. See [rail procedure](../p9/payment-routes.md#external-wallet-experiments). | Only select an already viable testnet path. Require independent wallet control, external signing, amount and target checks, fee cap, simulation, broadcast ownership, RPC verification, finality and restart. If a new signer, bridge, issuer or RPC project would be needed, leave that work for P9. |

For the next production change inspect `packages/desktop/src/main/index.ts` for the first-window fallback, Stripe-only registration and legacy credential read. Inspect `packages/services/src/payswap/runtime.ts` for the Paystack capability gap. The Windows service in `apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs` restricts provider paths. Extend typed operations for the chosen route only. Never expose a generic network or key primitive. See the [code map](windows-payment-journeys.md#code-map).

## When progress stops

Use the existing PR checkpoint, not a new tracking system. Report the last **observed** step, next failing boundary, whether dispatch might have occurred, and the next test. Never paste secrets, identifiers or links into the helper. Its output is advice only. It cannot authorise an operation or decide a release.

| Condition | Action this session |
|---|---|
| Missing test account, disabled product, captive approval or provider outage | Record the specific prerequisite and owner. Mark only that candidate blocked immediately. Preflight the next viable path with a separate request. |
| Two attempts at the same issue without new evidence | Stop repeating that fix. Capture one minimal failing test, isolate the boundary and change the approach. For a provider-only issue with no unresolved submission use `stalled` and try another ready provider. |
| Shared host, custody, window ownership, grant, ledger or build failure | Use `--shared`. Fix once in its existing owner. Switching brands cannot repair it. Do not start new provider integrations to avoid it. |
| Timeout, possible debit, stale link still payable or uncertain status | Use `--uncertain` or `pending`. Lock the original request. Read back by the same identity and reconcile or escalate. Never repeat the write, generate a replacement key or switch providers for this request. |
| No eligible route or no Windows device | Record the smallest missing access or device requirement and continue independent tests or packaging work. Do not call a mock, a CI run or a read-only view an MVP. |
| Receipt proved | Reopen, check duplicates and assemble the deliverable. Deliver the build before starting additional features. |

Use only observations on the selected build. `ready` means the test prerequisites are available. `read` means the account or wallet reads succeeded. `card` means the trusted preview and refusal checks passed **before** dispatch. `pending` covers any possible submission. `paid` requires independent reconciliation. `restarted` means the same receipt survived restart. Omitted PSPs are untried. The helper skips blockchain unless explicitly supplied as an existing candidate. Describe every pending attempt before any other input. Check the original durable state even when starting a fresh shell.

```powershell
node scripts/payswap/mvp-next.mjs --help
node scripts/payswap/mvp-next.mjs stripe=blocked paystack=read paypal=ready
node scripts/payswap/mvp-next.mjs stripe=read --shared
node scripts/payswap/mvp-next.mjs stripe=pending
node scripts/payswap/mvp-next.mjs stripe=paid
```

## Repeatable checks

Use native Windows, tool versions in [mise.toml](../../../mise.toml), the pinned pnpm, trusted dependencies and the matching Windows custodian. Inspect [CI](../../../.github/workflows/ci.yml) on the selected head. These are starting commands for that lineage. Resolve the prerequisites and current file names on your checkout.

```powershell
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm -r --workspace-concurrency=2 --filter '!@zcode/desktop' run build
pnpm architecture:check --changed
node --test scripts/payswap/validate-roadmap.test.mjs
node scripts/payswap/validate-roadmap.mjs
pnpm exec vitest run --project engineering packages/desktop/test/payswap-p8-direct-decision-law.test.ts packages/desktop/test/payswap-p8-authorization-wiring.test.ts packages/desktop/test/payswap-p8-newtask-write-pipe.test.ts
pnpm exec vitest run --project engineering packages/services/test/payswap-p8-durable-planned-operations.test.ts packages/services/test/payswap-p8-read-back-port.test.ts packages/services/test/payswap-p8-refund-target-resolution.test.ts packages/desktop/test/payswap-p8-refund-reservation-law.test.ts
pnpm typecheck
pnpm lint
pnpm verify:pre-push
pnpm bundle:desktop -- --os win --arch x64
```

Choose the target machine’s actual architecture. Confirm the built installer contains the intended CLI, service and plugin. Use the successful Windows preview job for clean install and registration. Follow the [in-place upgrade procedure](windows-payment-journeys.md#fresh-windows-x64-setup) on the existing PC for the signed-in run. Record version, SHA and installer hash. Verify the installed service identity. Enable Settings → Plugins → PaySwap → Financial workspace. Test with HOME absent as well as the configured profile. Development Electron, a renderer replay, a directly invoked adapter and a simulated transport each cover a smaller boundary.

## Test access and proof

Use authorised test accounts only. Obtain credentials through the operator’s secure provisioning path. Replace any previously exposed key. Do not copy credentials from chats, repository content, logs or another machine. Configure the installed app through Settings. The following existing conformance suites are separate from desktop acceptance and can issue test writes. Inspect their guards and the test objects first. Never run them against production. Do not supply test credentials to untrusted changes or public CI.

| Suite under `packages/services/test/` | Dedicated sandbox inputs, names only |
|---|---|
| `payswap-stripe-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY` |
| `payswap-paypal-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID`, `ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET`, optional approved order and amount for the second phase |
| `payswap-paystack-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_PAYSTACK_TEST_SECRET_KEY`, optional paid reference, amount, payer email and transfer recipient per test |

Run an individually reviewed suite with `pnpm exec vitest run --project engineering <path>`. Match amounts to its inputs. Missing credentials or skipped phases are blocked or untested. Do not rely on persistent environment variables for desktop custody.

## Deliver the build

Use the installed artifact you tested. Keep it in approved access-controlled artifact storage with no credentials, local profiles or customer data. Verify the downloaded file with `Get-FileHash -Algorithm SHA256 -LiteralPath <installer-path>` and record the digest, download location and expiry. Supply short install, opt-in, test account connection, payment, reopen and uninstall instructions. Report clean provisioning and signed-in upgrade results separately. Track a first-time signed-in replay as follow-up. State the exact supported action and disabled features. No production activation or new paid hosting. Give the user the working build and record evidence in the P8 register. Continue the remaining full-P8 operations in the order that removes the most immediate blocker.

## Leave a checkpoint another machine can use

Push the tested work branch and open a focused PR against the intended parent. Record these fields with the PR or a redacted evidence artifact. Link the canonical row at milestone adjudication. Do not create a parallel milestone tracker.

```text
Case ID / prompt / expected invariant
Commit SHA / base / PR / build and installer digest / plugin and service version
OS / test mode / masked principal, workspace and account / prerequisite result
RED command and observed failure / GREEN command and result / skipped checks
UI step / approved facts / grant decision / attempted and accepted writes per operation
Masked provider links between objects / read-back fields / ledger sequence and verdict
Reopen, duplicate and restart result / redacted screenshots / CI URLs
Passed, failed, blocked or untested / last verified customer action / exact next step
```

Record masked object references only. Exclude secrets, financial URLs, unredacted customer details, OTPs and bearer material. If a provider blocks access, record the precise refusal, continue independent work and keep the outstanding gate visible. After the accepted merge follow the [canonical advancement rule](../p0/10-roadmap.md#execution-authority-and-autonomous-phase-advancement).
