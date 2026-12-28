import type { IpcMain } from "electron";
import {
  derivePayswapTrustedAppOrigins,
  evaluatePayswapApprovalSender,
  mapPayswapDesktopApprovalSender,
  PAYSWAP_ADAPTER_INSTALL_CHANNEL,
  type PayswapAdapterResponse,
} from "@zcode/shared/payswap";

interface Installer {
  handle(owner: number, payload: unknown): PayswapAdapterResponse;
  discard(owner: number): void;
  dispose(): void;
}

/** Keep service assembly lazy. A guest frame must never initialise durable state. */
export function installAdapterIpc(options: {
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  getMainWindowFrameUrl: () => string;
  createInstaller: () => Installer;
}) {
  let installer: Installer | undefined;
  const cleanup = new Map<number, () => void>();
  options.ipcMain.handle(
    PAYSWAP_ADAPTER_INSTALL_CHANNEL,
    (event, payload: unknown): PayswapAdapterResponse => {
      try {
        const sender = mapPayswapDesktopApprovalSender(event);
        const trusted = options.getMainWindowFrameUrl();
        const verdict = evaluatePayswapApprovalSender({
          sender,
          trustedAppOrigins: derivePayswapTrustedAppOrigins(trusted),
        });
        if (
          verdict.status === "rejected" ||
          new URL(sender.frameUrl).pathname !== new URL(trusted).pathname
        ) {
          return { kind: "refused", code: "unauthorized_origin" };
        }
        installer ??= options.createInstaller();
        const owner = sender.webContentsId;
        const response = installer.handle(owner, payload);
        if (response.kind === "review" && !cleanup.has(owner)) {
          const release = () => {
            installer?.discard(owner);
            cleanup.delete(owner);
            event.sender.removeListener("destroyed", release);
            event.sender.removeListener("did-start-navigation", release);
          };
          cleanup.set(owner, release);
          event.sender.once("destroyed", release);
          event.sender.once("did-start-navigation", release);
        }
        return response;
      } catch {
        return { kind: "refused", code: "unavailable" };
      }
    },
  );
  return () => {
    options.ipcMain.removeHandler(PAYSWAP_ADAPTER_INSTALL_CHANNEL);
    for (const release of cleanup.values()) release();
    installer?.dispose();
    installer = undefined;
  };
}
