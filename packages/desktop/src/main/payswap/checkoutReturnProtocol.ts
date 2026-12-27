/**
 * PaySwap P8 wave J **J-FIX-16** —— Checkout 托管页支付完成后的 app 落地面
 * （§4 首收款工作流的 host 决策 —— `collectionSuccessUrl` 的单一供给点）。
 *
 * 法则（normative）：
 * 1. **app 自有 scheme**：`payswap-checkout://return?session={CHECKOUT_SESSION_ID}`
 *    （Stripe 移动集成的既定模板模式 —— shared `checkout-return.ts` 单一事实源）。
 *    无本地监听端口、无额外网络面；集成 app 内浏览器会话内解析（与
 *    browser-local-preview 同一 `protocol.handle` 惯例）。
 * 2. **privileged 注册恰一次、ready 前**：本 scheme 必须并入
 *    `registerLocalMediaPreviewScheme` 的同一次 `registerSchemesAsPrivileged`
 *    调用（Electron：后一次覆盖前一次 —— index.ts:314 的既有调用点）。
 * 3. **静态、无脚本、零凭据**：落地面 = 纯 HTML（"Payment complete" + session id
 *    只读回显 —— receipt 提示面）；CSP 锁死（无脚本/无外联）；永不携带或推导凭据。
 * 4. **严格解析**：scheme/host/session 三重裁决走 shared 纯函数
 *    `parsePayswapCheckoutReturnUrl` —— 不匹配 = 404（不发明内容）。
 * 5. **幂等安装**：WeakSet —— 重复安装不重复注册（localMediaPreview 同款）。
 */

import {
  PAYSWAP_CHECKOUT_RETURN_SCHEME,
  parsePayswapCheckoutReturnUrl,
  renderPayswapCheckoutReturnPage,
} from "@zcode/shared/payswap";

/** privileged 注册项（并入 index.ts 的 registerLocalMediaPreviewScheme 调用）。 */
export const PAYSWAP_CHECKOUT_RETURN_PRIVILEGED_SCHEME: {
  scheme: string;
  privileges: Record<string, boolean>;
} = {
  scheme: PAYSWAP_CHECKOUT_RETURN_SCHEME,
  privileges: { standard: true, secure: true },
};

/** Electron protocol.handle 注入面（browser-local-preview 同款结构化最小面）。 */
export interface PayswapCheckoutReturnProtocolRegistrar {
  handle(
    scheme: string,
    handler: (request: { readonly url: string }) => Response | Promise<Response>,
  ): void;
}

const installedRegistrars = new WeakSet<object>();

/** 落地面 handler 的纯裁决内核（电池直测 —— 协议安装只是薄壳）。 */
export function payswapCheckoutReturnResponse(url: string): Response {
  const parse = parsePayswapCheckoutReturnUrl(url);
  if (!parse.ok) {
    return new Response("not found", { status: 404 });
  }
  return new Response(renderPayswapCheckoutReturnPage(parse.sessionId), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // 静态收据提示面：无脚本、无外联、无表单 —— 页面自身零行为。
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

/** app ready 后安装（defaultSession.protocol —— index.ts 的既有安装点旁）。 */
export function installPayswapCheckoutReturnProtocol(
  registrar: PayswapCheckoutReturnProtocolRegistrar,
): void {
  if (installedRegistrars.has(registrar as object)) return;
  registrar.handle(PAYSWAP_CHECKOUT_RETURN_SCHEME, (request) =>
    payswapCheckoutReturnResponse(request.url),
  );
  installedRegistrars.add(registrar as object);
}
