# shared-payswap

## P8.3 · Review and install in Settings

One desktop-only request surface accepts a signed bundle for review, returns a
bounded permission projection and accepts only its window-bound one-use review
ID for installation. A definition alone carries no trust. Display effective
operations and projected fields, host-pinned service identity and destinations,
limits, regions, expiry and the prior version. Never expose binding bytes,
signing material, account data or links. Installation grants no account access.

An installed row carries the compile's own operations again — the operation,
its profile and the exact fields it sends and receives — field for field as its
review showed them, so that the account permission is chosen from what can run
and never from a caller's claim. A release that no longer compiles here is
listed with none.

## P8.3 · Browser-safe offline draft checks

`@zcode/shared/payswap-provider-draft` exposes only the pure definition,
catalogue and offline preview operations. Use the existing byte parser and
profile compatibility checks in order. Only compatible definitions produce
examples, projected through the same catalogue field rules, with HTTPS actions
withheld before display. Accept no caller-supplied example values. A successful
preview is never approval or evidence. This entry point has no service or Node
dependencies. The signed release verifier remains exclusively host-side.

## P8.3 · Compiled adapters

`compilePayswapInstalledRelease` turns one verified release into the form
execution may use. It is the single law for what Settings shows and what can
run. A release compiles only against exactly one host catalogue entry with the
same provider and binding digest; service, domains, destinations and the
simulated mark are the host's facts and nothing executable is read from the
release. Only operations the policy permits and the definition requests are
compiled, under the catalogue's profile; every permitted operation must be
served once or nothing compiles. Field limits follow the catalogue on both
sides. The result is frozen. The function is pure and never throws.

An absent optional field is omitted, never invented; a mandatory output or a
host-bound material input must be present.

**A write is served only as a plan can carry it.** `describePayswapInstalledWrite`
in `adapter-compile.ts` decides, for one compiled write, whether a host may serve
it, by three rules asked in order. Every input the write requests is bound by the
host from the approved plan, so a write that requests an input the plan does not
carry is not served. The release also serves the catalogue's lookup, because a
write is recovered by being read back. That lookup requests what closes a leg —
the amount, the currency and the settlement time — because a `settled` read-back
carries all three. The write profiles a release may request are the catalogue's
and no other. An unserved write is stopped before anything is approved or sent.
The compile itself is unchanged: the release's reads run whatever this says about
its writes. The function is pure and never throws.

Paystack Test checkout v1.0.1 explicitly requests `payerContactRef` in its signed
definition. The host binds the payment-specific email from the approved plan,
and asks for it at intent compilation before offering a card. The contact
field is never forwarded outside the reviewed field projection. A Paystack
checkout omitting this field is unserved. Other release identities cannot
opt into the payer email. The older release remains readable.

## P8.3 · Account consent

Installation permits nothing on its own. Connecting an account to an
installed adapter is a separate decision, made per operation. What is
recorded for each enabled operation is the compiled adapter's own input and
output fields, never anything a caller claims. A later release runs under an
existing consent only where each of its operations requests a subset of what
was consented; an added field or operation needs a fresh decision. Consent
belongs to one connection. The selection and coverage rules are pure and never
throw.

A grant may record the release-log sequence of the latest removal, revocation
or revocation by policy, and counts only while that barrier has not moved. A
legacy row, a bare array of operations, is a grant that predates any such
event.

A connection record names at least one secret kind for a built-in provider.
For a namespaced provider the list may be empty: an installed adapter whose
service keeps no secret keeps none.

The connection channel gains a fifth operation, `consent`, and `connect`
carries `enabledOperations` in place of a secret for an installed adapter. A
built-in provider's connection still requires its secret. Either request for
an installed adapter may carry `expectedSequence`, the release the user saw,
and a built-in provider refuses that key. A connection projection may carry
`adapterOperations`, the operations an installed adapter's account may
currently use; absent or empty means the access is inactive. The refusal
vocabulary gains `adapter_not_running`.

`adapterReconnectRequired` is an optional status flag for a superseded custom
PSP connection. The desktop can offer a new connection without revealing a
merchant identifier, credential or policy digest. It grants no permissions.

## P8.3 · The wire law of a read

A read through an installed adapter has one shape and one refusal vocabulary,
kept in `adapter-read.ts` and shared by the desktop host and the New Task
face. A read names the release that answered, says whether it is simulated,
and carries exactly the output fields the release requests. Every refusal is
one of the closed codes, reaches no account and no transport, and has one
sentence that is true for every release. A payment looked up by reference is
the catalogue's own profile and operation: a caller names a provider and a
reference and chooses nothing else. The module declares and never decides; the
reader in services does.

The lookup crosses the reader bridge as `adapter_lookup`, under the bridge's
law and no other. A request is a provider, a reference, an optional account and
the host-resolved scope, and nothing else may ride on it. A read and a refusal
are both typed values; a refusal from the reader is never a reader error. An
unwired face is an honest reader error, a value that breaks the lookup's wire
never leaves the host, and the budget is sixty seconds.

The broker asks for it through the third view of `get_account_overview`,
`lookup`, and the tool description teaches it. The view's law is
`payswapAdapterLookupInputSchema` alone: a provider, a reference, an optional
account, and nothing that chooses an operation, a profile, a field or a
destination — the catalogue fixes those, so a model cannot widen what runs.
It is mutually exclusive with `connectionId` and `workspace`; a request that
names two views is malformed before any reader is consulted. What crosses back
is `payswapAdapterLookupData`: a read under the catalogue's own literals, or a
refusal under the closed codes with the one sentence the reader keeps for it.
The refusal reaches the model as given — never one of the three codes, never an
error, never the operator's detail — so that a paused or removed adapter, or an
account that never permitted the operation, is reported as that reason and
never mistaken for a payment status.

## P8.3 · The release a write is approved under

A write through an installed release is approved under exactly one release and
may run under no other. The release is a `PayswapExtensionReleaseRef` — the
provider, the version, the definition digest and the policy revision — carried
by the approved plan: `release` on `PayswapProviderSubmission` in
`operation-contract.ts`.

**The authority derives it; a request cannot choose it.** The planning gate,
`planPayswapWrite` in `operation-plan.ts`, resolves the adapter the write will
run on and takes the release from that adapter and nowhere else
(`releaseToCarry`). The request has no field for it: the wire schema is closed
and refuses one. An installed adapter that carries no release, a malformed one,
or one bound to another provider is no adapter for the plan — `adapter_missing`,
at the adapter stage, before anything is stored or sent. A built-in adapter that
carries a release is the same refusal.

**A built-in plan is unchanged.** For the three built-in providers the
submission has no `release` key; its key set is what it was. The field is
optional for the reason `workspaceId` was (J-FIX-20b): an optional host-derived
field adds a lock and removes none. The contract version does not move. Plans,
grants, evidence and receipts already written keep the bytes and the version
they were written with, and are read as before.

**…and under one installation.** The four fields of a release identify its
bytes, not its installation: the same bytes removed and installed again are
another installation, and a plan approved under one installation may run under
no other. The installation is the installed release record's `consentBarrier`,
the release-log sequence of the latest removal or revocation of the provider.
An adapter for a namespaced provider carries it as `consentBarrier` once such
an event has happened, the planning gate copies it into the plan as
`consentBarrier`, and absent means the installation that was never removed or
revoked. It is a positive safe integer or absent, and the registry, the
planning gate and the durable gate each refuse any other shape, on any
provider. A built-in adapter and a built-in plan never carry it. Pause and
resume move no barrier, so an approved plan outlives them. Granting an
account's permissions again is not a payment approval: a plan approved before a
removal stays refused, and the merchant approves afresh. The contract version
does not move for this field either.

**The approval names both, before the card is shown** (decided 29 December
2026). A plan takes its release from the adapter as it is at planning, so an
approval given under one release would otherwise approve a plan under another —
new bytes after an update, or a new installation after a removal — which the
merchant never saw. The authorization tuple of a write through an installed
release therefore carries the same two fields: `release` and `consentBarrier`,
the record's answer at the moment the card is issued. Both are optional for the
reason `checkout` is: a built-in provider's tuple has neither key, and a tuple
already written keeps its bytes and its digest. Being inside the tuple, they are
inside its digest, the grant and the card. The authorization face derives them
from the record — after the account's permission, before `issueProposal` — and
nothing a caller sends supplies them. Where the grant is used, both write routes
compare them with the record again; those laws are in the desktop contract.

**A refund names the payment it returns** (decided 30 December 2026, product
owner). A reversal (`refunds.create`) approved from a card must be bound to the
original payment before the card is shown: "refund $5 of my $25 charge" cannot
be an approval of an unbound operation, because the tuple's amount alone never
says which payment returns it. The authorization tuple therefore carries an
optional `target` — the original payment's `canonicalKind` (charge or
collection) and its `providerObjectId`. Optional for the reason `checkout` and
`release` are: a collection tuple has no target, and a tuple already written
keeps its bytes and its digest. Being inside the tuple, it is inside its
digest, the grant and the card. The face derives it from the host's own
evidence ledger — the settled payment this merchant received on this
connection, found by the provider reference the merchant's conversation names
— and nothing a caller sends supplies it — and only a payment the host's own reconciliation has
settled qualifies (the product owner's review, 30 December: a supplied
reference alone must never establish that relationship): the model may name the payment, the
host resolves it, and an unknown or out-of-account reference is a typed
refusal (`refund_target_unknown`), never a card. The approved continuation
materializes the reversal request's subject from the tuple's target
(`existing_object`) with the tuple's amount as the money; the write face's
transaction gate still re-reads the provider's evidence fresh at execution and
refuses `refund_exceeds_remaining` — the card approves one reversal, the
provider's own books bound what remains. The card shows the original payment
in the merchant's terms (`presentation.original`) beside the projection's law
above.

A capture must match the pending order's full amount and currency both before
the card and at dispatch. Its object-only provider request inherits those terms
from the order. The original collection plan, dispatch and reconciliation must
agree on the same provider, connected account and provider account. If a receipt
has a merchant owner, only that owner can use it. A settled refund is never an
original payment. A separately captured order remains eligible for a refund
when its capture reconciles to the original order and amount.

For a Stripe sandbox Checkout Session receipt, the card shows the Session
reference the merchant named. The host verifies the paid Session, its original
plan metadata, the PaymentIntent, the captured Charge and the refund history.
Only the verified Charge ID becomes the refund target in the signed tuple.

**Checked again where it matters.** The plan is checked at the store and at
dispatch, in services; the laws are in that module's contract. This section
decides the field and its one source. How an installed release becomes the
adapter that carries it is decided there too, under the rule for a compiled write
above. How the account's permission for a write is asked before a plan is
approved is decided there too, under the registration loop: the host asks the
assembled adapter's `askPermission` first, and a refusal is the outcome with
nothing planned.

**An outstanding payment may be verified under the release that runs now**
(decided 29 December 2026, product owner). Running and verifying are not the
same act. A plan runs — is dispatched — only under the release and installation
it was approved in, as above. Verifying is a read: a payment still outstanding,
pending or unknown, may be read back through the release that runs now, when
that release is another one or the installation is a later one. Three things
authorize it, and the old write approval is none of them: the release is
running — a removed one runs nothing, and no read reactivates it; the account
has permitted the lookup for the installation that runs now — after a removal
and reinstall the earlier permission does not carry, and the merchant permits
again; and the read is the approved lookup of the release the merchant reviewed.
The plan is still this payment — provider, key, account and environment — and
the reconciliation judges the settled amount as it judges any other. Nothing is
submitted and no grant is consumed; a plan approved under the earlier release
still cannot run. A lost reply is the exception: its reference is recovered only
by the release and installation that sent it, because only that transport can
name the object its own key produced.

**The card names what is approved** (decided 29 December 2026, product owner).
A card that showed an internal identifier, and omitted the account, the
booking, the fee and the environment, asked the merchant to approve something
they could not read. A proposal record therefore carries a `presentation`
beside its tuple: the provider's name, the connected account's name, the
booking, the purpose and the environment — simulated, test or live — and the
card payload carries it beside the projection. Both are host-derived when the
card is issued (how, is in the desktop contract) and nothing a tool or a model
sends supplies any of it; the schema is strict and has no display field. It is
display only: outside the tuple, outside its digest and outside the grant, so a
tuple already issued keeps its bytes and the projection stays byte-equal to the
tuple (N14). Absent, the card shows the projection alone, as a card issued
before this law does. The record also carries the task that asked for the card
(`targetSessionId`), so that the host can continue the approved request there;
that law is in the desktop contract.

PaySwap broker 协议的**唯一共享实现**（w2-01 §6.4(5)）：canonical JSON（RFC 8785）、签名
响应信封（Ed25519, RFC 8032）、请求行摘要（SHA-256, FIPS 180-4）、五键凭据组、per-boot
身份铸造、append-only 实例注册表、六操作 per-op params schema + §6.1 请求 schema +
三码业务拒绝（Step 4 的 `operations.ts`）。host 与 child 用同一份代码 —— 漂移即违约。

## 不变量

- 信封绑定字段 request-attributed、never claim-echoed（§6.4(3)，F1）：pre-binding 拒绝
  null-bound；null-bound 永不满足子进程 §6.5(3d–f) 绑定。
- `requestDigest` 字节区间：精确请求行、不含结尾换行（§6.4(2)，F4）；结尾换行按行定界符
  规范化（`requestLineDigest(line) === requestLineDigest(line + "\n")`）。
- v1 无未签名响应模式（§6.5(2)）；emission cap：超过 1 MiB 的信封拒绝签发（§6.4(4)，F7）。
- 五键凭据组 all-or-nothing（§4.4(1)）+ 双表剔除纪律（§4.3(1)，F5：strip list 与
  tool-env-passthrough blocklist 同时登记）。
- 验签失败原因闭集 `PayswapBrokerResponseRejectionReason`，每步互不相同；验签永不抛裸
  错误、被拒响应字段永不外露（§6.5(3)）。
- 注册表 append/tombstone-only，tombstone 原因一次性设定（§10.2，F13）；未知 id 不产生
  状态（§10.1）。
- G = 64 为冻结协议常量（§9.4/ADR-2）；重放两侧引擎自 Step 6 起以 `replay.ts` 落在
  本模块（broker seen-record 引擎 §9.3 + child 发送边界分配器 §9.3(5)，ADR-9 D9.3）——
  共享单一实现纪律（与 canonical-json/envelope 同源），无任何可配置 surface。
- per-op params schema 与 Wave 1 工具面 1:1（§6.1(3)/§7.1，deliverable 05 §9）：
  `.strict()`，无第七操作；`authorizationId` 不是 Wave 1 已知键 —— §7.4 的 dormant
  grant hook 只存在于 dispatch 层预留设计（schema 层即拒，Step 7 断言其不到达 grant 逻辑）。
- 三码业务拒绝（§7.3）的 broker 侧单一实现是 `payswapBusinessRefusal`；消息与
  payswap-plugin 的 Wave 1 `snapshotRefusal` 同文（单一事实源注释在 operations.ts）。
- P1.7 grant 法则（addendum §1.3/§1.6）：tuple schema `.strict()`（无任何自报 display
  位）；digest = canonical JSON 的 SHA-256（键序无关）；绑定法则按固定字段序报告首个
  偏差。grant ledger 单一铸造入口只接受本实例配对 minter 的 mint（per-instance CSPRNG
  nonce + digest 一致性重算 —— 伪造/异源/漂移 mint = `unauthorized_mint` 抛错，ledger
  不动）；authorizationId/sequence 全部 host 分配。拒绝码族两枚（§7.4）：无呈现 =
  `authorization_required`；呈现而不获授权（unknown/expired/consumed/偏差）=
  `authorization_mismatch`（审计 reason 区分）—— N1–N9 的上下文全集只是审计注记，
  裁决永不变。批准卡 payload 单一派生路径（`buildPayswapAuthorizationCardPayload`），
  展示投影与 proposal 记录 byte-equal（N14），schema 无 display 位（permission prompt
  的有意 delta）。发送者三检 fail-closed（空受信 origin 集 = 全拒）。批准事件形状
  strict（无 tuple 呈现位）；plugin 回调形状/`ui://`/模型文本不是批准事件（N26/N17）。
  批准流解析顺序固定：事件判别 → 发送者/proposal 状态 → challenge 绑定 → port 解析
  （认证法则先行）→ deny → 角色端口 → 铸造（digest 从 host 自身状态重算）。
- `authorizationId` 仍不是六操作 params 的已知键（§7.4 dormant hook 维持）—— P1.7
  落地的是 grant 机制与批准边界，dispatch 层的 grant 校验接线在 P2+/P7 激活。
- Gate E1 hook 准入（addendum §5.1，P1.8；`hook-admission.ts`）：金融模式关 =
  恒放行（上游行为不变）；开（S2）= 仅 official / 显式白名单（`plugins.financialHookTrust`，
  权威 id 精确匹配，无通配/前缀/跨市场）。金融模式投影（`readPayswapFinancialModeFromConfig`
  pair + `isPayswapFinancialModeActive` AND）是单一实现—— broker live reader
  （spawn-wiring）自 P1.8 起委托本模块，hook 门与三码法则的「金融模式」永不漂移。
  只门 hook，不判插件生命周期（skills/commands/MCP servers 不受影响）。
- Gate E3 受控 provider-authorization Browser 流（addendum §5.3，P1.8；
  `browser-admission.ts`）三条款决策表：
  - **条款 1（模型臂）**：金融模式开（S2，同一 `isPayswapFinancialModeActive` 投影——
    与 E1/broker 永不漂移）时，模型控制的导航到 PSP API host 一律拒绝
    （`psp_api_host_blocked`）；URL 不可解析 = 无法证明非 PSP host → fail-closed 拒绝。
  - **条款 2（host-initiated 臂）**：provider 授权流（OAuth redirect / dashboard
    onboarding）只导航到**该 provider** authSpec 派生的官方授权 host 白名单
    （`derivePayswapProviderAuthorizationHosts`，authorizeUrl/tokenUrl/rotationUrl 的
    host），白名单外一律拒绝（`authorization_host_not_allowed`）—— allowlist，不是
    blocklist；空白名单 = 全拒（approval-origin 空受信集同款 fail-closed）。URL 永远
    不来自模型。
  - **条款 3（保真臂）**：金融模式关 = 与上游完全一致（零回归，E1 臂 1 同款）；开时
    非 PSP host 照常放行 —— Browser 行为只按 host 分类变化，非 PSP 域不变。
  - **host 匹配纪律**：精确 host 等值（小写规范化 + 去单个尾点——DNS 等价），无通配/
    无后缀/无子域传播；端口无关（`api.stripe.com:8443` 仍是该 host）；userinfo 不参与
    （`https://evil.test@api.stripe.com/` 的目标是 api.stripe.com；反向亦然）。与 E1
    的权威 id 精确匹配同款纪律。
  - **种子记录（数据驱动，非代码分支）**：`PAYSWAP_SEED_PSP_PROVIDER_HOSTS` ——
    API host denylist = deliverable 04 §195 记录的三家四 host（api.stripe.com /
    api.paystack.co / api-m.paypal.com / api-m.sandbox.paypal.com，doc 04 的 dated
    evidence；P2/P3 按 dated-evidence 纪律复验扩表）；authorizationHosts P1 为空
    （P1 无 host-initiated provider flow —— account service 是 P2 落地，空表 =
    fail-closed 全拒是正确生产行为），P2 的 authSpec 派生填充。
  - **判定时机**：per-command live 读（fresh config → `isPayswapFinancialModeActive`），
    与 broker §7.3 三码法则、T2 拒绝码即时翻转同款纪律；包装层只对 URL 携带的
    导航命令（`navigate`）求值，其余命令零开销直通（保真面最小化）。
- \*\*T 系表面生命周期法则（addendum §2.2 T3 卡臂 + §2.3 item 1 臂 (b)/item 3，P1.8；
  `approval-flow.ts` 的两个新臂 + `surface-revocation.ts`）：
  - **T3 卡臂**：`issueProposal` 装配 `financialMode: () => { active }` live 读
    （每次发卡现读）；非 S2 一律拒发 typed `financial_mode_inactive`，门在最外层
    （先于 tuple 过期评估，零副作用）；缺省 reader = 无法证明 S2 → fail-closed
    拒发（`readPayswapFinancialModeFromConfig` 的缺省姿态同款）。S2 行为不变。
  - **T7 item 3**：`revokePendingProposals()` 批量失效 pending proposal 及其
    一次性 challenge（只扫 pending —— approved/denied 审计历史不重写）；事后到达的
    approve/deny → `proposal_not_pending`（N15 无 live challenge 臂）。
  - **表面内容注册表**（`surface-revocation.ts`）：实例按捕获租约
    （sandboxId/initId + appIdentity 租约三元组；token 不入册）+
    has-ever-received-protected-data 标记追踪；注册面 fail-closed —— 仅结构上属于
    官方插件的键（buildPluginUiSurfaceKey 同构：[sessionKey, pluginId, server,
    resourceUri, scopeId]，pluginId === PAYSWAP_OFFICIAL_PLUGIN_ID）可入册，外来/
    畸形键抛错（恰自有键纪律）。计划：标记 → dispose；标记 + 锚点占位 →
    dispose_and_replace；未标记 → best_effort_event（无安全属性依赖，§2.3 item 5）；
    已关闭实例无拆除动作但键仍在清除集（feed 快照跨关闭存留）。
  - **撤销执行器**（`runPayswapSurfaceOptOutRevocation`）：串行（首注册序）、每实例
    有界守护窗（`teardownGuardMs` 必填 —— D12.7 以上游 MCP_APPS_TEARDOWN_TIMEOUT_MS
    同源值供给）—— 页面永不合作 → 窗到期推进；
    teardown 拒绝不中止整批；替换租约的 **sandboxId 必须新**（复用 = fail-closed
    抛错；initId 不是新鲜性信号 —— 上游注册表每次新登记铸造常量 initId=1）；
    替换实例重新入册；retention 恰按计划键集两 store 都清。接线缝（D12.7）：
    teardownInstance ↔ runPluginUiHostTeardown；clearSurfaceFeed/clearWidgetState ↔
    clearPluginUiSurfaceFeed/clearPluginUiWidgetState。
- \*\*桌面批准卡接线法则（addendum §1.6.2 items 1–4 的接线半，P1.8 D12.7；
  `approval-desktop.ts`）：
  - **真实 IPC 映射**：`mapPayswapDesktopApprovalSender` 把 Electron ipcMain 事件的
    结构面（sender.id / senderFrame / sender.mainFrame 的**对象同一性**）映射到
    `PayswapDesktopFrameSender`（不 import electron —— 真实 `IpcMainInvokeEvent`
    结构满足该面；缺 senderFrame / 缺 mainFrame = 无法证明主框架 → fail-closed）。
    三检本体仍在 approval-origin 法则内执法。
  - **生产受信 origin 值**：`derivePayswapTrustedAppOrigins` 从主窗口自身当前 URL
    派生（`payswapFrameOriginOf` 单一实现 —— 与三检第 3 检的提取字节一致）；
    空/空白 = 空集 fail-closed。
  - **桌面批准 host**（`createPayswapDesktopApprovalHost`）：flow + 卡实例 challenge
    存储 + ledger/minter 配对装配；发卡 = card_instance bearer（operator_session 是
    server host 形状）；解析 = 映射 + `flow.resolveApproval`，**每次解析前现读主窗口
    URL** 刷新受信 origin 集（per-event live read）；N18 `invalidateProposal` 与
    T7 item 3 `revokePendingProposals` 透传流法则。通道常量
    `PAYSWAP_DESKTOP_APPROVAL_IPC_CHANNEL`（desktop main 的 ipcMain.handle 注册名）。

## 模块交集

- `@zcode/shared` runtimeEnv（host 进程）：五键剔除 + capture-before-sanitization 快照
  （§4.3/§4.4）—— hook 点在 `runtimeEnv.ts` 的 strip/capture 列表，不在本目录。
- `@zcode/bootstrap` mcp-config：受信注入（reference-identity 门，§4.2）—— hook 点
  `injectPayswapBrokerMcpServers`；本模块只提供凭据组类型与形状校验。
- `@zcode/cli` plugin-host-command：启动断言（上下文 + 时效，§4.4(2) rev 2a）——
  hook 点 `assertCapturedPayswapBrokerLaunchIsAuthorized`。
- payswap-plugin（child 侧）：Step 4+ 的 bridge client 消费 `verifyResponseEnvelope`
  与受信注入的五键 env；本模块不 import 插件包（方向：插件侧经 `@zcode/shared/payswap`
  子路径取用，与 host 侧同一份代码）。
- `@zcode/adapters` plugins（P1.8）：Gate E1 的接线点 —— `canRunPluginHooks` 按源注释
  命名的升级路径收回判断并调用 `isPayswapPluginHookAdmitted`；白名单键
  `plugins.financialHookTrust` 的 schema/装配在 adapters config（contracts 的
  PluginConfig/ConfigKey 声明形状）。判定在插件解析期，随上游 per-session 快照语义。
- `@zcode/bootstrap` create-app（P1.8）：Gate E3 的接线点 —— `options.browserControlPort`
  在 app 装配处一次性包上准入包装（`wrapBrowserControlPortWithPayswapBrowserAdmission`，
  `src/app/payswap-browser-admission.ts`）：模型控制的 `navigate` 命令过
  `admitPayswapModelBrowserNavigation`，拒绝映射为 Browser 面已有的 typed
  `navigation_blocked` 错误码（上游 managed-browser URL 检查同码），内层端口不被调用；
  其余命令/方法直通；`forChildSession` 派生的子端口同样过门（子代理导航不得绕过）。
  host-initiated 臂（条款 2）的法则与派生在 shared，驱动方是 P2 的 account service
  （authSpec）—— P1 只落法则与 fail-closed 空白名单语义。
- `@zcode/server` payswap（P1.7）：approval host 以 registry challenge 适配器
  （issue/resolve 经 P1.6 法则）+ 角色端口（`authorizeAction`）+ grant ledger handle
  装配 `createPayswapApprovalFlow`；challenge 的 proposal 失效在 server 侧由注册表
  级联拥有（适配器 no-op，流状态轴兜底）。P1.8：host 透传 `financialMode` reader
  （entry-http 在 N27 activated 分支内以同一 env 投影供给 —— T3 卡臂）并暴露
  `revokePendingProposals`（T7 item 3 的 in-process host API）。
- `@zcode/ui` payswap（P1.8 D12.7，`packages/ui/src/payswap` managed 模块）：
  表面撤销接线的绑定 owner —— `bindPayswapSurfaceRevocationDeps` 把执行器 deps 绑到
  真实原语（两 store 逐键清除经 plugin-ui 公开入口 hostPrimitives；守护窗 =
  teardownTimeoutMs + 100 与上游拆除内窗同源同式）；`buildPayswapOwnSurfaceKey`
  字节等价委托真实 `buildPluginUiSurfaceKey`（T-series 电池登记的复验欠条）；
  `leaseFromPluginSandboxHandle` 提取捕获租约（token 不入册）。
- `@zcode/desktop` main payswap（P1.8 D12.7，`packages/desktop/src/main/payswap`
  managed 模块）：桌面批准通道的 Electron main 装配 —— `installPayswapDesktopApprovalIpc`
  把真实 `IpcMainInvokeEvent` 交给 `host.handleApprovalResolution`（结构满足映射面，
  typecheck 即证明）；`getMainWindowFrameUrl` 供给生产受信 origin 值；真实窗口的
  注册与 `financialMode` reader 由 desktop Browser E2E 臂接线。
- Gate E2 PSP 凭据安全法则（addendum §5.2，P2；`credential-security.ts`）：
  `payswap:psp:*` 键的权威命名空间谓词（前缀精确 `payswap:psp:`；`payswap:psp`
  无尾冒号不在内；退化空段在内 —— fail-closed）+ per-platform 决策表
  （safeStorage 键在位 → `safe_storage`〔desktop 行，OS 钥匙串优先于 secret〕；
  否则 `ZCODE_CREDENTIAL_SECRET` 在位 → `secret`〔server 行〕；否则
  `fail_closed`〔neither 行 —— 确定性 fallback 派生键对 PSP 键永不可用〕）+
  两类不重叠的 typed 失败（`PAYSWAP_PSP_SECURE_STORAGE_UNAVAILABLE` = 存储通道
  缺失的 fail-closed 拒绝；`PAYSWAP_PSP_KEY_UNWRAP_FAILED` = 键仓包裹解不开，
  无静默轮换）+ host env 键契约（`ZCODE_PAYSWAP_PSP_KEY` —— desktop main 写侧
  与 services 读侧的单一事实源）+ `buildPayswapPspHostEnv` 交付组装（null →
  空对象 = 不注入即拒）。消费方：`@zcode/services` credentialService 的键级
  cipher 解析（PSP 键：注入/env safeStorage 键优先，secret 在位且默认通道未被
  替换时走默认通道，否则触盘前 typed 拒绝；非 PSP 键恒默认通道 —— 上游行为
  零变更）与 `@zcode/desktop` main 的 safeStorage 键仓
  （`pspCredentialKeyStore.ts`：at-rest 只落包裹产物、0600、ensure 串行去重、
  memoize 成功不 memoize 不可用；入口接线随 P2.2 账户服务连接流与其 desktop
  Browser E2E 臂落地）。
- P2.2 账户连接法则（doc 05 §5 + doc 06 §2.2，`account-connection.ts`）：PSP 存储
  键模板 `payswap:psp:<providerId>:<connectionId>:<secretKind>`（段空/含冒号 =
  编程错误，fail-closed 抛出）；连接记录与状态投影 schema `.strict()`（投影 =
  记录的去秘密子集，恰五字段；秘密形载荷 schema 级拒绝 —— 渲染层/模型侧在
  类型面上拿不到秘密）；Stripe authSpec 事实（doc 04，检索日期在案；
  oauth/client-credentials 形态随 P3 的 provider 评估落地，不提前发明）；
  typed refusal 词汇（`validation_failed` 逐字 doc 05 §6.6；`unsupported_provider`/
  `unknown_connection` 是 host-service 范围码；存储 fail-closed 逐字复用 Gate E2
  常量）。**读回半（slice 2）**：状态词汇补全 `expired`（connected | expired |
  revoked —— doc 05 §5「expiry is projected as connection status」；`expired` ⇄
  `connected` 经 refreshEvidence 证据翻转，`revoked` 终态）；provider 读回端口
  `PayswapAccountReadBackPort`（host 进程内执行；输入携带秘密值 —— 端口永不
  持久化/日志/投影秘密）产出三值结局：`verified`（携带 `providerAccountId`
  非秘密证据摘要）/ `auth-failed`（provider 拒绝凭据 —— 唯一能把状态翻到
  `expired` 的证据）/ `unavailable`（网络/未知结局 —— 不是 expiry 证据，
  doc 05 §6.4/§6.6 的 unknown 纪律）；refresh 结果四值 `verified | expired |
revoked | refused`；新拒绝码 `read_back_unavailable`（端口缺席、传输失败或
  秘密缺失 —— 状态不变，fail-closed 不猜）。原始 read-back 的证据落账
  （ledger seq、能力记录引用）随 P2 能力注册表切片，本切片只落状态迁移）。
  **overview wire 形状（slice 3）**：`get_account_overview` 的成功 data
  `PayswapAccountOverviewData`（`{kind:"overview", connections: 投影[]}`，与业务
  拒绝 data 对称）住 `operations.ts` —— broker dispatch 的 account-overview
  真数据半（§7.3「Read-only account data arrives with P2's Gate E2」的 P2.2
  兑现）与插件侧共用同一 wire 形状；空清单 / reader 缺席仍答三码法则的
  `not_connected`。

