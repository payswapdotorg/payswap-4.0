/**
 * PaySwap P5 wave W —— agent host 铸造的本地桌面主体标识（shared CONTRACT
 * 「P5 wave F」法则 A 的 principalId 生产来源）。
 *
 * 法则（normative；违反即实现缺陷）：全文住 shared `local-principal.ts`（P8 wave A2 起
 * 的单一事实源 —— desktop main 的 reader 桥 workspace face 用同一常量做 scope 门隔离
 * 比对，而 bootstrap 包不可被 desktop 依赖）。本文件的导出路径原样保留（入口
 * zcode-protocol-entrypoint.ts 的 seam 绑定处消费），值与法则永不在此复制。
 */

export { PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID } from "@zcode/shared/payswap";
