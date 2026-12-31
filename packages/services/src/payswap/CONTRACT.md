# services-payswap

## P8 · Refund a Stripe test checkout

The account runtime resolves a USD test Checkout Session only on its original
connected Stripe account. Before issuing a card it verifies the merchant, the
Session and its payment chain against the stored plan and checks paginated
refund evidence against the captured amount. A missing link, pending refund,
changed connection or inconsistent total stops the request. The existing
charge-level reservation and fresh transaction check still run before dispatch.
Recovery reads the original refund reference without authorizing another POST.

On Windows the custodian accepts a refund only with a test credential, a
merchant account, a charge, an explicit positive minor-unit amount and the
host metadata with the same idempotency key as the request. The only new
object read is the corresponding refund endpoint with a single refund ID.

## P8.3 · Merchant installation

Review through the installed-release verifier without appending an event.
Pin service and destinations by provider and binding digest in the host. Keep
the original bytes privately for five minutes at most per review. Consume
the review once, check the provider event sequence, and reverify against the
same durable store immediately before installation. Re-read state after restart.
Management can narrow authority without a new package. A new revision needs
a fresh review. No credentials, payment calls or second installation ledger.

The list answers each installed release with its compiled operations, the same
projection its review showed, and none for a release that no longer compiles
here. The row carries nothing of the policy, the key or the binding beyond
that projection.

## P8.3 · Reads through an installed release

`createPayswapInstalledAdapterReader` serves one read through an installed
release. Resolve the release from the durable store and verify it again on
every call before anything else; absent, paused, revoked, removed and no
longer verifiable are typed refusals. Ask three decisions separately and infer
none from another: the installed release, an account connected to that
provider, and that account's consent to this operation for this exact release.
Refuse an operation or input the release does not request. Choose the
transport by the compiled service and profile, matching the simulated mark;
the host assembles it and nothing executable comes from the release. Return
only the requested output fields. Never run a write through a read. Run a
sandbox release only against a test account. Say when a result is simulated.
No refusal reaches an account or a transport. Never throw; a transport that
throws is `provider_read_failed`. Secrets stay with the transport. Name the
account with `connectionId` when the provider has more than one: without a
name, one connected account is used and several are `account_ambiguous`.
The refusal vocabulary and the shape of a read are the wire law, kept in
shared `adapter-read.ts`; the host and the New Task face answer with the same
codes and neither widens them. `lookup` is the same read under the catalogue's
own profile for a payment by reference: the caller names a provider and a
reference and never chooses an operation, a profile, a field or a destination.

Bind a read to one release-log sequence, one connected account and the
requested reference. Check the release, the account and the permission again
at dispatch and on return: a reply in flight is discarded when any of them
moved, and the provider is not contacted when the change is already there. A
release that changed while staying active is `extension_changed`; a reply
about another payment than the one asked for is `result_not_permitted`.

## P8.3 · Account consent

`createPayswapInstalledAdapterAccounts` is the account half for installed
adapters. It is reached only through `createPayswapAccountService`, which
stays the single writer of connection records. Resolve and compile the release
again at every step: an adapter that is not running answers
`adapter_not_running` and writes nothing. Connect only after the service
confirms the account, as a test account, with no secret, and for exactly the
operations the user enabled. Write the consent before the connection record.
Refuse a consent for an unknown or built-in connection. Confirm an expired
account again only on the provider's word; an adapter that is not running says
nothing about its account and changes no status.

`createPayswapAdapterConsentStore` keeps each decision as a row that is
appended and never rewritten; the latest row of a connection is its consent.
Validate a decision with the shared law before writing. Refuse the whole read
when a row no longer matches its digest, and let a refused read never count as
consent. Never throw for any input.

A grant may record the release-log sequence of the latest removal, revocation
or revocation by policy, and counts only while that barrier has not moved: a
removal ends the account's access across restarts and after reinstalling the
same package, until the user grants again. Pause and resume move no barrier
and keep a grant. An old row that is a bare array is a grant that predates
any such event. Connect and consent may carry the release sequence the user
saw; a stale one is `adapter_not_running` and nothing is written.

## P8.3 · The account runtime

`createPayswapAccountRuntime` assembles the installed-adapter path only when
the host supplies it. Bind exactly one `createPayswapInstalledAdapterAccounts`
to the same connection record store as the account service, and the reader to
that same account half. Without the path the reader is null and a namespaced
provider is refused; invent no account, no service and no transport. The
reader face reads and never writes a connection status.

## P8.3 · A write is bound to its release at store and dispatch

The field is decided in the shared contract: a plan for an installed provider
carries the release it was approved under, and the installation it was
approved in — the record's `consentBarrier`, which tells the same bytes
installed again apart from the installation that was removed. Services check
both twice more, at the two places where a plan outlives the moment it was
approved.

**At the store.** `validateSubmission` in `durableStatePlannedOperations.ts`
refuses a plan it cannot bind: an installed provider's plan without a release,
with a malformed one, or with one bound to another provider, and a built-in
provider's plan that carries one. A plan that carries an installation barrier
may do so only as a positive safe integer and only for an installed provider.
The refusal is `plan_input_invalid`, given
before any transaction; nothing is stored. A plan that passes is stored with
its release, and a restarted store gives it back.

**At dispatch.** `createPayswapProviderLegPort` in `execution/p8ProviderLegPort.ts`
asks one more question before `submit`, after the provider binding and before
the payer: is this the release the adapter was compiled from, under the
installation the plan was approved in, and is it still running? Four typed
bridge refusals answer it — `plan_release_missing`, `plan_release_mismatch`,
`installation_changed` and `release_not_running` — each a `failed` with its
code in the reason and **zero provider calls**. `failed`, never `unknown`:
nothing has been sent, so nothing needs recovering. `unknown` stays what it
was, the answer for an adapter that threw.

