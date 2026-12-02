import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiResponseError,
  createOrder,
  createTelegramLinkChallenge,
  getNetworkStatus,
  getWalletBalances,
  getCurrentPaymentAttempt,
  hasCurrentPaymentTerms,
  listOrders,
  recoverPaymentAttempt,
  reservePaymentAttempt,
  verifyRecordedPaymentAttempt,
} from "../src/api";
import { DIANA_ASSETS, DIANA_CHAIN_ID } from "../../shared/dianaAssets";

const INTENT_ID = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
const ATTEMPT_ID = "f96a1c96-b7a2-42d2-bf82-71bcf31f4ab3";
const QORE_ADDRESS = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";

const VALID_ORDER = {
  id: "c485f2d7-f96c-450e-a3fb-e7f285f5f526",
  serviceId: "airtime",
  serviceCode: "airtime",
  serviceName: "Airtime",
  category: "airtime",
  status: "pending_payment",
  amountBaseUnits: "10000",
  denom: "uqor",
  createdAt: 1,
  updatedAt: 1,
  paymentIntent: {
    id: INTENT_ID,
    orderId: "c485f2d7-f96c-450e-a3fb-e7f285f5f526",
    recipient: QORE_ADDRESS,
    denom: "uqor",
    amountBaseUnits: "10000",
    chainId: "qorechain-diana",
    memo: "qdefai-order-0123456789abcdef0123456789abcdef",
    expiresAt: 1000,
    status: "open",
    txHash: null,
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("order-list API response validation", () => {
  it("accepts the complete backend order-list contract", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ orders: [VALID_ORDER] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(listOrders()).resolves.toEqual([VALID_ORDER]);
  });

  it("accepts backend service details needed for an Airtime checkout review", async () => {
    const order = {
      ...VALID_ORDER,
      serviceDetails: {
        recipientPhone: "2348135678912",
        operatorName: "MTN Nigeria",
        amountNgn: "500.00",
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ orders: [order] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(listOrders()).resolves.toEqual([order]);
  });

  it("accepts legacy memo values within an otherwise valid order history", async () => {
    const legacyOrder = {
      ...VALID_ORDER,
      id: "legacy-order-existing",
      category: "legacy",
      paymentIntent: {
        ...VALID_ORDER.paymentIntent,
        id: "legacy-intent-existing",
        orderId: "legacy-order-existing",
        memo: "existing-memo",
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ orders: [VALID_ORDER, legacyOrder] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(listOrders()).resolves.toEqual([VALID_ORDER, legacyOrder]);
  });

  it.each([
    ["denomination", { denom: "uold", paymentIntent: { ...VALID_ORDER.paymentIntent, denom: "uold" } }],
    ["chain ID", { paymentIntent: { ...VALID_ORDER.paymentIntent, chainId: "qorechain-old" } }],
  ])("accepts historical orders with an alternate %s in order history", async (_label, overrides) => {
    const historicalOrder = { ...VALID_ORDER, ...overrides };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ orders: [VALID_ORDER, historicalOrder] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(listOrders()).resolves.toEqual([VALID_ORDER, historicalOrder]);
    expect(hasCurrentPaymentTerms(historicalOrder)).toBe(false);
  });

  it("accepts the generated memo format for a newly created order", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ order: VALID_ORDER }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(createOrder("csrf-value", "airtime")).resolves.toEqual(VALID_ORDER);
  });

  it.each([
    ["memo", { paymentIntent: { ...VALID_ORDER.paymentIntent, memo: "memo-open" } }],
    [
      "denomination",
      {
        denom: "uold",
        paymentIntent: { ...VALID_ORDER.paymentIntent, denom: "uold" },
      },
    ],
    ["chain ID", { paymentIntent: { ...VALID_ORDER.paymentIntent, chainId: "qorechain-old" } }],
  ])("rejects a newly created order with a non-current %s", async (_label, overrides) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ order: { ...VALID_ORDER, ...overrides } }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(createOrder("csrf-value", "airtime")).rejects.toThrow(
      "Backend returned an invalid order-creation response.",
    );
  });

  it.each([
    ["missing orders", {}],
    ["null orders", { orders: null }],
    ["object orders", { orders: {} }],
    ["malformed entries", { orders: [null] }],
    ["missing order identifier", { orders: [{ ...VALID_ORDER, id: undefined }] }],
    [
      "zero payment amount",
      {
        orders: [
          {
            ...VALID_ORDER,
            amountBaseUnits: "0",
            paymentIntent: { ...VALID_ORDER.paymentIntent, amountBaseUnits: "0" },
          },
        ],
      },
    ],
    [
      "non-positive or non-canonical payment amount",
      {
        orders: [
          {
            ...VALID_ORDER,
            amountBaseUnits: "01",
            paymentIntent: { ...VALID_ORDER.paymentIntent, amountBaseUnits: "01" },
          },
        ],
      },
    ],
    [
      "mismatched payment amounts",
      {
        orders: [
          {
            ...VALID_ORDER,
            paymentIntent: { ...VALID_ORDER.paymentIntent, amountBaseUnits: "10001" },
          },
        ],
      },
    ],
    ["empty payment recipient", { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, recipient: " " } }] }],
    [
      "invalid Qore payment recipient",
      { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, recipient: "qor1invalid" } }] },
    ],
    ["mismatched denominations", { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, denom: "uatom" } }] }],
    ["empty order denomination", { orders: [{ ...VALID_ORDER, denom: "" }] }],
    ["empty payment-intent denomination", { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, denom: "" } }] }],
    ["empty chain ID", { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, chainId: "" } }] }],
    ["expiry before order creation", { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, expiresAt: 1 } }] }],
    ["inconsistent paid statuses", { orders: [{ ...VALID_ORDER, status: "paid" }] }],
    [
      "missing payment intent identifier",
      { orders: [{ ...VALID_ORDER, paymentIntent: { ...VALID_ORDER.paymentIntent, id: undefined } }] },
    ],
    ["missing required order fields", { orders: [{ id: VALID_ORDER.id }] }],
    ["unexpected response shape", { data: { orders: [VALID_ORDER] } }],
  ])("rejects %s instead of treating it as an empty order list", async (_label, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(listOrders()).rejects.toThrow("Backend returned an invalid order-list response.");
  });
});

