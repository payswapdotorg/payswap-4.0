/**
 * Only previously issued links use the local Electron protocol. New sandbox
 * sessions return to static payer instructions without sending a Session ID.
 * The redirect never supplies payment evidence.
 */
/** checkout 落地面 scheme（app 自有 —— 与既有 privileged scheme 注册同一次调用）。 */
export const PAYSWAP_CHECKOUT_RETURN_SCHEME = "payswap-checkout" as const;

/** 落地面 host + 参数（严格单页 —— `payswap-checkout://return?session=<id>`）。 */
export const PAYSWAP_CHECKOUT_RETURN_HOST = "return" as const;
export const PAYSWAP_CHECKOUT_RETURN_SESSION_PARAM = "session" as const;

/** Stripe 在重定向时替换的 session id 模板（官方占位符 —— 逐字）。 */
export const PAYSWAP_CHECKOUT_SESSION_ID_TEMPLATE = "{CHECKOUT_SESSION_ID}" as const;

/** Immutable, public instructions for the Windows Stripe sandbox preview. */
export function buildPayswapCheckoutReturnSuccessUrl(): string {
  return "https://github.com/payswapdotorg/payswap-4.0/blob/a687aee8e6f5c5fcea98ee4c707bad2fa5bee118/docs/payswap/checkout-return.md";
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
