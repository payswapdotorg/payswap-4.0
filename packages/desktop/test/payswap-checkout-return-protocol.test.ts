/**
 * PaySwap P8 wave J **J-FIX-16** —— Checkout 支付完成落地面（app 自有 scheme 的
 * 协议安装 + 静态收据提示页）法则电池。
 *
 * 被测法则（模块文件头 + shared checkout-return.ts）：
 * 1. **单一事实源**：success_url = `payswap-checkout://return?session={CHECKOUT_SESSION_ID}`
 *    （shared builder —— adapter 的 collectionSuccessUrl、协议 handler、本电池共用）。
 * 2. **严格解析**：scheme/host/session 三重裁决 —— 不匹配 = 404（不发明内容）。
 * 3. **静态、无脚本、零凭据**：200 = 纯 HTML（J-FIX-17 中性验证态 —— 重定向不证明
 *    结算，页面零结算断言（结算只来自权威读回）+ session id 只读回显），CSP
 *    `default-src 'none'`（无脚本/无外联）；session id HTML 转义。
 * 4. **幂等安装**：重复安装不重复注册（WeakSet 同款）。
 */

import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CHECKOUT_RETURN_SCHEME,
  PAYSWAP_CHECKOUT_SESSION_ID_TEMPLATE,
  buildPayswapCheckoutReturnSuccessUrl,
} from "@zcode/shared/payswap";
import {
  installPayswapCheckoutReturnProtocol,
  payswapCheckoutReturnResponse,
  type PayswapCheckoutReturnProtocolRegistrar,
} from "../src/main/payswap/checkoutReturnProtocol.js";

describe("payswap checkout return protocol (J-FIX-16) — the host landing surface", () => {
  it("the shared builder produces the app scheme with the Stripe template verbatim", () => {
    expect(buildPayswapCheckoutReturnSuccessUrl()).toBe(
      `${PAYSWAP_CHECKOUT_RETURN_SCHEME}://return?session=${PAYSWAP_CHECKOUT_SESSION_ID_TEMPLATE}`,
    );
  });

  it("a lawful return URL answers 200 with static script-free HTML echoing the session id read-only", async () => {
    const response = payswapCheckoutReturnResponse(
      "payswap-checkout://return?session=cs_test_abc123",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    // J-FIX-17 中性验证态：重定向不证明结算 —— 页面零结算断言（结算只来自权威读回）。
    expect(html).toContain("verifying your payment");
    expect(html).toContain("does not decide whether the payment completed");
    expect(html).not.toContain("Payment complete");
    expect(html).toContain("cs_test_abc123");
    // 零脚本纪律：CSP default-src 'none' —— 页面自身零行为。
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html).not.toContain("<script");
  });

  it("hostile shapes answer 404 — wrong scheme, wrong host, missing session, unparseable garbage", async () => {
    for (const hostile of [
      "https://evil.example/return?session=cs_x",
      "payswap-checkout://elsewhere?session=cs_x",
      "payswap-checkout://return",
      "payswap-checkout://return?session=",
      "not a url at all",
    ]) {
      const response = payswapCheckoutReturnResponse(hostile);
      expect(response.status, hostile).toBe(404);
      expect(await response.text(), hostile).toBe("not found");
    }
  });

  it("the session id is HTML-escaped — a hostile id never injects markup into the landing page", async () => {
    const response = payswapCheckoutReturnResponse(
      "payswap-checkout://return?session=cs_x%3Cscript%3Ealert(1)%3C/script%3E",
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("install registers the handler exactly once even across repeated calls", () => {
    const handled: string[] = [];
    const registrar: PayswapCheckoutReturnProtocolRegistrar = {
      handle: (scheme) => {
        handled.push(scheme);
      },
    };
    installPayswapCheckoutReturnProtocol(registrar);
    installPayswapCheckoutReturnProtocol(registrar);
    installPayswapCheckoutReturnProtocol(registrar);
    expect(handled).toEqual([PAYSWAP_CHECKOUT_RETURN_SCHEME]);
  });
});