**ADR-P2-1 只读数据面（slice 4）**：`account-data.ts` 承载 P2 对话内只读面的全部
法则 —— 闭集类别枚举 `PAYSWAP_READONLY_CATEGORIES`（恰 `balance |
payment_objects | customers | disputes`，无 write 类别：类别与操作枚举都不含
doc 05 §6.1 的 write 动词集 `PAYSWAP_WRITE_OPERATION_VERBS` —— no-write 断言的
battery 单一事实源）；能力证据 `payswapAccountCapabilityEvidenceSchema`（doc 04
§1.2 capabilities + requirements 读回摘要，住 account-connection.ts 与读回结局
同源）；per-category redacted 数据 schema（strict 白名单：余额 minor-unit 整数
`{amount, currency}`；支付对象 `{id, amount, currency, status, created,
description}`；客户 `{id, created, description}` —— **PII（email/name/phone）永不
进数据面**；争议 `{id, amount, currency, status, reason, created}`）；四值类别
结局 `ok | auth-failed | refused | unavailable`（401 唯一拒绝证据；403 →
`refused{insufficient_permission}`；unknown ≠ failed）+ per-category strict
校验器；数据读端口 `PayswapAccountDataReadPort`；概览 detail 联合
`PayswapAccountOverviewDetail`（`detail | expired | revoked | refused` —— 与
refreshEvidence 结果词汇同构）。读回 `verified` 结局 additive 可选携带 `evidence`
（缺席时概览 detail 面 fail-closed 拒绝 —— 除非 adapter 显式声明能力缺口，见下）。

**P3 provider 缺席面 —— typed 缺口，不是 detail 拒绝（2026-11-24）**：依据 doc 05
§4「An adapter that cannot produce evidence for an operation **must** declare it
`unavailable` with a reason」「Unknown = `unavailable`, not optimistic defaults」与
register P2 验收「capabilities are answered from provider read-back evidence **with
typed refusals where unconfigured**」。Stripe 之外没有哪个 P3 provider 暴露 Stripe
式的自身份 / 能力读回面（Paystack 官方 API 无 merchant/business self-identity
端点；PayPal 的 client-credentials 读回没有已钉住的能力面 —— 两项事实 pin 与
检索日期在案）。原法则「`verified` 不带 `evidence` → 概览 detail 整体拒绝」把三件
事并成了一件：凭据是否有效（状态机）、provider 是否签发账户标识、provider 是否
暴露能力证据。三者分开作答，每一步仍是 evidence, never claims：

- **身份缺口**（`account-connection.ts` `payswapAccountIdentityGapSchema`，码
  `provider_identity_not_exposed`）：读回 `verified` 的 `providerAccountId` 可为
  `null` —— **当且仅当** `identityGap` 在场（schema 不变量：`null ⇔ identityGap`；
  非空 id 与 `identityGap` 并存 = 畸形结局）。「provider 认证了凭据」（例：
  Paystack `/balance` 200 + 官方封套）就是 `verified` 的事实来源；身份缺席只是
  「provider 未签发标识」，**不再**映射 `unavailable`（读回并没有失败）。refresh
  结果的 `verified` 携带同一对（`providerAccountId: string | null` + 可选
  `identityGap`）；恢复行（`expired` → `connected`）对身份缺口 provider 同样成立
  —— provider 接受凭据就是恢复证据（doc 05 §5）。
- **能力证据缺口**（`payswapAccountCapabilityRefusalSchema`，码
  `capability_evidence_not_exposed`）：读回 `verified` 可选携带 `capabilityGap`，
  与 `evidence` 互斥（并存 = 畸形结局）。它是 adapter 对**已钉住的官方事实**的
  显式声明，不是对 `evidence` 缺席的推断 —— 服务永不因「`evidence` 恰好是
  undefined」而放行。
- **概览 detail 的能力面答案恰一**：`evidence`（读回证据）或 `capabilityRefusal`
  （typed 能力缺口 —— 与类别读的 `refused` 同一词汇纪律：code + 零凭据 message，
  明示「能力未知，不得从余额 / 交易 / 客户数据推断」）。两者皆缺席 = 没有能力面
  答案（畸形 / 未携带）→ detail 面 **fail-closed 拒绝不变**（Stripe 行为逐字不变：
  `verified` 不带 `evidence` 且无 `capabilityGap` 仍拒）。`capabilityRefusal` 在场
  时四类别照读，类别各自 typed 作答（官方无面的类别仍是
  `refused{unsupported_operation}` / `unavailable`）。
- **下游（P4 起）**：`capabilityRefusal` 对 eligibility 的语义是 unknown =
  unavailable —— 没有证据的操作不得被判为可用；目录成员、余额、历史数据都不是
  能力证据。

**P3 协议适配器边界**（addendum §10「Payment-protocol adapters are not providers or
executors」+ doc 12 §6「Protocol interoperability at the boundary」+ doc 05 §13；
`protocols/`—— 纯类型 + zod schema + 摘要，无 IO、无凭据、无 runtime）：

- **事实注册表单一来源**（`protocol-facts.ts`）：每个协议 pin 携带 https 官方源
  URL、检索日期、精确版本串（`null` = 尚未从官方源验证到）、引文级已验证事实、
  `reverifyBeforeAdapter`（消息面实现前的再验证清单）与 `unsupportedCapabilities`
  （显式不支持能力清单）。适配器不得超出已验证事实编码 —— 未检索的不发明。
- **消息面实现门（法则 5，2026-11-23 修正）**：`reverifyBeforeAdapter` 非空 ⇒
  该协议的消息面不得落地，且注册门对一切适配器 typed 拒绝
  `protocol_reverify_pending`。修正依据：MPP（PR #89）与 x402（PR #93）的消息面
  落地时清单仍非空，而法则电池当时断言「仍被挡」—— 注册表、电池与源码树互相
  矛盾。修正后：未检索的 per-network 分册与 x402 五个 spec-silent 行改记
  `unsupportedCapabilities`，三个已落地协议的清单清空；电池按「已落地消息面 ⇒
  清单必空」钉住（`payswap-protocol-contract.test.ts`）。
- **显式不支持 ≠ 模拟**（doc 12 §6「Unsupported features are unavailable, not
  simulated as production support」）：`unsupportedCapabilities` 每项 = 能力 +
  官方状态 + typed refusal —— `protocol_feature_unsupported`（消息面对该面
  typed 拒绝），或 `null`（无 wire 行为被编码或拒绝：本面对该行不作任何声明，
  属宿主策略/未实现验证，不是「已支持」）。
- **消息面登记表**（`protocol-faces.ts`）：已落地消息面按 protocolId 登记为
  单一装配源；描述符由注册表 pin 派生（`payswapProtocolAdapterDescriptor` ——
  URL/检索日期/版本不在调用方手抄）。新增协议 = 注册表 + 登记表 + 法则电池
  同变更。
- **x402 supported subset** = `exact` on `eip155:*` via `eip3009`（缺省转账方法）+
  `authorization` 流（缺省）。官方示例逐字（x402-foundation/x402 @ `b711fa9f`，
  检索 2026-11-23：core §5.1–§5.3、§6.1、scheme `exact`/EVM §1–§3）：
  `payload` = `signature`（「The 65-byte signature」）+ `authorization`
  {`from`/`to`/`value`/`validAfter`/`validBefore`/`nonce`，全部 REQUIRED string；
  nonce =「32-byte random nonce to prevent replay attacks」}；
  `accepted.extra.name`/`version` REQUIRED（EIP-712 域）；`extra.assetTransferMethod`
  在案时 MUST 为 `eip3009`。其余 scheme、网络族、转账方法（`permit2`、
  `erc7710`）与付款流（`upfront`、`escrow`）= typed `protocol_feature_unsupported`
  —— `evaluatePayswapX402RequirementSupport` 是该判定的单一实现（消息面与 P6
  资格评估共用；PaymentRequired 广告未 pin 条目不使消息结构非法 —— 资格不是
  消息面的裁决）。结构违规（含授权的收款人/金额与 `accepted` 不一致、
  `validAfter ≥ validBefore`）= `protocol_message_unverifiable`；wire
  `x402Version` ≠ 2 = 未知形态，同码（消息级无版本码 —— `protocol_version_
unsupported` 专指适配器 pin 与注册表不一致）。
- **进站结局永远是不可信提案**：`validated-untrusted-proposal` 只指「通过了
  pinned 结构 schema」—— 结构验证不是密码学验证，该结局不得被任何调用方解读
  为已认证、已授权或已结算。结局闭集里没有任何 verified/authenticated/settled
  位（API acceptance ≠ settlement；进站 SettlementResponse / MPP receipt 同为
  不可信提案）。
- **签名姿态（P3 诚实边界）**：三个消息面均**不做密码学验签**。addendum §10 /
  doc 12 §6 / doc 05 §13 要求适配器按协议验证 identity/signature/replay/expiry
  —— 该要求未撤回：验签所需前提在 P3 不在案（x402/MPP EVM 需 secp256k1 +
  keccak256 的审计依赖〔仓库未批准〕；MPP Stripe SPT 经 Stripe API 验证 =
  provider write〔P7 前 forbidden〕；AP2 SD-JWT 的受信发行者信任锚未供给）。
  故 P3 只做签名**形态**校验（缺席/畸形 = typed 拒绝），并按 addendum §10 末句
  「Integration remains disabled until its evidence and acceptance suite passes」
  保持集成禁用：在真实验签落地（P6 `verifyInbound`）之前，任何协议消息不得被
  映射为 PaySwap intent。
- **challenge 绑定是不受信声明**（`PayswapProtocolChallengeBinding`，宿主比对后
  才成为事实）：MPP = `{kind:"mpp-challenge-echo", challengeId, method, intent,
request, echoedChallenge}`（wire 上有 id，回显逐字比对）；x402 =
  `{kind:"x402-requirements-binding", requirementsDigest, credentialDigest,
accepted, authorization}` —— 无 challenge id，两个身份分开：`requirementsDigest`
  = 选中 requirements 的 canonical 摘要（绑定宿主签发的 402）；
  `credentialDigest` = 付款授权身份（network + from + nonce + signature）的
  canonical 摘要（单次使用的键 —— 同一 requirements 的第二笔合法付款是新授权，
  不是重放）。AP2 mandate/receipt 不携带绑定（不是宿主签发的 challenge）。
- **收据证据门**（`evidence-gate.ts`，三个消息面共用的唯一实现）：`emitReceipt`
  只接受**宿主证据权威签发**的结算证据 —— 证据缺席/畸形 = `protocol_receipt_
unavailable`；结构合法但未经宿主签发、跨协议复用、或适配器未装配验证端口 =
  `protocol_evidence_untrusted`；状态非 `settled-verified` =
  `protocol_receipt_unavailable`。适配器只持有 `verify` 端口，结构上无法铸造
  自己的结算证据。

\*\*P4 provider capability registry（doc 05 §4「Capability declaration — evidence, never
claims」+ doc 12 §3「Keep three catalogs distinct」+ §2.3「exactly one financial core」；
`capability/`—— 纯类型 + zod schema + 确定性纯函数，无 IO、无凭据、无 runtime）：

- **三目录分立**（doc 12 §3）：agent catalog、provider capability registry、protocol
  registry 是三个 schema、来源与读模型 —— 互不使对方记录成为权威。本模块只承载
  provider capability 半：它的唯一事实来源是** provider 读回证据**（P3 读回结局），
  绝不是 agent/模型/目录成员资格或任何声明。catalog 描述符可搜索但永不可执行；
  安装/信任留在既有 ZCode 生命周期。
- **能力记录 `PayswapCapabilityRecord`**（doc 05 §4 形状）：providerId + connectionId +
  schemaVersion + declaredAt + `evidence`（产出的原始读回引用 —— P4 波次 1 用读回
  结局的进程内引用；ledger seq 落账随 P7 证据账本切片）+ `operations[]`（每操作
  `OperationCapability`：closed §6.1 taxonomy 子集内的 operation id + 五值 status
  `enabled | available | pending | restricted | unavailable` + `restrictions[]`）。
  记录**不可变且按 revision 递增** —— 新证据 ⇒ 新记录；注册表保留历史（frozen
  views 纪律，镜像 packages/provider/src/registry.ts 的形状而非依赖它）。
- **证据映射法则（evidence, never claims 的机制化）**：读回 `verified` 携
  `evidence`（Stripe 式 capabilities+requirements 摘要）→ 逐操作映射：provider 读回
  的 capability 名按固定词汇表映射到 §6.1 操作 id，active/inactive/pending ⇒
  enabled/unavailable/pending，读回未提及的操作一律 `unavailable`（Unknown =
  unavailable，not optimistic defaults）；`requirements` 摘要进 restrictions 的
  `note`（带官方引用）。读回 `verified` 携 typed `capabilityGap`（P3 缺席面 ——
  Paystack/PayPal）或 `identityGap`：**全部操作 `unavailable`，每项 reason = 该
  typed 缺口**（doc 05 §4「must declare it unavailable with a reason」的注册表面）。
  读回 `auth-failed`/`unavailable`/缺口连接：无新记录（证据缺席不产生记录，也
  永不吊销既有记录 —— 记录由证据时间戳界定新旧）。
- **硬编码能力表禁止**（doc 05 §4）：静态 provider 知识只能进 restrictions 的
  `note`（带 fact-sheet 引用）；任何「Stripe 有 transfers 所以一定有」式声明 =
  实现缺陷。capability 名 → 操作 id 的词汇映射是唯一允许的固定表（它映射的是
  provider 自己读回的名字，不是猜测的能力）。
- **无权威外溢**：本模块不铸造 grant、不路由、不触 provider、不写 ledger —— 它是
  P4/P6 eligibility/routing 的**只读证据面**。catalog/agent 记录在 schema 层不可
  变换为 capability 记录（分离法则的机制化；battery 断言）。

**证据推导法则（wave 1 的操作状态判定；全部确定性纯函数）**：注册表从「读回结局 +
概览类别结果」推导操作状态 —— 两半都是 provider 证据（读回面 = 账户能力面；类别
读 = 该操作真实执行过一次的证据）：

- **类别读证据**（四闭集类别 → 只读操作）：`balance`→`balances.read`；
  `payment_objects`→`payment_objects.read`；`customers`→`customers.read`；
  `disputes`→`disputes.read`。类别 `ok` → `available`（证据 = 该读真实成功）；
  `refused{insufficient_permission}` → `restricted`（provider 权限边界证据）；
  `refused{unsupported_operation}` → `unavailable`（provider 缺席事实进 reason）；
  `auth-failed`/`unavailable` → `unavailable`（unknown ≠ failed —— 未知不写状态）。
- **Stripe 式能力旗证据**（verified + evidence.capabilities）：固定词汇表映射
  provider 读回的 capability 名 → 操作 id：`card_payments`→`collections.read`；
  `transfers`→`transfers.read`；`payouts`→`payouts.read`（读半 —— 写半随 P7）。
  active→`enabled`；pending→`pending`；inactive→`unavailable`。该词汇表映射的是
  provider 自己读回的名字，是唯一允许的固定表。能力旗与类别读对同一操作都给出
  证据时取**较保守**者（unavailable > restricted > pending > available > enabled
  的保守序 —— 证据冲突时低值胜，optimistic defaults 禁令）。
- **typed 缺口连接**（capabilityGap / identityGap 在场）：全部操作 `unavailable`，
  reason = 该 typed 缺口 message（不是猜测、不是空串）。
- **restriction 摘要**：`requirements` 摘要（Stripe 式）按 ADR-P2-1 修订 2026-11-17
  的 null 语义进 `currentlyDue/pastDue` 计数 restriction + `note`（带检索引用）；
  `note` 是唯一允许携带静态知识的位置（doc 05 §4）。

**词汇表修正（2026-11-25，GREEN 首跑暴露）**：一个 provider capability 名可映射到
**多个**操作 id —— `card_payments` → `{collections.read, payment_objects.read}`
（Stripe 的 charges 既是收款面也是支付对象面；两个操作都由该旗真实证据支撑）。
多值映射使「能力旗 × 类别读」对同一操作的真实重叠成为可能 —— 保守序因此有实际
裁决对象（例如旗 pending × 类别读 ok ⇒ pending）。

\*\*P4 确定性 eligibility 引擎（doc 05 §7「Eligibility surface」+ doc 12 §3 + P4 验收
「purpose/country/currency/method/amount/product/entitlement/beneficiary and provider
restrictions return typed refusals」；`eligibility/`—— 纯确定性求值，无 IO、无凭据、
无 provider 触达）：

- **输入 = 证据 + 事实**：`evaluatePayswapEligibility({ query, record, now })` ——
  query = doc 05 §7 的 `PayswapEligibilityQuery`（closed §6.1 操作 id + connectionId +
  constraints）；record = wave 1 注册表的**能力记录**（唯一证据来源）。引擎不持
  connectionId → provider 的解析（那是宿主装配的事），不触 provider，不看 agent/模型
  输入 —— agent 提案不是证据。
- **basis 恒为 "evidence"**：wave 2 只实现证据半；live-check 是 doc 05 §7 的可选
  增强，缺席时引擎对 `basis: "live-check"` 请求 typed 拒绝（不假装、不实现半个）。
- **unknown ≠ ineligible（fail-closed 语义）**：查询无记录 / 记录 stale → **typed
  拒绝**（`eligibility_evidence_unavailable` / `eligibility_evidence_stale`），绝不
  答 `eligible: false + blockers: []`（那是一个「未连接 = 不可路由」式假话 —— 无证据
  是 unknown，不是 no）。
- **状态语义**：`enabled`/`available` → eligible（无状态 blocker）；`pending` →
  ineligible + blocker（capability pending）；`restricted`/`unavailable` →
  ineligible + 该操作记录的全部 restrictions（reasons 原样携带 —— P3 的 typed 缺口
  message 流入 blockers）。
- **约束求值 = 逐类 typed**：restriction schema additively 扩展 doc 05 §4 的结构化
  形（`allow?/deny?/min?/max?`）。约束维度（country/currency/amount/method/
  recipientKind + purpose/product/entitlement/beneficiary 语义随 P4 后续波次补
  schema）的裁决：记录有该类结构化 restriction → 按其裁决（deny 命中 / allow 未
  命中 / min-max 越界 → ineligible + **该类 blocker**，code 携带类名）；记录无该
  类结构化数据而 query 携带该约束 → **typed `eligibility_constraint_unevidenced`**
  （Unknown = unavailable，不乐观默认 —— doc 05 §4）；query 未携带的维度不裁决。
- **answer 形状**（doc 05 §7）：`eligible + basis + evidenceRef + checkedAt +
blockers`，与 typed 拒绝并成 strict union（拒绝臂 = `{eligible: false,
refused: {code, message}}` —— doc 05 §7 的 answer 是成功形状；typed 拒绝是
  PaySwap 词汇的失败形状，二者不能混）。
- **无权威外溢**：引擎不路由、不铸造、不写账 —— P6 routing 消费它的 answer；
  答案本身不是授权（doc 12 §2.2）。

**P4 支付参与方能力证据（doc 12 §3「payment capability graph」+ doc 06 §2.1 合同形状 +
P4 验收「sender and recipient identities and payment capabilities are evidence-backed
and separately scoped」/「participant descriptors are limited to financial role,
verified payment capability, authority and availability」；`parties.ts`—— 纯类型 +
zod schema，无 IO、无凭据、无 runtime）：**

- **三族证据分立（separately scoped 的机制化）**：发送方能力 = wave 1 能力记录的
  只读引用（`providerId + connectionId + revision`，本模块**不重建**该记录）；接收方
  能力 = `PayswapVerifiedRecipientEvidence`（本模块）；参与方能力 =
  `PayswapParticipantCapabilityEvidence`（本模块）。三族是三个 schema、三个来源、
  三个 authority —— 任何一族都不得充当另一族的证据；结构断言（电池持有）：wave 1
  记录不可变换/收编为任一参与方记录（doc 12 §3「must not become a generic provider
  marketplace」的 schema 层投影）。
- **verified-recipient 法则**（doc 12 §3 接收方行）：记录必须携带证据三元组
  `evidenceRef + source + verifiedAt` —— identity 与可接受的支付指令（acceptance
  条目）都从 provider/verified-recipient 边界产出；**用户/模型声明单独在场即
  unrepresentable**（superRefine：无证据三元组的记录拒绝）。acceptance 条目按
  rail 类别闭集结构化（class + 可选 provider 命名空间 detail + 可选
  currency/amount 边界），未知 rail 类不可表达。新鲜度：`verifiedAt +
freshnessBoundMs ≥ now` 才是可用证据 —— 过期证据是 unknown（与 eligibility 的
  stale 纪律同构；本模块只判新鲜度，不产生裁决）。
- **participant 法则**（P4 验收措辞的逐字落地）：描述符恰含四类字段 ——
  `financialRole`（闭集：`rail_bridge | settlement_participant`；发送方/接收方是
  intent 的当事人而非参与者，schema 层排除）、`verifiedCapability`（证据引用，
  指向该参与方自己的授权账户证据 —— 「no general service listing」）、`authority`
  （该参与方显式授予本路由的权限范围，结构化闭集）、`availability`（证据盖章的
  可用性事实 + 新鲜度；可用性不是资金托管、不是承诺）。name/reputation/rating/
  listing/描述性自由文本等「marketplace 字段」一律 strict 拒绝；能力永不从名字/
  列表/模型陈述推断（doc 12 §3 不变量）。
- **Money / rail / purpose 字形**：Money = `{ value: decimal-string, currency:
ISO-4217 ^[A-Z]{3}$ }` —— decimal string，永不 float（doc 04 §2.5 / doc 06
  §2.1）；intent 金额与 `maxTotalCost` 非负（refund/convert 的符号语义在 intent
  kind，不在 Money）。rail 引用 = 类别闭集（`card | bank | mobile_money | wallet
| cash | psp_internal | blockchain`）+ 可选 provider 命名空间 detail；`blockchain`
  类受 addendum §13 约束（钱包连接 ≠ 签名/花费权限，本 schema 不携带任何权限位）。
  PurposeCode = 闭集 code + 可选 free text —— **裁决只看 code，free text 永不参与
  裁决**（wave 4 的 purpose 约束裁决消费 code）。
- **无权威外溢**（P4 验收「no agent, model, plugin or participant listing grants
  financial authority」）：本模块 schema 无 grant/mint/submit/route/ledger 面，无
  凭据字段（秘密键形态在 schema 层不可表达）；结构性电池断言与 wave 1/2 同款。
  参与方记录被列出/被引用都不产生任何权限 —— 权限只在 P7 的 host 授权与执行权威。
- **波次边界**：本切片只落 contract 层（schema + 法则 + 电池）。intent 编译器、
  purpose/product/entitlement/beneficiary 约束裁决、broker `check_eligibility`
  接线、P4 套件的 CI yml 注册随 wave 4（PR #98 证据记录在案的缺口）；参与方图
  组装随 wave 4/compiler 所需证据 join；路由消费随 P5。

TL decisions 2026-11-26: PurposeCode v1 uses the eight-code set (family_support, business_payment, payroll, tax, education, medical, supplier_payment, other); availability has two evidence facts (available, unavailable); freshnessBoundMs is explicit and schema-required per record, with no module default.

**P4 wave 4 —— money-movement intent 编译器 + check_eligibility 接线（doc 06 §2.4
「NL financial intent compiler」+ doc 05 §9 版本化工具面演化 + PR #98 记录在案的
缺口；`packages/services/src/payswap/intent/`—— 纯确定性编译 + 进程内不可变
intent 注册表；无 IO、无凭据、无 provider 触达）：**

- **边界（doc 06 §2.4 逐字落地）**：自然语言理解是模型的活；金融语义是确定性
  代码。模型经 `compile_intent` 提交 **draft**（v1 params 不变；v2 additive 可选
  结构字段：kind / senderConnectionId / recipientId / rail / purpose / deadline /
  maxTotalCost / privacy / allowPartial / fxToleranceBps / minimumReliability）；
  编译器把 draft 与证据（sender = wave 1 能力记录；recipient = wave 3
  verified-recipient 证据）对齐，产出三值 union：`{kind:"intent", intent,
eligibilityQuery}` | `{kind:"clarification", requests[]}` | typed 拒绝。
  **物质字段缺失（kind/amount/currency/recipientId/senderConnectionId/purpose）
  = clarification 请求，不是 refusal；证据缺席 = typed 拒绝，不是 clarification**
  —— 二者永不混用（材料缺口可由操作者补，证据缺口只能由 provider 证据补）。
- **typed 拒绝闭集**：`intent_recipient_unverified`（recipientId 无 verified
  证据 —— doc 12 §3「user/model claims alone are insufficient」）、
  `intent_sender_evidence_unavailable`（sender 连接无能力记录，与
  eligibility_evidence_unavailable 同构）、`intent_amount_invalid` /
  `intent_currency_invalid`（Money 字形违规 —— decimal string，永不 float）、
  `intent_kind_unknown`（闭集外 kind）、`intent_rail_unsupported`（draft 声明的
  rail 不在 sender 能力记录的证据内 —— **用户 rail 偏好永不压过 provider 证据**，
  P4 验收逐字）、`intent_operation_unsupported`（draft 显式提名的 operation 不在
  sender 能力记录的证据内）。拒绝消息零凭据材料。
- **可发现性（First Windows MVP，2026-12-26）**：compile wire schema v2 的每个字段
  带 description（kind 闭集；托管收款提名 `collections.create`；自收款不带
  recipientId），且 `intent_operation_unsupported` 的两条拒绝臂都列出 sender 能力
  记录已证据的 operation id（仅操作名 —— 零凭据材料）。安装应用实测（`62494a59`）：
  裸字段名 + 不列证据操作的拒绝，使模型的提名被弃、intent 落到 read-half 操作
  （`directOperationDecision` 的腿逐字携带 `intent.operation`）而永不触达授权卡。
  法则 3/4 不变 —— 提名仍须有证据，映射 v1 不动；拒绝只是如实说出证据里有谁。
- **intent 形状**：doc 06 §2.1 `FinancialIntent` 的 P4 子集 —— intentId 由 host
  分配（UUIDv7；编译器不产 id 就不产 intent）；principal 来自 broker 已解析的
  会话（模型陈述永不是 principal）；sender 只携带 connected-account 引用 +
  capability revision；recipient 只携带 verified-recipient 引用；Money/purpose/
  sourceConstraints/constraints 按 wave 3 parties.ts 字形。intent **不可变**；
  注册表 revision 递增、历史保留、frozen views、stale 声明拒绝（wave 1 同款）。
- **eligibilityQuery 派生**：编译时从证据确定性地派生 `{ operation, connectionId,
constraints }`。kind→§6.1 操作 id 的**版本化映射表 v1（TL 决定 2026-11-26）**：
  `send → collections.read`；`collect → collections.read`；`sweep → payouts.read`；
  `refund → payment_objects.read`；`convert`/`review` 无已证 read-half 操作 →
  clarification（除非 v2 的可选 `operation` 字段显式提名，提名值必须在 sender
  能力记录内有证据，否则 typed `intent_operation_unsupported`）。rail 偏好只在
  sender 能力记录支持时生效。`check_eligibility` 的
  `{ intentId }` 解析到这份已派生的 query —— PR #98 记录的「intentId 解析到
  typed intent facts」缺口在此闭合。
- **broker 接线**（`bootstrap payswap-broker/dispatch.ts`）：新注入面
  `intentEligibilityReader(intentId)`（与 accountOverviewReader/accountDetailReader
  同门装配）；三码法则照旧最先行；intent 未知 → typed `intent_unknown`
  **（TL 决定 2026-11-26：intent 解析失败是新 typed 码 —— 三码法则只描述连接/模式
  状态，不复用）**；命中 →
  `evaluatePayswapEligibility` 的 answer union 原样作业务 data
  `{kind:"eligibility", answer}`；clarification 作 `{kind:"clarification", requests}`
  业务 data **（TL 决定 2026-11-26：wire 面先行，elicitation UI 随后续切片）**。wire 形状单一事实源进
  `operations.ts`（broker 与插件共用，永不漂移）。六操作闭集不扩。
- **约束 schema 补全（PR #98 记录的另一半）**：wave 1 的
  `payswapCapabilityRestrictionSchema` 增加可选结构化形
  `allow?/deny?/min?/max?`（doc 05 §4 形状；decimal string）；query 侧约束维度
  增加 purpose/product/entitlement（beneficiary = 既有 recipientKind 维度）；
  裁决法则不变（记录无该类结构化数据而 query 携带 → 逐类 typed
  `eligibility_constraint_unevidenced`）。
- **无权威外溢**：编译器不铸造 grant、不路由（P5）、不提交（P7）、不写 ledger
  （P7 证据账本切片接手持久化 —— 进程内注册表是 P4 的 wire 面，边界如实记录）；
  intent/clarification/eligibility 任何答案都不是授权（doc 12 §2.2）。结构断言
  与 wave 1/2/3 同款。

**P4 wave 5 —— blockchain/wallet 约束证据（addendum §13 边界的 schema 层投影；
`packages/shared/src/payswap/chain.ts` —— 纯 schema + 纯函数；无 IO、无密钥材料、
无链上写面、无链表发明）：**

- **四族证据分立（§13.1「separate capabilities, not one crypto provider」的家族
  层投影）**：wallet address-control 证据是**第四族**，住独立模块、携带独立
  source 闭集（`address-proof-of-control`），与 wave 3 三族（sender 能力记录 /
  verified-recipient / participant）互不充当对方证据、互不可变换 —— 结构断言
  与 wave 3 同款延伸到四族。
- **canonical network identity（§13.3/§13.4）**：`{namespace, reference}` 形状
  （CAIP-2 对齐、namespace 无关 —— 不钉任何链表，链专属词汇随 adapter 切片且
  只从 provider 证据来）；canonical 字符串形 `namespace:reference`。
- **address proof-of-control（§13.2 逐字落地）**：记录必须携带 challenge 绑定
  证据（challengeId + evidenceRef + source + verifiedAt）、address、canonical
  chain id、freshnessBoundMs。成功连接**只证明挑战期内对该地址的控制** —— schema
  层不含也永不添加任何 spending/allowance/mandate 字段；seed phrase /
  private key / mnemonic 类字段 strict 拒绝（结构性禁令 —— §13.2 MUST NOT 的
  schema 投影）；拒绝与消息零密钥材料。
- **chain 约束维度**：eligibility query constraints 增加 `chain` 维度（值面与
  其他维度同纪律 —— 自由字符串；canonical 字形由本 wave 的
  `payswapCanonicalChainIdSchema` 承载，供 wallet 证据与未来 rail-detail 校验
  消费）；capability restriction kinds 闭集增加 `"chain"`（结构化 allow/deny
  照旧裁决 —— 通用逐维法则不变：记录无该类结构化数据而 query 携带 → typed
  `eligibility_constraint_unevidenced`，unknown ≠ optimistic）。
- **rail detail 联动（wave 3 已有的 schema 投影收紧点，本 wave 只记录法则）**：
  `class:"blockchain"` 的 rail detail 应为 canonical chain id 字符串 —— 校验
  随 compile-face 切片（wave 3 的 superRefine 保持原样，不在本 wave 收紧）。
- **无权威外溢（§13.3/§13.5）**：本 wave 不产 adapter 面、不产签名/广播/提交
  面、不产链表、不产 connector 实现 —— 它们各自随 §13.1 契约切片落地；P7
  authorization/reconciliation 门原样有效。结构断言与 wave 1–4 同款。

**P4 wave 6 —— 区块链约束尾部 + wallet 关联记录（P4 验收句剩余子句的 schema 层
投影：intent/eligibility 的 `token` / `wallet` / `destination` / `contractOperation`
/ `feeCap` / `finality` 维度 + 同名 restriction kind + wallet 关联记录；无 IO、无
密钥材料、无链上写面、无链表发明）：**

- **约束维度尾部（验收逐字点名；addendum §13.3 grant 字段表的 eligibility 面投影）**：
  eligibility query constraints 在 `chain`（wave 5）之后增加六个维度 —— `token` /
  `wallet` / `destination` / `contractOperation` / `feeCap` / `finality`。值面纪律
  与兄弟维度同款：token / wallet / destination / contractOperation / finality 是
  自由字符串（链专属词汇不发明 —— canonical 形由证据与 adapter 切片承载）；
  `feeCap` 是 gas/fee 上限的**最小单位非负整数**字符串（BigInt 安全，与 amount
  同形 —— 共用 min/max 界限裁决）。闭集不变：未点名的键照旧 strict 拒绝。
