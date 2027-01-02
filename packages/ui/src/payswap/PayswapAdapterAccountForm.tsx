/**
 * PaySwap P8.3 —— 已安装 adapter 的账户许可表单（ui CONTRACT「P8.3 · Reviewed adapters」；
 * 规范 = docs/payswap/p9/provider-admission.md「Account consent for an installed adapter」
 * 的 Settings 面）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **恰从行的编译投影选择**：可勾选的操作恰为该已安装 release 的编译投影 —— 行的
 *    `operations`，与审核所见同一投影（「the review is the compile」）；表单不发明、
 *    不推断、不接受行外的操作名，每个操作照实列出它发送与接收的字段。
 * 2. **默认不勾选**：最小用户所选范围 —— 选择为空时连接按钮禁用（空选择不是请求）。
 * 3. **请求恰为所选、无秘密**：请求经 `payswapAdapterConnectRequest` 构造（呈现法则 7）
 *    —— 永不携带 operatorSecret / clientId / mode；连接是唯一上行通道。
 * 4. **响应走同一呈现法则**：connect 的结果经 `presentPayswapConnectResponse` 呈现
 *    （connected / refused 逐码 / 通道码）；拒绝照码报告（adapter_not_running 等），
 *    永不呈现为已连接；只有服务的 connected 才关掉表单。
 * 5. **从安装状态推断 nothing**：账户是否已连接只来自连接列表与服务回答 —— 安装本身
 *    不授予任何东西，表单的成功态永不来自行状态。
 */

