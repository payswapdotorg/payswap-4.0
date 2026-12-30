# payswap-plugin

官方 PaySwap 插件（P0 批准后的第一个 P1 增量，roadmap Wave 1）。提供七个 `payswap_*` MCP 工具
（thin proxy）与三个 Class A 信息性 `ui.surfaces`（金融工作区 / 路线计划 / 证据），全部在
`userConfig.financialWorkspace`（默认 false）的显式 opt-in 之后才有数据。工具语义、typed
refusal 码与表面纪律见 [src/contract.ts](src/contract.ts) 与 P0 附录
`docs/payswap/p0/11-architecture-addendum.md`（§1.6.0 / §2 / §9，normative）。

不变量：

- **opt-in 默认关闭**：`financialWorkspace` 默认 `false`（S1 语义）。打开前所有工具返回
  typed `not_opted_in`；打开后、无账户连接时返回 `not_connected`（S2 语义）。三个 typed
  code 的语义与可达性以附录 §2.1 为准。
- **launcher 可见性 ≠ 数据可达性**（评审钉住的验收区分）：`listUiSurfaces` 只按
  `plugin.enabled` 过滤、不读 `userConfig`——S1（已启用、未 opt-in）下三个面板入口照常
  出现在 launcher（P0 S1 行的预期行为），这只是入口可见性。受保护金融数据的可达性由
  另一条边界证明：面板资源是静态骨架（零占位数据），数据工具在未 opt-in 时全部
  typed refusal；两端断言由 bootstrap 的启动路径验收
  （`tests/payswap-launch-path.test.ts`）在真实 stdio 进程上钉住。**T7 的数据臂**
  （opt-out 销毁已渲染的受保护数据）在 Wave 2+ 面板承载真实数据后才是可验收对象——
  属认证 broker 里程碑的发布门，本插件届时实现 surface-content 注册与销毁回调。
- **MCP 进程无金融状态**：server 进程不持有凭据、账本访问或金融数据；它只做注册与
  typed refusal（Wave 1 为启动 env 快照判定）。真实数据与 live 状态判定属于 Wave 2+ 的
  认证 broker 桥（附录 §3），工具永远经 broker 访问 host 金融服务。
- **`payswap_get_account_overview` 的 detail 原样透传、语义在描述里讲清**（P3，
  ADR-P2-1 修订 2026-11-24）：broker 的 detail 联合经 `JSON.stringify` 原样给模型，
  插件不重解释任何臂。detail 的能力面答案恰一 —— `evidence`（provider 读回证据）或
  `capabilityRefusal`（typed 能力缺口：provider 官方无能力读回面，码
  `capability_evidence_not_exposed`）。工具描述必须明示：`capabilityRefusal` 在场时
  账户能力**未知**，不得从余额、支付对象、客户或争议数据推断，也不得当作任何操作
  可用的证据（doc 05 §4「Unknown = `unavailable`, not optimistic defaults」的模型面
  投影）；类别各自的 `refused` / `unavailable` 同样不得被当作数据为零。
- **env 命名 = 插件自有命名空间 `PAYSWAP_`**：manifest `mcpServers.*.env` 注入的是
  插件子进程的 env（经 `${user_config.*}` 从插件设置解析），属插件自有变量，命名跟随
  既有官方插件先例（`ANDROID_PLUGIN_SDK_PATH` / `IOS_SIM_DEFAULT_DEVICE`），统一
  `PAYSWAP_` 前缀；CLI `AGENTS.md` 的 `ZCODE_` 前缀规则约束的是**项目自有**（宿主进程）
  环境变量，不覆盖插件子进程注入。本插件新增的任何 env 键必须以 `PAYSWAP_` 开头
  （`src/contract.ts` 的 `FINANCIAL_WORKSPACE_ENV` 为单一事实源，契约测试钉住前缀）。
- **Class A only**：`ui.surfaces[]` 只声明信息性表面；authorization 卡是 Class B，由
  host 渲染，永不声明为插件表面（N25）。面板是静态骨架：零外部依赖，不渲染任何占位
  金融数据；面板数据管线随 Wave 2+ 落地。
- **工具描述只承诺宿主做的事**（2026-12-29，产品负责人）：批准后由 host 自行续接已批准
  的请求，模型永不要求商户回报批准；`payswap_submit_provider_write` 对未决卡在宿主内
  等待商户的决定（有界 120 s），因此 manifest 的 gateway server 携 `timeoutMs: 150000`
  ——agent 侧 MCP 工具默认 30 s 会先把等待打成超时。描述永不提供宿主答案未携带的链接
  或按钮（模拟的 adapter 没有 "Copy payment link"），模拟渠道照实说"模拟、不动真实资金"
  （`src/server.test.ts` 钉住这些句子）。
