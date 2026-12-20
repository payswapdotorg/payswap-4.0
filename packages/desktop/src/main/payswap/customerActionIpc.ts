/**
 * PaySwap **J-MVP-3**（Fix D）—— customer 动作 open/copy 通道的 Electron main
 * 接线（approvalIpc 同模式：结构化透传，判定在 main）。
 *
 * 法则：renderer 只提交动作标识，main 从属主账本重新解析 URL —— 每次调用现走 shared 允许表裁决
 * （https + 全等 host）；非法 = typed 拒绝（不打开、不复制、不投影）。open 用
 * `shell.openExternal`（系统浏览器 —— 支付可与本机无关）；copy 用 Electron
 * clipboard（user gesture 的结构化等价面）。
 */

import { clipboard, shell, type IpcMain, type IpcMainInvokeEvent } from "electron";
import {
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
  PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
  payswapCustomerActionLinkAllowed,
} from "@zcode/shared/payswap";

export { PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL, PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL };

export interface PayswapCustomerActionIpcOptions {
  readonly ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  readonly resolveUrl: (event: IpcMainInvokeEvent, actionId: string) => string | undefined;
  readonly openExternal: (url: string) => Promise<void>;
  readonly writeClipboard: (text: string) => void;
}

export interface PayswapCustomerActionIpcRegistration {
  unregister(): void;
}

export function installPayswapCustomerActionIpc(
  options: PayswapCustomerActionIpcOptions,
): PayswapCustomerActionIpcRegistration {
  options.ipcMain.handle(
    PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL,
    (event, actionId: unknown): { ok: boolean; code?: string } => {
      const url = typeof actionId === "string" ? options.resolveUrl(event, actionId) : undefined;
      if (typeof url !== "string" || !payswapCustomerActionLinkAllowed(url)) {
        return { ok: false, code: "customer_action_url_not_allowed" };
      }
      void options.openExternal(url).catch(() => {
        // 打开失败静默 —— 客户仍可用复制面（不把 shell 错误投影进 UI）。
      });
      return { ok: true };
    },
  );
  options.ipcMain.handle(
    PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL,
    (event, actionId: unknown): { ok: boolean; code?: string } => {
      const url = typeof actionId === "string" ? options.resolveUrl(event, actionId) : undefined;
      if (typeof url !== "string" || !payswapCustomerActionLinkAllowed(url)) {
        return { ok: false, code: "customer_action_url_not_allowed" };
      }
      options.writeClipboard(url);
      return { ok: true };
    },
  );
  return {
    unregister() {
      options.ipcMain.removeHandler(PAYSWAP_DESKTOP_CUSTOMER_ACTION_OPEN_CHANNEL);
      options.ipcMain.removeHandler(PAYSWAP_DESKTOP_CUSTOMER_ACTION_COPY_CHANNEL);
    },
  };
}

/** 生产 open/copy 注入面（Electron shell/clipboard —— 测试注入其它实现）。 */
export const payswapCustomerActionSystemPort = {
  openExternal: (url: string) => shell.openExternal(url),
  writeClipboard: (text: string) => clipboard.writeText(text),
};
