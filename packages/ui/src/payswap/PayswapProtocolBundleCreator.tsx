import { useState } from "react";
import { Download, Plus, Search, Trash2 } from "lucide-react";
import type {
  PayswapContractAdapterChainOption,
  PayswapContractAdapterDraftResponse,
  PayswapContractAdapterDraftRpc,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

type Inspected = Extract<PayswapContractAdapterDraftResponse, { kind: "inspected" }>;

const ROLES = [
  "target",
  "factory",
  "router",
  "quoter",
  "approval_manager",
  "token",
  "position_manager",
  "multicall",
  "child_pool",
] as const;

interface NetworkAddressRow {
  network: string;
  address: string;
}

interface ContractRow {
  key: string;
  contractId: string;
  label: string;
  role: string;
  discoveryMode: "fixed" | "discovered";
  address: string;
  extraNetworks: NetworkAddressRow[];
  inspected?: Inspected;
  inspectError?: string;
}

interface WriteRuleRow {
  key: string;
  contractId: string;
  selector: string;
  functionName: string;
  maxAmountBaseUnits: string;
  dailyMaxAmountBaseUnits: string;
  allowedTokensCsv: string;
  maxSlippageBps: string;
  maxDeadlineSeconds: string;
}

interface ChildRuleRow {
  key: string;
  childContractId: string;
  factoryContractId: string;
  lookupFunction: string;
  initCodeHash: string;
  expectedCodeHash: string;
  allowedChildSelectorsCsv: string;
}

interface ActionStepRow {
  key: string;
  stepId: string;
  contractId: string;
  functionName: string;
  selector: string;
  kind: "read" | "write";
  description: string;
}

interface ActionRow {
  key: string;
  actionId: string;
  label: string;
  description: string;
  maxActionAmountBaseUnits: string;
  steps: ActionStepRow[];
}

let seq = 0;
function nextKey(): string {
  seq += 1;
  return "k" + seq;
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

function emptyContract(): ContractRow {
  return {
    key: nextKey(),
    contractId: "",
    label: "",
    role: "target",
    discoveryMode: "fixed",
    address: "",
    extraNetworks: [],
  };
}

export function PayswapProtocolBundleCreator({
  rpc,
  chains,
}: {
  rpc: PayswapContractAdapterDraftRpc;
  chains: readonly PayswapContractAdapterChainOption[];
}) {
  const [open, setOpen] = useState(false);
  const [chainId, setChainId] = useState(chains[0]?.id ?? "eip155:84532");
  const [protocolId, setProtocolId] = useState("");
  const [protocolName, setProtocolName] = useState("");
  const [protocolVersionLabel, setProtocolVersionLabel] = useState("v1");
  const [publisher, setPublisher] = useState("community");
  const [providerId, setProviderId] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [ownAddress, setOwnAddress] = useState("");
  const [protocolDaily, setProtocolDaily] = useState("");
  const [contracts, setContracts] = useState<ContractRow[]>([emptyContract()]);
  const [writeRules, setWriteRules] = useState<WriteRuleRow[]>([]);
  const [childRules, setChildRules] = useState<ChildRuleRow[]>([]);
  const [actions, setActions] = useState<ActionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ code: string; message: string } | null>(null);
  const [notice, setNotice] = useState<{ filename: string; bindingDigest: string; manifestDigest?: string; contractCount?: number } | null>(null);

  function patchContract(key: string, patch: Partial<ContractRow>) {
    setContracts((prev) => prev.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }

  async function inspectRow(row: ContractRow) {
    setRefusal(null);
    setBusy(true);
    try {
      const res = await rpc({
        kind: "protocolInspectContract",
        chainId,
        contractAddress: row.address.trim(),
      });
      if (res.kind === "refused") {
        patchContract(row.key, { inspectError: res.code + ": " + res.message, inspected: undefined });
        return;
      }
      if (res.kind === "inspected") {
        patchContract(row.key, {
          inspected: res,
          inspectError: undefined,
          label: row.label || res.contractName || row.contractId,
          address: res.contractAddress,
        });
      }
    } catch {
      patchContract(row.key, { inspectError: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  async function exportBundle() {
    setRefusal(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await rpc({
        kind: "protocolExportDraft",
        chainId,
        providerId: providerId.trim(),
        publisher: publisher.trim(),
        version: version.trim(),
        protocolId: protocolId.trim(),
        protocolName: protocolName.trim(),
        protocolVersionLabel: protocolVersionLabel.trim(),
        ...(ownAddress.trim() ? { ownAddress: ownAddress.trim() } : {}),
        contracts: contracts.map((c) => ({
          contractId: c.contractId.trim(),
          ...(c.label.trim() ? { label: c.label.trim() } : {}),
          role: c.role,
          discoveryMode: c.discoveryMode,
          ...(c.discoveryMode === "fixed" ? { address: c.address.trim() } : {}),
          ...(c.extraNetworks.length > 0
            ? {
                addressesByNetwork: Object.fromEntries(
                  c.extraNetworks
                    .filter((n) => n.network.trim() && n.address.trim())
                    .map((n) => [n.network.trim(), n.address.trim()]),
                ),
              }
            : {}),
        })),
        childRules: childRules.map((r) => ({
          childContractId: r.childContractId.trim(),
          factoryContractId: r.factoryContractId.trim(),
          lookupFunction: r.lookupFunction.trim(),
          initCodeHash: r.initCodeHash.trim(),
          expectedCodeHash: r.expectedCodeHash.trim(),
          allowedChildSelectors: r.allowedChildSelectorsCsv.split(",").map((s) => s.trim()).filter(Boolean),
          allowDirectWrite: false,
        })),
        actions: actions.map((a) => ({
          actionId: a.actionId.trim(),
          label: a.label.trim(),
          description: a.description.trim(),
          ...(a.maxActionAmountBaseUnits.trim() ? { maxActionAmountBaseUnits: a.maxActionAmountBaseUnits.trim() } : {}),
          steps: a.steps.map((s) => ({
            stepId: s.stepId.trim(),
            contractId: s.contractId.trim(),
            functionName: s.functionName.trim(),
            selector: s.selector.trim(),
            kind: s.kind,
            description: s.description.trim() || s.functionName.trim(),
          })),
        })),
        writeRules: writeRules.map((r) => ({
          contractId: r.contractId.trim(),
          selector: r.selector.trim(),
          functionName: r.functionName.trim(),
          maxAmountBaseUnits: r.maxAmountBaseUnits.trim(),
          dailyMaxAmountBaseUnits: r.dailyMaxAmountBaseUnits.trim(),
          allowedTokens: r.allowedTokensCsv.split(",").map((s) => s.trim()).filter(Boolean),
          ...(r.maxSlippageBps.trim() ? { maxSlippageBps: Number(r.maxSlippageBps) } : {}),
          ...(r.maxDeadlineSeconds.trim() ? { maxDeadlineSeconds: Number(r.maxDeadlineSeconds) } : {}),
        })),
        ...(protocolDaily.trim() ? { protocolDailyMaxAmountBaseUnits: protocolDaily.trim() } : {}),
      });
      if (res.kind === "refused") {
        setRefusal({ code: res.code, message: res.message });
        return;
      }
      if (res.kind === "exported") {
        downloadJsonFile(res.filename, res.draftJson);
        setNotice({
          filename: res.filename,
          bindingDigest: res.bindingDigest,
          manifestDigest: res.manifestDigest,
          contractCount: res.contractCount,
        });
      }
    } catch {
      setRefusal({ code: "unavailable", message: "Protocol bundle export failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="payswap-protocol-bundle-creator" className="space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-ui-sm font-medium">Protocol bundle (1–16 contracts)</div>
          <p className="text-ui-xs text-foreground-subtle">
            Author a multi-contract protocol manifest. The draft stays unsigned and goes through the same reviewer signing path. Single-contract authoring above is unchanged.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" data-testid="payswap-protocol-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? "Close protocol bundle" : "Open protocol bundle"}
        </Button>
      </div>
      {open && (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="space-y-1 text-ui-xs">
              <span>Primary network</span>
              <select className="w-full rounded border border-border bg-background px-2 py-1" data-testid="payswap-protocol-chain" value={chainId} onChange={(e) => setChainId(e.target.value)}>
                {chains.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Protocol ID</span>
              <Input data-testid="payswap-protocol-id" value={protocolId} onChange={(e) => setProtocolId(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Protocol name</span>
              <Input data-testid="payswap-protocol-name" value={protocolName} onChange={(e) => setProtocolName(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Protocol version label</span>
              <Input value={protocolVersionLabel} onChange={(e) => setProtocolVersionLabel(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Publisher</span>
              <Input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Provider ID</span>
              <Input data-testid="payswap-protocol-provider" value={providerId} onChange={(e) => setProviderId(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Version</span>
              <Input value={version} onChange={(e) => setVersion(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Own address (optional)</span>
              <Input value={ownAddress} onChange={(e) => setOwnAddress(e.target.value)} />
            </label>
            <label className="space-y-1 text-ui-xs">
              <span>Per-protocol daily limit (base units)</span>
              <Input data-testid="payswap-protocol-daily" value={protocolDaily} onChange={(e) => setProtocolDaily(e.target.value)} />
            </label>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-ui-xs font-medium">Contracts and roles ({contracts.length}/16)</div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="payswap-protocol-add-contract"
                disabled={contracts.length >= 16}
                onClick={() => setContracts((prev) => (prev.length >= 16 ? prev : [...prev, emptyContract()]))}
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add contract
              </Button>
            </div>
            {contracts.map((row, index) => (
              <div key={row.key} data-testid={"payswap-protocol-contract-" + index} className="space-y-2 rounded border border-border p-2">
                <div className="grid gap-2 sm:grid-cols-4">
                  <Input placeholder="contract id" value={row.contractId} onChange={(e) => patchContract(row.key, { contractId: e.target.value })} />
                  <Input placeholder="label" value={row.label} onChange={(e) => patchContract(row.key, { label: e.target.value })} />
                  <select className="rounded border border-border bg-background px-2 py-1 text-ui-xs" value={row.role} onChange={(e) => patchContract(row.key, { role: e.target.value })}>
                    {ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
                  </select>
                  <select className="rounded border border-border bg-background px-2 py-1 text-ui-xs" value={row.discoveryMode} onChange={(e) => patchContract(row.key, { discoveryMode: e.target.value as "fixed" | "discovered" })}>
                    <option value="fixed">fixed</option>
                    <option value="discovered">discovered child</option>
                  </select>
                </div>
                {row.discoveryMode === "fixed" && (
                  <div className="flex flex-wrap gap-2">
                    <Input className="min-w-[18rem] flex-1" placeholder="address on primary network" value={row.address} onChange={(e) => patchContract(row.key, { address: e.target.value })} />
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void inspectRow(row)}>
                      <Search className="mr-1 h-3.5 w-3.5" />
                      Inspect
                    </Button>
                  </div>
                )}
                {row.inspected && (
                  <p className="text-ui-xs text-foreground-subtle">
                    Verified {row.inspected.abiVerified ? "yes" : "no"} · writes: {row.inspected.writeCandidates.map((w) => w.name + " " + w.selector).join(", ") || "none"}
                  </p>
                )}
                {row.inspectError && <p role="alert" className="text-ui-xs text-destructive">{row.inspectError}</p>}
                {row.discoveryMode === "fixed" && (
                  <div className="space-y-1">
                    <div className="text-ui-xs">Other testnet addresses</div>
                    {row.extraNetworks.map((net, ni) => (
                      <div key={ni} className="flex gap-2">
                        <Input placeholder="eip155:…" value={net.network} onChange={(e) => {
                          const extraNetworks = row.extraNetworks.map((n, i) => i === ni ? { ...n, network: e.target.value } : n);
                          patchContract(row.key, { extraNetworks });
                        }} />
                        <Input placeholder="address" value={net.address} onChange={(e) => {
                          const extraNetworks = row.extraNetworks.map((n, i) => i === ni ? { ...n, address: e.target.value } : n);
                          patchContract(row.key, { extraNetworks });
                        }} />
                        <Button type="button" size="sm" variant="ghost" onClick={() => patchContract(row.key, { extraNetworks: row.extraNetworks.filter((_, i) => i !== ni) })}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                    <Button type="button" size="sm" variant="outline" onClick={() => patchContract(row.key, { extraNetworks: [...row.extraNetworks, { network: "", address: "" }] })}>
                      Add network address
                    </Button>
                  </div>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid={"payswap-protocol-remove-contract-" + index}
                  disabled={contracts.length <= 1}
                  onClick={() => setContracts((prev) => prev.filter((c) => c.key !== row.key))}
                >
                  <Trash2 className="mr-1 h-3.5 w-3.5" />
                  Remove contract
                </Button>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-ui-xs font-medium">Contract-keyed write rules</div>
              <Button type="button" size="sm" variant="outline" data-testid="payswap-protocol-add-rule" onClick={() => setWriteRules((prev) => [...prev, {
                key: nextKey(), contractId: contracts[0]?.contractId ?? "", selector: "", functionName: "", maxAmountBaseUnits: "", dailyMaxAmountBaseUnits: "", allowedTokensCsv: "", maxSlippageBps: "", maxDeadlineSeconds: "",
              }])}>
                Add write rule
              </Button>
            </div>
            {writeRules.map((rule) => (
              <div key={rule.key} className="grid gap-2 rounded border border-border p-2 sm:grid-cols-3">
                <Input placeholder="contract id" value={rule.contractId} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, contractId: e.target.value } : r))} />
                <Input placeholder="selector" value={rule.selector} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, selector: e.target.value } : r))} />
                <Input placeholder="function name" value={rule.functionName} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, functionName: e.target.value } : r))} />
                <Input placeholder="per-call max" value={rule.maxAmountBaseUnits} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, maxAmountBaseUnits: e.target.value } : r))} />
                <Input placeholder="daily max" value={rule.dailyMaxAmountBaseUnits} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, dailyMaxAmountBaseUnits: e.target.value } : r))} />
                <Input placeholder="allowed tokens, comma separated" value={rule.allowedTokensCsv} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, allowedTokensCsv: e.target.value } : r))} />
                <Input placeholder="max slippage bps" value={rule.maxSlippageBps} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, maxSlippageBps: e.target.value } : r))} />
                <Input placeholder="max deadline seconds" value={rule.maxDeadlineSeconds} onChange={(e) => setWriteRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, maxDeadlineSeconds: e.target.value } : r))} />
                <Button type="button" size="sm" variant="ghost" onClick={() => setWriteRules((prev) => prev.filter((r) => r.key !== rule.key))}>Remove rule</Button>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-ui-xs font-medium">Factory / child rules</div>
              <Button type="button" size="sm" variant="outline" data-testid="payswap-protocol-add-child" onClick={() => setChildRules((prev) => [...prev, {
                key: nextKey(), childContractId: "", factoryContractId: "", lookupFunction: "getPool", initCodeHash: "", expectedCodeHash: "", allowedChildSelectorsCsv: "",
              }])}>
                Add child rule
              </Button>
            </div>
            {childRules.map((rule) => (
              <div key={rule.key} className="grid gap-2 rounded border border-border p-2 sm:grid-cols-3">
                <Input placeholder="child contract id" value={rule.childContractId} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, childContractId: e.target.value } : r))} />
                <Input placeholder="factory contract id" value={rule.factoryContractId} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, factoryContractId: e.target.value } : r))} />
                <Input placeholder="lookup function" value={rule.lookupFunction} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, lookupFunction: e.target.value } : r))} />
                <Input placeholder="init code hash" value={rule.initCodeHash} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, initCodeHash: e.target.value } : r))} />
                <Input placeholder="expected code hash" value={rule.expectedCodeHash} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, expectedCodeHash: e.target.value } : r))} />
                <Input placeholder="allowed child selectors" value={rule.allowedChildSelectorsCsv} onChange={(e) => setChildRules((prev) => prev.map((r) => r.key === rule.key ? { ...r, allowedChildSelectorsCsv: e.target.value } : r))} />
                <Button type="button" size="sm" variant="ghost" onClick={() => setChildRules((prev) => prev.filter((r) => r.key !== rule.key))}>Remove child rule</Button>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-ui-xs font-medium">Actions and per-action limits</div>
              <Button type="button" size="sm" variant="outline" data-testid="payswap-protocol-add-action" onClick={() => setActions((prev) => [...prev, {
                key: nextKey(), actionId: "", label: "", description: "", maxActionAmountBaseUnits: "", steps: [],
              }])}>
                Add action
              </Button>
            </div>
            {actions.map((action) => (
              <div key={action.key} className="space-y-2 rounded border border-border p-2">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input placeholder="action id" value={action.actionId} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, actionId: e.target.value } : a))} />
                  <Input placeholder="label" value={action.label} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, label: e.target.value } : a))} />
                  <Input placeholder="description" value={action.description} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, description: e.target.value } : a))} />
                  <Input placeholder="per-action max base units" value={action.maxActionAmountBaseUnits} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, maxActionAmountBaseUnits: e.target.value } : a))} />
                </div>
                {action.steps.map((step) => (
                  <div key={step.key} className="grid gap-2 sm:grid-cols-3">
                    <Input placeholder="step id" value={step.stepId} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.map((s) => s.key === step.key ? { ...s, stepId: e.target.value } : s) } : a))} />
                    <Input placeholder="contract id" value={step.contractId} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.map((s) => s.key === step.key ? { ...s, contractId: e.target.value } : s) } : a))} />
                    <Input placeholder="function" value={step.functionName} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.map((s) => s.key === step.key ? { ...s, functionName: e.target.value } : s) } : a))} />
                    <Input placeholder="selector" value={step.selector} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.map((s) => s.key === step.key ? { ...s, selector: e.target.value } : s) } : a))} />
                    <select className="rounded border border-border bg-background px-2 py-1 text-ui-xs" value={step.kind} onChange={(e) => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.map((s) => s.key === step.key ? { ...s, kind: e.target.value as "read" | "write" } : s) } : a))}>
                      <option value="read">read</option>
                      <option value="write">write</option>
                    </select>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: a.steps.filter((s) => s.key !== step.key) } : a))}>Remove step</Button>
                  </div>
                ))}
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={action.steps.length >= 8} onClick={() => setActions((prev) => prev.map((a) => a.key === action.key ? { ...a, steps: [...a.steps, { key: nextKey(), stepId: "", contractId: "", functionName: "", selector: "", kind: "read", description: "" }] } : a))}>Add step</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setActions((prev) => prev.filter((a) => a.key !== action.key))}>Remove action</Button>
                </div>
              </div>
            ))}
          </div>

          {refusal && <p role="alert" data-testid="payswap-protocol-refusal" className="text-ui-xs text-destructive">{refusal.code}: {refusal.message}</p>}
          <Button type="button" size="sm" disabled={busy} data-testid="payswap-protocol-export" onClick={() => void exportBundle()}>
            <Download className="mr-1 h-3.5 w-3.5" />
            Export unsigned protocol draft
          </Button>
          {notice && (
            <div data-testid="payswap-protocol-exported" className="rounded-md border border-emerald-500/40 p-2 text-ui-xs">
              <div>{notice.filename}</div>
              <div className="font-mono break-all">{notice.bindingDigest}</div>
              {notice.manifestDigest && <div className="font-mono break-all">{notice.manifestDigest}</div>}
              {notice.contractCount !== undefined && <div>{notice.contractCount} fixed contracts</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
