/**
 * PaySwap P8 wave J continuation **J-FIX-15**（§4 首收款工作流的 host 落地面 ——
 * Checkout 托管页支付完成后客户浏览器的落点）。
 *
 * 法则（normative）：
 * 1. **单一事实源**：scheme、参数名、`{CHECKOUT_SESSION_ID}` 模板与 URL 构造/解析
 *    只住本模块 —— adapter 的 `collectionSuccessUrl` 依赖、desktop main 的协议
 *    安装、电池全部消费同一组常量/纯函数；绝不发明第二 URL 形状。
 * 2. **自定义 app scheme**（Stripe 移动集成的既定模式）：`payswap-checkout://return?`
 *    —— 无本地监听端口、无额外网络面；支付完成后集成的 app 内浏览器会话内解析
 *    （Electron protocol.handle —— 同 browser-local-preview 的既有惯例）。
 * 3. **session id 只读回显**：Stripe 在重定向时把 `{CHECKOUT_SESSION_ID}` 模板替换
 *    为真实 session id；落地面把该 id 只读呈现（ receipt 提示面），绝不携带/推导
 *    任何凭据（零凭据纪律原样）。
 * 4. **缺席 = typed 拒绝不变**：host 未供给 success_url 时 adapter 仍答
 *    `customer_checkout_landing_unprovisioned`（J-FIX-13 法则原样 —— 绝不发明 URL）。
 */

/** checkout 落地面 scheme（app 自有 —— 与既有 privileged scheme 注册同一次调用）。 */
export const PAYSWAP_CHECKOUT_RETURN_SCHEME = "payswap-checkout" as const;

/** 落地面 host + 参数（严格单页 —— `payswap-checkout://return?session=<id>`）。 */
export const PAYSWAP_CHECKOUT_RETURN_HOST = "return" as const;
export const PAYSWAP_CHECKOUT_RETURN_SESSION_PARAM = "session" as const;

/** Stripe 在重定向时替换的 session id 模板（官方占位符 —— 逐字）。 */
export const PAYSWAP_CHECKOUT_SESSION_ID_TEMPLATE = "{CHECKOUT_SESSION_ID}" as const;

/** host 供给 adapter 的 success_url（含 Stripe 模板占位符 —— 构造即单一事实源）。 */
export function buildPayswapCheckoutReturnSuccessUrl(): string {
  return `${PAYSWAP_CHECKOUT_RETURN_SCHEME}://${PAYSWAP_CHECKOUT_RETURN_HOST}?${PAYSWAP_CHECKOUT_RETURN_SESSION_PARAM}=${PAYSWAP_CHECKOUT_SESSION_ID_TEMPLATE}`;
}

export type PayswapCheckoutReturnParse =
  | { readonly ok: true; readonly sessionId: string }
  | { readonly ok: false; readonly code: "scheme_mismatch" | "host_mismatch" | "session_missing" };

/** 落地面请求的严格解析（协议 handler 的裁决内核 —— 纯函数，零 IO）。 */
export function parsePayswapCheckoutReturnUrl(url: string): PayswapCheckoutReturnParse {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, code: "scheme_mismatch" };
  }
  if (parsed.protocol !== `${PAYSWAP_CHECKOUT_RETURN_SCHEME}:`) {
    return { ok: false, code: "scheme_mismatch" };
  }
  if (parsed.hostname !== PAYSWAP_CHECKOUT_RETURN_HOST) {
    return { ok: false, code: "host_mismatch" };
  }
  const sessionId = parsed.searchParams.get(PAYSWAP_CHECKOUT_RETURN_SESSION_PARAM);
  if (sessionId === null || sessionId.trim().length === 0) {
    return { ok: false, code: "session_missing" };
  }
  return { ok: true, sessionId: sessionId.trim() };
}

/** 落地面 HTML（纯静态、无脚本；**中性验证态** —— 重定向本身不证明支付完成，
 *  结算只来自权威读回；session id 只读回显）。 */
export function renderPayswapCheckoutReturnPage(sessionId: string): string {
  const safeSessionId = sessionId.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Checking your payment — PaySwap</title>",
    "</head>",
    "<body>",
    "<h1>Thanks — PaySwap is verifying your payment</h1>",
    "<p>You can close this page and return to PaySwap. The app confirms the payment by reading the checkout session directly; this page does not decide whether the payment completed.</p>",
    `<p><small>checkout session: <code>${safeSessionId}</code></small></p>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
