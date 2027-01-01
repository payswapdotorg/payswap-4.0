import { useEffect, useRef, useState } from "react";
import { Download, FileUp, Plus, Play } from "lucide-react";
import {
  encodeProviderDraft,
  examplePayCollectionDefinition,
  paypalSandboxDefinition,
  paystackSandboxDefinition,
  inspectProviderDraft,
  previewProviderDraft,
  PAYSWAP_PROVIDER_DEFINITION_LIMITS as limits,
  type PayswapProviderDefinition,
  type ProviderDraftExample,
} from "@zcode/shared/payswap-provider-draft";
import { Button } from "@/components/ui/button.js";
import { AdapterDefinitionForm, newDefinition, type BuilderText } from "./AdapterDefinitionForm.js";
import { AdapterDraftPreview } from "./AdapterDraftPreview.js";
import { CustomPspBuilder, type SignedCopyPicker } from "./CustomPspBuilder.js";

type Draft = PayswapProviderDefinition | string;
type Inspection = ReturnType<typeof inspectProviderDraft>;
type Problem = Extract<Inspection, { kind: "invalid" | "incompatible" }>;

function inspect(value: Draft) {
  if (typeof value === "string" && value.length > limits.maxBytes) {
    return { kind: "invalid", issue: { code: "definition_too_large", path: "" } } as const;
  }
  return inspectProviderDraft(
    typeof value === "string" ? new TextEncoder().encode(value) : encodeProviderDraft(value),
  );
}

function correction(problem: Problem, t: BuilderText) {
  const { code, path } = problem.issue;
  if (problem.kind === "incompatible" && problem.issue.code === "profile_field_mandatory") {
    return t("add") + " " + problem.issue.detail.split(" ")[0] + " → " + path;
  }
  const hint =
    path === "publisher" || path === "providerId"
      ? "identityHint"
      : path === "version"
        ? "versionHint"
        : path === "requestedOperations"
          ? "selectOne"
          : code === "definition_duplicate_key"
            ? "duplicate"
            : code === "definition_too_large"
              ? "tooLarge"
              : code === "definition_environment_unsupported"
                ? "sandboxOnly"
                : code === "definition_invalid_encoding"
                  ? "encoding"
                  : problem.kind === "incompatible"
                    ? "mapping"
                    : "invalid";
  return [t(hint), path, code].filter(Boolean).join(" · ");
}

