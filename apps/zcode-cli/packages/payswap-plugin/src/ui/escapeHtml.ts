/**
 * PaySwap 面板 HTML 转义（页面侧唯一转义原语 —— 模型与静态骨架共用）。
 */

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