**Running is the host's answer.** The port does not read the installed release
record; it asks `isReleaseRunning(release, consentBarrier)`.
`createPayswapReleaseRunningReader` in `installedReleaseRunning.ts` is that
answer over the record. It asks
`resolve` every time and remembers nothing, so pause, update, revoke and remove
take effect at the next question. Running means active now and the same four
fields as the record's current release — provider, version, definition digest
and policy revision. Asked about an installation, it also requires the record's
barrier to equal it: the adapter's own barrier must equal the plan's before the
host is asked (`installation_changed`), so whichever of the two was assembled or
approved after a removal is stopped here. After an update the earlier release is never running
again. Paused answers no and resumed yes: a pause is reversible and stops
dispatch while it lasts, and it moves no barrier, so an approved plan outlives
it. A release whose policy expired, one the host no longer
trusts, a record that is off its digest and a malformed reference all answer
no. A host that assembles no answer for an installed adapter has refused:
the port fails closed. The built-in providers are never asked, and a host that
serves only them assembles nothing new. Update, pause, revoke and remove all
happen between approval and dispatch; each leaves a plan approved under a
release that is no longer running, and each is stopped here. A removal
followed by the same package is the one an update cannot catch: the release is
running and the installation is not.

**Verifying is a read** (decided 29 December 2026, product owner; the field is
decided in the shared contract, under "An outstanding payment may be verified
under the release that runs now"). The dispatch check above binds a plan to the
release and installation it was approved in; it says nothing about reading, and
a payment made after an update used to stay unknown for as long as the adapter
ran. `readBack` in `installedWriteAdapter.ts` now tells the two apart:

- **The plan is this payment.** The provider, the idempotency key, the account
  and the environment are the plan's own — a mismatch is `read_refused:plan_changed`.
  The plan's release and installation may be earlier ones.
- **The release is running now.** Asked first, as everywhere. A removed release
  runs nothing, is registered nowhere, and no read brings it back.
- **The account permits the lookup for the installation that runs now.** Every
  read of an installed adapter asks `consents` for the lookup under the record's
  current barrier, and a refusal is `read_refused:account_not_consented` — unknown
  (`unknown_do_not_resubmit`), and nothing is submitted. After a removal and
  reinstall the earlier permission does not carry: the merchant permits again, and
  the next read verifies the payment. After an update the barrier has not moved and
  the permission stands.
- **The lookup is the running release's.** The merchant reviewed and installed
  it. A release whose lookup cannot say when or for how much a payment settled
  serves no write at all (`write_read_cannot_close`), so no adapter is registered
  for it: the read-back answers unknown (`adapter_missing`) with no provider call,
  and the receipt stays unverified. A provider that says settled without that
  evidence is answered `settled_without_evidence`, to the same end.
- **Nothing is submitted.** No grant is read, none is consumed, and the plan
  still cannot run: the leg port's check is untouched.

**A lost reply is the exception.** Recovering a reference no one recorded stays
bound to the release and installation that sent the write: only that transport
can name the object its own key produced. Under a later release or installation
the recovery answers `read_refused:plan_changed`, and the payment stays unknown.

**Not decided here:** the account's permission for a write — decided below, under
the registration loop.

## P8.3 · A write through an installed release

`createPayswapInstalledWriteAdapter` in `installedWriteAdapter.ts` turns one
running release into the `PayswapProviderAdapter` the registry holds for it. It
answers with the adapter, or with why there is none to register: the release is
not running, or it has no write this host serves.

**Served only as a plan can carry it.** The adapter declares the writes that the
shared law, `describePayswapInstalledWrite`, serves and that this host has a
transport for, and nothing else. A write whose inputs the plan cannot carry, a
write with no lookup behind it, a write whose lookup cannot close a leg and a
write with no transport are not declared, so no plan is approved for them. A
release with no write assembles none.

**Resolved and compiled again on every call.** Each `submit` and each `readBack`
reads the record, verifies the release again and compiles it again before
anything else, and refuses a plan approved under any other release. `submit`
also refuses, as `installation_changed`, a plan approved under another
installation and an adapter object the installation changed under: the plan's
`consentBarrier`, absent for the installation never removed, must equal the
record's, and so must the one the adapter was assembled with. The adapter
carries that barrier once one has happened, so the planner can bind a plan to
this installation. `readBack` asks nothing of the installation: a collection
dispatched under an earlier one is still read back, once the account permits
again. Nothing is
kept between calls; the assembly's own compile decides only what is declared.

**The plan is the only source of a write's inputs.** The material inputs are
bound from the approved plan — the amount through the one conversion,
`payswapToMinorUnits`, and the currency as the plan names it. Nothing else of the
plan reaches the transport: not the payer, the route, the beneficiary or the
approval. A hosted checkout is captured by the provider on the customer's own
authorization, so a plan that asks the host to capture is refused
`capture_method_unsupported`.

**The policy is asked at use.** A sandbox release runs a sandbox plan against a
test account only. An amount over the policy's `maxAmountMinor` is refused
`amount_over_release_limit`; after an update the limit is the new release's.
Expiry is the record's answer: `resolve` verifies the policy's time on every
call.

**Three decisions, asked separately, before anything is sent.** The account the
plan names must be connected to this provider and in test mode. It must have
permitted this write for this exact release. And it must have permitted the
lookup, because a write that cannot be read back must not start. The release is
asked again once they are answered: changed while still active is
`extension_changed`, and anything else is `release_not_running`. Every refusal
is a `failed` outcome with a code from the closed set
`PAYSWAP_INSTALLED_WRITE_FAILURE_CODES`, and is given before the transport is
reached.

**After sending, nothing is a failure.** A transport that throws is `unknown`.
An answer that fails the release's field limits — no reference, a status outside
the vocabulary, a checkout URL that is not HTTPS — is `unknown`, because the
request was sent and the provider may have created the collection; what it said
beyond the request is dropped. The one failure after sending is the transport's
own `refused`: its word that the provider refused the request and created
nothing. The submitted outcome carries the reference as a collection object and
the provider's status. Only the two host-bound sandbox destinations may provide a checkout
action. Validate the exact URL from the creation response against the provider,
sandbox and approved key. The leg port delivers it privately after recording
dispatch, once. Missing, substituted or untrusted URLs never become actions.
Never reconstruct a URL on recovery or send it to the model.

**Sandbox owner and receipts.** Settings selects a test credential connection
for each real sandbox installation. Save its opaque sourceConnectionId in
the existing non-secret connection record. Only the matching connected test
source may verify, submit, read, recover or authorize a refund. Missing bindings
require reconnection. Never follow a replacement credential.

**Verify the sandbox merchant.** On connect, bind the installed connection to
the merchant returned by the selected source. PayPal reports account_id and
balance currencies at GET /v1/reporting/balances. A token or app ID alone
cannot identify that merchant. Paystack reports the business integration in
GET /balance/ledger. Require one consistent test integration across the returned
rows, and obtain currencies from GET /balance. With no history, explain that
test ledger evidence is needed. Never derive a country from a product region.
Keep only the provider identifier in the private connection record. The field
is host-owned and absent from the request and public connection projection.
Verify again on eligibility, account refresh and before each payment operation
using the selected source. An absent or changed identity, missing evidence,
withdrawn access or unsupported write currency prevents the payment action.
A PayPal order must name the verified merchant before capture or settlement.
Balance, ledger and token bodies do not reach the model or the approval card.

An approved PayPal order needs separate capture. Confirm settlement against the
matching capture and amount, keeping uncertain evidence open. Before each
refund use current provider totals including pending holds. Missing, stale or
inconsistent evidence cannot authorize a new refund. Test two-account selection,
revocation, pending captures, replay, restart and partial refunds.

**Read back through the release's own read.** `readBack` uses the reader's
`lookup`, so the same three decisions are asked and only the requested fields
return. The reference must be a collection, the operation's own object. The
account is the one the host resolves for the plan's idempotency key through
`resolveAccount`; without one nothing is read. The lookup's status becomes the
read-back outcome, and a `settled` answer without its settlement time, amount or
currency is `unknown`, never `settled`. A refusal from the read is `unknown` with
its code in the note, and never a status: a paused release, an account that
withdrew its permission and a transport that did not answer all leave the leg
open; none says the payment failed.

**The registration loop, and the permission before planning** (decided 29
December 2026). Three questions were left open above: how the desktop host hands
the running reader to a leg port, what keeps the registry in step with the active
set, and how the account's permission for a write is asked before a plan is
approved. They are answered in the desktop write face, by one function and one
question asked twice.

*The loop.* `registerPayswapInstalledWriteAdapters` in
`installedWriteRegistration.ts` runs each time the write face builds its registry
— at planning, again at dispatch and again before a read back — over the host's
installed write path: the record's `activeReleases`, the catalogue's bindings, the
write transports, the account half and the reader's lookup. For every active
release it asks `createPayswapInstalledWriteAdapter` and registers what answers
`adapter`; what answers `none` or `not-running` registers nothing. So installation
and removal decide which adapter runs at the next question, exactly as they do for
a read: nothing is subscribed, cached or kept between calls, and a release paused,
updated, revoked or removed between two builds is absent from the second. The
host binds `resolveAccount` to its own plan store, as a built-in's adapter is
bound. A host that supplies no write transports registers none, so the
distributable build, which supplies none, registers none.

*The reader handed to the port.* The write face builds every leg port with
`createPayswapReleaseRunningReader(durableState.installedReleases)`. A host that
assembles no answer has refused; the production host assembles it always, and the
built-in providers are never asked.

*The permission before planning.* `askPermission(operation, connectionId)` on the
assembled adapter is the same three decisions `submit` asks — the release running
and serving the write, the account connected and in test mode, the account having
permitted the write and the lookup — asked by the same code, before anything is
planned. The write face asks it first, for a namespaced provider, and a refusal is
the outcome: `release_not_running`, `operation_not_served`, `account_not_connected`,
`account_ambiguous`, `account_mode_mismatch`, `account_not_consented` or
`transport_unavailable`, each with zero provider calls and nothing planned. A
paused release therefore answers `release_not_running` where an empty registry
would have said `adapter_missing`. The permission is asked twice, before planning
and again before sending; the second ask is not redundant, because the account may
withdraw its permission between them. Eligibility is not authorization: a
permitted write still passes the planning gate, the grant and the approval. The
host asks it through `askPayswapInstalledWritePermission`, which resolves the one
provider's release again and, given the amount, also answers the limit (below).

**The capability record of an installed adapter's account** (decided 29 December
2026, product owner). The intent compiler, the direct decision and the connection
facts each need a sender capability record before the write face is reached. For a
built-in the production resolver derives it from the account's overview read and
the provider's write-capability evidence. An installed adapter's account has no
overview read and keeps no secret, so neither half answered, and a request for a
namespaced provider stopped at compilation with `intent_sender_evidence_unavailable`.

