import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { toBech32 } from "@cosmjs/encoding";
import { QoreSignError, type MessageSignature } from "@qorechain/qoresign";
import type { AddressInfo } from "node:net";
import type { BankCoin, ChainGateway, DianaBalanceGateway } from "../src/chain";
import { BalanceService } from "../src/balanceService";
import { AirtimeFulfilmentService } from "../src/airtimeFulfilment";
import type { ReloadlySandboxAdapter } from "../src/reloadly";
import type { RuntimeConfig } from "../src/config";
import { ChainGatewayError } from "../src/errors";
import { createApiServer, isLoopbackAddress } from "../src/http";
import {
  NetworkStatusService,
  type NetworkStatusGateway,
} from "../src/networkStatus";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";
import {
  WalletAssociationService,
  type WalletProofVerifier,
} from "../src/walletAssociation";

const merchant = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const payer = toBech32("qor", new Uint8Array(20).fill(0x22));
const ASSOCIATION_SIGNATURE: MessageSignature = {
  signatureType: "ml-dsa-87-hybrid",
  classical: {
    keyType: "secp256k1",
    publicKey: "cHVibGljLWtleQ==",
    signature: "Y2xhc3NpY2Fs",
  },
  pq: { algorithmId: 1, signature: "cG9zdC1xdWFudHVt" },
};
const config: RuntimeConfig = {
  merchantAddress: merchant,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
  webOrigin: "https://qdefai.example",
};

const TELEGRAM_CHALLENGE_LIFETIME_MS = 10 * 60 * 1000;
const FIXED_NOW = 1_800_000_000_000;

const stores: PaymentStore[] = [];
const servers: ReturnType<typeof createApiServer>[] = [];
const walletAssociationServices: WalletAssociationService[] = [];
const reloadlyCallCounts: Array<{ catalogueRequests: boolean[]; topups: number }> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const store of stores.splice(0)) store.close();
  walletAssociationServices.splice(0);
  reloadlyCallCounts.splice(0);
});

