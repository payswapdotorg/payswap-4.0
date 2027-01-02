/**
 * PaySwap P8 — Settings UI "Alerts" section for a connected smart contract.
 *
 * Plain-language event toggles + optional indexed address filter + recent decoded
 * alert notifications with explorer links. Read-only: no wallet, no signing, no
 * transactions, no model calls. Works cleanly at 390px and 1040px.
 */

import type { ReactElement } from "react";
import { Bell, ExternalLink, ShieldAlert } from "lucide-react";
import type {
  PayswapContractAlertNotification,
  PayswapContractUiEventSummary,
} from "@zcode/shared/payswap";
import { Input } from "@/components/ui/input.js";

export interface ContractAlertToggleState {
  readonly enabled: boolean;
  readonly filterParam: string;
  readonly filterAddress: string;
}

export interface PayswapContractAlertsSectionProps {
  readonly events: readonly PayswapContractUiEventSummary[];
  readonly abiVerified: boolean;
  readonly reviewedUnverifiedAllowed?: boolean;
  readonly alertRules: Readonly<Record<string, ContractAlertToggleState>>;
  readonly onChangeAlertRule: (topic0: string, patch: Partial<ContractAlertToggleState>) => void;
  readonly format: (id: string) => string;
  readonly notifications?: readonly PayswapContractAlertNotification[];
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function isValidOptionalFilterAddress(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || EVM_ADDRESS_RE.test(trimmed);
}

function describeEventPlainLanguage(
  eventName: string,
  t: (key: string) => string,
): string {
  const lower = eventName.toLowerCase();
  if (lower === "transfer") return t("alertEventTransferDesc");
  if (lower === "swap") return t("alertEventSwapDesc");
  if (lower === "approval") return t("alertEventApprovalDesc");
  return t("alertEventGenericDesc");
}

function formatNotificationTime(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function PayswapContractAlertsSection(
  props: PayswapContractAlertsSectionProps,
): ReactElement {
  const t = (key: string) => props.format(`payswap.contract.${key}`);

  const alertsBlocked = !props.abiVerified && !props.reviewedUnverifiedAllowed;
  const enabledCount = Object.values(props.alertRules).filter((r) => r.enabled).length;

  return (
    <div
      data-testid="payswap-contract-alerts-section"
      className="space-y-3 rounded-md border border-border bg-surface/40 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-1.5 text-ui-xs font-medium">
            <Bell className="h-3.5 w-3.5 shrink-0 text-foreground-subtle" />
            <span>{t("alertsTitle")}</span>
            {enabledCount > 0 && (
              <span
                data-testid="payswap-contract-alerts-enabled-count"
                className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
              >
                {enabledCount}
              </span>
            )}
          </div>
          <p className="text-ui-xs text-foreground-subtle">{t("alertsSubtitle")}</p>
        </div>
      </div>

      {alertsBlocked ? (
        <div
          role="note"
          data-testid="payswap-contract-alerts-unverified-notice"
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2.5 text-ui-xs text-amber-800 dark:text-amber-200"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t("alertsUnverifiedBlocked")}</span>
        </div>
      ) : props.events.length === 0 ? (
        <p className="text-ui-xs text-foreground-subtle">{t("alertsNoEvents")}</p>
      ) : (
        <div className="space-y-2">
          {props.events.map((ev) => {
            const state = props.alertRules[ev.topic0] ?? {
              enabled: false,
              filterParam: ev.indexedAddressParams?.[0] ?? "",
              filterAddress: "",
            };
            const addressParams = ev.indexedAddressParams ?? [];
            const addressValid = isValidOptionalFilterAddress(state.filterAddress);

            return (
              <div
                key={ev.topic0}
                data-testid={`payswap-contract-alert-${ev.name}`}
                className="rounded-md border border-border bg-background p-2.5 space-y-2"
              >
                <label className="flex items-start gap-2 text-ui-xs cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    data-testid={`payswap-contract-alert-toggle-${ev.name}`}
                    checked={state.enabled}
                    onChange={(e) =>
                      props.onChangeAlertRule(ev.topic0, { enabled: e.target.checked })
                    }
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium break-words">{ev.name}</div>
                    <div className="text-foreground-subtle break-words">
                      {describeEventPlainLanguage(ev.name, t)}
                    </div>
                  </div>
                </label>

                {state.enabled && addressParams.length > 0 && (
                  <div className="grid gap-2 pl-5 sm:grid-cols-3 text-ui-xs">
                    <label className="space-y-1">
                      <span className="text-foreground-subtle">{t("alertFilterField")}</span>
                      <select
                        data-testid={`payswap-contract-alert-param-${ev.name}`}
                        value={state.filterParam || addressParams[0] || ""}
                        onChange={(e) =>
                          props.onChangeAlertRule(ev.topic0, { filterParam: e.target.value })
                        }
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-ui-xs"
                      >
                        {addressParams.map((param) => (
                          <option key={param} value={param}>
                            {param}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 sm:col-span-2">
                      <span className="text-foreground-subtle">{t("alertFilterAddress")}</span>
                      <Input
                        data-testid={`payswap-contract-alert-address-${ev.name}`}
                        value={state.filterAddress}
                        onChange={(e) =>
                          props.onChangeAlertRule(ev.topic0, { filterAddress: e.target.value })
                        }
                        placeholder="0x… (optional)"
                      />
                      {!addressValid && (
                        <p
                          role="alert"
                          data-testid={`payswap-contract-alert-address-error-${ev.name}`}
                          className="text-destructive"
                        >
                          {t("alertFilterAddressInvalid")}
                        </p>
                      )}
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {props.notifications && props.notifications.length > 0 && (
        <div
          data-testid="payswap-contract-alerts-history"
          className="space-y-1.5 border-t border-border pt-2.5"
        >
          <div className="text-ui-xs font-medium">{t("alertsRecentTitle")}</div>
          <ul className="space-y-1.5">
            {props.notifications.map((n) => (
              <li
                key={n.id}
                data-testid="payswap-contract-alert-item"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-ui-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium break-words">{n.summary}</div>
                  <div className="text-[11px] text-foreground-subtle">
                    #{n.blockNumber} · {formatNotificationTime(n.timestampMs)}
                  </div>
                </div>
                <a
                  href={n.explorerTxUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                >
                  <span>{t("alertViewExplorer")}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-[11px] text-foreground-subtle">{t("alertsSignedNote")}</p>
    </div>
  );
}