For a namespaced provider's connection the runtime answers `writeCapabilityEvidence`
from the installed write path alone, through `readPayswapInstalledAccountWriteEvidence`
in `installedEligibility.ts`. Every fact is the host's or the provider's, and none is
a declaration:

- the connection is connected and in test mode — a sandbox release runs against a
  test account only;
- the release is running and compiles against the catalogue;
- **the provider is asked again.** The service's `verify` must answer `verified` with
  the account's id and what it confirms the account supports: its currencies
  (ISO 4217), its country, and a limit in minor units. The identity is the one the
  provider names, never a guess, and a manifest, a definition or a merchant prompt
  can supply none of this. A service that confirms no currency confirms no write;
- the write is served on this host — compiled and with a transport;
- the account has permitted that operation for this exact release and installation.

Each served write is one evidence entry: `enabled` only where the account permitted
it, otherwise `restricted` with that reason. Its currencies are what the provider
confirmed intersected with the host's verified ISO-4217 table. The credential class
is `unknown`: an installed adapter has no credential, and its operation-level
authority is the account's own decision, carried per entry. The resolver then derives
the record with the same pure derivation a built-in's record passes through; no
vocabulary grows. Anything missing, changed or refused at any step — the account
gone, the release updated or paused, the provider silent or refusing, no currency
confirmed — leaves no evidence, hence no record, hence no card and no write.

**Limits.** The smaller of the policy's `maxAmountMinor` and the limit the provider
confirmed is asked before a card is issued and again before anything is planned —
the permission question carries the amount and answers `amount_over_release_limit` —
and the adapter asks a third time at dispatch. The record carries currencies and
purpose because it can express them; the limit is a money question and is asked
where the amount is known.

