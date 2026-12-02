import { describe, expect, it, vi } from "vitest";
import {
  createReloadlySandboxAdapter,
  normalizeNigerianPhoneNumber,
  ReloadlyProviderError,
  validateReloadlyAmount,
} from "../src/reloadly";

const ENV = {
  RELOADLY_CLIENT_ID: "test-client-id",
  RELOADLY_CLIENT_SECRET: "test-client-secret",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tokenResponse(expiresIn = 3600, accessToken = "sandbox-token") {
  return jsonResponse({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
  });
}

function operatorFixture(overrides: Record<string, unknown> = {}) {
  return {
    operatorId: 341,
    name: "Example Nigeria Mobile",
    status: "ACTIVE",
    supportsData: true,
    fixedAmounts: [100, 500],
    localFixedAmounts: [1000, 5000],
    suggestedAmounts: [200],
    localSuggestedAmounts: [2000],
    ...overrides,
  };
}

function adapter(fetcher: typeof fetch, now = () => 1_800_000_000_000) {
  return createReloadlySandboxAdapter(ENV, { fetcher, now });
}

function expectProviderError(
  cause: unknown,
  code: ReloadlyProviderError["code"],
): asserts cause is ReloadlyProviderError {
  expect(cause).toBeInstanceOf(ReloadlyProviderError);
  expect((cause as ReloadlyProviderError).code).toBe(code);
}

describe("Reloadly sandbox adapter", () => {
  it("authenticates against the fixed sandbox audience and discovers operators", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.listOperators()).resolves.toEqual([
      {
        operatorId: 341,
        name: "Example Nigeria Mobile",
        countryCode: "NG",
        active: true,
        supportsData: true,
        isDataOperator: false,
        fixedAmounts: [100, 500],
        localFixedAmounts: [1000, 5000],
        suggestedAmounts: [200],
        localSuggestedAmounts: [2000],
      },
    ]);

    const [authUrl, authOptions] = fetcher.mock.calls[0] ?? [];
    expect(authUrl).toBe("https://auth.reloadly.com/oauth/token");
    expect(JSON.parse(String(authOptions?.body))).toEqual({
      client_id: ENV.RELOADLY_CLIENT_ID,
      client_secret: ENV.RELOADLY_CLIENT_SECRET,
      grant_type: "client_credentials",
      audience: "https://topups-sandbox.reloadly.com",
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://topups-sandbox.reloadly.com/operators/countries/NG",
    );
    expect(fetcher.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetcher.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reuses a cached access token for multiple provider requests", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]))
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));
    const reloadly = adapter(fetcher);

    await reloadly.listOperators();
    await reloadly.listOperators();

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: "Bearer sandbox-token",
    });
    expect(fetcher.mock.calls[2]?.[1]?.headers).toMatchObject({
      authorization: "Bearer sandbox-token",
    });
  });

  it("refreshes the token when its cached refresh time has passed", async () => {
    let now = 0;
    let authCount = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input) === "https://auth.reloadly.com/oauth/token") {
        authCount += 1;
        return tokenResponse(60, `sandbox-token-${authCount}`);
      }
      return jsonResponse([operatorFixture()]);
    });
    const reloadly = createReloadlySandboxAdapter(ENV, {
      fetcher,
      now: () => now,
      tokenRefreshSkewMs: 30_000,
    });

    await reloadly.listOperators();
    now = 29_999;
    await reloadly.listOperators();
    now = 30_000;
    await reloadly.listOperators();

    expect(authCount).toBe(2);
  });

  it("rejects missing credentials without exposing their values", () => {
    try {
      createReloadlySandboxAdapter({});
      throw new Error("Expected missing Reloadly credentials to fail.");
    } catch (cause) {
      expectProviderError(cause, "configuration");
      expect(cause.message).not.toContain("test-client");
    }
  });

  it("reports invalid credentials without returning the provider response body", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("private provider details", { status: 401 }));

    try {
      await adapter(fetcher).listOperators();
      throw new Error("Expected Reloadly authentication to fail.");
    } catch (cause) {
      expectProviderError(cause, "authentication");
      expect(cause.message).not.toContain("private provider details");
      expect(cause.statusCode).toBe(401);
    }
  });

  it("normalizes supported Nigerian mobile-number formats for operator lookup", () => {
    expect(normalizeNigerianPhoneNumber("08012345678")).toBe("2348012345678");
    expect(normalizeNigerianPhoneNumber("+234 801-234-5678")).toBe("2348012345678");
    expect(normalizeNigerianPhoneNumber("2348012345678")).toBe("2348012345678");
  });

  it("rejects unsupported Nigerian phone numbers without echoing them", () => {
    const unsupported = "080123";
    try {
      normalizeNigerianPhoneNumber(unsupported);
      throw new Error("Expected unsupported phone number to fail.");
    } catch (cause) {
      expectProviderError(cause, "invalid_input");
      expect(cause.message).not.toContain(unsupported);
    }
  });

  it("looks up the phone operator and checks it against the supported catalog", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ operatorId: 341, name: "Example Nigeria Mobile" }))
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.lookupOperator("08012345678")).resolves.toEqual({
      operatorId: 341,
      name: "Example Nigeria Mobile",
      countryCode: "NG",
      active: true,
      supportsData: true,
      isDataOperator: false,
      fixedAmounts: [100, 500],
      localFixedAmounts: [1000, 5000],
      suggestedAmounts: [200],
      localSuggestedAmounts: [2000],
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://topups-sandbox.reloadly.com/operators/auto-detect/phone/2348012345678/countries/NG",
    );
  });

  it("rejects a detected operator whose name does not match the Nigerian airtime catalogue", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ operatorId: 341, name: "Different Network" }))
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));

    await expect(adapter(fetcher).lookupOperator("08135678912")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("requests the Reloadly data-operator catalog when resolving data products", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([operatorFixture({ data: true })]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.discoverProducts("data")).resolves.toEqual([
      {
        operatorId: 341,
        operatorName: "Example Nigeria Mobile",
        countryCode: "NG",
        type: "data",
      },
    ]);
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://topups-sandbox.reloadly.com/operators/countries/NG?includeData=true",
    );
  });

  it("creates an airtime or data top-up using KaiaDefai's top-up payload and validates the result", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          transactionId: 98765,
          status: "SUCCESSFUL",
          operatorId: 341,
          recipientPhone: "2348012345678",
        }),
      );
    const reloadly = adapter(fetcher);

    await expect(
      reloadly.createTopup({
        operatorId: 341,
        amount: 100,
        phoneNumber: "08012345678",
        customIdentifier: "qdefai-order-123",
      }),
    ).resolves.toEqual({
      transactionId: "98765",
      status: "SUCCESSFUL",
      operatorId: 341,
      recipientPhone: "2348012345678",
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe("https://topups-sandbox.reloadly.com/topups");
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      headers: {
        authorization: "Bearer sandbox-token",
        accept: "application/com.reloadly.topups-v1+json",
      },
    });
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({
      operatorId: 341,
      amount: 100,
      useLocalAmount: true,
      customIdentifier: "qdefai-order-123",
      recipientPhone: {
        countryCode: "NG",
        number: "2348012345678",
      },
    });
  });

  it("discovers supported airtime and data product types without inventing bundle details", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.discoverProducts("data")).resolves.toEqual([
      {
        operatorId: 341,
        operatorName: "Example Nigeria Mobile",
        countryCode: "NG",
        type: "data",
      },
    ]);
  });

  it("reports missing products and rejects unsupported operators", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([operatorFixture({ supportsData: false })]))
      .mockResolvedValueOnce(jsonResponse([operatorFixture()]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.discoverProducts("data")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(reloadly.getOperatorProducts(999)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("rejects invalid and unsupported amount values", () => {
    expect(validateReloadlyAmount(10.5)).toBe(10.5);
    for (const amount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => validateReloadlyAmount(amount)).toThrow(ReloadlyProviderError);
    }
  });

  it("rejects non-Nigerian catalog requests and malformed operator responses", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse([{ operatorId: "341", name: "Malformed" }]));
    const reloadly = adapter(fetcher);

    await expect(reloadly.listOperators("US")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(reloadly.listOperators()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("rejects an operator response that identifies a different country", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse([operatorFixture({ countryIsoCode: "US" })]),
      );
    const reloadly = adapter(fetcher);

    await expect(reloadly.listOperators()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("classifies provider timeouts without exposing transport details", async () => {
    const timeout = Object.assign(new Error("credential-bearing transport detail"), {
      name: "TimeoutError",
    });
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(timeout);

    try {
      await adapter(fetcher).listOperators();
      throw new Error("Expected timeout to fail.");
    } catch (cause) {
      expectProviderError(cause, "timeout");
      expect(cause.message).not.toContain("credential-bearing");
    }
  });

  it("does not include response bodies or URLs in provider HTTP errors", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response("provider body with recipient data", { status: 503 }));
    const reloadly = adapter(fetcher);

    try {
      await reloadly.listOperators();
      throw new Error("Expected provider HTTP error.");
    } catch (cause) {
      expectProviderError(cause, "http");
      expect(cause.message).not.toContain("provider body");
      expect(cause.message).not.toContain("topups-sandbox");
      expect(cause.statusCode).toBe(503);
    }
  });

  it("retrieves and validates top-up status", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ transactionId: 98765, status: "SUCCESSFUL" }));
    const reloadly = adapter(fetcher);

    await expect(reloadly.getTopupStatus("98765")).resolves.toEqual({
      transactionId: "98765",
      status: "SUCCESSFUL",
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://topups-sandbox.reloadly.com/topups/98765/status",
    );
  });

  it("rejects malformed or mismatched top-up status responses", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ transactionId: "123", status: "UNKNOWN" }));
    const reloadly = adapter(fetcher);

    await expect(reloadly.getTopupStatus("98765")).rejects.toMatchObject({
      code: "invalid_response",
    });
    await expect(reloadly.getTopupStatus("not-an-id")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});
