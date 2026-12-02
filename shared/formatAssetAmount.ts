const BASE_UNIT_PATTERN = /^(0|[1-9]\d*)$/;
const MAX_ASSET_DECIMALS = 18;

export function formatAssetAmount(
  amountBaseUnits: string,
  decimals: number,
  symbol: string,
): string {
  if (!BASE_UNIT_PATTERN.test(amountBaseUnits)) {
    throw new Error("Asset amount must be a non-negative integer base-unit string.");
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    throw new Error("Asset decimals are outside the supported range.");
  }
  if (!symbol.trim()) throw new Error("Asset symbol is required.");

  const amount = BigInt(amountBaseUnits);
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  if (decimals === 0) return `${whole} ${symbol}`;

  const fraction = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction} ${symbol}` : `${whole} ${symbol}`;
}