- **kind = 维度键（等值法则）**：capability restriction kinds 闭集增加**同名**六个
  kind。引擎按 `r.kind === dimension` 匹配 —— kind 字符串必须与维度键逐字相等，
  所以多词维度以 camelCase 入闭集（`contractOperation` / `feeCap`）；kebab 变体
  （`contract-operation` / `fee-cap`）不是维度键，照旧拒绝。`rate-limit` 是无对应
  维度的历史 kind，照旧合法（只能作状态 blocker 出现 —— query 无该维度）。
- **feeCap 走界限裁决**：引擎的界限裁决分支从「仅 amount」扩为「amount 或
  feeCap」；amount 的默认消息逐字不变（wave-2 行为不回归）；feeCap 越界的默认
  消息为 `constraint 'feeCap=…' below/above the evidenced minimum/maximum …`，
  命中 → ineligible + `{kind:"feeCap"}` blocker（typed）。
- **TL 决定（gate 复核可否决 —— 否决即改本块 + 电池行）**：
  (a) **`network` 不另立维度** —— canonical chain id（`namespace:reference`）是
  eligibility 面的网络身份承载形；§13.3「chain ID plus independently verified
  network identity」里的「independently verified」是证据来源属性（来自 provider /
  connector 证据，不是声明），不是第二个约束键；链专属网络分类词汇
  （mainnet/testnet 之类）不发明。
  (b) **`gas` 不另立维度** —— 验收「gas/fee」与 §13.3「gas limit, maximum fee/
  priority fee or other chain-specific fee ceiling」收敛为 `feeCap` 一个上限
  维度（gas limit × 单价在证据/adapter 层收敛为 fee 上限）；intent 侧的用户
  成本上限是既有 `maxTotalCost` —— 两个不同事实，不互替。
  (c) **「stale balances/quotes」不在 P4 建模** —— 余额/报价观测记录随
  connector / P5–P7 切片住 wallet 证据族（provenance-bearing，不并入 PSP 账户
  注册表）；过期法则已由引擎 `eligibility_evidence_stale` + 各记录
  `freshnessBoundMs` 覆盖（诚实边界，不是维度）。
  (d) **intent 形状不新增 blockchain 字段** —— draft 的可选约束位会造成「省略即
  放行」（模型/用户可略去 token 维度从而绕开 unsupported-asset 拒绝）；所以
  blockchain rail 下 chain / token / destination 的 materiality（缺失 →
  clarification）必须随 compile-face 切片（P5）整体落地，本 wave 不半做。
  chain 经既有 `rail.detail`、fee 上限经既有 `maxTotalCost` 已在 intent 形状
  上；其余维度的 law 住在 eligibility 面。
- **typed 拒绝表达（验收尾句「unsupported assets … unsupported contract
  operations return typed refusals」）**：不新增拒绝码 —— 记录无该类结构化证据
  而 query 携带 → 逐类 typed `eligibility_constraint_unevidenced`（消息点名
  维度；unknown ≠ optimistic）；provider deny / allow 未中 / 越界 → ineligible
  - 该维度 kind 的 blocker。「wrong-chain addresses」= `chain` 维度（wave 5）
    与 `wallet` 维度并列、各自被证据裁决（不引入跨维度逻辑 —— 每个携带维度都
    必须被证据覆盖并通过）。proof of wallet ownership / recipient control /
    sanctions/compliance / route eligibility 仍是各自独立的事实（本 wave 不合并
    任何两者）。
- **wallet 关联记录（验收「wallet-address association and proof-of-control are
  bound to the authenticated PaySwap principal and workspace」；§13.2「may
  associate a verified public address with the authenticated PaySwap
  principal/workspace」）**：`payswapWalletAssociationSchema`（strict）
  `{kind:"wallet-association", wallet:{address, chainId}, principalId, workspaceId,
proof:{evidenceRef, source, verifiedAt, challengeId}, freshnessBoundMs}` —— 把
  `{address, canonical chain id}` 绑定到 `{principalId, workspaceId}`，`proof`
  与第四族控制证明的 proof 子记录同形（引用产生该绑定的 challenge —— §13.2 的
  challenge 含 intended address 与 chain/network context）。principal 是 broker
  已解析的会话 principal（模型陈述永不是 principal）。**关联 ≠ 授权（§13.2
  「A successful connection proves only control of the address for the
  challenge」的绑定层投影）**：记录零权限位、零额度、零 allowance ——
  spending permission / token allowance / contract-call authorization /
  financial mandate 的任何字段位（signingPermission / spendingLimit /
  allowance / mandate 之类，顶层或嵌套）strict 拒绝；签名/花费权限只来自 P7
  host 授权。关联记录**不是第五族证据**、不充当任何一族的证据，也不被任何一族
  充当（互不充当断言延伸到关联记录）。关联的存储 / 查询 / 生命周期随
  connector / P5 切片 —— 本 wave 只落 law 形状。
- **无权威外溢（§13.3/§13.5）**：本 wave 不产 adapter 面、不产签名/广播/提交
  面、不产链表、不产 connector 实现、不铸 grant；P7 authorization/
  reconciliation 门原样有效。结构断言与 wave 1–5 同款。

**P5 wave A —— intent seam 接线半（compile_intent 数据路径 + 双缝注入 + bridge intent
ops；doc 06 §2.4 compile face + doc 05 §7/§9 + PR #98 记录在案的缺口；shared
intent-codes / eligibility-query（新建）+ operations compile wire union +
account-reader-bridge intent ops —— wire 形状、闭集与桥协议单一事实源；无 IO、
无凭据、无 provider 触达）：**

- **compile wire union（operations.ts 单一事实源）**：`compile_intent` 的 wire 响应
  data = 三臂 union `PayswapIntentCompileData`（broker 与插件共用，永不漂移）——
  `compiled`（host 分配 intentId + no-secrets 意图投影 `PayswapIntentCompiledSummary`
  - 编译器派生 `eligibilityQuery`）/ `clarification`（P4 wave 4 形状复用）/
    `refused`（intent 拒绝码闭集）。compile 与 check 的分界（normative）：compile
    回答「意图被编译成什么 / 缺什么材料 / 为什么被拒绝」，check 回答「编译产物对
    连接证据的裁决」—— compile 的 refused 永不是三码连接/模式法则，check 的
    `intent_unknown` 永不是 compile 的拒绝码。dispatch 数据半在三码法则判定
    enabled + opted-in 且状态实读后咨询双缝（`intentCompiler` +
    `intentEligibilityReader`）；缝抛错 = `internal_error`（接线法则住 broker
    CONTRACT「P5 wave A 落地」段）。
- **intent-codes / eligibility-query 单一事实源**：七枚 intent typed 拒绝码闭集
  （intent_recipient_unverified / intent_sender_evidence_unavailable /
  intent_amount_invalid / intent_currency_invalid / intent_kind_unknown /
  intent_rail_unsupported / intent_operation_unsupported；消息零凭据材料）自 P4
  wave 4 的 services intentCompiler.ts 迁入 shared `intent-codes.ts`；
  `payswapEligibilityQuerySchema` + `PayswapEligibilityQuery` 同步迁入
  `eligibility-query.ts`。services re-export 保持 P4 导出面不变（intentCompiler 经
  `../eligibility/eligibilityEngine.js` 的导入原样；eligibilityEngine re-export
  shared；eligibility-answer.ts 同款纪律）。成员资格永不复制：任何新增 arm 必须
  先扩 shared 表；拒绝语义裁决仍住 services —— shared 只承载数据形状。
- **bridge intent ops（request 消息闭集恰四 op）**：`overview` / `detail` 之外新增
  `compile_intent` / `check_intent_eligibility`（strict zod）。intent 请求携带
  sessionId hint 原样跨进程（桥不裁决 —— broker dispatch 的三码法则照常先于
  reader）；intent 响应的 clarification / refused / `intent_unknown` 同为**值** ——
  桥不吞 intent 语义（compile/check 的拒绝永不是 reader_error）；服务端 intent
  face 缺席（未接线）对已过形状校验的请求答诚实 `reader_error`（配置事实，
  不静默）。draft 深度校验内嵌 `payswapIntentCompileParamsSchema`；intent 值
  schema 镜像 TS unions（compiled/clarification/refused 三臂 + check 面）；15 s
  缺省预算与 op 缩放照旧。
- **no-secrets 投影法则（`PayswapIntentCompiledSummary`）**：只投影操作者/模型
  确认编译结果所需事实（kind / amount / purpose / operation / recipientId /
  sender `{providerId, connectionId}` / rail? / deadline? / maxTotalCost?）；
  **永不**投影 principalId、sender capabilityRevision、registry revision 等宿主
  内部标识。services intent 的 senderAccountRef 含 principalId —— 恰因如此
  **永不**上 wire；完整 intent 是宿主注册表的私有权威数据（account-connection
  投影面同一纪律）。
- **scope / `intent_unknown` 法则（缺席即不披露）**：intent 注册表进程本地
  （desktop main，A2 接线），scope = (principalId, workspaceKey) 由 host 从已解析
  会话解析；未知 intentId 与跨 scope 访问同答 `intent_unknown` —— absence is
  not disclosure（不区分「不存在」与「不在本 scope」，不泄露存在性）。sessionId
  是 resolve-not-assert 上下文（§8 已解析 hint 的透传；§8.1 resolver 端口照旧
  workspace-key-only；context 永不作为身份断言返回）。
- **诚实边界（2026-11-29 A2 落地后更新）**：bridge-client 双缝绑定 + intent
  runtime（desktop main，registry 进程本地）已随 A2 切片落地（services CONTRACT
  「P5 wave A2」；broker CONTRACT「P5 wave A2 落地」）；elicitation UI 与
  discover_routes 消费随后续 P5 切片；六操作闭集不扩；P7 authorization/execution
  门原样有效。结构断言与 wave 1–6 同款。

**P5 wave B —— route contract schema（单意图路由候选的形状层；`packages/shared/src/payswap/route.ts`（新建）—— 纯 schema + 纯函数；无 IO、无凭据、无 provider 触达、无候选生成/裁决逻辑 —— 生成与裁决法则住 services 确定性 evaluator 切片；register 首优先级第二项「the route contract and the pure deterministic route evaluator」的 schema 半）：**

- **taxonomy 闭集（验收「direct, conditional and multi-leg participant routes」）**：kind 三臂 `direct` / `composed`（多腿 participant 组合）/ `conditional`（携带未满足前置条件的候选 —— 展示面永不标可执行）。同一 candidate schema 以 kind + preconditions 表达三分类，不立第二 schema（TL 决定，gate 复核可否决）。
- **route candidate 形状**：routeId 由 host 铸造（UUIDv7 —— 「无 host id 就不产 route」与 intent 同款）；`intentId` 字符串引用已声明 intent（scope 绑定由 services evaluator 依注册表执行 —— schema 不携带 scope，wire 面不泄露 scope 内部标识，A2 no-secrets 投影同款）；`legs` ≥ 1 的有序 DAG —— 每 leg 携带 legId、`dependsOn`（legId 集合，环 = 结构非法）、payer（principal+connection 只读引用）、payee（verified-recipient 或 participant 引用 —— 三族证据分立延续，互不充当）、rail（`class[:detail]`，blockchain 保留 canonical chain id detail）、providerOperation（§6.1 操作 id）、amount（Money，decimal string）、`feeCeiling`?（Money）、本 leg 独立 `eligibilityQuery`（`payswapEligibilityQuerySchema` 逐字复用 —— 「every leg independently passes the same eligibility function used by the executor」的 schema 承载；leg 永不携带第二套约束形状）。
- **immutable routeFacts（验收「no route can silently change the original beneficiary, amount or purpose」）**：candidate 携带 `routeFacts` = 原 intent 的（recipientRef, amount, purpose）逐字拷贝；消费面/evaluator 比对拷贝与注册表内原 intent —— 不一致 = 装配错误，typed `route_mutates_original`（schema 先钉形状，裁决随 evaluator 切片落地）。
- **participant offer 与 commitment 分立（验收「participant offers are proposals until explicitly accepted」）**：offer 记录 = participant 引用（wave 3 parties schema 逐字复用；能力永不从名字/列表推断）+ `legIds`（该 offer 承担的 leg 引用）+ `compensation`（Money，显式 —— 参与方补偿永不隐藏）+ `evidenceRefs`（capability/availability 证据引用，缺席 = 结构拒绝）+ `status` 闭集 v1 单值 `proposed`。acceptance/commitment 状态机随 P7 授权切片整体落地，本 wave 不半做（P4 wave 6 (d) 同款纪律）；offer 在册 ≠ 同意，列出永不产生权限（parties.ts 无权威外溢法则原样延续）。
- **evidence snapshot 锚（验收「reproducible from versioned evidence snapshots」）**：candidate 集以纯数据 snapshot 描述符锚定 —— `{senderCapabilityRevision, recipientEvidenceVerifiedAt, registryRevision}`；reproducibility 法则 = 同 snapshot + 同输入 → 同候选集（evaluator 无时钟、无随机 —— id 铸造在纯核外）。snapshot 漂移 → 候选重算，永不静默复用 stale 候选（新鲜度裁决随 evaluator 切片）。
- **typed 拒绝闭集 v1（五枚，gate 复核可否决；成员资格永不复制 —— 新增 arm 必须先扩本表）**：`route_intent_unknown`（缺席即不披露 —— 与 `check_intent_eligibility` 同语义：不区分不存在/跨 scope/会话不可解析）、`route_sender_evidence_unavailable`（直连基线前置证据缺席；消息零凭据材料）、`route_recipient_unverified`、`route_dependency_cycle`（legs DAG 环 = 结构非法）、`route_mutates_original`。`route_offer_unbacked` 不另立码 —— offer 无证据引用是 schema 结构拒绝（装配错误 → 抛出），不是业务裁决面（与「重复 intentId = 装配错误」同门）。
- **no-write 与闭集延续**：本 wave 无提交/执行/ledger 面，无 provider 触达（P7 authorization/execution 门原样有效）；`discover_routes` 的 bridge op 与 broker 装配不在本 schema 半 —— 六操作闭集不扩，消费面随后续切片（A2 诚实边界原样）。估时字段命名 `estimatedCompletionMs?`（estimate —— 验收「estimates are distinguished from actual fees」的同款纪律延伸到时间）。
- **TL 决定（gate 复核可否决）**：(a) conditional 与 composed 同 schema（见上）；(b) leg `feeCeiling`（Money）与 intent `maxTotalCost`（route 级总上限）分立 —— 两个不同事实，不互替；与 eligibility `feeCap`（gas/fee 上限，最小单位整数字符串）三分 —— 各自语义不混；(c) routeFacts 拷贝是唯一防漂移锚 —— 不引入「引用即绑定」的第二机制。

\*\*P5 确定性 route evaluator（wave C1；doc 12 §5 语义 + handoff §6 的裁决法则；
`route/routeEvaluation.ts` —— 纯确定性求值，无 IO、无凭据、无 provider 触达、无时钟）：

- **输入 = schema 合法候选 + 逐腿 eligibility 答案**：`evaluatePayswapRoutes({
candidates, offers, eligibilityAnswers, now })` —— candidates/offers 是
  `route.ts` 的 schema 形状；eligibilityAnswers 是 wave 2 引擎对每腿
  `eligibilityQuery` 的回答（腿与答案按 legId 对齐）。引擎不做发现（发现是
  composer 的活），只裁决已提交的候选。
- **完整性裁决先行（每候选独立，typed blocker 而非整体拒绝）**：
  - `dependsOn` 引用不存在的 legId → blocker 码 `route_dependency_dangling`；
    dependsOn 成环 → `route_dependency_cycle`（共享码）；
  - `kind: "direct"` 恰一腿且无依赖；违反 → `route_shape_invalid`；
  - **原意图不可变**：direct 腿 amount ≠ routeFacts.amount（或货币不一致）→
    `route_mutates_original`（共享码）；composed 腿合计 ≠ routeFacts.amount →
    同码；leg 货币 ≠ routeFacts 货币 → `route_currency_mismatch`（无 FX 证据
    字段 —— 跨货币腿在 FX 证据法则落地前 fail-closed，additive 码）；
  - offer 引用不存在的 legId → `route_offer_unknown_leg`（additive）。
- **eligibility 集成（同一契约治理执行）**：每腿必须有 wave 2 引擎的回答；缺席
  → blocker 码 `route_eligibility_missing`（fail-closed：无答案 = unknown，绝不
  视为可行）；回答 `refused` 或 `eligible: false` → 该腿 blocker（refused 臂携带
  引擎 refusal code 进 note）。
- **承诺态是事实不是拒绝**：被 offer 的腿（legId 在某 offer 的 legIds 中）状态
  恒为 `proposed`（schema 闭集）→ 候选的 `commitmentsOutstanding: true` —— 路由
  不得呈现为可执行，但这是**事实字段**，不是 blocker（doc 12 §7「an offer is not
  a commitment」；P7 负责承诺/授权）。
- **成本法则（verified facts，零估计）**：`cost.legsTotal` = Σ 腿 amount；
  `cost.feeCeilingTotal` = Σ feeCeiling（缺席 = 不计）；`cost.compensationTotal` =
  Σ offer compensation。全部 exact 运算（minor-unit 整数字符串 + BigInt），币种
  与 routeFacts 一致（不一致已被完整性裁决挡下）。
- **排序法则（确定性，零 tie-break 歧义）**：feasible 者先；同 feasible 按
  total（legsTotal + feeCeilingTotal + compensationTotal 的 minor-unit 和）升序；
  再按腿数升序；再按 routeId 字典序。direct 候选标 `baseline: true`（handoff §6
  「Always calculate the direct-route baseline」—— baseline 是事实标注，不是排名
  优惠）。
- **answer 形状**：`PayswapRouteEvaluation`（strict）：`{ now, verdicts[] }`，
  每 verdict = `{ routeId, kind, baseline, feasible, commitmentsOutstanding,
blockers[], cost{}, legs[] }`（legs = 逐腿 `{legId, eligibility: "eligible" |
"ineligible" | "refused" | "missing", blockerNote?}`）。空候选 = 空 verdicts +
  无 baseline（诚实空，非错误）。
- **无权威外溢**：evaluator 不发现、不提交、不授权、不写账 —— P6 opportunity
  discovery 与 P7 授权消费它的 verdicts；verdict 不是授权（doc 12 §2.2）。

**legId 连接键法则（2026-11-25 评估器首跑暴露）**：`eligibilityAnswers` 以 legId 为
连接键 —— 因此**一次评估调用内的 legId 必须跨候选全局唯一**。composer 铸造路由
时以 routeId 为前缀铸造 legId（如 `"<routeId>:leg-1"`），同一调用内绝不碰撞；
碰撞时候选共享同一答案槽位 = 未定义行为（composer 契约，battery 断言唯一性）。

\*\*P5 route discovery composer（wave D1；handoff §3「direct baseline + composed alternatives」

- doc 12 §4 的无执行者纪律；`route/routeDiscovery.ts` —— 纯确定性枚举，无 IO、无凭据、
  无 provider 触达、无时钟）：

* **输入**：`discoverPayswapRoutes({ intent, senderRecord, recipientEvidence,
participants, now })` —— intent = wave 4 的 `PayswapFinancialIntent`（不可变原点）；
  senderRecord = wave 1 注册表的最新能力记录；recipientEvidence = 已验证接收方证据
  （acceptances 携 rail + 可选 currency/bounds）；participants = 参与方能力证据数组
  （kind: participant-capability，financialRole 携 rail_bridge 等角色）。全部来自
  权威来源 —— 模型/agent 输出不是输入证据。
* **direct baseline 先行**：sender 记录中 intent.operation 状态为 enabled/available
  且接收方 acceptances 覆盖 intent rail class（或 intent 无 rail → 接受任意一类）→
  mint direct 候选：恰一腿零依赖，amount = intent.amount（不可变原点法则 —— 绝不
  改额/改币/改受益人/改目的），legId = `<routeId>:leg-1`（legId 连接键法则），
  routeId = `direct:<intentId 前缀>`。direct 腿的 eligibilityQuery 由 intent +
  sender record 派生（operation + connectionId + constraints: currency + purpose +
  recipientKind=verified-recipient）。sender 记录缺席 / 操作 unavailable 或
  restricted / 接收方 rail 不覆盖 → **无 direct 候选**（不是 refusal —— 是枚举
  事实，evaluator 的 verdicts 里不会有 direct 行）。
* **composed 候选枚举（deterministic 配对）**：对每个 rail-bridge 参与方，其
  availability.status = "available" 时，枚举（senderRail, recipientRail）对 ——
  senderRail = intent rail class（或 sender 记录里 enabled 的 rail class），
  recipientRail = 接收方 acceptance 的 rail class，且 senderRail ≠ recipientRail。
  每对 mint 一个 composed 候选：两腿 —— 腿 1 = sender → participant（senderRail，
  amount = intent.amount），腿 2 = participant → recipient（recipientRail，
  amount = intent.amount），腿 2 dependsOn 腿 1；legId = `<routeId>:leg-1/2`；
  routeId = `composed:<participantId 前缀>:<intentId 前缀>`。participant 的
  compensation 尚无证据 —— **不 mint offer**（offer 是 wave D2 的提案面，需要
  participant 显式接受；composer 只产候选 + availability 事实）。
* **typed 拒绝（整体发现面）**：intent 未知（composer 不查 —— 由调用方传，缺失
  即类型错误）；sender 记录缺席 → `route_sender_evidence_unavailable`；接收方
  证据缺失/acceptances 空 → `route_recipient_unverified`（共享码）。**候选数为零
  不是拒绝** —— 是诚实空（evaluator 空 verdicts + null baseline）。
* **确定性枚举序**：direct 先于 composed；composed 按参与者 participantId 字典序；
  同参与者按 (senderRail, recipientRail) 字典序。routeId 前缀保证全局唯一 legId
  （连接键法则）。
* **输出**：`{ candidates: PayswapRouteCandidate[], offers: [] }`（wave D1 无 offer；
  offer mint 随 D2 提案面），直接可喂 evaluator（wave C1）。
* **无权威外溢**：composer 不评估（evaluator 的活）、不授权、不提交、不写账；
  候选是提案 —— 绝不可执行（doc 12 §4「没有自治执行 agent」）。

**leg payer schema widening（2026-11-30，composer 首跑暴露）**：`payswapRouteLegSchema.payer`
原为 sender-account-ref 单形 —— composed 路由的第二腿（participant → recipient）的
payer 是参与方，schema 无法表达。widen 为与 payee 同一 union（verified-recipient |
participant-capability | sender-account-ref）—— handoff §5「每腿识别 payer 与
payee、参与方角色」的字面要求。direct 腿 payer 仍是 connected-account（电池钉住）。

**实施记录**：`route.ts` 的 `payswapRoutePartyRefSchema` 扩展 sender-account-ref
（三形 union），`payswapRouteLegSchema.payer` 改用该 union —— direct 腿 payer 形状
由电池钉住（connected-account）。

\*\*P5 wave D2 —— participant offer 生命周期（handoff §7「offers and commitments are
distinct」+「an offer is not a commitment」；additive schema + services 注册表）：

- **offer 状态闭集扩为三态**（additive；旧 "proposed"-only 数据原样可解析）：
  `proposed | accepted | declined`。proposed = 已发现未答复；accepted = 参与方
  明确接受（P5 证据级 —— P7 的 principal-bound 授权是另一回事）；declined =
  参与方拒绝（无 PaySwap 使用其账户/资金）。
- **offer 注册表**（`route/offerRegistry.ts` —— 进程内不可变，同 intent/capability
  注册表纪律）：keyed by (participantId, routeId)；`accept`/`decline` 是状态迁移
  面（proposed → accepted/declined；terminal 态再迁移 = typed 拒绝）；registry
  保留历史、frozen views。
- **evaluator 语义扩展**：`commitmentsOutstanding` = 存在覆盖本路由腿的 offer 仍处
  proposed（accepted 不再 outstanding —— 全部 accepted ⇒ false）；覆盖腿的 offer
  declined → 路由 infeasible + blocker `route_participant_declined`（参与方拒绝 =
  该组合变体死亡，不是 unknown）。

\*\*P5 wave F —— 生产 intent 证据解析半（2026-11-30；handoff §4「Resolve the principal
from the authenticated PaySwap session … Never accept model-supplied principal
identity or capability evidence」的生产落地）：

- **缺陷史**：wave A2 起桥/运行时/引擎全链路已法则证明，但 desktop 生产装配
  （`desktopPayswapBootstrap.ts`）从未供给 `intentResolvers` —— `intentRuntime`
  恒 null，桥对 compile/check/discover 三面恒答 reader_error。装配层证明
  （测试注入 resolvers）被误当成了生产接线。
- **resolved scope 跨桥（法则 A）**：§8.1 的权威会话 oracle 住 agent protocol host
  （`createPayswapSessionScopeResolver` —— readiness + 记录直查），desktop main
  没有会话 oracle。因此 **解析在 agent host 侧发生、结果跨桥**：桥的三个意图请求
  携 `resolvedScope: { workspaceKey, principalId }`（由 agent host 的 seam 绑定处
  调 §8.1 resolver 得出；null → seam 不发桥请求、直接答 intent_unknown ——
  absence is not disclosure）。desktop 的 intent runtime 以**已解析** scope 为
  principal 来源（`resolvePrincipal(sessionId)` 退役为 resolvedScope 直读）。
- **principalId 的来源**：P4 wave-4 法则是「principal = 已认证会话的主体」。
  agent host 侧的权威主体是 **ZCode 用户身份**（单用户桌面 = 本机账户主体；
  §1.6.3 的 server-principal 模型在 server 部署下接管）。bridge 的 resolvedScope
  携 `principalId` = agent host 解析出的 principal 标识；desktop 永不从 sessionId
  hint 猜 principal。
- **sender capability 的生产来源**（法则 B）：desktop main 的**账户运行时**就是
  wave 1 注册表的读取半 —— `resolveSenderCapability(connectionId)` = 按连接读回
  现取最新能力记录（`getOverviewData` 的验证读 + 类别读 = 推导输入；读回
  auth-failed/unavailable → null —— 引擎的 evidence-unavailable，不编造）。
- **recipient evidence 的生产来源**（法则 C）：**没有权威接收方证据存储**。
  verified-recipient 证据来自 provider 读回或 participant 证据面 —— 两者都没有
  「按 recipientId 查证据」的生产存储。生产 resolver 恒答 **null**（编译器 typed
  `recipient_evidence_required` —— 诚实拒绝，不伪造证据）。接收方证据存储是
  P5 wave G（Worker A）的交付；在其落地前 compile 恒拒 —— 这比 reader_error
  诚实一个量级（业务拒绝 vs 配置错误），且是真实产品法则：无证据不编译意图。
- **participants 的生产来源**：同上 —— 无生产存储，恒空数组（honest enumeration）。

\*\*P5 wave W —— 生产接线修复（2026-12-01 TL 审计缺陷关闭；法则 A 的落地半）：

wave F 的**法则文本**已合并（上文），但三个生产消费面从未实现它 —— 装配层/选项面
声明 ≠ 缝被消费（P4 wave 4 intentEligibilityReader 缺陷的同款第三次复发）。审计
在 main @ ea65d7c2 发现并修复：

- **缺陷 1（两跳丢缝）**：wave E 把 `routeDiscovery` 写进了 boot/server/spawn-wiring
  三个 options 面，但 `spawn-wiring.ts` 的 `ensureBooted` 条件 spread 漏转发（boot
  永远收不到），`server.ts` 的 `createPayswapBrokerDispatch` 构造漏传（dispatch
  永远看不到）—— `discover_routes` 恒答三码拒绝。修复：两跳同名转发 + 行为级
  （Linux 真实链）与源级（AST 调用点）双证明。
- **缺陷 2（生产工厂从未接线）**：PR #114 交付了生产 resolver 工厂 + 直接构造
  runtime 的电池，但 `installDesktopPayswapConnections`（真实 desktop main 装配）
  不接受也不供给 `intentResolvers` —— 生产 `intentRuntime` 恒 null，桥对三个意图
  面恒答 reader_error（WW6 行为行在 base 实测复现该 reader_error）。修复：bootstrap
  选项面增补 `intentResolvers`/`intentRuntimeOptions` 同名转发；`main/index.ts` 供
  给生产工厂（`getAccountService` 延迟解引用受监督运行时）。
- **缺陷 3（法则 A 未实现）**：`resolvedScope` 只存在于本文，不在任何代码 —— 桥
  请求只携 `sessionId`，host 无 principalId 来源，desktop 工厂的 `resolveScope`
  回调无生产实现。落地（本 wave）：
  - **桥 wire**：三个意图桥请求必携 `resolvedScope {principalId, workspaceKey}`
    （strict；缺/形违例 → 请求非法静默忽略）。
  - **agent host 构造**：§8 步 (4.5) 的解析 outcome（`resolvedSession.workspaceKey`）
    经 dispatch 请求（`PayswapRequestContext.workspaceKey`）下传到入口 seam 绑定处；
    seam 构造 `{ principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID（host 编译期铸造的
本地桌面主体 —— 单用户桌面 = 本机账户主体；§1.6.3 server-principal 模型在
server 部署接管）, workspaceKey: context.workspaceKey }` 跨桥。workspace outcome
    缺席（disable 撤销臂等）→ 不发桥请求、直接答 intent_unknown / null（absence
    is not disclosure）。
  - **services 直读**：intent 运行时 compile/check/discover 增补可选 `resolvedScope`
    参数 —— 在场即 principal 来源（`resolvePrincipal(sessionId)` 退役为 fallback，
    A2 注入双的测试面）；隔离判定由该 scope 决定。
  - **desktop 工厂**：`resolveScope` 降为可选 fallback（生产装配省略 —— desktop
    没有会话 oracle，恒 null = fail-closed）。
  - 波及事实：桥面 resolvedScope 为必携后，「null scope 跨桥」不存在 —— null-scope
    的 intent_unknown 法则住 agent host seam（不发桥请求）与 services fallback 两处。

\*\*P5 wave W 审计追加 —— 缺陷 4（生产 sender 记录丢能力旗，2026-12-01 实测发现）：

wave G 电池首次经**真实装配 + 生产工厂**端到端驱动 compile（此前的 wave F 电池用
注入 sender 记录，弱断言 `some enabled|available` 被 balances.read 掩盖）——实测
抓到：`createPayswapProductionIntentResolvers` 把 `detail.evidence` 散在 derive
输入**顶层**，而 `derivePayswapCapabilityRecord` 读 `input.outcome.evidence` ——
Stripe 能力旗（collections.read/payment_objects.read 等）**从不进生产 sender
记录**（compile 恒答 `intent_operation_unsupported`）。已修复（evidence 进
outcome）并让 WG4 全链行（compile → check → discover 出 direct baseline）在
真实装配 + 生产工厂 + wave G 注册表下变绿。

\*\*P5 wave G —— 接收方证据注册表（2026-12-01；法则 C 的 wave G 交付）：

- **store**：`desktop main 的进程内不可变注册表`（`recipientEvidenceRegistry.ts`
  —— intent/capability 注册表同纪律）：`declare` 恰是
  `payswapVerifiedRecipientEvidenceSchema` 的 strict 校验（证据三元组在場才成
  记录 —— parties.ts 法则 2），同 recipientId 再声明 typed 拒绝（不可变），
  `resolve(recipientId)` = 记录或 null（缺席由编译器/引擎裁决，不编造），
  `listRecipientIds` frozen 审计面。无 IO/时钟/凭据。
- **生产接半**：`createPayswapProductionIntentResolvers` 增补可选
  `recipientRegistry` 依赖 —— `resolveRecipientEvidence` 从表现取；注册表缺席
  → 恒 null（诚实缺席）。`main/index.ts` 构造注册表（与连接装配同生命周期的
  单写者）并经工厂供给。
- **编译链结果**：注册表在场的已验证接收方 + 现取 sender 记录 → compile 答
  **compiled**（不再恒拒）；陈旧证据（verifiedAt 越 freshnessBoundMs）→ 编译器
  typed 刷新拒绝（编译器裁决，注册表不复制）；check 面答引擎裁决；discover 面
  答 routes 臂（direct baseline 先行 —— D1 法则）。电池 WG1–WG4 全链证明。