**The binding an approval carries.** The same path answers what a card must name:
`readPayswapInstalledApprovalBinding` in `installedWriteRegistration.ts` resolves
the provider and answers the release the record holds and its barrier, or null
when the release is not running. It is asked once, after the permission and
before the card; it decides nothing and sends nothing. What the write routes do
with it — refuse a grant that names another release, or the same release under
another installation — is decided in the shared and desktop contracts, under
"The release a write is approved under".

**Not decided here:** the payer contact of a hosted collection; a real transport
for `hosted-collection-v1`.

PaySwap P2.2 的账户服务模块（deliverable 06 §2.2「PSP account & credential
management」；deliverable 05 §5 认证面的 host-service 半）。法则（schema/模板/
投影/authSpec/typed refusal）住 `@zcode/shared/payswap` 的 `account-connection.ts`
—— 本模块只做编排：凭据端口 + 连接记录 store + 时间/随机性注入。

不变量（违反即实现缺陷）：

- **单一写者**：连接记录与 PSP 秘密的写路径只经
  `createPayswapAccountService`（doc 06 §2.2）。UI 投影读、adapter 进程内读 ——
  都不是写者。
- **秘密只落 ICredentialService**：`payswap:psp:<providerId>:<connectionId>:
  <secretKind>` 键，Gate E2 键级政策（safeStorage 键 / `ZCODE_CREDENTIAL_SECRET`
  / 否则 fail-closed typed 拒绝）在 credentialService 侧执行；本模块永不缓存、
  永不日志、永不投影秘密。
- **拒绝先于记录**（connect）：凭据 store 拒绝 → 零落盘（连接记录也不写）；
  记录写失败 → 尽力删除已存秘密（不留孤儿 PSP 密文）后原错误上抛。
- **先标 revoked 再删秘密**（revoke）：任何中间态绝不留下失真的 connected；
  幂等重撤销补清残留秘密。Stripe 是 delete-local-only（doc 04）；provider 侧
  deauthorize（`delete-and-provider-deauthorize`）随该 provider 的证据落地。
- **投影面**：对 UI/模型的返回只有五字段状态投影（shared schema）—— 秘密在
  类型面上不可达。
- **格式检查是防御性的**：formatCheck 通过 ≠ 凭据有效；最终权威是 provider
  read-back（refreshEvidence，下一条）。
- **refreshEvidence（provider read-back，slice 2）**：注入的读回端口
  （`PayswapAccountReadBackPort`，host 进程内）三值结局驱动状态机 ——
  `verified`（`expired`→`connected` 恢复行；`connected` 保持）/ `auth-failed`
  （`connected`→`expired` —— 唯一的 expiry 证据是 provider 的拒绝，
  doc 05 §5「A revoked connection can never keep a stale connected status」
  的 expired 对偶）/ `unavailable`（typed `read_back_unavailable` 拒绝，状态
  不变 —— unknown ≠ expired，doc 05 §6.4 读回权威纪律）。revoked 终态：不触
  端口、不读秘密，直回投影。**状态变更才写记录**（无变更不写 —— 记录无
  churn，与单一写者纪律一致）；秘密读取走凭据端口 `load`（Gate E2 fail-closed
  拒绝映射 typed refusal，code 逐字复用）；秘密缺失（记录 connected 而键不在）
  = 本地不一致行 —— typed 拒绝、状态不变（无 provider 证据不翻状态；操作员
  revoke 或重连处置）。端口缺席 = fail-closed typed 拒绝（无 adapter 即无
  读回，不猜）。原始 read-back 证据落账（ledger seq、能力记录引用）随 P2
  能力注册表切片，本切片只落状态迁移。

连接记录 store（`accounts/connectionRecordStore.ts`）：非秘密 JSON store（app
配置目录 `payswap-connections.json`，0600 原子写 + 跨进程文件锁）；
corrupt-refuse-overwrite（typed `PAYSWAP_CONNECTIONS_STORE_CORRUPT`，绝不自动
覆盖）；IO 全注入。

真实 Stripe 读回 adapter（`providers/stripe/readBackAccount.ts`，slice 3，doc 06
§2.9 provider 运行时的 Stripe 落地）：

- **端口实现**：`createStripeAccountReadBackPort(deps)` 返回 shared 法则的
  `PayswapAccountReadBackPort`。HTTP Bearer 验证 `GET https://api.stripe.com/v1/account`
  （doc 04 §1.1：test/live 同端点、模式由键前缀区分 —— 模式不切端
  点，不发明）。
- **结局映射（doc 05 §6.4 unknown 纪律）**：200 + 非空 `id` →
  `verified{providerAccountId}`；**401 是唯一的 auth-failed 证据**（provider 拒绝
  凭据）；其余一切（非 200/非 401、非 JSON、缺 id、传输异常、超时）→
  `unavailable`（unknown ≠ expired，读回失败永不假装成功也永不假装 auth 失败）。
- **装配防线（先于任何网络触达）**：`providerId ≠ "stripe"` 或
  `secretKind ≠ "api-key"` = 装配错误 → 抛出（accountService 映射为
  `read_back_unavailable` typed 拒绝，状态不变）；秘密前缀推导的模式与记录
  `mode` 不一致 = 本地不一致 → `unavailable`（不触网 —— 无 provider 证据不翻
  状态）。
- **零秘密外泄**：秘密只入 `Authorization` 头；任何 detail/message 永不携带
  秘密材料；adapter 不日志、不持久化。
- **IO 全注入**：transport 经 `ApiClient`（`@zcode/shared` 既有抽象，
  `timeoutMs` 随 init 传递 —— 执行归实现，与 NodeApiClient 同一契约）；缺省
  = `globalThis.fetch` + AbortController 超时执行（缺省 10 s，可注入）。

P2.2 后续切片已全部落地（slice 5-9；ADR-P2-2 定案 —— 法则与模块先行、入口
接线随活的窗口证明）：

- additive RPC channel（连接 UI 的 renderer→main 面，slice 7）与连接 UI
  （slice 8）已落地；`ZCODE_PAYSWAP_PSP_KEY` 的交付按 ADR-P2-2 Decision 2
  收窄为 desktop main 内账户运行时的**进程内 env 视图**（不再
  hostProcessLocalEnv 跨进程注入 —— host 永不接触 PSP 秘密材料）；
