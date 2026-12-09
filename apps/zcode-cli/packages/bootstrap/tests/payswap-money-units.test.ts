import { describe, expect, it } from "vitest";
import {
  PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS,
  payswapFromMinorUnits,
  payswapMinorUnitExponent,
  payswapToMinorUnits,
} from "@zcode/shared/payswap";

describe("ISO 4217 minor-unit conversion", () => {
  it("converts two-decimal currencies without changing the value", () => {
    expect(payswapToMinorUnits({ value: "50.00", currency: "USD" })).toEqual({
      ok: true,
      value: "5000",
    });
    expect(payswapToMinorUnits({ value: "12.34", currency: "EUR" })).toEqual({
      ok: true,
      value: "1234",
    });
    expect(payswapToMinorUnits({ value: "0.01", currency: "GBP" })).toEqual({
      ok: true,
      value: "1",
    });
    expect(payswapToMinorUnits({ value: "0.00", currency: "NGN" })).toEqual({
      ok: true,
      value: "0",
    });
  });

  it("does not multiply a zero-exponent currency by 100", () => {
    // 这是「差一百倍」事故的正中心：JPY 100 是 100 日元，不是 1 日元。
    expect(payswapToMinorUnits({ value: "100", currency: "JPY" })).toEqual({
      ok: true,
      value: "100",
    });
    expect(payswapToMinorUnits({ value: "100.0", currency: "JPY" })).toEqual({
      ok: true,
      value: "100",
    });
  });

  it("handles a three-exponent currency", () => {
    expect(payswapToMinorUnits({ value: "1.234", currency: "KWD" })).toEqual({
      ok: true,
      value: "1234",
    });
    expect(payswapToMinorUnits({ value: "1.2", currency: "KWD" })).toEqual({
      ok: true,
      value: "1200",
    });
  });

  it("converts the Paystack-corridor currencies (GHS/KES/ZAR, all exponent 2)", () => {
    // 2026-12-08 facts：Paystack 交易初始化枚举含 GHS/KES/ZAR —— 表外会把这些走廊
    // 的合法操作在触达 provider 之前拒掉（handoff §3）。
    expect(payswapToMinorUnits({ value: "12.34", currency: "GHS" })).toEqual({
      ok: true,
      value: "1234",
    });
    expect(payswapToMinorUnits({ value: "1500", currency: "KES" })).toEqual({
      ok: true,
      value: "150000",
    });
    expect(payswapToMinorUnits({ value: "99.99", currency: "ZAR" })).toEqual({
      ok: true,
      value: "9999",
    });
    expect(payswapFromMinorUnits("1234", "GHS")).toEqual({ ok: true, value: "12.34" });
    expect(payswapFromMinorUnits("150000", "KES")).toEqual({ ok: true, value: "1500.00" });
    expect(payswapFromMinorUnits("9999", "ZAR")).toEqual({ ok: true, value: "99.99" });
  });

  it("treats trailing zeros in corridor currencies as value-free", () => {
    expect(payswapToMinorUnits({ value: "12.30", currency: "GHS" })).toEqual({
      ok: true,
      value: "1230",
    });
    expect(payswapToMinorUnits({ value: "12.3", currency: "KES" })).toEqual({
      ok: true,
      value: "1230",
    });
  });

  it("keeps XOF out of the table until endpoint enum and account capability evidence agree", () => {
    // provider facts §1（2026-12-08）：Paystack 发布枚举未列 XOF —— 保持拒绝，
    // 绝不按「多数是 2」推断。
    expect(payswapMinorUnitExponent("XOF")).toBeNull();
    expect(payswapToMinorUnits({ value: "10.00", currency: "XOF" })).toEqual({
      ok: false,
      code: "currency_not_in_minor_unit_table",
    });
  });

  it("refuses a currency outside the table instead of assuming two decimals", () => {
    const result = payswapToMinorUnits({ value: "10.00", currency: "XYZ" });
    expect(result).toEqual({ ok: false, code: "currency_not_in_minor_unit_table" });
  });

  it("refuses more precision than the currency can express", () => {
    // 静默取整会凭空改变金额；必须拒绝。
    expect(payswapToMinorUnits({ value: "1.005", currency: "USD" })).toEqual({
      ok: false,
      code: "amount_has_more_precision_than_currency",
    });
    expect(payswapToMinorUnits({ value: "0.5", currency: "JPY" })).toEqual({
      ok: false,
      code: "amount_has_more_precision_than_currency",
    });
  });

  it("refuses non-decimal input", () => {
    expect(payswapToMinorUnits({ value: "5e3", currency: "USD" })).toEqual({
      ok: false,
      code: "amount_not_a_decimal",
    });
    expect(payswapToMinorUnits({ value: "", currency: "USD" })).toEqual({
      ok: false,
      code: "amount_not_a_decimal",
    });
  });

  it("strips leading zeros and normalizes negative zero", () => {
    expect(payswapToMinorUnits({ value: "007.50", currency: "USD" })).toEqual({
      ok: true,
      value: "750",
    });
    expect(payswapToMinorUnits({ value: "-0.00", currency: "USD" })).toEqual({
      ok: true,
      value: "0",
    });
  });

  it("round-trips every currency in the table", () => {
    for (const [currency, exponent] of Object.entries(PAYSWAP_ISO4217_MINOR_UNIT_EXPONENTS)) {
      const major = exponent === 0 ? "7" : `7.${"3".repeat(exponent)}`;
      const minor = payswapToMinorUnits({ value: major, currency });
      expect(minor.ok).toBe(true);
      if (!minor.ok) continue;
      const back = payswapFromMinorUnits(minor.value, currency);
      expect(back).toEqual({ ok: true, value: major });
    }
  });

  it("expresses minor units back into major units with padding", () => {
    expect(payswapFromMinorUnits("5", "USD")).toEqual({ ok: true, value: "0.05" });
    expect(payswapFromMinorUnits("5000", "USD")).toEqual({ ok: true, value: "50.00" });
    expect(payswapFromMinorUnits("100", "JPY")).toEqual({ ok: true, value: "100" });
    expect(payswapFromMinorUnits("1", "KWD")).toEqual({ ok: true, value: "0.001" });
    expect(payswapFromMinorUnits("0", "USD")).toEqual({ ok: true, value: "0.00" });
  });

  it("refuses a non-integer minor amount and an unknown currency", () => {
    expect(payswapFromMinorUnits("1.5", "USD")).toEqual({
      ok: false,
      code: "minor_units_not_an_integer",
    });
    expect(payswapFromMinorUnits("100", "XYZ")).toEqual({
      ok: false,
      code: "currency_not_in_minor_unit_table",
    });
  });

  it("reports the exponent per currency, and nothing for unknown ones", () => {
    expect(payswapMinorUnitExponent("USD")).toBe(2);
    expect(payswapMinorUnitExponent("JPY")).toBe(0);
    expect(payswapMinorUnitExponent("KWD")).toBe(3);
    expect(payswapMinorUnitExponent("GHS")).toBe(2);
    expect(payswapMinorUnitExponent("KES")).toBe(2);
    expect(payswapMinorUnitExponent("ZAR")).toBe(2);
    expect(payswapMinorUnitExponent("XYZ")).toBeNull();
  });

  it("refuses corridor-currency amounts with excessive precision", () => {
    expect(payswapToMinorUnits({ value: "1.005", currency: "ZAR" })).toEqual({
      ok: false,
      code: "amount_has_more_precision_than_currency",
    });
    expect(payswapToMinorUnits({ value: "0.001", currency: "GHS" })).toEqual({
      ok: false,
      code: "amount_has_more_precision_than_currency",
    });
  });
});
