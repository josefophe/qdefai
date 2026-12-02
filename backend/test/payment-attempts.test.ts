import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Worker } from "node:worker_threads";
import { toBech32 } from "@cosmjs/encoding";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import type { AddressInfo } from "node:net";
import type { ChainGateway, TransactionSearchPage } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { ChainGatewayError } from "../src/errors";
import { AirtimeFulfilmentService } from "../src/airtimeFulfilment";
import { createApiServer } from "../src/http";
import type { ReloadlySandboxAdapter } from "../src/reloadly";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";

const merchant = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const payer = toBech32("qor", new Uint8Array(20).fill(0x22));
const hash = "C".repeat(64);
const config: RuntimeConfig = {
  merchantAddress: merchant,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
};

const reloadlyAdapter: ReloadlySandboxAdapter = {
  async listOperators() {
    return [{
      operatorId: 341,
      name: "Test Airtime",
      countryCode: "NG",
      active: true,
      supportsData: false,
      isDataOperator: false,
      fixedAmounts: [100],
      localFixedAmounts: [100],
      suggestedAmounts: [],
      localSuggestedAmounts: [],
    }];
  },
  async discoverProducts() {
    return [];
  },
  async getOperatorProducts() {
    return [];
  },
  async lookupOperator() {
    return {
      operatorId: 341,
      name: "Test Airtime",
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
    return {
      transactionId: "test-transaction",
      status: "SUCCESSFUL",
      operatorId: input.operatorId,
      recipientPhone: input.phoneNumber,
    };
  },
  async getTopupStatus(transactionId) {
    return { transactionId, status: "SUCCESSFUL" };
  },
};

class MockChain implements ChainGateway {
  rpcNetwork = "qorechain-diana";
  rpcError: Error | null = null;
  response: unknown | null = null;
  searchError: Error | null = null;
  readonly searchErrorsByPage = new Map<number, Error>();
  readonly searchPages = new Map<number, TransactionSearchPage>();
  readonly transactions = new Map<string, unknown | null>();
  readonly searchCalls: Array<{ recipient: string; page: number; perPage: number }> = [];
  readonly transactionCalls: string[] = [];
  broadcastCalls = 0;

  async getNetwork() {
    return "qorechain-diana";
  }
  async getRpcNetwork() {
    if (this.rpcError) throw this.rpcError;
    return this.rpcNetwork;
  }
  async getTransaction(txHash: string) {
    this.transactionCalls.push(txHash);
    if (this.transactions.has(txHash)) return this.transactions.get(txHash) ?? null;
    return this.response;
  }
  async searchTransactionsByRecipient(recipient: string, page: number, perPage: number) {
    this.searchCalls.push({ recipient, page, perPage });
    const pageError = this.searchErrorsByPage.get(page);
    if (pageError) throw pageError;
    if (this.searchError) throw this.searchError;
    return this.searchPages.get(page) ?? { totalCount: 0, hashes: [] };
  }
}

interface Fixture {
  store: PaymentStore;
  chain: MockChain;
  service: PaymentService;
  userId: string;
  sessionToken: string;
  csrfToken: string;
  intentId: string;
  orderId: string;
}

interface AttemptWorkerInput {
  operation:
    | "associate"
    | "reserve"
    | "verify"
    | "verify-stale"
    | "recover"
    | "hold-reservation"
    | "reserve-contended";
  databasePath: string;
  config: RuntimeConfig;
  userId: string;
  intentId: string;
  attemptId: string;
  staleIntentReadBarrier?: SharedArrayBuffer;
  txHash?: string;
  chainResponse?: unknown;
  searchPages?: Record<number, TransactionSearchPage>;
  transactions?: Record<string, unknown | null>;
}

interface AttemptWorkerMessage {
  phase?: string;
  ok?: boolean;
  error?: string;
  attempt?: { txHash: string | null };
  recovery?: {
    outcome: string;
    attempt: { status: string; txHash: string | null };
  };
  reservation?: {
    created: boolean;
    attempt: { paymentIntentId: string; status: string };
  };
  result?: {
    verification: { status: string; txHash: string };
    attempt?: { status: string; txHash: string | null };
  };
}

interface AttemptWorkerResult extends AttemptWorkerMessage {
  ok: boolean;
}

const stores: PaymentStore[] = [];
const servers: ReturnType<typeof createApiServer>[] = [];
const tempDirectories: string[] = [];
const controlledWorkers: Worker[] = [];
const WORKER_MESSAGE_TIMEOUT_MS = 15_000;

afterEach(async () => {
  await Promise.all(controlledWorkers.splice(0).map((worker) => worker.terminate()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const store of stores.splice(0)) store.close();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function setup(databasePath = ":memory:"): Fixture {
  const store = new PaymentStore(databasePath);
  stores.push(store);
  const chain = new MockChain();
  const service = new PaymentService(config, store, chain);
  const session = service.createWebSession();
  const order = service.createOrder(session.userId, "airtime");
  service.bindSender(order.paymentIntent.id, session.userId, payer);
  return {
    store,
    chain,
    service,
    userId: session.userId,
    sessionToken: session.token,
    csrfToken: session.csrfToken,
    intentId: order.paymentIntent.id,
    orderId: order.id,
  };
}

function runAttemptWorker(input: AttemptWorkerInput): Promise<AttemptWorkerResult> {
  const worker = createAttemptWorker(input);
  return nextAttemptWorkerMessage(worker).then((result) => {
    if (typeof result.ok !== "boolean") {
      throw new Error("Payment-attempt worker returned an invalid result.");
    }
    return { ...result, ok: result.ok };
  });
}

function createAttemptWorker(input: AttemptWorkerInput): Worker {
  const worker = new Worker(new URL("./payment-attempt-worker.ts", import.meta.url), {
    workerData: input,
    execArgv: ["--import", "tsx"],
  });
  controlledWorkers.push(worker);
  return worker;
}

function nextAttemptWorkerMessage(
  worker: Worker,
  timeoutMs = WORKER_MESSAGE_TIMEOUT_MS,
): Promise<AttemptWorkerMessage> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeListener("message", onMessage);
      worker.removeListener("error", onError);
      worker.removeListener("exit", onExit);
    };
    const onMessage = (message: AttemptWorkerMessage) => {
      cleanup();
      resolve(message);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number) => {
      cleanup();
      reject(new Error(`Payment-attempt worker exited before its next message (code ${code}).`));
    };
    worker.once("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    timer = setTimeout(() => {
      worker.removeListener("message", onMessage);
      void worker.terminate();
      reject(new Error(`Timed out waiting for payment-attempt worker message after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
}

interface DianaResponseOverrides {
  txHash?: string;
  senderAddress?: string;
  recipientAddress?: string;
  amount?: string;
  denom?: string;
  code?: number;
}

function validDianaResponse(
  memo: string,
  overrides: DianaResponseOverrides = {},
): Record<string, unknown> {
  return {
    tx: {
      body: {
        messages: [
          {
            "@type": MsgSend.typeUrl,
            from_address: overrides.senderAddress ?? payer,
            to_address: overrides.recipientAddress ?? merchant,
            amount: [{ denom: overrides.denom ?? "uqor", amount: overrides.amount ?? "10000" }],
          },
        ],
        memo,
        extension_options: [
          {
            "@type": "/qorechain.pqc.v1.PQCHybridSignature",
            algorithm_id: 1,
            pqc_signature: Buffer.alloc(4627, 9).toString("base64"),
          },
        ],
      },
    },
    tx_response: {
      txhash: overrides.txHash ?? hash,
      height: "11031442",
      code: overrides.code ?? 0,
      events: [
        {
          type: "pqc_hybrid_verify",
          attributes: [
            { key: "address", value: payer },
            { key: "algorithm_id", value: "dilithium5" },
            { key: "status", value: "verified" },
          ],
        },
      ],
    },
  };
}

function reserve(fixture: Fixture, attemptId = randomUUID()) {
  return fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
}

function addBoundOrder(fixture: Fixture) {
  const order = fixture.service.createOrder(fixture.userId, "airtime");
  fixture.service.bindSender(order.paymentIntent.id, fixture.userId, payer);
  return order;
}

function startUnknownAttempt(fixture: Fixture): string {
  const attemptId = randomUUID();
  fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
  fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
  fixture.service.markPaymentAttemptUnknown(fixture.intentId, fixture.userId, attemptId);
  return attemptId;
}

function setSearchPages(chain: MockChain, hashes: string[], totalCount = hashes.length): void {
  for (let offset = 0, page = 1; offset < hashes.length; offset += 100, page += 1) {
    chain.searchPages.set(page, {
      totalCount,
      hashes: hashes.slice(offset, offset + 100),
    });
  }
  const lastReportedPage = Math.max(1, Math.ceil(totalCount / 100));
  chain.searchPages.set(lastReportedPage + 1, { totalCount, hashes: [] });
}

function sessionHeaders(session: { cookie: string; csrfToken: string }, json = false) {
  return {
    cookie: session.cookie,
    "x-csrf-token": session.csrfToken,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function startApi() {
  const fixture = setup();
  const airtimeFulfilment = new AirtimeFulfilmentService(
    fixture.store,
    {
      RELOADLY_AIRTIME_AMOUNT_NGN: "100",
      RELOADLY_DATA_AMOUNT_NGN: "200",
      RELOADLY_DATA_OPERATOR_ID: "777",
      RELOADLY_OPERATOR_ID: "999",
    },
    reloadlyAdapter,
  );
  const server = createApiServer(
    fixture.service,
    undefined,
    undefined,
    undefined,
    undefined,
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
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const createSession = async () => {
    const response = await fetch(`${baseUrl}/api/session`);
    const body = (await response.json()) as { csrfToken: string };
    const cookie = response.headers.get("set-cookie");
    if (!cookie) throw new Error("Session cookie was not set.");
    return { cookie: cookie.split(";")[0], csrfToken: body.csrfToken };
  };
  return { ...fixture, baseUrl, createSession };
}

describe("persistent payment attempts", () => {
  it("reserves an attempt and makes duplicate reservation requests idempotent", () => {
    const fixture = setup();
    const attemptId = randomUUID();
    const first = fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    const duplicate = fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);

    expect(first).toMatchObject({ created: true, attempt: { id: attemptId, status: "reserved", txHash: null } });
    expect(duplicate).toMatchObject({ created: false, attempt: { id: attemptId, status: "reserved" } });
  });

  it("allows only one reservation under concurrent requests", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-payment-race-"));
    tempDirectories.push(directory);
    const fixture = setup(join(directory, "attempts.sqlite"));
    const secondStore = new PaymentStore(join(directory, "attempts.sqlite"));
    stores.push(secondStore);
    const secondService = new PaymentService(config, secondStore, new MockChain());
    const results = await Promise.allSettled([
      Promise.resolve().then(() => reserve(fixture)),
      Promise.resolve().then(() =>
        secondService.reservePaymentAttempt(fixture.intentId, fixture.userId, randomUUID()),
      ),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)?.status).toBe("reserved");
  });

  it("rejects a second attempt while an unresolved reservation exists", () => {
    const fixture = setup();
    reserve(fixture);
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("rejects sequential reservations across different intents for the same user", () => {
    const fixture = setup();
    reserve(fixture);
    const secondOrder = addBoundOrder(fixture);

    expect(() =>
      fixture.service.reservePaymentAttempt(
        secondOrder.paymentIntent.id,
        fixture.userId,
        randomUUID(),
      ),
    ).toThrow("An unresolved payment attempt already exists.");
    expect(fixture.service.getCurrentPaymentAttempt(secondOrder.paymentIntent.id, fixture.userId)).toBeUndefined();
  });

  it("serializes reservations across separate connections without relying on the account index", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-user-reservation-race-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const secondOrder = addBoundOrder(fixture);
    const database = new Database(databasePath);
    try {
      database.exec("DROP INDEX payment_attempts_one_unresolved_per_user");
    } finally {
      database.close();
    }

    const results = await Promise.all([
      runAttemptWorker({
        operation: "reserve",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: fixture.intentId,
        attemptId: randomUUID(),
      }),
      runAttemptWorker({
        operation: "reserve",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: secondOrder.paymentIntent.id,
        attemptId: randomUUID(),
      }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.error).toBe(
      "An unresolved payment attempt already exists.",
    );
    const winner = results.find((result) => result.ok);
    expect(winner?.reservation).toMatchObject({
      created: true,
      attempt: { status: "reserved" },
    });
    const attempts = [
      fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId),
      fixture.service.getCurrentPaymentAttempt(secondOrder.paymentIntent.id, fixture.userId),
    ];
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(attempts.find(Boolean)?.paymentIntentId).toBe(winner?.reservation?.attempt.paymentIntentId);
  });

  it("waits for a competing reservation to observe the committed attempt without the account index", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-user-reservation-barrier-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const secondOrder = addBoundOrder(fixture);
    const firstAttemptId = randomUUID();
    const secondAttemptId = randomUUID();
    const database = new Database(databasePath);
    try {
      database.exec("DROP INDEX payment_attempts_one_unresolved_per_user");
    } finally {
      database.close();
    }

    const lockWorker = createAttemptWorker({
      operation: "hold-reservation",
      databasePath,
      config,
      userId: fixture.userId,
      intentId: fixture.intentId,
      attemptId: firstAttemptId,
    });
    const lockStartedMessage = nextAttemptWorkerMessage(lockWorker);
    const reservationWorker = createAttemptWorker({
      operation: "reserve-contended",
      databasePath,
      config,
      userId: fixture.userId,
      intentId: secondOrder.paymentIntent.id,
      attemptId: secondAttemptId,
    });
    const reservationReadyMessage = nextAttemptWorkerMessage(reservationWorker);
    reservationWorker.postMessage("announce-ready");

    const [lockStarted, reservationReady] = await Promise.all([
      lockStartedMessage,
      reservationReadyMessage,
    ]);
    expect(lockStarted).toMatchObject({
      phase: "lock-held",
      ok: true,
      reservation: { created: true, attempt: { status: "reserved" } },
    });
    expect(reservationReady.phase).toBe("ready");

    reservationWorker.postMessage("reserve");
    expect(await nextAttemptWorkerMessage(reservationWorker)).toMatchObject({
      phase: "sqlite-busy",
      errorCode: "SQLITE_BUSY",
    });
    lockWorker.postMessage("release");
    expect((await nextAttemptWorkerMessage(lockWorker)).phase).toBe("released");

    reservationWorker.postMessage("retry");
    const losingReservation = await nextAttemptWorkerMessage(reservationWorker);
    expect(losingReservation).toMatchObject({
      phase: "result",
      ok: false,
      error: "An unresolved payment attempt already exists.",
    });

    const verificationDatabase = new Database(databasePath, { readonly: true });
    try {
      const attempts = verificationDatabase
        .prepare(
          `SELECT id, payment_intent_id, status FROM payment_attempts
           WHERE user_id = ?
             AND status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                            'hash_recorded', 'pending', 'rejected')`,
        )
        .all(fixture.userId);
      expect(attempts).toEqual([
        {
          id: firstAttemptId,
          payment_intent_id: fixture.intentId,
          status: "reserved",
        },
      ]);
      expect(
        verificationDatabase
          .prepare("SELECT id FROM payment_attempts WHERE id = ?")
          .get(secondAttemptId),
      ).toBeUndefined();
    } finally {
      verificationDatabase.close();
    }
  }, 20_000);

  it("allows concurrent reservations for different users on separate SQLite connections", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-distinct-user-reservations-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const first = setup(databasePath);
    const secondSession = first.service.createWebSession();
    const secondOrder = first.service.createOrder(secondSession.userId, "mobile-data");
    first.service.bindSender(secondOrder.paymentIntent.id, secondSession.userId, payer);

    const results = await Promise.all([
      runAttemptWorker({
        operation: "reserve",
        databasePath,
        config,
        userId: first.userId,
        intentId: first.intentId,
        attemptId: randomUUID(),
      }),
      runAttemptWorker({
        operation: "reserve",
        databasePath,
        config,
        userId: secondSession.userId,
        intentId: secondOrder.paymentIntent.id,
        attemptId: randomUUID(),
      }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(first.service.getCurrentPaymentAttempt(first.intentId, first.userId)?.status).toBe("reserved");
    expect(
      first.service.getCurrentPaymentAttempt(secondOrder.paymentIntent.id, secondSession.userId)?.status,
    ).toBe("reserved");
  });

  it("returns a generic 409 conflict for a reservation blocked by another intent", async () => {
    const api = await startApi();
    const secondOrder = addBoundOrder(api);
    const session = {
      cookie: `qdefai_session=${api.sessionToken}`,
      csrfToken: api.csrfToken,
    };
    const reserveIntent = async (intentId: string) =>
      fetch(`${api.baseUrl}/api/payment-intents/${intentId}/attempts`, {
        method: "POST",
        headers: sessionHeaders(session, true),
        body: JSON.stringify({ attemptId: randomUUID() }),
      });

    expect((await reserveIntent(api.intentId)).status).toBe(201);
    const blocked = await reserveIntent(secondOrder.paymentIntent.id);
    const body = await blocked.json();

    expect(blocked.status).toBe(409);
    expect(body).toEqual({ error: "An unresolved payment attempt already exists." });
    expect(JSON.stringify(body)).not.toContain(api.orderId);
    expect(JSON.stringify(body)).not.toContain(secondOrder.id);
  });

  it("keeps a rejected attempt locked across different intents", async () => {
    const fixture = setup();
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    fixture.chain.response = validDianaResponse("wrong memo");
    await expect(
      fixture.service.verifyPaymentAttempt(fixture.intentId, fixture.userId, attemptId),
    ).resolves.toMatchObject({ verification: { status: "rejected" } });
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)?.status).toBe("rejected");

    const secondOrder = addBoundOrder(fixture);
    expect(() =>
      fixture.service.reservePaymentAttempt(
        secondOrder.paymentIntent.id,
        fixture.userId,
        randomUUID(),
      ),
    ).toThrow("An unresolved payment attempt already exists.");
  });

  it.each(["pending", "broadcast_unknown"] as const)(
    "keeps a %s attempt locked across different intents",
    async (status) => {
      const fixture = setup();
      const attemptId =
        status === "broadcast_unknown"
          ? startUnknownAttempt(fixture)
          : randomUUID();
      if (status === "pending") {
        fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
        fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
        fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
        fixture.chain.response = null;
        await expect(
          fixture.service.verifyPaymentAttempt(fixture.intentId, fixture.userId, attemptId),
        ).resolves.toMatchObject({ verification: { status: "pending" } });
      }
      expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)?.status).toBe(status);

      const secondOrder = addBoundOrder(fixture);
      expect(() =>
        fixture.service.reservePaymentAttempt(
          secondOrder.paymentIntent.id,
          fixture.userId,
          randomUUID(),
        ),
      ).toThrow("An unresolved payment attempt already exists.");
    },
  );

  it("allows a new intent after an attempt is verified or released", async () => {
    const releasedFixture = setup();
    const releasedAttemptId = randomUUID();
    releasedFixture.service.reservePaymentAttempt(
      releasedFixture.intentId,
      releasedFixture.userId,
      releasedAttemptId,
    );
    releasedFixture.service.releaseReservedPaymentAttempt(
      releasedFixture.intentId,
      releasedFixture.userId,
      releasedAttemptId,
    );
    const afterRelease = addBoundOrder(releasedFixture);
    expect(
      releasedFixture.service.reservePaymentAttempt(
        afterRelease.paymentIntent.id,
        releasedFixture.userId,
        randomUUID(),
      ).created,
    ).toBe(true);

    const verifiedFixture = setup();
    const verifiedAttemptId = randomUUID();
    verifiedFixture.service.reservePaymentAttempt(
      verifiedFixture.intentId,
      verifiedFixture.userId,
      verifiedAttemptId,
    );
    verifiedFixture.service.startPaymentAttempt(
      verifiedFixture.intentId,
      verifiedFixture.userId,
      verifiedAttemptId,
    );
    verifiedFixture.service.associatePaymentAttemptHash(
      verifiedFixture.intentId,
      verifiedFixture.userId,
      verifiedAttemptId,
      hash,
    );
    const order = verifiedFixture.service.getOrder(verifiedFixture.userId, verifiedFixture.orderId);
    verifiedFixture.chain.response = validDianaResponse(order.paymentIntent.memo);
    await expect(
      verifiedFixture.service.verifyPaymentAttempt(
        verifiedFixture.intentId,
        verifiedFixture.userId,
        verifiedAttemptId,
      ),
    ).resolves.toMatchObject({ verification: { status: "verified" } });
    const afterVerification = addBoundOrder(verifiedFixture);
    expect(
      verifiedFixture.service.reservePaymentAttempt(
        afterVerification.paymentIntent.id,
        verifiedFixture.userId,
        randomUUID(),
      ).created,
    ).toBe(true);
  });

  it("persists one transaction hash idempotently and rejects a conflicting hash", () => {
    const fixture = setup();
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);

    const first = fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    const duplicate = fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    expect(first).toMatchObject({ status: "hash_recorded", txHash: hash });
    expect(duplicate).toEqual(first);
    expect(() =>
      fixture.service.associatePaymentAttemptHash(
        fixture.intentId,
        fixture.userId,
        attemptId,
        "D".repeat(64),
      ),
    ).toThrow("A different transaction hash is already associated with this attempt.");
  });

  it("serializes concurrent hash association across separate database connections", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-hash-race-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);

    const results = await Promise.all([
      runAttemptWorker({
        operation: "associate",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: fixture.intentId,
        attemptId,
        txHash: hash,
      }),
      runAttemptWorker({
        operation: "associate",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: fixture.intentId,
        attemptId,
        txHash: "D".repeat(64),
      }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    expect(["C".repeat(64), "D".repeat(64)]).toContain(
      fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)?.txHash,
    );
  });

  it("does not release an attempt after broadcast has started", () => {
    const fixture = setup();
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    expect(() =>
      fixture.service.releaseReservedPaymentAttempt(fixture.intentId, fixture.userId, attemptId),
    ).toThrow("Only an attempt that has not entered broadcast can be released.");
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)?.status).toBe("broadcasting");
  });

  it("can release a pre-broadcast reservation and reserve a replacement", () => {
    const fixture = setup();
    const firstId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, firstId);
    expect(fixture.service.releaseReservedPaymentAttempt(fixture.intentId, fixture.userId, firstId).status).toBe(
      "released",
    );
    expect(reserve(fixture).created).toBe(true);
  });

  it("keeps ambiguous outcomes locked and supports hash recovery after interruption", async () => {
    const fixture = setup();
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    const unknown = fixture.service.markPaymentAttemptUnknown(fixture.intentId, fixture.userId, attemptId);
    expect(unknown.status).toBe("broadcast_unknown");
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");

    fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    const recovered = await fixture.service.verifyPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    expect(recovered.verification).toEqual({ status: "pending", txHash: hash });
    expect(recovered.attempt).toMatchObject({ status: "pending", txHash: hash });
  });

  it("keeps a single memo match inconclusive when RPC cannot certify index completeness", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    setSearchPages(fixture.chain, [hash]);
    fixture.chain.transactions.set(hash, validDianaResponse(memo));

    const recovered = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(recovered).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
    expect(fixture.chain.searchCalls).toEqual([
      { recipient: merchant, page: 1, perPage: 100 },
      { recipient: merchant, page: 2, perPage: 100 },
    ]);
    expect(fixture.chain.transactionCalls).toEqual([hash]);
  });

  it("leaves an unindexed transaction unresolved without releasing the attempt", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("fails closed on RPC search errors and preserves the unresolved lock", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.chain.searchError = new ChainGatewayError("Diana transaction search request timed out.", {
      category: "REQUEST_TIMEOUT",
      pageNumber: 1,
    });

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "REQUEST_TIMEOUT",
        pageNumber: 1,
        phase: "primary",
      },
    });
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("records sentinel-page failures without changing the unresolved attempt", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.chain.searchPages.set(1, { totalCount: 0, hashes: [] });
    fixture.chain.searchErrorsByPage.set(
      2,
      new ChainGatewayError("Diana transaction search returned an HTTP error.", {
        category: "HTTP_ERROR",
        pageNumber: 2,
        httpStatus: 503,
      }),
    );

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "SENTINEL_PAGE_FAILURE",
        causeCategory: "HTTP_ERROR",
        pageNumber: 2,
        httpStatus: 503,
        phase: "sentinel",
      },
    });
    expect(fixture.chain.searchCalls.map((call) => call.page)).toEqual([1, 2]);
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("checks RPC chain identity before searching and fails closed on a mismatch", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.chain.rpcNetwork = "different-chain";

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(fixture.chain.searchCalls).toHaveLength(0);
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
  });

  it("fails closed when the RPC identity endpoint is unavailable", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.chain.rpcError = new ChainGatewayError("RPC status timeout");

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(fixture.chain.searchCalls).toHaveLength(0);
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
  });

  it("paginates unique recipient hashes but remains inconclusive without an index guarantee", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      (index + 1).toString(16).padStart(64, "0").toUpperCase(),
    );
    const finalHash = "E".repeat(64);
    setSearchPages(fixture.chain, [...firstPage, finalHash]);
    for (const candidateHash of firstPage) {
      fixture.chain.transactions.set(candidateHash, validDianaResponse("unrelated memo", { txHash: candidateHash }));
    }
    fixture.chain.transactions.set(finalHash, validDianaResponse(memo, { txHash: finalHash }));

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, txHash: null, status: "broadcast_unknown" },
    });
    expect(fixture.chain.searchCalls.map((call) => call.page)).toEqual([1, 2, 3]);
    expect(fixture.chain.transactionCalls).toHaveLength(101);
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
  });

  it("returns incomplete when a sub-limit total underreports results visible on the sentinel page", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.chain.searchPages.set(1, { totalCount: 1, hashes: [hash] });
    fixture.chain.searchPages.set(2, { totalCount: 1, hashes: ["D".repeat(64)] });
    fixture.chain.transactions.set(hash, validDianaResponse("matching memo"));

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "PAGINATION_INCONSISTENCY",
        pageNumber: 2,
        phase: "sentinel",
      },
    });
    expect(fixture.chain.searchCalls.map((call) => call.page)).toEqual([1, 2]);
    expect(fixture.chain.transactionCalls).toHaveLength(0);
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
  });

  it("does not treat a fully paged 999-result scan as proof of index completeness", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const hashes = Array.from({ length: 999 }, (_, index) =>
      (index + 1).toString(16).padStart(64, "0").toUpperCase(),
    );
    setSearchPages(fixture.chain, hashes);
    fixture.chain.response = validDianaResponse("unrelated memo");

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(fixture.chain.searchCalls.map((call) => call.page)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(fixture.chain.transactionCalls).toHaveLength(999);
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
  });

  it.each([
    ["adjacent", 101],
    ["non-adjacent", 201],
  ])("returns incomplete on %s duplicate transaction hashes between pages", async (kind, totalCount) => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const allHashes = Array.from({ length: totalCount }, (_, index) =>
      (index + 1).toString(16).padStart(64, "0").toUpperCase(),
    );
    setSearchPages(fixture.chain, allHashes);
    const repeatedHash = allHashes[0];
    if (!repeatedHash) throw new Error("Duplicate-page fixture hash is missing.");

    if (kind === "adjacent") {
      fixture.chain.searchPages.set(2, { totalCount, hashes: [repeatedHash] });
    } else {
      fixture.chain.searchPages.set(3, { totalCount, hashes: [repeatedHash] });
    }

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "DUPLICATE_TRANSACTION_HASH",
        pageNumber: kind === "adjacent" ? 2 : 3,
        phase: "primary",
      },
    });
    expect(fixture.chain.transactionCalls).toHaveLength(0);
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("fails closed when a search page is incomplete or the scan limit is reached", async () => {
    const incomplete = setup();
    const incompleteAttemptId = startUnknownAttempt(incomplete);
    incomplete.chain.searchPages.set(1, { totalCount: 2, hashes: [hash] });
    await expect(
      incomplete.service.recoverPaymentAttempt(incomplete.intentId, incomplete.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: incompleteAttemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "INCOMPLETE_PAGE",
        pageNumber: 1,
        phase: "primary",
      },
    });
    expect(incomplete.service.getCurrentPaymentAttempt(incomplete.intentId, incomplete.userId)).toMatchObject({
      id: incompleteAttemptId,
      status: "broadcast_unknown",
      txHash: null,
    });

    const capped = setup();
    const cappedAttemptId = startUnknownAttempt(capped);
    capped.chain.searchPages.set(1, { totalCount: 1_000, hashes: [] });
    await expect(
      capped.service.recoverPaymentAttempt(capped.intentId, capped.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: cappedAttemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "SCAN_LIMIT_REACHED",
        pageNumber: 1,
        phase: "primary",
      },
    });
    expect(capped.service.getCurrentPaymentAttempt(capped.intentId, capped.userId)).toMatchObject({
      id: cappedAttemptId,
      status: "broadcast_unknown",
      txHash: null,
    });

    const changingTotals = setup();
    const changingTotalsAttemptId = startUnknownAttempt(changingTotals);
    changingTotals.chain.searchPages.set(1, { totalCount: 1, hashes: [hash] });
    changingTotals.chain.searchPages.set(2, { totalCount: 2, hashes: [] });
    await expect(
      changingTotals.service.recoverPaymentAttempt(changingTotals.intentId, changingTotals.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: changingTotalsAttemptId, status: "broadcast_unknown", txHash: null },
      diagnostic: {
        category: "PAGINATION_INCONSISTENCY",
        pageNumber: 2,
        phase: "sentinel",
      },
    });
    expect(changingTotals.chain.transactionCalls).toHaveLength(0);
  });

  it("preserves the unresolved attempt if RPC returns a hash that REST cannot retrieve", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    setSearchPages(fixture.chain, [hash]);
    fixture.chain.transactions.set(hash, null);

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("keeps multiple exact-memo candidates ambiguous and does not associate either hash", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    const secondHash = "D".repeat(64);
    setSearchPages(fixture.chain, [hash, secondHash]);
    fixture.chain.transactions.set(hash, validDianaResponse(memo));
    fixture.chain.transactions.set(secondHash, validDianaResponse(memo, { txHash: secondHash }));

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "ambiguous",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("does not associate a transaction hash already held by another attempt", async () => {
    const fixture = setup();
    const unresolvedAttemptId = startUnknownAttempt(fixture);
    const otherUser = fixture.service.createWebSession();
    const otherOrder = fixture.service.createOrder(otherUser.userId, "airtime");
    fixture.service.bindSender(otherOrder.paymentIntent.id, otherUser.userId, payer);
    const otherAttemptId = randomUUID();
    fixture.service.reservePaymentAttempt(otherOrder.paymentIntent.id, otherUser.userId, otherAttemptId);
    fixture.service.startPaymentAttempt(otherOrder.paymentIntent.id, otherUser.userId, otherAttemptId);
    fixture.service.associatePaymentAttemptHash(
      otherOrder.paymentIntent.id,
      otherUser.userId,
      otherAttemptId,
      hash,
    );
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    setSearchPages(fixture.chain, [hash]);
    fixture.chain.transactions.set(hash, validDianaResponse(memo));

    await expect(
      fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId),
    ).resolves.toMatchObject({
      outcome: "incomplete",
      attempt: { id: unresolvedAttemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: unresolvedAttemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(
      fixture.service.getCurrentPaymentAttempt(otherOrder.paymentIntent.id, otherUser.userId),
    ).toMatchObject({ id: otherAttemptId, status: "hash_recorded", txHash: hash });
  });

  it.each([
    ["wrong sender", { senderAddress: merchant }],
    ["wrong recipient", { recipientAddress: payer }],
    ["wrong amount", { amount: "9999" }],
    ["wrong denomination", { denom: "other" }],
    ["failed execution", { code: 7 }],
  ])("does not settle memo candidates with %s while index completeness is unproven", async (_label, overrides) => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    setSearchPages(fixture.chain, [hash]);
    fixture.chain.transactions.set(hash, validDianaResponse(memo, overrides));

    const result = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(result).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
  });

  it("does not reassociate an existing hash and makes repeated recovery idempotent", async () => {
    const fixture = setup();
    const attemptId = startUnknownAttempt(fixture);
    fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    fixture.chain.response = null;

    const first = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);
    const second = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(first).toMatchObject({
      outcome: "already_associated",
      verification: { status: "pending", txHash: hash },
      attempt: { id: attemptId, status: "pending", txHash: hash },
    });
    expect(second).toMatchObject({
      outcome: "already_associated",
      verification: { status: "pending", txHash: hash },
      attempt: { id: attemptId, status: "pending", txHash: hash },
    });
    expect(fixture.chain.searchCalls).toHaveLength(0);
    expect(fixture.chain.transactionCalls).toEqual([hash, hash]);
  });

  it("keeps concurrent lost-hash recovery calls inconclusive and settles nothing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-recovery-race-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const attemptId = startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    const searchPages = {
      1: { totalCount: 1, hashes: [hash] },
      2: { totalCount: 1, hashes: [] },
    };
    const transactions = { [hash]: validDianaResponse(memo) };

    const results = await Promise.all([
      runAttemptWorker({
        operation: "recover",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: fixture.intentId,
        attemptId,
        searchPages,
        transactions,
      }),
      runAttemptWorker({
        operation: "recover",
        databasePath,
        config,
        userId: fixture.userId,
        intentId: fixture.intentId,
        attemptId,
        searchPages,
        transactions,
      }),
    ]);

    expect(results).toEqual([
      {
        ok: true,
        recovery: {
          outcome: "incomplete",
          reason: "Diana RPC cannot certify transaction-index completeness; manual reconciliation is required.",
          attempt: expect.objectContaining({ id: attemptId, status: "broadcast_unknown", txHash: null }),
        },
      },
      {
        ok: true,
        recovery: {
          outcome: "incomplete",
          reason: "Diana RPC cannot certify transaction-index completeness; manual reconciliation is required.",
          attempt: expect.objectContaining({ id: attemptId, status: "broadcast_unknown", txHash: null }),
        },
      },
    ]);
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(fixture.store.hasAcceptedHash(hash)).toBe(false);
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId)).toMatchObject({
      status: "pending_payment",
      paymentIntent: { status: "open", txHash: null },
    });
    expect(() => reserve(fixture)).toThrow("An unresolved payment attempt already exists.");
  });

  it("never invokes wallet or broadcast behavior during backend recovery", async () => {
    const fixture = setup();
    startUnknownAttempt(fixture);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;
    setSearchPages(fixture.chain, [hash]);
    fixture.chain.transactions.set(hash, validDianaResponse(memo));

    await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);

    expect(fixture.chain.broadcastCalls).toBe(0);
    expect(fixture.chain).not.toHaveProperty("signAndBroadcast");
    expect(fixture.chain).not.toHaveProperty("connectWallet");
  });

  it("preserves attempt state and authenticated recovery across database and server reloads", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-payment-attempt-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.markPaymentAttemptUnknown(fixture.intentId, fixture.userId, attemptId);
    const recovery = await fixture.service.recoverPaymentAttempt(fixture.intentId, fixture.userId);
    expect(recovery).toMatchObject({
      outcome: "incomplete",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    fixture.store.close();
    stores.splice(stores.indexOf(fixture.store), 1);

    const reopenedStore = new PaymentStore(databasePath);
    stores.push(reopenedStore);
    const reopenedService = new PaymentService(config, reopenedStore, new MockChain());
    expect(reopenedService.getWebSession(fixture.sessionToken)?.userId).toBe(fixture.userId);
    expect(reopenedService.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });

    const server = createApiServer(reopenedService);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const recovered = await fetch(
      `http://127.0.0.1:${address.port}/api/payment-intents/${fixture.intentId}/attempts/current`,
      { headers: { cookie: `qdefai_session=${fixture.sessionToken}` } },
    );
    expect(recovered.status).toBe(200);
    await expect(recovered.json()).resolves.toMatchObject({
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
  });

  it("settles once when the same attempt is verified concurrently across connections", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-settlement-race-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "attempts.sqlite");
    const fixture = setup(databasePath);
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    const memo = fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.memo;

    const response = validDianaResponse(memo);
    fixture.chain.response = response;
    const staleIntentReadBarrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const staleVerifier = createAttemptWorker({
      operation: "verify-stale",
      databasePath,
      config,
      userId: fixture.userId,
      intentId: fixture.intentId,
      attemptId,
      staleIntentReadBarrier,
      txHash: hash,
      chainResponse: response,
    });
    await expect(nextAttemptWorkerMessage(staleVerifier)).resolves.toMatchObject({
      phase: "stale-intent-captured",
    });

    const firstResult = await fixture.service.verifyPaymentAttempt(
      fixture.intentId,
      fixture.userId,
      attemptId,
    );
    expect(firstResult.verification).toEqual({ status: "verified", txHash: hash });
    expect(firstResult.attempt.status).toBe("verified");

    const barrier = new Int32Array(staleIntentReadBarrier);
    Atomics.store(barrier, 0, 1);
    Atomics.notify(barrier, 0);
    const staleResult = await nextAttemptWorkerMessage(staleVerifier);

    expect(staleResult).toMatchObject({
      ok: true,
      result: {
        verification: { status: "verified", txHash: hash },
        attempt: { id: attemptId, status: "verified", txHash: hash },
      },
    });
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId).status).toBe("paid");
    expect(fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId)).toMatchObject({
      id: attemptId,
      status: "verified",
      txHash: hash,
    });
  });

  it("reconciles an already-paid intent with its persisted accepted hash", async () => {
    const fixture = setup();
    const attemptId = randomUUID();
    fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.startPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    fixture.service.associatePaymentAttemptHash(fixture.intentId, fixture.userId, attemptId, hash);
    const order = fixture.service.getOrder(fixture.userId, fixture.orderId);
    fixture.chain.response = validDianaResponse(order.paymentIntent.memo);

    const first = await fixture.service.verifyPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    const retry = await fixture.service.verifyPaymentAttempt(fixture.intentId, fixture.userId, attemptId);
    expect(first.verification).toEqual({ status: "verified", txHash: hash });
    expect(retry.verification).toEqual({ status: "verified", txHash: hash });
    expect(retry.attempt).toMatchObject({ status: "verified", txHash: hash });
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId).paymentIntent.txHash).toBe(hash);
    expect(() => reserve(fixture)).toThrow("Payment intent is already paid.");
  });

  it("protects attempt APIs with session ownership and CSRF validation", async () => {
    const api = await startApi();
    const owner = await api.createSession();
    const other = await api.createSession();
    const orderResponse = await fetch(`${api.baseUrl}/api/orders`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ serviceId: "airtime", recipientPhone: "08012345678" }),
    });
    const { order } = (await orderResponse.json()) as {
      order: { paymentIntent: { id: string } };
    };
    const bindResponse = await fetch(`${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/bind`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ senderAddress: payer }),
    });
    expect(bindResponse.status).toBe(200);

    const attemptId = randomUUID();
    const missingCsrf = await fetch(
      `${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts`,
      {
        method: "POST",
        headers: { cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ attemptId }),
      },
    );
    expect(missingCsrf.status).toBe(403);

    const unauthenticated = await fetch(
      `${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts/current`,
    );
    expect(unauthenticated.status).toBe(401);

    const unauthorized = await fetch(
      `${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts/current`,
      { headers: { cookie: other.cookie } },
    );
    expect(unauthorized.status).toBe(404);

    const reserved = await fetch(`${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ attemptId }),
    });
    expect(reserved.status).toBe(201);
    await expect(reserved.json()).resolves.toMatchObject({
      attempt: { id: attemptId, status: "reserved", paymentIntentId: order.paymentIntent.id },
    });
  });

  it("protects lost-hash recovery with owner session, CSRF, and an empty request body", async () => {
    const api = await startApi();
    const attemptId = startUnknownAttempt(api);
    const ownerSession = api.service.getWebSession(api.sessionToken);
    if (!ownerSession) throw new Error("Fixture owner session disappeared.");
    const recoveryUrl = `${api.baseUrl}/api/payment-intents/${api.intentId}/attempts/recover`;

    const unauthenticated = await fetch(recoveryUrl, { method: "POST" });
    expect(unauthenticated.status).toBe(401);

    const missingCsrf = await fetch(recoveryUrl, {
      method: "POST",
      headers: { cookie: `qdefai_session=${api.sessionToken}` },
    });
    expect(missingCsrf.status).toBe(403);

    const other = await api.createSession();
    const wrongOwner = await fetch(recoveryUrl, {
      method: "POST",
      headers: sessionHeaders(other),
    });
    expect(wrongOwner.status).toBe(404);

    const suppliedCandidate = await fetch(recoveryUrl, {
      method: "POST",
      headers: sessionHeaders({ cookie: `qdefai_session=${api.sessionToken}`, csrfToken: ownerSession.csrfToken }, true),
      body: JSON.stringify({ recipient: payer, memo: "browser-selected", txHash: hash }),
    });
    expect(suppliedCandidate.status).toBe(400);

    const recovered = await fetch(recoveryUrl, {
      method: "POST",
      headers: sessionHeaders({ cookie: `qdefai_session=${api.sessionToken}`, csrfToken: ownerSession.csrfToken }),
    });
    expect(recovered.status).toBe(200);
    await expect(recovered.json()).resolves.toMatchObject({
      outcome: "incomplete",
      reason: "Diana RPC cannot certify transaction-index completeness; manual reconciliation is required.",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(() => reserve(api)).toThrow("An unresolved payment attempt already exists.");
  });

  it("keeps structured Diana search diagnostics out of the public recovery response", async () => {
    const api = await startApi();
    const attemptId = startUnknownAttempt(api);
    api.chain.searchError = new ChainGatewayError("Diana transaction search returned an HTTP error.", {
      category: "HTTP_ERROR",
      pageNumber: 1,
      httpStatus: 503,
    });

    const recovered = await fetch(
      `${api.baseUrl}/api/payment-intents/${api.intentId}/attempts/recover`,
      {
        method: "POST",
        headers: sessionHeaders({
          cookie: `qdefai_session=${api.sessionToken}`,
          csrfToken: api.csrfToken,
        }),
      },
    );
    const body = await recovered.json();

    expect(recovered.status).toBe(200);
    expect(body).toMatchObject({
      outcome: "incomplete",
      reason: "Diana RPC search could not establish complete page coverage.",
      attempt: { id: attemptId, status: "broadcast_unknown", txHash: null },
    });
    expect(body).not.toHaveProperty("diagnostic");
    expect(api.service.getCurrentPaymentAttempt(api.intentId, api.userId)).toMatchObject({
      id: attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(() => reserve(api)).toThrow("An unresolved payment attempt already exists.");
  });

  it("supports reservation, hash association, and verification through the authenticated API", async () => {
    const api = await startApi();
    const owner = await api.createSession();
    const orderResponse = await fetch(`${api.baseUrl}/api/orders`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ serviceId: "airtime", recipientPhone: "08012345678" }),
    });
    const { order } = (await orderResponse.json()) as {
      order: { paymentIntent: { id: string } };
    };
    await fetch(`${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/bind`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ senderAddress: payer }),
    });

    const attemptId = randomUUID();
    const attemptUrl = `${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts/${attemptId}`;
    const reservation = await fetch(`${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ attemptId }),
    });
    expect(reservation.status).toBe(201);

    const started = await fetch(`${attemptUrl}/broadcasting`, {
      method: "POST",
      headers: sessionHeaders(owner),
    });
    expect(started.status).toBe(200);
    await expect(started.json()).resolves.toMatchObject({
      started: true,
      attempt: { status: "broadcasting" },
    });

    const associated = await fetch(`${attemptUrl}/hash`, {
      method: "POST",
      headers: sessionHeaders(owner, true),
      body: JSON.stringify({ txHash: hash }),
    });
    expect(associated.status).toBe(200);

    const status = await fetch(
      `${api.baseUrl}/api/payment-intents/${order.paymentIntent.id}/attempts/current`,
      { headers: { cookie: owner.cookie } },
    );
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({
      attempt: { id: attemptId, status: "hash_recorded", txHash: hash },
    });

    const verification = await fetch(`${attemptUrl}/verify`, {
      method: "POST",
      headers: sessionHeaders(owner),
    });
    expect(verification.status).toBe(200);
    await expect(verification.json()).resolves.toMatchObject({
      verification: { status: "pending", txHash: hash },
      attempt: { id: attemptId, status: "pending", txHash: hash },
    });
  });
});
