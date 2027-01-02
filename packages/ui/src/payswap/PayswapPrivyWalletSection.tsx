import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { CheckCircle2, KeyRound, Mail, ShieldAlert, Trash2, Wallet } from "lucide-react";
import type {
  PayswapContractAdapterDraftRpc,
  PayswapPrivyConfigStatus,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { validatePrivyCredentialsClient } from "./contractAdapterCreatorValidation.js";

export interface PayswapPrivyWalletSectionProps {
  readonly rpc: PayswapContractAdapterDraftRpc;
  readonly format: (id: string) => string;
  readonly initialStatus?: PayswapPrivyConfigStatus;
}

export function PayswapPrivyWalletSection({
  rpc,
  format,
  initialStatus,
}: PayswapPrivyWalletSectionProps): ReactElement {
  const t = (key: string) => format(`payswap.contract.${key}`);

  const [status, setStatus] = useState<PayswapPrivyConfigStatus | null>(initialStatus ?? null);
  const [mode, setMode] = useState<"payswap_managed" | "bring_your_own">(
    initialStatus?.accountModel === "bring_your_own" ? "bring_your_own" : "payswap_managed",
  );
  const [email, setEmail] = useState(initialStatus?.managedEmail ?? "");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState("");

  const [appId, setAppId] = useState(initialStatus?.appId ?? "");
  const [appSecret, setAppSecret] = useState("");
  const [authPrivateKey, setAuthPrivateKey] = useState("");

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<
    { readonly kind: "ok" | "error"; readonly message: string } | null
  >(null);

  useEffect(() => {
    if (initialStatus) return;
    let active = true;
    void rpc({ kind: "privyStatus" }).then((res) => {
      if (!active) return;
      if (res.kind === "privyStatus") {
        setStatus(res.status);
        if (res.status.appId) setAppId(res.status.appId);
        if (res.status.managedEmail) setEmail(res.status.managedEmail);
        if (res.status.accountModel === "bring_your_own") setMode("bring_your_own");
      }
    });
    return () => {
      active = false;
    };
  }, [rpc, initialStatus]);

  useEffect(() => {
    return () => {
      setAppSecret("");
      setAuthPrivateKey("");
      setOtpCode("");
    };
  }, []);

  async function handleSendOtp(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    try {
      const res = await rpc({ kind: "privyManagedSendOtp", email: email.trim() });
      if (res.kind === "privyManagedOtpSent") {
        if (res.ok) {
          setChallengeId(res.challengeId);
          setFeedback({ kind: "ok", message: res.message });
        } else {
          setFeedback({ kind: "error", message: res.message });
        }
      } else if (res.kind === "refused") {
        setFeedback({ kind: "error", message: res.message });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyOtp(e: FormEvent) {
    e.preventDefault();
    if (!challengeId) return;
    setFeedback(null);
    const submittedCode = otpCode;
    setOtpCode("");
    setBusy(true);
    try {
      const res = await rpc({
        kind: "privyManagedVerifyOtp",
        challengeId,
        email: email.trim(),
        code: submittedCode,
      });
      if (res.kind === "privyManagedVerified") {
        setStatus(res.status);
        if (res.ok) {
          setChallengeId(null);
          setFeedback({ kind: "ok", message: res.message });
        } else {
          setFeedback({ kind: "error", message: res.message });
        }
      }
    } finally {
      setOtpCode("");
      setBusy(false);
    }
  }

  async function handleByoSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const submittedAppId = appId.trim();
    const submittedSecret = appSecret;
    const submittedAuthKey = authPrivateKey;

    const validation = validatePrivyCredentialsClient({
      appId: submittedAppId,
      appSecret: submittedSecret,
      authPrivateKey: submittedAuthKey,
    });
    if (!validation.ok) {
      setFeedback({ kind: "error", message: validation.message ?? t("privyInvalidInput") });
      return;
    }

    setAppSecret("");
    setAuthPrivateKey("");
    setBusy(true);
    try {
      const res = await rpc({
        kind: "privySaveAndCheck",
        appId: submittedAppId,
        appSecret: submittedSecret,
        authPrivateKey: submittedAuthKey,
      });
      if (res.kind === "privyCheckResult") {
        setStatus(res.status);
        if (res.ok) {
          setAppId(res.status.appId ?? submittedAppId);
          setFeedback({ kind: "ok", message: res.message });
        } else {
          setFeedback({ kind: "error", message: res.message });
        }
      } else if (res.kind === "refused") {
        setFeedback({ kind: "error", message: res.message });
      }
    } catch {
      setFeedback({ kind: "error", message: t("privyUnexpectedError") });
    } finally {
      setAppSecret("");
      setAuthPrivateKey("");
      setBusy(false);
    }
  }

  async function handleClear() {
    setFeedback(null);
    setBusy(true);
    try {
      const res = await rpc({ kind: "privyClearCredentials" });
      if (res.kind === "privyCleared") {
        setStatus(res.status);
        setAppId("");
        setAppSecret("");
        setAuthPrivateKey("");
        setChallengeId(null);
        setOtpCode("");
        setFeedback({ kind: "ok", message: t("privyClearedNotice") });
      }
    } finally {
      setBusy(false);
    }
  }

  const isConnected = status?.configured === true;
  const managedConfigured = status?.managedAppConfigured === true;

  return (
    <div
      data-testid="payswap-privy-wallet-section"
      className="rounded-md border border-border bg-muted/20 p-3.5 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-ui-sm font-medium text-foreground">
            <Wallet className="h-4 w-4 text-primary" />
            <span>{t("privyTitle")}</span>
          </div>
          <p className="text-ui-xs text-foreground-subtle">{t("privySubtitle")}</p>
        </div>
        <span
          data-testid="payswap-privy-status-badge"
          className={
            isConnected
              ? "inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700"
              : "inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground-subtle"
          }
        >
          {isConnected ? t("privyStatusConnected") : t("privyStatusNotConnected")}
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5" role="tablist">
        <Button
          type="button"
          size="sm"
          variant={mode === "payswap_managed" ? "default" : "outline"}
          data-testid="payswap-privy-tab-managed"
          onClick={() => {
            setMode("payswap_managed");
            setFeedback(null);
          }}
        >
          <Mail className="mr-1 h-3.5 w-3.5" />
          {t("privyModeManaged")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mode === "bring_your_own" ? "default" : "outline"}
          data-testid="payswap-privy-tab-byo"
          onClick={() => {
            setMode("bring_your_own");
            setFeedback(null);
          }}
        >
          <KeyRound className="mr-1 h-3.5 w-3.5" />
          {t("privyModeByo")}
        </Button>
      </div>

      <div className="rounded border border-border/70 bg-background/70 px-2.5 py-2 text-ui-xs text-foreground-subtle space-y-1">
        <div>{t("privySecurityNote")}</div>
        <div>
          {status?.liveWritesEnabled ? t("privyLiveWritesOn") : t("privyLiveWritesOff")}
        </div>
        {isConnected && (
          <div className="pt-1 text-foreground">
            {status?.managedEmail && (
              <>
                <span className="font-medium">{t("privyManagedEmailLabel")}: </span>
                <span>{status.managedEmail}</span>
                {" · "}
              </>
            )}
            {status?.appId && (
              <>
                <span className="font-medium">{t("privySavedAppId")}: </span>
                <span className="font-mono text-[11px]">{status.appId}</span>
              </>
            )}
            {status?.walletAddress && (
              <>
                {" · "}
                <span className="font-medium">{t("privyWalletAddress")}: </span>
                <span className="font-mono text-[11px]">{status.walletAddress}</span>
              </>
            )}
          </div>
        )}
      </div>

      {mode === "payswap_managed" ? (
        <div data-testid="payswap-privy-managed-panel" className="space-y-2.5">
          <p className="text-ui-xs text-foreground-subtle">{t("privyManagedIntro")}</p>
          {!managedConfigured ? (
            <div
              data-testid="payswap-privy-managed-not-configured"
              className="rounded-md border border-border bg-background/80 p-2.5 text-ui-xs text-foreground-subtle"
            >
              {t("privyManagedNotConfigured")}
            </div>
          ) : !challengeId ? (
            <form onSubmit={(e) => void handleSendOtp(e)} className="space-y-2">
              <label className="block space-y-1 text-ui-xs">
                <span className="font-medium text-foreground">{t("privyManagedEmailLabel")}</span>
                <Input
                  data-testid="payswap-privy-managed-email"
                  type="email"
                  autoComplete="email"
                  disabled={busy}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t("privyManagedEmailPlaceholder")}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                disabled={busy}
                data-testid="payswap-privy-managed-send-otp"
              >
                <Mail className="mr-1 h-3.5 w-3.5" />
                {t("privyManagedSendCode")}
              </Button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleVerifyOtp(e)} className="space-y-2">
              <label className="block space-y-1 text-ui-xs">
                <span className="font-medium text-foreground">{t("privyManagedCodeLabel")}</span>
                <Input
                  data-testid="payswap-privy-managed-otp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  disabled={busy}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder={t("privyManagedCodePlaceholder")}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                disabled={busy}
                data-testid="payswap-privy-managed-verify-otp"
              >
                {t("privyManagedVerify")}
              </Button>
            </form>
          )}
        </div>
      ) : (
        <form onSubmit={(e) => void handleByoSubmit(e)} className="space-y-2.5">
          <label className="block space-y-1 text-ui-xs">
            <span className="font-medium text-foreground">{t("privyAppIdLabel")}</span>
            <Input
              data-testid="payswap-privy-app-id"
              type="text"
              autoComplete="off"
              disabled={busy}
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
              placeholder={t("privyAppIdPlaceholder")}
            />
            <span className="block text-[11px] text-foreground-subtle">{t("privyAppIdHelp")}</span>
          </label>

          <label className="block space-y-1 text-ui-xs">
            <span className="font-medium text-foreground">{t("privyAppSecretLabel")}</span>
            <Input
              data-testid="payswap-privy-app-secret"
              type="password"
              autoComplete="off"
              disabled={busy}
              value={appSecret}
              onChange={(e) => setAppSecret(e.target.value)}
              placeholder={t("privyAppSecretPlaceholder")}
            />
            <span className="block text-[11px] text-foreground-subtle">
              {t("privyAppSecretHelp")}
            </span>
          </label>

          <label className="block space-y-1 text-ui-xs">
            <span className="font-medium text-foreground">{t("privyAuthKeyLabel")}</span>
            <Input
              data-testid="payswap-privy-auth-key"
              type="password"
              autoComplete="off"
              disabled={busy}
              value={authPrivateKey}
              onChange={(e) => setAuthPrivateKey(e.target.value)}
              placeholder={t("privyAuthKeyPlaceholder")}
            />
            <span className="block text-[11px] text-foreground-subtle">
              {t("privyAuthKeyHelp")}
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="submit"
              size="sm"
              disabled={busy}
              data-testid="payswap-privy-save-check"
            >
              <KeyRound className="mr-1 h-3.5 w-3.5" />
              {busy ? t("privyChecking") : t("privySaveAndCheck")}
            </Button>

            {isConnected && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="payswap-privy-clear"
                onClick={() => void handleClear()}
              >
                <Trash2 className="mr-1 h-3.5 w-3.5" />
                {t("privyRemoveKeys")}
              </Button>
            )}
          </div>
        </form>
      )}

      {feedback && (
        <div
          role={feedback.kind === "error" ? "alert" : "status"}
          data-testid="payswap-privy-feedback"
          className={
            feedback.kind === "ok"
              ? "flex items-start gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-2.5 text-ui-xs text-emerald-700"
              : "flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-ui-xs text-destructive"
          }
        >
          {feedback.kind === "ok" ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}
    </div>
  );
}
