const UQOR_PER_QOR = 1_000_000n;
const QOR_TO_USDT_RATE_NUMERATOR = 3_164n;
const QOR_TO_USDT_RATE_DENOMINATOR = 1_000_000n;
const NGN_PER_USDT = 1_500n;
const QUOTE_SCALE = UQOR_PER_QOR * QOR_TO_USDT_RATE_DENOMINATOR;

export const QOR_DEMO_RATE_LABEL = "Demo reference rate — indicative only";

export interface QorDemoQuote {
  qor: string;
  usdt: string;
  ngn: string;
}

function formatScaledDecimal(value: bigint, scale: bigint): string {
  const decimalPlaces = scale.toString().length - 1;
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimalPlaces, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function convertUqorToDemoQuote(amountBaseUnits: string): QorDemoQuote {
  if (typeof amountBaseUnits !== "string" || !/^\d+$/.test(amountBaseUnits)) {
    throw new Error("QOR amount must be a non-negative integer number of uqor.");
  }

  const uqor = BigInt(amountBaseUnits);
  const usdtNumerator = uqor * QOR_TO_USDT_RATE_NUMERATOR;
  const ngnNumerator = usdtNumerator * NGN_PER_USDT;

  return {
    qor: formatScaledDecimal(uqor, UQOR_PER_QOR),
    usdt: formatScaledDecimal(usdtNumerator, QUOTE_SCALE),
    ngn: formatScaledDecimal(ngnNumerator, QUOTE_SCALE),
  };
}

export function formatQorDemoQuote(amountBaseUnits: string): string {
  const quote = convertUqorToDemoQuote(amountBaseUnits);
  return `${quote.qor} QOR ≈ ${quote.usdt} USDT ≈ ₦${quote.ngn}`;
}
