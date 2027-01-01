/**
 * PaySwap **J-MVP-3**（Fix D）—— customer 动作 open/copy/check 通道的 Electron main
 * 接线（approvalIpc 同模式：结构化透传，判定在 main）。
 *
 * 法则：renderer 只提交动作标识，main 从属主账本重新解析 URL —— 每次调用现走 shared 允许表裁决
 * （https + 全等 host）；非法 = typed 拒绝（不打开、不复制、不投影）。open 用
 * `shell.openExternal`（系统浏览器 —— 支付可与本机无关）；copy 用 Electron
 * clipboard（user gesture 的结构化等价面）。
 *
 * P8 Windows TL handoff 2026-12-21 §2C：
 * - **点击时刻过期复核**：受信 host 在每次 open/copy 调用时复核 Session 过期
 *   （`resolveUrl` 给出 expiresAt，本安装半对照注入时钟执法）—— renderer 的禁用
 *   按钮从来不是权威；过期 = typed `customer_action_expired`（不打开、不复制）。
 *   批准卡自身的过期与此无关（两套时效互不隶属）。
 * - **Check payment 单飞**：显式查询按已授权的操作键单飞 —— 并发点击共享同一次在途
 *   解析（对账读回），同一裁决收敛；完成后不缓存（新点击 = 新的权威读回）。
 *   查询故障 = typed `customer_action_check_failed`（绝不把内部错误泄漏进 renderer）。
 */

import { clipboard, shell, type IpcMain, type IpcMainInvokeEvent } from "electron";
import {
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
  payswapCustomerActionLinkAllowed,
} from "@zcode/shared/payswap";

export {
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
};

/** open/copy 的点击时刻裁决（main 侧属主解析 + 允许表 + 过期执法）。 */
export type PayswapCustomerActionClickResolution =
  | { readonly ok: true; readonly url: string; readonly expiresAt?: string; readonly reviewedCheckoutOrigin?: string }
  | { readonly ok: false; readonly code: string };

/** 显式查询的裁决（main 侧对账半的结果投影）。 */
export type PayswapCustomerActionCheckResolution =
  | { readonly ok: true; readonly status: "awaiting_payment" | "paid" | "under_review" }
  | { readonly ok: false; readonly code: string };

export interface PayswapCustomerActionIpcOptions {
  readonly ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  readonly resolveUrl: (event: IpcMainInvokeEvent, actionId: string, view?: "history") => PayswapCustomerActionClickResolution;
  readonly openExternal: (url: string) => Promise<void>;
  readonly writeClipboard: (text: string) => void | Promise<void>;
  /** 显式 Check payment 的 main 侧实现（属主过滤 + 作用域对账；由装配注入）。 */
  readonly resolveCheckKey?: (event: IpcMainInvokeEvent, actionId: string, view?: "history") => string | null;
  readonly resolveCheck?: (key: string) => Promise<PayswapCustomerActionCheckResolution>;
  /** 注入时钟（默认 Date.now）—— 过期执法可测。 */
  readonly now?: () => number;
}

export interface PayswapCustomerActionIpcRegistration {
  unregister(): void;
}

