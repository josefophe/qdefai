import { describe, expect, it } from "vitest";
import { formatAssetAmount } from "../../shared/formatAssetAmount";

describe("formatAssetAmount", () => {
  it.each([
    ["6 decimals", "1234567", 6, "QOR", "1.234567 QOR"],
    ["8 decimals", "12345678", 8, "fBTC", "0.12345678 fBTC"],
    ["18 decimals", "1", 18, "fETH", "0.000000000000000001 fETH"],
    ["zero", "0", 18, "fETH", "0 fETH"],
    ["whole amount", "100000000", 8, "fBTC", "1 fBTC"],
    ["large integer", "900719925474099312345678", 6, "QOR", "900719925474099312.345678 QOR"],
  ])("formats %s without losing precision", (_label, amount, decimals, symbol, expected) => {
    expect(formatAssetAmount(amount, decimals, symbol)).toBe(expected);
  });

  it("rejects non-canonical amounts and unsupported decimal counts", () => {
    expect(() => formatAssetAmount("01", 6, "QOR")).toThrow(
      "Asset amount must be a non-negative integer base-unit string.",
    );
    expect(() => formatAssetAmount("1", 19, "fETH")).toThrow(
      "Asset decimals are outside the supported range.",
    );
  });
});
