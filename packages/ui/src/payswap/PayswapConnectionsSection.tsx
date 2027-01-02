/**
 * PaySwap P2.2 slice 8 —— platform-shell 连接/onboarding UI（ADR-P2-2 Decision 4
 * 的 renderer 半；roadmap P2 行「platform-shell connection/onboarding UI」；Gate E2
 * E2E 条款「typed error surfaced in the connection UI」的呈现宿主）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **响应闭集直消费**：一切呈现消费 RPC 响应闭集（ok:true per-op 结果联合 /
 *    ok:false 通道码）—— 经 connectionUiPresentation 的呈现函数分流，UI 不自造
 *    状态文案；`unauthorized_origin` 不达 renderer（三检先于载荷解析）。
 * 2. **typed refusal 按 code 呈现**（account-connection 法则 5 的 UI 半）：拒绝与
 *    通道失败按 code 分流到 i18n key，永不匹配 message —— 呈现法则住
 *    connectionUiPresentation.ts（电池 payswap-connection-ui-presentation）。
 * 3. **operatorSecret 单向性**：秘密只在 connect 请求上行（renderer → main 是它
 *    的唯一必经边界 —— ADR-P2-2 Decision 4）；提交后即清空输入（不复显、不回填、
 *    不入任何 notice/日志/列表状态）；一切响应形状结构上无秘密位（法则级
 *    redaction —— 渲染层拿不到也存不下秘密）。
 * 4. **投影行只呈现五行投影**：连接列表只消费状态投影（connectionId/providerId/
 *    mode/displayName/status —— doc 05 §5「only opaque connection status」）。
 * 5. **无桥不渲染**：仅桌面平台有 payswapConnectionRpc（preload 桥）；无桥 =
 *    不可用说明（web/远控无连接面），不渲染表单。
 * 6. **已安装 adapter 的账户走同一通道、同一呈现（P8.3）**：行为 active 的已安装
 *    adapter 行上的「连接账户」打开 PayswapAdapterAccountForm；请求/呈现法则住该组件
 *    与呈现法则 7；账户是否已连接只来自连接列表（法则 4 的投影行）—— 安装本身不说明
 *    任何事，行上的「已连接账户」永不来自行状态。
 */

import { useCallback, useEffect, useRef, useState } from "react";
// 浏览器安全路径：类型经 type-only 导入（编译期擦除 —— 桶内 node:crypto 模块不进
// 浏览器 chunk，与授权卡的 `import type { PayswapDesktopCardEvent }` 同款纪律）。
import type {
  PayswapConnectionRpcResponse,
  PayswapConnectionStatusProjection,
  PayswapInstalledAdapterRow,
} from "@zcode/shared/payswap";
import { PayswapCustomerActionHost } from "./PayswapCustomerActionHost.js";
import { PayswapAdapterAccountForm } from "./PayswapAdapterAccountForm.js";
import { PayswapAdapterBuilder } from "./PayswapAdapterBuilder.js";
import { PayswapContractAdapterCreator } from "./PayswapContractAdapterCreator.js";
import { PayswapAdapterInstaller } from "./PayswapAdapterInstaller.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  payswapConnectionModeI18nKey,
  payswapConnectionStatusI18nKey,
  payswapConnectionStatusTone,
  presentPayswapConnectResponse,
  presentPayswapRefreshResponse,
  presentPayswapRevokeResponse,
  type PayswapConnectionNotice,
} from "@/payswap/connectionUiPresentation.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot, type StatusDotTone } from "@/settings/StatusDot.js";

/**
 * 连接 UI 的 provider 集（P3 扩展）：key-prefix 模式规格（凭据自身编码
 * test/live 环境 —— 连接无需显式模式输入）+ client-credentials 形态
 * （PayPal —— 凭据对 + operator-declared 沙箱/生产模式：选中即出现
 * clientId/mode 输入面）。
 */
const PAYSWAP_CONNECT_PROVIDERS = [
  { providerId: "stripe", labelKey: "payswap.connections.provider.stripe" },
  { providerId: "paystack", labelKey: "payswap.connections.provider.paystack" },
  {
    providerId: "paypal",
    labelKey: "payswap.connections.provider.paypal",
    clientCredentials: true,
  },
] as const;

type PayswapConnectProvider = (typeof PAYSWAP_CONNECT_PROVIDERS)[number];