function download(definition: PayswapProviderDefinition, review: boolean) {
  const file = new Blob([encodeProviderDraft(definition).slice()], { type: "application/json" });
  const url = URL.createObjectURL(file);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = definition.providerId + (review ? ".review.json" : ".json");
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function DraftEditor({ t }: { t: BuilderText }) {
  const [draft, setDraft] = useState<Draft>(newDefinition);
  const [showSource, setShowSource] = useState(false);
  const [review, setReview] = useState(false);
  const [examples, setExamples] = useState<ProviderDraftExample[]>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const read = useRef<File | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const json = showSource || typeof draft === "string";
  useEffect(
    () => () => {
      read.current = null;
    },
    [],
  );
  useEffect(() => {
    if (examples || error) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [examples, error]);

  function change(next: Draft, message = "") {
    setDraft(next);
    setShowSource(typeof next === "string");
    setReview(false);
    setExamples(undefined);
    setError("");
    setNotice(message);
  }

  function accept(result: Inspection, imported = false) {
    if (result.kind === "invalid" || result.kind === "incompatible") {
      setError((imported ? t("unchanged") + " " : "") + correction(result, t));
      return;
    }
    if (result.kind === "review") {
      change(
        JSON.stringify(result.definition, null, 2),
        t("review") + " " + result.missing.join(", "),
      );
      setReview(true);
      return;
    }
    change(result.definition, imported ? t("imported") : "");
  }

  async function importFile(file: File) {
    if (read.current) return;
    setReview(false);
    setExamples(undefined);
    setNotice("");
    setError("");
    if (file.size > limits.maxBytes) {
      setError(t("unchanged") + " " + t("tooLarge"));
      return;
    }
    read.current = file;
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (read.current === file) accept(inspectProviderDraft(bytes), true);
    } catch {
      if (read.current === file) setError(t("unchanged") + " " + t("readError"));
    } finally {
      if (read.current === file) {
        read.current = null;
        setBusy(false);
      }
    }
  }

  function test() {
    const checked = inspect(draft);
    setNotice("");
    setError("");
    setExamples(undefined);
    if (checked.kind !== "ready") {
      accept(checked);
      return;
    }
    const result = previewProviderDraft(checked);
    if (result.kind === "refused") setError(t("mapping") + " " + result.issue.path);
    else setExamples(result.examples);
  }

  function save() {
    const checked = inspect(draft);
    if (checked.kind === "review" || (checked.kind === "ready" && examples)) {
      try {
        download(checked.definition, checked.kind === "review");
      } catch {
        setError(t("downloadError"));
      }
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="adapter-example"
          onClick={() => change(examplePayCollectionDefinition(), t("copied"))}
        >
          {t("example")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="adapter-paypal"
          onClick={() => change(paypalSandboxDefinition(), t("sandboxLoaded"))}
        >
          {t("paypalSandbox")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="adapter-paystack"
          onClick={() => change(paystackSandboxDefinition(), t("sandboxLoaded"))}
        >
          {t("paystackTest")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="adapter-import"
          onClick={() => picker.current?.click()}
        >
          <FileUp aria-hidden="true" />
          {t("import")}
        </Button>
        <input
          hidden
          ref={picker}
          type="file"
          accept=".json,application/json"
          data-testid="adapter-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void importFile(file);
          }}
        />
        <Button type="button" variant="ghost" onClick={() => change(newDefinition())}>
          {t("clear")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
        <Button
          type="button"
          variant={!json ? "secondary" : "ghost"}
          aria-pressed={!json}
          data-testid="adapter-form"
          onClick={() => {
            if (typeof draft === "string") accept(inspect(draft));
            else setShowSource(false);
          }}
        >
          {t("form")}
        </Button>
        <Button
          type="button"
          variant={json ? "secondary" : "ghost"}
          aria-pressed={json}
          data-testid="adapter-json"
          onClick={() => setShowSource(true)}
        >
          JSON
        </Button>
        <span className="ml-auto text-ui-sm text-foreground-subtle">{t("sandbox")}</span>
      </div>
      {busy && <p role="status">{t("reading")}</p>}
      {notice && (
        <p role="status" className="rounded-md bg-surface p-2">
          {notice}
        </p>
      )}
      {json ? (
        <textarea
          data-testid="adapter-source"
          aria-label={t("source")}
          value={typeof draft === "string" ? draft : JSON.stringify(draft, null, 2)}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => change(event.target.value)}
          className="block h-72 w-full rounded-lg border border-border bg-input p-3 font-mono text-ui-sm"
        />
      ) : (
        <AdapterDefinitionForm value={draft} change={change} t={t} />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" data-testid="adapter-test" onClick={test}>
          <Play aria-hidden="true" />
          {t("test")}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy || (!examples && !review)}
          data-testid="adapter-export"
          onClick={save}
        >
          <Download aria-hidden="true" />
          {t(review ? "exportReview" : "export")}
        </Button>
      </div>
      <div ref={feedback} className="space-y-2">
        {error && (
          <p role="alert" className="break-words text-destructive" data-testid="adapter-error">
            {error}
          </p>
        )}
        {examples && <AdapterDraftPreview examples={examples} t={t} />}
      </div>
    </fieldset>
  );
}

export function PayswapAdapterBuilder({
  format,
  defaultOpen = false,
  signedCopy,
}: {
  format: BuilderText;
  defaultOpen?: boolean;
  signedCopy?: SignedCopyPicker;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [custom, setCustom] = useState(false);
  const t: BuilderText = (key) => format("payswap.builder." + key);
  return (
    <section className="space-y-3 rounded-xl border border-border p-4 text-ui-base text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium">{t("heading")}</h3>
        <Button
          type="button"
          variant="outline"
          aria-expanded={open}
          data-testid="adapter-toggle"
          onClick={() => setOpen(!open)}
        >
          {!open && <Plus aria-hidden="true" />}
          {t(open ? "close" : "create")}
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">{t(open ? "offline" : "intro")}</p>
      {open && <>
        <Button type="button" variant="outline" data-testid="custom-psp-toggle" aria-expanded={custom}
          onClick={()=>setCustom(value=>!value)}>{t(custom ? "custom.back" : "custom.title")}</Button>
        <div hidden={!custom}><CustomPspBuilder t={t} signedCopy={signedCopy} /></div>
        <div hidden={custom}><DraftEditor t={t} /></div>
      </>}
    </section>
  );
}
