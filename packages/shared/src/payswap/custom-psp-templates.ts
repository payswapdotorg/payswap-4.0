import { customPspSeed } from "./custom-psp-draft.js";
import type { CustomPsp } from "./custom-psp.js";
import { customPspRequestedLimits } from "./custom-psp-review-export.js";

export type CustomPspTemplateId = "flutterwave" | "paystack";

export interface CustomPspTemplate {
  readonly id: CustomPspTemplateId;
  readonly name: string;
  readonly docsUrl: string;
  readonly mapping: CustomPsp;
}

const flutterwaveDocs = "https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard";

// PayBridge Custom profile proven against Paystack test mode: hosted checkout plus verify-by-reference,
// and the no-input GET /balance key check. Data only; choosing a template grants no network access.
const paystack: CustomPsp = {
  format: "sandbox-https-json-v1",
  providerId: "paybridge.paystack-custom",
  version: "1.0.0",
  docsUrl: "https://paystack.com/docs/api/transaction/",
  apiOrigin: "https://api.paystack.co",
  checkoutOrigin: "https://checkout.paystack.com",
  currency: "GHS",
  region: "GH",
  unit: "minor",
  checkoutPath: "/transaction/initialize",
  lookupPath: "/transaction/verify/{reference}",
  writeReference: "reference",
  writeAmount: "amount",
  writeCurrency: "currency",
  writeEmail: "email",
  writeRedirect: "",
  redirectUrl: "",
  link: "data.authorization_url",
  readReference: "data.reference",
  readMerchant: "data.domain",
  readAmount: "data.amount",
  readCurrency: "data.currency",
  readStatus: "data.status",
  paid: "success",
  pending: "pending",
  failed: "failed",
  credentialCheckPath: "/balance",
};

export const CUSTOM_PSP_TEMPLATES: readonly CustomPspTemplate[] = [
  {
    id: "flutterwave",
    name: "Flutterwave",
    docsUrl: flutterwaveDocs,
    mapping: customPspSeed(flutterwaveDocs),
  },
  {
    id: "paystack",
    name: "Paystack",
    docsUrl: paystack.docsUrl,
    mapping: paystack,
  },
];

export function searchCustomPspTemplates(query: string): readonly CustomPspTemplate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return CUSTOM_PSP_TEMPLATES;
  return CUSTOM_PSP_TEMPLATES.filter((template) =>
    template.name.toLowerCase().includes(needle) || template.id.includes(needle),
  );
}

export function customPspTemplate(id: string): CustomPspTemplate | undefined {
  return CUSTOM_PSP_TEMPLATES.find((template) => template.id === id);
}

/** Same serialization the builder has always exported: empty optional fields are omitted. */
export function customPspMappingText(value: CustomPsp & { credentialCheckPath?: string; accountIdPath?: string }): string {
  const { credentialCheckPath, accountIdPath, ...rest } = value;
  if (rest.missingPaymentMessage === "") delete rest.missingPaymentMessage;
  return JSON.stringify({
    ...rest,
    ...(credentialCheckPath?.trim() ? { credentialCheckPath: credentialCheckPath.trim() } : {}),
    ...(accountIdPath?.trim() ? { accountIdPath: accountIdPath.trim() } : {}),
  });
}

export function customPspExportText(mapping: CustomPsp): string {
  return JSON.stringify(mapping, null, 2) + "\n";
}

export interface CustomPspReviewFacts {
  readonly providerName: string;
  readonly region: string;
  readonly currency: string;
  readonly limitText: string | null;
  readonly checksKeyWithoutPayment: boolean;
}

/** Plain facts for the review step. The requested limit is unsigned export metadata. */
export function customPspReviewFacts(
  mapping: CustomPsp,
  requestedLimit: string,
  providerName: string,
): CustomPspReviewFacts {
  const limit = requestedLimit.trim();
  let limitText: string | null = null;
  if (limit) {
    try {
      if (customPspRequestedLimits(mapping, limit)) limitText = mapping.currency + " " + limit;
    } catch {
      // Invalid values are reported when moving to the review step.
    }
  }
  return {
    providerName,
    region: mapping.region,
    currency: mapping.currency,
    limitText,
    checksKeyWithoutPayment: !!mapping.credentialCheckPath,
  };
}
