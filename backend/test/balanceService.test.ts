import { toBech32 } from "@cosmjs/encoding";
import { describe, expect, it, vi } from "vitest";
import { DIANA_ASSETS, DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import type { BankCoin, DianaBalanceGateway } from "../src/chain";
import { BalanceService, BalanceServiceError } from "../src/balanceService";
import type { RuntimeConfig } from "../src/config";
import { ChainGatewayError } from "../src/errors";

const ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x33));
const CONFIG: Pick<RuntimeConfig, "chainId" | "merchantAddressBytes"> = {
  chainId: DIANA_CHAIN_ID,
  merchantAddressBytes: 20,
};
const FETCHED_AT = Date.UTC(2026, 11, 2, 10, 0, 0);

function makeGateway(
  options: { network?: string; coins?: BankCoin[]; networkError?: Error; error?: Error } = {},
): DianaBalanceGateway & { getNetwork: ReturnType<typeof vi.fn>; getAllBalances: ReturnType<typeof vi.fn> } {
  return {
    getNetwork: vi.fn(async () => {
      if (options.networkError) throw options.networkError;
      return options.network ?? DIANA_CHAIN_ID;
    }),
    getAllBalances: vi.fn(async () => {
      if (options.error) throw options.error;
      return options.coins ?? [];
    }),
  };
}

describe("Diana asset registry and balance service", () => {
  it("defines the exact four supported denoms and decimals", () => {
    expect(DIANA_ASSETS).toEqual([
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
    ]);
  });

  it("maps exact case-sensitive denoms, preserves large amounts, and excludes unsupported denoms", async () => {
    const coins: BankCoin[] = [
      { denom: "uqor", amount: "900719925474099312345" },
      { denom: DIANA_ASSETS[1].denom, amount: "1000001" },
      { denom: DIANA_ASSETS[2].denom, amount: "123456789012345678901234" },
      { denom: DIANA_ASSETS[3].denom, amount: "42" },
      { denom: "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963Ca", amount: "88" },
      { denom: "unknown-token", amount: "123" },
    ];
    const gateway = makeGateway({ coins });
    const service = new BalanceService(CONFIG, gateway, () => FETCHED_AT);

    const response = await service.getBalances(ADDRESS, "browser-session");

    expect(response).toEqual({
      chainId: DIANA_CHAIN_ID,
      address: ADDRESS,
      fetchedAt: new Date(FETCHED_AT).toISOString(),
      balances: [
        { ...DIANA_ASSETS[0], amountBaseUnits: "900719925474099312345" },
        { ...DIANA_ASSETS[1], amountBaseUnits: "1000001" },
        { ...DIANA_ASSETS[2], amountBaseUnits: "123456789012345678901234" },
        { ...DIANA_ASSETS[3], amountBaseUnits: "42" },
      ],
    });
    expect(gateway.getNetwork).toHaveBeenCalledOnce();
    expect(gateway.getAllBalances).toHaveBeenCalledExactlyOnceWith(ADDRESS);
  });

  it("represents missing supported assets as zero, including an empty wallet response", async () => {
    const service = new BalanceService(CONFIG, makeGateway(), () => FETCHED_AT);

    const response = await service.getBalances(ADDRESS, "browser-session");

    expect(response.balances).toHaveLength(4);
    expect(response.balances.map((asset) => asset.amountBaseUnits)).toEqual(["0", "0", "0", "0"]);
  });

  it.each([
    ["bad checksum", `${ADDRESS.slice(0, -1)}${ADDRESS.endsWith("q") ? "p" : "q"}`],
    ["wrong HRP", toBech32("cosmos", new Uint8Array(20).fill(0x33))],
    ["wrong address length", toBech32("qor", new Uint8Array(21).fill(0x33))],
  ])("rejects an invalid address (%s) before querying the chain", async (_label, address) => {
    const gateway = makeGateway();
    const service = new BalanceService(CONFIG, gateway);

    await expect(service.getBalances(address, "browser-session")).rejects.toMatchObject({
      name: "BalanceServiceError",
      statusCode: 400,
      message: "A valid Diana qor address is required.",
    });
    expect(gateway.getNetwork).not.toHaveBeenCalled();
    expect(gateway.getAllBalances).not.toHaveBeenCalled();
  });

  it("refuses a response when the REST endpoint does not identify as Diana", async () => {
    const gateway = makeGateway({ network: "qorechain-mainnet" });
    const service = new BalanceService(CONFIG, gateway);

    await expect(service.getBalances(ADDRESS, "browser-session")).rejects.toMatchObject({
      name: "BalanceServiceError",
      statusCode: 503,
      message: "Diana network identity could not be verified.",
    });
    expect(gateway.getAllBalances).not.toHaveBeenCalled();
  });

  it("sanitizes network and incomplete balance-gateway errors", async () => {
    const networkGateway = makeGateway({
      networkError: new ChainGatewayError("internal URL and network detail"),
    });
    const networkService = new BalanceService(CONFIG, networkGateway);
    await expect(networkService.getBalances(ADDRESS, "network-session")).rejects.toMatchObject({
      statusCode: 503,
      message: "Diana network identity could not be verified.",
    });

    const balanceGateway = makeGateway({
      error: new ChainGatewayError("internal URL and pagination detail"),
    });
    const balanceService = new BalanceService(CONFIG, balanceGateway);
    await expect(balanceService.getBalances(ADDRESS, "balance-session")).rejects.toMatchObject({
      statusCode: 502,
      message: "Diana balances could not be retrieved completely.",
    });
  });

  it("limits repeated balance requests per browser session", async () => {
    const gateway = makeGateway();
    const service = new BalanceService(CONFIG, gateway, () => FETCHED_AT);

    for (let attempt = 0; attempt < 30; attempt += 1) {
      await service.getBalances(ADDRESS, "same-session");
    }

    await expect(service.getBalances(ADDRESS, "same-session")).rejects.toBeInstanceOf(
      BalanceServiceError,
    );
    expect(gateway.getAllBalances).toHaveBeenCalledTimes(30);
  });
});
