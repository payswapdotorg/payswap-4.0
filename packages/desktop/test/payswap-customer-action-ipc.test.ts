import { describe, expect, it } from "vitest";
import {
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
  installPayswapCustomerActionIpc,
  writeVerifiedCheckoutLink,
} from "../src/main/payswap/customerActionIpc.js";

/**
 * P8 Windows TL handoff 2026-12-21 §2C —— open/copy 的**点击时刻**过期复核（受信
 * host 内执法，renderer 的禁用按钮从来不是权威）+ **Check payment** 显式查询通道
 * 的单飞收敛（并发点击共享同一次读回 —— 零 provider 写）。
 */

const ALLOWED_URL = "https://checkout.stripe.com/c/pay/cs_test_123";

type Handler = (event: unknown, payload: unknown, view?: "history") => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle(channel: string, handler: Handler) {
      handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  };
}

const EVENT = { sender: { id: 9 }, senderFrame: {} };

describe("customer action IPC — click-time expiry recheck (trusted host law)", () => {
  it("awaits clipboard writes and reads, rejecting stale contents and inaccessible clipboards", async () => {
    let value = "earlier";
    const port = {
      writeText: async (text: string) => { await Promise.resolve(); value = text; },
      readText: async () => value,
    };
    await expect(writeVerifiedCheckoutLink(port, ALLOWED_URL)).resolves.toBeUndefined();
    expect(value).toBe(ALLOWED_URL);
    await expect(writeVerifiedCheckoutLink({ ...port, writeText: async () => false }, ALLOWED_URL))
      .rejects.toThrow("customer_action_copy_failed");
    await expect(writeVerifiedCheckoutLink({ ...port, readText: async () => "earlier" }, ALLOWED_URL))
      .rejects.toThrow("customer_action_copy_failed");
    await expect(writeVerifiedCheckoutLink({ ...port, readText: async () => { throw Error("denied"); } }, ALLOWED_URL))
      .rejects.toThrow("denied");
  });

  it("keeps history actions separate, catches clipboard failures and rechecks access after a read", async () => {
    const ipc = fakeIpcMain();
    let allowed = true;
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: (_event, _id, view) => view === "history"
        ? { ok: true, url: ALLOWED_URL } : { ok: false, code: "customer_action_url_not_allowed" },
      openExternal: async () => {},
      writeClipboard: async () => { throw new Error(ALLOWED_URL); },
      resolveCheckKey: (_event, _id, view) => allowed && view === "history" ? "key" : null,
      resolveCheck: async () => { allowed = false; return { ok: true, status: "paid" }; },
    });
    const copy = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL)!;
    expect(await copy(EVENT, "old")).toEqual({ ok: false, code: "customer_action_url_not_allowed" });
    expect(await copy(EVENT, "old", "history")).toEqual({ ok: false, code: "customer_action_copy_failed" });
    const open = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL)!;
    expect(await open(EVENT, "old", "history")).toEqual({ ok: true });
    const check = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL)!;
    expect(await check(EVENT, "old", "history")).toEqual({ ok: false, code: "customer_action_owner_unresolved" });
    expect(allowed).toBe(false);
  });

  it("an expired Session refuses open and copy with customer_action_expired even though the URL itself is allowlisted", async () => {
    const ipc = fakeIpcMain();
    let opened = 0;
    let copied = 0;
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: true as const, url: ALLOWED_URL, expiresAt: "2026-12-18T00:00:00.000Z" }),
      openExternal: async () => { opened += 1; },
      writeClipboard: () => { copied += 1; },
      now: () => Date.parse("2026-12-19T00:00:01.000Z"),
    });
    const open = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL)!;
    const copy = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL)!;
    expect(await open(EVENT, "action-1")).toEqual({ ok: false, code: "customer_action_expired" });
    expect(await copy(EVENT, "action-1")).toEqual({ ok: false, code: "customer_action_expired" });
    expect(opened).toBe(0);
    expect(copied).toBe(0);
  });

  it("an unexpired Session opens and copies as before (expiry is an additive gate, not a replacement)", async () => {
    const ipc = fakeIpcMain();
    let openedWith: string | null = null;
    let copiedWith: string | null = null;
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: true as const, url: ALLOWED_URL, expiresAt: "2026-12-25T00:00:00.000Z" }),
      openExternal: async (url) => { openedWith = url; },
      writeClipboard: (text) => { copiedWith = text; },
      now: () => Date.parse("2026-12-19T00:00:00.000Z"),
    });
    const open = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL)!;
    const copy = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL)!;
    expect(await open(EVENT, "action-1")).toEqual({ ok: true });
    expect(openedWith).toBe(ALLOWED_URL);
    expect(await copy(EVENT, "action-1")).toEqual({ ok: true });
    expect(copiedWith).toBe(ALLOWED_URL);
  });

  // P8 Windows TL handoff 2026-12-23 §2：系统浏览器打不开时不得先应答成功再吞掉失败。
  it("a browser that fails to launch answers typed customer_action_open_failed without leaking the shell error", async () => {
    const ipc = fakeIpcMain();
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: true as const, url: ALLOWED_URL }),
      openExternal: async () => { throw new Error("shell internals: no handler for https"); },
      writeClipboard: () => {},
    });
    const open = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL)!;
    expect(await open(EVENT, "action-1")).toEqual({ ok: false, code: "customer_action_open_failed" });
  });

  it("a host-resolved refusal passes through typed (owner/permission decisions stay in the resolver)", async () => {
    const ipc = fakeIpcMain();
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: false as const, code: "customer_action_owner_unresolved" }),
      openExternal: async () => {},
      writeClipboard: () => {},
    });
    const open = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL)!;
    expect(await open(EVENT, "action-1")).toEqual({ ok: false, code: "customer_action_owner_unresolved" });
  });
});

