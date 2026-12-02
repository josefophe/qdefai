import { describe, expect, it, vi } from "vitest";
import {
  BANK_BALANCE_PAGE_SIZE,
  MAX_BANK_BALANCE_PAGES,
  RestChainGateway,
} from "../src/chain";

const REST_URL = "https://api-testnet.qore.host";
const RPC_URL = "https://rpc-testnet.qore.host";
const RECIPIENT = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";

describe("Diana REST gateway fixtures", () => {
  it("reads network identity from default_node_info.network", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ default_node_info: { network: "qorechain-diana" } }), { status: 200 }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getNetwork()).resolves.toBe("qorechain-diana");
    expect(fetcher).toHaveBeenCalledWith(
      `${REST_URL}/cosmos/base/tendermint/v1beta1/node_info`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("returns a successful Diana transaction response in the real REST shape", async () => {
    const txHash = "1CFB373EFA4BAF1928B6017E8FCF26DFD528F9A83DD83FE3E2DA8D41660EB8F7";
    const responseBody = {
      tx: {
        body: {
          messages: [
            {
              "@type": "/cosmos.bank.v1beta1.MsgSend",
              from_address: "qor12q0l47kk5ggjpgy8a9wmjdxgqsn5whvxtal0vq",
              to_address: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
              amount: [{ denom: "uqor", amount: "10000" }],
            },
          ],
          memo: "qdefai-order-07921f244353ba1e31188f72c8ae6c7e",
          extension_options: [
            {
              "@type": "/qorechain.pqc.v1.PQCHybridSignature",
              algorithm_id: 1,
              pqc_signature: Buffer.alloc(4627, 7).toString("base64"),
            },
          ],
          non_critical_extension_options: [],
        },
      },
      tx_response: {
        txhash: txHash,
        height: "11031442",
        code: 0,
        events: [
          {
            type: "pqc_hybrid_verify",
            attributes: [
              { key: "address", value: "qor12q0l47kk5ggjpgy8a9wmjdxgqsn5whvxtal0vq" },
              { key: "algorithm_id", value: "dilithium5" },
              { key: "status", value: "verified" },
            ],
          },
        ],
      },
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(responseBody), { status: 200 }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getTransaction(txHash)).resolves.toEqual(responseBody);
    expect(fetcher).toHaveBeenCalledWith(
      `${REST_URL}/cosmos/tx/v1beta1/txs/${txHash}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("returns pending only for an HTTP 404 transaction lookup", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getTransaction("A".repeat(64))).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledWith(
      `${REST_URL}/cosmos/tx/v1beta1/txs/${"A".repeat(64)}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("fails closed when the node-info identity field is absent", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ node_info: { network: "qorechain-diana" } }), { status: 200 }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getNetwork()).rejects.toThrow(
      "QoreChain node-info response did not contain default_node_info.network.",
    );
  });

  it("reads the RPC node identity from status before searching", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ result: { node_info: { network: "qorechain-diana" } } }), {
        status: 200,
      }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getRpcNetwork()).resolves.toBe("qorechain-diana");
    expect(fetcher).toHaveBeenCalledWith(
      `${RPC_URL}/status`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reads the network and latest block data from the configured RPC status endpoint", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            node_info: { network: "qorechain-diana" },
            sync_info: {
              latest_block_height: "12345",
              latest_block_time: "2026-12-01T10:20:30Z",
            },
          },
        }),
        { status: 200 },
      ),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getRpcStatus()).resolves.toEqual({
      network: "qorechain-diana",
      latestBlockHeight: "12345",
      latestBlockTime: "2026-12-01T10:20:30Z",
    });
    expect(fetcher).toHaveBeenCalledWith(
      `${RPC_URL}/status`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("rejects malformed latest block data from RPC status", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            node_info: { network: "qorechain-diana" },
            sync_info: { latest_block_height: "unknown", latest_block_time: "not-a-time" },
          },
        }),
        { status: 200 },
      ),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getRpcStatus()).rejects.toThrow(
      "QoreChain RPC status response did not contain a valid latest block height.",
    );
  });

  it("reports RPC status timeouts explicitly", async () => {
    const timeout = Object.assign(new Error("timeout detail"), { name: "TimeoutError" });
    const gateway = new RestChainGateway(
      REST_URL,
      RPC_URL,
      vi.fn<typeof fetch>().mockRejectedValue(timeout),
    );

    await expect(gateway.getRpcStatus()).rejects.toThrow(
      "QoreChain RPC status request timed out.",
    );
  });

  it("searches recipient events with the documented paginated query", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            total_count: "1",
            txs: [{ hash: "a".repeat(64), height: "123", tx: "encoded", tx_result: {} }],
          },
        }),
        { status: 200 },
      ),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 2, 50)).resolves.toEqual({
      totalCount: 1,
      hashes: ["A".repeat(64)],
    });
    const [calledUrl, options] = fetcher.mock.calls[0] ?? [];
    const url = new URL(String(calledUrl));
    expect(url.origin).toBe(RPC_URL);
    expect(url.pathname).toBe("/tx_search");
    expect(url.searchParams.get("query")).toBe(`"transfer.recipient='${RECIPIENT}'"`);
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("per_page")).toBe("50");
    expect(url.searchParams.get("order_by")).toBe("asc");
    expect(options).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("fails closed on malformed search pages and page sizes above the documented limit", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ result: { total_count: 1, txs: null } }), { status: 200 }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 1, 100)).rejects.toThrow(
      "QoreChain transaction search returned a malformed or oversized page.",
    );
    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 1, 101)).rejects.toThrow(
      "QoreChain transaction search pagination is out of range.",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("classifies rejected search requests without retaining raw fetch errors", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed: private detail"));
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 4, 100)).rejects.toMatchObject({
      message: "Could not reach Diana transaction search endpoint.",
      diagnostic: { category: "NETWORK_ERROR", pageNumber: 4 },
    });
  });

  it("classifies transaction-search timeouts separately from network failures", async () => {
    const timeout = Object.assign(new Error("timeout detail"), { name: "TimeoutError" });
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(timeout);
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 3, 100)).rejects.toMatchObject({
      message: "Diana transaction search request timed out.",
      diagnostic: { category: "REQUEST_TIMEOUT", pageNumber: 3 },
    });
  });

  it("records non-success search HTTP status without including the request URL", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 2, 100)).rejects.toMatchObject({
      message: "Diana transaction search returned an HTTP error.",
      diagnostic: { category: "HTTP_ERROR", pageNumber: 2, httpStatus: 503 },
    });
  });

  it("classifies invalid search JSON without preserving parser details", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("{", { status: 200 }));
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 5, 100)).rejects.toMatchObject({
      message: "Diana transaction search endpoint returned invalid JSON.",
      diagnostic: { category: "INVALID_JSON", pageNumber: 5 },
    });
  });

  it("classifies malformed transaction-search response structures", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ result: { total_count: "not-a-count", txs: [] } }), {
        status: 200,
      }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.searchTransactionsByRecipient(RECIPIENT, 6, 100)).rejects.toMatchObject({
      message: "QoreChain transaction search returned an invalid total_count.",
      diagnostic: { category: "INVALID_RESPONSE_SHAPE", pageNumber: 6 },
    });
  });

  it("reads a complete single-page bank balance response, including an empty balance list", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ balances: [], pagination: { next_key: null, total: "0" } }),
        { status: 200 },
      ),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).resolves.toEqual([]);
    const [calledUrl, options] = fetcher.mock.calls[0] ?? [];
    const url = new URL(String(calledUrl));
    expect(url.pathname).toBe(`/cosmos/bank/v1beta1/balances/${RECIPIENT}`);
    expect(url.searchParams.get("pagination.limit")).toBe(String(BANK_BALANCE_PAGE_SIZE));
    expect(url.searchParams.has("pagination.key")).toBe(false);
    expect(options).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("retrieves every bank-balance page and treats cursors as opaque URL-encoded values", async () => {
    const cursor = "opaque+/cursor==";
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!url.searchParams.has("pagination.key")) {
        return new Response(
          JSON.stringify({
            balances: [{ denom: "uqor", amount: "900719925474099312345" }],
            pagination: { next_key: cursor },
          }),
          { status: 200 },
        );
      }
      expect(url.searchParams.get("pagination.key")).toBe(cursor);
      return new Response(
        JSON.stringify({
          balances: [{ denom: "erc20:CaseSensitive", amount: "42" }],
          pagination: { next_key: null },
        }),
        { status: 200 },
      );
    });
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).resolves.toEqual([
      { denom: "uqor", amount: "900719925474099312345" },
      { denom: "erc20:CaseSensitive", amount: "42" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects repeated cursors rather than looping", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(
        JSON.stringify({ balances: [], pagination: { next_key: "repeat" } }),
        { status: 200 },
      ),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance pagination repeated a cursor.",
      diagnostic: { category: "PAGINATION_INCONSISTENCY", pageNumber: 2 },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["missing pagination", { balances: [] }],
    ["missing next cursor field", { balances: [], pagination: {} }],
    ["malformed coin", { balances: [{ denom: "uqor", amount: "-1" }], pagination: { next_key: null } }],
    ["empty denom", { balances: [{ denom: "", amount: "1" }], pagination: { next_key: null } }],
    ["numeric amount", { balances: [{ denom: "uqor", amount: 1 }], pagination: { next_key: null } }],
  ])("rejects a malformed balance page (%s)", async (_label, payload) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(payload), { status: 200 }),
    );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).rejects.toBeInstanceOf(Error);
  });

  it("rejects duplicate denominations across pages", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balances: [{ denom: "uqor", amount: "1" }], pagination: { next_key: "next" } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balances: [{ denom: "uqor", amount: "2" }], pagination: { next_key: null } }),
          { status: 200 },
        ),
      );
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balances contained a duplicate denomination.",
      diagnostic: { category: "INVALID_RESPONSE_SHAPE", pageNumber: 2 },
    });
  });

  it("fails safely on HTTP errors, invalid JSON and timeouts", async () => {
    const httpGateway = new RestChainGateway(
      REST_URL,
      RPC_URL,
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })),
    );
    await expect(httpGateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance endpoint returned an HTTP error.",
      diagnostic: { category: "HTTP_ERROR", httpStatus: 503 },
    });

    const jsonGateway = new RestChainGateway(
      REST_URL,
      RPC_URL,
      vi.fn<typeof fetch>().mockResolvedValue(new Response("{", { status: 200 })),
    );
    await expect(jsonGateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance endpoint returned invalid JSON.",
      diagnostic: { category: "INVALID_JSON" },
    });

    const timeout = Object.assign(new Error("private timeout detail"), { name: "TimeoutError" });
    const timeoutGateway = new RestChainGateway(
      REST_URL,
      RPC_URL,
      vi.fn<typeof fetch>().mockRejectedValue(timeout),
    );
    await expect(timeoutGateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance request timed out.",
      diagnostic: { category: "REQUEST_TIMEOUT" },
    });
  });

  it("never returns partial balances when a later page fails", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ balances: [{ denom: "uqor", amount: "1" }], pagination: { next_key: "next" } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance endpoint returned an HTTP error.",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails rather than returning an incomplete result at the page limit", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(
        JSON.stringify({ balances: [], pagination: { next_key: `cursor-${fetcher.mock.calls.length}` } }),
        { status: 200 },
      );
    });
    const gateway = new RestChainGateway(REST_URL, RPC_URL, fetcher);

    await expect(gateway.getAllBalances(RECIPIENT)).rejects.toMatchObject({
      message: "Diana bank balance pagination exceeded the page limit.",
      diagnostic: { category: "SCAN_LIMIT_REACHED", pageNumber: MAX_BANK_BALANCE_PAGES },
    });
    expect(fetcher).toHaveBeenCalledTimes(MAX_BANK_BALANCE_PAGES);
  });
});
