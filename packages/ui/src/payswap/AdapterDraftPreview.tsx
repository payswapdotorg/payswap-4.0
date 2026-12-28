import { CircleCheck, LockKeyhole } from "lucide-react";
import type { ProviderDraftExample } from "@zcode/shared/payswap-provider-draft";
import type { BuilderText } from "./AdapterDefinitionForm.js";

export function AdapterDraftPreview({
  examples,
  t,
}: {
  examples: ProviderDraftExample[];
  t: BuilderText;
}) {
  return (
    <div
      role="status"
      data-testid="adapter-preview"
      className="space-y-3 rounded-lg border border-border p-3"
    >
      <div>
        <h4 className="flex items-center gap-2 font-medium">
          <CircleCheck className="size-4 text-success" aria-hidden="true" />
          {t("passed")}
        </h4>
        <p className="mt-1 text-ui-sm text-foreground-subtle">{t("simulated")}</p>
      </div>
      {examples.map((example) => (
        <div key={example.operation} className="space-y-2 border-t border-border pt-3">
          <h5 className="font-medium">{t(example.operation)}</h5>
          <div className="grid gap-3 sm:grid-cols-2">
            {(["inputs", "outputs"] as const).map((side) => (
              <div key={side} className="min-w-0">
                <p className="mb-1 text-ui-sm text-foreground-subtle">
                  {t(side === "inputs" ? "request" : "result")}
                </p>
                <dl>
                  {Object.entries(example[side]).map(([field, value]) => (
                    <div key={field} className="flex flex-wrap justify-between gap-x-2 py-0.5">
                      <dt title={field}>{t(field)}</dt>
                      <dd className="break-all font-mono">
                        {value ?? (
                          <span className="inline-flex items-center gap-1 font-sans">
                            <LockKeyhole className="size-3" aria-hidden="true" />
                            {t("protected")}
                          </span>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
                {!Object.keys(example[side]).length && <p>{t("none")}</p>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