- desktop main 入口接线（app-ready 预热 + 桥入口 spawn 端口转移，slice 8/9）
  与连接流的 desktop Browser E2E 臂（payswap-connection-ui.test.ts）已落地。

**ADR-P2-1 只读数据面（slice 4）**：

- **Stripe 数据 adapter**（`providers/stripe/readAccountData.ts`，
  `PayswapAccountDataReadPort` 实现）：四闭集类别 → `GET /v1/balance`、
  `GET /v1/charges?limit=10`、`GET /v1/customers?limit=10`、
  `GET /v1/disputes?limit=10`（全部 GET —— no-write 的 wire 证明；Bearer；
  固定近因窗口；事实清单 `docs/payswap/provider-facts/stripe-readonly-endpoints.md`）。
  结局映射：200 → strict redacted 解析（白名单拷贝 —— PII 永不进数据面）；401 →
  `auth-failed`；403 → `refused{insufficient_permission}`；其余 → `unavailable`。
  装配防线（providerId/secretKind/类别路由错配 → 抛出；前缀模式与记录 mode 不一致
  → 不触网 unavailable）与读回半同款。
- **能力证据捕获**（`readBackAccount.ts` 扩展）：/v1/account 200 时从
  `capabilities` + `requirements` 捕获 `PayswapAccountCapabilityEvidence`（排序、
  计数摘要、disabledReason）；全有或全无 —— 任一半畸形 → verified 不携带证据
  （认证语义不变；概览 detail 面对缺席证据 fail-closed 拒绝）。
- **`getOverviewData` 编排半**（`accountService.ts`）：验证读先于数据读（复用
  refreshEvidence 同一状态机：401 翻 expired 持久化后答 `expired`、verified 翻回
  connected；状态变更才写）；**能力面答案在场才读四类别**（全部现读、固定顺序）：
  读回证据 `evidence` 照原样入 detail；adapter 显式声明的 `capabilityGap` 以
  `capabilityRefusal` 入 detail（shared CONTRACT「P3 provider 缺席面」）；二者皆
  缺席 → detail fail-closed 拒绝（不变）；类别 403 → 该类别 typed 拒绝、其余照读；
  数据端口缺席 → 四类别诚实 `unavailable`；revoked/unknown 终态零端口触达。
- **broker detail 面**（`bootstrap payswap-broker/dispatch.ts`）：新注入面
  `accountDetailReader`（与 `accountOverviewReader` 同门）—— `connectionId`
  收窄且三码法则已过时被咨询；typed detail 联合原样入
  `PayswapAccountOverviewData.account`；抛错 → `internal_error`（§6.3）。

**P3 读回 adapter 的缺席面声明**（shared CONTRACT「P3 provider 缺席面」的实现半；
每个缺口都是 adapter 对已钉住官方事实的显式声明）：

- **Paystack**（`providers/paystack/readBackAccount.ts`）：`/balance` 200 + 官方封套
  = provider 认证了凭据 → `verified`，携 `providerAccountId: null` + `identityGap`
  （官方无 merchant/business self-identity 端点，pin 在案）+ `capabilityGap`（官方
  无能力读回面）。原「身份缺口 = `unavailable`」映射作废：读回并未失败，再拒绝会
  把四类别对话读永久挡在门外。401 仍是唯一的 auth-failed 证据；其余结局不变。
- **PayPal**（`providers/paypal/readBackAccount.ts`）：token 交换 200 + `app_id` →
  `verified{providerAccountId: app_id}` + `capabilityGap`（token `scope` → PaySwap
  操作能力的映射没有官方事实源，不编码）。直连与托管（custodian token 代理）两路
  共用同一映射函数 —— 缺口声明不会在两路之间漂移。
- **Stripe**：不变 —— 既不声明 `identityGap` 也不声明 `capabilityGap`；
  `verified` 不带 `evidence` 时概览 detail 面照旧 fail-closed 拒绝。

**P2.2 slice 5 —— 生产装配半（模块级）**：

- **账户运行时**（`runtime.ts`，`createPayswapAccountRuntime`）：单一
  `PayswapAccountService` 实例 + broker 的两个绑定 reader 面
  （`accountOverviewReader` = listConnections、`accountDetailReader` =
  getOverviewData —— 同一实例，无第二个写者）；凭据通道经 env 交付
  （`ZCODE_PAYSWAP_PSP_KEY` 的 services-reader 契约；env 缺席 → 装配照常、
  拒绝在操作面）；真实 Stripe 双 adapter（读回 + 数据）接进服务；IO 全注入。
- **desktop 键预热**（desktop-payswap `accountWarmup.ts`，
  `warmupPayswapPspRuntimeEnv`）：app-ready 现读键 store → `buildPayswapPspHostEnv`
  组装恰 `ZCODE_PAYSWAP_PSP_KEY`（desktop main 内账户运行时的进程内 env 视图
  —— ADR-P2-2 Decision 2）；fail-safe（不可用/后端不在认可闭集/解包失败 →
  空集 + 上报，永不阻断启动）；每次现读（safeStorage 恢复后免重启）。
- **协调器透传**（bootstrap `spawn-wiring.ts`）：`accountOverviewReader`/
  `accountDetailReader` 经协调器选项透传到 broker boot 选项（生产装配的接缝）。
- **放置决策已定案**（ADR-P2-2，Option A）：账户运行时住 desktop main，
  broker 的 reader 面是类型化跨进程桥（host 进程永不接触 PSP 秘密材料）；
  additive RPC channel（连接 UI 的 renderer 面）住 main —— 已随 slice 6-9 落地。

**P3 协议宿主边界**（`protocols/`；addendum §10 + doc 12 §6；shared CONTRACT
「P3 协议适配器边界」的宿主半 —— 消息面法则住 shared，本模块是其**唯一生产
调用面**）：

- **一个宿主、一个实例**（`protocolRuntime.ts`）：生产装配只经
  `createPayswapProtocolRuntime` —— 证据权威、challenge 注册表、三个已落地
  消息面（登记表 `createPayswapProtocolMessageFaces`）与协议宿主成套创建。
  返回面只有 `protocolHost`：证据签发能力（`issue`）留在闭包内。desktop main
  经既有的受监督账户运行时持有它（一个 PaySwap 运行时，不另起第二个）。
