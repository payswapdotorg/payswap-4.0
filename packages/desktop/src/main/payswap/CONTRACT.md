# desktop-payswap

## P8.3 · Merchant review

Apply the trusted main-frame rule to the dedicated adapter channel. Bind reviews
to the sending window. Use the supervised account runtime's durable state.
Only host assembly may supply trusted release keys and binding descriptions.
Default to no trusted releases. Test signers and transport never ship.

## P8.3 · Installed adapters in the account runtime

The host's catalogue switches the account path on: a host that can install
adapters can hold their accounts. Assemble it on first use, from the same
durable state the installer uses, and never at boot. Without a catalogue
nothing is assembled, and no account, service or transport is invented. The
lookup face takes the owner gate first and the current runtime's reader
second; a refusal from the reader is a typed value and never a reader error,
and an unassembled path is an honest reader error.

**The write half of the same path.** `adapterCatalogue.writeTransports` is the
host's supply of one write transport per service and write profile it can serve;
it is forwarded with the read transports into the runtime, which assembles the
installed write path from the same record, catalogue, account half and lookup the
read uses, and exposes it as `installedAdapterWrites` — null without a catalogue.
The write face is built with that path when the runtime has one. Each time it
builds its registry it runs `registerPayswapInstalledWriteAdapters` over the path,
so the running releases' adapters sit beside the built-ins at planning, at dispatch
and before a read back, and nothing is kept between builds. For a namespaced
provider it asks the assembled adapter's `askPermission` before the planning gate,
and a refusal is the outcome with zero provider calls and nothing planned. Every
leg port it builds carries `createPayswapReleaseRunningReader` over the durable
release record. The authorization face is built with the same path and asks the
same permission before a card is issued for a namespaced provider, so a merchant is
never asked to approve a write the account has not permitted. The shipped assembly
supplies no catalogue and none of this is assembled; the law is in the services
contract, under "The registration loop, and the permission before planning".

**An approval names the release and the installation it was reviewed under.**
The field is decided in the shared contract, under "The release a write is
approved under". Once the permission is given, the authorization face asks the
record — `readPayswapInstalledApprovalBinding` — and puts the release and the
barrier it answers on the tuple before `issueProposal`. A release that stopped
running between the two questions answers `release_not_running` and no card is
issued. Nothing on the wire supplies either field.

**Both write routes ask the record again before anything is assembled.**
`installedApprovalRefusal` in `writeExecutionInstalled.ts` is asked of every
bound grant whose payer is a namespaced provider — a full request and a proposal
contination alike — right after the binding. A grant whose tuple names no release
is not an approval of an installed write: `approval_not_bound`. A release that is
not running: `release_not_running`. A release whose four fields differ from the
record's: `approval_stale`, the case of an update. The same four fields under
another barrier: `approval_stale` as well — the installation that was reviewed is
not the one installed now. Each is a typed outcome with nothing planned and
nothing sent. Then the permission is asked as before, and the planning gate takes
the release from the adapter as before; the two must now agree with what the
merchant approved. A proposal continuation admits a namespaced provider only
when its tuple names a release for that provider, and the request it builds
carries the provider as the tuple does. A grant that names a release must match
the request's provider, account and amount, as the `checkout` terms do for
Stripe; the Stripe arm is unchanged, and a built-in provider is never asked.

**Verifying is a read** (decided 29 December 2026, product owner; the field is
decided in the services contract, under "Verifying is a read"). The refusals above
bind a plan's *dispatch* to the release and installation it was approved in. They
do not bind its read-back. Startup reconciliation, the explicit refresh and the
banner's check all build their registry from the release that runs now, and the
assembled adapter's `readBack` keeps only the plan's identity — provider,
idempotency key, account and environment — and no longer its release or
installation. The lookup the read goes through asks the account for the
installation that runs now, as every read of an installed adapter does. So a
payment that settled after an update reaches durable `settled`; after a removal it
is not read at all; after a reinstall it stays `unknown_do_not_resubmit` until the
merchant permits the lookup again, and the next read verifies it. No grant is read
or consumed and the write count never moves: a plan approved under the earlier
release still cannot run. A lost reply is the exception — its reference is
recovered only by the release and installation that sent the write.

