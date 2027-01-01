import { useRef, useState } from "react";
import {
  customPspSeed,
  customPspDefinition,
  encodeProviderDraft,
  inspectProviderDraft,
  importCustomPspOperations,
  parseCustomPsp,
  previewCustomPsp,
  type CustomPsp,
} from "@zcode/shared/payswap-provider-draft";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { BuilderText } from "./AdapterDefinitionForm.js";

type Field = Exclude<keyof CustomPsp, "format">;
// Optional signed fields are absent from older exports; the form edits them as empty text.
type Draft = CustomPsp & { credentialCheckPath: string; accountIdPath: string };
const sections: { label: string; fields: Field[] }[] = [
  {
    label: "identity",
    fields: ["providerId", "version", "apiOrigin", "checkoutOrigin", "currency", "region", "unit"],
  },
  {
    label: "write",
    fields: [
      "checkoutPath",
      "writeReference",
      "writeAmount",
      "writeCurrency",
      "writeEmail",
      "writeRedirect",
      "redirectUrl",
      "link",
    ],
  },
  {
    label: "read",
    fields: [
      "lookupPath",
      "readReference",
      "readMerchant",
      "readStatus",
      "credentialCheckPath",
      "accountIdPath",
      "readAmount",
      "readCurrency",
      "paid",
      "pending",
      "failed",
    ],
  },
];
const examples: Partial<Record<Field, string>> = {
  docsUrl: "https://developer.example.com/docs",
  providerId: "my-shop.river",
  apiOrigin: "https://api.example.com",
  checkoutOrigin: "https://pay.example.com",
  checkoutPath: "/v1/payments",
  lookupPath: "/v1/payments/{reference}",
  credentialCheckPath: "/v1/balance",
  accountIdPath: "data.account_id",
  redirectUrl: "https://merchant.example/thanks",
  writeRedirect: "redirect_url",
  writeEmail: "customer.email",
};
type Hints = ReturnType<typeof importCustomPspOperations>;

export type SignedCopyPicker = {
  disabled: boolean;
  compare: (file: File, expectedDraft: string) => void;
};