- **显式边界（诚实记录）**：注册/修订的**用户面**（Settings → recipients）是
  P8 的交付；落地前生产注册表由 host API 面填充，桌面冷启动为空表 = 编译面
  诚实的 recipient 拒绝（absence is not fabrication）。**无新 provider 读**：
  接收方证据的 provider 读回面（如 Paystack transfer-recipient 读）需要官方
  文档检索日期在案（docs 站 Cloudflare-403 在案 —— 检索不可 dated 即不可
  pin，不可编码），随 P8 的 recipients/beneficiaries 面一并交付。

**P5 route-correctness addendum（2026-12-01；TL1 handoff §2 强制修正 —— P6 依赖前置）：**

- **确定性抗碰撞 routeId / legId 法则（`route/routeDiscovery.ts`）**：
  - 废止 8 字符前缀拼接（`direct:<intentPrefix>` / `composed:<participantPrefix>:<intentPrefix>`）—— 该形状漏掉 `recipientRail` 导致同参与方双轨碰撞，且 UUIDv7 同毫秒前 8 位与同前缀参与方均会碰撞。
  - 改为完整候选身份元组的 SHA-256 确定性哈希（无时钟、无随机、纯同步 `node:crypto`）：
    - direct：`direct:<sha256(JSON.stringify(["direct", intentId, senderRail]))>`；
    - composed：`composed:<sha256(JSON.stringify(["composed", intentId, participantId, senderRail, recipientRail]))>`；
    - 每条腿 `legId = "<routeId>:leg-<n>"`，跨所有候选全局唯一。
  - 枚举序维持不变：direct 先于 composed；composed 按 `participantId` 字典序、同参与方按 `(senderRail, recipientRail)` 字典序。
- **本金移动与增量经济成本分离 + 币种一致性法则（`route/routeEvaluation.ts`）**：
  - `PayswapRouteVerdictCost` 显式分立六项金融量（全部 exact BigInt 十进制，零浮点）：
    - `principalAmount`（原意图义务本金 `routeFacts.amount.value`）；
    - `grossLegVolume`（各腿流量合计，同步保留 `legsTotal` 等值字段以兼容既有消费面）；
    - `feeCeilingTotal`（证据支撑的费用上限合计）；
    - `compensationTotal`（参与方显式提案的补偿合计）；
    - `fxCostTotal`（证据支撑的换汇成本合计，单币种为 `"0.00"`）；
    - `totalIncrementalCost`（完成路由的增量经济成本 = `feeCeilingTotal + compensationTotal + fxCostTotal`）。
  - **排序键修正**：feasible 先 → **`totalIncrementalCost` 升序**（永不把多腿 `grossLegVolume` 重复计入本金惩罚组合路由）→ 腿数升序 → `routeId` 字典序。
  - **币种一致性与 FX 证据 fail-closed**：每腿 `amount`、`feeCeiling` 与覆盖该路由腿的 offer `compensation` 币种均须与 `routeFacts.amount.currency` 一致；币种不同时必须存在显式、未过期的 FX 换汇证据（`fxConversions`），缺席 → `route_currency_mismatch`、过期 → `route_fx_evidence_stale`、非法/冲突 → `route_fx_evidence_invalid`，且外币数值**永不**静默加总进本币成本字段。
  - **跨候选 offer 隔离**：属于同批内其他候选合法腿的 offer 不得污染无关候选的 `route_offer_unknown_leg`；引用任何候选均不存在的腿或跨路由悬挂的 offer 仍拒绝 `route_offer_unknown_leg`。
  - **安全边界不变**：原意图受益人/金额/用途不可变、逐腿独立 eligibility 裁决、offer 仍为提案、零 provider 写操作或执行权威。

\*\*P6 wave V1 —— verified inbound 协议门（2026-12-01；TL1 handoff §4「Implement the
P6 verifyInbound gate」；`shared/src/payswap/protocols/verify-inbound.ts` 类型半 +
`services/src/payswap/protocols/verification/` 实现半 + `host.ts` 的
`verifyInbound` 门）：

- **结局七臂闭集**：`verified | invalid | stale | expired | replayed |
unsupported | unable-to-verify`（shared verify-inbound.ts —— 法则 1）。每臂
  reasonCode 是导出常量数组的成员（闭集；新增先扩表）。**未知/不支持永不转成
  verified**；结构非法消息在适配器 translate 层 typed 拒绝（`refused` 臂），
  永不进入验证裁决。
- **verified 只能由宿主铸造**（法则 2）：`translateInbound` 的结局 union 没有
  verified 臂；验证证据注册表（`verification/verificationEvidence.ts`）沿用
  结算证据权威的不可伪造性纪律（WeakSet 对象身份 + freeze + randomUUID
  attestation；克隆/序列化往返/另一实例一律不采信）。**验证证据 ≠ 结算证据**
  —— 本注册表证明「进站凭据在宿主信任规则下验证成功」，结算事实仍只出自 P3
  证据权威（P7 接管签发）。
- **信任上下文是宿主装配的**（法则 4）：`createPayswapProtocolTrustContext` ——
  x402 网络 allowlist（CAIP-2 `eip155:<n>`；去重排序冻结）；**ap2 / mpp 可验证
  集在类型级为空**（`readonly never[]`）—— 权威验证材料缺席的协议 refuse 该
  能力，不实现投机验证路径（handoff §4「Where authoritative verification
  material is unavailable, refuse the affected protocol capability」）。生产
  缺省 = 空 allowlist —— 全部 x402 验证答 unable-to-verify 直到操作员显式
  provision（`protocolRuntime` 的 `trustContext` 依赖）。
- **x402 exact/EVM eip3009 = wave V1 的完全验证轨**（facilitator /verify 的
  宿主半）：EIP-712 域（name/version = 宿主广告的 accepted.extra；chainId =
  网络 eip155 前缀；verifyingContract = accepted.asset）+ EIP-3009
  TransferWithAuthorization 结构哈希 → secp256k1 ecrecover（采纳审计依赖
  `@noble/curves` 1.9.7 + `@noble/hashes` 1.8.0 —— 已在 lockfile 的传递依赖
  升格为 @zcode/services 直接依赖；不发明替代算法）→ 恢复地址与
  authorization.from 逐字一致（大小写无关）。裁决序：信任上下文 → 窗口
  （宿主时钟秒；validAfter ≤ now < validBefore —— 窗外 stale/expired，先于
  签名恢复，不烧重放 nonce）→ 签名 → requirements 广告绑定（match，不消费）
  → 授权身份（network+from+nonce）peek + 原子消费（replayed 先于消费裁决）
  → 验证证据签发。verified 结局携带挑战关联（challengeId/expiresAt/
  consumedAt）与宿主验证证据引用。
- **MPP wave V1 = 显式 typed 非验证边界**：本门做权威 challenge 关联裁决
  （registry 新增只读 `peek` —— 不燃烧）后按 rail 分派：stripe SPT →
  `unsupported / verification_is_provider_write`（SPT 验证是 provider 调用
  —— P7 前禁止，P3 法则原样）；evm/tempo → `unable-to-verify /
rail_verifier_not_provisioned`（rail 密码学验证器未 provision —— refuse 而
  非投机）。两种结局都**不消费 challenge**（信任材料就绪的后续 wave 可再验）。
- **AP2 wave V1 = `unable-to-verify / trust_anchors_not_provisioned`**：SD-JWT
  签发者锚未 provision；信任上下文类型级拒绝 provisioning。keyless
  checkout_hash 完整性仍由适配器结构面强制（P3 F9 法则不变）。
- **两面孔共享单次身份**：`handleInbound`（P3 会话面，challenge-consumed +
  credential:"unverified"）与 `verifyInbound`（P6 信任门）消费同一 challenge
  注册表 —— verified 后 handleInbound 答 protocol_challenge_consumed，反之
  verifyInbound peek 到 consumed 答 replayed。**消费 ≠ 认证**（P3 法则 4
  原样）。
- **challengeRegistry 只读观测面**：新增 `mpp.peek(challengeId)` 与
  `x402.peekCredential(credentialDigest)`（法则：不消费、不改状态 —— 重放
  裁决在不燃烧诚实 challenge 的前提下进行）。
- **无权威外溢**：verifyInbound 不执行、不签收据、不触 provider；生产装配
  返回面仍只有 `protocolHost`（电池钉住）；适配器无 verify 方法（验证器住
  services，经信任上下文注入宿主）。
- **验证电池**（`payswap-verify-inbound.test.ts`，18 用例；RED 17/18 于
  unmodified base）：真 secp256k1 EIP-3009 签名的 verified 路径（含单次消费
  - 两面孔互斥）；改载荷 / 错签名者 / 未 provision 网络 / 过期窗口 / 未生效
    窗口 / 从未广告的 requirements / 陈旧协议版本 / 不支持 scheme / 缺必填
    claim / 跨协议载荷复用 / 非凭据载荷 —— 全部 typed；MPP 重放（peek 裁决）/
    篡改回显 / 未知 challenge / 过期 challenge；AP2 unable-to-verify；验证证据
    不可伪造（克隆/往返/异实例）；装配无外溢。

\*\*P6 wave O —— multi-intent opportunity 引擎（2026-12-01；TL1 handoff §3 Work
packages A/B/C；`shared/src/payswap/opportunity.ts` 契约半 +
`services/src/payswap/opportunity/opportunityEngine.ts` 生成/裁决半 +
`intentRuntime.discoverOpportunities` 编排半）：

- **原义务不可变（WP-A）**：obligation ref 是已声明 intent 的只读投影
  （intentId + revision + payer/beneficiary party key + amount + purpose +
  factsDigest 快照锚）；机会永不改写谁欠谁、金额、用途或 principal/workspace
  —— netting 只描述履行原义务的另一种结算方式，fulfillmentProof 以 exact 十
  进制等式逐字证明（"net 60.00 + offset 40.00 = obligation 100.00"；等式不成立
  = 构造错误）。
- **party key 命名空间（WP-A 的身份法则）**：payer party =
  sender.principalId；beneficiary party = recipient.recipientId；对方匹配要求
  **字符串精确相等**（obl1.beneficiary === obl2.payer 且反向同）—— 保守、
  确定性、无身份推断。**诚实边界**：桌面 = 单主体 scope（§8 已解析 principal），
  同一 workspace 的 send 义务 payer 恒同 —— 方向相反的义务对在桌面结构性缺席
  （诚实空集）；多主体净额在 server 部署（P7）成立 —— 引擎按 party key 键定，
  引擎级电池以多主体输入证明 netting 法则，runtime 电池证明桌面 scope 的
  诚实空。
- **发现闭集（WP-B，wave O）**：bilateral*netting（同币种、方向相反的 send
  义务对；净额 = |X − Y| exact 十进制；等额互欠 = 全抵消 —— 零转移安排在
  route 契约「≥1 腿」形状下不可表达 → 诚实缺席，schema 演化随后续 wave）与
  cycle_clearing（三方**等额**环 → 全抵消；同上诚实缺席）。不等额环的净头寸
  结算、participant_assisted / conditional kind 的原生发现 = 后续 wave（形状
  已在 kind 闭集预留）。跨币种义务对不产候选（FX 证据法则随 P5 evaluator 的
  route_currency_mismatch / route_fx*\* 码 fail-closed）。
- **同一金融法则栈（WP-B/C 的无第二权威纪律）**：结算候选是 P5
  `PayswapRouteCandidate` 形状（routeId = `netting:<sha256(身份元组)>` —— 与
  P5 route-correctness 同一抗碰撞纪律），逐腿 eligibility（引擎注入解析器，
  同一 wave-2 引擎裁决）、货币一致、分立成本、确定性排序全部由同一
  `evaluatePayswapRoutes` 裁决 —— 不立第二金融权威（handoff §5 Worker C）。
- **五态分类（WP-B）**：mathematically_possible → evidence_supported →
  feasible → awaiting_acceptance（proposed offer 覆盖结算腿）→
  unavailable（settlement 不可行 —— typed `opportunity_settlement_ineligible`，
  route 级码住在 settlement verdict 里）。证据缺席的义务对 = 引擎诚实缺席
  （不产 unavailable 伪候选）。
- **经济学（WP-C）**：economics = {currency, baselineTotalIncrementalCost
  （各原 intent 直连执行的 totalIncrementalCost 之和）,
  settlementTotalIncrementalCost（结算 verdict）, grossSavings（exact，可为负
  —— 负值 = `opportunity_not_beneficial` typed 码，仍诚实呈现）,
  transfersAvoided}。baseline 缺席（直连不可行）→ economics null（诚实不可
  比）。tradeOffs 是引擎产出的确定性说明串（savings / 转账数 / 待接受事实）
  —— 永不模型生成。
- **排序确定性**：state 优先序（feasible > awaiting_acceptance >
  evidence_supported > mathematically_possible > unavailable）→ grossSavings
  降序 → transfersAvoided 降序 → opportunityId 字典序；重复输入 → 逐字相同
  输出（id 与排序都是输入的纯函数 —— 无时钟/随机）。
- **编排半（单注册表，无第二意图存储）**：`intentRuntime.discoverOpportunities`
  —— scope 法则与 discover_routes 同款（未知 id / 跨 scope / 会话不可解析 =
  intent_unknown，absence is not disclosure）；同 scope 全部已声明 intent 中
  wave O 只取 kind send（其余诚实不参与）；逐 intent 直连 baseline 经既有
  P5 composer/evaluator（单次发现的证据瞬时记忆化同款）；<2 send intents =
  诚实空集（wire `{kind:"opportunities", opportunities:[]}`，非拒绝）。
  opportunityId/settlementRouteId 均为身份元组 SHA-256（64-hex，无截断）。
- **无权威外溢**：引擎不发现 intent（输入是已声明集）、不授权、不提交、不写
  账 —— 机会是提案（handoff：P6 只发现与评估，不执行；P7 拥有授权与协调执
  行）。机会的 **broker/plugin wire 面**（六操作闭集不扩）随 P6 gate PR 决
  策 —— 本 wave 的生产缝 = intentRuntime（desktop main 装配内可达）。
- **电池**（`payswap-opportunity-engine.test.ts`，10 用例；RED 10/10 于
  unmodified base）：净额发现（净额腿 + exact 履行证明 + economics + strict
  wire schema）；party key 不匹配 / 跨币种 / 证据缺席 → 诚实缺席；eligibility
  缺席 → unavailable（fail-closed）；proposed offer → awaiting_acceptance；
  负 savings → not_beneficial；baseline 缺席 → economics null；确定性（重复
  输入逐字同输出 + 64-hex id）；typed 拒绝（<2 intents / 非 send kind）；无
  权威外溢；runtime scope 法则 + 桌面诚实空 + wire schema。

\*\*P6 wave V2 —— 全协议密码学验证 + 受控意图映射门（2026-12-01；handoff §4 的完
成半；`services/protocols/verification/ap2MandateVerifier.ts` +
`mppEvmVerifier.ts` + `verifyInboundGate.ts` + registry 的 `ap2` face）：

- **AP2 mandate.checkout.1 = ES256 真实验证**：compact JWS `checkout_jwt` 严格
  ES256（ECDSA P-256 + SHA-256，IEEE P1363 64 字节）—— 验证实现 = Node 内置
  审计 `node:crypto`（`createPublicKey` JWK + `verify` ieee-p1363），零新第三方
  依赖。信任锚闭集 = 宿主装配的 P-256 公钥 JWK（组装面**拒绝私钥字段 `d`**）；
  未知签发者 → `invalid / unknown_trust_anchor`；`alg ≠ ES256` →
  `unsupported / algorithm_unsupported`；宿主时钟裁决 `exp`/`nbf`（expired /
  stale typed）；独立复核 `checkout_hash == base64url(sha-256(checkout_jwt))`
  （`digest_mismatch`）；mandate `iss` 与 JWT `iss` 错配 → `binding_mismatch`。
  mandate 引用（`issuer:jti` 或 checkout_hash）经 registry 新 `ap2` face 单次
  消费 —— 重放 → `replayed / mandate_already_consumed`。
- **MPP evm+session voucher/close = EIP-712 真实验证**：钉住的
  `EVM Payment Channel` v1（域 name/version/chainId/escrowContract 来自已签发
  challenge 的 JCS request）+ `Voucher(bytes32 channelId,uint128 cumulativeAmount)`
  → 采纳审计依赖 `@noble/curves` secp256k1 ecrecover + **低 s 检查（EIP-2 防
  延展）** → 恢复地址 ≡ 宿主装配的 `evmChannels` 锚 `authorizedSigner`（大小写
  无关）。未登记通道 → `unable-to-verify / rail_verifier_not_provisioned`（不
  烧 challenge）；签名无效（错签名者/改金额/高 s）→ `invalid` **且不烧**
  challenge（电池证明三次无效后诚实凭据仍可验证成功）。验证成功才原子消费
  challenge。stripe SPT 与其余 rail 的 typed 边界原样（wave V1）。
- **受控意图映射门 `admitVerifiedIntentDraft`**（handoff §4 的结构锁）：只有
  本宿主验证注册表真签发、对象身份通过校验、protocolId 与 untrustedPayloadDigest
  逐字匹配的 `verified` 结局才可进入信任意图映射路径 —— 未验证
  （validated-untrusted-proposal / challenge-consumed unverified / 任何
  invalid/expired/stale/replayed/unable-to-verify/refused 臂）、伪造
  `kind:"verified"` 对象、跨宿主复制的 `verificationEvidenceRef`、跨协议篡改
  → 全部 typed `inbound_not_verified`。adapters/agents 类型面根本无法铸造可被
  本门采信的结局（对象身份 = 宿主进程内能力）。
- **信任上下文扩展**：`ap2.trustedIssuers`（P-256 公钥锚）与
  `mpp.evmChannels`（chainId + escrow + channelId + authorizedSigner）加入宿主
  装配面；缺省仍全空 fail-closed。

\*\*P6 wave V3 —— 准入绑定（admission binding，2026-12-02；TL2 交接评审 finding A
的安全纠正；`verifyInboundGate.ts` 的 `admitPayswapVerifiedInboundIntent` +
`verificationEvidence.ts` 证据记录扩展 + 三协议验证臂 + MPP voucher 验证器
`cumulativeAmount` 回显）：

- **主体只从注册表重构**：admitted 的 `subject` 一律由宿主验证证据记录
  （`subjectKind` + 结构化 `subjectClaims`）重构 —— 调用方结局对象上的
  `outcome.subject` 是不受信输入，任何值（包括伪造主体）都不影响准入结局；
  证据记录缺 `subjectClaims` 或 `subjectKind` 未知 → fail-closed
  `inbound_not_verified`。
- **实质材料随验证快照**：三协议验证臂在 `issue` 时把该协议签名认证过的实质
  声明存入证据记录（x402：`authorization.value` + `accepted.asset` +
  `authorization.to`；MPP evm：签名 voucher 的 `cumulativeAmount`；AP2：SD-JWT
  选择性披露使 closed mandate 的 checkout 条款对验证者不可见 —— v1 无
  material 声明，显式边界）。admitted 结局携带 `untrustedPayloadDigest` 与
  `verifiedMaterial` 快照，供下游路由事实与 P7 授权绑定锚定。
- **草稿映射裁决（同词表）**：`draft.amount` 与认证 amount（精确十进制值相等）、
  `draft.recipient` 与认证 beneficiary（大小写无关标识符相等）**同时存在且矛盾**
  → typed `inbound_draft_mismatch`；任一侧缺席 = 不矛盾（缺失字段由编译澄清与
  P7 exact grant 处理）。draft.currency 是 ISO-4217 本地结算币种，认证 asset 是
  链上资产标识 —— 不同词表，v1 不映射：认证资产由 admitted 的 `verifiedMaterial`
  携带供下游对账（记录的边界，不是沉默的洞）；purpose/description 无协议认证
  来源，同理不投机映射。

**P8 wave A —— 统一工作区概览读缝（2026-12-04；roadmap register P8「unified workspace read
seam」kickoff priority (1)；ADR-P2-1 / doc 05 §5–§6 只读法则原样）。** P8 首个 wave：把既有
P2/P3 证据背书读路径聚合为**一个版本化闭契约读面**（services 组合面；broker op + MCP tool

- 面板接线随 wave A2 的版本化闭契约 + broker admission 测试 —— provider 契约 §9：永不任意
  provider API 代理）。法则（normative；违反即实现缺陷）：

* **端口窄面（结构性无秘密）**：依赖恰 { listConnections, readOverview, now } —— 无凭据
  端口、无 provider 端口；一切读路径复用账户服务（P2/P3 法则原样 ——
  redaction-by-construction、auth-failed 类别短路、连接状态机写纪律都留在账户服务内，
  本面零重建）。
* **无 ID 聚合模式**：rows = listConnections 的全部连接（host 顺序）；仅 connected 连接
  触发 readOverview —— expired/revoked 是状态行（永不触达非 connected 凭据；revoked 永不
  携带 stale connected —— doc 05 §5 原样）。
* **显式 ID 模式**：逐 listed id 顺序调 readOverview（状态机归账户服务；行序 = listed
  顺序；unknown_connection 原样透传为 refused 行）。
* **行隔离**：逐行独立 —— 一行的失败（端口 throw → typed failed 行）永不影响其他行；
  账户服务的 auth-failed 类别短路只在单连接内部，原样保留在 detail 行的 data 记录里。
* **能力恰一法则**：detail 行 capability 恰一 —— evidence → {kind:"evidence"}、
  capabilityRefusal → {kind:"capability-gap", code}；两者双缺席 = 装配缺陷 → failed 行
  workspace_overview_capability_absent（永不伪造能力面 —— evidence, never claims 的对偶
  原样）；capability 只是摘要 —— 证据内部结构（capabilities/requirements）永不重上 wire。
* **数据原样透传**：detail 行 data = 账户服务四类别结果记录逐字复制（零重整形 —— 类别
  结局已 strict schema + redaction-by-construction；本面永不把 unavailable/refused 塌缩
  成空/零）。
* **无综合法则**：wire 恰 {schemaVersion: 1, generatedAt, rows}；无跨连接合计、无汇率
  换算、无类别合并 —— 行是唯一投影单元；行闭集 {detail, expired, revoked, refused,
  failed}（failed 是本面自身的 fail-closed 词表，恰两码 workspace_overview_row_failed /
  workspace_overview_capability_absent；refused 行的 refusal 是账户服务 typed refusal
  的逐字透传）。
* **装配 = 校验**：输出经 payswapWorkspaceOverviewSchema.parse 后返回（wire 面畸形即
  typed 抛错，不产半成品）；generatedAt 来自注入 now。
* **边界原样**：只读 —— 零 provider 写、零执行/授权面（§10 不变；execution_not_provisioned
  仍是执行面的诚实回答）；live activation 单独 operator 门控；Windows 唯一 MVP 验收
  目标。

**P8 wave A2 —— 统一工作区概览的生产接线（2026-12-04；formal TL1 handoff §3「P8-A2 —
immediate implementation package」/ §2 Finding D；P8 wave A 读缝原样消费，零重整形）。**
把 wave A 的 services 读面接到**真实桌面生产通路**（闭集 op → broker dispatch → reader
桥 → desktop main 受监督账户运行时 → MCP tool）。法则（normative；违反即实现缺陷）：

- **闭集不扩（N21 原样）**：工作区概览骑在既有闭集 op `get_account_overview` 上的
  **additive、版本化臂** —— 永无第七个 op（P6 wave 3A 的 `opportunities` 加性浮出同款
  纪律）。params v2 = v1 键不动 + additive 可选键 `workspace: { connectionIds?: string[] }`
  （strict）。`workspace` 缺席 = v1 行为逐字不变。
- **输入法则（单一事实源 = shared `payswapAccountOverviewParamsSchema`；broker admission
  测试逐行证明）**：
  - `workspace` 与 `connectionId` **互斥** —— 同时出现即 `request_invalid`（两个视图
    语义不可叠加；永不静默取其一）。
  - `connectionIds` 每项是非空字符串；清单长度 ≤
    `PAYSWAP_WORKSPACE_OVERVIEW_MAX_EXPLICIT_CONNECTIONS`（32 —— wire 行上限 128 的
    子集：每个 listed id 恰产一行）；越界即 `request_invalid`。
  - **重复 id = `request_invalid`**（文档化政策）：行与 listed id 1:1，同一 id 恰出现
    一次；重复是歧义输入，拒绝而非静默去重。
  - **模型永不自定访问范围**：params 里任何 principal / workspace / scope 键都是未知
    键 → `request_invalid`（strict schema 的结构性保证）。
- **三码法则优先（§7.3 原样）**：workspace 臂只在 live 状态**实读**为 enabled +
  opted-in 时被咨询；disabled / 未 opt-in → 三码拒绝，reader 永不触达（数据永不绕过
  opt-in 门）。
- **scope 法则（host 解析，永不下放 —— P5 wave F 法则 A 原样）**：workspace 臂**要求**
  host 解析的 scope `{ principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey:
§8 解析 outcome }` 跨桥（resolved-not-asserted）。无解析 outcome（disable 撤销臂）
  → 臂不可达（dispatch 先行拒绝）。桥请求携带 `sessionId` hint（透传、不裁决）+
  `resolvedScope` + 可选 `connectionIds`。
- **桌面 scope 门（原生桌面拓扑的 ownership 法则）**：desktop main 的桥 face 只在
  `resolvedScope.principalId` 等于本地桌面主体时应答 —— 它是本地连接仓的**唯一属主**
  （原生桌面拓扑里连接记录是用户级全局的：不存在 per-workspace / per-principal 的连接
  仓；P7 wave E 的多主体模型属 server 部署）。其它任何主体 → face 抛出 → 桥
  `reader_error` → dispatch `internal_error`（fail-closed、typed、零行、零披露；账户
  服务永不被触达）。本 face 的工作区隔离 = broker §8.1/§8.2 的 session → instance →
  workspace 绑定 + host 解析 scope 跨桥 + strict params；desktop 没有会话 oracle，
  永不猜（absence is not disclosure）。
- **账户服务仍是权威（零重复）**：desktop face 把 `createPayswapWorkspaceOverview`
  （wave A 服务，原样）经 `ensureRuntime()` 绑到受监督账户运行时的 listConnections /
  getOverviewData（每次调用现绑定 —— 键可用性变化后的重建运行时即被拾取，
  accountRuntimeWiring 法则 1 原样）；凭据/连接状态逻辑零重建；只有 connected 连接
  触达凭据（wave A 法则原样）。
- **broker 层 S2 保持**：无 ID 聚合且 rows 为空 → `not_connected`（「空清单是 S2 的唯一
  真话」原样）；显式 ID 模式照答 wire（所求 id 的 refused 行就是 typed 真话 —— wave A
  法则原样）。
- **wire 形状**：响应 data = `{kind:"overview", connections, workspace}`；`workspace` =
  `PayswapWorkspaceOverviewWire` 逐字（桥两端各校一次）；`connections` = 携带投影的行
  （detail / expired / revoked 行）按行序的投影 —— 显式模式永不列出调用方未请求的连接
  （absence is not disclosure）；workspace 臂永不附带 `account`。
- **桥法则（account-reader-bridge 法则 1–7 原样）**：新 op `workspace_overview` 加入闭集
  请求集；face 缺席 → 诚实 `reader_error`（配置事实可见，不伪装 timeout）；face 抛出 →
  `reader_error`；畸形值永不上端口；stub 再校一次；每呼叫有界时限 =
  `PAYSWAP_READER_BRIDGE_DEFAULT_WORKSPACE_TIMEOUT_MS`。
- **MCP tool（§7.1 1:1 结构映射）**：`payswap_get_account_overview` 的 inputSchema 宣告
  `workspace`（additive；v1 键不动）；描述明示：workspace 视图是多账户聚合面；行是
  typed 的 —— refused / unavailable / failed 行不是零或空；无跨连接合计、无汇率换算；
  `readOnlyHint` 原样。永不任意 provider API 代理（闭集版本化契约之外无面）。
- **失败语义**：reader 抛出 → `internal_error`（桥接失败类，§6.3）；永不答半成品或
  捏造的工作区。
- **边界原样**：只读 —— 零写操作、零执行/授权面；面板数据管线（Class A workspace 面板
  经本 tool 取数）随 A2 的面板半交付（同一闭契约，不另开数据通路）。

\*\*P7 wave E —— §6 服务端多主体旅程 + 参与方 grant 正向路径（2026-12-04；formal handoff §6
「two independently authenticated principals through a host-owned server context; per-
principal intent storage + provenance; host aggregation supplies only permitted intents;
genuine multi-party opportunity with per-party outcomes and per-party outstanding
offers/consents/authorizations; independent per-principal grants; zero provider writes;
desktop-supplied principal IDs cannot impersonate」+ §7 发行/授权法则；P7 kickoff 指令
2026-12-04；C13 参与方 fail-closed 的正向孪生）：

- **单一 host 侧旅程组合面（services journey/serverJourney.ts）**：
  createPayswapMultiPrincipalJourney 返回面恰 { declareIntent, discoverJointOpportunities,
  issueGrants } —— 结构无端口、无执行/授权面（零 provider 写；§10 原样；执行只属注入
  端口的 saga）。主体永远 host 解析（resolvePrincipal(sessionId) —— D4 法则原样）；
  旅程级 provenance 索引只由 declareIntent 供给（每个已声明 intent 记录 principalId +
  scope + sessionId + declaredAt）—— 聚合永不携带任意外部数据。
- **desktop 供出的身份不可冒充**：declareIntent 先过连接所有权
  （resolvePrincipalConnections(principalId) host 闭集）—— 草稿的 senderConnectionId
  不属于会话解析主体 → typed `journey_connection_not_owned`（不编译、不落库、零残留）；
  编译产物的 principalId 恒等于会话解析主体 —— 草稿永不供主体身份。
- **聚合只供给被允许的 intent**：旅程的 counterparty 读取半只枚举 provenance 索引内的
  registry 编译产物（scope 证明随行）—— V7 过滤法则（同主体忽略 / 非 send 忽略 /
  逐 intentId 去重）在组合面原样成立。
- **阶梯与逐方投影原样透传**：resolveParticipants/resolveParticipantOffers 注入后，
  outstanding 阶梯（awaiting_participant_offer → awaiting_participant_consent →
  feasible）与逐方行（桥参与方 projectedCompensation）在旅程面逐级可见 —— V8/V9/
  T-B1 法则不变；executable: false 锁全程不变。
- **consent ≠ authorization（发行门）**：issueGrants 先过发行门 —— opportunity 非
  feasible 或任一 party consentSatisfied false → typed `journey_consent_outstanding`、
  零铸造（§7 阶段非蕴含：同意不铸授权）。
- **独立逐主体 grant**：feasible 后对每个有结算腿的 payer（route 腿 payer =
  connected-account）经 P7-A 装配面铸造其净结算腿 grant（intent 绑定 = 其义务、
  workspaceId = 服务端 workspace 身份 —— gate workspace 过滤法则的消费面、source =
  该主体自己的 host 注册连接）；grant A 永不绑定 B 的意图（逐 tuple 断言）。
- **参与方 grant 装配面（grantAssembly.ts 扩展）**：assemblePayswapParticipantGrantMint
  —— participantId 必填（`grant_assembly_participant_required`）；tuple 无 intent 绑定
  （补偿 grant 永不是意图授权 —— P1.7 可选域缺席态）；腿幂等键由同一派生法则
  （payswapLegIdempotencyKey）按路由作用域伪绑定 {intentId: routeId, intentRevision: 1,
  factsDigest: "participant-compensation-bridge"} 派生（重试稳定、跨路由/腿不碰撞、
  与意图绑定键空间不混）；覆盖腿合计 == 绑定金额（exact 十进制）；拒绝码闭集
  grant_assembly_participant_required / \_empty_route / \_duplicate_leg /
  \_currency_mismatch / \_expiry_invalid。
- **saga 消费参与方 grant（findGreenParticipantGrant 覆盖法则原样）**：持自己 grant 的
  bridge 参与方其腿被懒惰授权并提交（授权身份 = 参与方自己的 authorizationId、键取自
  其 tuple —— 一主体的 grant 永不提交另一方的腿）；覆盖错腿的 grant fail-closed halt
  （腿不尝试、grant 不燃烧、独立腿继续 —— C13 语义的正向补全）。

