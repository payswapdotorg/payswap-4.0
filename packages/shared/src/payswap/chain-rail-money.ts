/**
 * PaySwap P8 — Exact token base-unit conversions against ISO 4217 accounting minor units.
 *
 * Follows the same discipline as money-units.ts: exact integer/BigInt arithmetic, zero
 * floating point, zero silent rounding, fail-closed on excess precision or unknown currency.
 */

import { payswapMinorUnitExponent } from "./money-units.js";

export type PayswapTokenMoneyErrorCode =
  | "invalid_token_decimals"
  | "amount_not_a_decimal"
  | "amount_has_more_precision_than_token"
  | "base_units_not_an_integer"
  | "currency_not_in_minor_unit_table"
  | "minor_units_not_an_integer"
  | "token_decimals_less_than_accounting_exponent"
  | "token_amount_not_representable_in_accounting_minor_units";

export type PayswapTokenMoneyConversion =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly code: PayswapTokenMoneyErrorCode };

function isValidDecimals(decimals: number): boolean {
  return typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18;
}

/** Decimal token string (e.g. "25.00" with 6 decimals) -> integer base units ("25000000"). */
export function payswapTokenDecimalToBaseUnits(
  decimal: string,
  decimals: number,
): PayswapTokenMoneyConversion {
  if (!isValidDecimals(decimals)) {
    return { ok: false, code: "invalid_token_decimals" };
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(decimal);
  if (match === null) {
    return { ok: false, code: "amount_not_a_decimal" };
  }
  const sign = match[1] ?? "";
  const integer = match[2] ?? "0";
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  if (fraction.length > decimals) {
    return { ok: false, code: "amount_has_more_precision_than_token" };
  }
  const scaled = `${integer}${fraction.padEnd(decimals, "0")}`.replace(/^0+(?=\d)/, "");
  const zero = /^0*$/.test(scaled);
  return { ok: true, value: zero ? "0" : `${sign}${scaled}` };
}

/** Integer token base units ("25000000" with 6 decimals) -> decimal string ("25.000000"). */
export function payswapTokenBaseUnitsToDecimal(
  baseUnits: string,
  decimals: number,
): PayswapTokenMoneyConversion {
  if (!isValidDecimals(decimals)) {
    return { ok: false, code: "invalid_token_decimals" };
  }
  const match = /^(-?)(\d+)$/.exec(baseUnits);
  if (match === null) {
    return { ok: false, code: "base_units_not_an_integer" };
  }
  const sign = match[1] ?? "";
  const digits = (match[2] ?? "0").replace(/^0+(?=\d)/, "");
  const isZero = /^0*$/.test(digits);
  if (decimals === 0) {
    return { ok: true, value: isZero ? "0" : `${sign}${digits}` };
  }
  const padded = digits.padStart(decimals + 1, "0");
  const integer = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals);
  return { ok: true, value: `${!isZero && sign === "-" ? "-" : ""}${integer}.${fraction}` };
}

/**
 * Exact 1:1 pegged accounting minor units -> token base units.
 * Example: USD "2500" (exponent 2) with USDC (6 decimals) -> "25000000".
 */
export function payswapAccountingMinorToTokenBaseUnits(
  amountMinor: string,
  accountingCurrency: string,
  assetDecimals: number,
): PayswapTokenMoneyConversion {
  if (!isValidDecimals(assetDecimals)) {
    return { ok: false, code: "invalid_token_decimals" };
  }
  const exponent = payswapMinorUnitExponent(accountingCurrency);
  if (exponent === null) {
    return { ok: false, code: "currency_not_in_minor_unit_table" };
  }
  if (assetDecimals < exponent) {
    return { ok: false, code: "token_decimals_less_than_accounting_exponent" };
  }
  if (!/^-?\d+$/.test(amountMinor)) {
    return { ok: false, code: "minor_units_not_an_integer" };
  }
  const scale = 10n ** BigInt(assetDecimals - exponent);
  const result = BigInt(amountMinor) * scale;
  return { ok: true, value: result.toString() };
}

/**
 * Exact token base units -> accounting minor units.
 * Refuses sub-minor-unit dust (non-zero remainder) rather than silently rounding.
 */
export function payswapTokenBaseUnitsToAccountingMinor(
  baseUnits: string,
  accountingCurrency: string,
  assetDecimals: number,
): PayswapTokenMoneyConversion {
  if (!isValidDecimals(assetDecimals)) {
    return { ok: false, code: "invalid_token_decimals" };
  }
  const exponent = payswapMinorUnitExponent(accountingCurrency);
  if (exponent === null) {
    return { ok: false, code: "currency_not_in_minor_unit_table" };
  }
  if (assetDecimals < exponent) {
    return { ok: false, code: "token_decimals_less_than_accounting_exponent" };
  }
  if (!/^-?\d+$/.test(baseUnits)) {
    return { ok: false, code: "base_units_not_an_integer" };
  }
  const scale = 10n ** BigInt(assetDecimals - exponent);
  const value = BigInt(baseUnits);
  if (value % scale !== 0n) {
    return { ok: false, code: "token_amount_not_representable_in_accounting_minor_units" };
  }
  return { ok: true, value: (value / scale).toString() };
}