describe("authenticated API clients", () => {
  it("requests and validates four exact Diana asset balances with the CSRF token", async () => {
    const balanceResponse = {
      chainId: DIANA_CHAIN_ID,
      address: QORE_ADDRESS,
      fetchedAt: "2026-12-02T10:00:00.000Z",
      balances: DIANA_ASSETS.map((asset, index) => ({
        ...asset,
        amountBaseUnits: ["1000000", "0", "1", "1234"][index],
      })),
    };
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(balanceResponse), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getWalletBalances("csrf-value", QORE_ADDRESS)).resolves.toEqual(balanceResponse);
    expect(fetchMock).toHaveBeenCalledWith("/api/wallet/balances", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "csrf-value",
      },
      body: JSON.stringify({ address: QORE_ADDRESS }),
    });
  });

  it("rejects malformed or out-of-registry Diana balance responses", async () => {
    const invalid = {
      chainId: DIANA_CHAIN_ID,
      address: QORE_ADDRESS,
      fetchedAt: "2026-12-02T10:00:00.000Z",
      balances: DIANA_ASSETS.map((asset, index) => ({
        ...asset,
        denom: index === 0 ? "UQOR" : asset.denom,
        amountBaseUnits: "0",
      })),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(invalid), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(getWalletBalances("csrf-value", QORE_ADDRESS)).rejects.toThrow(
      "Backend returned an invalid Diana wallet-balance response.",
    );
  });

  it("requests Telegram link challenges through the CSRF-protected bodyless endpoint", async () => {
    const challenge = "A".repeat(43);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ challenge, expiresAt: 1_800_000_600_000 }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(createTelegramLinkChallenge("csrf-value")).resolves.toEqual({
      challenge,
      expiresAt: 1_800_000_600_000,
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/telegram/link-challenges", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-csrf-token": "csrf-value" },
    });
  });

  it("rejects malformed Telegram challenge responses and preserves API errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ challenge: "short", expiresAt: 1 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(createTelegramLinkChallenge("csrf-value")).rejects.toThrow(
      "Backend returned an invalid Telegram link-challenge response.",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Too many active challenges." }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(createTelegramLinkChallenge("csrf-value")).rejects.toMatchObject({
      name: "ApiResponseError",
      statusCode: 429,
      message: "Too many active challenges.",
    });
  });

  it("reads network status without a session or network override", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          configuredNetwork: "Diana testnet",
          configuredChainId: "qorechain-diana",
          connectivity: "connected",
          verifiedChainId: "qorechain-diana",
          latestBlockHeight: "12345",
          latestBlockTime: "2026-12-01T10:20:30Z",
          lastSuccessfulCheckAt: 1_800_000_000_000,
          message: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getNetworkStatus()).resolves.toMatchObject({
      configuredNetwork: "Diana testnet",
      connectivity: "connected",
      latestBlockHeight: "12345",
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/network/status", {
      credentials: "same-origin",
    });
  });

  it("rejects network status for a chain other than Diana", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            configuredNetwork: "Diana testnet",
            configuredChainId: "qorechain-diana",
            connectivity: "connected",
            verifiedChainId: "qorechain-vladi",
            latestBlockHeight: "12345",
            latestBlockTime: "2026-12-01T10:20:30Z",
            lastSuccessfulCheckAt: 1_800_000_000_000,
            message: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(getNetworkStatus()).rejects.toThrow(
      "Backend returned an invalid network-status response.",
    );
  });

  it("uses the authenticated CSRF-protected reservation contract", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          created: true,
          attempt: {
            id: ATTEMPT_ID,
            paymentIntentId: INTENT_ID,
            status: "reserved",
            txHash: null,
            createdAt: 1,
            updatedAt: 1,
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await reservePaymentAttempt("csrf-value", INTENT_ID, ATTEMPT_ID);

    expect(fetchMock).toHaveBeenCalledWith(
      `/api/payment-intents/${INTENT_ID}/attempts`,
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": "csrf-value",
        },
        body: JSON.stringify({ attemptId: ATTEMPT_ID }),
      }),
    );
  });

  it("treats only the endpoint's not-found response as no current attempt", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Payment attempt was not found." }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(getCurrentPaymentAttempt(INTENT_ID)).resolves.toBeNull();
  });

  it("does not turn backend unavailability into an absent attempt", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Service unavailable." }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(getCurrentPaymentAttempt(INTENT_ID)).rejects.toThrow("Service unavailable.");
  });

  it("resumes verification through the existing attempt without sending a transaction", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          verification: { status: "pending", txHash: "A".repeat(64) },
          attempt: {
            id: ATTEMPT_ID,
            paymentIntentId: INTENT_ID,
            status: "pending",
            txHash: "A".repeat(64),
            createdAt: 1,
            updatedAt: 2,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await verifyRecordedPaymentAttempt("csrf-value", INTENT_ID, ATTEMPT_ID);

    expect(result.verification.status).toBe("pending");
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/payment-intents/${INTENT_ID}/attempts/${ATTEMPT_ID}/verify`,
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "x-csrf-token": "csrf-value" },
      }),
    );
  });

  it("uses the owner-session CSRF recovery endpoint with no request body", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          outcome: "incomplete",
          reason: "Diana transaction indexing is inconclusive.",
          attempt: {
            id: ATTEMPT_ID,
            paymentIntentId: INTENT_ID,
            status: "broadcast_unknown",
            txHash: null,
            createdAt: 1,
            updatedAt: 2,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(recoverPaymentAttempt("csrf-value", INTENT_ID)).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: ATTEMPT_ID, status: "broadcast_unknown" },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/payment-intents/${INTENT_ID}/attempts/recover`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "x-csrf-token": "csrf-value" },
      },
    );
  });

  it.each([
    {
      outcome: "incomplete",
      reason: "Search completeness is not established.",
      attemptStatus: "broadcast_unknown",
      txHash: null,
    },
    {
      outcome: "ambiguous",
      reason: "Multiple candidates require manual reconciliation.",
      attemptStatus: "broadcast_unknown",
      txHash: null,
    },
    {
      outcome: "already_associated",
      attemptStatus: "pending",
      txHash: "A".repeat(64),
      verification: { status: "pending", txHash: "A".repeat(64) },
    },
    {
      outcome: "already_associated",
      attemptStatus: "verified",
      txHash: "A".repeat(64),
      verification: { status: "verified", txHash: "A".repeat(64) },
    },
    {
      outcome: "already_associated",
      attemptStatus: "rejected",
      txHash: "A".repeat(64),
      verification: {
        status: "rejected",
        txHash: "A".repeat(64),
        reason: "Execution failed.",
      },
    },
  ])("parses the actual $outcome recovery response", async (responseBody) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            outcome: responseBody.outcome,
            ...(responseBody.reason ? { reason: responseBody.reason } : {}),
            ...(responseBody.verification ? { verification: responseBody.verification } : {}),
            attempt: {
              id: ATTEMPT_ID,
              paymentIntentId: INTENT_ID,
              status: responseBody.attemptStatus,
              txHash: responseBody.txHash,
              createdAt: 1,
              updatedAt: 2,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(recoverPaymentAttempt("csrf-value", INTENT_ID)).resolves.toMatchObject({
      outcome: responseBody.outcome,
    });
  });

  it("preserves HTTP conflicts from lost-hash recovery", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Attempt is not recoverable." }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(recoverPaymentAttempt("csrf-value", INTENT_ID)).rejects.toMatchObject({
      name: "ApiResponseError",
      statusCode: 409,
      message: "Attempt is not recoverable.",
    } satisfies Partial<ApiResponseError>);
  });

  it("preserves network failures from lost-hash recovery", async () => {
    const networkError = new TypeError("Network unavailable.");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(networkError)));

    await expect(recoverPaymentAttempt("csrf-value", INTENT_ID)).rejects.toBe(networkError);
  });

  it("fails closed on an unrecognized backend attempt status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            attempt: {
              id: ATTEMPT_ID,
              paymentIntentId: INTENT_ID,
              status: "new_unknown_status",
              txHash: null,
              createdAt: 1,
              updatedAt: 2,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(getCurrentPaymentAttempt(INTENT_ID)).rejects.toThrow(
      "Backend returned an invalid payment-attempt response.",
    );
  });
});
