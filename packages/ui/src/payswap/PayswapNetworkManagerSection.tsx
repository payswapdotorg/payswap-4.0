import { useCallback, useEffect, useState } from "react";
import { Globe, Plus, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import type {
  PayswapContractAdapterDraftRpc,
  PayswapCuratedEvmNetwork,
  PayswapNetworkValidationResult,
  PayswapSavedEvmNetwork,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function PayswapNetworkManagerSection({
  rpc,
  onNetworksChanged,
}: {
  rpc: PayswapContractAdapterDraftRpc;
  onNetworksChanged?: () => void;
}) {
  const [saved, setSaved] = useState<readonly PayswapSavedEvmNetwork[]>([]);
  const [curated, setCurated] = useState<readonly PayswapCuratedEvmNetwork[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [mode, setMode] = useState<"curated" | "manual">("curated");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);

  // EIP-3085 form fields
  const [chainId, setChainId] = useState("");
  const [chainName, setChainName] = useState("");
  const [currencyName, setCurrencyName] = useState("Ether");
  const [currencySymbol, setCurrencySymbol] = useState("ETH");
  const [currencyDecimals, setCurrencyDecimals] = useState("18");
  const [rpcUrl, setRpcUrl] = useState("");
  const [explorerUrl, setExplorerUrl] = useState("");
  const [iconUrl, setIconUrl] = useState("");
  const [testnetConfirmed, setTestnetConfirmed] = useState(false);

  const [validation, setValidation] = useState<PayswapNetworkValidationResult | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [pendingApprovalChain, setPendingApprovalChain] = useState<number | null>(null);
  const [approvalConfirmed, setApprovalConfirmed] = useState(false);

  const refresh = useCallback(async () => {
    const res = await rpc({ kind: "networkList" });
    if (res.kind === "networkListResult") {
      setSaved(res.saved);
      setCurated(res.curated);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function applyCurated(net: PayswapCuratedEvmNetwork) {
    setChainId(String(net.chainIdNum));
    setChainName(net.chainName);
    setCurrencyName(net.nativeCurrency.name);
    setCurrencySymbol(net.nativeCurrency.symbol);
    setCurrencyDecimals(String(net.nativeCurrency.decimals));
    setRpcUrl(net.rpcUrls[0] ?? "");
    setExplorerUrl(net.blockExplorerUrls[0] ?? "");
    setIconUrl(net.iconUrls[0] ?? "");
    setTestnetConfirmed(true);
    setValidation(null);
    setFeedback(null);
  }

  function buildInput() {
    return {
      chainId: chainId.trim(),
      chainName: chainName.trim(),
      nativeCurrency: {
        name: currencyName.trim(),
        symbol: currencySymbol.trim(),
        decimals: Number.parseInt(currencyDecimals, 10),
      },
      rpcUrls: rpcUrl
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      ...(explorerUrl.trim() ? { blockExplorerUrls: [explorerUrl.trim()] } : {}),
      ...(iconUrl.trim() ? { iconUrls: [iconUrl.trim()] } : {}),
      testnetConfirmed,
    };
  }

  async function handleValidate() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpc({ kind: "networkValidate", input: buildInput() });
      if (res.kind === "networkValidateResult") {
        setValidation(res.result);
      } else if (res.kind === "refused") {
        setFeedback({ tone: "error", text: res.message });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpc({ kind: "networkSave", input: buildInput() });
      if (res.kind === "networkSaveResult" && res.ok) {
        setFeedback({
          tone: "ok",
          text: `Saved ${res.network.chainName} (${res.network.caip2}) without extending any policy yet. Approve read permissions below to use it.`,
        });
        setPendingApprovalChain(res.network.chainIdNum);
        setApprovalConfirmed(false);
        setShowAdd(false);
        setValidation(null);
        await refresh();
        onNetworksChanged?.();
      } else if (res.kind === "networkSaveResult") {
        setFeedback({ tone: "error", text: res.message });
      } else if (res.kind === "refused") {
        setFeedback({ tone: "error", text: res.message });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveReads(chainIdNum: number) {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rpc({
        kind: "networkApprovePolicy",
        chainIdNum,
        allowReads: true,
        allowContractWrites: false,
        allowWalletWrites: false,
        explicitApprovalConfirmed: approvalConfirmed,
      });
      if (res.kind === "networkApproveResult" && res.ok) {
        setFeedback({
          tone: "ok",
          text: res.notice
            ? `Approved read access for ${res.network.chainName}. ${res.notice}`
            : `Approved read access for ${res.network.chainName}.`,
        });
        setPendingApprovalChain(null);
        setApprovalConfirmed(false);
        await refresh();
        onNetworksChanged?.();
      } else if (res.kind === "networkApproveResult") {
        setFeedback({ tone: "error", text: res.message });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled(net: PayswapSavedEvmNetwork) {
    setBusy(true);
    try {
      await rpc({ kind: "networkSetEnabled", chainIdNum: net.chainIdNum, enabled: !net.enabled });
      await refresh();
      onNetworksChanged?.();
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(chainIdNum: number) {
    setBusy(true);
    try {
      const res = await rpc({ kind: "networkRemove", chainIdNum });
      if (res.kind === "networkMutateResult" && !res.ok) {
        setFeedback({ tone: "error", text: res.message });
      }
      await refresh();
      onNetworksChanged?.();
    } finally {
      setBusy(false);
    }
  }

  const savedIds = new Set(saved.map((n) => n.chainIdNum));
  const filteredCurated = curated.filter(
    (c) =>
      !savedIds.has(c.chainIdNum) &&
      (search.trim() === "" ||
        c.chainName.toLowerCase().includes(search.trim().toLowerCase()) ||
        String(c.chainIdNum).includes(search.trim())),
  );

  return (
    <div
      data-testid="payswap-network-manager"
      className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3 text-ui-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium">
          <Globe className="h-3.5 w-3.5" />
          <span>EVM Networks (Testnet only)</span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="payswap-add-network-toggle"
          onClick={() => {
            setShowAdd((v) => !v);
            setValidation(null);
            setFeedback(null);
          }}
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          {showAdd ? "Close" : "Add a network"}
        </Button>
      </div>

      <p className="text-foreground-subtle">
        Add EVM testnets from the curated list or manually (EIP-3085). Mainnets are blocked.
        Saving a network never extends any policy until you explicitly approve it.
      </p>

      {feedback && (
        <div
          role={feedback.tone === "error" ? "alert" : "status"}
          data-testid="payswap-network-feedback"
          className={
            feedback.tone === "error"
              ? "rounded border border-destructive/40 bg-destructive/10 p-2 text-destructive"
              : "rounded border border-emerald-500/40 bg-emerald-500/10 p-2"
          }
        >
          {feedback.text}
        </div>
      )}

      {/* Saved networks list */}
      <div className="space-y-1.5" data-testid="payswap-saved-networks">
        {saved.map((net) => (
          <div
            key={net.caip2}
            data-testid={`payswap-network-row-${net.chainIdNum}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background p-2"
          >
            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 font-medium">
                <span>{net.chainName}</span>
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                  {net.classification === "testnet" ? "TESTNET" : "UNKNOWN TESTNET"}
                </span>
                <span className="font-mono text-[11px] text-foreground-subtle">{net.caip2}</span>
              </div>
              <div className="text-[11px] text-foreground-subtle">
                {net.permissions.allowReads ? "Reads approved" : "Pending approval (no permissions yet)"} ·{" "}
                {net.custodianWriteSupported
                  ? "Helper writes supported (Base Sepolia)"
                  : "Writes blocked by installed custodian helper (reads only)"}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {!net.permissions.allowReads && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid={`payswap-network-approve-open-${net.chainIdNum}`}
                  onClick={() => {
                    setPendingApprovalChain(net.chainIdNum);
                    setApprovalConfirmed(false);
                  }}
                >
                  Approve permissions
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleToggleEnabled(net)}
              >
                {net.enabled ? "Disable" : "Enable"}
              </Button>
              {!net.builtIn && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  data-testid={`payswap-network-remove-${net.chainIdNum}`}
                  onClick={() => void handleRemove(net.chainIdNum)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Explicit approval step */}
      {pendingApprovalChain !== null && (
        <div
          data-testid="payswap-network-approval-card"
          className="space-y-2 rounded border border-amber-500/40 bg-amber-500/5 p-2.5"
        >
          <div className="font-medium">
            Explicit policy approval required for eip155:{pendingApprovalChain}
          </div>
          <p className="text-foreground-subtle">
            Approving enables read-only RPC calls on this testnet. Writes remain blocked by the
            installed custodian helper on non-Base-Sepolia networks until an elevated helper upgrade ships.
          </p>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="payswap-network-approval-confirm"
              checked={approvalConfirmed}
              onChange={(e) => setApprovalConfirmed(e.target.checked)}
            />
            <span>I approve adding this testnet RPC endpoint for read-only contract calls.</span>
          </label>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy || !approvalConfirmed}
              data-testid="payswap-network-approval-submit"
              onClick={() => void handleApproveReads(pendingApprovalChain)}
            >
              Approve read access
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setPendingApprovalChain(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {/* Add-a-network wizard */}
      {showAdd && (
        <div
          data-testid="payswap-add-network-form"
          className="space-y-3 rounded border border-border bg-background p-3"
        >
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant={mode === "curated" ? "default" : "outline"}
              onClick={() => setMode("curated")}
            >
              Curated testnets
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "manual" ? "default" : "outline"}
              data-testid="payswap-network-mode-manual"
              onClick={() => setMode("manual")}
            >
              Manual entry (EIP-3085)
            </Button>
          </div>

          {mode === "curated" && (
            <div className="space-y-2">
              <Input
                data-testid="payswap-network-curated-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search EVM testnets (e.g. Arbitrum Sepolia, OP Sepolia)..."
              />
              <div className="grid gap-1.5 sm:grid-cols-2">
                {filteredCurated.map((c) => (
                  <button
                    key={c.caip2}
                    type="button"
                    data-testid={`payswap-curated-network-${c.chainIdNum}`}
                    onClick={() => applyCurated(c)}
                    className="rounded border border-border p-2 text-left hover:bg-muted/50"
                  >
                    <div className="font-medium">{c.chainName}</div>
                    <div className="font-mono text-[11px] text-foreground-subtle">
                      {c.caip2} · {c.nativeCurrency.symbol} · Testnet
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span>Chain ID (decimal, hex, or eip155:id)</span>
              <Input
                data-testid="payswap-network-input-chainid"
                value={chainId}
                onChange={(e) => setChainId(e.target.value)}
                placeholder="421614"
              />
            </label>
            <label className="space-y-1">
              <span>Network name</span>
              <Input
                data-testid="payswap-network-input-name"
                value={chainName}
                onChange={(e) => setChainName(e.target.value)}
                placeholder="Arbitrum Sepolia"
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span>HTTPS RPC URL(s) (comma-separated, no API keys in URL)</span>
              <Input
                data-testid="payswap-network-input-rpc"
                value={rpcUrl}
                onChange={(e) => setRpcUrl(e.target.value)}
                placeholder="https://sepolia-rollup.arbitrum.io/rpc"
              />
            </label>
            <label className="space-y-1">
              <span>Native currency name</span>
              <Input value={currencyName} onChange={(e) => setCurrencyName(e.target.value)} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span>Symbol</span>
                <Input value={currencySymbol} onChange={(e) => setCurrencySymbol(e.target.value)} />
              </label>
              <label className="space-y-1">
                <span>Decimals</span>
                <Input value={currencyDecimals} onChange={(e) => setCurrencyDecimals(e.target.value)} />
              </label>
            </div>
            <label className="space-y-1">
              <span>Block explorer URL (optional)</span>
              <Input
                value={explorerUrl}
                onChange={(e) => setExplorerUrl(e.target.value)}
                placeholder="https://sepolia.arbiscan.io"
              />
            </label>
            <label className="space-y-1">
              <span>Icon URL (optional)</span>
              <Input value={iconUrl} onChange={(e) => setIconUrl(e.target.value)} />
            </label>
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="payswap-network-testnet-confirm"
              checked={testnetConfirmed}
              onChange={(e) => setTestnetConfirmed(e.target.checked)}
            />
            <span>Confirm this is a testnet (required for non-curated EVM chains; mainnets are always blocked).</span>
          </label>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="payswap-network-validate-btn"
              onClick={() => void handleValidate()}
            >
              Validate RPC & Chain ID
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !validation?.ok}
              data-testid="payswap-network-save-btn"
              onClick={() => void handleSave()}
            >
              Save network (no permissions yet)
            </Button>
          </div>

          {validation && (
            <div
              data-testid="payswap-network-validation-result"
              className={
                validation.ok
                  ? "space-y-1 rounded border border-emerald-500/40 bg-emerald-500/5 p-2"
                  : "space-y-1 rounded border border-destructive/40 bg-destructive/10 p-2 text-destructive"
              }
            >
              <div className="flex items-center gap-1.5 font-medium">
                {validation.ok ? (
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                ) : (
                  <ShieldAlert className="h-3.5 w-3.5" />
                )}
                <span>
                  {validation.ok
                    ? `Validated ${validation.candidate.chainName} (${validation.candidate.caip2})`
                    : validation.message}
                </span>
              </div>
              {validation.checks.map((c, idx) => (
                <div key={idx} className="text-[11px]">
                  [{c.status.toUpperCase()}] {c.detail}
                </div>
              ))}
              {validation.ok &&
                validation.warnings.map((w, idx) => (
                  <div key={idx} className="text-[11px] text-amber-700">
                    Note: {w}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