function isClientCredentialsProvider(
  provider: PayswapConnectProvider,
): provider is PayswapConnectProvider & { clientCredentials: true } {
  return "clientCredentials" in provider && provider.clientCredentials === true;
}

const STATUS_TONE_TO_DOT: Record<"positive" | "warning" | "muted", StatusDotTone> = {
  positive: "green",
  warning: "amber",
  muted: "subtle",
};

/** notice tone → 横幅视觉（positive=成功、warning=可操作、danger=硬失败、muted=终态）。 */
const NOTICE_TONE_CLASS: Record<PayswapConnectionNotice["tone"], string> = {
  positive: "border-green-500/40 bg-green-500/5 text-foreground",
  warning: "border-yellow-500/40 bg-yellow-500/5 text-foreground",
  danger: "border-red-500/40 bg-red-500/5 text-foreground",
  muted: "border-border bg-surface text-foreground",
};

/** 最小形状防御（主侧 per-op 法则已校验；这里只防渲染层自身崩溃）。 */
function isConnectionRow(value: unknown): value is PayswapConnectionStatusProjection {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PayswapConnectionStatusProjection).connectionId === "string" &&
    typeof (value as PayswapConnectionStatusProjection).displayName === "string"
  );
}

function rowsFromListResponse(response: PayswapConnectionRpcResponse): PayswapConnectionStatusProjection[] {
  if (!response.ok || response.op !== "list" || !Array.isArray(response.result)) return [];
  return response.result.filter(isConnectionRow);
}

