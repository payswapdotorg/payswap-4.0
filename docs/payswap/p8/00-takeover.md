# Windows TL takeover

Use this page from a clean machine. The [canonical register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register) is the only status owner. Follow its current row over any dated example. Read [architecture and security](../p0/11-architecture-addendum.md), the [implementation playbook](../IMPLEMENTATION-PLAYBOOK.md), [root instructions](../../../AGENTS.md), [operation matrix](provider-matrix.md) and [Windows procedure](windows-payment-journeys.md). Use GitHub evidence and the checked-out code. No previous conversation is needed.

## Recover the correct working tree

The old 8 December takeover described #171 and #172 before merge. Do not restart those tasks. The 18 December investigation compared the product at `63565280` on main (operation contract 5.1.0) with [PR #198](https://github.com/payswapdotorg/payswap-4.0/pull/198) at `00749d3269c739ee33780755e354446afd64fddf` (5.2.0). Those are research pins, never reset targets. Older code branches can still contain the obsolete handoff. Read the latest main copy of these documents before changing a stacked branch.

Run from a fresh clone or an existing checkout with the correct remote. Keep unrelated local changes in place.

```powershell
git remote get-url origin
git status --short --branch
git fetch origin --prune
git log -1 --oneline origin/main
git show origin/main:docs/payswap/p8/00-takeover.md
gh pr view 198 --json state,headRefName,headRefOid,baseRefName,mergedAt,url
```

If the GitHub CLI is absent use the PR link. Check for successor PRs. If merged, branch from current main and check for subsequent fixes even after a squash. If replaced, follow the verified successor. If open at this lineage, inspect the latest head before making a new worktree. Resolve differences in the scope of the task before integrating. A local branch name or pre-existing worktree may already exist.

```powershell
git fetch origin refs/pull/198/head
git log -1 --oneline FETCH_HEAD
git log --oneline origin/main..FETCH_HEAD
git diff --stat origin/main...FETCH_HEAD
git worktree add -b fix/p8-windows-verdict ../payswap-p8-windows FETCH_HEAD
Set-Location ../payswap-p8-windows
node scripts/check-workspace-freshness.mjs
```

Verify the fetched SHA matches GitHub. Use the worktree only for a still-open #198. Integrate the latest roadmap from main through a normal merge if missing. Check the diffs of #189–198 against the integrated head and main. Review or land the fix into the active lineage. Preserve uncovered changes and reconcile superseded PRs only after verifying what actually merged. Never merge a stack just to obtain its docs. Do not rewrite the TL’s existing branch.

## First working session

1. Reuse the existing broker, connection/owner filtering, direct decision, approval and refund reservation work. Recheck fixed cases before touching them. Preserve the regression with 70 foreign records before an owned record and no record visible without ownership.
2. Run [the contradiction case](windows-payment-journeys.md#one-durable-verdict) first. Write a failing regression in the registered engineering harness before fixing production behaviour. Show the failure across status, same-key replay, recovery and full process restart. The same evidence must yield the same answer.
3. Trace the incoming request through the real registered tools and rendered card. Capture the first failed boundary. Work through the same booking until the original request can be paid, verified and partially refunded. Use the [catalogue](../customer-journeys.md) for role-specific variants.
4. Freeze contracts, version changes and owners in the relevant spec before coding. The runtime worker owns instance, identity, origin and custody. The financial worker owns decision, grant, saga, read-back and durable reconciliation. The product worker owns provider mappings, trusted actions and New Task acceptance. Integrate behind the same contracts. One TL can do these in sequence.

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

Choose the target machine’s actual architecture. Confirm the built installer contains the intended CLI, service and plugin. Install and launch the built artifact on an isolated fresh profile. Record version, SHA and installer hash. Verify the installed service identity. Enable Settings → Plugins → PaySwap → Financial workspace. Test with HOME absent as well as the configured profile. Development Electron, a renderer replay, a directly invoked adapter and a simulated transport each cover a smaller boundary.

## Test access and proof

Use authorised test accounts only. Obtain credentials through the operator’s secure provisioning path. Replace any previously exposed key. Do not copy credentials from chats, repository content, logs or another machine. Configure the installed app through Settings. The following existing conformance suites are separate from desktop acceptance and can issue test writes. Inspect their guards and the test objects first. Never run them against production. Do not supply test credentials to untrusted changes or public CI.

| Suite under `packages/services/test/` | Dedicated sandbox inputs, names only |
|---|---|
| `payswap-stripe-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_STRIPE_TEST_SECRET_KEY` |
| `payswap-paypal-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID`, `ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET`, optional approved order and amount for the second phase |
| `payswap-paystack-write-live-conformance.test.ts` | `ZCODE_PAYSWAP_PAYSTACK_TEST_SECRET_KEY`, optional paid reference, amount, payer email and transfer recipient per test |

Run an individually reviewed suite with `pnpm exec vitest run --project engineering <path>`. Match amounts to its inputs. Missing credentials or skipped phases are blocked or untested. Do not rely on persistent environment variables for desktop custody.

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