\*\*P7 wave D —— 权威 provider 读回 + 对账 + 单一 append-only 阶段标记资金证据账本（2026-12-04；formal
handoff §7 stage 9-11「provider read-back / reconciliation / final evidence」+
execution-safety checklist「read-back and reconciliation use authoritative provider
evidence; financial records are append-only and traceable」；P7 kickoff 指令 2026-12-04）：

- **单一证据账本（services execution/evidenceLedger.ts）**：createPayswapExecutionEvidenceLedger()
  返回面恰 { append, records } —— 结构无 update/delete 面；append-only：追加与
  records() 都返回拷贝（外部变异永不泄漏进库）；每事件单调 seq（1 起），插入序即
  权威序。不是第二个账本：只记执行/读回/对账事实事件 —— 无余额、无头寸、无客户
  资金面；P1.7 grant ledger（授权事实）与本账本（执行事实）各司其职，永不合并，
  永不引入 custody/PaySwap 结算账本。
- **闭集事件词表（caller 不可扩）**：authorization-consumed / leg-submitted /
  leg-outcome / read-back / reconciliation-verdict；未知 kind → typed
  `evidence_event_kind_unknown`；每 kind 载荷键集闭合（缺/多字段、敌对枚举 →
  `evidence_event_payload_invalid`，零副作用）；stage 标记由 kind 派生
  （user-authorization / execution / provider-read-back / reconciliation），caller
  不可供 stage。拒绝词汇不入账：gate 拒绝 / 依赖环 / grant 拒绝（未消费）零事件
  —— 闭集里没有拒绝事件，未发生的事不产生资金证据。
- **阶段锚定 = 结构化的阶段非蕴含**：后阶段事件必须锚定在前阶段事件上 ——
  leg-submitted 需同 (operationId, authorizationId) 的 authorization-consumed；
  leg-outcome 需同 idempotencyKey 的 leg-submitted；read-back 需同 idempotencyKey
  的 leg-submitted；reconciliation-verdict 需引用在册 read-back 事件
  （readBackEventId = 其 seq）→ 缺锚 = typed `evidence_anchor_missing`。反向零
  暗示：消费无提交、提交无结局都是合法权威状态（无任何 API 能从前阶段推出后阶段
  已发生）。
- **saga 可选证据布线（executionSaga.ts）**：createPayswapExecutionSaga 增可选
  evidence 依赖 —— authorizeOnce 成功后追加 authorization-consumed、submitLeg
  await 前追加 leg-submitted、结局落定后追加 leg-outcome（at = input.now）；
  evidence 缺席时行为与 P7-C 完全一致（B/C 电池全绿保护）。
- **读回端口 host 拥有（execution/readBack.ts）**：
  PayswapExecutionReadBackPort.readBackLeg({ idempotencyKey }) →
  settled{providerRef, settledAt, settledAmount?} | failed{reason} | no-record |
  pending | unknown。**生产实现（P8 §2A，2026-12-08）**：execution/p8ReadBackPort.ts
  —— 经 P8 adapter 权威读回；provider/账户/对象引用全部取自 host 侧 durable 事实
  （规划存储的派发收悉引用 → 证据账本 ObjectId 兜底 → 无引用交 adapter 如实回答），
  引用或账户无法解析 = unknown，绝不猜、绝不查无关账户。端口缺席 → typed
  `evidence_readback_unavailable` 拒绝、零追加（无 adapter 即无读回，不猜 ——
  P2.2 读回缺席面同款纪律）。
- **金额对账法则（P8 §2B，2026-12-08）**：settled 读回**必须**携带 provider 实际
  结算金额与币种（read-back 事件可选 `settledAmount {value, currency}`；与
  leg-submitted 的 amount 同一形状闭合）。对账在裁决前比对：
  - 金额+币种一致 → settled（无矛盾）；
  - 金额或币种与 authoritative route leg 不一致 → settled + contradiction true
    （资金动了但错位 —— operator 必须介入，绝不静默）；
  - settled 主张**缺** settledAmount → indeterminate（不可判定的结算主张，
    绝不判 settled；保持开放可再对账）。
    本地 failed + provider settled → settled + contradiction true（资金效果在案）；
    local 提交主张 + provider no-record → no-provider-record + contradiction true；
    provider pending → open-pending；provider unknown / 端口异常 → indeterminate
    （read-back 事件照常入账，异常记 unknown 证据）。对账是纯读侧 + 追加 ——
    永不提交、永不写 provider。
- **unknown ≠ failed ≠ settled；provider response ≠ settlement**：local unknown 在
  权威 read-back 前保持 unknown；providerRef / RPC 收悉不是结算 —— 只有对账裁决
  settled（权威 provider 终局证据）才关闭；纯执行后账本零 read-back / 零 verdict
  事件（账本内无任何 settlement 主张）。open-pending / indeterminate 可重开
  （append-only 演进：新事件追加，旧事件逐字保留）；终结裁决（settled / failed /
  no-provider-record）后同键不再重问。

\*\*P7 wave C —— 协调执行引擎（saga，host 拥有的假 provider 端口）（2026-12-04；formal
handoff §7 stage 8「Execution runs only through the coordinated engine, per-leg
authorized」+ execution-safety checklist；P7 kickoff 指令 2026-12-04）：

- **saga 先消费 P7-B 资格门**：createPayswapExecutionSaga({ authority, ledger, port })
  的 executeRoute 先调用 evaluateExecution —— refused 原样透传（端口零触达、零消费）；
  execution_not_provisioned（链全绿）是唯一执行放行信号（gate 闭集永无 executed 形态 ——
  gate 不解锁任何执行能力；执行面只存在于注入端口的 saga）。
- **端口接口 host 拥有**：PayswapExecutionLegPort.submitLeg(submission) →
  submitted | failed | unknown；P7 无生产实现 —— 测试用内存 double；生产接线面缺席至
  operator 受控 live gate（§10）。
- **顺序法则**：拓扑（dependsOn）+ legId 确定性并列；依赖环 → typed 拒绝
  （execution_leg_ineligible / note dependency_cycle，零提交）。
- **授权 law**：每 payer 在其首腿提交前才 authorizeOperation（懒惰、原子消费、恰好
  一次，operationId 入账）—— 未尝试腿的 grant 永不提前燃烧；幂等键取自该 grant
  tuple 的 route.legs（绝不重算）；提交携带 authorizationId —— 一用户的 grant 永不
  提交另一方的腿；saga 期 grant 拒绝（TOCTOU）→ 在该 payer 首腿前 halt，端口零触达。
- **重试 = 同键**：端口按 idempotencyKey 去重 —— 同键重复提交可观察为同键、同一
  后果，绝非第二次资金效果；执行后再 run → gate 在 grants 阶段拒绝（grant_consumed）。
- **部分失败 halt**：失败/未知腿的传递依赖腿永不尝试；独立腿继续；已完成腿永不
  回滚（no blind rollback）；unknown ≠ failed —— 保持 unknown 待 P7-D read-back；
  typed halt 报告 completed / failed / unknown / notAttempted（+ grantRefusal）。
- **grant 匹配单一实现**：findGreenPayswapExecutionGrant（P7-B gate 与 P7-C saga
  共用同一匹配法则 —— 永不漂移；gate 行为不变，B1–B15 全绿保护）。

\*\*P7 wave B —— 单一 host 侧执行权威与执行资格门（2026-12-04；formal handoff §7 stage 7
「No component other than the host-owned execution authority may attempt execution」+
execution-safety checklist；P7 kickoff 指令 2026-12-04）：

- 单一执行权威：createPayswapExecutionAuthority({ ledger }) 是唯一可尝试执行的代码路径，
  只暴露 evaluateExecution —— 无 execute/authorize 面（结构无外溢：机会/排序/比较器面
  永不获得执行或授权面，agents/排名不能授予权威）。判定纯确定性：无 IO、无凭据、
  无时钟（now 注入）。
- 固定序前置链（fail-closed，只报首个失守阶段 —— 阶段非蕴含是一级验收属性：前一
  阶段失守绝不暗示后一阶段已裁决）：evidence → decision → consent → grants → legs；
  typed 拒绝码闭集 execution_evidence_missing / execution_decision_missing /
  execution_consent_outstanding / execution_grant_missing（携带 P1.7 reason：no_grant /
  grant_expired / grant_consumed / tuple_deviation）/ execution_leg_ineligible。
- 各阶段自行复导绿：永不信任 candidate.state（发现侧摘要）—— state 陈旧而事实全绿
  照常走完链条；executable:false 字面量锁是发现侧纪律，gate 不解锁任何执行能力。
- grants 阶段为**非消费前置**：只读 ledger.records() 推导 —— 对结算路由每个 payer
  （connected-account principal）要求 (principal, intentId, intentRevision, factsDigest)
  匹配、未消费、未过期的 grant；无义务对应的 payer fail-closed（补偿腿授权是 P7-C
  行）。消费仅发生在执行边界的 P1.7 authorizeOperation（P7-C）—— gate 永不燃烧授权。
- 完整绿链 → typed execution_not_provisioned（stagesPassed 全五阶段）：P7 无
  provider-write 端口；live gate 由 operator 单独控制（§10）—— 架构端到端证明
  不等于资金可动。
- 证据新鲜度复用 V12 法则 payswapPartyEvidenceFreshness（fresh/stale；不可解析 =
  stale，fail-closed）。

\*\*P7 wave A —— 意图绑定授权 grant 与生产装配面（2026-12-04；formal handoff §7
「Authorization is bound to the principal, intent, amount, currency, recipient,
route and applicable terms」+ execution-safety checklist；P7 kickoff 指令 2026-12-04）：

- **intent 绑定是一等绑定域**：授权 tuple 加性可选 `intent`
  {intentId, intentRevision, factsDigest}（strict schema；旧 P1.7 tuple 兼容），
  进入固定绑定比较序（首个偏差报告覆盖 intent）。绑定 intent A 的 grant 面对
  意图 B 的 presented tuple → `tuple_deviation`（firstDeviation "intent"）——
  跨意图 grant 互认即 §7 违规。
- **发行法则（fail-closed）**：为已准入意图装配的生产 grant 必须携带 intent
  绑定；装配面缺绑定 = typed 拒绝，不铸造。
- **幂等键绑定金融动作**：idempotencyKey = sha256(canonicalJSON([intentId,
  intentRevision, legId])) —— 同一动作（意图+修订+腿）的重试与再授权共享同键
  （重复提交安全），不同动作永不碰撞；键在铸造前推导，tuple 携键进 digest
  （无循环）。此法则统一 P7-B/C 的执行幂等语义。
- **装配面（services authorization/grantAssembly，单主体 mint 命令）**：产出
  mint 命令（非铸造 —— §1.3 单一铸造路径法则原样，铸造仍只经配对 minter）；
  拒绝码闭集 grant_assembly_intent_binding_required / \_empty_route /
  \_duplicate_leg / \_currency_mismatch / \_amount_legs_mismatch / \_expiry_invalid；
  腿合计 == 绑定金额（exact 十进制）、单币种；digest 由 payswapTupleDigest
  独立计算，ledger 端 digest 重算法则不变。
- **P1.7 机制钉死不变**：单铸造路径、host 分配 authorizationId/sequence、
  单次原子消费（grant_consumed）、过期拒绝（grant_expired）、principal/source/
  recipient/amount/purpose/route/fees/fx/expiry 全域 exact 绑定、上下文仅审计
  注记（旁路上下文永不改变裁决）。
- **可选域绑定法则（本轮发现并修复的 P1.7 缺陷）**：evaluatePayswapTupleBinding
  对可选域（fx / intent）缺省-缺省 = match；单侧在场 = 该域偏差
  （firstDeviation 命名该域）—— 绝不崩溃。现状对缺省 fx 直接 canonical 化
  undefined → PayswapCanonicalizationError（"undefined at $"）—— 任何无 fx 的
  tuple 无法完成绑定评估（功能性空洞：崩溃而非 typed 裁决）。RED 行 R4/R5 钉死。
- RED 证据（2026-12-04）：现状 tuple 无 intent 字段 —— 绑定比较忽略 intent
  （跨意图 grant 互认）、strict schema 拒绝 intent 字段、装配面与幂等键推导
  缺席（payswap-p7a-grant-assembly.test.ts 具名导入解析为 undefined → 全部
  not-a-function 失败 = 特征缺席）。

\*\*P6 wave T —— 正式交接 §3 mandatory production rows 补全（round-A audit 第 4 节 T-B1–T-B5；
2026-12-03；`shared/src/payswap/route.ts` offer 契约加性扩展 +
`services/src/payswap/opportunity/opportunityAssembly.ts` 过期裁决 +
`services/src/payswap/route/routeEvaluation.ts` capacity 裁决 + 引擎/跨主体电池补行）：

- **T-B1 expired offer（缺陷纠正 RED→GREEN）**：offer 契约加性可选 `expiresAt`
  （ISO 8601；缺席 = 无显式过期 —— §3 offer contract「Expiry and freshness」）。发现
  组装面以注入的 `now` 裁决：covering 候选中已过期（或 `expiresAt` 不可解析 =
  fail-closed）的 offer 从 evaluator 输入 / covering / 同意裁决 / V8 投影中剔除，
  typed 条件 `participant_offer_expired`（条件码闭集 +1，satisfied:false，
  subjectRef = participantId）显式披露，状态落 `expired_or_stale`（V9 阶梯 stale 最优先
  —— 失效承诺是时间事实，不是同意未决也不是 offer 缺席）；失效参与方不再重复触发
  cond:consent（expired 条件已披露同一事实）。注册表无时钟法则不变 —— expiry 只在
  发现面裁决，registry 生命周期面（declare/accept/decline）零改动。RED 证据：现状
  忽略 expiresAt，失效 offer 照旧 covering → awaiting_participant_consent + 投影在列。
- **T-B3 insufficient capacity（缺陷纠正 RED→GREEN）**：offer 契约加性可选
  `capacityLimit`（Money；§3 offer contract「Capacity or availability constraints」）。
  evaluator 对每张 covering offer：其覆盖腿合计（exact 十进制）超出 capacityLimit →
  typed blocker `route_participant_capacity_insufficient`，候选不可行（insufficient
  capacity 永不假装可全额覆盖）；覆盖腿币种与 capacityLimit 币种不一致 → 同码
  fail-closed（capacity 不可比需显式 FX 证据 —— 不发明换算）。边界：合计 == 上限 →
  可承兑（无 blocker）。补偿仍作为提案事实计入成本（与 declined 同款：披露归披露，
  可行性归可行性）。
- **T-B2 corridor mismatch（pin，无缺陷）**：V4 legIds 归属法则已保证 corridor 失配
  offer（legIds 属于其他走廊的路由）永不覆盖本走廊机会 —— 本波以引擎面行钉死
  （控制组：本走廊 offer → awaiting_participant_consent；对抗组：同 offer 进入另一
  走廊发现批 → feasible、无 participant_bridge 行、无补偿、无同意条件）。
- **T-B4 missing reliability（pin，无缺陷）**：无 reliability 证据的义务输入 →
  metrics.reliabilityBps === null（诚实缺席，永不 0）；部分在场 → 聚合只在场值取
  min（缺席不拖零）；排序面缺席 vs 在场 → 比较被跳过（tie 落 opportunityId）——
  缺席永不按 0 可靠性受罚。
- **T-B5 deterministic tie（pin，无缺陷）**：两个等价 participant_assisted 机会（除
  参与方身份外逐字相同）在生产发现面按 opportunityId 字典序全序排列，参与方枚举序
  不影响产出（composer 参与方排序 + 排序确定性），双实例同输入逐字同输出。
- **schema 仅加性**：offer strict object 只增可选字段（expiresAt / capacityLimit）；
  条件码闭集 +1（participant_offer_expired）；既有电池断言不破；`executable: false`
  锁与 V3–V12 法则原样。电池：引擎电池 3 行（T-B2/T-B3/T-B4）+ 跨主体电池 2 行
  （T-B1/T-B5）；RED = T-B1 + T-B3 于 unmodified main（其余三行 = 现状正确行为的 pin）。

\*\*P6 wave V12 —— 准入电池补全（admission battery completion，2026-12-03；正式 TL1 交接
§2/§5）：

- **陈旧证据缺陷（RED）**：准入门原只验证证据记录的对象身份/attestation/协议/digest/
  主体/草稿映射 —— `verifiedAt` 从不参与裁决：一个 verified 结局可在宿主时钟前进任意久
  后无限期重复准入（§2 对抗行）。纠正：宿主 `admitVerifiedIntentDraft` 以宿主时钟（唯一
  时间源法则照旧 —— 调用方不供时）裁决证据新鲜度，默认界
  `PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS = 600_000`（10 分钟）；超界 typed 拒绝
  `inbound_evidence_stale`（拒绝码闭集扩表新增成员）。新鲜度裁决仅在宿主面接线时钟时
  生效 —— 裸函数（纯映射核）不带时钟不裁决（P7 gate 接线时间的记录边界，非沉默的洞）。
- **重复准入语义（记录的边界，P7 保留）**：本波不引入 verify 证据一次性消费（同一新鲜
  证据在界内可重复准入）—— 材料绑定（amount/recipient 矛盾拒绝）已约束同证据的准入
  形状；凭证单次消费归 P7 exact grant 授权正题（与 awaiting_authorization 同一保留纪律）。
- **frozen admitted + 逐字材料 pin**：admitted 结局 Object.freeze（篡改抛错）；x402
  verifiedMaterial 恰为 EIP-3009 value/asset/to 逐字三元组 —— purpose/description 无认证
  来源，typed 缺席（不投机映射，V3 边界）。

\*\*P6 wave V11 —— 跨主体 outstanding 投影接缝（cross-principal outstanding projections，
2026-12-03；正式 TL1 交接 §3/§4/§6）：

- **接缝注入**：resolveParticipants（P4 rail-bridge 参与方证据读取半）+
  resolveParticipantOffers（V4 offer 注册表读取半）+ resolveCounterpartyIntents（V7 聚合
  读取半）同时注入时，§6 服务端多主体旅程的 outstanding 阶梯在运行时面逐级钉住：covering
  offer 缺席（参与方已在结算路由腿上）→ `awaiting_participant_offer`；proposed →
  `awaiting_participant_consent`（V8 投影按提案事实在列）；accepted → `feasible`（consent
  全真）；declined → typed `participant_participation_declined` 条件 + 同意未决态 + 投影
  撤销（V9 拒绝语义照旧）。executable 恒 false 字面量锁不变。
- **缺陷纠正（RED→GREEN）**：运行时聚合接缝此前有两处缺口 —— ① 未把 resolveParticipants
  的参与方传入机会发现（引擎 assisted-netting 的 `input.participants` 恒空）—— 跨轨对手
  义务对在运行时面永远无法形成桥协助结算路由；② 未把 resolveParticipantOffers 的参与方
  offer 传入机会发现（引擎 offers 输入恒空 —— discovery.offers 恒为空集，composer 法则 5
  永不 mint offers）—— V8/V9 的 offer/同意/拒绝阶梯在运行时面不可达。GREEN：participants
  与 offers 随引擎输入透传（一行生产纠正 ×2；引擎 face 法则不变）。
- **V7 无参与方 pin 的语义**：V7 电池不注入 resolveParticipants —— 路由腿无
  participant-capability 身份 → offer 缺席阶梯不触发 → feasible pin 诚实成立（不是豁免：
  参与方身份缺席 = 无补偿诉求面，非「无需补偿」）。
- **composer 桥归因法则（fixture 依据）**：rail-bridge 参与方仅经 composed 枚举进入
  路由腿（senderRail ≠ recipientRail 才枚举 composed —— 同轨直连不需要桥，composer 诚实
  跳过）；电池 fixture 以跨轨接收方证据（mobile_money，非 psp_internal）驱动 composed
  路由 —— 这不是豁免而是路由拓扑法则。桥协助结算的 opportunity kind 为
  `participant_assisted`（直连净额腿才是 `bilateral_netting`）。
- **FX 透传**：resolveFxConversions 原样透传引擎（V9 expired_or_stale 法则在引擎面已钉）
  —— 接缝不新增裁决。

\*\*P6 wave V10 —— 比较器边界完成（comparator boundary pins，2026-12-03；正式 TL1 交接 §5
mandatory rows 的电池完成；无缺陷 —— V6 的 typed 边界经评审已证诚实，本波补齐 §5 要求的
显式测试行与法则记录）：

- **非空未注册引用行**：pspEvidenceRef 非空但未注册/无法证明归属 → 存在性检查通过 →
  verdict `eligible` 恒 `presence-checked-provisional`，standing trade-off（「eligibility is
  provisional: evidence references are presence-checked only …」）在列；`authority-validated`
  在 verdict strict schema 面 fail-closed（不可表示）—— 未来引入该码位 = 法则变更 + 真实
  验证者生产者（§5.6 上游依赖显式化）。
- **跨走廊引用行**：comparator 无法区分引用归属/走廊真实性 —— 结果恒 provisional，
  `eligible` 永不蕴含已验证（§5 acceptance 原文）；类型契约即执行机制。
- **上游依赖显式化（记录的边界）**：签发者/完整性/scope/新鲜度/走廊真实性裁决归证据权威
  （协议验证栈 / P7；PSP attestation 权威不在 P6 范围 —— §10 无走廊就绪声明）；comparator
  无 IO/无时钟、`executable:false`、pspEvidenceRef 输入仍可选（V6 契约原样）。
- **生产消费面边界（法则记录）**：comparator 结果尚无生产消费面（desktop 无消费者）——
  首个消费面（P7+/P8）必须经 shared strict schema 解析，provisional 标记在类型面不可擦除。

\*\*P6 wave V9 —— 机会状态细分与拒绝语义（opportunity state distinctions & refusal semantics，
2026-12-03；正式 TL1 交接 §4「Define and enforce clear distinctions between …」的生产纠正；
`opportunity.ts` 状态闭集取代 WP-B 五态 + `opportunityAssembly.ts` 状态阶梯重排 +
`opportunityRanking.ts` 排序序同步 + 生产电池改钉与新增行）：

- **状态闭集（取代原五态，记录在案非静默）**：`mathematically_possible` / `evidence_supported` /
  `feasible` / `awaiting_participant_offer` / `awaiting_participant_consent` / `expired_or_stale` /
  `unavailable`。`awaiting_acceptance` 退役——其语义被 offer 缺席与同意未决两态取代（正式交接 §4
  明文区分「awaiting participant offer」与「awaiting participant consent」）。`awaiting_authorization`
  为 P7 保留阶段（§7 阶段分立：授权在发现面之后，本面永不产生授权——不设无生产者的枚举成员，
  法则记录为 P7 依赖）。
- **阶梯优先级（确定性重排）**：stale/expired（verdict blocker `route_fx_evidence_stale` 或未满足的
  `evidence_refresh_required` 条件）> 参与方 offer 缺席（可用且服务腿上无任何 covering offer）>
  参与方同意未决（proposed covering offer / commitmentsOutstanding / 未满足条件 / bridgeConsent
  未决）> verdict 不可行 → `unavailable`；全过 → `feasible`。expired_or_stale 与 unavailable 永不
  混用：staleness 是时间事实，unavailable 是证据/可行性事实（§4 分立）。
- **拒绝语义（T-C1，§4 mandatory test）**：covering offer 被 `decline` → 参与方已明确拒绝参与：
  新增 typed 条件 `participant_participation_declined`（satisfied:false，subjectRef = participantId），
  机会状态落 `awaiting_participant_consent`（拒绝是同意事实的否定回答——提案不可行但仍是同意
  面事实），partyOutcomes 该行 `consentSatisfied: false`、`canRejectWithoutFundUse: true` 原样。
  修复的缺陷：原实现中 decline 的 covering offer 在非腿引用路由（netting 面）上不触发任何门——
  机会可标 feasible，违反 §4「A participant's refusal invalidates the affected proposal」。
  拒绝方的补偿投影随拒绝撤销（declined ≠ proposed/accepted，投影缺席）。
- **逐行对账法则（T-C3）**：每行 (originalOutflow − originalInflow) == (netSettlementOutflow −
  netSettlementInflow)（exact，逐行）；全体行净额代数和 = 0（资金守恒）。对账失败 = 装配错误。
- **排序序同步**：`STATE_ORDER` 随闭集更新（feasible > awaiting_participant_consent >
  awaiting_participant_offer > expired_or_stale > evidence_supported > mathematically_possible >
  unavailable）——offer 先于 consent（§7 阶段序），确定性不变。
- **schema 仅加性/闭集换员**：状态闭集换员（−1 +3）；条件码闭集 +1
  （`participant_participation_declined`）；既有改钉行逐行更新（consent ×2 / engine ×1 /
  economics ×2），`executable: false` 锁与 V5/V6/V7/V8 法则原样。

\*\*P6 wave V8 —— 逐主体补偿投影（per-party compensation projection，2026-12-03；正式 TL1 交接
§3/§4「each party's proposed compensation / FX or provider costs it bears」的生产纠正；
`opportunity.ts` party-outcome schema 加性扩展 + `opportunityAssembly.ts` 投影接线 +
生产经济学/同意电池补行）：

- **逐主体补偿投影（own-currency 事实）**：partyOutcomes 的参与方行可选携带
  `projectedCompensation`（Money，参与方 covering offer 声明的补偿**逐字原币**——永不换币折叠、
  永不零缺省；engine 面 FX 归一化照旧只作用于 route 级 `compensationTotal`，两种面并存不互替：
  行面 = 参与方声明事实，aggregate 面 = 裁决币种归一量）。无 covering offer 的参与方 = 字段
  缺席（缺席 ≠ 免费服务——§3 zero-default 禁令）；主体行（payer/beneficiary/net\_\*）永不携带
  补偿投影（补偿只属于参与方）。
- **投影是提案事实，不铸同意**：proposed 与 accepted 的补偿同样投影（§4「its proposed
  compensation」）；投影不改变 V5 同意裁决——`consentSatisfied` 仍由 covering accepted offer
  逐腿归属裁决，proposed 投影行照旧 `consentSatisfied: false`。
- **多 offer 归并法则**：同一参与方的多张 covering offer 补偿按**同币种** exact 求和；跨币种
  并存 → 字段缺席 + typed 条件（币种不可比永不混合求和——§3 禁令原样）。
- **FX/费用逐主体归因边界（记录的边界，不是沉默洞）**：换汇证据的 `fxCost` 在 route 级
  `fxCostTotal` 归集；逐主体 FX 成本归因需腿级付款方费用证据，P6 证据面不携带 → 本波不投影
  逐主体 FX 成本；`feeCeiling` 逐主体归因同理随腿级费用证据面在 P7 授权切片落地。
- **schema 仅加性**：party-outcome strict object 只增可选字段；既有电池断言全绿不破；
  `executable: false` 锁、V5 状态门、V6/V7 法则原样。

\*\*P6 wave V7 —— 跨主体机会发现接缝（cross-principal opportunity discovery seam，2026-12-02；TL2 交接
评审 finding D / P7 首个集成测试；`intentRuntime.ts` 依赖契约扩展 + 跨主体发现电池 + P4 restriction 词汇补全）：

- **结构缺口**：runtime 的 discoverOpportunities 只聚合同 scope 的已声明 send intent ——
  desktop 单主体 scope 结构性诚实空集（P6 记录边界）；引擎面本身与 scope 无关（义务是
  输入）。本波补宿主聚合读取半，不改引擎、不建第二意图存储。
- **宿主聚合读取半**：`resolveCounterpartyIntents?: () => readonly { intent, scope }[]` ——
  宿主供给其他主体在其自身 scope 内已声明（compile 产出、注册表持有）的 send intent 及
  scope 证明。发现是 authority-free 提议：`executable: false` 锁不变、无资金移动、无授权
  —— per-party 授权 / 执行 / 账本归 P7 正题（roadmap P7 kickoff 优先级原样）。
- **法则 2 不削弱**：跨 scope 的 intentId 解析（compile/check/discover 入口的 scope 复核）恒
  intent_unknown —— 聚合只为发现输入，不给调用方他方 intent 的解析权。
- **聚合过滤法则**：仅 kind = send；仅 scope.principalId ≠ 调用方 principalId（同主体条目由
  注册表拥有，接缝重复提供 = 忽略）；**跨主体条目按 intentId 去重（注册表全局唯一法则的投影
  —— 宿主枚举重复提供同一条目 = 忽略，不得产生重复机会）**；合并集按 intentId 字典序确定性
  排序；合并 send 集 < 2 → 诚实空（现状法则原样）。
- **wire 边界（P7 server 模型政策）**：counterparty intent id 进入 consideredIntentIds /
  机会 obligations 是 server 端多主体模型的可见性政策面；desktop 生产装配不供给本接缝
  （缺席 = 单主体诚实空，P6 边界原样成立）。
- **桌面装配零变更**（纯 services 层接缝 + 电池；机会 wire 既有 strict schema 原样覆盖）。
- **P4 词汇补全（集成测试暴露的实现缺陷）**：P4 wave 2 法则块把 recipientKind 列为可裁决
  约束维度（记录有该类 restriction → 按其裁决），但 `PAYSWAP_CAPABILITY_RESTRICTION_KINDS`
  从未收录该 kind —— 任何 schema 合法能力记录都无法承载 recipientKind restriction，而编译器
  （intent eligibilityQuery）、P5 composer 腿查询与 P6 引擎结算腿查询恒携带
  recipientKind=verified-recipient → 真实资格面恒被 `eligibility_constraint_unevidenced` 拒绝
  （P5/P6 电池因在答案层 stub 资格而从未暴露；生产旅程因 typed 拒绝是诚实答案而未崩溃 ——
  基线 verdict 恒不可行）。修复 = additive 闭集补全（`recipientKind`，purpose 与 rate-limit
  之间）；unevidenced 法则原样 —— 记录仍须显式携带该类结构化 restriction 才可裁决（不乐观
  默认不变）。RED 证据 = V7 电池 fixture 的 schema 合法 restriction 被现状 schema 拒绝
  （ZodError invalid_value，4/4 行实测失败）。

\*\*P6 wave V6 —— chain/PSP 比较器证据边界（comparator evidence boundary，2026-12-02；TL2 交接
评审 finding E 的生产纠正；`opportunity/chainVsPspComparison.ts` + shared `chain-comparison.ts`

- 比较器电池扩展）：

* **证据裁决 = 仅存在性/新鲜度（presence-only），eligible 恒 provisional**：比较器只检查
  corridorEvidenceRef / signedAttestationRef（非空 + 快照未过期）/ pspEvidenceRef 的存在与
  新鲜度 —— 这些引用的真实性不由比较器判定（无密码学验证、无 host authority 解析；纯确定性
  法则不变：无 IO、无时钟）。verdict 增 typed `evidenceAdjudication`（闭集
  `presence-checked-provisional`；`authority-validated` 码位预留给 P7/host 证据权威演进），
  eligible 行另附 standing trade-off 显式声明「资格暂定、依赖上游证据验证」。
* **psp_evidence_missing fail-closed**：PSP 选项 pspEvidenceRef 缺席/空白 → typed blocker
  （与 chain_evidence_unsigned 同款镜像）—— PSP 选项不再无证据 eligible。输入契约不变
  （pspEvidenceRef 保持 optional —— 证据可以缺席，但资格随之缺席）。
* **schema 最小变更**：blocker 码闭集 += `psp_evidence_missing`；verdict schema +=
  `evidenceAdjudication`（strict 列）。输出契约一致（verdict 恒过 strict schema）。
* **验证义务归位**：真实性裁决在 host 证据权威（协议验证栈 / P7 multi-principal 授权栈）；
  比较器保持纯确定性排序与权衡呈现，不越权判定证据真假。`executable: false` 锁不变。

\*\*P6 wave V5 —— 机会面同意语义与桥接参与方投影（party consent semantics + bridge
participant projection，2026-12-02；TL2 交接评审 finding C 的生产纠正；
`opportunity/opportunityAssembly.ts` 单文件切片 + 生产同意语义电池）：

