import { ShieldCheck } from "lucide-react";
import type { PayswapAdapterReview, PayswapAdapterResponse } from "@zcode/shared/payswap";
import type { BuilderText } from "./AdapterDefinitionForm.js";

type Review = Extract<PayswapAdapterResponse, { kind: "review" }>;

function describe(release: PayswapAdapterReview, t: BuilderText, field: BuilderText) {
  return new Map<string, string>([
    ["service", release.service],
    ["publisher", release.publisher],
    ["provider", release.providerId],
    ["version", release.version + " · " + t("revision") + " " + release.revision],
    ["mode", release.simulated ? t("simulation") : t("sandbox")],
    ["domains", release.domains.join(", ") || t("offline")],
    ...(release.customSetup ? [
      ["keyDestination", release.customSetup.origin],
      ["evidence", t(release.customSetup.evidence === "key" ? "keyOnly"
        : release.customSetup.evidence === "reference" ? "customNeedReference" : "customNeedOwner")],
    ] as [string, string][] : []),
    ["destinations", release.destinations.join(", ")],
    ["regions", release.regions.join(", ")],
    ["scopes", release.scopes.join(", ") || "—"],
    [release.paymentLimit ? "paymentLimit" : "limit", release.paymentLimit ?? release.maxAmountMinor ?? t("readOnly")],
    ["expiry", release.expiresAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")],
    ...release.operations.map(
      (op) =>
        [
          op.operation,
          [
            t("sends") + " · " + (op.inputs.map(field).join(", ") || "—"),
            t("receives") + " · " + (op.outputs.map(field).join(", ") || "—"),
          ].join("\n"),
        ] as [string, string],
    ),
  ]);
}

export function AdapterReviewDetails({
  review,
  t,
  field,
}: {
  review: Review;
  t: BuilderText;
  field: BuilderText;
}) {
  const { current, previous } = review;
  const incoming = describe(current, t, field);
  const prior = previous ? describe(previous, t, field) : null;
  const checkout = "collections.create";
  const fields = new Set([...incoming.keys(), ...(prior?.keys() ?? [])]);
  return (
    <div data-testid="adapter-review" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-2 font-medium">
          <ShieldCheck className="size-4 text-success" aria-hidden="true" />
          {t("verified")} · {current.service}
        </h4>
        <span className="rounded-md bg-surface px-2 py-1 text-ui-sm">
          {current.simulated ? t("simulation") : t("sandbox")}
        </span>
      </div>
      {review.replacing && !prior && <p role="alert">{t("oldUnavailable")}</p>}
      <p className="rounded-md bg-surface p-3 font-medium">
        {t(
          incoming.has(checkout)
            ? prior && !prior.has(checkout)
              ? "addsCheckout"
              : "allowsCheckout"
            : prior?.has(checkout)
              ? "dropsCheckout"
              : "lookupOnly",
        )}
      </p>
      <table className="w-full table-fixed text-left text-ui-sm">
        <thead className="text-foreground-subtle">
          <tr>
            <th className="w-1/4 py-2 font-medium">{t("permission")}</th>
            {prior && <th className="px-2 font-medium">{t("before")}</th>}
            <th className="px-2 font-medium">{t(prior ? "after" : "requested")}</th>
          </tr>
        </thead>
        <tbody>
          {[...fields].map((key) => {
            const changed = prior && prior.get(key) !== incoming.get(key);
            return (
              <tr
                key={key}
                className={"border-t border-border align-top " + (changed ? "bg-surface" : "")}
              >
                <th scope="row" className="break-words py-2 pr-1 font-medium">
                  {t(key)}
                  {changed && (
                    <span className="block text-ui-sm text-foreground-subtle">{t("changed")}</span>
                  )}
                </th>
                {prior && (
                  <td className="break-words whitespace-pre-line p-2 text-foreground-subtle">
                    {prior.get(key) ?? "—"}
                  </td>
                )}
                <td className="break-words whitespace-pre-line p-2">
                  {incoming.get(key) ?? t("removed")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <details className="text-ui-sm text-foreground-subtle">
        <summary className="cursor-pointer">{t("fingerprints")}</summary>
        <dl className="mt-2 space-y-2">
          {current.operations.map((op) => (
            <div key={op.profile}>
              <dt>{op.profile}</dt>
              <dd className="break-all font-mono">
                {op.inputs.join(", ")} → {op.outputs.join(", ")}
              </dd>
            </div>
          ))}
          {(["definitionDigest", "policyDigest", "bindingDigest"] as const).map((key) => (
            <div key={key}>
              <dt>{t(key)}</dt>
              <dd className="break-all font-mono">{current[key]}</dd>
            </div>
          ))}
        </dl>
      </details>
      <p className="rounded-lg bg-surface p-3 text-ui-sm">{t("consent")}</p>
    </div>
  );
}
