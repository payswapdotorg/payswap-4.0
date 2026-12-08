/**
 * PaySwap — ISO 4217 minor-unit 指数与金额换算（**单一实现**）。
 *
 * 法则（normative）：
 * - **表外货币 = 拒绝**：换算方向不确定时绝不猜。一笔 12.34 被当成 1234 或 123400
 *   都是真实资金错误，因此未知货币返回 typed refusal，而不是默认 2。
 * - **精度不足 = 拒绝**，不是四舍五入：`1.005` USD 无法用 2 位小数表达，静默取整
 *   等于凭空改变金额。适配层必须拒绝，由上层要求调用方给出可表达金额。
 * - **无浮点**：全程字符串/BigInt。`Number` 在 >2^53 时静默丢精度。
 * - 指数表只收**已核验**条目（检索 2026-11-21：USD/EUR/GBP/NGN/CAD/AUD 2、JPY 0、
 *   KWD 3）。新增货币必须带来源与核验日期加入，不得按「多数是 2」推断。
 *
 * 该表原在 `providers/paypal/readAccountData.ts` 内私有；写适配层同样需要它，因此
 * 上移为唯一事实源（两份表漂移 = 同一个金额在两个 provider 走出不同数值）。
 */

import type { PayswapMoney } from "./parties.js";

export const PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS: Readonly<Record<string, number>> = {
  USD: 2,
  EUR: 2,
  GBP: 2,
  NGN: 2,
  CAD: 2,
  AUD: 2,
  JPY: 0,
  KWD: 3,
};

export const PAYSWAP_MONEY_CONVERSION_REFUSAL_CODES = [
  "currency_not_in_minor_unit_table",
  "amount_has_more_precision_than_currency",
  "amount_not_a_decimal",
  "minor_units_not_an_integer",
] as const;
export type PayswapMoneyConversionRefusalCode =
  (typeof PAYSWAP_MONEY_CONVERSION_REFUSAL_CODES)[number];

export type PayswapMoneyConversion =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly code: PayswapMoneyConversionRefusalCode };

export function payswapMinorUnitExponent(currency: string): number | null {
  return PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS[currency] ?? null;
}

/** 十进制主单位字符串 → provider 的整数最小单位字符串（无浮点、无取整）。 */
export function payswapToMinorUnits(money: PayswapMoney): PayswapMoneyConversion {
  const exponent = payswapMinorUnitExponent(money.currency);
  if (exponent === null) {
    return { ok: false, code: "currency_not_in_minor_unit_table" };
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(money.value);
  if (match === null) {
    return { ok: false, code: "amount_not_a_decimal" };
  }
  const sign = match[1] ?? "";
  const integer = match[2] ?? "0";
  // 尾零不携带数值：`100.0` 在 JPY 里就是 100，`1.20` 在 KWD 里就是 1.200。
  // 只有**非零**有效位超出货币位数时才是无法表达。
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  if (fraction.length > exponent) {
    // 丢弃有效数字等于改金额；必须由调用方改写成可表达的值。
    return { ok: false, code: "amount_has_more_precision_than_currency" };
  }
  const scaled = `${integer}${fraction.padEnd(exponent, "0")}`.replace(/^0+(?=\d)/, "");
  const zero = /^0*$/.test(scaled);
  return { ok: true, value: zero ? "0" : `${sign}${scaled}` };
}

/** 整数最小单位 → 十进制主单位字符串（用于读回金额的比较与展示）。 */
export function payswapFromMinorUnits(minor: string, currency: string): PayswapMoneyConversion {
  const exponent = payswapMinorUnitExponent(currency);
  if (exponent === null) {
    return { ok: false, code: "currency_not_in_minor_unit_table" };
  }
  const match = /^(-?)(\d+)$/.exec(minor);
  if (match === null) {
    return { ok: false, code: "minor_units_not_an_integer" };
  }
  const sign = match[1] ?? "";
  const digits = (match[2] ?? "0").replace(/^0+(?=\d)/, "");
  if (exponent === 0) {
    return { ok: true, value: `${sign}${digits}` };
  }
  const padded = digits.padStart(exponent + 1, "0");
  const integer = padded.slice(0, padded.length - exponent);
  const fraction = padded.slice(padded.length - exponent);
  return { ok: true, value: `${sign === "-" ? "-" : ""}${integer}.${fraction}` };
}
