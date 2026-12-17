# Windows P8 continuation

Base: local 5d8da95a, a descendant of PR #198 at 68ae8de4. This slice restores authorization and status forwarding at the coordinator, broker server and desktop startup.

The new coordinator regression enters via credential injection for the official plugin. The existing desktop law tests use synthetic provider handlers. The rendered card in the installed app, Stripe sandbox checkout, restart reconciliation and refund remain pending. No provider writes were attempted.

Next: replay denial and approval through the rendered card with a verified sandbox and no duplicate pending operation. Resolve the originating window and scope durable execution status before treating the flow as ready for customer use.

## Approval window guard

Desktop platform IPC can identify its sender with BrowserWindow.fromWebContents. The active-task focus notification carries renderer selection and is unsuitable as approval authority. The PaySwap reader port in desktopHostProcess.ts is minted for the utility process, and accountReaderBridgeEntry.ts serves that port without a window binding. The protocol entrypoint forwards the authenticated broker session and workspace to requestAuthorization, with no Electron sender or window-generation evidence.

Authorization now refuses with approval_window_unavailable before issuing any card unless a host resolver supplies a window. Production has no such resolver yet. Synthetic bridge tests cover absence and a changed resolver target. Real duplicate-window detection and close/reopen lifecycle need host-issued origin evidence at session admission. Execution-status ownership and installed-app replay are pending. No provider network calls were made.

The host-only origin registry is available for desktop main. The remaining seam must call bind after the utility host confirms the workspace/session/principal for a request originating in verified main-frame IPC. Supply an isCurrent callback bound to the original frame/window generation, and dispose the registration on detach or destruction. Pass resolve to the authorization issuer only after those lifecycle hooks exist. No production registration was added.
