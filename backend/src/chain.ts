import { ChainGatewayError, type DianaSearchDiagnostic } from "./errors";

export interface ChainGateway {
  getNetwork(): Promise<string>;
  getRpcNetwork(): Promise<string>;
  getTransaction(txHash: string): Promise<unknown | null>;
  searchTransactionsByRecipient(
    recipient: string,
    page: number,
    perPage: number,
  ): Promise<TransactionSearchPage>;
}

export interface BankCoin {
  denom: string;
  amount: string;
}

export interface DianaBalanceGateway {
  getNetwork(): Promise<string>;
  getAllBalances(address: string): Promise<BankCoin[]>;
}

export interface TransactionSearchPage {
  totalCount: number;
  hashes: string[];
}

export interface RpcNetworkStatus {
  network: string;
  latestBlockHeight: string;
  latestBlockTime: string;
}

export const MAX_TX_SEARCH_PAGE_SIZE = 100;
export const BANK_BALANCE_PAGE_SIZE = 100;
export const MAX_BANK_BALANCE_PAGES = 20;
const BANK_BALANCE_REQUEST_TIMEOUT_MS = 10_000;
const BANK_BALANCE_QUERY_TIMEOUT_MS = 60_000;

async function readJson(
  response: Response,
  description: string,
  diagnostic?: Omit<DianaSearchDiagnostic, "category">,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    throw new ChainGatewayError(
      diagnostic
        ? `${description} returned invalid JSON.`
        : `${description} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      diagnostic ? { ...diagnostic, category: "INVALID_JSON" } : undefined,
    );
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTotalCount(
  value: unknown,
  diagnostic?: Omit<DianaSearchDiagnostic, "category">,
): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ChainGatewayError(
      "QoreChain transaction search returned an invalid total_count.",
      diagnostic ? { ...diagnostic, category: "INVALID_RESPONSE_SHAPE" } : undefined,
    );
  }
  return parsed;
}

function bankBalancePage(
  value: unknown,
  pageNumber: number,
): { balances: BankCoin[]; nextKey: string | null } {
  const body = record(value);
  const pagination = record(body?.pagination);
  if (!body || !Array.isArray(body.balances) || !pagination) {
    throw new ChainGatewayError("Diana bank balances returned a malformed response.", {
      category: "INVALID_RESPONSE_SHAPE",
      pageNumber,
    });
  }

  const balances = body.balances.map((rawCoin) => {
    const coin = record(rawCoin);
    if (
      !coin ||
      typeof coin.denom !== "string" ||
      coin.denom.length === 0 ||
      typeof coin.amount !== "string" ||
      !/^(0|[1-9]\d*)$/.test(coin.amount)
    ) {
      throw new ChainGatewayError("Diana bank balances returned a malformed coin.", {
        category: "INVALID_RESPONSE_SHAPE",
        pageNumber,
      });
    }
    return { denom: coin.denom, amount: coin.amount };
  });

  const nextKey = pagination.next_key;
  if (nextKey === null) return { balances, nextKey: null };
  if (typeof nextKey !== "string" || nextKey.length === 0) {
    throw new ChainGatewayError("Diana bank balances returned a malformed pagination cursor.", {
      category: "INVALID_RESPONSE_SHAPE",
      pageNumber,
    });
  }
  return { balances, nextKey };
}

export class RestChainGateway implements ChainGateway, DianaBalanceGateway {
  constructor(
    private readonly restUrl: string,
    private readonly rpcUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async getNetwork(): Promise<string> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.restUrl}/cosmos/base/tendermint/v1beta1/node_info`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ChainGatewayError(
        `Could not reach the configured QoreChain REST endpoint: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!response.ok) throw new ChainGatewayError(`QoreChain node-info request failed (HTTP ${response.status}).`);

    const body = await readJson(response, "QoreChain node-info endpoint");
    if (
      body === null ||
      typeof body !== "object" ||
      !("default_node_info" in body) ||
      body.default_node_info === null ||
      typeof body.default_node_info !== "object" ||
      !("network" in body.default_node_info) ||
      typeof body.default_node_info.network !== "string"
    ) {
      throw new ChainGatewayError("QoreChain node-info response did not contain default_node_info.network.");
    }
    return body.default_node_info.network;
  }

  async getRpcNetwork(): Promise<string> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.rpcUrl}/status`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ChainGatewayError(
        `Could not reach the configured QoreChain RPC endpoint: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!response.ok) throw new ChainGatewayError(`QoreChain RPC status request failed (HTTP ${response.status}).`);

    const body = record(await readJson(response, "QoreChain RPC status endpoint"));
    const result = record(body?.result);
    const nodeInfo = record(result?.node_info);
    if (typeof nodeInfo?.network !== "string") {
      throw new ChainGatewayError("QoreChain RPC status response did not contain result.node_info.network.");
    }
    return nodeInfo.network;
  }

  async getRpcStatus(): Promise<RpcNetworkStatus> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.rpcUrl}/status`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      const timedOut =
        cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
      throw new ChainGatewayError(
        timedOut
          ? "QoreChain RPC status request timed out."
          : "Could not reach the configured QoreChain RPC endpoint.",
      );
    }
    if (!response.ok) {
      throw new ChainGatewayError(`QoreChain RPC status request failed (HTTP ${response.status}).`);
    }

    const body = record(await readJson(response, "QoreChain RPC status endpoint"));
    const result = record(body?.result);
    const nodeInfo = record(result?.node_info);
    const syncInfo = record(result?.sync_info);
    const network = nodeInfo?.network;
    const latestBlockHeight = syncInfo?.latest_block_height;
    const latestBlockTime = syncInfo?.latest_block_time;
    if (typeof network !== "string" || network.length === 0) {
      throw new ChainGatewayError("QoreChain RPC status response did not contain result.node_info.network.");
    }
    if (typeof latestBlockHeight !== "string" || !/^\d+$/.test(latestBlockHeight)) {
      throw new ChainGatewayError("QoreChain RPC status response did not contain a valid latest block height.");
    }
    if (
      typeof latestBlockTime !== "string" ||
      !Number.isFinite(Date.parse(latestBlockTime))
    ) {
      throw new ChainGatewayError("QoreChain RPC status response did not contain a valid latest block time.");
    }
    return { network, latestBlockHeight, latestBlockTime };
  }

  async getTransaction(txHash: string): Promise<unknown | null> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.restUrl}/cosmos/tx/v1beta1/txs/${txHash}`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ChainGatewayError(
        `Could not retrieve the transaction from QoreChain: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    if (response.status === 404) return null;
    if (!response.ok) throw new ChainGatewayError(`QoreChain transaction request failed (HTTP ${response.status}).`);
    return readJson(response, "QoreChain transaction endpoint");
  }

  async getAllBalances(address: string): Promise<BankCoin[]> {
    const endpoint = `${this.restUrl}/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}`;
    const coins: BankCoin[] = [];
    const seenDenoms = new Set<string>();
    const seenCursors = new Set<string>();
    const deadline = Date.now() + BANK_BALANCE_QUERY_TIMEOUT_MS;
    let cursor: string | null = null;

    for (let pageNumber = 1; pageNumber <= MAX_BANK_BALANCE_PAGES; pageNumber += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new ChainGatewayError("Diana bank balance query timed out.", {
          category: "REQUEST_TIMEOUT",
          pageNumber,
        });
      }
      const url = new URL(endpoint);
      url.searchParams.set("pagination.limit", String(BANK_BALANCE_PAGE_SIZE));
      if (cursor !== null) url.searchParams.set("pagination.key", cursor);

      let response: Response;
      try {
        response = await this.fetcher(url.toString(), {
          signal: AbortSignal.timeout(Math.min(BANK_BALANCE_REQUEST_TIMEOUT_MS, remainingMs)),
        });
      } catch (cause) {
        const timedOut =
          cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
        throw new ChainGatewayError(
          timedOut
            ? "Diana bank balance request timed out."
            : "Could not reach the Diana bank balance endpoint.",
          {
            category: timedOut ? "REQUEST_TIMEOUT" : "NETWORK_ERROR",
            pageNumber,
          },
        );
      }
      if (!response.ok) {
        throw new ChainGatewayError("Diana bank balance endpoint returned an HTTP error.", {
          category: "HTTP_ERROR",
          pageNumber,
          httpStatus: response.status,
        });
      }

      let rawPage: unknown;
      try {
        rawPage = await response.json();
      } catch {
        throw new ChainGatewayError("Diana bank balance endpoint returned invalid JSON.", {
          category: "INVALID_JSON",
          pageNumber,
        });
      }
      const parsedPage = bankBalancePage(rawPage, pageNumber);
      if (parsedPage.balances.length > BANK_BALANCE_PAGE_SIZE) {
        throw new ChainGatewayError("Diana bank balance endpoint returned an oversized page.", {
          category: "INVALID_RESPONSE_SHAPE",
          pageNumber,
        });
      }

      for (const coin of parsedPage.balances) {
        if (seenDenoms.has(coin.denom)) {
          throw new ChainGatewayError("Diana bank balances contained a duplicate denomination.", {
            category: "INVALID_RESPONSE_SHAPE",
            pageNumber,
          });
        }
        seenDenoms.add(coin.denom);
        coins.push(coin);
      }

      if (parsedPage.nextKey === null) return coins;
      if (seenCursors.has(parsedPage.nextKey)) {
        throw new ChainGatewayError("Diana bank balance pagination repeated a cursor.", {
          category: "PAGINATION_INCONSISTENCY",
          pageNumber,
        });
      }
      seenCursors.add(parsedPage.nextKey);
      if (pageNumber === MAX_BANK_BALANCE_PAGES) {
        throw new ChainGatewayError("Diana bank balance pagination exceeded the page limit.", {
          category: "SCAN_LIMIT_REACHED",
          pageNumber,
        });
      }
      cursor = parsedPage.nextKey;
    }

    throw new ChainGatewayError("Diana bank balance pagination did not complete.", {
      category: "SCAN_LIMIT_REACHED",
    });
  }

  async searchTransactionsByRecipient(
    recipient: string,
    page: number,
    perPage: number,
  ): Promise<TransactionSearchPage> {
    if (!/^qor1[a-z0-9]+$/.test(recipient)) {
      throw new ChainGatewayError("QoreChain transaction search recipient is malformed.");
    }
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(perPage) ||
      perPage < 1 ||
      perPage > MAX_TX_SEARCH_PAGE_SIZE
    ) {
      throw new ChainGatewayError("QoreChain transaction search pagination is out of range.");
    }

    const params = new URLSearchParams({
      query: `"transfer.recipient='${recipient}'"`,
      page: String(page),
      per_page: String(perPage),
      order_by: "asc",
    });
    let response: Response;
    try {
      response = await this.fetcher(`${this.rpcUrl}/tx_search?${params.toString()}`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      const timedOut = cause instanceof Error && cause.name === "TimeoutError";
      throw new ChainGatewayError(
        timedOut
          ? "Diana transaction search request timed out."
          : "Could not reach Diana transaction search endpoint.",
        {
          category: timedOut ? "REQUEST_TIMEOUT" : "NETWORK_ERROR",
          pageNumber: page,
        },
      );
    }
    if (!response.ok) {
      throw new ChainGatewayError("Diana transaction search returned an HTTP error.", {
        category: "HTTP_ERROR",
        pageNumber: page,
        httpStatus: response.status,
      });
    }

    const pageDiagnostic = { pageNumber: page };
    const body = record(
      await readJson(response, "Diana transaction search endpoint", pageDiagnostic),
    );
    const result = record(body?.result);
    if (!result) {
      throw new ChainGatewayError("Diana transaction search response did not contain result.", {
        ...pageDiagnostic,
        category: "INVALID_RESPONSE_SHAPE",
      });
    }
    const totalCount = readTotalCount(result.total_count, pageDiagnostic);
    const rawTransactions = result.txs;
    if (rawTransactions === null && totalCount === 0) return { totalCount, hashes: [] };
    if (!Array.isArray(rawTransactions) || rawTransactions.length > perPage) {
      throw new ChainGatewayError(
        "QoreChain transaction search returned a malformed or oversized page.",
        { ...pageDiagnostic, category: "INVALID_RESPONSE_SHAPE" },
      );
    }

    const hashes = rawTransactions.map((transaction) => {
      const tx = record(transaction);
      if (typeof tx?.hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(tx.hash)) {
        throw new ChainGatewayError(
          "QoreChain transaction search returned a malformed transaction hash.",
          { ...pageDiagnostic, category: "INVALID_RESPONSE_SHAPE" },
        );
      }
      return tx.hash.toUpperCase();
    });
    return { totalCount, hashes };
  }
}
