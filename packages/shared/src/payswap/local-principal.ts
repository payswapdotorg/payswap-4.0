/**
 * PaySwap —— agent host 铸造的本地桌面主体标识（P5 wave W 起由 bootstrap 持有；P8 wave A2
 * 起单一事实源迁入 shared —— desktop main 的桥 face 要用它做隔离比对，而 bootstrap 包不可
 * 被 desktop 依赖；bootstrap 的 `PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID` 导出路径原样再导出）。
 *
 * 法则（normative；违反即实现缺陷）：
 * - **principal 永远 host 解析（D4）**：模型/插件/参数陈述永不是 principal。单用户桌面
 *   拓扑里，agent host 的权威主体 = 本机账户主体 —— 本常量是 host 在编译期铸造的稳定
 *   标识（§1.6.3 的 server-principal 模型在 server 部署下接管多用户）。
 * - **受限用途**：该标识只参与隔离比对 —— intent 注册表的 scope 索引/隔离（P5 wave F
 *   法则 A：(principalId, workspaceKey) 二元组）与 desktop reader 桥 workspace face 的
 *   scope 门（P8 wave A2：只有本主体是本地连接仓的属主）；它不授权、不签名、不出现在
 *   任何凭据面、永不作为授权主体进入 P7 的 grant 面。
 * - **跨桥传递**：入口 seam 绑定处构造 `resolvedScope = { principalId: 本常量,
 *   workspaceKey: §8 解析 outcome }` 跨桥 —— desktop main 永不自行铸造或猜测
 *   principal（absence is not disclosure）；它只比对，不铸造。
 */

export const PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID = "payswap:principal:local-operator";
