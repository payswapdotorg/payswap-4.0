/** Unsigned review metadata. Runtime bindings never contain this metadata. */
import { parseCustomPsp, CUSTOM_PSP_LIMIT, type CustomPsp } from "./custom-psp.js";
import { scanDocument } from "./provider-definition-scan.js";
import { payswapFromMinorUnits, payswapMinorUnitExponent, payswapToMinorUnits } from "./money-units.js";

export interface CustomPspRequestedLimits {
  readonly maxAmountMinor: string;
  readonly currency: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Convert the merchant's major-unit entry. Blank means the reviewer chooses the limit. */
export function customPspRequestedLimits(mapping: Pick<CustomPsp, "currency">, input: string): CustomPspRequestedLimits | undefined {
  const value = input.trim();
  if (!value) return undefined;
  const exponent = payswapMinorUnitExponent(mapping.currency);
  if (exponent === null || !/^\d{1,12}(?:\.\d{1,3})?$/.test(value)) throw new Error("requestedLimits");
  const minor = payswapToMinorUnits({ value, currency: mapping.currency });
  if (!minor.ok || !/^[1-9][0-9]{0,15}$/.test(minor.value)) throw new Error("requestedLimits");
  return { maxAmountMinor: minor.value, currency: mapping.currency };
}

/**
 * Add the requested limit to the unsigned export only.
 * With no requested limit, the exported bytes are the same as before.
 */
export function customPspReviewExportText(mapping: CustomPsp, requestedLimit = ""): string {
  const requestedLimits = customPspRequestedLimits(mapping, requestedLimit);
  return JSON.stringify({ ...mapping, ...(requestedLimits ? { requestedLimits } : {}) }, null, 2) + "\n";
}

/** Restore the major-unit text shown in the builder from unsigned review metadata. */
export function customPspRequestedLimitText(limits: CustomPspRequestedLimits): string {
  const converted = payswapFromMinorUnits(limits.maxAmountMinor, limits.currency);
  if (!converted.ok) return "";
  return converted.value.includes(".") ? converted.value.replace(/0+$/, "").replace(/\.$/, "") : converted.value;
}

/** Read unsigned exports for the builder or the reviewer. Runtime parsing remains strict. */
export function parseCustomPspReviewExport(text: string): {
  mapping: CustomPsp;
  requestedLimits?: CustomPspRequestedLimits;
} {
  if (text.length > CUSTOM_PSP_LIMIT) throw new Error("size");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Preserve the existing parser's errors for old exports.
    return { mapping: parseCustomPsp(text) };
  }
  if (!record(raw) || !Object.hasOwn(raw, "requestedLimits")) return { mapping: parseCustomPsp(text) };
  try {
    scanDocument(new TextEncoder().encode(text));
  } catch {
    throw new Error("json");
  }
  const { requestedLimits, ...rest } = raw;
  const mapping = parseCustomPsp(JSON.stringify(rest));
  if (
    !record(requestedLimits) ||
    Object.keys(requestedLimits).sort().join(",") !== "currency,maxAmountMinor" ||
    typeof requestedLimits.maxAmountMinor !== "string" ||
    !/^[1-9][0-9]{0,15}$/.test(requestedLimits.maxAmountMinor) ||
    requestedLimits.currency !== mapping.currency
  ) throw new Error("requestedLimits");
  return {
    mapping,
    requestedLimits: { maxAmountMinor: requestedLimits.maxAmountMinor, currency: mapping.currency },
  };
}