export function PayswapConnectionsSection(): React.ReactNode {
  const platform = useOptionalPlatform();
  const { intl } = useZCodeIntl();
  const rpc = platform?.payswapConnectionRpc;

  const [providerId, setProviderId] = useState<string>(PAYSWAP_CONNECT_PROVIDERS[0].providerId);
  const [operatorSecret, setOperatorSecret] = useState("");
  const [clientId, setClientId] = useState("");
  const [mode, setMode] = useState<"test" | "live">("test");
  const [displayName, setDisplayName] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [setupIssue, setSetupIssue] = useState<"service" | "registration" | null>(null);
  useEffect(() => {
    let current = true;
    // 托管注册只在 Preview 进程启动时取得，失败时先指引商户恢复，不要反复收集密钥。
    void platform?.payswapListCustomerActions?.().then((result) => {
      if (!current || !result || typeof result !== "object" || !("setupIssue" in result)) return;
      const issue = result.setupIssue;
      if (typeof issue !== "string") return;
      setOperatorSecret("");
      setSetupIssue(issue === "register-refused" ? "registration" : "service");
    }).catch(() => { /* 连接端口独立执行托管检查。 */ });
    return () => { current = false; };
  }, [platform]);
  const [notice, setNotice] = useState<PayswapConnectionNotice | null>(null);
  const [rows, setRows] = useState<PayswapConnectionStatusProjection[] | null>(null);
  const [busyConnectionId, setBusyConnectionId] = useState<string | null>(null);
  // P8.3：正在为其连接账户的已安装 adapter 行（null = 表单关闭）。
  const [accountEntry, setAccountEntry] = useState<{
    entry: PayswapInstalledAdapterRow;
    account?: PayswapConnectionStatusProjection;
  } | null>(null);
  const mountedRef = useRef(true);

  const selectedProvider = PAYSWAP_CONNECT_PROVIDERS.find(
    (provider) => provider.providerId === providerId,
  );
  const clientCredentials =
    selectedProvider !== undefined && isClientCredentialsProvider(selectedProvider);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshList = useCallback(async () => {
    if (!rpc) return;
    try {
      const response = await rpc({ op: "list" });
      if (!mountedRef.current) return;
      setRows(rowsFromListResponse(response));
    } catch {
      // IPC 层异常（法则外）：列表保持已加载值；从未加载过则标记为空（列表面不可用
      // 不阻断连接表单 —— 连接操作的 notice 面会呈现通道错误）。
      if (mountedRef.current) setRows((previous) => previous ?? []);
    }
  }, [rpc]);

  useEffect(() => {
    void refreshList();
    // 首载一次；rpc 面变化（平台切换）时重读。
  }, [refreshList]);

  const handleConnect = useCallback(async () => {
    if (!rpc || connecting || setupIssue) return;
    const secret = operatorSecret.trim();
    if (!secret) return;
    // client-credentials 形态（PayPal）：clientId 与显式模式是凭据对的法定
    // 一半 —— 服务侧规格法则做最终校验（这里只挡明显的空缺）。
    const trimmedClientId = clientCredentials ? clientId.trim() : "";
    if (clientCredentials && trimmedClientId.length === 0) return;
    setConnecting(true);
    // 法则 3：秘密单发 —— 提交即清空（不复显、不回填）。
    setOperatorSecret("");
    try {
      const response = await rpc({
        op: "connect",
        providerId,
        operatorSecret: secret,
        ...(clientCredentials && trimmedClientId.length > 0
          ? { clientId: trimmedClientId, mode }
          : {}),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      });
      if (!mountedRef.current) return;
      setNotice(presentPayswapConnectResponse(response));
      await refreshList();
    } catch {
      if (mountedRef.current) {
        // IPC 层异常按通道内部错误呈现（fail-safe 文案，不裸抛）。
        setNotice(presentPayswapConnectResponse({ ok: false, code: "internal_error", message: "" }));
      }
    } finally {
      if (mountedRef.current) setConnecting(false);
    }
  }, [rpc, connecting, setupIssue, operatorSecret, displayName, providerId, clientCredentials, clientId, mode, refreshList]);

  const handleRowAction = useCallback(
    async (connectionId: string, action: "refresh" | "revoke") => {
      if (!rpc || busyConnectionId !== null) return;
      setBusyConnectionId(connectionId);
      try {
        const response =
          action === "refresh"
            ? await rpc({ op: "refresh", connectionId })
            : await rpc({ op: "revoke", connectionId });
        if (!mountedRef.current) return;
        if (response.ok && action === "revoke") {
          setAccountEntry((current) => current?.account?.connectionId === connectionId ? null : current);
        }
        setNotice(
          action === "refresh"
            ? presentPayswapRefreshResponse(response)
            : presentPayswapRevokeResponse(response),
        );
        await refreshList();
      } catch {
        if (mountedRef.current) {
          setNotice(presentPayswapConnectResponse({ ok: false, code: "internal_error", message: "" }));
        }
      } finally {
        if (mountedRef.current) setBusyConnectionId(null);
      }
    },
    [rpc, busyConnectionId, refreshList],
  );

  // P8.3：账户是否已连接只来自连接列表（法则 4 的投影行）—— 安装本身不说明任何事。
  const connectedAccounts = (rows ?? []).filter((row) => row.status === "connected");

  // P8.3：已安装 adapter 的账户连接结果 —— 同一 notice 面；只有服务的 connected 才关表单。
  const handleAdapterAccountResult = useCallback(
    async (notice: PayswapConnectionNotice, connected: boolean) => {
      if (!mountedRef.current) return;
      setNotice(notice);
      if (connected) setAccountEntry(null);
      await refreshList();
    },
    [refreshList],
  );

  if (!rpc) {
    return (
      <div data-testid="payswap-connections-unavailable" className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "payswap.connections.unavailable" })}
      </div>
    );
  }

  return (
    <div data-testid="payswap-connections-section" className="space-y-6">
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "payswap.connections.description" })}
      </p>
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "payswap.connections.firstUse" })}
      </p>
      {setupIssue && (
        <p role="alert" className="rounded-lg border border-border p-3 text-ui-sm">
          {intl.formatMessage({ id: setupIssue === "registration"
            ? "payswap.connections.registrationIssue" : "payswap.connections.serviceIssue" })}
        </p>
      )}

      {!platform?.payswapAdapterRpc && <PayswapAdapterBuilder format={(id) => intl.formatMessage({ id })} />}
      {platform?.payswapContractAdapterRpc && (
        <PayswapContractAdapterCreator
          rpc={platform.payswapContractAdapterRpc}
          format={(id) => intl.formatMessage({ id })}
        />
      )}
      {platform?.payswapAdapterRpc && (
        <PayswapAdapterInstaller
          withBuilder
          rpc={platform.payswapAdapterRpc}
          format={(id) => intl.formatMessage({ id })}
          accounts={connectedAccounts}
          onChanged={async () => {
            setAccountEntry(null);
            setNotice(null);
            await refreshList();
          }}
          onConnectAccount={(entry, account) => {
            setNotice(null);
            setAccountEntry({ entry, account });
          }}
        />
      )}
      {accountEntry && (
        <PayswapAdapterAccountForm
          key={accountEntry.entry.sequence + "/" + (accountEntry.account?.connectionId ?? "new")}
          entry={accountEntry.entry}
          sources={rows ?? []}
          account={accountEntry.account}
          rpc={rpc}
          format={(id) => intl.formatMessage({ id })}
          onResult={(notice, connected) => void handleAdapterAccountResult(notice, connected)}
          onCancel={() => setAccountEntry(null)}
        />
      )}

      <div className="space-y-2">
        <Button type="button" variant="outline" aria-expanded={showEarlier}
          data-testid="payswap-earlier-requests" onClick={() => setShowEarlier((open) => !open)}>
          {intl.formatMessage({ id: showEarlier ? "payswap.connections.earlierHide" : "payswap.connections.earlier" })}
        </Button>
        {showEarlier && (
          <>
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "payswap.connections.earlierHelp" })}
            </p>
            <PayswapCustomerActionHost view="history" />
          </>
        )}
      </div>

      <SettingsGroupCard>
        <div className="border-b border-border px-4 py-3 text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "payswap.connections.connect" })}
        </div>
        <div className="space-y-1">
          <SettingsRow
            label={intl.formatMessage({ id: "payswap.connections.providerLabel" })}
            control={
              <select
                data-testid="payswap-connect-provider"
                aria-label={intl.formatMessage({ id: "payswap.connections.providerLabel" })}
                className="h-9 min-w-0 flex-1 rounded-md border border-border bg-panel px-3 text-ui-sm text-foreground"
                value={providerId}
                onChange={(event) => setProviderId(event.target.value)}
              >
                {PAYSWAP_CONNECT_PROVIDERS.map((provider) => (
                  <option key={provider.providerId} value={provider.providerId}>
                    {intl.formatMessage({ id: provider.labelKey })}
                  </option>
                ))}
              </select>
            }
          />
          <SettingsRow
            label={intl.formatMessage({ id: "payswap.connections.secretLabel" })}
            description={intl.formatMessage({ id: "payswap.connections.secretHint" })}
            controlLayout="wide"
            control={
              <Input
                id="payswap-connect-secret"
                disabled={setupIssue !== null}
                data-testid="payswap-connect-secret"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={intl.formatMessage({ id: "payswap.connections.secretPlaceholder" })}
                value={operatorSecret}
                onChange={(event) => setOperatorSecret(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleConnect();
                }}
              />
            }
          />
          {clientCredentials && (
            <>
              <SettingsRow
                label={intl.formatMessage({ id: "payswap.connections.clientIdLabel" })}
                controlLayout="wide"
                control={
                  <Input
                    id="payswap-connect-client-id"
                    data-testid="payswap-connect-client-id"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={intl.formatMessage({ id: "payswap.connections.clientIdPlaceholder" })}
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                  />
                }
              />
              <SettingsRow
                label={intl.formatMessage({ id: "payswap.connections.modeLabel" })}
                description={intl.formatMessage({ id: "payswap.connections.modeHint" })}
                control={
                  <select
                    data-testid="payswap-connect-mode"
                    aria-label={intl.formatMessage({ id: "payswap.connections.modeLabel" })}
                    className="h-9 min-w-0 flex-1 rounded-md border border-border bg-panel px-3 text-ui-sm text-foreground"
                    value={mode}
                    onChange={(event) => setMode(event.target.value === "live" ? "live" : "test")}
                  >
                    <option value="test">
                      {intl.formatMessage({ id: "payswap.connections.modeTest" })}
                    </option>
                    <option value="live">
                      {intl.formatMessage({ id: "payswap.connections.modeLive" })}
                    </option>
                  </select>
                }
              />
            </>
          )}
          <SettingsRow
            label={intl.formatMessage({ id: "payswap.connections.displayNameLabel" })}
            controlLayout="wide"
            control={
              <Input
                id="payswap-connect-display-name"
                data-testid="payswap-connect-display-name"
                type="text"
                maxLength={120}
                placeholder={intl.formatMessage({ id: "payswap.connections.displayNamePlaceholder" })}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            }
          />
          <div className="flex items-center justify-end gap-2 px-4 py-3">
            <Button
              type="button"
              data-testid="payswap-connect-submit"
              disabled={
                connecting || setupIssue !== null ||
                operatorSecret.trim().length === 0 ||
                (clientCredentials && clientId.trim().length === 0)
              }
              onClick={() => void handleConnect()}
            >
              {intl.formatMessage({
                id: connecting ? "payswap.connections.connecting" : "payswap.connections.connect",
              })}
            </Button>
          </div>
        </div>
      </SettingsGroupCard>

      {notice !== null && (
        <div
          data-testid="payswap-connection-notice"
          data-notice-key={notice.i18nKey}
          data-notice-code={notice.code ?? ""}
          data-notice-tone={notice.tone}
          role="status"
          aria-live="polite"
          className={`rounded-lg border px-4 py-3 text-ui-sm ${NOTICE_TONE_CLASS[notice.tone]}`}
        >
          <span>{intl.formatMessage({ id: notice.i18nKey })}</span>
          {notice.detail !== undefined && (
            <span data-testid="payswap-connection-notice-detail" className="ml-2 font-mono text-ui-sm">
              {notice.detail}
            </span>
          )}
        </div>
      )}

      <SettingsGroupCard>
        <div className="border-b border-border px-4 py-3 text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "payswap.connections.listTitle" })}
        </div>
        <div data-testid="payswap-connection-list" className="px-4 py-3">
          {rows === null ? (
            <div data-testid="payswap-connection-list-loading" className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "payswap.connections.listLoading" })}
            </div>
          ) : rows.length === 0 ? (
            <div data-testid="payswap-connection-list-empty" className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "payswap.connections.listEmpty" })}
            </div>
          ) : (
            <table className="w-full text-ui-sm">
              <thead>
                <tr className="text-left text-foreground-subtle">
                  <th className="py-1.5 pr-3 font-medium">
                    {intl.formatMessage({ id: "payswap.connections.columnName" })}
                  </th>
                  <th className="py-1.5 pr-3 font-medium">
                    {intl.formatMessage({ id: "payswap.connections.columnProvider" })}
                  </th>
                  <th className="py-1.5 pr-3 font-medium">
                    {intl.formatMessage({ id: "payswap.connections.columnMode" })}
                  </th>
                  <th className="py-1.5 pr-3 font-medium">
                    {intl.formatMessage({ id: "payswap.connections.columnStatus" })}
                  </th>
                  <th className="py-1.5 text-right font-medium">
                    {intl.formatMessage({ id: "payswap.connections.columnActions" })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const inactive = row.status === "connected" && row.adapterOperations?.length === 0;
                  const statusTone = inactive ? "muted" : payswapConnectionStatusTone(row.status);
                  const rowBusy = busyConnectionId === row.connectionId;
                  return (
                    <tr
                      key={row.connectionId}
                      data-testid="payswap-connection-row"
                      data-connection-id={row.connectionId}
                      data-connection-status={row.status}
                    >
                      <td className="py-1.5 pr-3 text-foreground">
                        <span data-testid="payswap-connection-name">{row.displayName}</span>
                      </td>
                      <td className="py-1.5 pr-3 text-foreground-subtle">{row.providerId}</td>
                      <td className="py-1.5 pr-3">
                        <span
                          data-testid="payswap-connection-mode"
                          data-mode={row.mode}
                          className="rounded-md bg-surface px-2 py-0.5 text-ui-sm text-foreground-subtle"
                        >
                          {intl.formatMessage({ id: payswapConnectionModeI18nKey(row.mode) })}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3">
                        <span
                          data-testid="payswap-connection-status"
                          data-status={row.status}
                          className="inline-flex items-center gap-1.5 text-foreground"
                        >
                          <StatusDot tone={STATUS_TONE_TO_DOT[statusTone]} />
                          {intl.formatMessage({
                            id: inactive ? "payswap.install.inactive" : payswapConnectionStatusI18nKey(row.status),
                          })}
                        </span>
                      </td>
                      <td className="py-1.5 text-right">
                        <span className="inline-flex justify-end gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid="payswap-connection-refresh"
                            disabled={rowBusy || busyConnectionId !== null}
                            onClick={() => void handleRowAction(row.connectionId, "refresh")}
                          >
                            {intl.formatMessage({ id: "payswap.connections.actionRefresh" })}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid="payswap-connection-revoke"
                            disabled={rowBusy || busyConnectionId !== null}
                            onClick={() => void handleRowAction(row.connectionId, "revoke")}
                          >
                            {intl.formatMessage({ id: "payswap.connections.actionRevoke" })}
                          </Button>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