describe("customer action IPC — explicit Check payment (single-flight, zero provider writes)", () => {
  it("concurrent clicks converge on one in-flight resolution and receive the same verdict", async () => {
    const ipc = fakeIpcMain();
    let checks = 0;
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: false as const, code: "customer_action_owner_unresolved" }),
      openExternal: async () => {},
      writeClipboard: () => {},
      resolveCheckKey: (_event, actionId) => actionId,
      resolveCheck: async () => {
        checks += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { ok: true as const, status: "paid" as const };
      },
    });
    const check = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL)!;
    const [first, second] = await Promise.all([
      check(EVENT, "action-1") as Promise<{ ok: boolean; status?: string }>,
      check(EVENT, "action-1") as Promise<{ ok: boolean; status?: string }>,
    ]);
    expect(first).toEqual({ ok: true, status: "paid" });
    expect(second).toEqual({ ok: true, status: "paid" });
    expect(checks).toBe(1);
    // 已完成的查询不缓存：新的一次点击是新的权威读回（对账裁决可能已变化）。
    await check(EVENT, "action-1");
    expect(checks).toBe(2);
  });

  it("different action ids check independently (no cross-operation convergence)", async () => {
    const ipc = fakeIpcMain();
    const checked: string[] = [];
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: false as const, code: "customer_action_owner_unresolved" }),
      openExternal: async () => {},
      writeClipboard: () => {},
      resolveCheckKey: (_event, actionId) => actionId,
      resolveCheck: async (actionId) => {
        checked.push(String(actionId));
        return { ok: true as const, status: "awaiting_payment" as const };
      },
    });
    const check = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL)!;
    await Promise.all([check(EVENT, "a-1"), check(EVENT, "a-2")]);
    expect(checked.sort()).toEqual(["a-1", "a-2"]);
  });

  it("rechecks every caller before joining and after consent changes during a check", async () => {
    const ipc = fakeIpcMain();
    let allowed = true;
    let reads = 0;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: false, code: "unused" }),
      openExternal: async () => {},
      writeClipboard: () => {},
      resolveCheckKey: (event) => allowed && event.sender.id === EVENT.sender.id ? "owned" : null,
      resolveCheck: async () => {
        reads++;
        await waiting;
        return { ok: true, status: "paid" };
      },
    });
    const check = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL)!;
    const owner = check(EVENT, "action-1");
    const foreign = check({ sender: { id: 10 } }, "action-1");
    allowed = false;
    const revoked = check(EVENT, "action-1");
    release();
    for (const result of await Promise.all([owner, foreign, revoked])) {
      expect(result).toEqual({ ok: false, code: "customer_action_owner_unresolved" });
    }
    expect(reads).toBe(1);
  });

  it("a failing check answers typed without leaking the error", async () => {
    const ipc = fakeIpcMain();
    installPayswapCustomerActionIpc({
      ipcMain: ipc,
      resolveUrl: () => ({ ok: false as const, code: "customer_action_owner_unresolved" }),
      openExternal: async () => {},
      writeClipboard: () => {},
      resolveCheckKey: (_event, actionId) => actionId,
      resolveCheck: async () => {
        throw new Error("reconciliation ledger failure");
      },
    });
    const check = ipc.handlers.get(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL)!;
    await expect(check(EVENT, "action-1")).resolves.toEqual({
      ok: false,
      code: "customer_action_check_failed",
    });
  });
});
