# ui-payswap

## P8.3 · Reviewed adapters

Keep signed package review separate from the volatile editor. The merchant
chooses a signed file and inspects the verified service, publisher, revision,
fields, destinations, limits and changes. Only explicit confirmation installs.
Cancel discards the review. Refresh the list from the host after changes and
on reopen. Explain that the account still needs separate consent. Never infer
connected status or payment success from an installed release.

The consent is given in `PayswapAdapterAccountForm`, opened from a running
adapter's row, and it follows five rules. The operations offered are exactly
the row's own compile, each with the fields it sends and receives; the form
invents, infers and accepts nothing else. Nothing is selected by default, and
an empty selection is no request. The request is built by
`payswapAdapterConnectRequest`: the provider, the selected names and the
release sequence the form showed, never a secret, a client id or a mode. The
answer goes through the one presentation law, so a refusal keeps its code —
`adapter_not_running` says so and is never shown as connected — and only the
service's own `connected` closes the form. Which adapters have an account is
read from the connection list alone.

Manage permissions opens the same form for one account of a running adapter.
Only the operations that account is currently permitted start checked, and
saving replaces that account's selection; to stop all access the merchant
revokes the account. A release that changed since the form was shown requires
another review. An account whose adapter was removed, or whose grant has
ended, is shown as access inactive — never as connected — and starts with
nothing selected: a reinstall after removal requires a new choice.

## P8.3 · Offline provider authoring in Payment connections

The local builder owns one volatile draft. Form and JSON are two views of it.
The user can start from a profile, copy Example Pay, PayPal Sandbox or Paystack Test,
import an unsigned definition, test the requested operations on local examples and
export the validated JSON. Sample selection discards the previous draft preview.
The two sandbox samples use the same definitions as the verified package workflow.
Opening a sample never installs a provider, grants access or contacts a service.
Switching views cannot silently discard edits. Closing the editor discards the draft.
An edit or import invalidates the previous preview. Reject oversized files before
reading and validate original bytes before decoding. A failed import cannot replace
the draft or expose the rejected content. File reads are serialized and stale reads
cannot affect a closed or reopened editor. Never log or persist input.

Unknown profiles can be exported for review only. Incompatible mappings must be
corrected before testing. Only selected input/output fields appear in examples,
with host-bound material fields included and checkout URLs withheld. Preview
grants no trust. There is no install, credential access, network, payment RPC,
approval, checkout navigation or registration from this component. The production
connection list and unmodified Stripe journey remain separate.

PaySwap 表面撤销接线（ADR-12 D12.7 ——「N18's full plugin-handle teardown arm」）。
法则（注册表/计划/执行器）住 shared-payswap；本模块是它与 @zcode/ui 真实 plugin-ui
原语之间的**绑定 owner**， renderer 侧（桌面/ web 共用）。

意图：addendum §2.3 item 1 臂 (b) 的 opt-out 撤销在桌面/renderer 走**上游自己的**
实例卸载纪律 —— 有界 ui/resource-teardown 窗、按捕获凭证释放 —— 而不是第二套拆除
实现。

不变量：

- 自有键字节等价：`buildPayswapOwnSurfaceKey` ≡ `buildPluginUiSurfaceKey`（shared
  法则按结构同构解析，本模块保证同一字节串；外来插件的键在注册表 fail-closed）。
- token 永不入册：租约只含 sandboxId/initId + appIdentity 三元组。
- 守护窗永远点名自己：`teardownGuardMs = teardownTimeoutMs + 100`，与
  runPluginUiHostTeardown 的内窗（`MCP_APPS_TEARDOWN_TIMEOUT_MS + 100`）同源同式。
- 拆除幂等且不依赖页面合作：目标侧是 controller.dispose()（上游纪律）；执行器守护
  窗到期即推进。
- 替换租约必须新 sandboxId（复用 = 执行器 fail-closed 抛错；initId 不是新鲜性信号）。

与其它模块的交集 hook 点：shared-payswap 的 `PayswapSurfaceRevocationDeps`（本模块
产出绑定）；@zcode/ui plugin-ui 的两 store（逐键清除）与 controller（拆除目标由
装配方桥接 —— 桌面装配在 desktop Browser E2E 臂接线）。