async function startApi(
  now: () => number = Date.now,
  balanceOptions: {
    network?: string;
    coins?: BankCoin[];
    failure?: "network" | "balances";
  } = {},
  associationOptions: {
    verifier?: WalletProofVerifier;
    notifyTelegramPairing?: (telegramUserId: string) => Promise<boolean>;
  } = {},
): Promise<string> {
  const store = new PaymentStore(":memory:");
  stores.push(store);
  const chain: ChainGateway & NetworkStatusGateway & DianaBalanceGateway = {
    async getNetwork() {
      if (balanceOptions.failure === "network") {
        throw new ChainGatewayError("Private upstream details.");
      }
      return balanceOptions.network ?? "qorechain-diana";
    },
    async getRpcNetwork() {
      return "qorechain-diana";
    },
    async getRpcStatus() {
      return {
        network: "qorechain-diana",
        latestBlockHeight: "12345",
        latestBlockTime: "2026-12-01T10:20:30Z",
      };
    },
    async getTransaction() {
      return null;
    },
    async searchTransactionsByRecipient() {
      return { totalCount: 0, hashes: [] };
    },
    async getAllBalances() {
      if (balanceOptions.failure === "balances") {
        throw new ChainGatewayError("Private URL and provider details.");
      }
      return balanceOptions.coins ?? [];
    },
  };
  const walletAssociationService = new WalletAssociationService(
    config,
    store,
    chain,
    associationOptions.verifier ?? { async verifyMessageWithChain() { return { possessionProven: true }; } },
    now,
  );
  walletAssociationServices.push(walletAssociationService);
  const balanceService = new BalanceService(config, chain, now);
  const reloadlyCalls = { catalogueRequests: [] as boolean[], topups: 0 };
  reloadlyCallCounts.push(reloadlyCalls);
  const reloadly: ReloadlySandboxAdapter = {
    async listOperators(_countryCode, includeData) {
      reloadlyCalls.catalogueRequests.push(includeData === true);
      return [
        {
          operatorId: includeData ? 777 : 341,
          name: includeData ? "Example Data Network" : "Example Network",
          countryCode: "NG",
          active: true,
          supportsData: includeData === true,
          isDataOperator: includeData === true,
          fixedAmounts: [100],
          localFixedAmounts: [includeData ? 200 : 100],
          suggestedAmounts: [],
          localSuggestedAmounts: [],
        },
      ];
    },
    async discoverProducts(type) {
      return [
        {
          operatorId: type === "data" ? 777 : 341,
          operatorName: type === "data" ? "Example Data Network" : "Example Network",
          countryCode: "NG",
          type: type ?? "airtime",
        },
      ];
    },
    async getOperatorProducts(operatorId, type) {
      return [
        {
          operatorId,
          operatorName: type === "data" ? "Example Data Network" : "Example Network",
          countryCode: "NG",
          type: type ?? "airtime",
        },
      ];
    },
    async lookupOperator() {
      return {
        operatorId: 341,
        name: "Example Network",
        countryCode: "NG",
        active: true,
        supportsData: false,
        isDataOperator: false,
        fixedAmounts: [100],
        localFixedAmounts: [100],
        suggestedAmounts: [],
        localSuggestedAmounts: [],
      };
    },
    async createTopup(input) {
      reloadlyCalls.topups += 1;
      return {
        transactionId: "123456",
        status: "SUCCESSFUL",
        operatorId: input.operatorId,
        recipientPhone: input.phoneNumber,
      };
    },
    async getTopupStatus(transactionId) {
      return { transactionId, status: "SUCCESSFUL" };
    },
  };
  const airtimeFulfilment = new AirtimeFulfilmentService(
    store,
    {
      RELOADLY_CLIENT_ID: "test-id",
      RELOADLY_CLIENT_SECRET: "test-secret",
      RELOADLY_AIRTIME_AMOUNT_NGN: "100",
      RELOADLY_DATA_OPERATOR_ID: "777",
      RELOADLY_DATA_AMOUNT_NGN: "200",
      RELOADLY_OPERATOR_ID: "999",
    },
    reloadly,
    now,
  );
  const service = new PaymentService(
    config,
    store,
    chain,
    now,
    (orderId) => airtimeFulfilment.fulfilVerifiedOrder(orderId),
  );
  const server = createApiServer(
    service,
    new NetworkStatusService(config.chainId, chain, now),
    balanceService,
    walletAssociationService,
    associationOptions.notifyTelegramPairing,
    undefined,
    undefined,
    airtimeFulfilment,
  );
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

interface BrowserSession {
  cookie: string;
  csrfToken: string;
  userId: string;
}

interface CreatedOrderResponse {
  order: {
    id: string;
    serviceId: string;
    category: string;
    status: string;
    amountBaseUnits: string;
    denom: string;
    serviceDetails: {
      recipientPhone: string;
      operatorName: string;
      amountNgn: string;
    };
    paymentIntent: {
      id: string;
      orderId: string;
      recipient: string;
      amountBaseUnits: string;
      chainId: string;
    };
  };
}

async function createBrowserSession(baseUrl: string): Promise<BrowserSession> {
  const response = await fetch(`${baseUrl}/api/session`);
  const body = (await response.json()) as {
    user: { id: string };
    csrfToken: string;
  };
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) throw new Error("Session cookie was not set.");
  return {
    cookie: setCookie.split(";")[0],
    csrfToken: body.csrfToken,
    userId: body.user.id,
  };
}

function sessionHeaders(session: BrowserSession, json = false): Record<string, string> {
  return {
    cookie: session.cookie,
    "x-csrf-token": session.csrfToken,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function createOrder(baseUrl: string, session: BrowserSession, serviceId = "airtime") {
  const response = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: sessionHeaders(session, true),
    body: JSON.stringify({ serviceId, recipientPhone: "08012345678" }),
  });
  return { response, body: (await response.json()) as CreatedOrderResponse };
}