export function CustomPspBuilder({ t: builder, signedCopy }: {
  t: BuilderText;
  signedCopy?: SignedCopyPicker;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const t: BuilderText = (key) => builder("custom." + key);
  // Empty optional fields are omitted so older mappings and exports stay byte-identical.
  function mappingText(value: Draft) {
    const { credentialCheckPath, accountIdPath, ...rest } = value;
    return JSON.stringify({
      ...rest,
      ...(credentialCheckPath.trim() ? { credentialCheckPath: credentialCheckPath.trim() } : {}),
      ...(accountIdPath.trim() ? { accountIdPath: accountIdPath.trim() } : {}),
    });
  }
  const [draft, setDraft] = useState<Draft>(() => ({ credentialCheckPath: "", accountIdPath: "", ...customPspSeed() }));
  const [hints, setHints] = useState<Hints>();
  const [preview, setPreview] = useState<ReturnType<typeof previewCustomPsp>>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const seq = useRef(0);
  function reset() {
    seq.current++;
    setPreview(undefined);
    setError("");
    setMessage("");
  }
  function update(next: Partial<CustomPsp>) {
    reset();
    setDraft((current) => ({ ...current, ...next }));
  }
  function field(name: Field) {
    const paths =
      name === "checkoutPath" ? hints?.writes : name === "lookupPath"
        ? hints?.reads
        : name === "credentialCheckPath"
          ? hints?.checks
          : undefined;
    const id = "custom-psp-" + name;
    return (
      <label
        key={name}
        className={
          name === "checkoutPath" || name === "lookupPath" || name === "docsUrl"
            ? "block min-w-0 col-span-full"
            : "block min-w-0"
        }
      >
        <span className="mb-1 block font-medium">{t(name)}</span>
        {name === "unit" ? (
          <select
            className="w-full rounded-md border border-border bg-background p-2"
            value={draft.unit}
            data-testid={id}
            onChange={(e) => update({ unit: e.target.value === "minor" ? "minor" : "major" })}
          >
            <option value="major">{t("major")}</option>
            <option value="minor">{t("minor")}</option>
          </select>
        ) : (
          <Input
            autoComplete="off"
            spellCheck={false}
            data-testid={id}
            value={draft[name]}
            placeholder={examples[name]}
            maxLength={350}
            list={paths?.length ? id + "-paths" : undefined}
            onChange={(e) => update({ [name]: e.target.value })}
          />
        )}
        {paths && (
          <datalist id={id + "-paths"}>
            {paths.map((p) => (
              <option value={p} key={p} />
            ))}
          </datalist>
        )}
      </label>
    );
  }
  async function load(file: File) {
    reset();
    const current = seq.current;
    try {
      if (file.size > 1048576) throw new Error("size");
      const text = await file.text();
      if (current !== seq.current) return;
      if (JSON.parse(text)?.openapi) {
        const operations = importCustomPspOperations(text);
        setHints(operations);
        setDraft((prev) => ({
          accountIdPath: "",
          ...customPspSeed(prev.docsUrl),
          apiOrigin: operations.origin,
          lookupPath: operations.reads.length === 1 ? operations.reads[0]! : "",
          checkoutPath: operations.writes.length === 1 ? operations.writes[0]! : "",
          credentialCheckPath: operations.checks.length === 1 ? operations.checks[0]! : "",
        }));
        setMessage(
          t("imported") + " GET " + operations.reads.length + " · POST " + operations.writes.length,
        );
      } else {
        const restored = parseCustomPsp(text);
        setHints(undefined);
        setDraft({ credentialCheckPath: "", accountIdPath: "", ...restored });
        setMessage(t("restored"));
      }
    } catch {
      if (current === seq.current) setError(t("badImport"));
    }
  }
  function test() {
    reset();
    try {
      const mapping = parseCustomPsp(mappingText(draft));
      if (inspectProviderDraft(encodeProviderDraft(customPspDefinition(mapping))).kind !== "ready")
        throw new Error("providerId");
      setPreview(previewCustomPsp(mapping));
    } catch (e) {
      const fieldName =
        e instanceof Error && Object.hasOwn(draft, e.message) ? e.message : "mapping";
      setError(t("check") + " " + t(fieldName));
    }
  }
  function save() {
    if (!preview) return;
    const m = parseCustomPsp(mappingText(draft));
    const a = document.createElement("a");
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(m, null, 2) + "\n"], { type: "application/json" }),
    );
    a.href = url;
    a.download = m.providerId + ".psp.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMessage(t("exported"));
  }
  return (
    <fieldset
      className="min-w-0 space-y-4 rounded-xl border border-border p-3"
      data-testid="custom-psp-form"
    >
      <legend className="px-1 font-medium">{t("title")}</legend>
      <p className="text-ui-sm text-foreground-subtle">{t("intro")}</p>
      {field("docsUrl")}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="custom-psp-start"
          onClick={() => {
            reset();
            setHints(undefined);
            const next = customPspSeed(draft.docsUrl.trim());
            setDraft({ credentialCheckPath: "", accountIdPath: "", ...next });
            setMessage(t(next.apiOrigin ? "template" : "manual"));
          }}
        >
          {t("start")}
        </Button>
        <label className="min-w-0 text-ui-sm">
          {t("import")}
          <input
            className="block max-w-full"
            type="file"
            accept=".json"
            data-testid="custom-psp-import"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void load(f);
            }}
          />
        </label>
      </div>
      {message && <p role="status">{message}</p>}
      {sections.map(({ label, fields }) => (
        <section className="space-y-2" key={label}>
          <h4 className="font-medium">{t(label)}</h4>
          <p className="text-ui-sm text-foreground-subtle">{t(label + "Hint")}</p>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
            {fields.map(field)}
          </div>
        </section>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" data-testid="custom-psp-preview" onClick={test}>
          {t("preview")}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={!preview}
          data-testid="custom-psp-export"
          onClick={save}
        >
          {t("export")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {preview && (
        <section className="space-y-2" data-testid="custom-psp-result">
          <h4 className="font-medium">{t("simulated")}</h4>
          <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-ui-sm">
            {JSON.stringify(preview, null, 2)}
          </pre>
          <p>{t("review")}</p>
          {signedCopy && (
            <div className="space-y-2 rounded-lg border border-border p-3">
              <h4 className="font-medium">{t("returned")}</h4>
              <p className="text-ui-sm text-foreground-subtle">{t("compareHint")}</p>
              <Button
                type="button"
                variant="outline"
                data-testid="custom-psp-compare"
                disabled={signedCopy.disabled}
                onClick={() => picker.current?.click()}
              >
                {t("compare")}
              </Button>
              <input
                hidden
                type="file"
                accept=".json,application/json"
                ref={picker}
                disabled={signedCopy.disabled}
                data-testid="custom-psp-signed"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file && !signedCopy.disabled) signedCopy.compare(file, mappingText(draft));
                }}
              />
            </div>
          )}
        </section>
      )}
    </fieldset>
  );
}