export function installPayswapCustomerActionIpc(
  options: PayswapCustomerActionIpcOptions,
): PayswapCustomerActionIpcRegistration {
  const now = options.now ?? (() => Date.now());
  const adjudicate = (
    resolution: PayswapCustomerActionClickResolution,
  ): { ok: true; url: string } | { ok: false; code: string } => {
    if (!resolution.ok) return { ok: false, code: resolution.code };
    // 点击时刻过期复核（受信 host 内执法 —— renderer 输入永不信任）。
    if (resolution.expiresAt !== undefined) {
      const expiresAtMs = Date.parse(resolution.expiresAt);
      if (!Number.isFinite(expiresAtMs) || now() >= expiresAtMs) {
        return { ok: false, code: "customer_action_expired" };
      }
    }
    if (!payswapCustomerActionLinkAllowed(resolution.url, resolution.reviewedCheckoutOrigin)) {
      return { ok: false, code: "customer_action_url_not_allowed" };
    }
    return { ok: true, url: resolution.url };
  };
  options.ipcMain.handle(
    PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
    // P8 Windows TL handoff 2026-12-23 §2：打开失败不再静默。此前 `openExternal` 的拒绝被
    // 吞掉且已先应答 `{ok:true}` —— 卡面无从得知浏览器根本没有打开。现在等待系统浏览器的
    // 启动结果：失败以 typed `customer_action_open_failed` 应答（卡面提示商家改用复制面）。
    // 原始 shell 错误照旧不进 renderer。
    async (event, actionId: unknown, view?: "history"): Promise<{ ok: boolean; code?: string }> => {
      const verdict = adjudicate(
        typeof actionId === "string" ? options.resolveUrl(event, actionId, view) : { ok: false, code: "customer_action_url_not_allowed" },
      );
      if (!verdict.ok) return { ok: false, code: verdict.code };
      try {
        await options.openExternal(verdict.url);
      } catch {
        return { ok: false, code: "customer_action_open_failed" };
      }
      return { ok: true };
    },
  );
  options.ipcMain.handle(
    PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
    async (event, actionId: unknown, view?: "history"): Promise<{ ok: boolean; code?: string }> => {
      const verdict = adjudicate(
        typeof actionId === "string" ? options.resolveUrl(event, actionId, view) : { ok: false, code: "customer_action_url_not_allowed" },
      );
      if (!verdict.ok) return { ok: false, code: verdict.code };
      try {
        await options.writeClipboard(verdict.url);
      } catch {
        return { ok: false, code: "customer_action_copy_failed" };
      }
      return { ok: true };
    },
  );
  // 显式 Check payment：按已授权的操作键单飞（并发点击共享同一次在途对账）。
  const inFlightChecks = new Map<string, Promise<PayswapCustomerActionCheckResolution>>();
  options.ipcMain.handle(
    PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL,
    async (event, actionId: unknown, view?: "history"): Promise<PayswapCustomerActionCheckResolution> => {
      const { resolveCheckKey, resolveCheck } = options;
      if (!resolveCheckKey || !resolveCheck || typeof actionId !== "string" || !actionId) {
        return { ok: false, code: "customer_action_check_unavailable" };
      }
      const denied = { ok: false, code: "customer_action_owner_unresolved" } as const;
      try {
        // 共享的是同一操作的读回，不是第一个调用者的权限。等待期间可能切窗、重载或撤销。
        const key = resolveCheckKey(event, actionId, view);
        if (!key) return denied;
        let pending = inFlightChecks.get(key);
        if (!pending) {
          pending = resolveCheck(key).finally(() => { inFlightChecks.delete(key); });
          inFlightChecks.set(key, pending);
        }
        const result = await pending;
        return resolveCheckKey(event, actionId, view) === key ? result : denied;
      } catch {
        return { ok: false, code: "customer_action_check_failed" };
      }
    },
  );
  return {
    unregister() {
      options.ipcMain.removeHandler(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL);
      options.ipcMain.removeHandler(PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL);
      options.ipcMain.removeHandler(PAYSWAP_DESKTOP_CUSTOMER_ACTION_CHECK_CHANNEL);
    },
  };
}

// Windows 剪贴板被占用时，写入可能无异常但仍保留上一次的链接。
// Electron 异步读写必须按顺序完成，读取的内容绝不返回渲染器。
export async function writeVerifiedCheckoutLink(
  port: { writeText(text: string): unknown; readText(): Promise<string> },
  text: string,
): Promise<void> {
  const written = await port.writeText(text);
  if (written === false || (await port.readText()) !== text) throw new Error("customer_action_copy_failed");
}

/** 生产 open/copy 注入面（Electron shell/clipboard —— 测试注入其它实现）。 */
export const payswapCustomerActionSystemPort = {
  openExternal: (url: string) => shell.openExternal(url),
  writeClipboard: (text: string) => writeVerifiedCheckoutLink(clipboard, text),
};
