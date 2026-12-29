# New Task payment journeys on Windows

### Before promoting the next Windows candidate

Use the [`d1e3f922` installer](https://github.com/payswapdotorg/payswap-4.0/actions/runs/52126078463/artifacts/17982629566) with the matching SHA-256 values in the [P8 register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register). This is an unsigned test build. The installation on the original PC was last verified at `099ba8fc`. Keep the existing account, workspace, service and history.

- With PaySwap off, ask to collect a deposit for API work, send a guest a link to pay
  and check a deposit. Each must return setup guidance before any model or tool runs.
  Also try “Did my $25 arrive?” and “Collect a deposit for API work” without specifying
  an amount. A failed software build and confirming receipt of an email stay ordinary tasks.
- New requests follow their original task within a run and after a restart. Revoking the
  workspace or switching principals hides both cards and actions. When an earlier request
  has no issuing task, never guess one. With only its workspace open, choose **Settings →
  Payment connections → Earlier requests** to see those requests and receipts. This view
  must not restore an approval. Deny ambiguous ownership and keep checkout URLs in main.
- In a short window, scroll to all actions without blocking the message box. On expiry
  disable Open and Copy, leave Check payment available, and clear any stale copy success.
  Confirm clipboard writes before showing success. Never paste an older link after failure.
- Keep the paid USD 25 case closed. Check the existing USD 18 request before any new
  checkout. The separate-phone test with Preview fully quit still needs a person with the
  matching unexpired sandbox link. Confirm the paid receipt after two normal restarts.

### After Preview 3 — safe merchant walkthrough

Keep GLM-5.4 frozen. Start with the shipped model picker and the merchant's authorised
GLM-5.3-Flash plan. Use a single Preview and never reopen a settled payment for testing.

1. Turn the plugin off, then try “Create a $25 payment request using my Stripe account.”
   Repeat with the plugin enabled and Financial workspace off. Expect setup directions
   before dispatch. No credential search, file, shell, browser or payment tool may run.
   Check a regular non-financial New Task still works.
2. With consent, payment tasks use only the PaySwap gateway. Clarifications must wait for
   an explicit response. No timed default, model reply or setting can approve a payment.
   For a Stripe test checkout, keep the same submission open briefly while the card is
   pending. Only a real click on that card can approve. Timeout leaves it pending without a
   write. Denial, expiry or loss of window ownership must never submit. After a later approval,
   continue the same proposal in the same task. Never use a replacement to recover a timeout.
   The host must still verify the original card, principal, plan, expiry and replay controls.
3. Exercise a streamed answer, a reopened task and a reloaded window. An assistant-written
   payment link must never be usable. Only the verified banner can copy or open a link.
   Mask provider references. On revocation hide prior payment answers and tool details in
   the conversation without modifying the ledger. Restore only with fresh consent.
4. At narrow and normal window heights check that the approval and receipt controls are
   reachable, scroll when needed and leave the composer usable. Follow the opt-in directions
   from Payment connections. Check denied, expired, failed-copy and two equal-value cases.
5. Use one separately authorised new sandbox request for the phone check below. Verify a
   normal tray exit, the signed-out return page and one receipt after both restarts. Run
   through first-use setup on a genuinely clean profile separately. Never wipe a profile.

**Results, 27 December 2026 — candidate `3bc1752e` on PR #201, after the published pre-release and not released.** Driven on the original PC's installed app with GLM-5.3-Flash in Stripe test mode, using one fresh sandbox request. The commits, counts and checks are in the [P8 register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register).

| Step | Result on the installed app |
|---|---|
| 1 · PaySwap off | Pass. Plugin off, and plugin on with Financial workspace off: setup directions as a normal message, still there when the task is reopened; no tool ran. An ordinary development request and a haiku ran normally. Before the fix a plain development request was refused. |
| 2 · Card | Pass. The clarification waited for an explicit answer. A card left pending made no write, and a repeated request read the state instead of creating a second request. Deny stopped with no write. Approve completed once, without a second prompt. |
| 3 · Links and reopen | Pass. Copy reported the link copied and the conversation held no link. The task's history was intact after reopening and after restarts. |
| 4 · Layout | Pass at this window height. The banner sits at the top right, clear of the composer. Financial workspace off hides the banner, amount and reference and keeps the guidance. Narrow heights, expiry and failed copy were not reached live. |
| 5 · Phone and clean profile | Phone payment: pass on `099ba8fc`. The product owner paid the pending USD 25 test request from a separate phone; Stripe shows it complete, paid and captured, and the app shows "Payment received" with the paid time. The app was open at the time. Clean profile: not run. |

**Resolved the same day — the request banner after a restart (`c0cf3527`, final build `099ba8fc`).** On `3bc1752e` the banner returned on the task that issued the request and on no other within one run, but after a restart it showed in every task of the window with Copy, Open and Check enabled. It was the merchant's own request in the same workspace, and those controls authorise nothing. The cause was a missing fact: nothing stored named the issuing task. By the product owner's decision the task is now stored beside the request when it is made, in a new table (`payswap_customer_action_origins`, migration `0008`). The closed request record, the plan record, digests, receipts and every other reader are unchanged.

**Verified on the original PC on both builds.** One fresh USD 18 test request in a new task (Checkout Sessions 333 → 334): approved once, the card clear of the composer, no link in the conversation. Its banner is on its own task and on no other, within the run, after two tray-Quit restarts and again after the upgrade to `099ba8fc`, including when the app opens on another task first. Asked directly, the main process never hands the request to another task. Copy on its own task put that request's stored checkout link on the clipboard, and Check payment ran without error. A test against the production durable state covers the whole path and fails with the leak when the stored task is ignored.

**On `099ba8fc`, requests made before task tracking** store no task and keep the earlier rule: after a restart the banner shows on any task of its workspace, once a task of that workspace has been opened in the run. The request kept for the phone payment was one of these; it was paid on 27 December and its receipt was verified. The published pre-release has the old behaviour.

> **First build.** Use the [first Windows MVP decision](../p0/10-roadmap.md#first-windows-mvp) and the [blocker procedure](00-takeover.md#when-progress-stops). Choose one eligible path. Prove the shared safeguards and that path through payment, reconciliation and restart. Refunds, payouts, additional providers and combined scenarios below guide full P8 work after delivery.

Procedures for [the P8 decision](../p0/10-roadmap.md#p8--unified-psp-operations-workspace-and-money-movement-control-surface). See [takeover](00-takeover.md) for setup and evidence, [provider matrix](provider-matrix.md) for endpoint constraints and [examples](../customer-journeys.md) for customer roles. This file translates the 18 December 2026 Stripe investigation and provider research into reproducible engineering tasks.

## One durable verdict

**First regression.** Approve 2,500 USD minor units. Supply an authenticated-looking payment of 2,400 USD minor units for the expected Session through a controlled engineering fixture. At [the reviewed snapshot](https://github.com/payswapdotorg/payswap-4.0/commit/00749d3269c739ee33780755e354446afd64fddf) an isolated replay returned operator review initially, then settled on status and same-key replay. Recovery without a saved verdict could report settled while the ledger still said submitted. The research used extracted production functions with synthetic inputs. Reproduce on the selected branch and keep the failing test before changing the implementation.

| Input variant | Response, status, duplicate request, restart and evidence export |
|---|---|
| Matching paid Session, paid amount, test mode, account, metadata and verified capture | One paid receipt and no repeat submission. Bank settlement remains a separate fact. |
| USD 24 against USD 25, or EUR against USD | Retain observed values and contradiction. No paid receipt or automatic write. |
| Wrong Session ID, wrong object type, account, operation or explicit live mode | Reject identity mismatch and preserve the investigation trail. Never relabel the result as belonging to this payment. |
| Missing mode, missing identity, absent or ambiguous verdict, broken ledger or lost reply | Keep unresolved or under review. Only validated recovery may advance it. |
| Open, expired unpaid, complete but unpaid, asynchronous or late event | Await payment, expire or keep processing as appropriate. No fulfilment without current verified payment evidence. |

Use the existing reconciler and append-only ledger. Give `contradiction_needs_operator` precedence over raw provider success. All readers must use the same reconciled meaning. A new observation cannot erase a conflict by replay. Only an authorised resolution with evidence may clear it. Recovery may append a newly verified verdict but must not invent one from a submitted leg. On any append failure retain reservations, expose a recovery requirement and prevent resubmission.

### Preview 2 regression contract

The durable ledger owns the result. Join a verdict to its actual read-back by sequence and operation key. A recorded contradiction wins over later retries. An orphaned read-back cannot prove payment. Only an open checkout permits open/copy. Apply the same rules to the card, execution status, recovery and duplicate request. The append-only history preserves the original provider observation.

Use the window-specific host bridge for approval and the initiating principal and workspace for the checkout action. Closing or navigating the window invalidates its authority. Never redirect an orphaned card. Reloading the renderer revokes its previous approvals. After the trusted session syncs again, a fresh approval must work even when the host process survives the reload. After restart recover only for a uniquely identifiable owner. The desktop checks the requesting main frame, current consent, durable action and payment state on every list, open and copy.

For Checkout, require matching Session, PaymentIntent and Charge IDs and object kinds, explicit mode on each, operation metadata, consistent currency, amount received, amount captured and reverse link. Missing identity or a broken chain keeps the request unresolved. No automatic retry.

At startup and before Open or Copy, verify the stored action against the owned plan and recorded dispatch. Reject multiple actions for a key, mismatched action IDs, foreign operation references, missing dispatch and a Stripe URL that explicitly names another Session, even on the allowed host. A query or fragment cannot establish the Session identity. If the original payment is already verified, show its link-free receipt independently. For pending requests, reconcile the same attempt without a new write. The offline paid comparison must also reject an explicit conflicting Session in the saved path.

### Preview 2 follow-up checks

- Pin the sandbox return to the public, immutable [payer instructions](../checkout-return.md). No Session ID, query, fragment, app launch or payment claim. Verify signed-out HTTPS access on the payer device. This preview page is for test mode only.
- Derive the approval from the registered test merchant and approved collection. Show the masked merchant, incoming total, capture, payer action and approval deadline. Scope zero to the PaySwap fee on the supported no-fee path. Keep Stripe processing costs unknown. Recheck those terms before dispatch.
- For automatic Stripe collection require the original Checkout Session. Reject a substituted PaymentIntent even if it succeeded. Check all four top-level Session fields against the durable plan on pending and paid reads. Missing, empty, changed, or unverified evidence cannot unlock a receipt. A status or repeat submission must never create another Session.
- Compare the original Session with the original plan privately, using retained request history for historical claims. Never patch the object. An automated reproduction or a later GET cannot prove what Stripe returned earlier. Keep installation, two-window isolation and the independent payment separate in the evidence.

### Merchant-mistake safeguards on the request banner

The [23 December review](../../p0/10-roadmap.md#first-windows-mvp) reproduced three ways the request banner on `e24461df` let a merchant act on a wrong belief. Status, amounts and links stay owned by main; these rules govern only what the card says. The presentation laws are tested in `packages/ui/test/payswap-customer-action-banner-presentation.test.ts` and the click verdicts in `packages/desktop/test/payswap-customer-action-ipc.test.ts`.

- **Report the link outcome.** Only a typed `ok` from the trusted host confirms that the link is on the clipboard. A refusal, an absent bridge or a failed call shows a warning that the link was not copied, so an older clipboard link is never mistaken for this request. Opening the checkout reports a failure the same way and never claims a send.
- **Say when the link expires.** A pending request shows its expiry time. Once it passes, the card states that the customer can no longer pay with the link, disables **Open** and **Copy**, and keeps **Check payment** available for a payment made before expiry. The host verdict at click time updates the card at once.
- **Tell equal requests apart.** Every request and receipt shows a short reference derived from its stable action id, the time the request was created and, once paid, the time payment was verified. Two requests for the same amount must not render identically. The reference carries no provider id, URL or credential. A receipt that never recorded its link omits the request time rather than inventing one.

### Reaching the approval card without an engineered draft

The [26 December walkthrough](../p0/10-roadmap.md#first-windows-mvp) on `62494a59` with GLM-5.3-Flash showed that a merchant's plain "Create a $25 payment request using my Stripe account" never raised an approval card. Each earlier collection on 19 and 20 December had been driven by an operator-supplied exact draft (`kind collect`, `operation collections.create`). On the installed surface the compile fields carried no description, a nomination that the capability record did not evidence was refused without naming any operation that was evidenced, and the model dropped the nomination: the intent then compiled to its read-half operation, which a decision leg carries verbatim and therefore cannot execute. Zero writes resulted. Session count and ledger were unchanged.

The fix leaves the compiler's evidence laws and mapping v1 untouched. It makes the evidenced operation discoverable: every compile field is described, both `intent_operation_unsupported` refusals list the operations the sender's capability record evidences, and the tool descriptions state the path. Compile with `collect`, `collections.create` and no recipient, call `payswap_request_authorization`, let the merchant decide on the card, then call `payswap_submit_provider_write` with `contractVersion "5.2.0"` and the proposalId. It is pinned in `packages/services/test/payswap-p8-write-capability-evidence.test.ts`, `payswap-intent-compiler.test.ts` and the plugin's `server.test.ts`. A collection that needs an engineered draft is engineering evidence, not the merchant journey; the signed-in acceptance must start from the plain request.

### Review the original Preview 2 payment

The [20 December correction](https://github.com/payswapdotorg/payswap-4.0/pull/201#issuecomment-7894288288) records a successful local comparison of the creation response and a separate paid Session snapshot. The steps below are for reproducing that audit if needed. Resume normal acceptance at [Fresh Windows x64 setup](#fresh-windows-x64-setup). Do not recreate the prior payment.

With Preview fully closed, inspect the original authorised profile locally. The database is under the app data root at `payswap/payswap-state.sqlite`. Use Node 24 with the repository open. Keep the original files and any private snapshots outside the repository. Never put a credential, card, checkout URL or provider ID on the command line.

```powershell
$db = Read-Host 'Full local path to payswap-state.sqlite'
node scripts/payswap/inspect-checkout.mjs "$db" 79
```

This read-only diagnostic is specific to the reported USD 25.00 case. It checks the evidence chain, plan digest, one submission, one dispatch, one customer action, the exact Session reference and the linked pending and settled verdicts. Compare the resulting sequences with 79/80, 85/86 and 91/92. Keep sequence 57 separate. It does not query Stripe, modify the database or decide settlement.

Use the original test merchant’s authenticated Stripe request history to compare the two historical Session responses and the creation request. If available, use private local copies of the two Session response objects, preserving only `object`, `id`, `mode`, `livemode`, `amount_total`, `currency` and the four top-level metadata fields. Do not supply a request log envelope, PaymentIntent or Charge. Record source and time separately. Never upload the snapshots.

```powershell
$open = Read-Host 'Local path to the historical open Session JSON'
$paid = Read-Host 'Local path to the historical paid Session JSON'
node scripts/payswap/inspect-checkout.mjs "$db" 79 "$open" "$paid"
```

Exit 0 means the supplied objects match the selected plan. Exit 1 indicates invalid inputs or inconsistent local evidence. Exit 2 indicates missing or mismatched Session evidence. If only a current authenticated Session response is available, supply it alone and label it current. Matching a later snapshot does not establish what was returned earlier. A filtered export or unavailable history leaves that part unverified. No second payment, retroactive mutation or retry is permitted for this investigation.

### Compare a new USD 25 sandbox collection offline

Keep the historical command above for the original metadata investigation. For a newly authorised run, use the same read-only tool with `--paid` **after** the app has recorded the final verdict. Close Preview through the tray. Use Node 24 in the reviewed repository. Keep the database and the private evidence file local and outside source control. Do not paste their contents into a prompt, issue or log.

```powershell
$db = Read-Host 'Local SQLite database path'
$proof = Read-Host 'Private comparison JSON path'
node scripts/payswap/inspect-checkout.mjs --paid "$db" "$proof"
if ($LASTEXITCODE -ne 0) { throw 'Stop and reconcile the original attempt. Do not submit again.' }
```

In a single private JSON object, use the following four keys. Obtain the snapshots from the authorised test account independently. Keep the named fields only. Omit credentials, checkout URLs, customer data and card information.

| Key | Required evidence |
| --- | --- |
| `accountId` | The test merchant's provider account ID, independently verified against the selected account |
| `session` | Paid Checkout Session with `id`, `object`, `livemode`, `mode`, `currency`, `amount_total`, `status`, `payment_status`, `payment_intent` (ID) and `metadata` containing `operation_id`, `leg_id`, `authorization_id` and `idempotency_key` |
| `paymentIntent` | `id`, `object`, `livemode`, `currency`, `status`, `amount_received` and `latest_charge` (ID) |
| `charge` | `id`, `object`, `livemode`, `currency`, `status`, `amount`, `amount_captured`, `paid`, `captured` and `payment_intent` (ID) |

The Session must select exactly one local dispatch and one submission. Never guess a sequence from the most recent row or reuse sequence 79 for a new payment. Require stored principal, workspace and connection fields. Match the plan, merchant, action reference and Session metadata. Confirm the actual signed-in owner separately in the app. Allow one or more consistently paired pending reads before exactly one final settled pair. Require each verdict to reference its own read, in order and without contradiction. Reject orphaned events, duplicate outcomes, mismatched references, reversed links and different amounts or modes. The historical metadata comparison retains its original event count and does not attest to capture.

Exit 0 means the supplied facts agree, 1 means invalid input or inconsistent local records, and 2 means missing or inconsistent provider evidence. Report only redacted counts and results. This tool cannot authenticate snapshots, authorise a payment, certify the release, prove a restart or count external writes. Check those independently. Do not change state or retry a write on failure.

### Fresh Windows x64 setup

Use the [P8 register](../p0/10-roadmap.md#live-delivery-status--single-authoritative-register) to select the successful **PaySwap Windows preview** run at the reviewed code revision. Check the artifact digest, commit, installer size, SHA-256 and signing status against the job output and `windows-preview.json`. This is an unsigned sandbox candidate. Public pre-releases 1 and 2 predate the fixes. The delivered build is pre-release [`v3.17.2-p8-mvp-preview.3`](https://github.com/payswapdotorg/payswap-4.0/releases/tag/v3.17.2-p8-mvp-preview.3), tagged on `e9dea3c9`; a merchant downloads it from there and checks the installer's SHA-256 against the register before running.

#### First use for a merchant

1. Install the verified Windows x64 build. If Preview opens, quit **ZCode Preview** from
   its tray icon. Leave any separate ZCode app alone. Keep the same Windows account.
   If this PC already has a custodian, a payment profile or an earlier Preview, **stop here**
   and follow the in-place instructions below. Do not uninstall or clear payment history.
2. Only for a genuinely new installation, open Windows PowerShell as administrator under
   the installing account. Get the **helper** SHA-256 from the matching build record.
   Run these commands in that window. They do not change the script execution policy.

```powershell
$ErrorActionPreference = 'Stop'
$root = Read-Host 'Installed ZCode Preview directory'
$helper = Join-Path $root 'resources\payswap-broker-peer\payswap-broker-peer-helper.exe'
$image = Join-Path $root 'ZCode Preview.exe'
$expected = (Read-Host 'Published helper SHA-256 for this build').Trim()
if (Get-Process 'ZCode Preview' -ErrorAction SilentlyContinue) { throw 'Quit Preview first' }
if ((Get-Service PayswapCustodianSvc -ErrorAction SilentlyContinue) -or (Test-Path 'C:\ProgramData\payswap')) { throw 'Existing payment installation. Use in-place maintenance.' }
if (-not (Test-Path -LiteralPath $image -PathType Leaf)) { throw 'Wrong Preview directory' }
if ($expected -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash -ne $expected) { throw 'Unexpected helper' }
& $helper --svc-install --image $image
if ($LASTEXITCODE -ne 0) { throw 'Service installation failed. Do not reinstall over a partial setup.' }
& $helper --svc-verify --expected-helper-sha256 $expected
if ($LASTEXITCODE -ne 0) { throw 'Service verification failed' }
Get-Service PayswapCustodianSvc
```

3. Require **Running**. Launch Preview normally and sign in. In **Settings → Model
   settings** connect an authorised plan. The Preview 3 walkthrough used GLM-5.3-Flash
   on Z.ai GLM Coding Pro. Select it at the bottom of New Task and check an ordinary reply.
4. In **Settings → Plugins** enable PaySwap. Open **PaySwap → Advanced details →
   Configuration**, turn on **Financial workspace**, then **Save configuration**. Use
   **Settings → Payment connections → Stripe** to connect a dedicated test account.
   If registration fails, quit all Preview processes through their tray menus, reopen one
   installed Preview and verify the service if it still fails. Never put a key into chat.
5. Ask “Which Stripe account am I using? Show my balance and recent payments.”
   Verify the masked merchant and test mode before requesting a new collection.
   For an authorised test only, ask “Create a $25 payment request using my Stripe account.”
   Check amount, fees and expiry on the card before approving. Use **Copy payment link**
   on the matching card. A missing link, interrupted tool or delayed answer is a reason to
   check the original request first. Use **Check payment** to refresh the receipt.
   If the original card is still awaiting a decision, approve or deny that card. If approved
   after the wait, ask to continue the same approved request in that task.
6. To stop using PaySwap, finish reconciliation, disconnect the test account in Payment
   connections and turn Financial workspace off. Quit from the Preview tray. Keep any
   existing service and records intact until their specific removal is authorised.

**Payment already demonstrated.** The [original Windows run](https://github.com/payswapdotorg/payswap-4.0/pull/201#issuecomment-7892925869) on `962310ae` reached a single USD 25 test collection, verified capture and a durable receipt across two restarts. The [correction](https://github.com/payswapdotorg/payswap-4.0/pull/201#issuecomment-7894288288) confirms a same-PC browser profile and manual shutdown. Keep that case closed. Never resubmit it. The [26 December journey](../p0/10-roadmap.md#first-windows-mvp) on `e9dea3c9` ran the signed-in steps from a plain request, with tray Quit and no duplicate writes; its payer was again a browser on the same PC. On 27 December the owner paid a separate USD 25 test request from a phone while Preview was open. Keep both paid requests closed. The remaining combination is a phone payment with Preview fully quit.

Record clean provisioning, signed-in first use and signed-in upgrade separately. Use the current Windows PC with Preview already installed. Leave the separate ZCode application in place. If the candidate is already installed, verify the matching service and resume at step 4. On 27 December the original PC ran [`099ba8fc`](https://github.com/payswapdotorg/payswap-4.0/actions/runs/52107773074). For that build, the installed helper and service must both have SHA-256 `50F7C220BCF707171CDEE2AA84FAD594AAD220B08776203B4E5FF67B4EF9BD9E`. Match both before using the in-place upgrade below. If the registered engineering PC still runs [`7de7ed76`](https://github.com/payswapdotorg/payswap-4.0/actions/runs/51079615158), use steps 1–3 to upgrade it in place, then resume at step 4. The old helper and service hashes on that machine must both be `FE3EDF37EF0C62300D038B22F35A1B5D58C4A430BA9F83BD53DABF379B944867`. If the prior profile was never signed in, state that explicitly. Report survival of the original PC’s payment history only after checking that PC directly. Never manufacture a clean state or repeat the old charge.

The `installed-current` job upgrades the `099ba8fc` desktop and running service on a disposable Windows runner. Require the original service to keep running through desktop installation, an unchanged binding and profile marker, native service replacement under Restricted and a fresh process registration. No merchant credentials are used.

The `installed-fresh` job exercises the retained candidate on an empty Windows runner. Require native provisioning and verification under Restricted, a restart of the matching stopped service under the same policy, unchanged binding and registration by the newly launched Preview process. It must use the reviewed installer, helper and script hashes without invoking the setup script. These checks do not cover app sign-in.

The `installed-upgrade` job uses three retained installers to reproduce the reported PC state. Verify every installer against its pinned release first. On a fresh hosted runner, provision the first service, stop it, install the intermediate desktop in place and confirm the old script refuses to run under Restricted. Check that the incoming installer refuses a concurrent operation before replacing the intermediate desktop. After releasing the test lock, install the candidate into the same directory. Require actual native upgrade and verification under Restricted with an unchanged configuration and profile marker, then a new registration from the launched process. No credentials or payments are involved. Keep the workflow artifact sources and digest pins together. If a historical build expires, report the missing evidence and distinguish any substitute scenario.

The next two hashes apply only to the mixed installation from the 21 December incident, reproduced in the legacy runner tests. For any other installation use the reviewed records for its actual build.

| Component in the historical setup | Source build | Expected SHA-256 |
| --- | --- | --- |
| Protected service executable | [4e969011](https://github.com/payswapdotorg/payswap-4.0/actions/runs/50673848643) | `F07D0031AC999CB79EA642631C50BBCEFF5E4C644317A6BD381B17A2C5753A91` |
| Desktop helper before recovery | [79a8dfc3](https://github.com/payswapdotorg/payswap-4.0/actions/runs/50851247853) | `F5B04687B7076C99574CFA2F04D1494225509382489B5D8E7FD9FA5E08F32FEC` |

On 25 December the desktop helper, setup script and embedded build commit on the original PC all read `79a8dfc3`, and its ledger reproduced the original payment audit at exit 0. Only the `installed-upgrade` and `installed-repair` reproductions of that pair use `4e969011` as the previous service in step 2.

On that PC the candidate installer refused with exit 3 before cleanup. Its bundled precheck rejected the state root (`svc-maint-unprotected-path`). The root has no explicit entry at all: an earlier provisioning left it inheriting everything from `C:\ProgramData`, including FullControl for the installing user, who owns the folder. The audit tolerates inherited entries on the state root only when they are inherit-only or hold no destructive right. The native install provisions a protected root with SYSTEM and Administrators full control plus the user ReadAndExecute on that folder only, and no maintenance command re-asserts it. The `installed-repair` scenario reproduces this state with no explicit entry and an inherited FullControl for the installing user. Require the candidate installer to refuse with the original state intact, then apply the reviewed repair in `scripts/payswap/windows/repair-state-root-acl.ps1`. Its report mode applies the native audit and changes nothing. Apply refuses unless every offending entry is an Allow for the installing user and no Deny entry exists, then rebuilds the root to the supported shape without changing the owner. Run the report first and read the counts before applying. Binding, key slots, service image and ledger stay untouched.

Keep the effective PowerShell policy unchanged. Use a reviewed Windows x64 Preview build with native maintenance. The installer must run its **own bundled** read-only precheck after directory selection, before cleanup, including on silent upgrades from an older build. Never execute an installed helper or read a script marker to decide whether to check. A genuinely empty machine may proceed. Refuse partial state, another account, a different destination, a busy setup lock, an unsafe binding or any precheck failure. Test refusal against a real installer with the original files still present. Preserve the original configuration and payment profile.

1. On the selected Preview PC, close Preview via the tray and confirm there are no unresolved submissions. Use the original account, elevated for maintenance. Record the install directory, About, effective policy and service state. Verify the archive, installer, existing desktop helper and existing service image against their respective trusted build records. Retain the previous installers. A known mixed state (newer desktop, older stopped service) is recoverable only when both generations are independently accounted for. Stop on unknown provenance. Never substitute a digest freshly read from an unexplained binary. Leave the separate ZCode installation alone.
2. Install the verified candidate into that same directory. Quit any automatically launched Preview. Under the same account in elevated Windows PowerShell, use the candidate helper digest from the reviewed packaging run and the previously verified **service** digest. Do not launch an old helper that lacks these commands. Run the following interactively for an existing service only.

```powershell
$ErrorActionPreference = 'Stop'
$root = Read-Host 'Installed ZCode Preview directory'
$helper = Join-Path $root 'resources\payswap-broker-peer\payswap-broker-peer-helper.exe'
$service = 'C:\ProgramData\payswap\svc-bin\payswap-custodian-svc.exe'
$helperHash = Read-Host 'Reviewed candidate helper SHA-256'
$previousHash = Read-Host 'Verified previous service SHA-256 recorded before upgrade'
if (Get-Process 'ZCode Preview' -ErrorAction SilentlyContinue) { throw 'Quit Preview first' }
if ((Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash -ne $helperHash) { throw 'Wrong helper' }
if ((Get-FileHash -LiteralPath $service -Algorithm SHA256).Hash -ne $previousHash) { throw 'Unexpected service' }
& $helper --svc-upgrade --expected-helper-sha256 $helperHash --expected-current-sha256 $previousHash
if ($LASTEXITCODE -ne 0) { throw "Upgrade stopped, code $LASTEXITCODE" }
& $helper --svc-verify --expected-helper-sha256 $helperHash
if ($LASTEXITCODE -ne 0) { throw "Verification failed, code $LASTEXITCODE" }
if ((Get-FileHash -LiteralPath $service -Algorithm SHA256).Hash -ne $helperHash) { throw 'Service mismatch' }
```

3. Use `--svc-start` with the verified matching helper digest after a reboot. For a genuinely empty installation only, use the independently verified candidate helper with `--svc-install --image "<installed Preview exe>"`, check its exit code and then run `--svc-verify --expected-helper-sha256 <helperSha256>`. Never uninstall or remove custody data to repair an upgrade. Record only the status token and exit code. Code 2 means refused, 3 means rolled back, 4 means rollback incomplete. Stop on every nonzero result. Preserve recovery files.
   - Native maintenance owns the service image transition. It must refuse another account, path, command, untrusted service files, an unexpected previous digest, a transitional service or an active Preview before stopping anything. The binding file must remain byte-identical. Both running and stopped services are valid starting states.
   - Stage and verify a private copy before switching. Hold one upgrade at a time. Verify the installed digest, original binding, running service and refreshed endpoint. Reapplying a matching build with its current digest must avoid a needless restart. A failed switch or startup must restore the previous image and original service state and report the failure. If rollback fails, preserve the recovery files and stop. Never remove custody data. The service rollback does not revert the desktop installer. Restore the previous verified desktop build in place before resuming on the previous helper.
4. Relaunch Preview normally. Verify About, sign in using the regular app UI, opt in and connect the dedicated Stripe **test** merchant. Require the masked account, balance and activity. If the operator cannot sign in, record this checkpoint without requesting secrets in chat.
5. On the original PC, reopen the USD 18 task first and select **Check payment**. Verify the amount, reference and provider state. Use the original link only if it remains unpaid, unexpired and authorised for the phone test. If it is paid, retain its receipt. If it is expired or unclear, stop and reconcile. Never replace it automatically. For the separate fresh-profile test, use a separately authorised sandbox case for the ST01–ST08 controls. Use the same proposal for duplicate testing while the session exists. Verify one Session create and zero additional writes after two status reads, a duplicate continuation, denial, opt-out and two restarts. A typed refusal for an expired proposal must never turn into a new intent. Exit Preview using **Quit** in the Windows tray and confirm the app processes exit normally. Leave the custodian running. Pay that same link on a separate device with no PaySwap installation and check the signed-out return page before reopening Preview. A second browser profile or manually stopping processes must be reported separately. Verify the original Session, PaymentIntent and captured Charge, one receipt for that operation and survival across both restarts. Record amounts and counts only.
6. Leave the current machine, custodian and payment history intact. Capture the redacted evidence and restore the operator’s prior opt-in setting. Record any unavailable login, second device or sandbox authorisation explicitly.

**Model, opt-in and single instance (26 December).** Use the model picker to select a plan model that answers in this Preview, and confirm a plain New Task replies before starting. The Start Plan's GLM-5.4 returns an empty completion from this client and is frozen by product decision; the signed-in journey ran on GLM-5.3-Flash from a Z.ai individual plan. A fresh profile starts with the Financial workspace opt-in off: Settings → Plugins → PaySwap card → Advanced details → Configuration → Financial workspace on → Save configuration; until it is on, PaySwap reads answer `not_opted_in`. Only one ZCode Preview can hold the custodian registration. When a second Preview window is opened, that instance's PaySwap reads fail closed until the other window is quit through the tray and the app is reopened.

### Code map

Paths are relative to the repository root on the research head. Confirm them after fetching. Extend existing owners.

| Symptom | Inspect and change |
|---|---|
| Divergent answers | `packages/services/src/payswap/execution/readBack.ts` plus `packages/desktop/src/main/payswap/{writeFaceOutcomeHelpers,accountRuntimeWiring,writeExecutionFace}.ts`. Project the persisted decision, including status, raw observation and verdict in their separate roles. |
| Incorrect approval target or unavailable secret | `packages/desktop/src/main/index.ts` production composition, `payswap/authorizationRequestFace.ts` under the same directory and `apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs`. |
| Wrong direction, sender or eligibility | `packages/services/src/payswap/intent/directOperationDecision.ts`, the intent compiler and `packages/services/src/payswap/runtime.ts`. Use current account evidence for the specific action. |
| Missing continuation | `apps/zcode-cli/packages/payswap-plugin/src/{contract,server}.ts`, registered broker operation and desktop write face. Keep `payswap_submit_provider_write` as the single money-affecting tool. |
| Wrong object or refund target | `packages/services/src/payswap/providers/stripe/{writeOperations,stripeReadBackFaces}.ts`, typed shared reference schemas and the refund resolution, pagination, accounting and reservation suites. |
| Other PSPs missing in the desktop | Inspect the same desktop registration, beneficiary resolver, credential broker, `packages/shared/src/payswap/{operation-ids,operation-contract,provider-auth-specs,customer-next-action}.ts` and the respective `providers/<id>/writeOperations.ts`. |

## Approval and recovery across all providers

```mermaid
sequenceDiagram
    participant U as New Task
    participant H as Trusted host
    participant L as P7 and ledger
    participant P as PSP via custodian
    U->>H: Request and scoped account
    H->>H: Resolve principal, evidence, decision and terms
    H->>U: Card in initiating trusted window
    alt Denied, stale or unbound
        H-->>U: Refuse before dispatch
    else Human approves exact terms
        U->>H: Decision for scoped proposal
        H->>L: Revalidate and persist approved plan
        L->>P: Submit once under reservation
        P-->>L: Reference or uncertainty
        L->>L: Persist outcome before UI delivery
        L-->>U: Scoped action or pending state
    end
    Note over U,P: Payer may finish with PSP while desktop is closed
    U->>H: Reopen or refresh
    H->>L: Resume owned attempt
    L->>P: Authenticated read-back
    P-->>L: Current object and associated evidence
    L->>L: Verify identity, append and reconcile
    L-->>U: Receipt, pending or review
```

1. Bind the authenticated principal, workspace identity, remote session where applicable, initiating session and live trusted main frame. Two windows A and B (7 and 9) must never receive each other's cards. Reopen B as 12, reverse order and focus, navigate, close, try two sessions in one workspace and try an unowned session. Refuse missing or ambiguous ownership before a challenge with `card_target_unresolved`. Invalidate stale bindings. Test the production resolver, not just an injected mapping.
2. Resolve the exact connection and credential revision, capabilities, country, currency, purpose, channel, fees and limits before rendering. Ask if several accounts match. Display direction from the account owner's perspective. Unknown fees remain unknown. Refuse if a required cap cannot be verified. A direct collection needs no fabricated recipient or competing send opportunity.
3. The trusted host continues the approved proposal. Resolve its stored decision, route and leg, canonical amount, account, beneficiary or original object, fee, mode, revision, expiry and operation key. Recheck at dispatch. Keep intent and approved tuple digests distinct. No grant, identity or guessed ID may come from chat. Use the existing P7 bridge and approved command. A leg alone loses destination, object reference and capture method. Never reconstruct them by guessing.
4. A duplicate, revoked grant, altered amount, destination, expiry, fee, account, route or mode must leave the provider untouched. Test a slow decision beyond the observed 15 s inner approval and 30 s bridge timeouts, and a delayed write reply beyond the outer wait. The inner write can run for 300 s on the reviewed build. Clear a stuck busy state by checking durable state. Extending a timeout does not establish the result.
5. Persist intent, owner, operation, plan and reservation in the existing durable system before dispatch. Preserve provider identity before delivering any action. Unknown outcomes lock retries and method switching. Recover by authenticated lookup even after the original in-memory intent, proposal and grant disappear. A new idempotency key means a new attempt. A key alone never proves non-execution.
6. Use the installed Windows custodian for typed requests. No legacy fallback or raw-secret return. Restrict host, method, validated path segments, query and body fields per operation. Separate test and live credentials even on a shared API origin. Never expose payment URLs to the agent. Give it an opaque action handle. Revoke access to rendered data and outstanding actions on opt-out.

## Stripe · ST01–ST08

> Create a $25 payment request using my Stripe account.

- Start with one USD-default test merchant. Inspect masked health, available balance and recent payments. Compile `collections.create` explicitly. The default read resolution cannot create a request. The card must show **Receive USD 25.00**, test merchant, single-use hosted checkout, automatic capture, fees or limits, expiry and next payer action.
- Choose a single merchant context. A merchant key uses its own account. Connect direct charges require the same verified `Stripe-Account` throughout create, retrieve, verify and refund. Reject a cross-account association at every step.
- Authorise one `POST /v1/checkout/sessions`, payment mode, one card line, quantity 1, currency USD, unit amount 2500, automatic capture, non-secret operation correlation and approved HTTPS return page. Keep the manual PaymentIntent route separate. The returned open `cs_` is a request. Do not require a PaymentIntent at creation.
- Persist the reference before calling any optional action sink. Interrupt delivery immediately after acceptance. Reopen and recover the same active Session via `GET /v1/checkout/sessions/{id}`. Show **Awaiting payment**, expiry, **Open checkout** and **Copy payment link** on trusted UI after validating the HTTPS host. If the response was lost before persistence, use saved attempt identity and authenticated evidence or keep under review. Never open a replacement while the old one might complete.
- **Dispatch record before link storage or notification.** The leg port commits the acknowledged Session reference into the durable planned-operation store before the checkout action is stored or any window is notified. A failing action insert, a throwing notification or a process death after that commit never unroots the acknowledged attempt: the outcome stays `submitted` (never degraded to `unknown`), and a restart retrieves that same Session with an authenticated GET located by the durable dispatch record. Count one create in total across the fault and the recovery. A catch wrapped around the notification alone is not a fix — the durable binding must precede the delivery.
- **Recover links and receipts independently.** A create answer without a URL keeps the Session; the next authenticated open-Session GET restores one protected action for the same verified Session (validate owner, merchant, environment, amount, currency, correlation metadata, expiry and HTTPS host) and repeated reads deduplicate. A paid verdict renders exactly one paid receipt from the owned plan and the verified durable verdict even if no checkout action was ever stored; that receipt carries no checkout link. A redirect alone proves nothing.
- **Verify terms before presenting a payment link.** On both create and authenticated retrieval, match the open unpaid Session's positive integer total in minor units and currency to the approved plan. Require a valid future Session expiry for link delivery. Missing or mismatched terms withhold the action. Preserve the original reference, keep the case under review and never issue another POST. A conflicting pending read disables any previously saved link. Keep the full independent capture and contradiction checks for paid Sessions.
- **Scope each payment check.** The desktop host authorizes each caller before joining an in-flight read and again before returning a result. Deny foreign windows, stale frames and revoked access even during a check. The renderer shows progress and a localized failure message without exposing credentials or checkout details. A failed check cannot initiate a payment.
- **Crash proof.** Terminate a separate writer process immediately after recording the dispatch and before action delivery. Recover from the same on-disk database in another process, require the exact original Session via GET and count one create across both processes.
- **Expiry and explicit check.** The Session expiry travels through the card builder. Open and Copy are disabled once the Session is expired, and the trusted host rechecks expiry at click time — never trusting the renderer. The approval expiry stays separate. An explicit **Check payment** while the desktop stays open retrieves the owned Session through the existing reconciliation path scoped to that one operation; concurrent checks converge on the same verdict with zero provider writes and preserve ordinary status reads, window isolation and revocation.
- Close the merchant desktop. Pay this exact Session using Stripe test data on a second device with no PaySwap client. Verify a neutral return page works even if the buyer never returns. On startup and explicit refresh retrieve the Session, check exact type, ID, test flag, account, operation metadata, paid status, amount and currency. Expand or fetch the linked `pi_` at `GET /v1/payment_intents/{id}`, then its `latest_charge` at `GET /v1/charges/{id}`. Verify the reverse link, successful capture, amount and merchant. Persist the typed relationship. Show one paid receipt after restart.
- The opt-in `payswap-stripe-write-live-conformance.test.ts` checks the automatic `cs_` Session in its pending state. Its separate manual PaymentIntent cannot prove a paid Checkout. Keep manual coverage distinct. The direct-decision harness also bypassed the actual button and read grants by hand. Neither approach proves this journey.

**Full P8 follow-up after the first build**

> Refund $5 of the $25 Stripe payment I just received.

The first step, `refund_review`, only previews capacity. It creates no grant and sends no refund. Choose between matching receipts by the masked reference and settlement time. The approval, submission and restart checks below remain required for Windows acceptance.

Resolve an owned paid receipt. If ambiguous, show masked candidates and ask which one. The reversal returns through the original payment method. Never ask for an unrelated recipient or serialize a Session as a PaymentIntent. Read the verified charge and **every page** of `GET /v1/refunds?charge={id}`. Correlate pending reservations to avoid counting one twice. Display the original charge, explicit partial amount 500 minor units and capacity. Refuse a missing amount, changed target or concurrent over-refund.

Require a fresh approval, reserve against the charge and recheck capacity under the existing lock. Submit one `POST /v1/refunds` against the verified charge and retrieve `GET /v1/refunds/{id}`. Verify `re_`, charge, currency, amount, status and account. Pending or action-required remains open. Refresh capacity after failure or cancellation. A clean success leaves **USD 20.00 refundable**. Test full-refund replay at zero remaining, two same-value receipts, racing partial refunds and failure between provider acceptance and local display. Recover the existing result before considering a new request.

## PayPal · PP01–PP10

> Request USD 40 for order 317 using my PayPal sandbox business.

Use separate sandbox buyer and seller identities. Verify seller ID, scopes, reporting/balance and transaction access. Read the selected business and its activity. Keep OAuth credentials and tokens in custody. Use the sandbox host only. Map `collections.create` to `POST /v2/checkout/orders` with intent CAPTURE and a stable PayPal-Request-Id. Open only the authenticated provider approval link through the trusted action surface. Handle buyer cancellation, expiry and approval without calling any of them paid.

> Capture the approved USD 40 for order 317.

Retrieve `GET /v2/checkout/orders/{id}`. Verify order, payee, currency, approved amount and state. Require exact seller approval. In this adapter `collections.confirm` maps to `POST /v2/checkout/orders/{id}/capture`. Never use the deferred AUTHORIZE flow for this case. Retrieve the actual capture at `GET /v2/payments/captures/{id}`, verify its order relationship and completed amount. If pending or timed out, query both objects and retain the hold.

**Full P8 follow-up after the first build**

> Refund USD 8 of shipping from that capture.

Approve separately, check remaining capacity and call `POST /v2/payments/captures/{capture_id}/refund`. Verify the original capture and `GET /v2/payments/refunds/{id}` before showing **USD 32 refundable**. Test mismatched order or payer, stale links, lost capture reply, duplicate refund and late reporting. Each distinct POST gets its own stable supported key.

## Paystack · PS01–PS09 and PS16–PS18

> Collect GHS 500 for booking AC-42 through Paystack.

Verify the business, allowed currency, balance, activity, channel and operation entitlement. Require trusted payer email and a unique stable transaction reference. The reviewed runtime returned no Paystack write capability evidence. Define a reviewed operation-specific evidence source and expiry, with refusal on unknowns. Never infer access from possession of a secret. The earlier starter business refused transfers. Use an eligible test business for the positive case.

Map `collections.create` to `POST /transaction/initialize` with 50000 minor units. Open the protected `authorization_url` and let the payer complete a supported test method. The payer authenticates privately. No server-side confirm operation. Retrieve `GET /transaction/verify/{reference}`. Match verified business context, test environment, reference, transaction ID, currency, amount and successful payment state. Treat unpaid or abandoned checkout as unresolved until verified. A screenshot, redirect or duplicate reference cannot establish payment.

**Full P8 follow-up after the first build**

> Return GHS 100 against that booking.

Approve 10000 minor units against the verified original transaction via `POST /refund`. Fetch `GET /refund/{id}`. Pending, processing and needs-attention stay open. Verify processed amount, reference and target before showing **GHS 400 refundable**. No documented refund idempotency parameter means no blind retry. Search by transaction and reconcile or escalate if identity is uncertain.

## Outbound and combined proof

Use an eligible test business with available balance and verified receiver. For Paystack, verify the wallet operator or bank and beneficiary, invoice, GHS amount and limits, then approve `transfers.create` for `POST /transfer` with known recipient code and stable reference. Handle OTP only in trusted provider UI. Reconcile `GET /transfer/verify/{reference}` including pending, failed, reversed and lost replies. A simulated success proves only sandbox behaviour. If access is unavailable, test an eligible PayPal Payouts sandbox via `POST /v1/payments/payouts` with a stable batch ID and verify each item. Block ineligible paths with the reason. Never resend a batch because one item is unknown.

Exercise [MX01–MX10](../customer-journeys.md#cross-provider) with route and consent requirements from the roadmap. Separate provider acceptance, paid receipt, remaining refundable amount, funds available and bank settlement. Compare a direct request with a composed route and participant commitment. Simulate a failed second leg, verify earlier evidence, display recourse and require new authority for any compensation. Revoke the connection and workspace opt-in during a request. Preserve safe ordinary ZCode chat.

## Sources and evidence

For desktop recovery use startup and explicit authenticated refresh. Unattended event processing needs a reachable reviewed service, authenticated raw events, duplicate and ordering tests, and current read-back. Redirects and event payloads alone never close a receipt. Each run uses the [checkpoint fields](00-takeover.md#leave-a-checkpoint-another-machine-can-use).

Research reviewed 18 December 2026. Revalidate permissions, endpoint versions and retention against the actual test product. See [provider facts](../provider-facts/README.md) and these primary references.

[Stripe countries](https://stripe.com/global) · [Ghana channels](https://paystack.com/docs/v2/gh/payments/channels) · [PayPal markets](https://www.paypal.com/us/webapps/mpp/country-worldwide) · [Payout countries](https://developer.paypal.com/payouts/supported-features/) · [Checkout](https://docs.stripe.com/api/checkout/sessions) · [Fulfilment](https://docs.stripe.com/checkout/fulfillment.md?ui=full-page) · [Stripe refunds](https://docs.stripe.com/refunds) · [Orders](https://developer.paypal.com/api/rest/integration/orders-api) · [Capture & refund](https://developer.paypal.com/docs/api/payments/v2/) · [Verification](https://paystack.com/docs/payments/verify-payments/) · [Paystack refunds](https://paystack.com/docs/payments/refunds/) · [Transfers](https://paystack.com/docs/transfers/single-transfers/)
