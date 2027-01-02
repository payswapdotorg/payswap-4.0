/**
 * `@zcode/shared/payswap` —— PaySwap broker 协议的共享单一实现（契约 w2-01 §6.1(3)、
 * §6.4(5)、§9、§12.1；ADR-1/ADR-2/ADR-9）。
 *
 * canonical JSON、信封签名/验签、重放两侧引擎（seen-record 引擎 + 发送边界分配器）的
 * **唯一**实现住在这里：host（签名/受理）与 child（验签/分配）用同一份代码，两份实现
 * 漂移即违约。五键凭据组常量/校验、host-boot 身份铸造、实例注册表一并在此
 * （P1.2 Step 2；契约 §4、§6.5(1)、§10；重放 §9 = P1.6 Step 6）；子进程侧 bridge
 * transport（UDS connect → 行写 → 验签接线 → 分配器重试环）随 Step 7 落地于此
 * （ADR-9 D9.7 + ADR-10）。P1.6 的 operator-principal 法则（凭据/注册表/两级握手，
 * addendum §1.6.3）也在此：server 侧（packages/server 的 operator 存储与 /ws 接线）
 * 与 law 级测试共用同一份实现（ADR-11）。P1.7 的交易授权 grant 法则（tuple/digest/
 * 绑定、单一铸造路径的 grant ledger 与 enforcement seam、Class-B 卡 payload、
 * 批准 origin 三检与事件判别、批准流状态机 + 卡实例 challenge 存储，addendum
 * §1.3/§1.6）同样在此：server 侧批准装配（packages/server 的 approval host）与
 * law 级测试共用同一份实现（ADR-12）。P1.8 的表面生命周期法则（T3 卡臂的
 * financialMode live 读门 + T7 item 3 的 revokePendingProposals；§2.3 item 1 臂 (b)
 * 的表面内容注册表与 opt-out 撤销执行器，surface-revocation.ts）也在此：桌面卡
 * 接线（D12.7）以 runPluginUiHostTeardown / clearPluginUiSurfaceFeed /
 * clearPluginUiWidgetState 接线本模块的端口。P2.2 的账户连接法则
 * （account-connection.ts：PSP 存储键模板、连接记录/状态投影 schema、Stripe
 * authSpec 事实、账户服务 typed refusal —— doc 05 §5 + doc 06 §2.2）也在此：
 * services 账户服务与 law 级测试共用同一份实现。
 *
 * P5 wave A（intent seam 接线半）：intent 拒答码闭集（intent-codes.ts，services 的
 * 单一来源移入 shared，services 侧 re-export 面）与 eligibility query wire
 * schema（eligibility-query.ts，compile 响应携带）经本 barrel 导出。
 */

export * from "./canonical-json.js";
export * from "./broker-env.js";
export * from "./broker-identity.js";
export * from "./envelope.js";
export * from "./instance-registry.js";
export * from "./operations.js";
export * from "./replay.js";
export * from "./bridge-client.js";
export * from "./operator-credentials.js";
export * from "./operator-registry.js";
export * from "./operator-handshake.js";
export * from "./authorization-tuple.js";
export * from "./grant-ledger.js";
export * from "./approval-card.js";
export * from "./approval-origin.js";
export * from "./approval-flow.js";
export * from "./hook-admission.js";
export * from "./browser-admission.js";
export * from "./authorization-surfaces.js";
export * from "./credential-security.js";
export * from "./account-connection.js";
export * from "./provider-auth-specs.js";
export * from "./account-connection-rpc.js";
export * from "./account-data.js";
export * from "./workspace-overview.js";
// P8 wave I-b：控制面版本化闭契约 wire（闭集单一事实源迁入地 —— services 反向
// re-export；Node-free，面板直入包子路径同源）。
export * from "./control-surface.js";
// P8 wave A2：本地桌面主体标识的单一事实源自 bootstrap 迁入（desktop 桥 face 的 scope 门
// 要做隔离比对 —— bootstrap 包不可被 desktop 依赖）。
export * from "./local-principal.js";
export * from "./intent-codes.js";
export * from "./eligibility-query.js";
export * from "./eligibility-answer.js";
export * from "./account-reader-bridge.js";
// J-FIX-19：服务端半拆分（800 行门）—— 服务端面从此处出（contract 与 serve 分域，无环）。
export * from "./account-reader-bridge-server.js";
export * from "./account-reader-bridge-client.js";
export * from "./protocols/protocol-facts.js";
export * from "./protocols/protocol-contract.js";
export * from "./protocols/verify-inbound.js";
export * from "./protocols/canonical-digest.js";
export * from "./protocols/evidence-gate.js";
export * from "./protocols/ap2-message-face.js";
export * from "./protocols/mpp-message-face.js";
export * from "./protocols/x402-message-face.js";
export * from "./protocols/protocol-faces.js";
export * from "./surface-revocation.js";
export * from "./approval-desktop.js";
export * from "./customer-action-desktop.js";
export * from "./parties.js";
export * from "./route.js";
export * from "./opportunity.js";
export * from "./chain-comparison.js";
export * from "./chain.js";

