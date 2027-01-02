import { useEffect, useState } from "react";
import { Download, Search, ShieldAlert, ShieldCheck } from "lucide-react";
import type {
  PayswapContractAdapterChainOption,
  PayswapContractAdapterDraftResponse,
  PayswapContractAdapterDraftRpc,
  PayswapContractWriteRuleDraftInput,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  isPlausibleEvmAddress,
  slugifyContractIdentifier,
  validateContractWriteRuleClient,
} from "./contractAdapterCreatorValidation.js";
import {
  isValidOptionalFilterAddress,
  PayswapContractAlertsSection,
  type ContractAlertToggleState,
} from "./PayswapContractAlertsSection.js";
import { PayswapPrivyWalletSection } from "./PayswapPrivyWalletSection.js";
import { PayswapNetworkManagerSection } from "./PayswapNetworkManagerSection.js";
import { PayswapProtocolBundleCreator } from "./PayswapProtocolBundleCreator.js";

type InspectedState = Extract<PayswapContractAdapterDraftResponse, { kind: "inspected" }>;

interface WriteRuleUiState {
  enabled: boolean;
  maxAmountBaseUnits: string;
  dailyMaxAmountBaseUnits: string;
  allowedTokensCsv: string;
  maxSlippageBps: string;
  recipientMustBeOwnAddress: boolean;
}