- **同意语义一致性（finding C 核心缺陷）**：partyOutcomes 的 `consentSatisfied` 不再是恒假
  占位 —— 主体行（payer/beneficiary/net\_\*）= 机会面上无归属于该主体的未决同意事项（主体的
  intent 声明即发现面委托；执行授权属 P7）。状态一致性法则（单向）：`state === "feasible"`
  ⇒ **每一** partyOutcomes 行 `consentSatisfied === true`；反向不要求（fx/证据类条件的
  awaiting 可与全真行共存）。由此「机会标 feasible 而行说同意未决」的矛盾不再可表达。
- **桥接参与方进入 partyOutcomes**：结算路由上以 participant-capability 引用出现（leg
  payer/payee）的参与方 ∪ covering offers 的 participant —— 一律获得
  `role: "participant_bridge"` 行（schema 既有角色，本波前从未使用）。原义务流 0.00（不在
  obligations 里）；净结算流 = 其服务腿的逐腿金额（桥接进出对抵，净额 0.00 是诚实事实）。
  补偿不是结算腿 —— participant 的 proposed/accepted 补偿经
  economics.participantCompensationTotal 与条件描述呈现，不把 proposal 铸成结算事实
  （no-fabrication）。
- **同意裁决规则**：服务腿的可用（availability "available"）参与方 —— 其服务的**每一条**腿
  须有 attributed accepted offer 覆盖，否则 `consentSatisfied: false` 且状态门触发；仅持有
  offer 的参与方 —— 其全部 covering offers 均 accepted 方为同意。proposed offer → 未决
  （V4 accept 条件照旧）；无任何 offer 的可用桥接方 = 从未表达同意（fail-closed，不是
  feasible）。
- **状态门扩展**：`assembleRouteOpportunity` 五态机在 verdict.commitmentsOutstanding /
  hasUnsatisfiedCondition 之外增加桥接同意门 —— evidencePresent ∧ verdict feasible ∧ 存在
  可用参与方未决同意 ⇒ `awaiting_acceptance` + 逐参与方 `participant_acceptance_required`
  条件（subjectRef = participantId；无 offer 的桥接腿描述明确「无补偿条款存在，须显式同意
  参与」）+ `opportunity_conditions_unsatisfied`（当无其他 outstanding 时）。
- **不可用桥接方不在同意门内**：conditional 机会（wave O2）的 unavailable 参与方由其
  `evidence_refresh_required` 可用性条件治理 —— 同意在可用之后才成为可问之事；其行仍诚实
  `consentSatisfied: false`，但状态门不重复计数（避免双重门控）。
- **schema 零改动**：`participant_bridge` 角色与 consent 字段均为既有；metrics 的
  counterpartyCount 口径不变（义务对手方 —— 桥接方不是 intent 对手，仅是受影响方投影）。
- **桌面装配零改动**：纯 services 层机会面修正；生产同意语义电池
  `payswap-opportunity-consent-semantics.test.ts` 经公开发现面
  （discoverPayswapOpportunities）以 participants + 两阶段 legId 读取钉死全部规则。

\*\*P6 wave V4 —— 生产机会经济学接线（production offer economics wiring，2026-12-02；TL2 交接
评审 finding B 的生产纠正；`intentRuntime.ts` 依赖契约扩展 + `accountRuntimeWiring.ts` 装配
透传 + `intentEvidenceResolvers.ts` 生产工厂 seam + 生产经济学电池）：

- **offer 是补偿的唯一证据源**：participant compensation 只来自参与方显式声明的 wave F 注册
  表 offer（participant 证据 + legIds + compensation Money + evidenceRefs + 三态 status）。
  composer law 5 不变 —— routeDiscovery 永不 mint offers；参与方能力证据本身不含补偿字段，
  从它推断补偿 = 编造，禁止。
- **route face 生产接线**：intent 运行时依赖契约新增 `resolveParticipantOffers(routeId)`（宿
  主自有 offer 注册表按 routeId 的读取半）。discoverRoutes 与逐 intent baseline 裁决按候选
  routeId 现取 offer 注入 evaluator —— evaluator 的 offer 归属守卫照旧（同批其他候选合法腿
  的 offer 不污染本候选；悬挂腿 typed `route_offer_unknown_leg`）。调用契约：reader 恰被以
  本次发现的真实候选 routeId 咨询。生产效果：discover_routes 的 evaluation 从此携带真实
  proposed compensation（compensationTotal 逐字反映注册表条款）与 commitmentsOutstanding /
  awaiting 语义 —— 不再默认为零。
- **FX 证据接线**：intent 运行时依赖契约新增 `resolveFxConversions()`；机会面输入原样透传
  （evaluator 的新鲜度/币种 fail-closed 法则照旧）。跨币种对手对在 builder 层仍诚实缺席
  （FX 换算需显式证据法则 —— 本波不改该 builder 边界）。
- **引擎层 offer 合法子集选择**：机会组装对每个机会的结算路由只把 legIds 全覆盖于该候选
  的 offers 进 evaluator（引擎做合法子集选择，不改写归属裁决）；evaluator 的归属守卫对直
  接调用方（route face）照旧 —— 悬挂腿/部分覆盖 offer 仍 typed `route_offer_unknown_leg`。
  由此多机会发现可携带批内各机会的 route 专属注册表 offers，互不污染（本波 RED 电池实测
  暴露的批 offer 中毒缺陷：路由专属 offer 在另一机会的单候选评估里被视为外来腿而拒 ——
  GREEN 修复）。
- **费用上限/完成度/可靠性 = 诚实缺席**：生产证据中的 feeCap restriction 携带无币种位数、
  latency/reliability 无任何证据源 —— 无币种位数不能成为 typed Money（wave V3 同款词表
  纪律），义务输入的 `feeCeiling`/`estimatedCompletionMs`/`reliabilityBps` 保持缺席（不编
  造）；providerFeeTotal 生产诚实 0.00，直到币种化费用证据出现；metrics 相应省略估计字段。
- **机会面边界（P7）**：四类机会 builder 全部要求 opposing party keys —— 单主体 scope 结构
  性诚实空集（handoff finding D 的 P7 multi-principal 范围）。引擎 input contract 已支持
  offers/fxConversions；本波以生产 offer 注册表 declare、经 resolver 边界驱动引擎，证明真实
  机会以实际供给的补偿条款排序（不是默认零）—— 生产经济学电池；机会面对 engine-minted
  结算路由的 offer 声明面与 multi-principal 机会触发随 P7 落地。
- **装配透传**：`PayswapDesktopIntentResolvers` 增可选 `resolveParticipants`/
  `resolveParticipantOffers`/`resolveFxConversions`（生产工厂按证据源在场与否供给；缺席 =
  诚实空）；desktop 装配不再丢弃 resolveParticipants —— 生产 discovery 首次可见 rail-bridge
  参与方。

\*\*P6 wave O2 —— 四类机会 + 全维度 WP-C 排序（2026-12-01；handoff §3 的完成半；
`opportunity/{opportunityContracts,opportunityAssembly,opportunityDiscovery,
opportunityRanking,opportunityEngine}.ts` 五切片 —— 单文件 ≤ 800 行 + 零依赖
环）：

- **四类发现（WP-B 全覆盖）**：
  1. `bilateral_netting`：不等额 → 单腿净额；**等额互欠 → 全抵消零转移安排**
     （`settlementMode: "full_offset_zero_transfer"`：无结算路由，但每条原义务
     仍独立过同一 eligibility 引擎；不可行 → `unavailable`）；
  2. `cycle_clearing`：三方同币种有向环（A→B→C→A，party key 互匹配、三主体互
     异）—— 按 min 边减额：等额 → 全抵消零转移；不等额 → 正残余腿结算路由
     （exact 履行证明逐边："residual 60.00 + cycle offset 40.00 = obligation
     100.00"）；
  3. `participant_assisted`：净额幸存方 rail 未被接收方覆盖时，**可用**
     `rail_bridge` 参与方组合两腿结算；`privacyDisclosureCount` 计入 + 显式
     "third-party participant" 权衡串；
  4. `conditional`：净额幸存方 rail 未被覆盖且只有**不可用** rail_bridge 可桥
     接时 —— 显式未满足条件（`evidence_refresh_required`，`satisfied: false`
     - subjectRef）呈现；条件未满足 → 永不 `feasible`，typed
       `opportunity_conditions_unsatisfied`；proposed offer 覆盖结算腿 →
       `participant_acceptance_required` 条件 + `awaiting_acceptance`。
- **`executable: false` 字面量锁**（schema 级）：P6 只发现与评估 —— 任何机会
  （尤其条件机会）在 P6 语义下不可标可执行。
- **全维度 WP-C 经济学/度量**：economics 分立 providerFeeTotal /
  participantCompensationTotal / fxCostTotal / principalReduced /
  baselineTotalIncrementalCost / settlementTotalIncrementalCost / grossSavings /
  transfersAvoided（全 exact）；metrics 计 legCount / counterpartyCount /
  dependencyDepth（DAG 深度）/ estimatedCompletionMs / reliabilityBps /
  minEvidenceFreshnessMs / privacyDisclosureCount / unacceptedCommitmentCount。
- **排序与权衡解释（WP-C）**：`rankPayswapOpportunities` —— state 优先序 →
  savings 降序 → transfersAvoided 降序 → reliability 降序 → 完成时延升序 →
  腿数升序 → id 字典序；跨候选权衡自动注入（更慢 / 更低可靠 / 隐私披露 /
  未接受承诺计数），#1 候选携与次名的显式 rationale（savings 对比）。
- **模块切片纪律**：contracts（叶子输入契约）/ assembly（组装 + 五态 + WP-C
  经济学）/ discovery（四类 builder）/ ranking（排序 + 权衡）/ engine（枚举序
  入口）—— 单文件 ≤ 800 行、零依赖环（architecture 电池钉住）。
- **电池**：`payswap-opportunity-engine.test.ts` 16 用例（净额 + 等额环全抵消 +
  不等额环残余腿 + 非环诚实缺席 + 参与方辅助 + 条件机会 + 排序 rationale +
  strict wire schema）；`payswap-verify-inbound-wave2.test.ts` 6 用例（AP2
  ES256 全对抗矩阵 + MPP voucher 全对抗矩阵 + 映射门五臂对抗）。

\*\*P6 wave W2 —— 生产装配集成（2026-12-02；handoff §8「integrated into the real
Windows production assembly and covered by CI」的落地半；`account-reader-bridge.ts`

- 新 `account-reader-bridge-client.ts` + `accountRuntimeWiring.ts` +
  `desktopPayswapBootstrap.ts` + 两条 desktop 装配电池）：

* **桥面 additive 演化**：reader 桥第六 face `discover_opportunities`（与 wave E
  加 discover_routes 同一演化模式 —— desktop main 面，**闭集六 broker op 不扩**：
  plugin 工具面决策仍是 P6 gate PR 项）。请求形状与 route 面同构（intentId +
  sessionId hint 透传 + resolvedScope 跨桥）；响应值法则 = shared
  opportunity.ts 的 `payswapOpportunityDiscoverySchema` 直接复用（叶子单一事实
  源）+ intent_unknown 拒绝臂；intent 60s 预算同款；resolvers 缺席 = 诚实
  reader_error。**stub 抽出**：桥 client 切片住新
  `account-reader-bridge-client.ts`（法则全文住主文件 —— 单文件 ≤ 800 行纪律；
  barrel 双 re-export，消费面 import 不变）。
* **desktop 装配接线**：`accountRuntimeWiring.serve()` 恰接线第四意图面
  `intentOpportunityReader`（同一 intent 运行时 —— 单注册表；机会恒
  `executable: false`）。
* **协议信任上下文生产面**：`PayswapDesktopAccountRuntimeOptions` +
  `InstallDesktopPayswapConnectionsOptions` 增补 `protocolTrustContext`（同名
  转发 —— wave W 的「options 面声明 ≠ 缝被消费」缺陷纪律的反面教材，
  bootstrap 转发在案）。缺省不传 = 生产缺省 fail-closed 空集（全部验证答
  unable-to-verify 直到操作员显式 provision）。
* **装配电池（CI 注册）**：
  - `payswap-account-runtime-wiring-opportunity.test.ts`（4 用例；RED 4/4 于
    unmodified base）：真实装配 + 真实桥端到端 —— 同主体双 send → 诚实空
    （桌面单主体边界）；单 intent 诚实空；跨 scope → intent_unknown；
    resolvers 缺席 → 诚实 reader_error。strict wire schema 端到端校验。
  - `payswap-protocol-verify-wiring.test.ts`（3 用例；RED 2/3 于 unmodified
    base —— 未接线 reader_error 臂在 base 亦真）：生产缺省 fail-closed（真实
    装配 verifyInbound → unable-to-verify + 映射门拒未验证结局 + 未消费不
    烧）；provision 后真实 EIP-3009 签名在真实监督运行时里 verified +
    两面孔单次互斥 + 映射门 admitted + 零 provider IO/零键仓读；verified
    重放状态活过账户运行时重建（法则 6 经真实装配证明）。

**P6 wave 3A + 3B —— broker 加性机会通道、逐主体收益/同意/失败后果与 区块链 vs PSP
路由比较（2026-12-02；规范路线图 P6 Acceptance 全条款闭环）：**

- **broker 闭集六操作不扩的加性上浮（wave 3A）**：`PayswapRouteDiscoveryData` 增
  补可选 `opportunities?` 字段；`opportunityDiscovery` seam 经 `zcode-protocol-entrypoint`
  → `spawn-wiring` → `boot` → `server` → `dispatch` 全链路同名转发，在既有
  `discover_routes` 操作上加性携带 multi-intent 机会发现结果（未接线时原样返回单意
  图路由，六操作闭集 `PAYSWAP_BROKER_OPS` 保持 6 枚不变）。
- **逐主体投影与失败后果（wave 3B）**：每条机会候选必携 `partyOutcomes`（列出每
  个受影响主体的原义务/净结算/角色、`consentRequired: true`、`consentSatisfied`
  与 `canRejectWithoutFundUse: true`）、`failureConsequences`（明确拒绝不动用资
  金、部分失败停止依赖腿且不盲目回滚）与 `estimatesDistinguishedFromActuals: true`。
- **区块链 vs PSP 路由比较与桥/跨链/封装资产 fail-closed（wave 3B）**：
  - `shared/chain-comparison.ts` + `services/opportunity/chainVsPspComparison.ts`
    以 exact BigInt 比较转账额、gas、平台/中继费、换汇与流动性成本、完成时间估计、
    最终性/重组风险、网络拥堵、隐私与法律/通道合规，并严格分立 `estimatedCostTotal`
    （`basis: "estimate"`）与 `actualEvidenceCostTotal`（`basis: "actual_evidence"`）。
  - `bridge` / `cross_chain_swap` / `wrapped_asset` 永不是直连或可行路由，恒答
    `eligible: false`、`executable: false` 及 typed 拒绝码（`route_bridge_unsupported`
    / `route_cross_chain_swap_unsupported` / `route_wrapped_asset_unsupported`）。
  - 缺失、过期或未签名链快照、未证实通道合规、跨币种成本均 fail-closed。

**P8 hotfix —— 一次性准入消费（2026-12-04；正式 TL1 交接 §2 Finding A「verified inbound evidence is still reusable」）。** 受控意图映射门的拒绝码闭集增列 `inbound_evidence_replayed`（成员资格永不复制）；`PayswapVerifiedInboundIntentAdmission` 的 admitted 臂增补 `admissionId`（绑定确定性摘要）与 `replayAdmitted`（exact 重试臂）。法则（normative）：

- **一条真实验证过的入站协议消息至多授权一个不可变 PaySwap 意图绑定**：admission 在映射裁决通过后原子消费证据记录（check-and-set 单步 —— 注册表 consume；并发准入恰一首次成功）。
- **绑定 = {证据 ref, 重构主体, 认证材料快照, 映射词表草稿键}**：草稿键恰镜像 `firstPayswapDraftMaterialMismatch` 的词表（amount 十进制规范化到最低项 + recipient 大小写折叠）；映射词表之外的草稿字段（currency/purpose/kind/operation/recipientId/描述）不进键 —— V3 法则原样（它们从不与认证材料裁决）。
- **exact 重试臂**：绑定逐字相同 → admitted `replayAdmitted:true`，**同一** admissionId —— 幂等、零新授权；调用面不得据此铸造第二个意图（P8-B 编译面以 admissionId 锚定）。
- **实质差异 → typed `inbound_evidence_replayed`**（fail-closed）；与认证材料矛盾的草稿先于消费被 `inbound_draft_mismatch` 拒绝（等价闭拒绝先行 —— 消费状态零记录）。
- **对象身份在消费面同样执法**：伪造/克隆结局永不消费记录（`inbound_not_verified`）。
- **陈旧先于消费**：`inbound_evidence_stale` 臂不记录任何消费状态。
- **重启 fail-closed**：全新进程注册表无记录 → `inbound_not_verified`（证据不可寻得即不可消费）。持久唯一性/多实例事务边界随 P8-D 的 node:sqlite 账本迁移 —— 届时消费记录转为账本唯一约束的投影（记录的边界，不是沉默的洞）。
- 电池：packages/services/test/payswap-inbound-admission-consume.test.ts（R1–R10 强制行全录）。
  **P8 hotfix —— 参与方补偿 grant 的内部伪标识与权威能力证据绑定（2026-12-04；正式 TL1 交接 §2 Finding E）。** 法则（normative）：
- **专用内部词表**：参与方补偿 grant 的 source（connectionId/accountId）与 recipient.evidenceRef 是 `payswap-internal:participant:…` 命名空间的**内部伪标识**（buildPayswapInternalParticipantAccountRef / buildPayswapInternalParticipantEvidenceRef）—— 永不使用可冒充真实已连接账户 ID 或真实已验证收款方证据引用的词表（`participant:…` / `ev-…` 停用）。生产 provider adapter / UI / 审计导出 / 对账服务以 `isPayswapInternalParticipantRef` fail-closed 拒绝把它们当真实引用解析。
- **权威能力证据必带**：装配输入必带参与方**自己的** verifiedCapability 快照（evidenceRef/source/verifiedAt；缺席或形状非法 → typed `grant_assembly_capability_evidence_required`，零铸造）；绑定上铸造命令（`PayswapApprovedGrantMintInput.participantCapabilityEvidence`，additive optional）—— 审计/对账读证据锚，永不解析 tuple 伪标识。
- **身份与条款原样**：principal = 参与方本人；amount/route.legs = 其自己的补偿腿合计与路由腿；补偿 grant 仍永不携带 intent 绑定（P7-E 法则原样 —— 只授权自己的桥接腿）。
- journey 发行门同法：注册表读取半缺席参与方证据 → 同码拒绝（零铸造）。
- 电池：packages/services/test/payswap-participant-ref-typing.test.ts（E1–E5）+ packages/desktop/test/payswap-participant-ref-resolver.test.ts（E6 —— 生产解析面对内部伪标识答 null，真实收款方解析不受削弱）。

**P8 wave A3 —— 工作区法则闭包的渲染面入口（2026-12-04；plugin CONTRACT「P8 wave A3」同源）。** 法则（normative）：

- workspace-overview 法则闭包（本文件 + account-connection / account-data / parties 的被依赖子集）**Node-free**：连接 ID 铸造改用 Web Crypto 全局 `crypto.randomUUID()`（Node ≥ 19 的全局 CSPRNG —— 与 node:crypto 同一系统原语；行为不变，battery 原样）。
- 经 `@zcode/shared/payswap-workspace-overview` 子路径（package exports，与 payswap-approval-card 同形）被浏览器页面直接打包 —— 工作区面板在最后一跳以**同一份** strict 法则校验工具回答；桶入口 `@zcode/shared/payswap` 含 Node 模块，页面不可打包。法则永不在页面侧复制。
  **P8 wave D —— 持久化基座（2026-12-05 立法；RED 电池先行，实现随后）。** 法则（normative，先行于实现）：
- **存储技术**：`node:sqlite`（`DatabaseSync`，Node ≥ 24 仓库版本已验证）自有 DB 文件
  （`<dataRoot>/payswap/payswap-state.sqlite`，WAL + `busy_timeout`），迁移走仓库既有
  `@zcode/shared/sqlite-migrations` 框架（每迁移带 touchedTables 清单；加性演进）。
- **持久意图/出处（Finding B）**：意图与逐主体 provenance 现为进程内 Map/array
  （intentRegistry / serverJourney provenance）—— 迁移为 durable 投影后，重启不丢、
  每主体隔离键（principal + intentId + revision）唯一；进程内注册表改为该 DB 的投影
  （单一实现，两层永不漂移）；inbound 验证注册表的消费记录（Finding A 的进程内
  check-and-set）随之获得持久唯一约束 —— 重启后 fail-closed 升级为 durable exactly-once。
- **append-only 证据账本（Finding C）**：P7-D 证据账本（现内存 array）落同库专表；
  append-only API 面不变（append/records 同形，无 update/delete 面）；锚定强化 ——
  从单字段 idempotencyKey 存在性探测升级为多重匹配（leg-outcome ← leg-submitted:
  idempotencyKey+legId+operationId；read-back ← leg-submitted: idempotencyKey+legId；
  reconciliation-verdict ← read-back: readBackEventId(seq)+idempotencyKey+legId ——
  各为事件实际携带的锚字段）；`recordsEvidence()` 在读取面验链，返回
  `{ status: "ok", records } | { status: "refused", code: "evidence_chain_tampered" }`；
  哈希链（逐行 prev-digest）随迁移加入，篡改在读取面可检。saga 的 evidence 依赖从
  可选改为**必选**（生产装配唯一路径；无账本 = 构造拒绝，不是静默降级）。
- **边界不变**：非托管、无客户资金面、非第二账本（P1.7 grant ledger 仍管授权事实）；
  live gate 仍由操作员单独控制（§10）；Windows 单一 MVP 验收目标。

**P8 wave D2 —— 执行证据强制与恢复态（2026-12-05 立法；RED 电池先行）。** 法则（normative）：

- **构造即强制**：`createPayswapExecutionSaga` 的 evidence 依赖是必选（类型 + 运行时双重）；
  缺席/畸形 = 抛错（构造拒绝），绝不静默降级到无证据执行；生产装配是唯一路径。
- **逐次 append 皆为承重**：authorization-consumed / leg-submitted / leg-outcome 三处
  append 结果都被检查；refused、抛错或畸形返回 = 证据失败。拒绝码闭集保持 P7-D 三码，
  另加装配级 `evidence_append_failed`（异常/畸形返回）。
- **提交前失败 = 零 provider 触达**：authorization-consumed 失败（grant 已消费）或
  leg-submitted 失败（未提交）→ 该腿与全部剩余腿 notAttempted，端口零调用；grant
  保持已消费（不可回滚），结果 = halted + evidenceFailure + recoveryRequired。
- **结局后失败 = 事实保留、绝不 executed**：provider 已返回结局而 leg-outcome append
  失败 → 结局仍进 completed/failed/unknown（provider 事实不丢弃），但立即全面停止、
  剩余腿 notAttempted、halted + evidenceFailure；任何证据缺口都不得返回 executed。
- **全面停止**：证据失败后不再尝试任何腿（独立或依赖）—— 不做盲目回滚、不继续
  积累不可入账的资金效果；恢复由操作员依 evidenceFailure 锚点（operationId /
  authorizationId / payerPartyKey / legId）处置。
- **evidenceFailure 形状（闭集）**：`{ stage: authorization-consumed | leg-submitted |
leg-outcome; code: evidence_event_kind_unknown | evidence_event_payload_invalid |
evidence_anchor_missing | evidence_append_failed; operationId; legId?;
authorizationId; payerPartyKey; recoveryRequired: true }`。
- **锚定 = 精确 tuple**（durable 证据表）：leg-submitted ← authorization-consumed 必须同
  operationId + authorizationId + payerPartyKey；leg-outcome ← leg-submitted 必须同
  operationId + authorizationId + legId + idempotencyKey；read-back ← leg-submitted 必须同
  legId + idempotencyKey；reconciliation-verdict ← read-back 必须同 seq + legId +
  idempotencyKey。任一字段错配 = evidence_anchor_missing，零副作用。
- **durable 执行账本适配器**：`createPayswapDurableExecutionEvidenceLedger(store)` 提供
  `append`（直映 appendEvidence）、`records`（读面验链；篡改抛 typed
  `evidence_chain_tampered`）与 `read`（typed 结果）。对账遇篡改 → 返回
  `{ kind: "refused", code: "evidence_chain_tampered" }`，零 read-back 端口调用。
- **边界不变**：非托管、无客户资金面、非第二账本；live gate 仍由操作员单独控制（§10）；
  Windows 单一 MVP 验收目标。

**P8 wave D3 —— 生产装配：durable 拥有权与 saga 唯一构造路径（2026-12-06 立法；RED 电池先行）。** 法则（normative）：

- **单一生产装配**：`createPayswapDurableStateProduction({ dataRoot })` 打开恰一
  durable state store（固定路径 `<dataRoot>/payswap/payswap-state.sqlite`）并绑定
  durable 执行证据账本适配器；返回面暴露 store / evidence / readEvidence、生产
  saga 与对账构造半、close。**saga 构造半只收 authority/ledger/port** ——
  evidence 恒为本装配持有的 durable 适配器，生产调用方没有提供替代账本的参数面
  （生产构造的 saga 因此必然使用 durable 账本；内存账本只留给法则电池）。
- **桌面拥有权**：`installDesktopPayswapConnections` 的受监督运行时拥有恰一
  production 装配；dataRoot = services `getZCodeDataRootDir()`（`setDataBaseDir`
  钉过的 CLI 数据根，首次访问时解析），进程退出时 close。重装/重启重开同库，
  已入账意图与证据跨进程存活；不得产生第二条写入路径或第二个证据账本。
- **重启存活与篡改**：重启后已入账证据/意图原样可读；读面验链失败 →
  `evidence_chain_tampered`；生产对账返回 typed 拒绝且**零 read-back 端口调用**。
- **边界不变**：生产装配不发明 provider 写端口；`execution_not_provisioned` 仍是
  live gate 前的诚实放行信号；非托管、非第二账本；Windows 单一 MVP 验收目标。

**P8 handoff §2C —— 计划操作/派发事实/租约的持久半（2026-12-08 立法+实现；handoff「Immediate blockers C」）。** 法则（normative）：

- **持久半（durableState 0006 迁移，四表 INSERT-only）**：payswap_planned_operations
  （幂等键唯一；plan_json + SHA-256 载荷摘要 + 重放锚指纹）、payswap_operation_dispatch
  （首次收悉的完整 providerRef —— 同键重复收悉忽略，读回定位永不漂移）、
  payswap_operation_closeout（关闭墓碑 —— lookup 对已关闭键返回 null，重声明拒绝）、
  payswap_operation_reservations（租约 journal：claim/release/reclaim 追加行，
  持有状态 = 每 key 最后一行投影；陈旧租约 = 持有者崩溃，可同键重新占用）。生产装配
  （durableStateProduction）暴露 plannedOperations（PayswapPlannedOperationStore 生产实现）
  与 reservations（PayswapOperationReservationPort durable 实现）。
- **同键法则**：同键同指纹重声明 = 幂等（崩溃后重复 put 合法）；同键异指纹 =
  `plan_replayed` typed 拒绝（decidePayswapRecovery 同一条重放法则的持久半）；已关闭键
  的任何重声明 = `plan_replayed`（关闭压倒指纹一致）。指纹复核归恢复决策层；租约只管
  跨进程互斥与陈旧回收（缺省 TTL 10 分钟，durableState）。
- **篡改 fail-closed**：plan_json 落库字节被绕过 append 面改写 = 读取面摘要失配 →
  `PayswapPlannedOperationTamperedError`（绝不回放篡改后的规划；对上层表现为 unknown/异常，
  绝不静默按原值提交）。
- **只持久恢复所需**：操作/幂等身份、provider 与环境、连接账户引用、已批准操作与
  canonical 对象引用、beneficiary 引用与修订、intent/route/leg 绑定、授权引用、批准金额/币种、
  派发结局与 provider 对象引用。凭据与秘密永不进操作记录（凭据只在 host credential store）。
  **P8 §5 provider lane —— TL 裁决落地（2026-12-08；三 lane 交付后的契约修正）。** 法则（normative）：

- **Paystack rk\_ 受限密钥**：PAYSWAP*PAYSTACK_AUTH_SPEC 的 formatCheck 与 modePrefixes
  扩到 `(?:sk|rk)*(?:test|live)`（官方 Restricted API keys —— facts paystack-write.md
§9）。mode 由前缀承载；**资源级 scope 不由 host 判定** —— write 缺位在 provider
侧 403 → typed `provider_permission_denied`（零绕过；host 无 scope 证据可读）。
- **payer email 是 host 事实**：PayswapProviderSubmission **不增** payer email 字段
  —— Paystack initialize 需要的 payer email 由 host 从自己的账户记录派生（adapter
  注入 `resolvePayerEmail`；缺席/空 = typed `payer_email_missing`、零网络）。模型
  永不提供 payer 身份（§2「模型不供身份」同一条法则的延伸）。
- **PayPal 读回权威面**：confirm/capture 腿的 submit 结果以 order id 为 providerRef
  （PayPal order capture 的资金对象在 order 内部 —— facts paypal-write.md §8）；
  权威读回经 order 的 `purchase_units[].payments.captures` 状态读面；capture 的
  独立 GET 端点存在但 order 读面已是权威（matrix §4 原样）。payout item 的
  `SUCCESS` = Payouts 批次项收悉 —— 展示面必须区分「批次项成功」与「收款到账」。
  **P8 handoff §2D/§2E —— 决策记录绑定解析与腿桥防御纵深（2026-12-08 立法+实现）。** 法则（normative）：

- **绑定解析（execution/p8ExecutionBinding.ts）**：P8 请求只带引用（intentId/
  intentRevision/routeId/legId/factsDigest）；权威决策记录 = host 用既有机会/发现管线
  从 durable 事实重导的 candidate —— **模型提供的决策记录永不作为权威**。绑定逐项复核：
  intent 覆盖 + digest 一致 + 证据快照含该修订；route/leg 恰一（歧义 = typed 拒绝，
  绝不猜腿）；payer = 连接账户 principal + provider + 能力修订一致（participant 腿 =
  `binding_payer_unsupported`）；operation 与 leg.providerOperation 相等；金额/币种
  双方都携带时相等（无金额操作交读回对账，§2B）；需求收款方的操作 = leg payee 必须
  verified-recipient 且与请求 beneficiary 一致；grant tuple 恰一：green grant 的
  authorizationId / tuple 腿 provider / 幂等键 / 金额与请求同源。任一失配 = 18 个
  typed `binding_*` 拒绝码之一，saga 零触达。装配半（buildPayswapExecutionAttemptInput）
  的 attemptedIntent 永远来自权威记录。
- **腿桥防御纵深（execution/p8ProviderLegPort.ts，§2E）**：核对面扩到 adapter↔plan
  provider（`plan_provider_mismatch`）、plan principal ↔ leg payer（
  `plan_payer_mismatch`）、plan beneficiary ↔ leg payee（`plan_destination_mismatch`
  —— 需求表要求收款方而规划没有也拒绝）、幂等键与路由腿绑定（并入
  `plan_leg_mismatch`）。任何失配 = typed 拒绝 + **零 provider 调用**（adversarial
  电池逐臂证明）。本检查不替代 P7 grant/tuple 检查 —— 纵深而已。P8.3 的 release 绑定
  （`plan_release_missing` / `plan_release_mismatch` / `release_not_running`）是同一道
  桥上的又一类核对，法则见本文件「P8.3 · The release a write is approved under」与
  服务侧契约。
  **P8 wave E —— durable exactly-once 协议准入：稳定重放身份 + admission→intent 原子绑定（2026-12-06 立法；RED 电池先行）。** 法则（normative）：
