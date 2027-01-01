import { useEffect, useRef, useState } from "react";
import { FileCheck2 } from "lucide-react";
import type {
  PayswapAdapterAction,
  PayswapAdapterResponse,
  PayswapAdapterRpc,
  PayswapInstalledAdapterRow,
  PayswapConnectionStatusProjection,
} from "@zcode/shared/payswap";
import { Button } from "@/components/ui/button.js";
import type { BuilderText } from "./AdapterDefinitionForm.js";
import { AdapterReviewDetails } from "./AdapterReviewDetails.js";
import { PayswapAdapterBuilder } from "./PayswapAdapterBuilder.js";

type Review = Extract<PayswapAdapterResponse, { kind: "review" }>;
type Action = { entry: PayswapInstalledAdapterRow; action: PayswapAdapterAction };

function hint(code: string) {
  switch (code) {
    case "draft_mismatch":
      return "mismatch";
    case "review_stale":
      return "stale";
    case "release_expired":
    case "release_not_yet_valid":
      return "expired";
    case "release_signature_invalid":
    case "release_publisher_signature_invalid":
    case "release_digest_mismatch":
      return "tampered";
    case "release_key_unknown":
    case "unknown_destination":
      return "untrusted";
    case "already_installed":
      return "already";
    case "release_paused":
      return "resumeFirst";
    case "release_rollback":
    case "release_revision_revoked":
    case "release_revoked":
      return "newer";
    case "release_limit_exceeded":
      return "size";
    case "release_store_tampered":
    case "unavailable":
    case "unauthorized_origin":
      return "failed";
    default:
      return "invalid";
  }
}

function actions(entry: PayswapInstalledAdapterRow): PayswapAdapterAction[] {
  if (entry.state === "revoked" || entry.state === "unavailable") return ["remove"];
  return [entry.state === "paused" ? "resume" : "pause", "revoke", "remove"];
}