import { useState } from "react";
// 浏览器安全路径：类型经 type-only 导入（编译期擦除 —— 桶内 node:crypto 模块不进
// 浏览器 chunk，与 PayswapConnectionsSection 同款纪律）。
import type {
  PayswapConnectionRpcRequest,
  PayswapConnectionStatusProjection,
  PayswapConnectionRpcResponse,
  PayswapInstalledAdapterRow,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import type { BuilderText } from "./AdapterDefinitionForm.js";
import {
  payswapAdapterConnectRequest,
  presentPayswapConnectResponse,
  type PayswapConnectionNotice,
} from "@/payswap/connectionUiPresentation.js";

/** An operation the catalogue has no label for is shown by its own name, never by a raw key. */
function operationLabel(format: BuilderText, operation: string): string {
  const label = format("payswap.install." + operation);
  return label.startsWith("payswap.install.") ? operation : label;
}

/** Optional verification fields are omitted so the provider and signed profile supply them. */
export function customPspFormCredentials(
  secret: string,
  merchant: string,
  reference: string,
): import("@zcode/shared/payswap").CustomPspConnectCredentials | null {
  const s = secret.trim(), m = merchant.trim(), r = reference.trim();
  if (!/^[A-Za-z0-9._~+/=-]{12,512}$/.test(s)) return null;
  if (/^(?:sk|pk|rk)_live_|^FLWSECK-(?!.*TEST)/i.test(s)) return null;
  if (m && !/^[A-Za-z0-9_-]{1,128}$/.test(m)) return null;
  if (r && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(r)) return null;
  return { secret: s, ...(m ? { merchant: m } : {}), ...(r ? { knownReference: r } : {}) };
}

export function PayswapAdapterAccountForm({
  entry,
  sources,
  account,
  rpc,
  format,
  onResult,
  onCancel,
}: {
  /** The installed adapter's row: its operations are what may be permitted. */
  entry: PayswapInstalledAdapterRow;
  sources: readonly PayswapConnectionStatusProjection[];
  account?: PayswapConnectionStatusProjection;
  /** The connection channel — the one way an account is connected. */
  rpc: (request: PayswapConnectionRpcRequest) => Promise<PayswapConnectionRpcResponse>;
  format: BuilderText;
  /** The service's answer, presented; `connected` is the service's own word and nothing else's. */
  onResult: (notice: PayswapConnectionNotice, connected: boolean) => void;
  onCancel: () => void;
}) {
  const t: BuilderText = (key) => format("payswap.install." + key);
  const field: BuilderText = (key) => format("payswap.builder." + key);
  const [enabled, setEnabled] = useState<readonly string[]>(() =>
    entry.operations.map((op) => op.operation).filter((name) => account?.adapterOperations?.includes(name)),
  );
  const sourceProvider = entry.providerId === "paypal-sandbox.paypal" ? "paypal"
    : entry.providerId === "paystack-sandbox.paystack" ? "paystack" : null;
  const needsSource = !account && !entry.simulated && sourceProvider !== null;
  const available = sources.filter((row) =>
    row.providerId === sourceProvider && row.mode === "test" && row.status === "connected");
  const [sourceConnectionId, selectSource] = useState("");
  const missingSource = needsSource && !available.some((row) => row.connectionId === sourceConnectionId);
  const needsCustomKey = !account && !entry.simulated && sourceProvider === null;
  const [customSecret, setCustomSecret] = useState("");
  const [customReference, setCustomReference] = useState("");
  const [customMerchant, setCustomMerchant] = useState("");
  const liveKeyBlocked = needsCustomKey && /^(?:sk|pk|rk)_live_|^FLWSECK-(?!.*TEST)/i.test(customSecret.trim());
  const customCredentials = customPspFormCredentials(customSecret, customMerchant, customReference);
  const requirement = entry.customSetup?.evidence;
  const missingEvidence = requirement === "reference" ? !customReference.trim() :
    requirement === "merchantOrReference" && !customMerchant.trim() && !customReference.trim();
  const missingCustomKey = needsCustomKey && (liveKeyBlocked || customCredentials === null || missingEvidence);
  const [busy, setBusy] = useState(false);
  // The account's name in the merchant's own words — what every authorization card shows.
  const [name, setName] = useState(() => account?.displayName ?? "");

  function toggle(operation: string, checked: boolean) {
    setEnabled((previous) =>
      checked
        ? [...previous, operation]
        : previous.filter((name) => name !== operation),
    );
  }

  async function connect() {
    // The row's release sequence rides on the request: the host refuses a grant against another release.
    const request = payswapAdapterConnectRequest(entry.providerId, enabled, entry.sequence);
    if (!request || busy || missingSource || missingCustomKey) return;
    setBusy(true);
    try {
      const displayName = name.trim();
      const selection = {
        enabledOperations: [...request.enabledOperations],
        ...(request.expectedSequence !== undefined ? { expectedSequence: request.expectedSequence } : {}),
        ...(displayName ? { displayName } : {}),
      };
      const response = await rpc(
        account
          ? { op: "consent", connectionId: account.connectionId, ...selection }
          : {
              ...request,
              ...selection,
              ...(needsSource ? { sourceConnectionId } : {}),
              ...(needsCustomKey
                ? { customPspCredentials: customCredentials! }
                : {}),
            },
      );
      const result = response.ok ? response.result : null;
      const connected =
        response.ok &&
        response.op === (account ? "consent" : "connect") &&
        typeof result === "object" &&
        result !== null &&
        (result as { kind?: unknown }).kind === "connected";
      onResult(presentPayswapConnectResponse(response), connected);
    } catch {
      onResult(presentPayswapConnectResponse({ ok: false, code: "internal_error", message: "" }), false);
    } finally {
      if (needsCustomKey) setCustomSecret("");
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="adapter-account"
      data-provider-id={entry.providerId}
      className="space-y-3 rounded-xl border border-border p-4 text-ui-base text-foreground"
    >
      <h4 className="font-medium">
        {account ? t("permissions") + " · " + account.displayName : t("accountHeading")} · {entry.providerId} · {entry.version}
      </h4>
      <p className="text-ui-sm text-foreground-subtle">{t(account ? "permissionsHint" : "accountHint")}</p>
      {needsSource && (
        <label className="block space-y-1">
          <span className="font-medium">{t("sourceAccount")}</span>
          <select
            data-testid="adapter-source"
            value={sourceConnectionId}
            onChange={(event) => selectSource(event.target.value)}
            disabled={busy || !available.length}
            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-ui-base"
          >
            <option value="">{t(available.length ? "selectSource" : "connectSource")}</option>
            {available.map((row) => (
              <option key={row.connectionId} value={row.connectionId}>
                {row.displayName} ({row.connectionId})
              </option>
            ))}
          </select>
          <span data-testid="adapter-evidence" className="block text-ui-sm text-foreground-subtle">
            {t(sourceProvider === "paypal" ? "paypalEvidence" : "paystackEvidence")}
          </span>
        </label>
      )}
      {needsCustomKey && (
        <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
          {entry.customSetup && (
            <p className="space-y-1 text-ui-sm text-foreground-subtle">
              <span className="block">{t("customDestination")}</span>
              <bdi className="block break-all font-mono text-foreground" data-testid="adapter-custom-destination">
                {entry.customSetup.origin}
              </bdi>
            </p>
          )}
          <label className="block space-y-1">
            <span className="font-medium">{t("customSecretKey")}</span>
            <input
              type="password"
              autoComplete="off"
              data-testid="adapter-custom-secret"
              value={customSecret}
              maxLength={512}
              disabled={busy}
              placeholder={t("customSecretPlaceholder")}
              onChange={(event) => setCustomSecret(event.target.value)}
              className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-ui-base text-foreground"
            />
            <span className="block text-ui-sm text-foreground-subtle">{t("customSecretHint")}</span>
            {liveKeyBlocked && (
              <span role="alert" data-testid="adapter-custom-error" className="block text-ui-sm text-destructive">
                {t("customSecretLiveBlocked")}
              </span>
            )}
          </label>
          <details open={requirement === "reference" || requirement === "merchantOrReference"}
            className="rounded-md border border-border/60 bg-background/40 px-2.5 py-2" data-testid="adapter-custom-advanced">
            <summary className="cursor-pointer select-none text-ui-sm font-medium text-foreground-muted">
              {t(requirement === "reference" ? "customNeedReference" :
                requirement === "merchantOrReference" ? "customNeedOwner" : "customAdvancedOptions")}
            </summary>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="block space-y-1 text-ui-sm">
                <span className="font-medium">{t(requirement && requirement !== "key" ? "customReferenceLabel" : "customKnownReference")}</span>
                <input
                  type="text"
                  value={customReference}
                  onChange={(e) => setCustomReference(e.target.value)}
                  disabled={busy}
                  placeholder={t("customKnownReferencePlaceholder")}
                  data-testid="adapter-custom-reference"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-ui-sm"
                />
                <span className="block text-ui-sm text-foreground-subtle">{t("customKnownReferenceHint")}</span>
              </label>
              <label className="block space-y-1 text-ui-sm">
                <span className="font-medium">{t(requirement === "merchantOrReference" ? "customMerchantLabel" : "customMerchantId")}</span>
                <input
                  type="text"
                  value={customMerchant}
                  onChange={(e) => setCustomMerchant(e.target.value)}
                  disabled={busy}
                  placeholder={requirement === "merchantOrReference" ? undefined : "Auto"}
                  data-testid="adapter-custom-merchant"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-ui-sm"
                />
                <span className="block text-ui-sm text-foreground-subtle">{t("customMerchantIdHint")}</span>
              </label>
            </div>
          </details>
        </div>
      )}
      <label className="block space-y-1">
        <span className="font-medium">{t("accountName")}</span>
        <input
          type="text"
          data-testid="adapter-account-name"
          value={name}
          maxLength={120}
          disabled={busy}
          placeholder={t("accountNamePlaceholder")}
          onChange={(event) => setName(event.target.value)}
          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-ui-base text-foreground"
        />
        <span className="block text-ui-sm text-foreground-subtle">{t("accountNameHint")}</span>
      </label>
      <ul className="space-y-3">
        {entry.operations.map((operation) => (
          <li key={operation.operation} className="space-y-1" data-testid="adapter-account-operation-row">
            <label className="flex flex-wrap items-center gap-2">
              <input
                type="checkbox"
                data-testid="adapter-account-operation"
                data-operation={operation.operation}
                checked={enabled.includes(operation.operation)}
                disabled={busy}
                onChange={(event) => toggle(operation.operation, event.target.checked)}
              />
              <span className="font-medium">{operationLabel(format, operation.operation)}</span>
              <code className="break-all text-ui-sm text-foreground-subtle">{operation.operation}</code>
            </label>
            <p className="text-ui-sm text-foreground-subtle">
              {t("sends")} · {operation.inputs.map(field).join(", ") || "—"}
              <br />
              {t("receives")} · {operation.outputs.map(field).join(", ") || "—"}
            </p>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          data-testid="adapter-account-connect"
          disabled={busy || missingSource || missingCustomKey || enabled.length === 0}
          onClick={() => void connect()}
        >
          {t(busy ? (account ? "saving" : "accountConnecting") : account ? "savePermissions" : "accountConnect")}
        </Button>
        <Button type="button" variant="outline" data-testid="adapter-account-cancel" disabled={busy} onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </div>
  );
}