**Approval continues the request** (decided 29 December 2026, product owner; the
card's names are decided in the shared contract, under "The card names what is
approved"). When the merchant approves a card, the host itself continues the
approved proposal through the write face — the same face `submit_provider_write`
calls, built under the runtime that runs now, in the task that asked for the
card, which the proposal record now carries as `targetSessionId`. The merchant
never reports the approval, and the agent is never waited on. One execution per
approved proposal: `createApprovedProposalContinuation` holds one promise per
proposal, and the host's continuation and any agent call for that proposal —
arriving while the card is undecided, while the request is in flight, or after
it finished — return that one outcome; the evidence log underneath stays the
authority across restarts. An agent's call for an undecided card waits for the
decision, bounded, and a card still undecided at the end of the wait is left to
the face's own `approval_required`, which says the host will continue by itself.
The scope is the task that asked: the intent was compiled there and only there
does the face find it. A proposal whose record carries no task — issued before
this law — is continued only by the agent's call, under the caller's scope. What
became of the card is pushed where the card was as typed data
(`payswap-card-settled`): the outcome class, one sentence the host composes from
the face's answer, and the provider's reference when one is known — never a
grant, a link or an execution handle. A decline is announced the same way and
sends nothing. The decision reaches the continuation before the card is
dismissed (`cardPush`), so an outcome that lands first still has its place.
An outcome nobody can confirm is uncertain, never "not sent": a halted reply or
a host exception answers "Approved — outcome unconfirmed. Check the payment
status before taking further action." — what happened is unknown, so the card
says what to do next, and the ledger stays the authority. The Financial
workspace switching off takes the surfaces with it: main withdraws the pending
proposals and then broadcasts `payswap-cards-cleared`, so every rendered card
and outcome leaves the screen at once (roadmap: an opt-out "immediately
invalidates rendered protected surfaces").

A checkout remains attached to the task and trusted window channel that issued it.
Opening another window must leave the first approval usable. Only the matching
principal, workspace, session and channel may join an in-flight result or replay
the proposal. The host sends the result only to the issuing window while it still
owns that task. A missing owner or uncertain reply never authorizes a new attempt.
Finish asynchronous card preparation before checking the window and the booking
a final time. No await separates that final check from issuing the card.

**A refund continuation is bound to the payment it returns** (decided 30 December
2026, product owner; the field and its one source are in the shared contract,
"A refund names the payment it returns"). The authorization face resolves the
original payment from the host's own evidence ledger — the settled dispatch on
the payer's connection whose provider reference the merchant's conversation
named — and the tuple carries it as `target` before the card is shown; an
unknown or out-of-account reference is a typed `refund_target_unknown`, never a
card. The approved continuation materializes the reversal's subject from the
tuple's target (`existing_object`) with the tuple's amount, and everything
downstream keeps its own law: the transaction gate re-reads the provider's
evidence fresh at execution and refuses `refund_exceeds_remaining`, and the
charge-level refund reservation serializes concurrent reversals of one payment.
A decline sends nothing, as with any card.

**A plugin is available from the next task** (decided 29 December 2026, product
owner). The enabled set and its configuration are read once per agent process,
so a plugin enabled while tasks are open was invisible to them until the
application was reopened. After every plugin change a task can see — enabled or
disabled, installed, uninstalled, updated, configured or reset — the agent
service retires the idle agent processes (`ZCodeAgentProcessManager.disposeIdle`),
and the next request in each workspace starts a process under the configuration
that runs now. Idle means alive, no request in flight and storage start-up
settled (`zCodeAgentProcessIsIdle`); a process mid-task is left alone and keeps
its configuration until it is idle. A dry run changes nothing and retires
nothing. A process that starts while the change is being recorded starts under
the configuration it read; the next idle retirement covers it.

**Simulated is said** (decided 29 December 2026, product owner). A simulated
adapter's outcome is described as simulated by the host, not by the model: the
write face's final status sentence begins "Simulated — no real money moved."
for a plan whose provider's running release the catalogue marks simulated
(`readPayswapInstalledReleaseEnvironment`), and the card's outcome line says the
same. A model's tool descriptions may only describe a payment as the host's
answer does and may offer no link or button the answer does not carry.

Payment approvals use the originating window’s reader port. Main validates the current frame, principal, workspace, session and consent before issuing a card or dispatching an approved request. Customer-action notifications carry no checkout data. The renderer requests an owner-filtered snapshot and submits an action ID for open/copy. Main resolves the URL from durable state and validates it again. Open/copy additionally recheck the Session expiry inside main at click time (the renderer's disabled button is never the authority); an expired Session answers typed `customer_action_expired`. An explicit check request resolves the action ID through the same owner-filtered snapshot and runs the existing reconciliation scoped to that operation's idempotency key; concurrent checks converge on one in-flight read-back with zero provider writes. Full navigation cancels the old approvals and clears the session. A retained host can accept fresh requests when the trusted renderer syncs again. Window destruction detaches the channel. See [customer journey acceptance](../../../../../docs/payswap/p8/windows-payment-journeys.md#preview-2-regression-contract).

PaySwap 桌面 main 进程 payswap 装配（ADR-12 D12.7 批准通道「the real IPC mapping,
the production trusted-origin value」+ ADR-15 D15.4 broker-peer helper 桌面供给）。
法则（三检/映射/host/challenge 存储、helper 供给键常量）住 shared-payswap；本模块
只做装配：把真实 `IpcMainInvokeEvent` 交给法则、供给主窗口 URL 作为受信 origin
来源、把随包 helper 对解析成 agent env 供给键。

意图：§1.6.2 item 3 的桌面半 —— 批准事件必须到达主窗口的 service port/IPC，host
按 expected webContents / 主框架 / 受信 application origin 三检拒绝一切其它来源；
ADR-15 D15.4 的桌面半 —— Windows 发布包携带 helper（binary + manifest 成对），
生产 win32 agent 装配期拿到 `PAYSWAP_BROKER_HELPER_{PATH,SHA256}` 供给。

不变量：

- 通道无条件注册是安全的：无 pending proposal 的事件得到 typed `proposal_unknown`
  （fail-closed）；发卡面另有 T3 金融模式 live 读门（非 S2 = 拒发）。
- 受信 origin 每次解析事件前从主窗口 URL 现读（不吃构造期快照；空 URL = 全拒）。
- 本模块不持任何业务状态 —— proposal/challenge/grant 全在 host（shared 法则）。
- helper 供给永不伪造：digest 失配/缺对/null helper/非 win32 → 空对象（诚实不注入，
  agent 落 degraded_refusing）；operator 已设任一供给键即整体让位；注入时验证与
  spawn 时 `verifyHelperBinary` 是同一 digest 的两次验证，不是旁路（D15.5）。

与其它模块的交集 hook 点：desktop main 入口（desktopPayswapBootstrap.installDesktopPayswapApproval
—— D12.7 desktop Browser E2E 臂的注册半）调用 `installPayswapDesktopApprovalIpc` 并供给真实的
`getMainWindowFrameUrl`（主窗口 webContents）与 `financialMode` reader（financialModeReader：
`~/.zcode/cli/config.json` fresh 读 —— T3 live 门）；cardPush 把发卡/消除事件经
`PAYSWAP_DESKTOP_CARD_CHANNEL` 推给目标卡实例（Class-B 投影模式的投递半，preload 暴露
`payswapResolveApproval` / `onPayswapCard`）；E2E 观察桥（shouldEnableE2ETestBridge 门）
在测试模式挂 `globalThis.__zcodePayswapDesktopApprovalE2E`（P2+ request_authorization
接线前的发卡调用方入口 —— D12.6 in-process 纪律）。发卡调用方是 P2+ 的
request_authorization 接线。`resolvePayswapBrokerPeerHelperSupply` 由
desktopRuntimeEnv.ts 的 `buildHostProcessEnv`（CUA-helper-app 供给先例）调用 ——
打包态 `process.resourcesPath/payswap-broker-peer/`，dev 态 bundled-tools 相对路径
回退；P1 仅 win32，darwin 桌面资源在 P9 平台加固子里程碑前不携带 helper。

P2 增补（Gate E2 desktop 行，addendum §5.2）：`pspCredentialKeyStore.ts` ——
PSP cipher 随机键的 safeStorage 键仓（Electron main 是唯一能访问 safeStorage 的
进程；host 是 utilityProcess）。不变量：

- at-rest：键文件（app 配置目录 `payswap-psp-safe-storage-key`）只含 safeStorage
  包裹产物，0600 私有模式；仓自己从不写明文、fallback 派生物或第二份。
- fail-closed 两级：①safeStorage 不可用 → null；②Linux 后端不在认可闭集
  （`basic_text` / `unknown` / 未知名 —— 硬编码密码不是 OS 钥匙串保护，见
  `pspSafeStorageBackendPolicy.ts`）→ null。两级都不建文件、不 memoize；
  services 侧对 `payswap:psp:*` 键 typed 拒绝；拒绝先于任何读/写。
- 首写往返验证：fresh 包裹产物解不回原键 = 不可用（不落盘、可重试 ——
  fresh blob 无既有密文依赖，与既有文件的 typed 解包失败区分）。
- 无静默轮换：包裹解不开（钥匙串更换/迁移）→ typed
  `PAYSWAP_PSP_KEY_UNWRAP_FAILED`（shared 法则），文件字节原样保留。
- 并发：ensure 内部串行（in-flight 去重）—— 同一键、恰一次落盘；成功后
  memoize。
- IO 全注入（safeStorage 端口 + 平台值 + fs 端口）—— 法则级测试无 Electron
  依赖（`getSelectedStorageBackend` 是 Linux-only API，仅 linux 平台查询）。
- 交付（ADR-P2-2 Decision 2/5 —— 旧「spawnHostProcess 的 hostProcessLocalEnv
  通道交付 host」已取代）：解包键经 `buildPayswapPspHostEnv`（shared 法则单一
  实现）组装为 `ZCODE_PAYSWAP_PSP_KEY`，作为 desktop main 内账户运行时的
  **进程内 env 视图**（accountRuntimeWiring 法则 2）；键与 PSP 密文不出
  main 进程。入口接线已随 P2.2 连接流与其 desktop Browser E2E 臂落地。

P2.2 slice 6 增补（ADR-P2-2 —— 账户运行时的进程安放）：`accountRuntimeWiring.ts`
—— desktop main 的受监督账户运行时装配 + broker reader 桥的服务端半
（`shared-payswap/account-reader-bridge.ts` 两端共享法则的 main 侧消费）。
ADR-P2-2 Decision 2 同时**取代**上段「由 spawnHostProcess 的
hostProcessLocalEnv 通道交付 host」的交付条款（桌面拓扑下收窄为进程内交付 ——
`ZCODE_PAYSWAP_PSP_KEY` 不再注入 host env；law 决策表与键契约零改动）。
不变量：

- **受监督运行时**：每桥请求先 warmup（现读键 store）；键可用性变化
  （absent↔present，含故障的 fail-closed 语义）才重建 runtime —— credential
  service 的 PSP 键是构造期快照，「按需重建」是 fresh-read 的 honest 组合：
  钥匙串恢复/故障后无需重启。键状态不变 = 同一实例（单写者；连接 UI 半经
  getRuntime 共享同一 service 面）。重建只发生在桥服务端的串行点 —— 无
  in-flight 竞态。`runtimeRebuilds` 是其可观测面。
- **env 视图恰 warmup 产物**：runtime env 只含 `ZCODE_PAYSWAP_PSP_KEY`（或
  空集）—— server 行的 `ZCODE_CREDENTIAL_SECRET` 不进入桌面装配。
- **fail-safe**：warmup 抛出 → 空集 env + onWarmupError，readers 照常应答
  （Gate E2 拒绝留在操作面）。
- **桥法则**（shared 单一实现，两端共用）：消息闭集 strict zod、per-op 值双端
  校验、typed refusal 作数据透传、reader throw = §7.3 internal_error 类、
  服务端串行（响应序 = 请求序）、每呼叫 15 s 有界时限、桥缺席 = reader
  缺席的 fail-closed 缺省。
- **IO 全注入**（keyStore/runtime 依赖/port）；入口接线（main 入口装配 +
  spawn 时的 MessagePort 转移 + host 侧 stub 进协调器）随连接流切片与其
  desktop Browser E2E 臂落地（D12.7 纪律不变）。

P2.2 slice 7 增补（ADR-P2-2 Decision 4 + Addendum —— 连接 RPC 通道）：法则住
`shared-payswap/account-connection-rpc.ts`（单一实现纪律）；本模块增
`accountConnectionIpc.ts`（Electron main 装配 owner）与
`desktopPayswapBootstrap.installDesktopPayswapConnections`（键 store + 受监督
运行时 + 连接 IPC 的单一装配调用）。不变量：

- **受理面在 main**：connect/revoke/refresh/list 四操作进程内直达账户服务
  （doc 06 §2.2 的 additive RPC channel）；operator 供应的 connect 秘密只在
  renderer → main 的 connect 请求里出现（唯一必经边界 —— ADR-P2-2 Decision 4），
  一切响应形状结构上无秘密位（per-op 结果 = 既有账户法则 schema）。
- **三检先于载荷解析**：主框架 + 受信 application origin（approval-origin 法则
  复用，无 expectedWebContentsId 位）；受信 origin 每请求现读主窗口 URL（空 =
  fail-closed 全拒）；不可信发送者的载荷不解析、服务不触达。
- **typed refusal 作数据**：服务的 refused 结果（Gate E2 存储 refusal 等）原样
  跨 IPC —— 连接 UI 呈现 typed 拒绝（Gate E2 E2E 条款）的通道半。
- **通道失败闭集**：unauthorized_origin / malformed_request / internal_error；
  防御纵深 —— 服务产出经 per-op 法则校验后才上 IPC（畸形值本体永不渡 IPC）。
- **键文件路径 pin**（ADR-P2-2 Addendum C）：`getAppConfigDir()`（setDataBaseDir
  钉过的 CLI 数据根）+ `payswap-psp-safe-storage-key` —— 与连接记录 store、凭据
  store 同一解析基准；桌面装配不另设路径。
- **入口接线（main/index.ts 的真实调用 + app-ready 预热 + preload/renderer 面）**
  随连接 UI 与其 desktop Browser E2E 臂落地（D12.7 纪律；本切片交付装配调用与
  法则级/装配级证明）。桥入口接线（spawn 端口转移 + 窗口 host 透明中继 + agent
  侧 stub）按 ADR-P2-2 Addendum B 的传输细化实施（下一切片）。

P2.2 slice 8 增补（连接 UI 的入口接线 + renderer/preload 面 —— D12.7「入口接线
随活的窗口证明」的兑现半）：`main/index.ts` 在批准装配旁调用
`installDesktopPayswapConnections`（同一 `getMainWindowFrameUrl` 现读来源），
app-ready 预热在设置引导（`setDataBaseDir`）**之后**进行 —— 键文件路径解析依赖
CLI 数据根（Addendum C pin），预热结果不缓存（accountWarmup 法则 1）、fail-safe
永不阻断启动（法则 2）。renderer 面：preload 暴露
`payswapConnectionRpc`（`PAYSWAP_DESKTOP_CONNECTION_IPC_CHANNEL` 的结构化透传，
不持任何判定）→ `IPlatformService.payswapConnectionRpc`（shared 类型面）→
`desktopPlatform` 装配 → 设置页 `payswap` 分区（桌面专属 —— 连接 RPC 面只住
desktop main）消费（`@zcode/ui/payswap/PayswapConnectionsSection`；呈现法则住
`connectionUiPresentation.ts`，电池在 packages/ui/test）。不变量不变：三检/
闭集/typed-refusal-作数据/秘密单向性全部住 slice 7 的法则（零改动）；slice 8
只交付接线与呈现面。

P2.2 slice 9 增补（ADR-P2-2 Addendum B —— 桥入口接线：spawn 端口转移 + 窗口
host 透明中继 + agent 侧 stub）：传输法则常量住 shared-payswap
`account-reader-bridge.ts`（`PAYSWAP_READER_BRIDGE_NOTIFICATION_METHOD` stdio 载波
方法、`ZCODE_PAYSWAP_READER_BRIDGE_ENV` spawn env 可用性标记、
`readPayswapReaderBridgeCallId` 中继路由读 —— 恰一字段，零合法性裁决）。本模块
增 `accountReaderBridgeEntry.ts`（main 侧半）：`MessagePortMain` →
`PayswapReaderBridgePort` 的零语义适配 + `createPayswapReaderBridgePortMinter`
（每窗口 host 一个通道：port1 serve〔`runtime.serve`，close → `server.stop()`〕、
port2 转移；通道工厂抛出 → null，fail-safe 不阻断 spawn）。`desktopHostProcess`
的 spawn 流在 init 消息后随独立消息（`PayswapReaderBridgePort`）转移 port2；
`main/index.ts` 经模块级可空持有接线（装配缺席 = 零行为变化）。窗口 host 侧
（`packages/desktop/src/host/payswapReaderBridgeRelay.ts` + host/index.ts）：
main 端口接管（parentPort 消息分支）+ 三个泳道每个 protocol client 的
`onZCodeProtocolClient` tap + `agentSpawnEnv` 可用性标记（端口在活才注入
`ZCODE_PAYSWAP_READER_BRIDGE=1`）。agent 侧（bootstrap `payswap-broker/
stdio-bridge-port.ts` + `zcode-protocol-entrypoint.ts` + `zcode-protocol/
transport.ts`）：env 标记在活才构造 stdio 适配器 + 桥 stub（两个 reader 面进
协调器 options）；桥载波通知帧经 transport 的 `consumeNotification` sideband
**旁路串行队列**（生成请求 handler 内的工具执行等待桥响应，排队 = 死锁 —— 这是
传输形态的成立判据）；标记缺席 = reader 缺席 = 既有 fail-closed 缺省（headless
CLI 拓扑不变）。不变量：中继不校验、不改写、不解释桥消息语义（zod 校验只住
真正的两端 —— 「两端共享单一实现」纪律不因中继而稀释；中继不是端）。法则级/
装配级证明：`bootstrap/tests/payswap-stdio-bridge-port.test.ts`（适配器 + 队列
旁路 + 端到端 stub 往返）、`packages/desktop/test/payswap-reader-bridge-relay.test.ts`
（中继透明性/路由/缺席-故障有别/生命周期）、`packages/desktop/test/
  payswap-reader-bridge-entry.test.ts`（端口适配 + 铸造端到端经真实受监督运行时）。
  desktop Browser E2E 桥臂归 CI（本地 file:// modulepreload 环境缺陷不变）。

P3-D 增补（协议宿主的进程安放）：法则住 `services-payswap/protocols/`（shared
CONTRACT「P3 协议适配器边界」+ services CONTRACT「P3 协议宿主边界」）；本模块
只在 `accountRuntimeWiring.ts` 的受监督运行时里**持有**它。不变量：

- **一个 PaySwap 运行时**：协议宿主（services 的 `createPayswapProtocolRuntime`）
  住既有的 desktop main 受监督账户运行时 —— `protocolRuntime` 是其只读面；
  不另起第二个运行时 / 注册表 / 账本。
- **恰装配一次，不随账户运行时重建而重建**：键可用性变化会重建账户运行时
  （上节法则「受监督运行时」），协议宿主的 challenge 注册表**不**跟着重建 ——
  否则一次钥匙串事件就会静默重置重放状态。协议运行时在构造时创建（纯内存
  装配，无 IO、不触键 store），账户运行时仍保持懒装配。
- **时钟同源**：协议宿主的过期裁决时钟与账户运行时共用同一注入的 `now`
  （生产 = 真实时钟）；进站调用不接收时间参数。
- **生产面不发收据**：`protocolRuntime` 的返回面只有 `protocolHost`（收据发射
  只收 `evidenceRef`，无证据签发能力）—— P3 的桌面宿主对任何协议都发不出
  协议收据（P7 的执行/对账权威接管签发后才有）。
- **与凭据保管正交**：Windows 生产组合（`credentialCustody: "custodian-required"`
  + 无 custodian 桥）下账户 connect fail-closed 拒绝，协议边界照常 —— 协议面
  不触 provider、不触 PSP 键仓。
- **尚无生产入口**：P3 只装配宿主边界；协议消息进入产品的入口（P6「protocol
  translation at the edge」）落地前，没有任何生产调用方触达 `protocolHost`。
  这是有意的（addendum §10「Integration remains disabled until its evidence
  and acceptance suite passes」）。
- 装配级证明：`packages/desktop/test/payswap-protocol-runtime-wiring.test.ts`
  （真实 `installDesktopPayswapConnections` → 受监督运行时 → 协议宿主；重建
  不重置重放状态；无签发者；custodian-required 组合；保全）。

P8 wave A2 增补（accountRuntimeWiring 法则 8 —— 统一工作区概览 face）：桥的
workspace_overview face 把 services 的 createPayswapWorkspaceOverview（wave A 读面，
原样）绑到**现行**受监督账户运行时 —— 每次调用经 ensureRuntime() 现取（键可用性变化
后的重建运行时即被拾取）；凭据/连接状态逻辑零重建；只有 connected 连接触达凭据。
**scope 门**：face 只在 resolvedScope.principalId === PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID
（shared local-principal.ts 单一事实源）时应答 —— 它是本地连接仓的唯一属主（原生桌面
拓扑里连接记录是用户级全局的；多主体模型属 server 部署）；其它主体在触达任何
store/凭据之前抛出 → 桥 reader_error → dispatch internal_error（fail-closed、零行、
零披露）。desktop 永不铸造 principal —— 只比对（P5 wave F 法则 A）。装配级/旅程级
证明：packages/desktop/test/payswap-p8a2-production-journey.test.ts（真实
installDesktopPayswapConnections → 真实桥 → scope 门 → wave A 服务 → 真实账户服务：
聚合/显式/scope 门/401 翻转持久化/真实 ENOTDIR 写失败的行隔离/桥上秘密扫描/空工作区/
重建拾取）。

P8 wave D3（生产 durable 装配拥有权，2026-12-06）：法则全文住 shared CONTRACT
「P8 wave D3」。`createPayswapDesktopAccountRuntime` 拥有恰一
`createPayswapDurableStateProduction` 装配（首次访问时以 services
`getZCodeDataRootDir()` 解析 dataRoot —— 与连接/凭据 store 同一 CLI 数据根；
`setDataBaseDir` 之后才触达），`installDesktopPayswapConnections` 经受监督运行时
暴露同一装配；main 入口在 app quit 时 close。生产 saga/对账恒经该装配构造
（evidence 参数面不存在），重启重开同库、证据跨进程存活；内存账本只住法则电池。

**native e2e 驱动面**：`shouldEnableE2ETestBridge` 双门禁（专用 build flag + 真实
runner run id）为真时，`installDesktopPayswapConnections` 把同一生产装配以进程内
getter 挂到 `globalThis.__zcodePayswapDesktopDurableStateE2E`（`getDurableState`）；
无 IPC/网络面、无凭据或 provider 写端口面，普通/生产运行不挂。e2e 经该挂点驱动
真实 CLI 数据根上的证据追加、对账、进程重启存活与篡改拒绝 —— 装配拥有权与
`<dataRoot>/payswap/payswap-state.sqlite` 路径法则不因测试面改变。

P8 wave E（协议宿主 durable 准入接线，2026-12-06）：法则全文住 shared CONTRACT
「P8 wave E」。受监督运行时的协议运行时（P3-D 法则 6，恰装配一次）以**惰性委托
端口**（首次调用才触达 `durableState` getter）把同一生产 durable 装配的 store 作为
`durableAdmissionConsumption` 供给协议宿主 —— 恰一消费权威、恰一装配；dataRoot
惰性解析时序（`setDataBaseDir` 之后）与装配时机法则不因接线改变。

P8 wave I-b-1（control surface 桥 op + desktop 生产接线，2026-12-07）：法则全文住 shared CONTRACT
「P8 wave I-b-1」。`control_surface` op 以 workspace_overview 同款加入 reader-bridge 闭集（additive
版本化臂，zod 双端各校，face 缺席 = 诚实 reader_error）；accountRuntimeWiring 新法则 9：
`controlSurfaceReader` face = 法则 8 属主门原样（非属主在触达任何 store/凭据之前抛出）→ 现行
`durableState.store.assembleControlSurface`（candidates 恒自 durable 投影 listIntentProjections；
recipient 证据恒自 durable resolveRecipientRecord —— 进程内注册表自生产路径退役；execution
/journey 快照经注入读取面，缺席 = 诚实空，永不伪造 authorized）；身份违规抛出 reader_error，
权威裁决（门拒绝 / 输入无效）= typed 值原值上网；face 时钟 = 运行时时钟。

**P8.3 (decided 29 December 2026) — an execution status item names what it answers.**
`get_execution_status` is how "Did AC-44 get paid?" is answered after a restart, when
nothing is held in memory. Each item is found by the merchant's reference — the intent
id on the durable plan — and carries three more fields, each read from the host's
records and none from the caller: `intentId`, the merchant's reference; `provider`, the
provider the plan ran on; and `paymentReference`, the provider's returned identifier,
taken from the latest `leg-outcome` or `read-back` record for that operation, or null
before the provider has answered one. The two references are kept apart: the merchant's
is the plan's and the provider's is the evidence's, and neither is derived from the
other. A caller who wants the receipt's terms then asks `adapter_lookup` with exactly
what the item named — no hard-coded provider and nothing remembered. The face stays
read-only: it touches no provider.

### Windows checkout recovery · 2026-12-21

The saved plan owns the approved amount and currency. Stripe's authenticated create and open Session reads must match both before the desktop may offer checkout. Persist the original Session reference even when no link can be offered. Never promote a conflict to a new request. The host authorizes each check before joining and before returning. Coalesce only the provider read for the original operation. A revoked caller receives no status. The renderer owns transient progress and localized failure feedback. Only durable reconciliation determines the payment result.

The host binds the one stored checkout action to the owned plan and its acknowledged dispatch again on startup, list, Open and Copy. The action row ID, operation key, operation and leg, provider and environment must agree. Reuse the shared action validator. For Stripe Checkout, require a recorded collection Session. If the hosted URL exposes a test or live Session ID in its path, it must agree with that dispatch and environment. Never infer an identity from an opaque link or URL fragment. Missing, ambiguous or conflicting action evidence cannot offer a payer link. Preserve the original attempt for read-back. An independently settled payment still projects its stable receipt without the rejected action. No new write, URL rewriting, secret export or change to the reconciliation verdict is permitted.

```mermaid
sequenceDiagram
    participant Card
    participant Host
    participant Ledger
    participant Stripe
    Card->>Host: Check payment
    Host->>Ledger: Verify owner, consent and operation
    Host->>Stripe: Join or start original Session GET
    Stripe-->>Host: Provider observation
    Host->>Ledger: Verify terms and record verdict
    Host->>Ledger: Recheck current caller access
    Host-->>Card: Authorized update or refusal
```

### Merchant receipt history across tasks

The desktop binds new collection approvals to an optional receiptOwner derived from the active OAuth issuer and stable user ID. An unavailable identity produces no cross-task ownership. Recheck at submission and on every history read. Sharing requires the same local principal, profile, signed-in owner, enabled financial mode, eligible source and destination workspaces, and a connected account with matching provider, connection ID and mode. No branch may use a caller-supplied owner or infer ownership of earlier unbound payments. Task-local IDs retain their original scope. Legacy receipts stay in their original task.

### Repeated booking requests

Check the host-bound booking against the same merchant and account immediately before issuing a card and before a new dispatch. A new task or intent does not make a new payment. Keep the second check and reservation synchronous. A pending card or approved request remains exclusive until submission, expiry or invalidation. Unknown, contradictory and submitted requests stay blocked. Only authoritative non-settlement clears an earlier submission.

When the host loses the reply to an approval and cannot confirm what happened, both host and agent retries for that proposal return the uncertainty in the same runtime. Use the status reader for reconciliation.

### Compared checkout

The host alone can configure a scoped collection quote source. The approved ceiling must match both the current route verdict and the continued request. The estimate never increases the collection amount. An ordinary unquoted collection keeps its zero fee disclosure. Stripe Checkout retains its separate zero PaySwap fee contract.

When access ends, withdraw existing cards and notices. A late result for a withdrawn proposal must never restore it, including after a new opt-in. Durable receipts stay available through authorized status requests.

### New payment provider from Settings

The [sandbox mapping contract](../../../../../docs/payswap/p8/custom-psp.md) applies to the reviewed HTTPS JSON binding. The creator supplies data only. The signed release, operator-approved destination, verified test merchant, operation permissions and host card remain separate gates. An unsigned mapping cannot make network calls. No secrets in definitions, preview, receipts or chat.