- **构建必定产出** `contract.ts` 的 `PAYSWAP_PLUGIN_OUTPUTS`
  （`.zcode-plugin/plugin.json` + `dist/server.mjs`）。官方定义的 `requiredSeedPaths`、
  seed 完整性检查与此对齐；`dist/` 是构建产物（git 忽略），打包时由
  `scripts/build.mjs`（esbuild bundle，与 office-runtime 同参数）生成。完整启动路径
  （定义 → 构建 → seed → manifest 解析 → stdio → MCP 调用）由 bootstrap 的
  `tests/payswap-launch-path.test.ts` 在真实管线上验收；**生产宿主派发链**（真实构建的
  `zcode.cjs` 入口 + `__zcode-plugin-host` 派发 + 解析器 env → 本插件 server）由
  `tests/payswap-host-launch.test.ts` 逐字执行解析器产出的完整生产命令验收（P1 PR #3
  架构师评审第 2 轮第 3 项）。
- **插件名** `payswap` 取自 `.zcode-plugin/plugin.json`；运行时 MCP server 名为
  `plugin:payswap:gateway`（workspace isolation）。三处版本（package.json / manifest /
  bootstrap 定义）保持一致，由 bootstrap 单测机械校验。

P8 wave A2 增补：payswap_get_account_overview 的 inputSchema = shared
payswapAccountOverviewParamsSchema **本体**（§7.1 1:1 结构映射 —— 不是手写复本）：
v1 connectionId 键不动 + additive workspace 视图键（{connectionIds?}）；互斥 / 重复 /
上限 / 未知键的输入法则在工具面即生效（broker admission 之外的第二道同源防线）；字段
描述随 shared schema 进 JSON schema（单一事实源）。工具描述明示 workspace 视图的读法：
行是 typed 的（refused/unavailable/failed 不是零或空）；无跨连接合计、无汇率换算；
expired/revoked 行无数据。readOnlyHint 原样。

P8.3 增补（2026-12-28；shared CONTRACT「P8.3 · The wire law of a read」）：同一 inputSchema
本体新增 additive **lookup 视图键**（{providerId, paymentReference, connectionId?}；法则单一
事实源 = shared payswapAdapterLookupInputSchema；与 connectionId / workspace 三者互斥）——
闭集不扩：工具集仍是官方八工具，查支付是既有 op 的臂，不是 provider 自有工具（provider-
admission「Trusted entry」）。工具描述明示 lookup 的读法：何时用它（“Did booking AC-42
get paid?”）、答案只带该 adapter 的 release 所请求的字段并声明是否 simulated、refused 的
refusal.code 照实报告（点名 extension_paused / extension_removed / account_not_connected）
—— 永不当作支付状态。readOnlyHint 原样。

**P8 wave A3 —— 工作区面板数据管线（2026-12-04；正式 TL1 交接 §3 P8-A2 余项：panel）。** 法则（normative）：
- **单一数据源**：页面只调 `payswap_get_account_overview` 的 `workspace` 视图
  （`WORKSPACE_TOOL_NAME`/`WORKSPACE_TOOL_ARGUMENTS` = 页面与测试的单一事实源；
  聚合模式、零显式 ID）。经官方 MCP Apps 协议（`@modelcontextprotocol/ext-apps` App →
  宿主 AppBridge → `callMcpToolForUi`，页面对象 scope 由宿主绑定 —— 页面只能调自己
  插件的 server，会话 hint 由宿主 `_meta` 注入，broker §8 绑定原样）。
- **最后一跳仍过法则**：页面视图模型以 `@zcode/shared/payswap-workspace-overview`
  （与 broker/reader 桥**同一份** strict schema —— 该法则闭包 Node-free，可被浏览器
  直接打包；永不复制法则）校验工具回答；畸形 → 整面板 typed「无法读取」态，零行、
  零部分渲染。三码业务拒绝（`refused` 信封）与 bridge 失败（`bridge_failure`）各自
  typed 呈现，永不混淆、永不静默。
- **呈现法则**（与工具描述同源）：行是唯一投影单元 —— 无跨连接合计、无汇率换算、
  无合并；金额逐字（minor-unit 整数字符串 + 原币种代码，无算术、无符号）；
  `refused`/`unavailable`/`auth-failed` 类别呈现「未读取」+ typed 码 —— 永不塌缩成
  零或空；`expired`/`revoked` 行无数据；`capability-gap` 呈现「能力未知」，永不从
  数据推断；全部文本 HTML 转义。零持久化（不写 widgetState/storage/feed）；唯一
  交互是手动 Refresh（无轮询、无自动重试）。