- **稳定重放身份（Finding A 核心）**：验证注册表随机铸造的 `verificationEvidenceRef`
  是进程内事实，持久唯一性不得只钉在它上面 —— 重启后同一消息重新验证会得到新
  ref。admission 门的一次性准入身份改钉在**稳定重放身份**上：
  `replayIdentity = SHA-256("payswap-replay-v1|" + protocolId + "|" + versionPin +
"|" + untrustedPayloadDigest + "|" + subjectKey + "|" + materialKey + "|" +
draftKey)`，其中 subjectKey / materialKey / draftKey 与 P8 hotfix 准入绑定逐字同
  构造（subject 重构规范 JSON / 认证材料快照规范 JSON / 草稿映射键 —— amount
  精确十进制规范化 + recipient 大小写折叠）。同一验证消息在同一进程、跨进程、
  跨注册表实例（重启后新 ref）下得到同一身份；admissionId =
  `SHA-256("payswap-admission-v1|" + replayIdentity)`（重启/跨实例可复现）。
- **durable 恰一消费**：durableState store 新增 `consumeAdmission({ replayIdentity,
verificationRef, bindingJson, consumedAt })` —— 新表 `payswap_admission` 以
  replay_identity 为主键，同库文件的所有 store 实例间（WAL 多连接）恰一首次消费；
  重放 → `{ status: "refused", code: "verification_replayed", admissionId,
storedBindingJson }`（交还**原始**绑定供裁决，绝不发新授权）；非法输入 →
  `verification_input_invalid`（fail-closed，零副作用）。
- **绑定裁决在 admission 门**：bindingJson = { subjectKey, materialKey, draftKey,
  principalId?, workspaceId? } 的规范 JSON —— admissionContext（可选）折入绑定而
  不折入身份：首次准入者赢得该消息的绑定，任何其他主体/工作区上下文的绑定请求
  都是实质差异。durable 消费 replayed 且 storedBindingJson 与本次 bindingJson 逐字
  相同 → exact 重试 admitted（replayAdmitted:true，**同一** admissionId，零新授权、
  零第二意图）；任一差异 → typed `inbound_evidence_replayed`。
- **对象身份判据永不放松**：durable 消费不替代宿主对象身份校验 —— lookup +
  verifier.verify（注册表签发记录的对象身份）先于 durable 消费；伪造 / 克隆 /
  跨宿主结局永不能触达 durable 消费（typed `inbound_not_verified` 不变）；新鲜度
  （inbound_evidence_stale）与草稿矛盾（inbound_draft_mismatch）裁决同样先于
  durable 消费。被拒绝的准入在 durable 面**零行**（拒绝先于任何写）。
- **单一消费权威**：durableAdmissionConsumption 端口在场时，门经 durable 边界
  消费，**不再调用**进程内注册表 consume（禁止第二消费权威）；进程内消费面仅留
  给无 durable 装配的法则电池 —— 其诚实边界（一次性范围 = 进程生命周期）不变。
  durable 端口在场而宿主时钟缺席 = 装配错误 → 抛错（consumedAt 由宿主时钟供给，
  法则输出零时钟/随机）。
- **admission→intent 原子绑定**：`declareIntent` 输入新增可选 `admissionId`（调用面
  持有的稳定准入标识 —— admissionId 即 SHA-256("payswap-admission-v1|" +
  replayIdentity)，重启/跨实例可复现）—— 在场时意图行与绑定行
  （`payswap_admission_intent`，admission_id 主键，INSERT-only）在**同一事务**内
  写入；未知 admissionId → `admission_unknown`（零意图行）；admissionId 已绑另一
  意图 → `admission_already_bound`（零第二意图）；逐字重声明（intent_redeclared）
  语义不变；无 admissionId 的 D-era 面原样（lookupIntentByAdmission 答 null）。
  `lookupIntentByAdmission({ admissionId })` 重启后解析原始 intentId —— exact
  重试据此取回原意图，永不铸造第二个意图 ID。
- **装配面**：`createPayswapProtocolHost` options 新增 `durableAdmissionConsumption?`
  （端口 = store 的 { consumeAdmission, lookupIntentByAdmission } 结构子集），
  `createPayswapProtocolRuntime` dependencies 同名透传；生产装配 = D3 生产装配的
  store。桌面接线保持 D3 惰性解析法则：协议运行时持**惰性委托端口**（首次调用
  才解析 durable 装配），装配时机与 dataRoot 解析时序不变。
- **边界不变**：live gate 仍由操作员单独控制（§10）；无 provider 写端口、非托管、
  非第二账本；Windows 单一 MVP 验收目标。

**P8 wave F —— durable intent/provenance 投影（Finding B）：完整意图 + scope + provenance 持久化，聚合读取半改钉 durable 仓（2026-12-06 立法；RED 电池先行）。** 法则（normative）：

- **迁移 0003_payswap_intent_projection**：新表 `payswap_intent_projection`（`intent_id` 主键、INSERT-only —— 无 UPDATE/DELETE 面；`workspace_id`、`principal_id`、`intent_revision`、`facts_digest`、`declared_at`、`intent_json`、`query_json`、`scope_json`、`provenance_json` 全 NOT NULL，`admission_id` 可空）。已发布 SQL 冻结法则原样（0001/0002 一字不改）。
- **declareIntent 加性 projection 域**：可选 `projection { intentJson, queryJson, scopeJson, provenanceJson, workspaceId }`（全非空 string；四个 JSON 域必须可解析；intentJson 解析出的 intentId 必须等于输入 intentId —— 投影与行键不一致 fail-closed）。在场时意图行 + 投盛行 + admission 绑定行（若 admissionId 在场）在同一事务内检写 —— 同生共死，任一拒绝零行；拒绝码闭集扩展 `intent_projection_invalid`。
- **listIntentProjections({ workspaceId })**：按 `workspace_id` 等值读取全部投盛行（ORDER BY intent_id ASC）→ `{ status: "ok", records }`；workspaceId 空/非 string → `projection_input_invalid`；任一行四个 JSON 域之一解析失败 → `projection_unreadable`（fail-closed 全读拒绝 —— 部分有效数据永不外泄）。
- **单一持久权威（Finding B 核心）**：durableIntents 端口在场时旅程停用进程内 `declared[]` 索引 —— 聚合（counterparty 读取半）与发行（obligation intent 查找）都只读 durable 投盛行；进程内 registry/entries 只是本实例编译半的在途视图，构造时由持久投影播种（seedEntries），声明即持久化（拒绝即旅程 typed 拒绝）—— 数据库记录与内存权威永不并存漂移；投影行缺席的意图永不参与发行。
- **旅程 durable 半**：`createPayswapMultiPrincipalJourney` 依赖新增可选 `durableIntents` 端口（结构子集 = store 的 { declareIntent, listIntentProjections }）。在场时：declareIntent 编译成功后经端口持久化完整投影（factsDigest = obligationRefOf 同源派生 —— 与 discovery 义务携带的 digest 逐字同源；queryJson = compile verdict 的 eligibilityQuery 逐字；provenanceJson = { sessionId, declaredAt(ISO), admissionId|null }）；counterparty 读取半 = listIntentProjections({ workspaceId: 旅程 workspaceId }) 逐行解析（intent + scope），读取被拒 → fail-closed 抛出（诚实失败，非诚实空集）；发行义务查找 = durable 投盛行按 intentId 查找（缺席 → journey_obligation_missing）。
- **runtime 播种面（restart 存活机制）**：`createPayswapIntentRuntime` 依赖新增可选 `seedEntries`（{ intent, query, scope } 数组）—— 构造时逐条 entries.set（重复 intentId = 装配错误抛出）；播种只由旅程 durable 半从持久投影供给，永不接受调用方注入。重启（新旅程实例 + 新 store 实例、同库文件）→ 构造播种 → discoverJointOpportunities 找到与重启前相同的 eligible 义务集 —— 进程内数组死亡不再抹除合法对手方意图。
- **admission 血统（旅程面）**：journey declareIntent 新增可选第三参 `lineage?: { admissionId }` —— 端口在场时透传 store.declareIntent 的 admissionId 域（同一事务原子绑定）；unknown → `journey_admission_unknown`、已绑另一意图 → `journey_admission_already_bound`（零意图行、零投盛行）；无 lineage 的 P7-E 面原样。
- **旅程拒绝码闭集扩展**：journey_intent_redeclared / journey_persistence_refused / journey_admission_unknown / journey_admission_already_bound（组合面仍恰三方法 —— 结构无外溢原样）。
- **workspace 隔离**：listIntentProjections 恒等值过滤 workspace_id；旅程聚合只喂本 workspace 投盛行 —— 主体永不读无关 workspace 声明；主体身份恒 host 解析（D4/V7 法则原样 —— 草稿永不供主体）。
- **V7 过滤法则换源不换法**：同主体忽略 / 非 send 忽略 / 逐 intentId 去重在 runtime 侧原样成立（读取源由进程内数组改为 durable 投盛行；过滤代码路径不变 —— V7 法则电池继续背书）。
- **边界不变**：无 provider 写端口、非托管、非第二账本；live gate 操作员单独控制（§10）；`execution_not_provisioned` 仍是诚实放行信号；Windows 单一 MVP 验收目标。

**P8 wave G —— recipient/beneficiary registry 持久化与用户面服务（handoff §6 / P8-C 服务半；2026-12-06 立法；RED 电池先行）。** 法则（normative）：

- **迁移 0004_payswap_recipient_registry**：三新表全 INSERT-only（无 UPDATE/DELETE 面）。`payswap_recipient`（物主声明）：PK `(workspace_id, recipient_id, revision)`，`principal_id`、`material_json`（可选 string displayName + 目的地等 material 的规范 JSON）、`declared_at` 全 NOT NULL；修订 = 新行（revision 从 1 起单调 +1，当前修订 = max）。`payswap_recipient_verification`（独立验证证据行）：PK `(workspace_id, recipient_id, revision, verification_id)`，`evidence_ref`、`source`（枚举 = PAYSWAP_PARTY_EVIDENCE_SOURCES）、`verified_at`、`acceptances_json`（≥1 acceptance 的规范 JSON）、`freshness_bound_ms`、`verified_by` 全 NOT NULL。`payswap_recipient_revocation`（撤销墓碑）：PK `(workspace_id, recipient_id, revocation_id)`，`revoked_at`、`reason` 全 NOT NULL。已发布 SQL 冻结法则原样（0001/0002/0003 一字不改）。
- **声明与验证结构分离**：物主声明（material）单独永不成 verified 记录（parties.ts 法则 2 原样）；验证证据行是接收方成为 verified 的唯一路径，且恰钉**当前修订**。**material 修订失效（§6）**：新修订声明的那一刻，旧修订的验证即不再满足解析 —— 先前绑定该证据的授权/编译消费面随之失效；重新验证新修订 = 唯一恢复路径。**撤销终局**：墓碑在场的 recipientId 永久拒绝声明/验证/解析（新身份 = 新 recipientId）；撤销压倒一切（含已验证修订）。
- **store 面五方法**（全加性；handle 面恰十四方法 —— D 电池结构断言更新）：`declareRecipient({ workspaceId, recipientId, principalId, materialJson, declaredAt })` → `{ status: "declared", record }`（revision = max+1；workspaceId/recipientId/principalId 空白、materialJson 空或不可解析、declaredAt 非 ISO → `recipient_input_invalid` 零行）；`verifyRecipient({ workspaceId, recipientId, revision, verificationId, evidenceRef, source, verifiedAt, acceptancesJson, freshnessBoundMs, verifiedBy })` → `{ status: "verified", record }`（从未声明 → `recipient_absent`；revision ≠ 当前修订 → `recipient_revision_superseded`；已撤销 → `recipient_revoked`；证据三元组不完整 / acceptancesJson 空或不可解析 / freshnessBoundMs 非 positive int / source 枚举外 / verifiedAt 非 ISO / evidenceRef 空白 → `recipient_verification_refused` —— **provider 客户号单独永不成为 verified 证据**：acceptance 集是已验证目的地 material 的唯一载体；同修订重复 verificationId → `recipient_verification_duplicate`）；`revokeRecipient({ workspaceId, recipientId, revocationId, revokedAt, reason })` → `{ status: "revoked", record }`（INSERT-only 审计墓碑；重复撤销 = 新墓碑行；从未声明 → `recipient_absent`）；`listRecipientRevisions({ workspaceId, recipientId? })` → workspace 等值读全（ORDER BY recipient_id ASC, revision ASC）→ `{ status: "ok", records }`（每行附该修订 verification（null = 未验证）与 revokedAt（null = 未撤销）—— 用户面 why 的机器可读来源）；`resolveRecipientRecord({ workspaceId, recipientId })` → 读取半 + why 面：`{ status: "ok", record: { workspaceId, recipientId, revision, evidence } }`（evidence 恰为 payswapVerifiedRecipientEvidenceSchema 形状 —— identity 三元组 + acceptances + freshnessBoundMs，displayName 取 material 规范域；从未声明 → `recipient_absent`；当前修订无验证 → `recipient_unverified`；撤销墓碑在场 → `recipient_revoked`）。
- **fail-closed 读取**：读取面 workspaceId/recipientId 空白 → `recipient_input_invalid`；读取时任一行 material_json/acceptances_json 解析失败 → `recipient_unreadable`（list 全读拒绝；resolve 拒读该 recipient —— 部分有效数据永不外泄）。**保留伪标识（PR #148 原样）**：任何面的 recipientId 含参与者伪标识保留令牌 `participant-compensation-bridge` → `recipient_pseudo_ref_refused` —— 参与方伪键空间 {intentId: routeId, intentRevision: 1, factsDigest: "participant-compensation-bridge"} 与真实 recipient 引用键空间不混，伪标识永不解析为真实 provider/recipient 引用。
- **workspace 隔离**：三表恒 workspace_id 等值过滤；主体身份恒 host 解析（D4/V7 法则原样 —— 草稿永不供主体）。
- **边界**：desktop 接线替换（进程内注册表 → durable 读取半）与 Settings → recipients 用户界面 = wave I panel 切片（本波不动 desktop —— handoff §6 验收「冷安装注册 → 证据 → 路由 → 拒绝演示」在验收波收口）；无 provider 写端口、非托管、非第二账本；live gate 操作员单独控制（§10）；Windows 单一 MVP 验收目标。

**P8 wave H —— protected-data 生命周期：opt-in/opt-out/revocation 门与首次披露标记（handoff §7 服务半；2026-12-07 立法；RED 电池先行）。** 法则（normative）：

- **迁移 0005_payswap_protected_data**：两新表全 INSERT-only。`payswap_protected_data_state`（门状态迁移审计）：`id INTEGER PRIMARY KEY`，`workspace_id`、`principal_id`、`transition`（枚举 = opted-in / opted-out / revoked）、`at`、`reason` 全 NOT NULL；当前门状态 = 最大 id 行（最新迁移制胜）。`payswap_protected_data_disclosure`（首次披露标记 + 审计）：`id INTEGER PRIMARY KEY`，`workspace_id`、`principal_id`、`subject`、`disclosed_at` 全 NOT NULL；每 (workspace_id, principal_id) 的首行 = §2.3 has-ever-received-protected-data 标记。已发布 SQL 冻结法则原样（0001–0004 一字不改）。
- **store 面四方法**（全加性；handle 面恰十八方法 —— D 电池结构断言更新）：`recordProtectedDataDisclosure({ workspaceId, principalId, subject, disclosedAt })` → `{ status: "recorded", record, firstDisclosure }`（首次披露标记幂等派生 —— 标记 = 存在任一行；重复披露只追加审计行）；`recordProtectedDataTransition({ workspaceId, principalId, transition, at, reason })` → `{ status: "recorded", record }`（迁移枚举闭集 {opted-in, opted-out, revoked}；store 机械记录 —— 语义权威在 host：连接状态/凭据权威仍在账户服务，门组合在 host 装配）；`resolveProtectedDataState({ workspaceId, principalId })` → `{ status: "ok", record: { state, access, firstDisclosedAt, disclosureCount, transitions } }`；`listProtectedDataAudit({ workspaceId })` → `{ status: "ok", disclosures, transitions }`（granted-then-revoked 审计链 —— §7 证据要求）。
- **门裁决 = 纯派生（永不产 IO、永不伪造允许）**：state 的纯函数 —— never-opted-in → `protected_data_never_opted_in`；opted-in → `allowed`；opted-out → `protected_data_opted_out`；revoked → `protected_data_revoked`。后续受保护读取的强制（host-owned gate 在生产读缝上的接线）与「已渲染表面失效」（面板 current-view controller 清除 —— surface-revocation.ts 的 dispose_and_replace 同构；§7 rendered 臂）= wave I panel 切片（本波不动 desktop）；刷新时重读权威与源状态 = host 组合（账户服务 revoked/auth-failed 短路原样，redaction-by-construction 不变）。
- **重启存活**：状态与审计行在 durable 库 —— 新 store 实例（同库文件）读回一致（§7 restart 臂）。**workspace 隔离**：两表恒 workspace_id 等值；主体身份恒 host 解析（D4/V7 法则原样）。
- **fail-closed 输入**：空白字段 / 非 ISO 时刻 / 迁移枚举外 → `protected_data_input_invalid`（零行）。**秘密纪律（§7）**：状态/披露/迁移行只携带键与时刻 —— 秘密与未脱敏 provider 载荷永不入表、永不入 UI 状态（表面注册表 token 不入册法则原样）。
- **边界不变**：无 provider 写端口、非托管、非第二账本；live gate 操作员单独控制（§10）；Windows 单一 MVP 验收目标。

**P8 wave I-a —— 统一资金移动控制面投影：十一态闭集显示词汇 + §7 生产读缝接线（服务半）（handoff §8 服务半 + §7 read-seam 服务半；2026-12-07 立法；同日 TL 更正立法（handoff §2 强制更正）—— refused consent 否决态 `consent-refused` + authorized 的 recipient 权威门控 + basis 九域；RED 电池先行）。** 法则（normative）：

- **单一投影，不是第二引擎**：store 第十九方法 `assembleControlSurface`（新模块 durableStateControlSurface.ts 组装 —— durableStateRecipient / durableStateProtectedData 同构模式；handle 面恰十九方法 —— D/G/H 电池结构断言同步更新）。只分类与投影既有权威的输出：不重算 eligibility、不重排名、不聚合金额数学、不新建 intent/opportunity/grant/executor/evidence 权威（handoff §8 "Do not create a second …" 原样）。
- **输入 = 权威快照**（caller 从既有权威持有）：candidate = { intentId, kind, routePresent, recipientId?, grant?{grantId, valid}, consent?{state}, offer?{participantId, committed}, execution?{eligibilityPassed, provisioned, submittedAt?, readBackAt?, reconciliation?{verdict, contradiction}} }。surface 永不升级快照；recipient 验证恒经 `resolveRecipientRecord` 当席解析（workspace 等值）—— 任何 refused code（absent / unverified / revoked / pseudo_ref_refused / input_invalid / unreadable）= 该 candidate 非证据支撑（逐 candidate 权威，非全读拒绝），refused code 原词载入 `basis.recipientRefusalCode`（I-a 更正 —— 九域机器可读）。
- **§7 生产读缝接线（服务半）**：fail-closed 自身输入先于门；门 = 组装必经第一步 `resolveProtectedDataState({ workspaceId, principalId })` —— access ≠ allowed 即整体拒绝（`protected_data_never_opted_in` / `protected_data_opted_out` / `protected_data_revoked` 原词透传），零 item 产出。桌面面板 current-view controller 清除与已渲染表面失效 = wave I-b panel 切片。
- **十一态闭集显示词汇（handoff §8 表原词 + I-a 更正新增 `consent-refused`）**：`candidate-route`（地板）/ `evidence-backed` / `offer-outstanding` / `consent-outstanding` / `authorized` / `execution-not-provisioned` / `submitted` / `read-back-pending` / `reconciled`（settled 与 failed 结局皆 = 权威证据确立结果）/ `indeterminate`（reconciliation.contradiction = true）/ `consent-refused`（I-a 更正新增 —— consent.state = refused 的否决态；十态词汇无法诚实传达拒绝，handoff §2.1 授权先于 UI 修订本契约）。
- **先序 = 单遍首中**（事实先于缺失、缺失先于伪造；I-a 更正后）：reconciliation → read-back-pending → submitted → **consent-refused 否决层（I-a 更正 —— 位于历史执行事实之后、一切未决/授权态之前）** → execution-not-provisioned → offer-outstanding → consent-outstanding → authorized（**I-a 更正门控：grant 在场且（未供 recipientId 或 recipient 当席验证 ok）方可 authorized —— recipient 缺席/未验证/已撤销/不可读时，grant 永不显示 authorized**）→ evidence-backed → candidate-route 地板。快照缺席 ≠ outstanding；敌意快照（grant 在场 + consent outstanding）按先序显示更早 outstanding 态 —— **surface 永不把 opportunity 显示为已批准支付仅因 route 居首**（handoff §8 反伪造法则原样）。**拒绝不可静默复活（handoff §2.1）**：单一投影内，refused consent 不被 offer committed / eligibility 通过 / route 在场 / grant 在场等任何非执行证据推翻 —— 恢复授权仅经 consent 权威（host 所有）的显式 re-consent 迁移；快照缺席 ≠ granted（host 在 I-b 供图义务：consent 权威持有记录时必须供快照）。**route 缺席 + grant 在场 = 安全**：route 是 basis 上下文而非授权要件（routePresent 原样载入 basis；P7 执行权威在执行时另行复检 route eligibility）。**执行证据 + 前置权威失效（handoff §2.3）**：历史执行事实（submitted / read-back-pending / reconciled / indeterminate）按先序照常显示 —— 金钱事实不因权威矛盾而改写；矛盾经 basis（consentRefused / recipientRefusalCode）机器可读持久可见，且 reconciled 结局永不由 consent/offer/route 组合伪造（只来自 execution.reconciliation 权威证据）。
- **basis 面（机器可读 why，九域闭集 —— I-a 更正 +2 域）**：每 item = { intentId, kind, displayState, basis: { routePresent, recipientVerified, grantPresent, consentOutstanding, **consentRefused**, offerOutstanding, executionStage, reconciliationVerdict, **recipientRefusalCode** } }；executionStage ∈ {none, eligible-unprovisioned, submitted, read-back-pending, reconciled, indeterminate} 闭集；reconciliationVerdict ∈ {settled, failed} | null；**consentRefused =（consent.state === "refused"）**；**recipientRefusalCode ∈ {recipient_absent, recipient_unverified, recipient_revoked, recipient_pseudo_ref_refused, recipient_input_invalid, recipient_unreadable} | null（resolveRecipientRecord refused code 原词 —— 未供 recipientId 或解析 ok 时为 null）**。未验证 / 未授权 / 未 provisioned / consent 拒绝 / recipient 拒绝的拒绝原因机器可读。**陈旧修订法则（handoff §2.2）**：recipient 解析恒对当前修订 —— 绑定旧修订的 grant 在当前修订未验证时永不显示 authorized（host 从 P7 台账绑定推导 grant.valid = wave I-b 义务，不信任 caller 布尔）。
- **纯读面**：零写入、零新增 IO（唯 sibling gate / recipient resolve）、无时钟（now 由 caller 供；generatedAt = now 逐字）；同一库状态 + 同一快照 → 同一 surface（重启存活）。**workspace 等值贯穿**（他 workspace 的验证 / 门互不可见）。
- **fail-closed 输入**：空白 workspace / principal / intentId / kind、非 ISO now / submittedAt / readBackAt、consent.state 出闭集 {outstanding, granted, refused}、reconciliation.verdict 出闭集 {settled, failed} → `control_surface_input_invalid`（零 item —— 输入无效连门都不进）。
- **边界不变**：无 provider 写端口、非托管、非第二账本；MCP 工具契约的版本化发布与 desktop 面板渲染 / current-view controller = wave I-b panel 切片；live gate 操作员单独控制（§10）；Windows 单一 MVP 验收目标。

**P8 wave I-b-1 —— control surface MCP 桥 op + desktop 生产接线（integrated checklist §1.1 + §1.2；2026-12-07 立法；RED 电池先行）。** 法则（normative）：

- **additive 版本化臂（闭集纪律原样）**：`control_surface` op 以 workspace_overview 同款加入 reader-bridge 闭集请求集 —— additive、版本化、zod 双端各校一次；永无自由式 PSP API 代理。请求臂 = { kind, callId, op: "control_surface", sessionId, resolvedScope }（host 解析 scope 跨桥 —— D4 法则原样：desktop 永不猜 principal，模型陈述永不是 principal）。客户端方法 `controlSurface({ sessionId, resolvedScope })` + 超时预算随 workspace 臂同档。
- **face 契约**：`controlSurfaceReader?(input: Record<string, never>, context: { sessionId, resolvedScope })` → Promise<wave I-a assemble 结果 wire 形状>（值 schema 住 shared `control-surface.ts` —— strict zod，两端口各校一次，法则 4 原样）；face 缺席 → 诚实 `reader_error`（配置事实可见，不伪装 timeout）。
- **身份/所有权违规 = 抛出；权威裁决 = typed 值**：resolvedScope 非本地桌面主体（属主门，desktop 法则 8 原样）→ face 抛出（bridge 包成 reader_error —— 身份/配置事实）；受保护读门拒绝（protected_data_never_opted_in / opted_out / revoked）与 control_surface_input_invalid = assemble 结果的 refused 臂原值上网（typed 权威答案，永不吞成 reader_error）。
- **desktop 生产接线（accountRuntimeWiring 新法则 9）**：`controlSurfaceReader` face = 法则 8 属主门原样（非属主在触达任何 store/凭据之前抛出）→ 现行 `durableState.store.assembleControlSurface` 消费真实权威快照：candidates 恒自 durable 投影（`listIntentProjections({ workspaceId = resolvedScope.workspaceKey })` —— 波 F 单一持久权威；进程内意图状态不再是生产旅程的意图来源）；每 candidate：intentId/kind/recipientId 自投影 intentJson（行键一致法则原样）、routePresent 恒 false（route 供给 = 后续切片 —— 诚实缺席）、recipient 证据恒自 durable `resolveRecipientRecord`（§1.2 注册表替换 —— 进程内 `createPayswapRecipientEvidenceRegistry` 自生产路径退役，解析器读取半改接 durable 读半：ok → 证据形状，refused → null 诚实缺席）；execution 阶段快照自 host 持有的执行权威注入读取面（缺席 = 诚实 none）；journey 派生快照（participant offers / consent / grant）经注入读取面供给（缺席 = 诚实空 basis，永不伪造 authorized）。face 时钟 = 运行时时钟（intentRuntimeOptions.now 原样）。投影自身永不重算 eligibility、永不排名、永不发明 grant、永不执行转账、永不宣告 settlement（wave I-a 法则原样）。
- **broker admission 测试**：desktop 接线电池（payswap-account-runtime-wiring-control-surface.test.ts）经真实 servePayswapReaderBridge 证明 valid（值端到端往返）/ malformed（畸形消息静默忽略 —— 法则 4）/ hostile（伪造 scope 形状忽略）/ unauthorized（非属主 principal → 抛出 reader_error）四类 admission 臂 + gate 拒绝 typed 值臂 + durable 投影候选装配臂 + recipient durable 读半臂 + execution 快照注入臂。
- **边界不变**：闭集只按 additive 版本化臂生长；无 provider 写端口；live gate 操作员单独控制（§10）；桌面 ten-state 渲染 = wave I-b-2；sandbox 执行腿 = wave I-e；Windows 单一 MVP 验收目标。
  **P8 wave I-b —— 统一资金移动控制面的版本化闭契约读操作：八跳生产接线（handoff §3.1 全部八跳 + §3.2 权威供图 + §3.3 host 上下文；2026-12-07 立法；wave I-a 投影面（store 第十九方法 `assembleControlSurface`）原样消费，零重整形、零第二投影；RED 电池先行；2026-12-09 实施对齐修订：本块立法时 op 表为六，`submit_provider_write` 已于 2026-12-08 先落地为第七 op —— 本块的 `get_control_surface` 实施为**第八** op（版本化闭集扩展模式与数字无关，一字不移）；reader 桥 `control_surface` 请求臂按本块 params 单一事实源加性携带可选 `intentIds`（workspace_overview 臂的 connectionIds 同款 —— 否则显式收窄在唯一生产数据路径上不可达）；I-b-1 的「超时预算随 workspace 臂同档」实施为**同款有界专用档**：`PAYSWAP_READER_BRIDGE_DEFAULT_CONTROL_SURFACE_TIMEOUT_MS = 60 000`（纯本地 durable 读，本块原文）。）。** 法则（normative）：