- **适配器只是不受信消息解释器**（`host.ts` 法则 1）：只有协议宿主调用
  `translateInbound` / `emitReceipt`；每个协议恰一个适配器（重复 = 装配抛错）。
  适配器不持有 challenge 注册表、证据权威或 provider 凭据。
- **宿主时钟是唯一时间源**（`host.ts` 法则 3）：进站调用不接收时间参数；
  过期裁决不可能被调用方供时影响。缺省系统时钟，测试注入。
- **challenge 关联与单次消费在宿主裁决**（`challengeRegistry.ts`）：
  - 注册表生命周期 = 宿主金融服务的进程生命周期（addendum §3.5(7) 同款：
    dedupe scope 是实例，不是连接）。适配器/agent 重连、账户运行时因钥匙串
    事件重建，都**不**重建它；宿主进程重启 = 一切旧 challenge 答 unknown
    （fail-closed）。全内存、无 IO —— 不是账本，不记录资金事实。
  - **MPP**：`issueMppChallenge` 要求 wire challenge 过 pinned schema、携 RFC
    3339 `expires` 且签发时刻未过期（宿主策略）、id 在存活期内唯一。凭据回显
    经适配器后给出 `mpp-challenge-echo`；宿主把回显按规范绑定字段投影
    （id/realm/method/intent/request/expires/digest/opaque/header；
    `description` 与未知参数不入绑定）重算 canonical 摘要，与签发记录逐字
    比对。裁决次序：unknown → method/intent 错配 → 绑定错配 → consumed →
    expired → 消费（「已消费」先于「已过期」：重放事实不被过期掩盖；过期不
    消费记录）。
  - **x402**（wire 上没有 challenge id —— 两个身份分开）：`issueX402Payment-
    Required` 把 402 的每个 accepts 条目按 canonical 摘要**广告**（幂等：重发
    刷新有效期；有效期 = 广告时刻 + 该条目 `maxTimeoutSeconds` —— **宿主
    策略**，spec 对 stale-402 服务端行为沉默），条目必须落在 supported subset
    内（宿主不得广告自己无法承兑的 requirements）。进站付款载荷：选中的
    requirements 必须命中一条在有效期内的已广告记录（否则 unknown / expired），
    且付款授权身份（network + from + nonce —— **不含签名字节**，ECDSA 可延展）
    恰好消费一次（否则 consumed）；消费记录保留至该授权的 `validBefore` 或
    保留上限（`PAYSWAP_X402_CONSUMED_CREDENTIAL_RETENTION_MAX`）。同一
    requirements 的第二笔合法付款不是重放。
  - **原子 check-and-set**：检查与置位之间没有 await —— 并发重复提交恰有一个
    成功。清理按规模阈值摊还（`maybeSweep`），长期运行不退化成每次 O(n)。
  - **AP2**：mandate / receipt 不是宿主签发的 challenge —— 进站只是不可信
    提案，不产生宿主状态；本宿主不假装拥有其单次使用语义。
- **消费 ≠ 认证**（`host.ts` 法则 4）：消费成功的结局是 `challenge-consumed`
  且 `credential: "unverified"`。P3 不做密码学验签（shared CONTRACT「签名
  姿态」）—— 履行前必须经网络 / facilitator 验证；结局里没有任何
  verified / authenticated / settled 位可被下游读取。
- **收据只从宿主证据权威签发过的证据发出**（`host.ts` 法则 5 +
  `evidenceAuthority.ts`）：调用方只能给 `evidenceRef`，宿主按引用取回本宿主
  签发的记录再交给适配器；伪造引用 → `protocol_receipt_unavailable`，跨协议
  复用 → `protocol_evidence_untrusted`（evidence-gate）。不可伪造性 = 进程内
  能力（对象身份即签发记录：克隆 / 序列化往返 / 另一权威实例的对象都不在册）
  —— 与 P1 grant ledger 的配对 minter 同一纪律；`issue` 只接受收据门会接受
  的形状（签发即合形）。
- **P3 的生产姿态：发不出任何收据**。P3 没有结算事实的签发者（P7 的执行/
  对账权威才接管 `issue`）—— 生产宿主对任何协议、任何证据引用都 typed 拒绝。
  这是设计结论，不是缺陷：API acceptance ≠ settlement。
- **不是第二个账本**：本目录不持久化、不写任何账本；challenge 注册表是有界的
  传输/重放状态（doc 12 §6「Protocol transport state may be bounded adapter
  state；financial facts remain in the one PaySwap ledger」）。

P5 wave A2 落地（intent 运行时，shared CONTRACT「P5 wave A」的 runtime 半 ——
`intent/intentRuntime.ts` 的 `createPayswapIntentRuntime`：compile_intent /
check_intent_eligibility 的生产编排半）。法则（normative；违反即实现缺陷）：

- **principal 永远 host 解析（D4）**：`resolvePrincipal(sessionId)` 是唯一
  principalId 来源（模型陈述永不是 principal）。compile 侧解析不出 = 宿主装配
  错误 → 抛出（桥映射 reader_error，绝不伪装业务拒绝）；check 侧解析不出 /
  未知 intentId / 跨 scope 同答 `intent_unknown`（absence is not disclosure ——
  不区分「不存在」「不在本 scope」「会话不可解析」，不泄露存在性）。
- **scope 法则**：scope = (principalId, workspaceKey)；compile 产物按 intentId
  索引 scope，跨 scope 访问 = 意图未知。注册表进程本地、immutable、无账本语义
  （P7 才有 persistence —— P4 法则不变；desktop main 单写者 —— D3，broker
  进程不持有注册表状态）。
- **no-secrets 投影**：wire 面只答 shared `PayswapIntentCompiledSummary` + 派生
  eligibilityQuery；purpose 只投影闭集 code（freeText 不出宿主）；rail 投影 =
  class[:detail]（blockchain 保留 canonical detail）；sender = `{providerId,
  connectionId}`；principalId、sender capabilityRevision、registry revision
  永不上 wire。
