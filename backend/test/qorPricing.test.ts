import { describe, expect, it } from "vitest";
import {
  convertUqorToDemoQuote,
  formatQorDemoQuote,
} from "../../shared/qorPricing";

describe("indicative QOR demo pricing", () => {
  it("converts 1 QOR using the approved demo reference rates", () => {
    expect(convertUqorToDemoQuote("1000000")).toEqual({
      qor: "1",
      usdt: "0.003164",
      ngn: "4.746",
    });
  });

  it("converts 10 QOR without floating-point rounding", () => {
    expect(convertUqorToDemoQuote("10000000")).toEqual({
      qor: "10",
      usdt: "0.03164",
      ngn: "47.46",
    });
  });

  it("preserves small fractional QOR amounts", () => {
    expect(convertUqorToDemoQuote("1")).toEqual({
      qor: "0.000001",
      usdt: "0.000000003164",
      ngn: "0.000004746",
    });
  });

  it("formats precise equivalents without losing fractional precision", () => {
    expect(formatQorDemoQuote("1000001")).toBe(
      "1.000001 QOR ≈ 0.003164003164 USDT ≈ ₦4.746004746",
    );
    expect(formatQorDemoQuote("10000000")).toBe(
      "10 QOR ≈ 0.03164 USDT ≈ ₦47.46",
    );
  });

  it("converts zero", () => {
    expect(convertUqorToDemoQuote("0")).toEqual({
      qor: "0",
      usdt: "0",
      ngn: "0",
    });
  });

  it.each(["", "-1", "1.5", " 1000000", "1000000 "])(
    "rejects invalid uqor amount %j",
    (amount) => {
      expect(() => convertUqorToDemoQuote(amount)).toThrow(
        "QOR amount must be a non-negative integer number of uqor.",
      );
    },
  );
});