- **版本化闭契约读操作：新增第七个闭集 op `get_control_surface`（非 additive 臂 —— 有意识的版本化闭集扩展）**：控制面是与账户概览分立的投影（输入/输出/供图义务/门序全不同），骑 `get_account_overview` 会使一个 op 携带两种不可叠加的视图语义（A2 互斥法则同款判断）——`PAYSWAP_BROKER_OPS` 七 → 八（`envelope.ts`，N21 注释改为版本化闭集 v3 记录 —— 2026-12-09 实施对齐；2026-12-07 原文「六 → 七」被 2026-12-08 的 `submit_provider_write` 先占），`PAYSWAP_OPERATION_PARAMS_SCHEMAS` 表恰八行（`Record<PayswapBrokerOp, ZodType>` 类型使漏行编译期即死），MCP 工具 `payswap_get_control_surface`（`payswap_` 前缀 1:1 映射）。wire schema v1：`payswapControlSurfaceParamsSchema`（输入）与 `payswapControlSurfaceViewSchema`（输出）住 shared 新模块 `control-surface.ts`（Node-free，与 workspace-overview.ts 同法，面板最后一跳同一份 strict 校验），`schemaVersion: 1`；**演化政策**：view 根 `schemaVersion` 只在物质变更时递增，additive 可选键保持 v1 且 strict schema 拒收旧消费方未知键 —— 消费方必须升级，无静默兼容。**read-only 恰一法则**：本操作零写入、零 provider 触达、零授权副作用 —— 永不铸造/不消费/不校验 grant、不推进 saga、不写任何表、不改任何门状态；授权只经 P7 执行权威与 grant ledger（§10 原样），`execution_not_provisioned` 仍是执行面的诚实回答。
- **输入法则（单一事实源 = shared `payswapControlSurfaceParamsSchema`；broker admission 测试逐行证明）**：params 恰 `{ intentIds?: string[] }`、`.strict()` —— 未知键即 `request_invalid`；**params 里任何 principal / workspace / scope / workspaceKey / grant / consent / offer / execution / snapshot 键都是未知键 → `request_invalid`**（strict schema 的结构性保证 —— 模型永不自定访问范围、永不供权威快照；供图义务在 host）。`intentIds` 每项非空字符串、清单 ≤ `PAYSWAP_CONTROL_SURFACE_MAX_INTENTS = 64`、重复即 `request_invalid`（重复是歧义输入，拒绝而非静默去重；A2 `connectionIds` 同款纪律）；缺席 = 聚合模式（本作用域全部 durable intent 的投影）；`intentIds` 只收窄投影选择，**永不放宽** workspace/主体绑定。**聚合溢出 = typed 拒绝**：权威聚合候选数 > 64 → 拒绝码 `control_surface_scope_overflow`（闭集成员），指示显式 `intentIds` 收窄 —— **永不静默截断**（截断是不可见的金钱显示丢失）。
- **输出法则（strict wire view，单一事实源 = shared `payswapControlSurfaceViewSchema`）**：成功 data = `{ kind: "control_surface", view }`，view 恰 `{ schemaVersion: 1, generatedAt, workspaceId, items }`；每 item 恰 `{ intentId, kind, displayState, basis }` —— `displayState` ∈ 十一态闭集 `CONTROL_SURFACE_DISPLAY_STATES`、`basis` 恰九域（`routePresent / recipientVerified / grantPresent / consentOutstanding / consentRefused / offerOutstanding / executionStage / reconciliationVerdict / recipientRefusalCode`）—— **闭集与九域常量从 services 迁入 shared `control-surface.ts`**（I-a 常量单一事实源迁入，services 反向 import re-export；永不手写复本 —— P5 wave W 缺陷 7 的漂移教训）。**no-secrets 投影**：wire 永不携带 `principalId`、grant 原文绑定元组、凭据材料、内部 registry revision；`offerOutstanding` 只投影布尔（**participantId 不上 wire v1** —— 参与方身份经 evidence 面另行版本化暴露）。无跨 intent 合计、无金额数学、无排序承诺（先序是显示语义不是排名）。
- **host 上下文法则（§3.3；裁决序 normative）**：principal 恒经 §8.1 会话权威解析（broker 永不从请求载荷取身份 —— hint 只能收窄永不放宽）；workspace 恒经 §8.2 绑定（注册条目 sessionScope 等值）+ §8.3 实体隔离；`resolvedScope = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: §8 步 (4.5) 解析 outcome }` 由 agent host 构造**跨桥**（P5 wave F 法则 A / A2 scope 法则原样 —— desktop main 没有会话 oracle，永不铸造或猜测 principal，只比对）。**裁决序**：§5.5 步 (1)–(4) → §8 会话/工作区解析 → **工作区拒绝先于受保护数据门**（handoff §3.3 「reject unauthorized workspace access before touching protected data」）→ protected-data 门（`resolveProtectedDataState`，access ≠ allowed 整体拒绝，三码原词透传）→ 快照组装 → 投影。未授权工作区的拒绝 = **零 provider、零凭据仓、零受保护数据访问副作用**（桥 face 抛出 → `reader_error` → dispatch `internal_error` 的 fail-closed 链原样）。broker admission 三码法则（`financial_mode_disabled` / `not_opted_in` / live 状态实读前置）原样不变 —— config enablement 门与 durable protected-data 门是分立权威，数据路径两道门都过。
- **host 供图义务（I-a 更正记录的两条义务升格为本 wave 法则）**：(1) **consent 供图义务**：consent 权威持有记录时 host **必须**供快照 —— 快照缺席 ≠ granted、≠ outstanding；缺供是装配缺陷（敌意/缺供快照按 I-a 先序显示更早 outstanding 态，永不显示 authorized）。(2) **grant.valid 推导义务**：`grant.valid` 恒由 host 从 **P7 grant ledger 绑定**推导（ledger 记录 + `evaluatePayswapTupleBinding` 对当前 intent/revision/facts 的绑定裁决 + 消费/撤销状态）；caller（模型/工具/面板）供的布尔**结构性不可表达** —— params 层即拒（未知键），投影面不接受任何外部布尔。(3) recipient 验证恒经 `resolveRecipientRecord` 当席解析（workspace 等值、当前修订）；(4) execution / reconciliation 事实恒来自 P7 执行权威与 P7-D 证据 ledger 权威读回。四类快照**全部 host 组装**，模型陈述永不是证据。
- **组装面归属**：新 services 模块 `controlSurfaceAssembly.ts`（与 durableStateControlSurface.ts 同构）—— 输入 = host 权威读取半（durable intent 投影、grant ledger 绑定裁决、consent 权威、offer 注册表、P7 执行权威/证据 ledger 读半）+ host 上下文 workspace/principal → 产出 `PayswapControlSurfaceAssembleInput` → `store.assembleControlSurface`；`PayswapDurableStateProduction` 增专用 face（`createExecutionSaga` 同款「参数面无替代账本」纪律适用于权威注入 —— 无内存替身参数）。`control_surface_input_invalid` 是 host 装配缺陷的 typed 内部信号，**永不上 wire**（对外 = `internal_error`）。
- **typed 拒绝与桥接失败分立（§6.2 原样）**：业务拒绝骑 `{kind:"refused", refusal:{code,message}}` —— 本 wave 拒绝码闭集 = `{ protected_data_never_opted_in, protected_data_opted_out, protected_data_revoked, control_surface_scope_overflow }`（前三码 = §7 读缝门原词透传；溢出码指示显式收窄）+ 聚合空集 = `not_connected`（无 durable intent 即无投影 —— 空 view 不是数据，S2 唯一真话原样）；桥接失败恒 `{kind:"bridge_failure", failure}`（§6.3 码闭集 + child 侧 typed 码，永不与业务拒绝混淆/塌缩）；seam 抛错 → `internal_error`（无细节外泄）。
- **桥时限**：专用常量 `PAYSWAP_READER_BRIDGE_DEFAULT_CONTROL_SURFACE_TIMEOUT_MS = 60 000`（纯本地 durable 读；调整需实测记录）。
- **受信验证者权威（handoff §4 升格法则；wave G「verifiedBy NOT NULL」之上的主机面法则）**：`verifyRecipient` 的 `verifiedBy` 恒由 host 铸造 —— 固定受信验证者常量（desktop main 单一事实源，`payswap:verifier:local-host`），**主机面不接受任何 verifiedBy 输入**（模型/用户输入的验证者身份结构性不可表达 —— 主机面参数无此键）；验证证据仅从允许来源闭集（`PAYSWAP_PARTY_EVIDENCE_SOURCES`）经既有严格 schema 校验（customer-id-alone / 空接受集 / 非法来源 / 非 ISO verifiedAt / 非 positive int freshness → `recipient_verification_refused` 原样）；验证绑定当前修订（`recipient_revision_superseded` 原样）；撤销终局原样；provider customer ID 单独永非已验证证据（wave G 法则原样）。桌面 host 面（Settings → Recipients RPC 通道）是 verifyRecipient 的唯一生产入口 —— verifiedBy 在主机面不可注入，在服务面仅为既有测试面。
- **受保护数据失效通道（handoff §5 升格法则）**：任何向 opted-out / revoked 的迁移必须立即触发 host 失效广播（desktop main → 渲染层既有事件通道，typed 事件）；渲染层经既有 D12.7 失效接线（`clearPluginUiSurfaceFeed` / `clearWidgetState`）清除 PaySwap 面的已渲染数据并以无数据租约重占；后续读经门拒绝（三码原词透传）；已渲染视图的清除不等待用户刷新；本地面板 opt-out 动作同效（动作本身即刻清除）。失效通道永不自动触发读（C6 手动读法则原样）。
- **边界**：面板渲染 = **现有 workspace 面板扩展**（不新增 Class A 表面；`SURFACES`/manifest 不动；current-view controller 增第二视图类型，沿用 newest-read 守卫与 host-context 失效通道）= Worker 3 切片；MCP 工具审批要求原样保留 —— 面板永不自动批准自己的读（handoff §5）；无 provider 写端口、非托管、非第二引擎/第二投影/第二账本；live gate 操作员单独控制（§10）；Windows 单一 MVP 验收目标；I-a 十一态词汇与九域 basis 语义一字不改（本 wave 只做接线与版本化发布，不改投影语义）。

**P8 集成缺陷 —— 写能力门与资格引擎同记录异法（2026-12-11 立法；TL 交接 §6「New Task write pipe」首次端到端走通决策绑定写时暴露；normative 全文 = `docs/payswap/p8/operation-contract-v2.md` §7 + 不变量 I23/I24 —— 本块只记缺陷与指针，法则文本不在此复制）。**

- **缺陷（「P4 词汇补全」同一缺陷类的写侧镜像）**：P5 资格引擎要求结算腿查询携带的每个约束维度都有同类结构化 restriction（否则 `eligibility_constraint_unevidenced`）；intent 编译器与机会装配产出的每条腿恒查询 `purpose`（意图目的码）与 `recipientKind=verified-recipient`。P8 写能力门却把 `purpose` 列为不求值类别（恒 `capability_restriction_not_evaluated`），并以 `beneficiary.destinationKind`（无法定义义、无电池钉住的值域）读取 `recipientKind`。两法作用于**同一条能力操作条目** —— 带 `purpose` restriction 写门拒绝，不带则资格拒绝：任何能力记录都无法把一笔写送过发现产出的腿。能力门电池与资格电池各自 fixture 自洽、从未在同一条记录上相遇（同 P4 先例）。
- **修复 = 写能力门求值集补全（契约 2.0.0 → 3.0.0，major）**：`purpose` 进入求值集 —— 值恒为 host 解析的权威意图目的码（取自绑定腿的 eligibilityQuery；请求无该字段、不可影响裁决）；`recipientKind` 的值域更正为 PaySwap 接收方证据类（`verified-recipient`，与资格引擎同值域，仅对 host 已核验收款方成立）。unevaluated 法则原样：其余类别仍拒绝，证据法则不变（记录仍须显式携带同类结构化 restriction 才可裁决）。
- **RED 证据**：§6 电池在证据齐全的 fixture 上被 `capability_restriction_not_evaluated`（stage `capability`，restrictionKind `purpose`）拒绝 —— 4 failed / 2 passed；新增交叉电池（一条记录同时过资格引擎与写能力门）在修复前同红。

**P8 wave J —— 集成冻结：四个共享接口（TL handoff 2026-12-12「Final P8 Production Integration and Windows MVP Acceptance」§5 冻结令 + §4 FIX-1；2026-12-12 立法；RED 电池先行；worker 实施前的 TL 冻结 —— 三 worker 共享面在此定形，永不各自为政）。** 法则（normative）：

- **客户下一步动作（FIX-1；单一事实源 = shared `customer-next-action.ts`）**：闭集一臂 `provider_checkout`（PayPal checkout 批准 / Paystack checkout 授权 / Stripe 客户认证同归此臂 —— 动作语义由 provider+instruction 承载）；`origin` 恒为字面量 `"provider_response"`（模型供给的 URL 无过门路径）；URL 必须 https、无 userinfo、无非默认端口，host 全等命中 `(provider, environment)` 官方允许表（PayPal 两环境 host 错位即拒）；`operationRef` 与 provider/environment 必须等于 host 期望（别的操作的 checkout 永不被采纳）；record 键集封闭 —— continuation token / 密钥 / raw provider 响应永不入 wire，host 把最小续行状态持久化在 durable 操作状态（按 idempotencyKey 锚定、重启可恢复），wire 只携带 host 铸造的 `actionId`；打开或从 checkout 返回**永不证明结算**（结算只来自权威读回）。**`operation-outcome.ts` 按 blob `86addb0925adae9b4d57f6f766153eb5f296e3d2` 冻结** —— 动作不进 submit/read-back outcome union，由 host 从 adapter 提取面附加（Worker 2 实施；提取只读已认证响应）。拒绝码闭集：`customer_action_invalid` / `customer_action_destination_refused` / `customer_action_operation_mismatch`。
- **写能力证据（GAP-1；词汇表不二开）**：写操作条目骑**既有** capability record schema 与既有状态闭集 `enabled/available/pending/restricted/unavailable`（handoff 的 supported/conditional/unavailable/unknown 语义按此映射：enabled≈supported、available/pending≈conditional、restricted/unavailable≈unavailable、记录中无该操作条目 = 该能力未知/未证 —— 门以 typed 拒绝回答）。派生只来自**可信 provider 证据**（账户配置、凭据权限、已记载 provider 限制）；**adapter 支持某操作 ≠ 连接账户有权执行它**；证据新鲜度、账户身份与环境绑定法则原样（stale/异连接/异环境 = typed 拒绝）。Worker 1 实施 Stripe 优先。
- **收款方目的地解析（GAP-3；face 已冻结于 writeExecutionFace 依赖注入面）**：`resolveBeneficiary({workspaceId, recipientId, revision}) → PayswapResolvedBeneficiary | null` 是唯一目的地来源；`providerDestinationId` 只来自 durable recipient registry 的已验证修订（wave G 证据三元组 + 受信验证者法则原样）；null = 规划门 typed 拒绝 —— 模型永不制造已验证接收方、永不注入未验证目的地。Settings → Recipients 的用户面 = Worker 3 切片；执行计划门消费同一 face（无第二条路径）。
- **操作续行（FIX-1 传播链的持久化半）**：续行状态 = durable 操作状态上的最小记录（actionId、idempotencyKey、provider、environment、createdAt/expiresAt、提取时的 provider 对象引用），由 host 在动作过门时写入、恢复时读回；渲染面只见动作 record + 状态（§6 wire 结局原样），永不见续行凭据。重启后用户从渲染面重开 checkout → 完成后权威读回接续 —— 恰一次/幂等法则原样（重复提交、已消费 grant 下的漂移提交 = 既有 typed 拒绝）。
- **边界不变**：单一权威写路径（`payswap_submit_provider_write` + P7 saga）；`operation-outcome.ts` 冻结；live gate 操作员单独控制；无第二账本（FIX-3 的退款 = 已有证据/对账模型上的**链接事件**，不改写原集合的历史结算 —— Worker 2 实施）；Windows 单一 MVP 验收目标。

**P8.3 —— 用户适配器定义（provider definition）v1：封闭 schema 与严格解析器（产品方向 2026-12-27 · TL handoff「build the user adapter workflow first」§3–§4；规范全文 = `docs/payswap/p9/provider-admission.md`「Frozen v1 definition」—— 本块只记法则与指针；2026-12-27 立法；RED 电池先行）。** 法则（normative）：

- **纯函数、零权限**：`provider-definition.ts` 的 `parsePayswapProviderDefinition(bytes: Uint8Array)` 只读字节 —— 不做任何 IO（无 node 模块、无网络、无账户、无时钟），不抛裸错误。输入是字节而非字符串：签名面日后验证的摘要与本次校验读的是**同一份字节**。合法输出 `{ kind: "valid", definition }` 是深冻结的**不可信但形状合法**的数据：profile 存在性、字段与 profile 的相容性、发布者核验、签名、策略、安装与一切权限都不在本面裁决（归 release policy 面）。未知 profile 因此被解析器接受 —— builder 得以保存草稿并导出评审请求。字节扫描器与内容法则在同目录内部模块 `provider-definition-scan.ts`（零 import、不进 barrel；本模块同名再导出拒绝词表 —— 拆分只为守住单文件 800 行上限，法则原样）。
- **字节级先行**（先于任何结构判断；只报首错，带字节偏移）：≤ 262 144 字节（`definition_too_large`，超限不再读内容）；仅 ASCII —— BOM 与一切 > 0x7F 的字节（即含一切非法 UTF-8）= `definition_invalid_encoding`；字符串内只允许可打印 ASCII 且**不允许任何转义序列**（`\` = `definition_escape_not_allowed` —— 同形字、控制字符与混淆编码的整类攻击面由此消失）；数字只收安全范围内的整数字面量（小数、指数、超过 16 位 = `definition_number_unsafe`；前导零、`-0` = `definition_invalid_json`）；容器嵌套 ≤ 12 层（`definition_too_deep`）；重复对象键 = `definition_duplicate_key`（同键两解是歧义输入 —— 拒绝而非静默取末值）；`__proto__` / `constructor` / `prototype` 键 = `definition_forbidden_key`（扫描期对象以条目数组承载，不可信键永不成为普通对象的属性名 —— 原型污染面结构性关闭）；根值之后的尾随内容、注释、尾逗、单引号归 `definition_invalid_json`。
- **封闭 schema（v1 冻结）**：根恰五键 `schemaVersion` / `publisher` / `providerId` / `version` / `requestedOperations`；未知键 = `definition_unknown_field`、缺键 = `definition_field_missing`、类型或文法不符 = `definition_invalid_field`；`schemaVersion` 恒为字面量 1（其余整数 = `definition_schema_version_unsupported`）。**身份法则**：`publisher` 与 `providerId` 的名字段同一文法（小写字母 / 数字 / 单连字符，字母起头，字母或数字结尾，2–63 字符，每个连字符分段 ≤ 20 字符）；`providerId` 的前缀必须等于 `publisher`（`definition_identity_mismatch` —— 一个发布者永不落进另一个的命名空间）；发布者 `payswap` / `zcode` 及其连字符前缀族保留（`definition_reserved_identity` —— 内置身份归其批准的属主）；`version` 为无前导零的三段式。**操作法则**：`operation` 恒取既有闭集 `PAYSWAP_OPERATIONS`（表外 = `definition_operation_unsupported`，词表不因定义而增长）；`environment` 恒为字面量 `sandbox`（`live` = `definition_environment_unsupported` —— 操作员 live 门与定义面分立）；`profile` 只判形状（小写 kebab 段 + `-v<n>`），存在性归 host；`inputFields` 0–64、`outputFields` 1–64，字段名为小写字母起头的驼峰词（每词 ≤ 20 字符），表内重复 = `definition_duplicate_field`；操作 1–32 项且 `operation` 全表唯一（`definition_duplicate_operation`）；一切数量上限 = `definition_limit_exceeded`。
- **内容法则**（形状合法也不放行，对一切键与值生效）：形似凭据 = `definition_embedded_secret`（带 test/live 标记的 `sk-` / `rk-` / `pk-` 键、私钥块、webhook 密钥、已知令牌前缀、JWT、≥ 32 位十六进制串、> 20 字符的单词）；形似 URL = `definition_url`（scheme、`//`、`www.` 起头）—— 标识符是单词不是令牌。
- **typed 拒绝面**：`{ kind: "invalid", issues }`，每个 issue = 闭集码 + 字段路径（`requestedOperations[2].inputFields[4]`，根为空串）+ 固定说明（+ 字节偏移，结构问题为 null）；**绝不回显输入值**（仅当该值本身是合规短标识符且未触发内容法则时，才允许出现在说明里；不合规的键在路径里记作 `<key>`、在说明里记作 `(name withheld)`）；报告序 = 首个字节级故障 → 内容问题（文档序）→ 结构问题（文档序），总数上限 32；非字节输入（类型误用）= `definition_invalid_input`。任何 issue 在场即整体拒绝（永无「部分合法」的定义）。
- **边界不变**：解析器不注册适配器、不触碰注册表 / 桌面装配 / broker / 凭据；无第二词表、无第二份 schema（规范表 = provider-admission，类型与常量 = 本模块）；live gate 操作员单独控制。
- **有界代价**：解析代价与输入长度成线性，形状检测不得使用会二次回溯的模式（JWT 形状走有界扫描；实测无界正则在 150 KB 的 `eyJ` 长串上耗时 7.5 s，有界扫描 36 ms）。

**P8.3 —— provider 身份法则（provider identity）：内置三家封闭不变 + 命名空间扩展身份不可信直至解析（规范全文 = `docs/payswap/p9/provider-admission.md`「Frozen identity law」；2026-12-27 立法；RED 电池先行；操作契约随之升 `6.0.0`，变更记录 = `docs/payswap/p8/operation-contract-v2.md` §10）。** 法则（normative）：
- **内置封闭不变**：`PAYSWAP_PSP_PROVIDERS`（stripe / paypal / paystack）恒为三项；历史读者与既有 ledger 字节不变。
- **命名空间 id**：`<publisher>.<name>` —— 与 provider definition 的 `providerId` 同一文法（`isPayswapDefinitionProviderId`，无第二份文法）。`parsePayswapProviderId` 只判形状，产出 `{ kind: "core" | "extension", providerId, publisher?, name? }`；非合规输入 = null（永不抛）。类型层：`PayswapProviderId = PayswapPspProvider | \`${string}.${string}\``。
- **不可信直至解析**：wire / 提案 / 规划 / 连接记录里的命名空间 id 只是「待解析的请求」；可用性只来自当前已签名 release policy 把它解析到唯一已批准 release。解析面存在之前，每个消费方对它答自己既有的「未知 provider」typed 拒绝；任何消费方不得按前缀 / 名字 / 子串猜 PSP（`stripe-labs.example-pay` 不是 Stripe）。
- **注册表按 provider id 键控**：跨两类每个 id 恰一个 adapter（单写者法则不变）；命名空间 adapter 必须携带其编译自的 release 绑定 `PayswapExtensionReleaseRef`（`providerId` / `version` / `definitionDigest` / `policyRevision`），缺席、形状不合或绑定到别的 id = 注册拒绝；内置 adapter 不得携带 release。
- **历史字节不变**：存量 plan / grant / 证据 / 收据保留写入时的 id 与契约版本，读者原样接受；不重写任何存量记录（durable 规划半只要求 `contractVersion` 为非空串）。
- **checkout 目的地暂闭**：官方 checkout host 允许表只按内置三家键控；命名空间 provider 无表项 → 其 checkout 动作在 release policy 提供批准目的地之前一律 `customer_action_destination_refused`（fail-closed）。
- **边界不变**：本模块不解析 release policy、不读存储、不触网络；release 绑定的**裁决**（签名、策略新鲜度、撤销代）在 release policy 面。

**P8.3 —— profile 目录 v1（provider profiles）：host 拥有的受评审操作描述 + 定义相容性法则（规范全文 = `docs/payswap/p9/provider-admission.md`「Catalogue v1」；2026-12-27 立法；RED 电池先行）。** 法则（normative）：
- **目录封闭**：`PAYSWAP_PROVIDER_PROFILES` 恰四条 —— `payment-lookup-v1`（`payment_objects.read`）、`hosted-collection-v1`（`collections.create`）、`order-capture-v1`（`collections.confirm`）与 `payment-refund-v1`（`refunds.create`）。定义只能**选择** profile 与字段，永不描述 profile；新增 profile = 受评审的 host 变更，绝不经定义到达（新的金融原语同此）。
- **字段三性**：`selectable`（定义可选择是否暴露）；`mandatory`（必选 —— 定义未选 = `profile_field_mandatory`）；`material`（物质字段：只由 host 从已批准 plan 绑定 —— 定义可列、不可供、不可改）。
- **相容性**：`checkPayswapDefinitionProfiles(definition)` 逐操作裁决 —— profile 存在（`profile_unknown`）、服务该操作（`profile_operation_mismatch`）、所列输入 / 输出字段皆属该 profile（`profile_field_unknown`）、必选输出皆被选中（`profile_field_mandatory`）；全部 issue 按文档序报告，路径沿用定义的字段路径词表；任一 issue = 整体不相容。相容时产出**编译选择**（每操作一条：profile 描述符 + 输入字段（恒含物质字段）+ 按目录序的输出字段）。
- **字段极限**：`projectPayswapProfileFields` 把一组值裁到所选字段并按字段种类校验形状（值一律是字符串；种类规则表 = 规范「Field kinds」：`string` 1–256 个可打印 ASCII；`integer` 规范非负十进制串 ≤ 16 位、无符号无前导零；`currency` 恰三个大写字母；`status` 读回结局闭集；`httpsUrl` https、有 host、无 userinfo、无非默认端口、12–2048 字符；`timestamp` ISO-8601 UTC，与操作契约的时间戳同一规则）；形状不合 = `profile_field_value_invalid`（绝不透传、绝不强转、绝不修补，未选字段一律丢弃）。**缺席（2026-12-28 起成文）**：可选字段缺席是诚实的结局（待定的支付没有结算时间，查无此单没有金额）—— 省略，绝不发明；必选输出与宿主绑定的物质输入必须到场，其缺席同为 `profile_field_value_invalid`。builder 的合成预览与编译后的 adapter 用**同一个**函数 —— 离线测到的就是运行的。
- **status 即权威词表**：`status` 字段的取值 = 读回结局闭集（settled / pending / failed / no-record / unknown）—— profile 的 status 与 authority 的裁决同义，不另立词表。
- **合成样例**：每条 profile 恰一份受评审的合成样例（输入 + 输出；无真实账户、真人或支付）—— 未签名定义唯一可见的数据。
- **边界不变**：本模块不知道 PSP、端点、认证与状态映射（受评审 profile 实现面），不裁决 release 是否批准（release policy 面）；纯函数，零运行时依赖（三处 import 皆只取类型），浏览器可用。

**P8.3 —— release policy v1（签名评审决定 + release 解析法则）：把「形状合法」变成「已批准的一个 release」（规范全文 = `docs/payswap/p9/provider-admission.md`「Release policy v1」；2026-12-27 立法；RED 电池先行）。** 法则（normative）：
- **一个产物**：评审决定 = release policy 文档本身 —— 「对精确字节签名的评审决定安装一个版本」只有这一种实现。策略由 release 授权方密钥（信任锚）签名；定义由策略钉住的 publisher 密钥签名。两道批准相互独立，缺一不可。
- **bundle**：`readPayswapReleaseBundle(bytes)` —— 恰六键的 JSON（`schemaVersion` / `definition` / `binding` / `publisherSignature` / `policy` / `release{keyId,signature}`）；字节法则沿用定义解析器（纯 ASCII、无转义、整数字面量、嵌套 ≤ 12、重复键即拒）；≤ 512 KiB；base64 必须规范（解码再编码得同一文本）；各分量解码后各有上限。签名**分离**且各自覆盖**原始字节** —— 评审与验证之间不做任何规范化，改一个字节（哪怕只是重排版）签名即失效。
- **文档封闭**：`parsePayswapReleasePolicy(bytes)` —— 恰 19 键（`schemaVersion` `decision` `providerId` `publisher` `version` `definitionDigest` `bindingDigest` `contractVersion` `catalogueVersion` `platforms` `mode` `regions` `scopes` `operations` `limits` `publisherKey` `revision` `issuedAt` `expiresAt`），未知键、缺键、形状不合、超限皆为 typed issue（`release_field_missing` / `release_unknown_field` / `release_invalid_field` / `release_limit_exceeded` / `release_duplicate_item`），路径沿用定义词表且永不回显非标识符；issue 按 **schema 序**报告（未知键在其后，文档序），至多 32 条。内置 provider 不得拥有策略。定义面的内容法则（形似凭据即拒）不适用于策略文档：摘要与公钥天然是令牌形状，信任来自签名。
- **先验签后解析**：`verifyPayswapReleaseBundle` 的次序固定 —— 读 bundle → 按 `keyId` 查信任锚 → 对 policy 原始字节验 release 签名 → **此后才**解析 policy 并做其余检查。未经认证的 policy 内容对结果零影响；信任失败只报首个 typed issue，不泄露任何内层细节。
- **交叉检查全报、定序**：两个摘要 → 定义可解析 → 三个身份字段 → 契约版本（major 相等且 minor ≤ host）→ 目录版本（相等）→ 平台 → 许可操作（每个 {operation, profile} 对必须在定义的 requestedOperations 之内 —— 策略只收窄、永不放宽）→ 定义合目录 → publisher 签名 → 时间 → revision。全部 issue 按此序报告，上限 32；依赖前一步的检查在前一步失败时跳过（解析不了的定义没有身份与操作可比）。
- **时间即输入**：验证器不读时钟；`now` 与 `platform` 由调用方供给。有效期 = `[issuedAt − 5 分钟, expiresAt)`；新鲜度在每次使用时重判，不在安装时一次定终身。
- **revision 单调**：验证器以回调取得该 provider 的当前策略摘要（revision + 策略字节串的 SHA-256）。一个 revision 只对应一份文档 —— 比对的是整份策略字节的摘要而非其中几个字段（同号而限额 / 范围 / 有效期有任何不同都是另一份文档）。更低 = `release_rollback`；同 revision 同字节 = 同一决定、标 `unchanged`；同 revision 异字节 = `release_rollback`；更高 = 接受 —— `approve` 解析出 release 并取代先前者，`revoke` 使该 provider 不再有任何已批准 release。摘要形状不合 = `release_invalid_input`（绝不猜）。回调只在其余一切检查通过后被询问，且恰一次。
- **信任锚 = 唯一信任源**：`PayswapReleaseTrustAnchor{keyId, publicKeyBase64}` 由宿主装配供给；空集拒绝一切 bundle。可分发包在 owner 决定签名密钥保管之前不供给任何锚 —— 用户添加的 provider 在其中无任何路径可装。host 只持有公钥；签名密钥留在 release 授权方（插件与商户进程之外）。
- **产出**：`{ kind: "refused", issues }`，或 `{ kind: "resolved" | "revoked", status: "new" | "unchanged", … }` —— `resolved` 带 `release`，其 `ref` 即既有的 `PayswapExtensionReleaseRef`（providerId / version / definitionDigest / policyRevision），并带 `bindingDigest`、`policyDigest`（策略字节串的 SHA-256）、冻结的策略与定义、以及对此法则不透明的 binding 原始字节（解码所得的独占副本）；`revoked` 带冻结的策略与 `policyDigest`。
- **对任何输入不抛**：形状不合一律 typed refusal；代价有界（复用定义扫描器的线性字节法则）。

**P8.3 —— installed releases（已安装 release 的 durable 存储与生命周期法则；规范全文 = `docs/payswap/p9/provider-admission.md`「Installed releases」；2026-12-27 立法；RED 电池先行）。** 法则（normative）：
- **存储 = 事件流**：迁移 `0009_payswap_installed_releases` 的一表 `payswap_release_events`（provider_id / event / at，携带策略的事件另带 policy_revision / policy_digest / bundle / bundle_digest）。INSERT-only（无 UPDATE/DELETE 面）；现行状态由该 provider 的事件按 seq 折叠派生，同一事实不存两处。旧行永不改写，已发布 SQL（0001–0008）一字不改。
- **持久面**（`durableStateInstalledReleases.ts`，经 store handle 的 `appendReleaseEvent` / `listReleaseEvents` 暴露）：写入先校验后事务（拒绝零副作用）；读取逐行校验 `sha256(bundle) === bundle_digest`，任一行不符 = **全读拒绝** `release_store_tampered`；读面返回新建拷贝。
- **安装即验证**：`install(bundle)` 只在 `verifyPayswapReleaseBundle` 给出 resolved / revoked 时写行；refused 原样透传、零写入。验证所需的 `currentFor` 由本存储供给 —— 该 provider 迄今验证过的最高 policy revision 及其策略摘要，**跨越 remove 与重装保留**，故回滚在任何生命周期动作之后都被拒。
- **状态闭集与迁移**：absent → (install) active ⇄ (pause / resume) paused；active|paused → (revoke) revoked-by-user；任意已装状态 → (remove) removed；任意 → (policy-revoked) revoked-by-policy。用户撤销对其 policy revision 终局：同 revision 再装 = `release_revision_revoked`，只有更高 revision 可装。remove 之后同一 bundle 可重装（全新安装）。
- **使用时重验**：`resolve(providerId)` 与 `activeReleases()` 对现行 bundle 按当前的信任锚、当前时间、当前平台重新验证；过期（`release_expired`）、锚被撤、平台变更 —— 一律不运行，但记录不改写。`resume` 同样先重验，失败则维持 paused 并透传拒绝。
- **时间与信任皆注入**：`now()` / `platform` / `trustAnchors` 由宿主装配供给；本模块不读时钟、不读环境。信任锚在场时逐个形状校验 —— 配置错误 = **构造失败**（绝不静默丢弃；与 release 法则「说不清自己的信任就什么都不验证」同一条纪律）。
- **缺省无锚**：生产装配 `createPayswapDurableStateProduction` 缺省不供给任何锚 —— 可分发包因此不信任任何 release 授权方，用户添加的 provider 在其中没有可装的路径；宿主显式供给 `releaseTrustAnchors` 时同一 bundle 才可装。
- **不动过去**：收据、证据、计划操作、customer 动作、恢复冻结各有其表；此处任何事件都不写它们。
- **对任何输入不抛**（库关闭除外 —— 沿用 store 的 `assertOpen` 纪律）；typed 拒绝码闭集：`release_event_input_invalid` / `release_store_tampered` / `release_not_installed` / `release_state_conflict` / `release_revision_revoked`，加上 release 法则自身的拒绝码原样透传。

### Merchant receipt history across tasks

The existing get_execution_status operation accepts a merchantReference across tasks or history set to all or outstanding. An explicit executionId or intentId always stays task-local. The empty request retains its original task-local meaning. A shared receipt row has kind receipt, provider, account label, connection ID, mode, status, amount, currency, nullable provider payment reference and optional merchant reference and settled time. Never include authority, an execution key, origin workspace, receiptOwner or chat text. Return at most 64 matching rows, newest submitted first. Repeat with the same filters and offset equal to nextOffset if present. Keep ambiguous results separate.

### Repeated booking requests

The request_authorization result existing_collection is read-only. It contains a booking, provider, mode, amount, currency, last recorded status and nullable payment reference, with a settlement time when verified. No proposal, operation key or reusable authority is returned. The merchant must supply a distinct reference and approve a fresh card for an additional payment.

### Checkout card visibility

The desktop supplies the issuing task session on the card and result events. It stays outside the signed payment terms. Only the originating window receives the provider reference. The composer selects the matching session even when it remounts or another task is open in the same window. New Task history remains a separate authorized receipt query.

### New payment provider from Settings

The [sandbox mapping contract](../../../../docs/payswap/p8/custom-psp.md) applies to the reviewed HTTPS JSON binding. The creator supplies data only. The signed release, operator-approved destination, verified test merchant, operation permissions and host card remain separate gates. An unsigned mapping cannot make network calls. No secrets in definitions, preview, receipts or chat.