- **compile → declare 一次完成**：编译产物先过 intentRegistry.declare
  （immutable / re-declaration 拒绝 / stale createdAt 拒绝 —— 法则全文）再入
  scope 索引；重复 intentId（host 铸造缺陷）→ 抛出 = 装配错误，不吞、不降级。
- **check 时刻新鲜证据**：check 用 `resolveSenderCapability(query.connectionId)`
  现取最新能力记录（不是编译时刻快照）再过引擎新鲜度法则（stalenessMs 注入；
  缺省 24h 引擎法则）。record 缺席 = `eligibility_evidence_unavailable`
  （引擎业务答，不是 intent_unknown）—— unknown ≠ ineligible 法则原样生效。
- **IO 全注入**：now / idMinter / 三 resolvers 全部注入（compile 侧缺 id 铸造
  缺省 = 无 —— 编译器「无 host id 就不产 intent」法则）；本模块无时钟、无随机、
  无凭据、无 IO —— 确定性可测。registry 可注入（缺省 createPayswapIntentRegistry）。
- **桌面装配（A2 接线半）**：desktop main 的 accountRuntimeWiring 在
  intentResolvers 在位时恰装配一次意图运行时并接线桥双缝；resolvers 缺席 = 桥的
  诚实 reader_error（配置事实）。真实证据源（能力注册表 / verified-recipient
  证据的读取半）随连接流切片落地；本切片只装配接线半与运行时法则。


P8 wave A2（workspace/ 组合面的生产消费）：createPayswapWorkspaceOverview（wave A 法则
原样）自此由 desktop main 的受监督账户运行时经 reader 桥 face 消费（法则住 shared
CONTRACT「P8 wave A2」与 desktop-payswap CONTRACT 法则 8 —— scope 门与逐调用现绑定
在那两面；本组合面自身不变，零重整形）。
P8 hotfix（protocols/ 一次性准入消费，2026-12-04）：verification registry 增 `consume`（check-and-set + 确定性 admissionId；法则全文住 shared CONTRACT「P8 hotfix —— 一次性准入消费」）；verifyInboundGate 的 admission 在映射裁决后消费 —— 消费先于 admitted 返回；registry 仍是纯内存、进程生命周期内有效（P8-D 账本迁移时转投影）。

P8 hotfix（authorization/ 参与方装配面，2026-12-04；Finding E）：assemblePayswapParticipantGrantMint 必带 capabilityEvidence（参与方自己的 verifiedCapability 快照；新拒绝码 grant_assembly_capability_evidence_required）；tuple source/recipient 引用改用 shared 内部伪标识词表（payswap-internal:participant:…，永不 participant:/ev- 冒充词表）；mint 增 participantCapabilityEvidence 绑定（additive）。journey 发行门从注册表读取半现取证据，缺席同码拒绝。

P8 wave D2（execution/ 证据强制与恢复态，2026-12-05）：法则全文住 shared CONTRACT「P8 wave D2」；saga 构造必带证据账本（缺席抛错，类型 + 运行时双重），authorization-consumed / leg-submitted / leg-outcome 三处 append 结果逐次检查；提交前失败零 provider 触达、结局后失败保留 provider 事实但绝不 executed，两者皆为全面停止 + evidenceFailure + recoveryRequired；durable 执行账本适配器（durableStateEvidenceLedger.ts）读面验链，篡改 → 对账 typed 拒绝 evidence_chain_tampered、零 read-back 端口调用。

P8 wave D3（durableStateProduction.ts 生产装配，2026-12-06）：法则全文住 shared CONTRACT「P8 wave D3」；`createPayswapDurableStateProduction({ dataRoot })` 是生产 saga/对账的唯一构造路径 —— store 打开于固定路径 `<dataRoot>/payswap/payswap-state.sqlite`，evidence 恒为 durable 适配器，`createExecutionSaga` 面只收 authority/ledger/port、对账面只收 readBack/now；桌面受监督运行时拥有恰一装配并以 `getZCodeDataRootDir()` 惰性解析 dataRoot，退出 close；重启存活、读面验链失败 typed 拒绝、零 read-back 端口调用。

P8 wave E（protocols/ admission durable 消费 + durableState admission 账，2026-12-06）：法则全文住 shared CONTRACT「P8 wave E」；admission 门以稳定重放身份（消息级 SHA-256，跨进程/重启/新 ref 可复现）经 store `consumeAdmission` 在 `payswap_admission` 表恰一消费 —— bindingJson 折入 admissionContext，exact 重试（逐字同绑定）拿回同一 admissionId，实质差异 typed `inbound_evidence_replayed`；对象身份/新鲜度/草稿矛盾裁决先于 durable 消费且永不放松（被拒准入零行）；durable 端口在场 = 唯一消费权威（不再调用进程内 consume）；`declareIntent` 可选 `admissionId` 同事务绑定 intent_id（admission_unknown / admission_already_bound fail-closed），`lookupIntentByAdmission({ admissionId })` 重启解析原始意图；`createPayswapProtocolHost` / `createPayswapProtocolRuntime` options `durableAdmissionConsumption` 透传。

P8 wave F（durableState intent 投影 + journey durable 半，2026-12-06）：法则全文住 shared CONTRACT「P8 wave F」；`payswap_intent_projection`（INSERT-only）承载完整编译意图 + eligibilityQuery + scope + provenance 的规范 JSON 投影；`declareIntent` 可选 projection 域与意图行/绑定行同事务检写（intent_projection_invalid fail-closed 零行），`listIntentProjections({ workspaceId })` 按 workspace 等值读全、任一行 JSON 解析失败 → `projection_unreadable` 全读拒绝；`createPayswapMultiPrincipalJourney` 可选 `durableIntents` 端口在场 = 聚合与发行只读 durable 投盛行（进程内 declared[] 索引停用 —— 单一持久权威）、构造经 runtime `seedEntries` 从持久投影播种（重启存活）、journey declareIntent 可选第三参 `lineage.admissionId` 同事务绑定（journey_admission_unknown / journey_admission_already_bound）；factsDigest = obligationRefOf 同源派生；V7 过滤（同主体忽略 / 非 send 忽略 / 逐 intentId 去重）换源不换法。

