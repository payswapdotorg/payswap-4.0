/** Sandbox returns use HTTPS. Previously issued links keep their local protocol handler. */
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CHECKOUT_RETURN_SCHEME,
  buildPayswapCheckoutReturnSuccessUrl,
} from "@zcode/shared/payswap";
import {
  installPayswapCheckoutReturnProtocol,
  payswapCheckoutReturnResponse,
  type PayswapCheckoutReturnProtocolRegistrar,
} from "../src/main/payswap/checkoutReturnProtocol.js";

describe("payswap checkout return protocol (J-FIX-16) — the host landing surface", () => {
  it("uses a pinned HTTPS page with no payment identifiers, query or fragment", () => {
    const url = new URL(buildPayswapCheckoutReturnSuccessUrl());
    expect(url.origin).toBe("https://github.com");
    expect(url.pathname).toMatch(/^\/payswapdotorg\/payswap-4\.0\/blob\/[a-f0-9]{40}\/docs\/payswap\/checkout-return\.md$/);
    expect(url.href).toBe(url.origin + url.pathname);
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
