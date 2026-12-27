import {
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_LIST_CHANNEL,
} from "@zcode/shared/payswap";

// 仅在隔离测试窗口提供两次复制结果和一条即将过期的历史记录。保留实际的
// preload、平台转发、设置页和卡片；不触碰全局处理器、系统剪贴板或支付服务。
export async function exerciseEarlierRequest() {
  const channels = {
    list: PAYSWAP_DESKTOP_CUSTOMER_ACTION_LIST_CHANNEL,
    copy: PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  };
  const windowId = await browser.electron.execute((electron, names: typeof channels) => {
    const main = electron.BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().includes("/renderer/index.html"),
    );
    if (!main) throw new Error("Missing checkout test window");
    const ipc = main.webContents.ipc;
    const actionId = "bada5510-0000-4000-8000-000000000001";
    let copies = 0;
    let start = 0;
    ipc.handle(names.list, (_event, view) => {
      if (view !== "history") return { ok: true, payloads: [], financialSessionId: null };
      start ||= Date.now();
      return {
        ok: true,
        payloads: [{
          actionId, status: "awaiting_payment", provider: "stripe", environment: "sandbox",
          amount: { value: "18.00", currency: "USD" },
          createdAt: new Date(start).toISOString(),
          expiresAt: new Date(start + 10_000).toISOString(),
        }],
      };
    });
    ipc.handle(names.copy, (_event, id, view) => {
      if (id !== actionId || view !== "history") return { ok: false };
      return { ok: ++copies !== 2 };
    });
    return main.id;
  }, channels);

  const earlier = '[data-testid="payswap-earlier-requests"]';
  const banner = '[data-testid="payswap-customer-action-banner"]';
  const copy = '[data-testid="payswap-customer-action-copy"]';
  const notice = '[data-testid="payswap-customer-action-link-notice"]';
  try {
    expect(await $(earlier).getAttribute("aria-expanded")).toBe("false");
    expect(await $(banner).isExisting()).toBe(false);
    await $(earlier).click();
    await $(banner).waitForDisplayed({ timeout: 5_000 });
    expect(await $(banner).getText()).toContain("BADA5510");
    expect(await $(`[data-testid="payswap-payment-cards"] ${banner}`).isExisting()).toBe(false);
    for (const tone of ["positive", "danger", "positive"]) {
      await $(copy).click();
      await browser.waitUntil(async () => browser.execute((selector: string, expected: string) =>
        document.querySelector(selector)?.getAttribute("data-notice-tone") === expected, notice, tone),
        { timeout: 3_000, timeoutMsg: `Expected checkout copy notice ${tone}` });
    }
    // 不刷新、不点击，等计时器在实际到期时撤回成功提示。
    await browser.waitUntil(async () => !(await $(copy).isEnabled()), { timeout: 14_000 });
    expect(await $(notice).isExisting()).toBe(false);
    expect(await $('[data-testid="payswap-customer-action-open"]').isEnabled()).toBe(false);
    expect(await $('[data-testid="payswap-customer-action-check"]').isEnabled()).toBe(true);
    await $(earlier).click();
    await $(banner).waitForExist({ reverse: true, timeout: 5_000 });
  } finally {
    await browser.electron.execute((electron, id: number, names: typeof channels) => {
      const ipc = electron.BrowserWindow.fromId(id)?.webContents.ipc;
      ipc?.removeHandler(names.list);
      ipc?.removeHandler(names.copy);
    }, windowId, channels);
  }
}