- **当前视图的唯一 owner（2026-12-05 修复；PR #149 CI run 47515597576 诊断）**：页面状态机
  住纯控制器 `controller.ts`（零 DOM、零 IO）—— 首帧 loading、工具回答、typed unavailable
  与测试钩子注入的视图都经同一入口呈现；宿主上下文变化（`host-context-changed` ——
  locale / display mode / 布局，上游握手后主动推送）只以最新 locale **重渲染当前视图**，
  永不回退 loading、永不自动重读；仅最新一次读取可呈现（较早发起、较晚返回的调用不得
  覆盖更新的回答）。修复原因：旧胶水自持一份不随读取更新的「last 视图」，一次普通的
  宿主事件即把已渲染的回答重绘回初始 loading 且不重读。电池：controller C1–C8、胶水接线
  W1–W6（真实 main.ts + 最小容器/App 替身，node 环境）。
- **宿主权限门（上游法则，原样沿用）**：`mcp/uiCallTool`「复用工具授权路径 —— 权限仍由
  现有宿主策略判断」（bootstrap mcp-ui/handlers.ts）。默认权限模式下宿主就面板的每一次
  读取向用户发起工具权限确认（确认卡指名
  `mcp__plugin_payswap_gateway__payswap_get_account_overview`）；用户应答前面板拿不到任何
  回答 —— loading 照实呈现，永不伪造、永不绕过（PaySwap 不为自身的读取增设任何自动
  批准）。Full access 等宿主模式下无确认卡，同一链路照常。桌面 E2E 三臂以真实用户动作
  应答确认卡（Allow once，不写持久允许规则；任何别的权限请求拒绝代批），并钉「应答前
  零回答」。
- **构建与产物**：`scripts/build.mjs` 把 `src/ui/workspace`（官方 `App` 胶水 + 纯视图
  模型）bundle 为 IIFE 内联进 `dist/ui/workspace.html`（沙箱 CSP 允许内联脚本；页面
  零外链依赖 —— site-plugin 同形）。server 对 `ui://payswap/workspace.html` 只服务
  该构建产物；文件缺席 → 资源读取 fail-closed 抛错，**永不回退静态占位**（数据面板
  只有一条生产路径）。构建期 HTML（script 外）永不携带任何数据形状 —— 数据只由页面
  运行时经工具取得。route-plan / evidence 保持静态骨架原样。
- **T7 数据臂（发布门 —— roadmap register item (4)，随 P8-D 交付）**：本面板承载真实
  数据起，§2.3 item 1 臂 (b) 的 has-ever-received-protected-data 标记与 opt-out 撤销
  （dispose_and_replace / retention 清除）对它成为**可验收对象**。A3 本波交付数据管线
  本体；在注册表标记/撤销的生产接线落地前，面板在 S2 无连接态只呈现 typed 拒绝
  （never carries protected data）—— 该边界按 roadmap register item (4) 记录，非静默。

P8 wave I-b 面板切片增补（shared CONTRACT「P8 wave I-b」）：控制面面板 = 现有 workspace
面板的第二视图，唯一数据来源 = `payswap_get_control_surface`（版本化闭集工具 —— 不是
`payswap_get_account_overview` 的附加臂），与 workspace 视图并列但独立读取（手动刷新、
无轮询、无自动重试）。页面以 shared 控制面 wire 法则
（`@zcode/shared/payswap-control-surface`，Node-free 子路径 —— 同一份 strict schema）
校验工具回答后才渲染：成功臂 `{kind:"control_surface", view}`，view 恰
`{schemaVersion:1, generatedAt, workspaceId, items}`；十一态照 `displayState` 逐字呈现、
九域 `basis` 随行（机器可读属性 + 本地化文本同源）；route 居首无 grant 永不呈现
authorized、recipient 缺席/未验证/已撤销/不可读时 grant 永不显示 authorized、
`consent-refused` 以显式否决态呈现、`reconciled` 只按 `reconciliationVerdict` 区分
settled / failed、矛盾 = `indeterminate`、`submitted` 永不呈现为已结算；一切文本 HTML
转义、零金额算术、零排序承诺。业务拒绝 `{kind:"refused", refusal:{code,message}}`
（protected-data 三码 + `control_surface_scope_overflow` + broker 三码 + 聚合空集
`not_connected`）→ 当前视图整体替换为拒绝态、items 归零（清除已渲染条目，绝不保留陈旧
条目）；控制器 newest-read guard 原样；宿主上下文变化只重渲染当前视图。受保护数据失效
广播（`payswap/protected-data-invalidated`）→ 宿主经既有 D12.7 接线
（`clearPluginUiSurfaceFeed` / `clearPluginUiWidgetState`）立即清除已渲染数据并以无数据
租约重占（不等待用户刷新）；面板零持久化、每次回答整体替换 —— 重挂载只从 loading 开始，
永不回放陈旧条目；失效通道永不自动触发读。类型化 bridge_failure / unavailable 照 A3 法则。