P2.2 slice 8 增补（连接 UI —— ADR-P2-2 Decision 4 的 renderer 呈现半）：设置页
`payswap` 分区（桌面专属）的 `PayswapConnectionsSection` + 呈现法则
`connectionUiPresentation.ts`。不变量：

- **响应闭集直消费**：一切呈现消费 RPC 响应闭集（ok:true per-op 结果联合 /
  ok:false 通道码）；`unauthorized_origin` 不达 renderer（三检先于载荷解析），
  呈现映射对它无专属文案，运行时若出现落 generic 桶。
- **typed refusal 按 code 呈现**（account-connection 法则 5 的 UI 半）：拒绝与
  通道失败按 code 分流到 i18n key，永不匹配 message —— 呈现函数入参类型上不
  接受 message（结构性证明）。
- **operatorSecret 单向性**：秘密只在 connect 请求上行（renderer → main 唯一
  必经边界）；提交后即清空，永不复显/回填/入 notice；响应形状结构上无秘密位。
- **投影行只呈现五行投影**（doc 05 §5）：connectionId/providerId/mode/
  displayName/status。
- **i18n 双语在场**：映射 key + 分区静态 key 在 en-US/zh-CN 同时在场（电池
  payswap-connection-ui-presentation 逐 key 断言）；未知词汇 fail-safe 落
  generic/unknown 桶，呈现函数永不抛出。
- 桥接面：`IPlatformService.payswapConnectionRpc`（shared 类型面）经
  desktopPlatform → preload `payswapConnectionRpc` → desktop main 的连接通道
  （slice 7 法则执法）；无桥（web/远控）= 不可用说明，不渲染表单。

## The authorization card (decided 29 December 2026, product owner)

**The card sits in the conversation flow.** The card is laid out in flow above
the composer (`ConversationComposer`), never as an overlay over the
conversation; with no card it renders nothing. Its state lives at application
level — `payswapCardStore`, fed once per window by `PayswapCardFeed` from
main's pushes — so a card issued in one task is still there when the merchant
returns to it, whatever remounts in between. Main's pushes stay the single
authority: a malformed push is dropped, a `payswap-card-dismissed` removes the
card, and the component never clears a card on its own.

**The card names what is approved** (the field is decided in the shared
contract, under the same name). With a `presentation` the card reads: the
request line, then Amount, Provider, Account, Booking, Purpose, Maximum fee,
Environment and Approval expires, each from the host's payload
(`authorizationCardPresentation`); it shows no internal identifier — neither
the recipient's principal nor the account's id — and a purpose is shown by its
label, or by its own code when the catalogue has none. Without a `presentation`
it shows the projection rows as before (which carry the expiry for a checkout).
The account's name is the merchant's to give: the permissions form carries an
account name (`adapter-account-name`), sent with the operations on connect and
on save, and shown on every card for that account. In a short window, the amount, decision and reply box stay reachable. The
merchant can scroll the terms to read long names, expiry and fee limits without
moving either decision. A draft showing a payment temporarily yields its greeting
and suggestions to the card. Ordinary drafts and unrelated sessions keep their
usual layout. The same rule applies when an existing card is resized to 720 × 400.

**The Financial workspace switching off clears the surfaces.** A
`payswap-cards-cleared` push from main empties the store at once — cards and
outcomes leave the screen together, and a later opt-in starts empty (roadmap:
an opt-out "immediately invalidates rendered protected surfaces").

**What became of the card is shown where it was.** A decided card is replaced by
one line from the host (`payswap-card-settled`): the outcome class as a heading,
the host's sentence, the provider's reference when known, and a dismiss button.
A simulated adapter's line always says that no real money moved — the word is
the host's, never the renderer's guess.

### Checkout card visibility

The desktop supplies the issuing task session on the card and result events. It stays outside the signed payment terms. Only the originating window receives the provider reference. The composer selects the matching session even when it remounts or another task is open in the same window. New Task history remains a separate authorized receipt query.

### New payment provider from Settings

The [sandbox mapping contract](../../../../docs/payswap/p8/custom-psp.md) applies to the reviewed HTTPS JSON binding. The creator supplies data only. The signed release, operator-approved destination, verified test merchant, operation permissions and host card remain separate gates. An unsigned mapping cannot make network calls. No secrets in definitions, preview, receipts or chat.