describe("shared application HTTP API", () => {
  it("returns four exact Diana asset balances with zeroes for absent assets", async () => {
    const baseUrl = await startApi(() => FIXED_NOW, {
      coins: [
        { denom: "uqor", amount: "900719925474099312345" },
        { denom: "erc20:unsupported", amount: "8" },
      ],
    });
    const session = await createBrowserSession(baseUrl);
    const createdOrder = await createOrder(baseUrl, session);
    expect(createdOrder.response.status).toBe(201);
    const database = Reflect.get(stores[stores.length - 1], "db") as {
      prepare: (sql: string) => { get: () => { count: number } };
    };
    const countsBefore = {
      orders: database.prepare("SELECT COUNT(*) AS count FROM orders").get().count,
      payments: database.prepare("SELECT COUNT(*) AS count FROM payment_transactions").get().count,
      fulfilments: database.prepare("SELECT COUNT(*) AS count FROM fulfilments").get().count,
    };
    const response = await fetch(`${baseUrl}/api/wallet/balances`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer }),
    });
    const body = (await response.json()) as {
      chainId: string;
      address: string;
      fetchedAt: string;
      balances: Array<{ denom: string; amountBaseUnits: string }>;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({
      chainId: "qorechain-diana",
      address: payer,
      fetchedAt: new Date(FIXED_NOW).toISOString(),
    });
    expect(body.balances.map(({ denom, amountBaseUnits }) => ({ denom, amountBaseUnits }))).toEqual([
      { denom: "uqor", amountBaseUnits: "900719925474099312345" },
      {
        denom: "erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA",
        amountBaseUnits: "0",
      },
      {
        denom: "erc20:0x02292293c13880a26242690eb70a0e42B8E91c28",
        amountBaseUnits: "0",
      },
      {
        denom: "erc20:0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A",
        amountBaseUnits: "0",
      },
    ]);
    expect({
      orders: database.prepare("SELECT COUNT(*) AS count FROM orders").get().count,
      payments: database.prepare("SELECT COUNT(*) AS count FROM payment_transactions").get().count,
      fulfilments: database.prepare("SELECT COUNT(*) AS count FROM fulfilments").get().count,
    }).toEqual(countsBefore);
    const orderHistory = await fetch(`${baseUrl}/api/orders`, {
      headers: { cookie: session.cookie },
    });
    const historyBody = (await orderHistory.json()) as { orders: Array<{ status: string }> };
    expect(historyBody.orders[0]?.status).toBe("pending_payment");
  });

  it("requires a session and CSRF token for balance requests", async () => {
    const baseUrl = await startApi();
    const noSession = await fetch(`${baseUrl}/api/wallet/balances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: payer }),
    });
    const session = await createBrowserSession(baseUrl);
    const noCsrf = await fetch(`${baseUrl}/api/wallet/balances`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ address: payer }),
    });

    expect(noSession.status).toBe(401);
    expect(noCsrf.status).toBe(403);
  });

  it("rejects invalid addresses, client-supplied metadata and query overrides", async () => {
    const baseUrl = await startApi();
    const session = await createBrowserSession(baseUrl);
    const invalidAddress = await fetch(`${baseUrl}/api/wallet/balances`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: "qor1invalid" }),
    });
    const extraFields = await fetch(`${baseUrl}/api/wallet/balances`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer, denom: "uqor", decimals: 6, chainId: "mainnet" }),
    });
    const queryOverride = await fetch(`${baseUrl}/api/wallet/balances?chainId=mainnet`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer }),
    });

    expect(invalidAddress.status).toBe(400);
    expect(extraFields.status).toBe(400);
    expect(queryOverride.status).toBe(400);
  });

  it("fails safely when Diana identity or a complete upstream balance result is unavailable", async () => {
    const mismatchUrl = await startApi(Date.now, { network: "qorechain-mainnet" });
    const mismatchSession = await createBrowserSession(mismatchUrl);
    const mismatch = await fetch(`${mismatchUrl}/api/wallet/balances`, {
      method: "POST",
      headers: sessionHeaders(mismatchSession, true),
      body: JSON.stringify({ address: payer }),
    });
    const mismatchBody = (await mismatch.json()) as { error: string };

    const failureUrl = await startApi(Date.now, { failure: "balances" });
    const failureSession = await createBrowserSession(failureUrl);
    const failure = await fetch(`${failureUrl}/api/wallet/balances`, {
      method: "POST",
      headers: sessionHeaders(failureSession, true),
      body: JSON.stringify({ address: payer }),
    });
    const failureBody = (await failure.json()) as { error: string };

    expect(mismatch.status).toBe(503);
    expect(mismatchBody.error).toBe("Diana network identity could not be verified.");
    expect(failure.status).toBe(502);
    expect(failureBody.error).toBe("Diana balances could not be retrieved completely.");
    expect(JSON.stringify([mismatchBody, failureBody])).not.toContain("Private");
    expect(JSON.stringify([mismatchBody, failureBody])).not.toContain("https://");
  });

  it("creates a secure web session without returning the authentication token", async () => {
    const baseUrl = await startApi();
    const response = await fetch(`${baseUrl}/api/session`);
    const body = (await response.json()) as Record<string, unknown>;
    const cookie = response.headers.get("set-cookie") ?? "";

    expect(response.status).toBe(200);
    expect(body).toHaveProperty("user");
    expect(body).toHaveProperty("csrfToken");
    expect(body).not.toHaveProperty("token");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("lists the three supported categories with backend-calculated prices", async () => {
    const baseUrl = await startApi();
    const response = await fetch(`${baseUrl}/api/services`);
    const body = (await response.json()) as { services: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(body.services.map((service) => service.category).sort()).toEqual([
      "airtime",
      "electricity",
      "mobile_data",
    ]);
    expect(body.services.every((service) => service.amountBaseUnits === "10000")).toBe(true);
  });

  it("restricts Reloadly catalogue inspection to opted-in local sessions and never purchases", async () => {
    const previousFlag = process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION = "true";
    process.env.NODE_ENV = "development";
    try {
      const baseUrl = await startApi();
      const unauthenticated = await fetch(`${baseUrl}/api/admin/reloadly/catalogue`);
      expect(unauthenticated.status).toBe(401);
      expect(reloadlyCallCounts.at(-1)?.catalogueRequests).toEqual([]);

      const session = await createBrowserSession(baseUrl);
      const response = await fetch(`${baseUrl}/api/admin/reloadly/catalogue`, {
        headers: { cookie: session.cookie },
      });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({
        airtime: [{
          operatorId: 341,
          name: "Example Network",
          countryCode: "NG",
          active: true,
          supportsData: false,
          isDataOperator: false,
          localFixedAmounts: [100],
        }],
        data: [{
          operatorId: 777,
          name: "Example Data Network",
          countryCode: "NG",
          active: true,
          supportsData: true,
          isDataOperator: true,
          localFixedAmounts: [200],
        }],
      });
      expect(reloadlyCallCounts.at(-1)).toEqual({
        catalogueRequests: [false, true],
        topups: 0,
      });
      const database = Reflect.get(stores.at(-1)!, "db") as {
        prepare: (sql: string) => { get: () => { count: number } };
      };
      expect(database.prepare("SELECT COUNT(*) AS count FROM orders").get().count).toBe(0);
      expect(database.prepare("SELECT COUNT(*) AS count FROM payment_transactions").get().count).toBe(0);
      expect(database.prepare("SELECT COUNT(*) AS count FROM fulfilments").get().count).toBe(0);
      expect(JSON.stringify(body)).not.toContain("test-id");
      expect(JSON.stringify(body)).not.toContain("test-secret");
      expect(JSON.stringify(body)).not.toContain("accessToken");

      process.env.NODE_ENV = "production";
      const productionRequest = await fetch(`${baseUrl}/api/admin/reloadly/catalogue`, {
        headers: { cookie: session.cookie },
      });
      expect(productionRequest.status).toBe(404);
      expect(reloadlyCallCounts.at(-1)?.catalogueRequests).toEqual([false, true]);
    } finally {
      if (previousFlag === undefined) delete process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION;
      else process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION = previousFlag;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it("does not expose Reloadly catalogue inspection without explicit opt-in", async () => {
    const previousFlag = process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION;
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION;
    process.env.NODE_ENV = "development";
    try {
      const baseUrl = await startApi();
      const session = await createBrowserSession(baseUrl);
      const response = await fetch(`${baseUrl}/api/admin/reloadly/catalogue`, {
        headers: { cookie: session.cookie },
      });
      expect(response.status).toBe(404);
      expect(reloadlyCallCounts.at(-1)?.catalogueRequests).toEqual([]);
    } finally {
      if (previousFlag === undefined) delete process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION;
      else process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION = previousFlag;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it("recognizes loopback addresses without trusting forwarded headers", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("127.0.0.2")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.10")).toBe(false);
    expect(isLoopbackAddress("203.0.113.1")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it("returns read-only Diana network status without creating or requiring a web session", async () => {
    const baseUrl = await startApi(() => FIXED_NOW);
    const response = await fetch(`${baseUrl}/api/network/status`);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(body).toMatchObject({
      configuredNetwork: "Diana testnet",
      configuredChainId: "qorechain-diana",
      connectivity: "connected",
      verifiedChainId: "qorechain-diana",
      latestBlockHeight: "12345",
      latestBlockTime: "2026-12-01T10:20:30Z",
      lastSuccessfulCheckAt: FIXED_NOW,
      message: null,
    });
  });

  it("rejects client network overrides on the status endpoint", async () => {
    const baseUrl = await startApi();
    const response = await fetch(`${baseUrl}/api/network/status?network=mainnet`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "This request must not include query parameters.",
    });
  });

  it("requires a valid web session and CSRF token to request a Telegram challenge", async () => {
    const baseUrl = await startApi();
    const unauthenticated = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
      method: "POST",
    });
    expect(unauthenticated.status).toBe(401);

    const session = await createBrowserSession(baseUrl);
    const invalidCsrf = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
      method: "POST",
      headers: { cookie: session.cookie, "x-csrf-token": "invalid" },
    });
    expect(invalidCsrf.status).toBe(403);
  });

  it("issues a ten-minute challenge for the authenticated session user and stores only its hash", async () => {
    const baseUrl = await startApi(() => FIXED_NOW);
    const owner = await createBrowserSession(baseUrl);
    const response = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
      method: "POST",
      headers: sessionHeaders(owner),
    });
    const body = (await response.json()) as { challenge: string; expiresAt: number };
    const challengeHash = createHash("sha256").update(body.challenge).digest("hex");
    const database = Reflect.get(stores[stores.length - 1], "db") as {
      prepare: (sql: string) => { get: (...parameters: unknown[]) => unknown; all: () => unknown };
    };

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.expiresAt).toBe(FIXED_NOW + TELEGRAM_CHALLENGE_LIFETIME_MS);
    expect(
      database
        .prepare(
          "SELECT user_id, challenge_hash, created_at, expires_at FROM telegram_link_challenges",
        )
        .all(),
    ).toEqual([
      {
        user_id: owner.userId,
        challenge_hash: challengeHash,
        created_at: FIXED_NOW,
        expires_at: FIXED_NOW + TELEGRAM_CHALLENGE_LIFETIME_MS,
      },
    ]);
    expect(challengeHash).not.toBe(body.challenge);
  });

  it("rejects caller-supplied user IDs in request bodies or query strings", async () => {
    const baseUrl = await startApi();
    const owner = await createBrowserSession(baseUrl);
    const other = await createBrowserSession(baseUrl);
    const bodyRequest = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ userId: other.userId }),
    });
    const queryRequest = await fetch(
      `${baseUrl}/api/telegram/link-challenges?userId=${encodeURIComponent(other.userId)}`,
      { method: "POST", headers: sessionHeaders(owner) },
    );

    expect(bodyRequest.status).toBe(400);
    expect(queryRequest.status).toBe(400);
    const database = Reflect.get(stores[stores.length - 1], "db") as {
      prepare: (sql: string) => { get: (...parameters: unknown[]) => unknown };
    };
    expect(database.prepare("SELECT COUNT(*) AS count FROM telegram_link_challenges").get()).toEqual({
      count: 0,
    });
  });

  it("allows multiple active challenges up to the per-user limit and returns a safe 429", async () => {
    const baseUrl = await startApi(() => FIXED_NOW);
    const session = await createBrowserSession(baseUrl);
    const challenges: string[] = [];

    for (let index = 0; index < 5; index += 1) {
      const response = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
        method: "POST",
        headers: sessionHeaders(session),
      });
      expect(response.status).toBe(201);
      const body = (await response.json()) as { challenge: string; expiresAt: number };
      challenges.push(body.challenge);
      expect(body.expiresAt).toBe(FIXED_NOW + TELEGRAM_CHALLENGE_LIFETIME_MS);
    }

    const limited = await fetch(`${baseUrl}/api/telegram/link-challenges`, {
      method: "POST",
      headers: sessionHeaders(session),
    });
    const error = (await limited.json()) as { error: string };
    expect(limited.status).toBe(429);
    expect(error.error).toContain("Too many active Telegram link challenges");
    for (const challenge of challenges) {
      expect(error.error).not.toContain(challenge);
      expect(error.error).not.toContain(createHash("sha256").update(challenge).digest("hex"));
    }
    expect(new Set(challenges).size).toBe(5);
  });

  it("creates an order with fixed payment terms and binds its intent to the session user", async () => {
    const baseUrl = await startApi();
    const session = await createBrowserSession(baseUrl);
    const { response, body } = await createOrder(baseUrl, session);

    expect(response.status).toBe(201);
    expect(body.order).toMatchObject({
      serviceId: "airtime",
      category: "airtime",
      status: "pending_payment",
      amountBaseUnits: "10000",
      denom: "uqor",
      paymentIntent: {
        orderId: body.order.id,
        recipient: merchant,
        amountBaseUnits: "10000",
        chainId: "qorechain-diana",
      },
      serviceDetails: {
        recipientPhone: "2348012345678",
        operatorName: "Example Network",
        amountNgn: "100.00",
      },
    });

    const bindResponse = await fetch(
      `${baseUrl}/api/payment-intents/${body.order.paymentIntent.id}/bind`,
      {
        method: "POST",
        headers: sessionHeaders(session, true),
        body: JSON.stringify({ senderAddress: payer }),
      },
    );
    expect(bindResponse.status).toBe(200);
  });

  it("rejects order creation without a session or CSRF token", async () => {
    const baseUrl = await startApi();
    const unauthenticated = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serviceId: "airtime" }),
    });
    expect(unauthenticated.status).toBe(401);

    const session = await createBrowserSession(baseUrl);
    const missingCsrf = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ serviceId: "airtime" }),
    });
    expect(missingCsrf.status).toBe(403);
  });

  it("rejects client-supplied prices and payment terms", async () => {
    const baseUrl = await startApi();
    const session = await createBrowserSession(baseUrl);
    const response = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ serviceId: "airtime", amountBaseUnits: "1", recipient: payer }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Request body must contain only: serviceId, recipientPhone.",
    });
  });

  it("hides another user's order from detail and history endpoints", async () => {
    const baseUrl = await startApi();
    const owner = await createBrowserSession(baseUrl);
    const other = await createBrowserSession(baseUrl);
    const { body } = await createOrder(baseUrl, owner);
    const detail = await fetch(`${baseUrl}/api/orders/${body.order.id}`, {
      headers: { cookie: other.cookie },
    });
    const history = await fetch(`${baseUrl}/api/orders`, { headers: { cookie: other.cookie } });

    expect(detail.status).toBe(404);
    await expect(history.json()).resolves.toEqual({ orders: [] });
  });

  it("requires the owning user and CSRF token to bind a payment intent", async () => {
    const baseUrl = await startApi();
    const owner = await createBrowserSession(baseUrl);
    const other = await createBrowserSession(baseUrl);
    const { body } = await createOrder(baseUrl, owner);

    const response = await fetch(
      `${baseUrl}/api/payment-intents/${body.order.paymentIntent.id}/bind`,
      {
        method: "POST",
        headers: sessionHeaders(other, true),
        body: JSON.stringify({ senderAddress: payer }),
      },
    );

    expect(response.status).toBe(404);
  });

  it("does not keep the legacy endpoint that could create an unowned payment intent", async () => {
    const baseUrl = await startApi();
    const response = await fetch(`${baseUrl}/api/payment-intents`, { method: "POST" });
    expect(response.status).toBe(404);
  });

  it("issues and completes an authenticated, CSRF-protected wallet challenge", async () => {
    const baseUrl = await startApi(() => FIXED_NOW);
    const unauthenticated = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: payer }),
    });
    expect(unauthenticated.status).toBe(401);

    const session = await createBrowserSession(baseUrl);
    const missingCsrf = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ address: payer }),
    });
    expect(missingCsrf.status).toBe(403);

    const invalidBody = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer, purpose: "modified" }),
    });
    expect(invalidBody.status).toBe(400);

    const challengeResponse = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer }),
    });
    expect(challengeResponse.status).toBe(201);
    const challenge = (await challengeResponse.json()) as {
      challengeId: string;
      message: string;
      expiresAt: number;
    };
    expect(challenge.message).toContain(`QDefAI account ID: ${session.userId}`);
    expect(challenge.message).toContain(`Wallet address: ${payer}`);
    expect(challenge.message).toContain("Chain ID: qorechain-diana");
    expect(challenge.message).toContain("Purpose: Associate this wallet with your QDefAI account.");
    expect(challenge.expiresAt).toBe(FIXED_NOW + 5 * 60 * 1000);

    const completeResponse = await fetch(`${baseUrl}/api/wallet/association/complete`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({
        challengeId: challenge.challengeId,
        signature: ASSOCIATION_SIGNATURE,
      }),
    });
    expect(completeResponse.status).toBe(200);
    await expect(completeResponse.json()).resolves.toMatchObject({
      association: {
        userId: session.userId,
        address: payer,
        chainId: "qorechain-diana",
      },
      telegramNotified: false,
    });

    const associationResponse = await fetch(`${baseUrl}/api/wallet/association`, {
      headers: { cookie: session.cookie },
    });
    expect(associationResponse.status).toBe(200);
    await expect(associationResponse.json()).resolves.toMatchObject({
      association: { userId: session.userId, address: payer },
    });
    const otherSession = await createBrowserSession(baseUrl);
    const otherAssociationResponse = await fetch(`${baseUrl}/api/wallet/association`, {
      headers: { cookie: otherSession.cookie },
    });
    await expect(otherAssociationResponse.json()).resolves.toEqual({ association: null });
  });

  it("completes Telegram-first pairing only through the authenticated wallet-proof flow", async () => {
    const notified: string[] = [];
    const baseUrl = await startApi(
      () => FIXED_NOW,
      {},
      {
        notifyTelegramPairing: async (telegramUserId) => {
          notified.push(telegramUserId);
          return true;
        },
      },
    );
    const session = await createBrowserSession(baseUrl);
    const associationService = walletAssociationServices.at(-1);
    if (!associationService) throw new Error("Wallet association service was not initialized.");
    const pairing = associationService.createTelegramPairing("7654321");
    const pairingToken = new URL(pairing.url).searchParams.get("telegramPair");
    if (!pairingToken) throw new Error("Telegram pairing URL did not include its token.");

    const inspect = await fetch(`${baseUrl}/api/telegram/pairings/inspect`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ pairingToken }),
    });
    expect(inspect.status).toBe(200);
    await expect(inspect.json()).resolves.toMatchObject({
      pairing: { telegramUserId: "7654321" },
    });

    const challengeResponse = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer, pairingToken }),
    });
    expect(challengeResponse.status).toBe(201);
    const challenge = (await challengeResponse.json()) as { challengeId: string };
    const completeResponse = await fetch(`${baseUrl}/api/wallet/association/complete`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({
        challengeId: challenge.challengeId,
        signature: ASSOCIATION_SIGNATURE,
      }),
    });
    expect(completeResponse.status).toBe(200);
    await expect(completeResponse.json()).resolves.toMatchObject({
      association: { userId: session.userId, address: payer },
      telegramNotified: true,
    });
    expect(notified).toEqual(["7654321"]);
    expect(stores[stores.length - 1].getUserIdByTelegramSubject("7654321")).toBe(
      session.userId,
    );

    const cancelledPairing = associationService.createTelegramPairing("7654322");
    const cancelledToken = new URL(cancelledPairing.url).searchParams.get("telegramPair");
    if (!cancelledToken) throw new Error("Telegram pairing URL did not include its token.");
    const cancellation = await fetch(`${baseUrl}/api/telegram/pairings/cancel`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ pairingToken: cancelledToken }),
    });
    expect(cancellation.status).toBe(200);
    const cancelledInspect = await fetch(`${baseUrl}/api/telegram/pairings/inspect`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ pairingToken: cancelledToken }),
    });
    expect(cancelledInspect.status).toBe(410);
  });

  it("reports an unregistered QoreX ML-DSA-87 key without initiating a transaction", async () => {
    const baseUrl = await startApi(
      () => FIXED_NOW,
      {},
      {
        verifier: {
          async verifyMessageWithChain() {
            throw new QoreSignError("KEY_NOT_REGISTERED", "untrusted diagnostic detail");
          },
        },
      },
    );
    const session = await createBrowserSession(baseUrl);
    const challengeResponse = await fetch(`${baseUrl}/api/wallet/association/challenges`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({ address: payer }),
    });
    const challenge = (await challengeResponse.json()) as { challengeId: string };
    const response = await fetch(`${baseUrl}/api/wallet/association/complete`, {
      method: "POST",
      headers: sessionHeaders(session, true),
      body: JSON.stringify({
        challengeId: challenge.challengeId,
        signature: ASSOCIATION_SIGNATURE,
      }),
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error:
        "This QoreX wallet has no registered ML-DSA-87 key on Diana. Complete a transaction in QoreX first; QDefAI will not initiate one.",
    });
    expect(stores[stores.length - 1].getWalletAssociation(session.userId)).toBeUndefined();
  });
});
