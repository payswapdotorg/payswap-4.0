/**
 * PaySwap P5 wave W —— agent host 铸造的本地桌面主体标识（shared CONTRACT
 * 「P5 wave F」法则 A 的 principalId 生产来源）。
 *
 * 法则（normative；违反即实现缺陷）：
 * - **principal 永远 host 解析（D4）**：模型/插件/参数陈述永不是 principal。单用户
 *   桌面拓扑里，agent host 的权威主体 = 本机账户主体 —— 本常量是 host 在编译期
 *   铸造的稳定标识（§1.6.3 的 server-principal 模型在 server 部署下接管多用户）。
 * - **受限用途**：该标识只参与 intent 注册表的 scope 索引/隔离比对（
 *   (principalId, workspaceKey) 二元组）；它不授权、不签名、不出现在任何凭据面、
 *   永不作为授权主体进入 P7 的 grant 面。
 * - **跨桥传递**：入口 seam 绑定处构造 `resolvedScope = { principalId: 本常量,
 *   workspaceKey: §8 解析 outcome }` 跨桥 —— desktop main 永不自行铸造或猜测
 *   principal（absence is not disclosure）。
 */

export const PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID = "payswap:principal:local-operator";
