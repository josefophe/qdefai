import { DIANA_ASSETS, DIANA_CHAIN_ID, type DianaAssetDenom } from "../../shared/dianaAssets";
import type { RuntimeConfig } from "./config";
import { decodeQoreAddress } from "./config";
import type { BankCoin, DianaBalanceGateway } from "./chain";
import { ChainGatewayError } from "./errors";

const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BALANCE_REQUESTS_PER_SESSION = 30;

export interface AssetBalance {
  denom: DianaAssetDenom;
  symbol: string;
  name: string;
  decimals: number;
  amountBaseUnits: string;
}

export interface WalletBalanceResponse {
  chainId: typeof DIANA_CHAIN_ID;
  address: string;
  balances: AssetBalance[];
  fetchedAt: string;
}

export class BalanceServiceError extends Error {
  constructor(
    readonly statusCode: 400 | 429 | 502 | 503,
    message: string,
  ) {
    super(message);
    this.name = "BalanceServiceError";
  }
}

interface RateLimitWindow {
  startedAt: number;
  requestCount: number;
}

export class BalanceService {
  private readonly rateLimitWindows = new Map<string, RateLimitWindow>();

  constructor(
    private readonly config: Pick<RuntimeConfig, "chainId" | "merchantAddressBytes">,
    private readonly gateway: DianaBalanceGateway,
    private readonly now: () => number = Date.now,
  ) {}

  validateAddress(address: string): void {
    let addressBytes: Uint8Array;
    try {
      addressBytes = decodeQoreAddress(address);
    } catch {
      throw new BalanceServiceError(400, "A valid Diana qor address is required.");
    }
    if (addressBytes.length !== this.config.merchantAddressBytes) {
      throw new BalanceServiceError(400, "A valid Diana qor address is required.");
    }
  }

  async getBalances(address: string, rateLimitKey: string): Promise<WalletBalanceResponse> {
    this.validateAddress(address);
    if (!rateLimitKey) {
      throw new BalanceServiceError(400, "A valid web session is required.");
    }

    this.enforceRateLimit(rateLimitKey);
    if (this.config.chainId !== DIANA_CHAIN_ID) {
      throw new BalanceServiceError(503, "Diana network identity could not be verified.");
    }

    let network: string;
    try {
      network = await this.gateway.getNetwork();
    } catch (cause) {
      if (!(cause instanceof ChainGatewayError)) throw cause;
      throw new BalanceServiceError(503, "Diana network identity could not be verified.");
    }
    if (network !== DIANA_CHAIN_ID) {
      throw new BalanceServiceError(503, "Diana network identity could not be verified.");
    }

    let coins: BankCoin[];
    try {
      coins = await this.gateway.getAllBalances(address);
    } catch (cause) {
      if (!(cause instanceof ChainGatewayError)) throw cause;
      throw new BalanceServiceError(502, "Diana balances could not be retrieved completely.");
    }

    const amounts = new Map<DianaAssetDenom, string>(
      DIANA_ASSETS.map((asset) => [asset.denom, "0"]),
    );
    const supportedDenoms = new Map<string, DianaAssetDenom>(
      DIANA_ASSETS.map((asset) => [asset.denom, asset.denom]),
    );
    for (const coin of coins) {
      const denom = supportedDenoms.get(coin.denom);
      if (denom) amounts.set(denom, coin.amount);
    }

    return {
      chainId: DIANA_CHAIN_ID,
      address,
      balances: DIANA_ASSETS.map((asset) => ({
        ...asset,
        amountBaseUnits: amounts.get(asset.denom) ?? "0",
      })),
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  private enforceRateLimit(key: string): void {
    const now = this.now();
    for (const [sessionKey, window] of this.rateLimitWindows) {
      if (now - window.startedAt >= RATE_LIMIT_WINDOW_MS) {
        this.rateLimitWindows.delete(sessionKey);
      }
    }

    const current = this.rateLimitWindows.get(key);
    if (!current || now - current.startedAt >= RATE_LIMIT_WINDOW_MS) {
      this.rateLimitWindows.set(key, { startedAt: now, requestCount: 1 });
      return;
    }
    if (current.requestCount >= MAX_BALANCE_REQUESTS_PER_SESSION) {
      throw new BalanceServiceError(429, "Too many balance requests. Please wait before refreshing.");
    }
    current.requestCount += 1;
  }
}