// P8 写路径：封闭操作契约（六写 + 既有读词表）、能力门、类型化结局与唯一 host 权威。
// 金额复用 parties.ts 的 Money，不另立一套；指纹复用 protocols 的 JCS 摘要。
export * from "./operation-ids.js";
export * from "./operation-contract.js";
export * from "./operation-capability.js";
export * from "./operation-outcome.js";
export * from "./operation-adapter.js";
export * from "./operation-plan.js";
export * from "./operation-recovery.js";
// P8 §6（New Task 写管线）：submit_provider_write 的 wire 结局形状（dispatch 数据半、
// reader 桥值法则与桌面 host 链的单一事实源）。
export * from "./write-outcome.js";
// P8 wave J（集成冻结 FIX-1）：provider 产生的客户下一步动作（闭集 + 允许表 + 校验门）。
export * from "./customer-next-action.js";
// 金额最小单位换算（ISO 4217 指数表）—— 写适配层与读适配层共用的**唯一**实现。
export * from "./money-units.js";
// J-FIX-16（§4 首收款工作流的 host 落地面）：Checkout 托管页支付完成后的 app 落点
// （scheme/模板/解析/静态页 —— 单一事实源；adapter 的 collectionSuccessUrl、desktop
// 协议安装与电池共用）。
export * from "./checkout-return.js";
// P8.3（用户适配器工作流）：provider definition v1 —— 封闭 schema 与纯字节解析器。
// 输出是深冻结的**不可信但形状合法**的数据；签名、策略、安装与权限都不在这一面裁决。
export * from "./provider-definition.js";
// P8.3（用户适配器工作流）：provider 身份法则 —— 内置三家封闭不变 + 命名空间扩展身份
// （不可信直至当前已签名 release policy 解析到已批准 release）。操作契约 6.0.0。
export * from "./provider-identity.js";
// P8.3（用户适配器工作流）：profile 目录 v1 —— host 拥有的受评审操作描述 + 定义相容性
// 裁决 + 字段极限。零运行时依赖（浏览器可用）；定义只能选择 profile，永不描述 profile。
export * from "./provider-profiles.js";
// P8.3（用户适配器工作流）：release policy v1 —— 策略文档的封闭 schema（release-policy-document）
// 与信任链验证 / release 解析（release-policy）。策略文档 = 对精确字节签名的评审决定；
// 信任只来自宿主供给的 release 信任锚，空集拒绝一切 bundle。
export * from "./release-policy-document.js";
export * from "./release-policy.js";
export * from "./adapter-install.js";
// P8.3（用户适配器工作流）：编译器 —— 一个已验证的 release 按宿主目录编译成执行可用的形状。
// Settings 的评审投影与执行用同一函数；可达性（service / destinations / simulated）只来自宿主目录。
export * from "./adapter-compile.js";
export * from "./custom-psp.js";
// P8.3（用户适配器工作流）：账户对一个已安装 adapter 的许可 —— 独立于安装的决定；按操作、
// 按精确字段记录；收窄沿用、扩张需重新同意；只属于一个连接。纯函数。
export * from "./adapter-consent.js";
// P8.3（用户适配器工作流）：一个读经已安装 adapter 执行的 wire 法则 —— 拒绝码闭集与每码一句话、
// 只带 release 所请求的字段、按引用查支付的 profile 由目录固定；行为不在此（reader 住 services）。
export * from "./adapter-read.js";
// P8 Blockchain rail MVP (gated): binding v2, chain rail profiles (catalogue v2),
// exact token/USD money units, finality evaluation, address-ownership challenges, and approval card.
export * from "./chain-rail-binding.js";
export * from "./chain-rail-profiles.js";
export * from "./chain-rail-money.js";
export * from "./chain-rail-finality.js";
export * from "./chain-rail-identity.js";
export * from "./chain-rail-approval.js";
export * from "./contract-adapter-binding.js";
export * from "./contract-adapter-profiles.js";
export * from "./contract-adapter-abi.js";
export * from "./contract-adapter-alerts.js";
export * from "./contract-adapter-policy.js";
export * from "./contract-adapter-approval.js";
export * from "./contract-adapter-privy.js";
export * from "./contract-adapter-wallet-tools.js";
export * from "./contract-adapter-ipc.js";
export * from "./contract-adapter-chain-tools.js";
export * from "./evm-network-registry.js";
export * from "./protocol-adapter-manifest.js";
export * from "./protocol-adapter-privy-policy.js";
export * from "./protocol-adapter-manifest-types.js";
export * from "./protocol-adapter-manifest-parse.js";
