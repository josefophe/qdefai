export const DIANA_CHAIN_ID = "qorechain-diana" as const;

export const DIANA_ASSETS = [
  { denom: "uqor", symbol: "QOR", name: "QOR", decimals: 6 },
  {
    denom: "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA",
    symbol: "fUSD",
    name: "fUSD",
    decimals: 6,
  },
  {
    denom: "erc20:0x02292293c13880a26242690eb70a0e42B8E91c28",
    symbol: "fETH",
    name: "fETH",
    decimals: 18,
  },
  {
    denom: "erc20:0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A",
    symbol: "fBTC",
    name: "fBTC",
    decimals: 8,
  },
] as const;

export type DianaAsset = (typeof DIANA_ASSETS)[number];
export type DianaAssetDenom = DianaAsset["denom"];