P8 wave G（durableState recipient/beneficiary registry 持久化，2026-12-06）：法则全文住 shared CONTRACT「P8 wave G」；迁移 `0004_payswap_recipient_registry` 三 INSERT-only 表（`payswap_recipient` 物主声明修订 / `payswap_recipient_verification` 独立验证证据 / `payswap_recipient_revocation` 撤销墓碑）；store 五方法 `declareRecipient` / `verifyRecipient` / `revokeRecipient` / `listRecipientRevisions` / `resolveRecipientRecord`（handle 恰十四方法 —— D 电池结构断言更新）；验证恰钉当前修订 —— material 修订即旧验证失效（§6 授权失效），撤销终局压倒一切；provider 客户号单独永不成为 verified 证据（acceptance 集唯一载体）；保留令牌 `participant-compensation-bridge` → `recipient_pseudo_ref_refused`（PR #148 原样）；声明与验证结构分离（物主声明单独永不成 verified 记录）；desktop 接线替换与 Settings → recipients 用户界面 = wave I panel 切片。

P8 wave H（durableState protected-data 生命周期，2026-12-07）：法则全文住 shared CONTRACT「P8 wave H」；迁移 `0005_payswap_protected_data` 两 INSERT-only 表（`payswap_protected_data_state` 门状态迁移审计 / `payswap_protected_data_disclosure` 首次披露标记 + 审计）；store 四方法 `recordProtectedDataDisclosure` / `recordProtectedDataTransition` / `resolveProtectedDataState` / `listProtectedDataAudit`（handle 恰十八方法 —— D 电池结构断言更新）；门裁决 = state 纯派生（never-opted-in → `protected_data_never_opted_in` / opted-in → allowed / opted-out → `protected_data_opted_out` / revoked → `protected_data_revoked`，永不产 IO）；每 (workspace, principal) 首披露行 = §2.3 has-ever-received-protected-data 标记；最新迁移制胜（语义权威在 host —— 连接状态/凭据权威仍在账户服务）；granted-then-revoked 审计链；重启存活；秘密与未脱敏载荷永不入表；门在生产读缝的接线与已渲染表面失效 = wave I panel 切片。

P8 wave I-a（durableState 统一资金移动控制面投影，2026-12-07）：法则全文住 shared CONTRACT「P8 wave I-a」；store 第十九方法 `assembleControlSurface`（durableStateControlSurface.ts 组装，handle 恰十九方法 —— D/G/H 电池结构断言同步更新）：handoff §8 十一态闭集显示词汇（I-a 同日更正 + `consent-refused` 否决态）的单遍首中投影（reconciliation → read-back → submitted → consent-refused 否决层 → execution-not-provisioned → offer-outstanding → consent-outstanding → authorized（recipient 权威门控 —— recipient 缺席/未验证/已撤销/不可读时 grant 永不 authorized）→ evidence-backed → candidate-route 地板），basis 九域机器可读（更正 + consentRefused / recipientRefusalCode 原词）；fail-closed 自身输入先于门，门 = 组装必经第一步 resolveProtectedDataState（access ≠ allowed 原词整体拒绝零 item —— §7 生产读缝服务半）；recipient 验证恒经 resolveRecipientRecord 当席解析（refused = 非证据支撑，逐 candidate 权威）；纯读面零写入，无时钟（generatedAt = now 逐字），重启存活，workspace 等值贯穿；反伪造法则：route 居首而 grant 缺席永不显示 authorized；I-a 更正（handoff §2 强制）：refused consent 否决态、authorized 的 recipient 权威门控、拒绝原因 basis 机器可读、拒绝不可被非执行证据静默复活（法则全文以 shared CONTRACT 更正后块为准）；MCP 工具契约版本化与面板渲染 / current-view controller = wave I-b panel 切片。

P8 wave I-b（控制面版本化闭契约读操作：八跳生产接线，2026-12-07）：法则全文住 shared CONTRACT「P8 wave I-b」；闭集常量单一事实源迁入 shared `control-surface.ts`（services 反向 import re-export）；新组装面 `controlSurfaceAssembly.ts`（host 权威供图义务落码：consent 必供、grant.valid 恒由 P7 ledger 绑定推导、recipient 恒 resolveRecipientRecord 当席、execution/reconciliation 恒权威读回）；生产装配增专用 face；desktop accountRuntimeWiring 增桥 face（scope 门先于门序）；I-a 投影语义零改动；MCP 工具 `payswap_get_control_surface` + broker 第七 op `get_control_surface`（闭集 v2）+ 桥 op/时限常量（60 s）；wire 拒绝闭集 = 三码门 + `control_surface_scope_overflow`（溢出永不静默截断）；wire 永不携带 principalId/grant 元组/凭据；面板 = workspace 面板扩展（不新增表面），current-view controller 增第二视图 + 失效通道。

### Merchant receipt history across tasks

An optional receiptOwner on a collection is host-generated local metadata from the approved tuple. It participates in the plan fingerprint. Never project it into provider fields or permit it as a tool argument. Preserve pre-existing bytes. A merchant reference labels a collection across providers. History reads consult recorded outcomes and local account state only. Pending, unknown and contradictory outcomes remain visible for follow-up.

### Compared self-collections

A host may supply scoped, expiring quotes for a sandbox self-collection. The intent runtime owns the choice. Resolve each account's capabilities and evaluate the candidates with P5. Only the most economical feasible quote on the nominated installed connection can reach a card. Pin the first winning terms per intent, recheck on authorization and submission and keep the original leg identity on repeat. Missing evidence, expired terms, changed price, changed winner or an exceeded total ceiling stop execution. No provider switch. Without a quote source, leave the existing explicit connection path unchanged.

### Repeated booking requests

Booking references remain scoped to host-resolved intents. Preserve the merchant’s label on collection plans so the desktop can check previous requests across tasks. Only recorded reconciliation can establish failure or settlement. A lost reply or missing provider record never frees a booking for another attempt.

### New payment provider from Settings

The [sandbox mapping contract](../../../../docs/payswap/p8/custom-psp.md) applies to the reviewed HTTPS JSON binding. The creator supplies data only. The signed release, operator-approved destination, verified test merchant, operation permissions and host card remain separate gates. An unsigned mapping cannot make network calls. No secrets in definitions, preview, receipts or chat.