export function PayswapAdapterInstaller({
  rpc,
  format,
  accounts = [],
  withBuilder = false,
  onChanged,
  onConnectAccount,
}: {
  rpc: PayswapAdapterRpc;
  withBuilder?: boolean;
  format: BuilderText;
  accounts?: readonly PayswapConnectionStatusProjection[];
  onChanged?: () => Promise<void>;
  onConnectAccount?: (entry: PayswapInstalledAdapterRow, account?: PayswapConnectionStatusProjection) => void;
}) {
  const t: BuilderText = (key) => format("payswap.install." + key);
  const picker = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const active = useRef<string | null>(null);
  const generation = useRef(0);
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState<PayswapInstalledAdapterRow[]>([]);
  const [review, setReview] = useState<Review>();
  const [confirm, setConfirm] = useState<Action>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const run = ++generation.current;
    setReview(undefined);
    setConfirm(undefined);
    setEntries([]);
    setBusy(true);
    setError("");
    setNotice("");
    void rpc({ op: "list" })
      .then((result) => {
        if (run !== generation.current) return;
        if (result.kind === "list") setEntries(result.entries);
        else setError("failed");
      })
      .catch(() => {
        if (run === generation.current) setError("failed");
      })
      .finally(() => {
        if (run === generation.current) setBusy(false);
      });
    return () => {
      ++generation.current;
      if (active.current) void rpc({ op: "cancel", reviewId: active.current }).catch(() => {});
      active.current = null;
    };
  }, [rpc]);

  async function perform(task: () => Promise<PayswapAdapterResponse>, success = "") {
    if (busy) return;
    const run = ++generation.current;
    setBusy(true);
    setNotice("");
    setError("");
    setConfirm(undefined);
    setReview(undefined);
    try {
      const result = await task();
      if (run !== generation.current) {
        if (result.kind === "review")
          void rpc({ op: "cancel", reviewId: result.reviewId }).catch(() => {});
        return;
      }
      if (result.kind === "review") {
        active.current = result.reviewId;
        setReview(result);
        return;
      }
      active.current = null;
      if (result.kind === "refused") setError(hint(result.code));
      if (result.kind === "changed") {
        setNotice(success);
        await onChanged?.();
      }
      if (result.kind === "cancelled") setNotice("cancelled");
      const list = result.kind === "list" ? result : await rpc({ op: "list" });
      if (run !== generation.current) return;
      if (list.kind === "list") setEntries(list.entries);
      else {
        setEntries([]);
        setError("failed");
      }
    } catch {
      if (run === generation.current) {
        setEntries([]);
        setError("failed");
      }
    } finally {
      if (run === generation.current) setBusy(false);
    }
  }

  function select(file: File, expectedDraft?: string) {
    if (busy || review || confirm) return;
    if (expectedDraft !== undefined) panel.current?.focus();
    void perform(async () => {
      if (file.size > 512 * 1024) return { kind: "refused", code: "release_limit_exceeded" };
      const owner = generation.current;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (generation.current !== owner) return { kind: "cancelled" };
      if (expectedDraft === undefined) return rpc({ op: "review", bytes });
      const result = await rpc({ op: "review", bytes, expectedDraft });
      if (result.kind === "review" && !result.matchesDraft) {
        await rpc({ op: "cancel", reviewId: result.reviewId });
        return { kind: "refused", code: "draft_mismatch" };
      }
      return result;
    });
  }

  function manage({ entry, action }: Action) {
    void perform(
      () => rpc({ op: "manage", providerId: entry.providerId, sequence: entry.sequence, action }),
      action + "Done",
    );
  }

  return (
    <>
    {withBuilder && (
      <PayswapAdapterBuilder
        format={format}
        signedCopy={{ disabled: busy || !!review || !!confirm, compare: select }}
      />
    )}
    <section
      ref={panel}
      tabIndex={-1}
      className="space-y-3 rounded-xl border border-border p-4 text-ui-base text-foreground"
      data-testid="adapter-installation"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t("heading")}</h3>
        {!review && !confirm && (
          <Button
            variant="outline"
            type="button"
            data-testid="adapter-choose"
            disabled={busy}
            onClick={() => picker.current?.click()}
          >
            <FileCheck2 aria-hidden="true" />
            {t("choose")}
          </Button>
        )}
        <input
          type="file"
          hidden
          ref={picker}
          accept=".json,application/json"
          disabled={busy || !!review || !!confirm}
          data-testid="adapter-package"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) select(file);
          }}
        />
      </div>
      {busy && <p role="status">{t("working")}</p>}
      {notice && (
        <p
          data-testid="adapter-install-success"
          role="status"
          className="rounded-lg bg-surface p-3"
        >
          {t(notice)}
        </p>
      )}
      {error && (
        <p data-testid="adapter-install-error" className="text-destructive" role="alert">
          {t(error)}
        </p>
      )}
      {review ? (
        <>
          {review.matchesDraft && (
            <p data-testid="adapter-draft-match" role="status" className="rounded-lg bg-surface p-3">
              {t("matched")}
            </p>
          )}
          <AdapterReviewDetails
            review={review}
            t={t}
            field={(key) => format("payswap.builder." + key)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              data-testid="adapter-confirm-install"
              onClick={() =>
                void perform(() => rpc({ op: "install", reviewId: review.reviewId }), "installed")
              }
            >
              {t(review.replacing ? "update" : "install")}
            </Button>
            <Button
              type="button"
              variant="outline"
              data-testid="adapter-cancel"
              onClick={() => void perform(() => rpc({ op: "cancel", reviewId: review.reviewId }))}
            >
              {t("cancel")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-ui-sm text-foreground-subtle">{t("hint")}</p>
          {!entries.length && !busy && !error && <p data-testid="adapter-empty">{t("empty")}</p>}
          {entries.map((entry) => (
            <div
              key={entry.providerId}
              data-testid="installed-adapter"
              className="space-y-2 border-t border-border pt-3"
            >
              <div className="flex flex-wrap justify-between gap-2">
                <span className="break-all font-medium">
                  {entry.providerId} · {entry.version}
                </span>
                <span>
                  {t(entry.state)} · {t("revision")} {entry.revision}
                </span>
              </div>
              <p className="text-ui-sm text-foreground-subtle">
                {entry.simulated ? t("simulation") : t("sandbox")} ·{" "}
                {accounts.some((a) => a.providerId === entry.providerId && a.adapterOperations?.length)
                  ? t("accountConnected")
                  : accounts.some((a) => a.providerId === entry.providerId) ? t("inactive") : t("separate")}
              </p>
              {entry.state === "active" &&
                accounts.some(a => a.providerId === entry.providerId && a.adapterReconnectRequired) &&
                !accounts.some(a => a.providerId === entry.providerId && !a.adapterReconnectRequired) && (
                  <p className="text-ui-sm" data-testid="adapter-reconnect-required">{t("reconnect")}</p>
                )}
              {confirm?.entry.providerId === entry.providerId ? (
                <div className="space-y-2">
                  <p>{t(confirm.action + "Confirm")}</p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="destructive"
                      data-testid="adapter-confirm-action"
                      onClick={() => manage(confirm)}
                    >
                      {t(confirm.action)}
                    </Button>
                    <Button type="button" variant="outline" onClick={() => setConfirm(undefined)}>
                      {t("cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {onConnectAccount &&
                    entry.state === "active" &&
                    entry.operations.length > 0 &&
                    !accounts.some((a) => a.providerId === entry.providerId && !a.adapterReconnectRequired) && (
                      <Button
                        type="button"
                        data-testid="adapter-action-connect"
                        disabled={busy || !!confirm}
                        onClick={() => onConnectAccount(entry)}
                      >
                        {t("accountConnect")}
                      </Button>
                    )}
                  {onConnectAccount && entry.state === "active" && entry.operations.length > 0 &&
                    accounts.filter((a) => a.providerId === entry.providerId && !a.adapterReconnectRequired).map((account) => (
                      <Button
                        key={account.connectionId}
                        type="button"
                        variant="outline"
                        data-testid="adapter-action-permissions"
                        disabled={busy || !!confirm}
                        onClick={() => onConnectAccount(entry, account)}
                      >
                        {t("permissions")} · {account.displayName}
                      </Button>
                    ))}
                  {actions(entry).map((action) => (
                    <Button
                      key={action}
                      type="button"
                      variant="outline"
                      disabled={busy || !!confirm}
                      data-testid={"adapter-action-" + action}
                      onClick={() => {
                        if (action === "remove" || action === "revoke") {
                          setConfirm({ entry, action });
                          setNotice("");
                          setError("");
                        } else manage({ entry, action });
                      }}
                    >
                      {t(action)}
                    </Button>
                  ))}
                </div>
              )}
            </div>
          ))}
          {!busy && !confirm && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => void perform(() => rpc({ op: "list" }))}
            >
              {t("refresh")}
            </Button>
          )}
        </>
      )}
    </section>
    </>
  );
}