function downloadJsonFile(filename: string, contents: string) {
  const blob = new Blob([contents], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function PayswapContractAdapterCreator({
  rpc,
  format,
  defaultOpen = false,
}: {
  rpc: PayswapContractAdapterDraftRpc;
  format: (id: string) => string;
  defaultOpen?: boolean;
}) {
  const [enabled, setEnabled] = useState(false);
  const [chains, setChains] = useState<readonly PayswapContractAdapterChainOption[]>([]);
  const [open, setOpen] = useState(defaultOpen);
  const [chainId, setChainId] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ code: string; message: string } | null>(null);
  const [inspected, setInspected] = useState<InspectedState | null>(null);
  const [writeRules, setWriteRules] = useState<Record<string, WriteRuleUiState>>({});
  const [alertRules, setAlertRules] = useState<Record<string, ContractAlertToggleState>>({});
  const [publisher, setPublisher] = useState("community");
  const [providerId, setProviderId] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [ownAddress, setOwnAddress] = useState("");
  const [exportNotice, setExportNotice] = useState<{
    filename: string;
    bindingDigest: string;
    enabledWriteCount: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void rpc({ kind: "status" })
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "status" && res.enabled) {
          setEnabled(true);
          setChains(res.chains);
          if (res.chains.length > 0) {
            setChainId(res.chains[0]!.id);
          }
        } else {
          setEnabled(false);
        }
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  if (!enabled) {
    return null;
  }

  const t = (key: string) => format("payswap.contract." + key);
  const selectedChain = chains.find((c) => c.id === chainId) ?? chains[0];

  function buildEnabledWriteInputs(): PayswapContractWriteRuleDraftInput[] {
    if (!inspected) return [];
    const out: PayswapContractWriteRuleDraftInput[] = [];
    for (const cand of inspected.writeCandidates) {
      const state = writeRules[cand.selector];
      if (!state?.enabled) continue;
      const tokens = state.allowedTokensCsv
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const slippage =
        cand.slippageRelevant && state.maxSlippageBps.trim().length > 0
          ? Number(state.maxSlippageBps.trim())
          : undefined;
      out.push({
        selector: cand.selector,
        functionName: cand.name,
        maxAmountBaseUnits: state.maxAmountBaseUnits.trim(),
        dailyMaxAmountBaseUnits: state.dailyMaxAmountBaseUnits.trim(),
        allowedTokens: tokens,
        ...(slippage !== undefined ? { maxSlippageBps: slippage } : {}),
        ...(state.recipientMustBeOwnAddress ? { recipientMustBeOwnAddress: true } : {}),
      });
    }
    return out;
  }

  const clientValidationErrors = buildEnabledWriteInputs()
    .map((rule) => validateContractWriteRuleClient(rule, ownAddress))
    .filter((err): err is NonNullable<typeof err> => err !== null);

  async function handleInspect() {
    setRefusal(null);
    setExportNotice(null);
    const trimmed = address.trim();
    if (!isPlausibleEvmAddress(trimmed)) {
      setRefusal({
        code: "invalid_contract_address",
        message: t("invalidAddress"),
      });
      return;
    }
    setBusy(true);
    try {
      const res = await rpc({
        kind: "inspect",
        chainId: selectedChain?.id ?? "eip155:84532",
        contractAddress: trimmed,
      });
      if (res.kind === "refused") {
        setInspected(null);
        setRefusal({ code: res.code, message: res.message });
        return;
      }
      if (res.kind === "inspected") {
        setInspected(res);
        const defaultToken = selectedChain?.defaultTokenCaip19 ?? "";
        const initialRules: Record<string, WriteRuleUiState> = {};
        for (const cand of res.writeCandidates) {
          initialRules[cand.selector] = {
            enabled: false,
            maxAmountBaseUnits: "50000000",
            dailyMaxAmountBaseUnits: "200000000",
            allowedTokensCsv: defaultToken,
            maxSlippageBps: cand.slippageRelevant ? "50" : "",
            recipientMustBeOwnAddress: false,
          };
        }
        setWriteRules(initialRules);
        const initialAlerts: Record<string, ContractAlertToggleState> = {};
        for (const ev of res.events) {
          initialAlerts[ev.topic0] = {
            enabled: false,
            filterParam: ev.indexedAddressParams?.[0] ?? "",
            filterAddress: "",
          };
        }
        setAlertRules(initialAlerts);
        const slug = slugifyContractIdentifier(res.contractName, res.contractAddress);
        setProviderId(`community.${slug}`);
      }
    } catch {
      setRefusal({ code: "unavailable", message: t("unavailable") });
    } finally {
      setBusy(false);
    }
  }

  async function handleExport() {
    if (!inspected) return;
    setRefusal(null);
    setExportNotice(null);
    if (clientValidationErrors.length > 0) {
      const first = clientValidationErrors[0]!;
      setRefusal({ code: first.code, message: first.message });
      return;
    }
    setBusy(true);
    try {
      const res = await rpc({
        kind: "exportDraft",
        chainId: inspected.chainId,
        contractAddress: inspected.contractAddress,
        providerId: providerId.trim(),
        publisher: publisher.trim(),
        version: version.trim(),
        ...(inspected.contractName ? { label: inspected.contractName } : {}),
        ...(ownAddress.trim().length > 0 ? { ownAddress: ownAddress.trim() } : {}),
        enabledWrites: buildEnabledWriteInputs(),
        alertEventTopics: Object.entries(alertRules)
          .filter(([, rule]) => rule.enabled)
          .map(([topic0]) => topic0),
      });
      if (res.kind === "refused") {
        setRefusal({ code: res.code, message: res.message });
        return;
      }
      if (res.kind === "exported") {
        downloadJsonFile(res.filename, res.draftJson);
        setExportNotice({
          filename: res.filename,
          bindingDigest: res.bindingDigest,
          enabledWriteCount: res.enabledWriteCount,
        });
      }
    } catch {
      setRefusal({ code: "unavailable", message: t("unavailable") });
    } finally {
      setBusy(false);
    }
  }

  function updateAlertRule(topic0: string, patch: Partial<ContractAlertToggleState>) {
    setAlertRules((prev) => {
      const cur = prev[topic0] ?? { enabled: false, filterParam: "", filterAddress: "" };
      return { ...prev, [topic0]: { ...cur, ...patch } };
    });
  }

  const alertValidationInvalid = Object.values(alertRules).some(
    (r) => r.enabled && !isValidOptionalFilterAddress(r.filterAddress),
  );

  function updateRule(selector: string, patch: Partial<WriteRuleUiState>) {
    setWriteRules((prev) => {
      const cur = prev[selector];
      if (!cur) return prev;
      return { ...prev, [selector]: { ...cur, ...patch } };
    });
  }

  return (
    <div
      data-testid="payswap-contract-adapter-creator"
      className="space-y-3 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="text-ui-sm font-medium">{t("title")}</div>
          <p className="text-ui-xs text-foreground-subtle">{t("subtitle")}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="payswap-contract-toggle"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t("close") : t("open")}
        </Button>
      </div>

      {open && (
        <div className="space-y-4 border-t border-border pt-3">
          <p className="text-ui-xs text-foreground-subtle">{t("unsignedNote")}</p>

          <PayswapPrivyWalletSection rpc={rpc} format={format} />

          <PayswapProtocolBundleCreator rpc={rpc} chains={chains} />

          <PayswapNetworkManagerSection
            rpc={rpc}
            onNetworksChanged={() => {
              void rpc({ kind: "status" }).then((res) => {
                if (res.kind === "status" && res.enabled) {
                  setChains(res.chains);
                }
              });
            }}
          />

          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-ui-xs">
              <span className="font-medium">{t("chain")}</span>
              <select
                data-testid="payswap-contract-chain"
                value={chainId}
                disabled={busy}
                onChange={(e) => {
                  setChainId(e.target.value);
                  setInspected(null);
                  setExportNotice(null);
                  setRefusal(null);
                }}
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-ui-sm"
              >
                {chains.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-ui-xs sm:col-span-2">
              <span className="font-medium">{t("address")}</span>
              <div className="flex gap-2">
                <Input
                  data-testid="payswap-contract-address"
                  value={address}
                  disabled={busy}
                  onChange={(e) => {
                    setAddress(e.target.value);
                    setInspected(null);
                    setExportNotice(null);
                    setRefusal(null);
                  }}
                  placeholder="0x036CbD53842c5426634e7929541eC2318f3dCF7e"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  data-testid="payswap-contract-inspect"
                  onClick={() => void handleInspect()}
                >
                  <Search className="mr-1 h-3.5 w-3.5" />
                  {t("inspect")}
                </Button>
              </div>
            </label>
          </div>

          {refusal && (
            <div
              role="alert"
              data-testid="payswap-contract-refusal"
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-ui-xs text-destructive"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <div className="font-medium">{refusal.code}</div>
                <div>{refusal.message}</div>
              </div>
            </div>
          )}

          {inspected && (
            <div data-testid="payswap-contract-inspected" className="space-y-4">
              <div className="rounded-md border border-border bg-muted/30 p-3 text-ui-xs space-y-1">
                <div className="flex items-center gap-1.5 font-medium">
                  <ShieldCheck className="h-4 w-4 text-emerald-600" />
                  <span>{inspected.contractName ?? inspected.contractAddress}</span>
                </div>
                <div data-testid="payswap-contract-verification">
                  {t("verifiedStatus")}: {inspected.abiVerified ? t("verifiedYes") : t("verifiedNo")} ({inspected.abiSource})
                </div>
                <div data-testid="payswap-contract-proxy">
                  {t("proxyStatus")}: {inspected.proxyKind}
                  {inspected.implementationAddress
                    ? ` → ${inspected.implementationAddress}`
                    : ""}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="space-y-1 text-ui-xs">
                  <span className="font-medium">{t("providerId")}</span>
                  <Input
                    data-testid="payswap-contract-provider-id"
                    value={providerId}
                    onChange={(e) => setProviderId(e.target.value)}
                  />
                </label>
                <label className="space-y-1 text-ui-xs">
                  <span className="font-medium">{t("publisher")}</span>
                  <Input
                    data-testid="payswap-contract-publisher"
                    value={publisher}
                    onChange={(e) => setPublisher(e.target.value)}
                  />
                </label>
                <label className="space-y-1 text-ui-xs">
                  <span className="font-medium">{t("version")}</span>
                  <Input
                    data-testid="payswap-contract-version"
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                  />
                </label>
              </div>

              <label className="block space-y-1 text-ui-xs">
                <span className="font-medium">{t("ownAddress")}</span>
                <Input
                  data-testid="payswap-contract-own-address"
                  value={ownAddress}
                  onChange={(e) => setOwnAddress(e.target.value)}
                  placeholder="0x... (required if recipient must equal own address)"
                />
              </label>

              <div className="space-y-1.5" data-testid="payswap-contract-reads">
                <div className="text-ui-xs font-medium">
                  {t("readFunctions")} ({inspected.readFunctions.length}) — {t("readsEnabledNote")}
                </div>
                <div className="max-h-32 overflow-auto rounded-md border border-border p-2 text-ui-xs font-mono space-y-0.5">
                  {inspected.readFunctions.map((fn) => (
                    <div key={fn.selector}>
                      {fn.signature} <span className="text-foreground-subtle">[{fn.selector}]</span>{fn.staticCallOnly && <span className="ml-1.5 rounded bg-sky-500/15 px-1 py-0.5 text-[10px] text-sky-700">static eth_call</span>}
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5" data-testid="payswap-contract-events">
                <div className="text-ui-xs font-medium">
                  {t("events")} ({inspected.events.length})
                </div>
                <div className="max-h-24 overflow-auto rounded-md border border-border p-2 text-ui-xs font-mono space-y-0.5">
                  {inspected.events.length === 0 ? (
                    <span className="text-foreground-subtle">—</span>
                  ) : (
                    inspected.events.map((ev) => <div key={ev.topic0}>{ev.signature}</div>)
                  )}
                </div>
              </div>

              <div className="space-y-2" data-testid="payswap-contract-writes">
                <PayswapContractAlertsSection
                  events={inspected.events}
                  abiVerified={inspected.abiVerified}
                  alertRules={alertRules}
                  onChangeAlertRule={updateAlertRule}
                  format={format}
                />

                <div className="text-ui-xs font-medium">
                  {t("writeFunctions")} ({inspected.writeCandidates.length}) — {t("writesOffNote")}
                </div>
                <div className="space-y-2">
                  {inspected.writeCandidates.map((cand) => {
                    const rule = writeRules[cand.selector];
                    const checked = rule?.enabled ?? false;
                    const err = checked && rule
                      ? validateContractWriteRuleClient(
                          {
                            selector: cand.selector,
                            functionName: cand.name,
                            maxAmountBaseUnits: rule.maxAmountBaseUnits,
                            dailyMaxAmountBaseUnits: rule.dailyMaxAmountBaseUnits,
                            allowedTokens: rule.allowedTokensCsv
                              .split(",")
                              .map((s) => s.trim())
                              .filter(Boolean),
                            ...(cand.slippageRelevant && rule.maxSlippageBps.trim()
                              ? { maxSlippageBps: Number(rule.maxSlippageBps.trim()) }
                              : {}),
                            ...(rule.recipientMustBeOwnAddress
                              ? { recipientMustBeOwnAddress: true }
                              : {}),
                          },
                          ownAddress,
                        )
                      : null;

                    return (
                      <div
                        key={cand.selector}
                        data-testid={`payswap-contract-write-${cand.name}`}
                        className="rounded-md border border-border p-2.5 space-y-2"
                      >
                        <label className="flex items-center gap-2 text-ui-xs cursor-pointer">
                          <input
                            type="checkbox"
                            data-testid={`payswap-contract-write-toggle-${cand.name}`}
                            checked={checked}
                            onChange={(e) => updateRule(cand.selector, { enabled: e.target.checked })}
                          />
                          <span className="font-mono font-medium">{cand.signature}</span>
                          <span className="text-foreground-subtle">[{cand.selector}]</span>
                          {cand.riskFlags.length > 0 && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700">
                              {cand.riskFlags.join(", ")}
                            </span>
                          )}
                        </label>

                        {checked && rule && (
                          <div className="grid gap-2 pl-5 sm:grid-cols-2 text-ui-xs">
                            <label className="space-y-1">
                              <span>{t("maxPerCall")}</span>
                              <Input
                                data-testid={`payswap-contract-max-call-${cand.name}`}
                                value={rule.maxAmountBaseUnits}
                                onChange={(e) =>
                                  updateRule(cand.selector, { maxAmountBaseUnits: e.target.value })
                                }
                              />
                            </label>
                            <label className="space-y-1">
                              <span>{t("maxPerDay")}</span>
                              <Input
                                data-testid={`payswap-contract-max-day-${cand.name}`}
                                value={rule.dailyMaxAmountBaseUnits}
                                onChange={(e) =>
                                  updateRule(cand.selector, {
                                    dailyMaxAmountBaseUnits: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="space-y-1 sm:col-span-2">
                              <span>{t("tokenAllowlist")}</span>
                              <Input
                                data-testid={`payswap-contract-tokens-${cand.name}`}
                                value={rule.allowedTokensCsv}
                                onChange={(e) =>
                                  updateRule(cand.selector, { allowedTokensCsv: e.target.value })
                                }
                              />
                            </label>
                            {cand.slippageRelevant && (
                              <label className="space-y-1">
                                <span>{t("maxSlippageBps")}</span>
                                <Input
                                  data-testid={`payswap-contract-slippage-${cand.name}`}
                                  value={rule.maxSlippageBps}
                                  onChange={(e) =>
                                    updateRule(cand.selector, { maxSlippageBps: e.target.value })
                                  }
                                />
                              </label>
                            )}
                            {(cand.recipientParam || rule.recipientMustBeOwnAddress) && (
                            <label className="flex items-center gap-2 sm:col-span-2 cursor-pointer">
                              <input
                                type="checkbox"
                                data-testid={`payswap-contract-recipient-own-${cand.name}`}
                                checked={rule.recipientMustBeOwnAddress}
                                onChange={(e) =>
                                  updateRule(cand.selector, {
                                    recipientMustBeOwnAddress: e.target.checked,
                                  })
                                }
                              />
                              <span>{t("recipientOwnOnly")}</span>
                            </label>)}
                            {err && (
                              <p
                                role="alert"
                                data-testid={`payswap-contract-write-error-${cand.name}`}
                                className="sm:col-span-2 text-destructive"
                              >
                                {err.message}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || clientValidationErrors.length > 0 || alertValidationInvalid}
                  data-testid="payswap-contract-export"
                  onClick={() => void handleExport()}
                >
                  <Download className="mr-1 h-3.5 w-3.5" />
                  {t("exportDraft")}
                </Button>
                <span className="text-ui-xs text-foreground-subtle">{t("noAutoInstall")}</span>
              </div>

              {exportNotice && (
                <div
                  data-testid="payswap-contract-exported"
                  className="rounded-md border border-emerald-500/40 bg-emerald-500/5 p-2.5 text-ui-xs space-y-0.5"
                >
                  <div className="font-medium">
                    {t("exportedTitle")}: {exportNotice.filename}
                  </div>
                  <div className="font-mono text-[11px] break-all">
                    {exportNotice.bindingDigest}
                  </div>
                  <div className="text-foreground-subtle">{t("exportedHint")}</div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
