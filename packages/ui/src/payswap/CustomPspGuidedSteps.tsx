import { useMemo, useState } from "react";
import {
  customPspReviewExportText,
  type CustomPsp,
  customPspReviewFacts,
  customPspTemplate,
  searchCustomPspTemplates,
  type CustomPspTemplateId,
} from "@zcode/shared/payswap-provider-draft";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { BuilderText } from "./AdapterDefinitionForm.js";

type Draft = {
  region: string;
  currency: string;
  credentialCheckPath?: string;
  writeRedirect: string;
  redirectUrl: string;
  providerId: string;
};

export function CustomPspGuidedSteps({
  t,
  draft,
  step,
  providerName,
  requestedLimit,
  onStep,
  onTemplate,
  onUnlisted,
  onBasics,
  onLimit,
  unlisted,
}: {
  t: BuilderText;
  draft: Draft;
  step: 1 | 2 | 3;
  providerName: string;
  requestedLimit: string;
  unlisted: boolean;
  onStep: (step: 1 | 2 | 3) => void;
  onTemplate: (id: CustomPspTemplateId) => void;
  onUnlisted: () => void;
  onBasics: (next: { region?: string; currency?: string; redirectUrl?: string }) => void;
  onLimit: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const matches = useMemo(() => searchCustomPspTemplates(query), [query]);
  const facts = customPspReviewFacts(draft as never, requestedLimit, providerName);
  return (
    <div className="min-w-0 space-y-4" data-testid="custom-psp-guided">
      <ol className="flex flex-wrap gap-2 text-ui-sm" aria-label={t("guidedSteps")}>
        {([1, 2, 3] as const).map((n) => (
          <li
            key={n}
            aria-current={step === n ? "step" : undefined}
            className={step === n ? "rounded-md bg-muted px-2 py-1 font-medium" : "rounded-md px-2 py-1 text-foreground-subtle"}
          >
            {t("guidedStep" + n)}
          </li>
        ))}
      </ol>
      {step === 1 && (
        <section className="space-y-3" data-testid="custom-psp-step-provider">
          <h4 className="font-medium">{t("guidedChoose")}</h4>
          <label className="block min-w-0">
            <span className="mb-1 block font-medium">{t("guidedSearch")}</span>
            <Input
              value={query}
              data-testid="custom-psp-template-search"
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("guidedSearchHint")}
            />
          </label>
          <ul className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
            {matches.map((template) => (
              <li key={template.id}>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full justify-start"
                  data-testid={"custom-psp-template-" + template.id}
                  onClick={() => onTemplate(template.id)}
                >
                  {template.name}
                </Button>
              </li>
            ))}
          </ul>
          {matches.length === 0 && <p role="status">{t("guidedNoMatch")}</p>}
          <Button type="button" variant="outline" data-testid="custom-psp-unlisted" onClick={onUnlisted}>
            {t("guidedUnlisted")}
          </Button>
          {unlisted && <p className="text-ui-sm text-foreground-subtle">{t("guidedUnlistedHint")}</p>}
        </section>
      )}
      {step === 2 && (
        <section className="space-y-3" data-testid="custom-psp-step-basics">
          <h4 className="font-medium">{t("guidedBasics")}</h4>
          <p className="text-ui-sm text-foreground-subtle">{t("guidedBasicsHint")}</p>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
            <label className="block min-w-0">
              <span className="mb-1 block font-medium">{t("guidedRegion")}</span>
              <Input
                value={draft.region}
                data-testid="custom-psp-guided-region"
                maxLength={2}
                autoComplete="off"
                onChange={(e) => onBasics({ region: e.target.value.toUpperCase() })}
              />
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block font-medium">{t("guidedCurrency")}</span>
              <Input
                value={draft.currency}
                data-testid="custom-psp-guided-currency"
                maxLength={3}
                autoComplete="off"
                onChange={(e) => onBasics({ currency: e.target.value.toUpperCase() })}
              />
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block font-medium">{t("guidedLimit")}</span>
              <Input
                value={requestedLimit}
                data-testid="custom-psp-guided-limit"
                inputMode="decimal"
                autoComplete="off"
                placeholder={t("guidedLimitHint")}
                onChange={(e) => onLimit(e.target.value)}
              />
            </label>
          </div>
          {draft.writeRedirect && (
            <label className="block min-w-0 space-y-1">
              <span className="font-medium">{t("redirectUrl")}</span>
              <Input value={draft.redirectUrl} type="url" data-testid="custom-psp-guided-redirect"
                autoComplete="off" spellCheck={false} placeholder="https://merchant.example/thanks"
                onChange={(e) => onBasics({ redirectUrl: e.target.value })} />
              <span className="block text-ui-sm text-foreground-subtle">{t("returnHint")}</span>
            </label>
          )}
          <p className="text-ui-sm text-foreground-subtle">{t("guidedLimitNote")}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => onStep(1)}>{t("guidedBack")}</Button>
            <Button type="button" data-testid="custom-psp-to-review" onClick={() => onStep(3)}>{t("guidedReview")}</Button>
          </div>
        </section>
      )}
      {step === 3 && (
        <section className="space-y-3" data-testid="custom-psp-step-review">
          <h4 className="font-medium">{t("guidedReviewTitle")}</h4>
          <div className="space-y-2 rounded-md border border-border p-3" data-testid="custom-psp-summary">
            <p>{t("guidedSummaryFor")} {facts.providerName || t("guidedYourProvider")} · {facts.region} · {facts.currency}</p>
            <p className="font-medium">{t("guidedCan")}</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                {facts.limitText
                  ? t("guidedCanCheckoutLimit") + " " + facts.limitText + "."
                  : t("guidedCanCheckout")}
              </li>
              <li>{t("guidedCanCheck")}</li>
              {facts.checksKeyWithoutPayment && <li>{t("guidedCanKey")}</li>}
            </ul>
            <p className="font-medium">{t("guidedCannot")}</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>{t("guidedCannotRefund")}</li>
              <li>{t("guidedCannotLive")}</li>
            </ul>
            <p className="text-ui-sm text-foreground-subtle">{t("guidedLimitNote")}</p>
          </div>
          <Button type="button" variant="outline" onClick={() => onStep(2)}>{t("guidedBack")}</Button>
        </section>
      )}
    </div>
  );
}

export function downloadCustomPsp(mapping: CustomPsp, requestedLimit: string) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(new Blob([customPspReviewExportText(mapping, requestedLimit)], { type: "application/json" }));
  a.href = url;
  a.download = mapping.providerId + ".psp.json";
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export { customPspTemplate };
