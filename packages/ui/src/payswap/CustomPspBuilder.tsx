import { useRef, useState } from "react";
import {
  customPspSeed,
  customPspDefinition,
  encodeProviderDraft,
  inspectProviderDraft,
  importCustomPspOperations,
  parseCustomPsp,
  previewCustomPsp,
  customPspMappingText,
  customPspTemplate,
  customPspReviewExportText,
  parseCustomPspReviewExport,
  customPspRequestedLimitText,
  type CustomPsp,
  type CustomPspTemplateId,
} from "@zcode/shared/payswap-provider-draft";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { BuilderText } from "./AdapterDefinitionForm.js";
import { CustomPspGuidedSteps, downloadCustomPsp } from "./CustomPspGuidedSteps.js";

type Field = Exclude<keyof CustomPsp, "format">;
type Draft = CustomPsp & { credentialCheckPath: string; accountIdPath: string };
const sections: { label: string; fields: Field[] }[] = [
  { label: "identity", fields: ["providerId", "version", "apiOrigin", "checkoutOrigin", "currency", "region", "unit"] },
  {
    label: "write",
    fields: ["checkoutPath", "writeReference", "writeAmount", "writeCurrency", "writeEmail", "writeRedirect", "redirectUrl", "link"],
  },
  {
    label: "read",
    fields: ["lookupPath", "readReference", "readMerchant", "readStatus", "credentialCheckPath", "accountIdPath", "readAmount", "readCurrency", "paid", "pending", "failed", "missingPaymentMessage"],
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

const plainErrors: Record<string, string> = {
  docsUrl: "plainDocsUrl",
  providerId: "plainProviderId",
  version: "plainVersion",
  apiOrigin: "plainApiOrigin",
  checkoutOrigin: "plainCheckoutOrigin",
  currency: "plainCurrency",
  region: "plainRegion",
  checkoutPath: "plainCheckoutPath",
  lookupPath: "plainLookupPath",
  redirectUrl: "plainRedirect",
  credentialCheckPath: "plainKeyCheck",
  accountIdPath: "plainAccountId",
  mapping: "mapping",
  requestedLimits: "plainRequestedLimit",
  paid: "plainStatus",
};

function blank(): Draft {
  return { credentialCheckPath: "", accountIdPath: "", ...customPspSeed() };
}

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
  const [draft, setDraft] = useState<Draft>(blank);
  const [hints, setHints] = useState<Hints>();
  const [preview, setPreview] = useState<ReturnType<typeof previewCustomPsp>>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [unlisted, setUnlisted] = useState(false);
  const [providerName, setProviderName] = useState("");
  const [requestedLimit, setRequestedLimit] = useState("");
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
  function chooseTemplate(id: CustomPspTemplateId) {
    const template = customPspTemplate(id);
    if (!template) return;
    reset();
    setHints(undefined);
    setUnlisted(false);
    setRequestedLimit("");
    setProviderName(template.name);
    setDraft({ credentialCheckPath: "", accountIdPath: "", ...template.mapping });
    setMessage(t(id === "flutterwave" ? "template" : "paystackTemplate"));
    setStep(2);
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
      <label key={name} className={name === "checkoutPath" || name === "lookupPath" || name === "docsUrl" ? "block min-w-0 col-span-full" : "block min-w-0"}>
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
            value={draft[name] ?? ""}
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
        setRequestedLimit("");
        setHints(operations);
        setDraft((prev) => ({
          accountIdPath: "",
          ...customPspSeed(prev.docsUrl),
          apiOrigin: operations.origin,
          lookupPath: operations.reads.length === 1 ? operations.reads[0]! : "",
          checkoutPath: operations.writes.length === 1 ? operations.writes[0]! : "",
          credentialCheckPath: operations.checks.length === 1 ? operations.checks[0]! : "",
        }));
        setMessage(t("imported") + " GET " + operations.reads.length + " · POST " + operations.writes.length);
      } else {
        const restored = parseCustomPspReviewExport(text);
        setHints(undefined);
        setDraft({ credentialCheckPath: "", accountIdPath: "", ...restored.mapping });
        setRequestedLimit(restored.requestedLimits
          ? customPspRequestedLimitText(restored.requestedLimits)
          : "");
        setMessage(t("restored"));
      }
      setUnlisted(true);
      setProviderName("");
      setStep(2);
    } catch {
      if (current === seq.current) setError(t("badImport"));
    }
  }
  function test() {
    reset();
    try {
      const mapping = parseCustomPsp(customPspMappingText(draft));
      if (inspectProviderDraft(encodeProviderDraft(customPspDefinition(mapping))).kind !== "ready") throw new Error("providerId");
      customPspReviewExportText(mapping, requestedLimit);
      setPreview(previewCustomPsp(mapping));
      return true;
    } catch (e) {
      const fieldName = e instanceof Error && Object.hasOwn(draft, e.message) ? e.message : e instanceof Error ? e.message : "mapping";
      const plain = plainErrors[fieldName];
      setError(plain ? t(plain) : t("plainGeneric"));
      return false;
    }
  }
  function save() {
    if (!preview) return;
    downloadCustomPsp(parseCustomPsp(customPspMappingText(draft)), requestedLimit);
    setMessage(t("exported"));
  }
  function go(next: 1 | 2 | 3) {
    if (next === 3 && !test()) return;
    setStep(next);
  }
  const sourceTools = (
    <div className="space-y-3" data-testid="custom-psp-source-tools">
      <p className="text-ui-sm text-foreground-subtle" data-testid="custom-psp-technical-requirements">{t("guidedTechnicalRequirements")}</p>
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
            setRequestedLimit("");
            setDraft({ credentialCheckPath: "", accountIdPath: "", ...next });
            setProviderName(next.apiOrigin ? "Flutterwave" : "");
            setMessage(t(next.apiOrigin ? "template" : "manual"));
            setStep(2);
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
    </div>
  );
  return (
    <fieldset className="min-w-0 space-y-4 rounded-xl border border-border p-3" data-testid="custom-psp-form">
      <legend className="px-1 font-medium">{t("title")}</legend>
      <p className="text-ui-sm text-foreground-subtle">{t("intro")}</p>
      <CustomPspGuidedSteps
        t={t}
        draft={draft}
        step={step}
        providerName={providerName}
        requestedLimit={requestedLimit}
        unlisted={unlisted}
        onStep={go}
        onTemplate={chooseTemplate}
        onUnlisted={() => {
          setUnlisted(true);
          setProviderName("");
        }}
        onBasics={(next) => update(next)}
        onLimit={(value) => {
          reset();
          setRequestedLimit(value);
        }}
      />
      {step === 1 && unlisted && sourceTools}
      {step === 1 && unlisted && (
        <Button type="button" data-testid="custom-psp-unlisted-continue" onClick={() => setStep(2)}>
          {t("guidedContinue")}
        </Button>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {step >= 2 && (
        <>
          <details className="rounded-md border border-border p-3" data-testid="custom-psp-advanced">
            <summary className="cursor-pointer font-medium">{t("guidedAdvanced")}</summary>
            <div className="mt-3 space-y-4">
              {sourceTools}
              {sections.map(({ label, fields }) => (
                <section className="space-y-2" key={label}>
                  <h4 className="font-medium">{t(label)}</h4>
                  <p className="text-ui-sm text-foreground-subtle">{t(label + "Hint")}</p>
                  <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
                    {fields.map(field)}
                  </div>
                </section>
              ))}
              {step === 3 && <Button type="button" data-testid="custom-psp-preview" onClick={test}>{t("preview")}</Button>}
              {preview && (
                <section className="space-y-2" data-testid="custom-psp-result">
                  <h4 className="font-medium">{t("simulated")}</h4>
                  <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-ui-sm">{JSON.stringify(preview, null, 2)}</pre>
                  <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-ui-sm" data-testid="custom-psp-raw-mapping">
                    {customPspReviewExportText(parseCustomPsp(customPspMappingText(draft)), requestedLimit)}
                  </pre>
                </section>
              )}
            </div>
          </details>
          {step === 3 && <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={!preview} data-testid="custom-psp-export" onClick={save}>
              {t("export")}
            </Button>
          </div>}
          {step === 3 && preview && <p>{t("review")}</p>}
          {step === 3 && preview && signedCopy && (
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
                  if (file && !signedCopy.disabled) signedCopy.compare(file, customPspReviewExportText(parseCustomPsp(customPspMappingText(draft)), requestedLimit));
                }}
              />
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
