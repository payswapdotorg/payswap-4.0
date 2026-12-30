/**
 * The rows a PaySwap authorization card shows (ui CONTRACT, "The card names what is approved").
 * Pure: the host's payload becomes the lines the merchant reads. With a presentation the
 * card speaks in the merchant's terms and shows no internal identifier — neither the
 * recipient's principal nor the account's id. Without one (a card issued before the law)
 * the component shows the projection rows as before.
 */
import type { PayswapAuthorizationCardPayload } from "@zcode/shared/payswap-approval-card";

export interface PayswapCardRow {
  readonly label: string;
  readonly value: string;
  readonly testId: string;
}

export type PayswapCardText = (key: string, values?: Record<string, string | number>) => string;

/** A purpose the catalogue has no label for is shown by its own code, never dropped. */
export function payswapPurposeLabel(code: string, text: PayswapCardText): string {
  const labelled = text("payswap.purpose." + code);
  return labelled === "payswap.purpose." + code ? code : labelled;
}

export function payswapCardHeadline(payload: PayswapAuthorizationCardPayload, text: PayswapCardText): string {
  const { amount, checkout } = payload.authorization;
  if (payload.presentation) {
    // A capture or refund names its action explicitly, never "Request".
    if (payload.presentation.action === "capture") return text("payswap.card.capture", { currency: amount.currency, value: amount.value });
    if (payload.presentation.action === "refund" || payload.presentation.original) return text("payswap.card.refund", { currency: amount.currency, value: amount.value });
    return text("payswap.card.request", { currency: amount.currency, value: amount.value });
  }
  return checkout
    ? text("payswap.card.receive", { currency: amount.currency, value: amount.value })
    : payload.summary;
}

/** The rows that follow the headline, in the order the merchant reads them. */
export function payswapCardRows(
  payload: PayswapAuthorizationCardPayload & { presentation: NonNullable<PayswapAuthorizationCardPayload["presentation"]> },
  text: PayswapCardText,
): readonly PayswapCardRow[] {
  const { amount, fees } = payload.authorization;
  const presentation = payload.presentation;
  return [
    { label: text("payswap.card.amount"), value: `${amount.value} ${amount.currency}`, testId: "payswap-card-amount" },
    { label: text("payswap.card.provider"), value: presentation.provider, testId: "payswap-card-provider" },
    { label: text("payswap.card.account"), value: presentation.account, testId: "payswap-card-account" },
    // The original payment a refund returns, in the reference the receipt already used.
    ...(presentation.original
      ? [{ label: text("payswap.card.original"), value: presentation.original, testId: "payswap-card-original" }]
      : []),
    ...(presentation.booking
      ? [{ label: text("payswap.card.booking"), value: presentation.booking, testId: "payswap-card-booking" }]
      : []),
    { label: text("payswap.card.purpose"), value: payswapPurposeLabel(presentation.purpose, text), testId: "payswap-card-purpose" },
    { label: text("payswap.card.maxFee"), value: `${amount.currency} ${fees.maxTotalFees}`, testId: "payswap-card-fee" },
    {
      label: text("payswap.card.environment"),
      value: text("payswap.card.environment." + presentation.environment),
      testId: "payswap-card-environment",
    },
    // The roadmap's card law: expiry is shown with the terms — the wall clock the
    // approval was issued with, in the merchant's own reading of it.
    {
      label: text("payswap.card.expires"),
      value: new Date(payload.authorization.expiresAt).toLocaleString(),
      testId: "payswap-card-expiry",
    },
  ];
}
