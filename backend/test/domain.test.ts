import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations } from "../src/migrations";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";

const config: RuntimeConfig = {
  merchantAddress: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
};

const chain: ChainGateway = {
  async getNetwork() {
    return "qorechain-diana";
  },
  async getRpcNetwork() {
    return "qorechain-diana";
  },
  async getTransaction() {
    return null;
  },
  async searchTransactionsByRecipient() {
    return { totalCount: 0, hashes: [] };
  },
};

const stores: PaymentStore[] = [];

function setup(): { store: PaymentStore; service: PaymentService } {
  const store = new PaymentStore(":memory:");
  stores.push(store);
  return { store, service: new PaymentService(config, store, chain) };
}

function createLinkChallenge(store: PaymentStore, userId: string, now: number) {
  const challenge = randomBytes(32).toString("base64url");
  const challengeHash = createHash("sha256").update(challenge).digest("hex");
  return {
    challenge,
    challengeHash,
    ...store.createTelegramLinkChallenge(userId, challengeHash, now),
  };
}

function createVersionOneDatabase(filename: string, blockAttemptIndex = false): Database.Database {
  const database = new Database(filename);
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO schema_migrations (version, applied_at) VALUES (1, 100);
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE payment_intents (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      denom TEXT NOT NULL,
      amount_base_units TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      memo TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      sender_address TEXT,
      status TEXT NOT NULL CHECK (status IN ('open', 'paid')),
      tx_hash TEXT UNIQUE
    );
    ${blockAttemptIndex ? "CREATE TABLE migration_blocker (id TEXT); CREATE INDEX payment_attempts_user_intent ON migration_blocker(id);" : ""}
  `);
  return database;
}

function createVersionThreeDatabase(filename: string): Database.Database {
  const database = new Database(filename);
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO schema_migrations (version, applied_at) VALUES (1, 100), (2, 200), (3, 300);
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE user_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      provider TEXT NOT NULL CHECK (provider IN ('web', 'telegram')),
      provider_subject TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (provider, provider_subject),
      UNIQUE (user_id, provider)
    );
  `);
  return database;
}

function createVersionEightDatabaseWithoutPairingCancellation(
  filename: string,
): Database.Database {
  const database = new Database(filename);
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO schema_migrations (version, applied_at)
      VALUES (1, 100), (2, 200), (3, 300), (4, 400),
             (5, 500), (6, 600), (7, 700), (8, 800);
    CREATE TABLE telegram_pairing_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      telegram_user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
      consumed_at INTEGER,
      user_id TEXT,
      CHECK (consumed_at IS NULL OR consumed_at >= created_at),
      CHECK ((consumed_at IS NULL AND user_id IS NULL) OR
             (consumed_at IS NOT NULL AND user_id IS NOT NULL))
    );
    CREATE INDEX telegram_pairing_sessions_user_expiry
      ON telegram_pairing_sessions(telegram_user_id, expires_at);
    CREATE TABLE user_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_subject TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE payment_intents (
      id TEXT PRIMARY KEY,
      memo TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE payment_transactions (
      id TEXT PRIMARY KEY,
      payment_intent_id TEXT NOT NULL,
      tx_hash TEXT NOT NULL
    );
    INSERT INTO telegram_pairing_sessions
      (id, token_hash, telegram_user_id, created_at, expires_at)
    VALUES ('11111111-1111-4111-8111-111111111111', '${"a".repeat(64)}', '123456789', 100, 1000);
    INSERT INTO payment_intents (id, memo, status)
      VALUES ('preserved-intent', 'preserved-memo', 'paid');
    INSERT INTO payment_transactions (id, payment_intent_id, tx_hash)
      VALUES ('preserved-transaction', 'preserved-intent', '${"b".repeat(64)}');
  `);
  return database;
}

function waitForWorkerPhase(worker: Worker, phase: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.removeListener("message", onMessage);
      worker.removeListener("error", onError);
      reject(new Error(`Timed out waiting for Telegram-link worker phase '${phase}'.`));
    }, 10_000);
    const onMessage = (message: unknown) => {
      if (message === null || typeof message !== "object" || !("phase" in message)) return;
      if (message.phase !== phase) return;
      clearTimeout(timer);
      worker.removeListener("message", onMessage);
      worker.removeListener("error", onError);
      resolve(message as Record<string, unknown>);
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      worker.removeListener("message", onMessage);
      worker.removeListener("error", onError);
      reject(error);
    };
    worker.on("message", onMessage);
    worker.once("error", onError);
  });

  it("adds the missing pairing cancellation column once and preserves existing records", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-v8-pairing-migration-"));
    const filename = join(directory, "qdefai.sqlite");
    const database = createVersionEightDatabaseWithoutPairingCancellation(filename);
    try {
      applyMigrations(database);
      applyMigrations(database);

      expect(
        database.prepare("PRAGMA table_info(telegram_pairing_sessions)").all(),
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "cancelled_at", type: "INTEGER" })]),
      );
      expect(
        database
          .prepare(
            `SELECT id, token_hash, telegram_user_id, created_at, expires_at, consumed_at, user_id
             FROM telegram_pairing_sessions`,
          )
          .all(),
      ).toEqual([
        {
          id: "11111111-1111-4111-8111-111111111111",
          token_hash: "a".repeat(64),
          telegram_user_id: "123456789",
          created_at: 100,
          expires_at: 1000,
          consumed_at: null,
          user_id: null,
        },
      ]);
      expect(database.prepare("SELECT id, memo, status FROM payment_intents").all()).toEqual([
        { id: "preserved-intent", memo: "preserved-memo", status: "paid" },
      ]);
      expect(database.prepare("SELECT id, payment_intent_id, tx_hash FROM payment_transactions").all()).toEqual([
        {
          id: "preserved-transaction",
          payment_intent_id: "preserved-intent",
          tx_hash: "b".repeat(64),
        },
      ]);
      expect(database.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: 9,
      });
    } finally {
      database.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("creates a Telegram pairing session after upgrading an existing version 8 database", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-v8-pairing-create-"));
    const filename = join(directory, "qdefai.sqlite");
    const legacy = createVersionEightDatabaseWithoutPairingCancellation(filename);
    legacy.close();

    const store = new PaymentStore(filename);
    try {
      expect(
        store.createTelegramPairingSession(
          "22222222-2222-4222-8222-222222222222",
          "c".repeat(64),
          "987654321",
          200,
        ),
      ).toMatchObject({
        id: "22222222-2222-4222-8222-222222222222",
        telegramUserId: "987654321",
        consumedAt: null,
        cancelledAt: null,
        userId: null,
      });
    } finally {
      store.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("includes the pairing cancellation column on fresh database initialization", () => {
    const { store } = setup();
    const database = Reflect.get(store, "db") as Database.Database;
    expect(
      database.prepare("PRAGMA table_info(telegram_pairing_sessions)").all(),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "cancelled_at", type: "INTEGER" })]),
    );
  });
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("shared domain foundation", () => {
  it("creates distinct web users and stores only a session-token hash", () => {
    const { store } = setup();
    const first = store.createWebSession(1_800_000_000_000);
    const second = store.createWebSession(1_800_000_000_000);

    expect(first.userId).not.toBe(second.userId);
    expect(first.token).not.toBe(first.csrfToken);
    expect(store.getWebSession(first.token, 1_800_000_000_001)).toMatchObject({
      userId: first.userId,
      csrfToken: first.csrfToken,
    });
    expect(store.getWebSession(first.token, first.expiresAt)).toBeUndefined();
  });

  it("links a numeric Telegram identity only by consuming a hashed single-use challenge", () => {
    const { store } = setup();
    const first = store.createWebSession(1_800_000_000_000);
    const second = store.createWebSession(1_800_000_000_000);
    const challenge = createLinkChallenge(store, first.userId, 1_800_000_000_001);
    const expectedHash = challenge.challengeHash;
    const database = Reflect.get(store, "db") as Database.Database;

    expect(challenge.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge.expiresAt).toBe(1_800_000_000_001 + 10 * 60 * 1000);
    expect(
      database.prepare("SELECT challenge_hash FROM telegram_link_challenges").all(),
    ).toEqual([{ challenge_hash: expectedHash }]);
    expect(database.prepare("SELECT challenge_hash FROM telegram_link_challenges").pluck().get()).not.toBe(
      challenge.challenge,
    );
    expect(() =>
      store.consumeTelegramLinkChallenge(expectedHash, "telegram-user-123", 1_800_000_000_002),
    ).toThrow("positive numeric ID");

    expect(store.consumeTelegramLinkChallenge(expectedHash, "987654321", 1_800_000_000_002)).toBe(first.userId);
    expect(store.getUserIdByTelegramSubject("987654321")).toBe(first.userId);
    expect(() =>
      database
        .prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
           VALUES (?, ?, 'telegram', ?, ?)`,
        )
        .run("duplicate-user-provider", first.userId, "111222333", 1_800_000_000_002),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      database
        .prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
           VALUES (?, ?, 'telegram', ?, ?)`,
        )
        .run("duplicate-provider-subject", second.userId, "987654321", 1_800_000_000_002),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      store.consumeTelegramLinkChallenge(expectedHash, "123456789", 1_800_000_000_003),
    ).toThrow("already consumed");

    const secondChallenge = createLinkChallenge(store, second.userId, 1_800_000_000_004);
    const secondHash = secondChallenge.challengeHash;
    expect(() =>
      store.consumeTelegramLinkChallenge(secondHash, "987654321", 1_800_000_000_005),
    ).toThrow("already linked");
    expect(() => createLinkChallenge(store, first.userId, 1_800_000_000_006)).toThrow(
      "already has a Telegram identity",
    );
    expect(
      database.prepare("SELECT consumed_at FROM telegram_link_challenges WHERE challenge_hash = ?").get(secondHash),
    ).toEqual({ consumed_at: null });
  });

  it("rejects expired Telegram link challenges and rolls back failed links", () => {
    const { store } = setup();
    const owner = store.createWebSession(1_800_000_000_000);
    const otherOwner = store.createWebSession(1_800_000_000_000);
    const linkedChallenge = createLinkChallenge(store, owner.userId, 1_800_000_000_001);
    const linkedHash = linkedChallenge.challengeHash;
    store.consumeTelegramLinkChallenge(linkedHash, "111222333", 1_800_000_000_002);

    const expiredChallenge = createLinkChallenge(store, otherOwner.userId, 1_800_000_000_003);
    const expiredHash = expiredChallenge.challengeHash;
    expect(() =>
      store.consumeTelegramLinkChallenge(expiredHash, "444555666", expiredChallenge.expiresAt),
    ).toThrow("expired");

    const database = Reflect.get(store, "db") as Database.Database;
    expect(
      database.prepare("SELECT consumed_at FROM telegram_link_challenges WHERE challenge_hash = ?").get(expiredHash),
    ).toEqual({ consumed_at: null });
    expect(store.getUserIdByTelegramSubject("111222333")).toBe(owner.userId);
    expect(store.getUserIdByTelegramSubject("444555666")).toBeUndefined();

    const failingChallenge = createLinkChallenge(store, otherOwner.userId, 1_800_000_000_004);
    const failingHash = failingChallenge.challengeHash;
    database.exec(`
      CREATE TRIGGER reject_telegram_challenge_consumption
      BEFORE UPDATE OF consumed_at ON telegram_link_challenges
      BEGIN
        SELECT RAISE(ABORT, 'forced challenge consumption failure');
      END;
    `);
    expect(() =>
      store.consumeTelegramLinkChallenge(failingHash, "444555666", 1_800_000_000_005),
    ).toThrow("forced challenge consumption failure");
    expect(store.getUserIdByTelegramSubject("444555666")).toBeUndefined();
    expect(
      database.prepare("SELECT consumed_at FROM telegram_link_challenges WHERE challenge_hash = ?").get(failingHash),
    ).toEqual({ consumed_at: null });
  });

  it("migrates a version 3 database to the Telegram foundation schema", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-v3-to-v4-"));
    const filename = join(directory, "qdefai.sqlite");
    const database = createVersionThreeDatabase(filename);
    try {
      applyMigrations(database);
      expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
      ]);
      expect(
        database.prepare("PRAGMA table_info(telegram_link_challenges)").all(),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "challenge_hash", pk: 1 }),
          expect.objectContaining({ name: "user_id", notnull: 1 }),
          expect.objectContaining({ name: "expires_at", notnull: 1 }),
          expect.objectContaining({ name: "consumed_at" }),
        ]),
      );
      expect(
        database.prepare("PRAGMA table_info(telegram_updates)").all(),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "update_id", pk: 1 }),
          expect.objectContaining({ name: "telegram_user_id", notnull: 1 }),
          expect.objectContaining({ name: "processing_state", notnull: 1 }),
          expect.objectContaining({ name: "processed_at" }),
          expect.objectContaining({ name: "result_json" }),
        ]),
      );
      expect(
        database.prepare("PRAGMA foreign_key_list(telegram_link_challenges)").all(),
      ).toEqual([expect.objectContaining({ table: "users", from: "user_id", to: "id" })]);
    } finally {
      database.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it(
    "atomically consumes a Telegram link challenge under concurrent worker attempts",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-link-race-"));
      const filename = join(directory, "qdefai.sqlite");
      const store = new PaymentStore(filename);
      stores.push(store);
      const owner = store.createWebSession(1_800_000_000_000);
      const challenge = createLinkChallenge(store, owner.userId, 1_800_000_000_001);
      const challengeHash = challenge.challengeHash;
      const telegramUserIds = ["765432101", "765432102"];
      const workers = telegramUserIds.map(
        (telegramUserId) =>
          new Worker(new URL("./payment-attempt-worker.ts", import.meta.url), {
            workerData: {
              operation: "consume-telegram-link",
              databasePath: filename,
              config,
              userId: owner.userId,
              intentId: "unused",
              attemptId: "unused",
              challengeHash,
              telegramUserId,
              now: 1_800_000_000_002,
            },
            execArgv: ["--import", "tsx"],
          }),
      );

      try {
        await Promise.all(workers.map((worker) => waitForWorkerPhase(worker, "waiting")));
        for (const worker of workers) worker.postMessage("start");
        await Promise.all(workers.map((worker) => waitForWorkerPhase(worker, "ready")));
        const resultsPromise = Promise.all(
          workers.map((worker) => waitForWorkerPhase(worker, "result")),
        );
        for (const worker of workers) worker.postMessage("consume");
        const results = await resultsPromise;

        expect(results.filter((result) => result.ok === true)).toHaveLength(1);
        expect(results.filter((result) => result.ok === false)).toHaveLength(1);
        expect(telegramUserIds.filter((id) => store.getUserIdByTelegramSubject(id))).toHaveLength(1);
        expect(
          (Reflect.get(store, "db") as Database.Database)
            .prepare("SELECT consumed_at FROM telegram_link_challenges WHERE challenge_hash = ?")
            .get(challengeHash),
        ).toEqual({ consumed_at: 1_800_000_000_002 });
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
        store.close();
        stores.splice(stores.indexOf(store), 1);
        rmSync(filename);
        rmdirSync(directory);
      }
    },
    20_000,
  );

  it(
    "allows only one of two concurrent challenges to link the same Telegram identity",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-subject-race-"));
      const filename = join(directory, "qdefai.sqlite");
      const store = new PaymentStore(filename);
      stores.push(store);
      const firstOwner = store.createWebSession(1_800_000_000_000);
      const secondOwner = store.createWebSession(1_800_000_000_001);
      const firstChallenge = createLinkChallenge(store, firstOwner.userId, 1_800_000_000_002);
      const secondChallenge = createLinkChallenge(store, secondOwner.userId, 1_800_000_000_003);
      const challengeHashes = [firstChallenge.challengeHash, secondChallenge.challengeHash];
      const telegramUserId = "765432103";
      const workers = challengeHashes.map(
        (challengeHash) =>
          new Worker(new URL("./payment-attempt-worker.ts", import.meta.url), {
            workerData: {
              operation: "consume-telegram-link",
              databasePath: filename,
              config,
              userId: "unused",
              intentId: "unused",
              attemptId: "unused",
              challengeHash,
              telegramUserId,
              now: 1_800_000_000_004,
            },
            execArgv: ["--import", "tsx"],
          }),
      );

      try {
        await Promise.all(workers.map((worker) => waitForWorkerPhase(worker, "waiting")));
        for (const worker of workers) worker.postMessage("start");
        await Promise.all(workers.map((worker) => waitForWorkerPhase(worker, "ready")));
        const resultsPromise = Promise.all(
          workers.map((worker) => waitForWorkerPhase(worker, "result")),
        );
        for (const worker of workers) worker.postMessage("consume");
        const results = await resultsPromise;

        expect(results.filter((result) => result.ok === true)).toHaveLength(1);
        expect(results.filter((result) => result.ok === false)).toHaveLength(1);
        expect([
          firstOwner.userId,
          secondOwner.userId,
        ]).toContain(store.getUserIdByTelegramSubject(telegramUserId));
        const consumedRows = (
          Reflect.get(store, "db") as Database.Database
        ).prepare(
          "SELECT challenge_hash, consumed_at FROM telegram_link_challenges WHERE challenge_hash IN (?, ?)",
        ).all(...challengeHashes) as Array<{ challenge_hash: string; consumed_at: number | null }>;
        expect(consumedRows.filter((row) => row.consumed_at !== null)).toHaveLength(1);
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
        store.close();
        stores.splice(stores.indexOf(store), 1);
        rmSync(filename);
        rmdirSync(directory);
      }
    },
    20_000,
  );

  it("deduplicates Telegram updates and recovers pending work after reopening the store", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-updates-"));
    const filename = join(directory, "qdefai.sqlite");
    let store = new PaymentStore(filename);
    stores.push(store);
    try {
      const session = store.createWebSession(1_800_000_000_000);
      const linkChallenge = createLinkChallenge(store, session.userId, 1_800_000_000_001);
      const linkHash = linkChallenge.challengeHash;
      store.consumeTelegramLinkChallenge(linkHash, "321654987", 1_800_000_000_002);
      const receivedAt = 1_800_000_000_010;
      const orderUpdate = {
        telegramUserId: "321654987",
        command: "create_order" as const,
        serviceId: "mobile-data",
      };
      const firstInsert = store.persistTelegramUpdate(9001, orderUpdate, receivedAt);
      expect(firstInsert.inserted).toBe(true);
      expect(store.persistTelegramUpdate(9001, orderUpdate, receivedAt + 1).inserted).toBe(false);
      expect(() =>
        store.persistTelegramUpdate(
          9001,
          { telegramUserId: "321654987", command: "create_order", serviceId: "airtime" },
          receivedAt + 2,
        ),
      ).toThrow("reused with different content");

      const rawUpdateChallenge = "A".repeat(43);
      store.persistTelegramUpdate(
        9002,
        { telegramUserId: "321654987", command: "link", challenge: rawUpdateChallenge },
        receivedAt + 3,
      );
      const database = Reflect.get(store, "db") as Database.Database;
      expect(database.prepare("SELECT argument FROM telegram_updates WHERE update_id = 9002").get()).toEqual({
        argument: createHash("sha256").update(rawUpdateChallenge).digest("hex"),
      });
      const callbackPayload = {
        telegramUserId: "321654987",
        command: "callback" as const,
        callbackQueryId: "callback-9004",
        action: "transactions" as const,
      };
      store.persistTelegramUpdate(9004, callbackPayload, receivedAt + 4);

      store.close();
      stores.splice(stores.indexOf(store), 1);
      store = new PaymentStore(filename);
      stores.push(store);
      expect(store.getPendingTelegramUpdates()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            updateId: 9001,
            processingState: "pending",
            payload: orderUpdate,
            response: null,
          }),
          expect.objectContaining({
            updateId: 9004,
            processingState: "pending",
            payload: callbackPayload,
            response: null,
          }),
        ]),
      );

      const service = new PaymentService(config, store, chain);
      let orderEffects = 0;
      const processed = store.processTelegramUpdate(9001, receivedAt + 4, (payload) => {
        orderEffects += 1;
        const userId = store.getUserIdByTelegramSubject(payload.telegramUserId);
        if (!userId || payload.command !== "create_order") throw new Error("Unexpected Telegram order payload.");
        const order = service.createOrder(userId, payload.serviceId);
        return { text: `Order ${order.id} created.` };
      });
      expect(processed.status).toBe("processed");
      expect(store.processTelegramUpdate(9001, receivedAt + 5, () => {
        orderEffects += 1;
        throw new Error("A duplicate update must not execute its handler.");
      })).toMatchObject({ status: "already_processed" });
      expect(orderEffects).toBe(1);
      expect(service.listOrders(session.userId)).toHaveLength(1);
      expect(store.getPendingTelegramUpdates().map((update) => update.updateId)).toContain(9001);

      expect(() => store.markTelegramUpdateDelivered(9001, receivedAt + 3)).toThrow(
        "cannot precede processing time",
      );
      expect(store.markTelegramUpdateDelivered(9001, receivedAt + 6)).toBe(true);
      expect(store.markTelegramUpdateDelivered(9001, receivedAt + 7)).toBe(false);
      expect(store.processTelegramUpdate(9001, receivedAt + 8, () => {
        throw new Error("A delivered update must not be processed again.");
      })).toEqual({ status: "already_delivered", response: null });
      expect(store.getPendingTelegramUpdates().map((update) => update.updateId)).not.toContain(9001);
      expect(store.getPendingTelegramUpdates().map((update) => update.updateId)).toContain(9002);
      const callbackResponse = { text: "Transaction history is coming soon." };
      expect(
        store.processTelegramUpdate(9004, receivedAt + 10, (payload) => {
          expect(payload).toEqual(callbackPayload);
          return callbackResponse;
        }),
      ).toEqual({ status: "processed", response: callbackResponse });
      expect(
        store.processTelegramUpdate(9004, receivedAt + 11, () => {
          throw new Error("A cached callback update must not execute its handler again.");
        }),
      ).toEqual({ status: "already_processed", response: callbackResponse });
      expect(store.markTelegramUpdateDelivered(9004, receivedAt + 12)).toBe(true);
      expect(() => store.markTelegramUpdateDelivered(9002, receivedAt + 9)).toThrow(
        "Only processed Telegram updates",
      );
      expect(() => store.getPendingTelegramUpdates(0)).toThrow("between 1 and 1000");
    } finally {
      const storeIndex = stores.indexOf(store);
      if (storeIndex >= 0) {
        store.close();
        stores.splice(storeIndex, 1);
      }
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("rolls back Telegram order effects when processing fails", () => {
    const { store, service } = setup();
    const session = service.createWebSession();
    const challenge = createLinkChallenge(store, session.userId, 1_800_000_000_001);
    const challengeHash = challenge.challengeHash;
    store.consumeTelegramLinkChallenge(challengeHash, "987123456", 1_800_000_000_002);
    const receivedAt = 1_800_000_000_010;
    store.persistTelegramUpdate(
      9003,
      { telegramUserId: "987123456", command: "create_order", serviceId: "airtime" },
      receivedAt,
    );

    expect(() =>
      store.processTelegramUpdate(9003, receivedAt + 1, (payload) => {
        if (payload.command !== "create_order") throw new Error("Unexpected payload.");
        const userId = store.getUserIdByTelegramSubject(payload.telegramUserId);
        if (!userId) throw new Error("Telegram identity is missing.");
        service.createOrder(userId, payload.serviceId);
        throw new Error("Simulated processing failure.");
      }),
    ).toThrow("Simulated processing failure");
    expect(service.listOrders(session.userId)).toEqual([]);
    expect(store.getPendingTelegramUpdates()).toEqual([
      expect.objectContaining({ updateId: 9003, processingState: "pending" }),
    ]);
  });

  it("creates an order and its fixed-value payment intent as one association", () => {
    const { service } = setup();
    const session = service.createWebSession();
    const order = service.createOrder(session.userId, "mobile-data");

    expect(order).toMatchObject({
      userId: session.userId,
      serviceId: "mobile-data",
      serviceCode: "mobile-data",
      category: "mobile_data",
      status: "pending_payment",
      amountBaseUnits: "10000",
      denom: "uqor",
    });
    expect(order.paymentIntent).toMatchObject({
      orderId: order.id,
      userId: session.userId,
      recipient: config.merchantAddress,
      amountBaseUnits: "10000",
      denom: "uqor",
      chainId: config.chainId,
      status: "open",
    });
  });

  it("does not return an order to a different user", () => {
    const { service } = setup();
    const owner = service.createWebSession();
    const other = service.createWebSession();
    const order = service.createOrder(owner.userId, "airtime");

    expect(() => service.getOrder(other.userId, order.id)).toThrow("Order was not found.");
    expect(service.listOrders(other.userId)).toEqual([]);
  });

  it("migrates existing payment intents without discarding the legacy table", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-migration-"));
    const filename = join(directory, "qdefai.sqlite");
    const legacy = new Database(filename);
    legacy.exec(`
      CREATE TABLE payment_intents (
        id TEXT PRIMARY KEY,
        recipient TEXT NOT NULL,
        denom TEXT NOT NULL,
        amount_base_units TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        memo TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        sender_address TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'paid')),
        tx_hash TEXT UNIQUE
      );
      CREATE INDEX payment_intents_expires_at ON payment_intents(expires_at);
    `);
    legacy
      .prepare(
        `INSERT INTO payment_intents
          (id, recipient, denom, amount_base_units, chain_id, memo, created_at, expires_at,
           sender_address, status, tx_hash)
         VALUES (?, ?, 'uqor', '10000', 'qorechain-diana', ?, 100, 200, ?, ?, ?)`,
      )
      .run("legacy-paid", config.merchantAddress, "memo-paid", "qor1sender", "paid", "A".repeat(64));
    legacy
      .prepare(
        `INSERT INTO payment_intents
          (id, recipient, denom, amount_base_units, chain_id, memo, created_at, expires_at,
           status)
         VALUES (?, ?, 'uqor', '10000', 'qorechain-diana', ?, 101, 201, 'open')`,
      )
      .run("legacy-open", config.merchantAddress, "memo-open");
    legacy.close();

    const store = new PaymentStore(filename);
    try {
      expect(store.listOrders("legacy-user-v1")).toHaveLength(2);
      expect(store.getOrder("legacy-user-v1", "legacy-order-legacy-paid")).toMatchObject({
        status: "paid",
        paymentIntent: { txHash: "A".repeat(64), status: "paid" },
      });
      expect(store.getOrder("legacy-user-v1", "legacy-order-legacy-open")).toMatchObject({
        status: "pending_payment",
        paymentIntent: { status: "open", memo: "memo-open" },
      });
      expect(store.hasAcceptedHash("A".repeat(64))).toBe(true);
    } finally {
      store.close();
      const reopened = new PaymentStore(filename);
      try {
        expect(reopened.listOrders("legacy-user-v1")).toHaveLength(2);
      } finally {
        reopened.close();
      }
      const migrated = new Database(filename);
      try {
        expect(
          migrated.prepare("SELECT COUNT(*) AS count FROM payment_intents_legacy_v1").get(),
        ).toEqual({ count: 2 });
      } finally {
        migrated.close();
        rmSync(filename);
        rmdirSync(directory);
      }
    }
  });

  it("applies all migrations to a v1 database without changing existing intent records", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-v1-to-v2-"));
    const filename = join(directory, "qdefai.sqlite");
    const versionOne = createVersionOneDatabase(filename);
    versionOne
      .prepare(
        `INSERT INTO users (id, created_at) VALUES (?, ?);`,
      )
      .run("existing-user", 10);
    versionOne
      .prepare(
        `INSERT INTO payment_intents
          (id, order_id, user_id, recipient, denom, amount_base_units, chain_id, memo,
           created_at, expires_at, sender_address, status, tx_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "existing-intent",
        "existing-order",
        "existing-user",
        config.merchantAddress,
        "uqor",
        "10000",
        "qorechain-diana",
        "existing-memo",
        10,
        20,
        null,
        "open",
        null,
      );
    versionOne.close();

    try {
      const store = new PaymentStore(filename);
      store.close();
      const migrated = new Database(filename);
      try {
        expect(
          migrated.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
        ).toEqual([
          { version: 1 },
          { version: 2 },
          { version: 3 },
          { version: 4 },
          { version: 5 },
          { version: 6 },
          { version: 7 },
          { version: 8 },
          { version: 9 },
          { version: 10 },
          { version: 11 },
          { version: 12 },
        ]);
        expect(
          migrated
            .prepare("SELECT id, memo, status FROM payment_intents WHERE id = ?")
            .get("existing-intent"),
        ).toEqual({ id: "existing-intent", memo: "existing-memo", status: "open" });
        expect(
          migrated
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payment_attempts'")
            .get(),
        ).toEqual({ name: "payment_attempts" });
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("enforces the account-scoped partial index for direct inserts", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-user-index-"));
    const filename = join(directory, "qdefai.sqlite");
    const store = new PaymentStore(filename);
    stores.push(store);
    const service = new PaymentService(config, store, chain);
    const owner = service.createWebSession();
    const otherOwner = service.createWebSession();
    const firstOrder = service.createOrder(owner.userId, "airtime");
    const secondOrder = service.createOrder(owner.userId, "mobile-data");
    const otherOrder = service.createOrder(otherOwner.userId, "electricity");
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const database = new Database(filename);
    database.pragma("foreign_keys = ON");
    try {
      const insertAttempt = database.prepare(
        `INSERT INTO payment_attempts
          (id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'reserved', NULL, 10, 10)`,
      );
      insertAttempt.run("direct-attempt-a", firstOrder.paymentIntent.id, owner.userId);

      expect(() =>
        insertAttempt.run("direct-attempt-b", secondOrder.paymentIntent.id, owner.userId),
      ).toThrow(/UNIQUE constraint failed: payment_attempts\.user_id/);

      insertAttempt.run("direct-attempt-other-user", otherOrder.paymentIntent.id, otherOwner.userId);
      expect(
        database
          .prepare("SELECT id, payment_intent_id, user_id, status FROM payment_attempts ORDER BY id")
          .all(),
      ).toEqual([
        {
          id: "direct-attempt-a",
          payment_intent_id: firstOrder.paymentIntent.id,
          user_id: owner.userId,
          status: "reserved",
        },
        {
          id: "direct-attempt-other-user",
          payment_intent_id: otherOrder.paymentIntent.id,
          user_id: otherOwner.userId,
          status: "reserved",
        },
      ]);
    } finally {
      database.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("reports conflicting unresolved attempts and leaves data unchanged when migration v3 cannot apply", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-user-lock-migration-"));
    const filename = join(directory, "qdefai.sqlite");
    const store = new PaymentStore(filename);
    stores.push(store);
    const service = new PaymentService(config, store, chain);
    const session = service.createWebSession();
    const firstOrder = service.createOrder(session.userId, "airtime");
    const secondOrder = service.createOrder(session.userId, "mobile-data");
    const firstAttemptId = "conflicting-attempt-one";
    const secondAttemptId = "conflicting-attempt-two";
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const database = new Database(filename);
    try {
      database.exec(
        `DROP INDEX payment_attempts_one_unresolved_per_user;
         DROP TABLE telegram_updates;
         DROP TABLE telegram_link_challenges;
        DELETE FROM schema_migrations WHERE version IN (3, 4, 5);`,
      );
      const insertAttempt = database.prepare(
        `INSERT INTO payment_attempts
          (id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'reserved', NULL, 10, 10)`,
      );
      insertAttempt.run(firstAttemptId, firstOrder.paymentIntent.id, session.userId);
      insertAttempt.run(secondAttemptId, secondOrder.paymentIntent.id, session.userId);

      let migrationError: unknown;
      try {
        applyMigrations(database);
      } catch (cause) {
        migrationError = cause;
      }

      expect(migrationError).toBeInstanceOf(Error);
      const migrationMessage = migrationError instanceof Error ? migrationError.message : "";
      expect(migrationMessage).toContain(session.userId);
      expect(migrationMessage).toContain(firstAttemptId);
      expect(migrationMessage).toContain(secondAttemptId);
      expect(
        database
          .prepare("SELECT id, status FROM payment_attempts ORDER BY id")
          .all(),
      ).toEqual([
        { id: firstAttemptId, status: "reserved" },
        { id: secondAttemptId, status: "reserved" },
      ]);
      expect(
        database
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get("payment_attempts_one_unresolved_per_user"),
      ).toBeUndefined();
      expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
      ]);
    } finally {
      database.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("rolls back all v2 DDL and the version record when migration fails", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-migration-rollback-"));
    const filename = join(directory, "qdefai.sqlite");
    const database = createVersionOneDatabase(filename, true);
    try {
      expect(() => applyMigrations(database)).toThrow("index payment_attempts_user_intent already exists");
      expect(
        database
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payment_attempts'")
          .get(),
      ).toBeUndefined();
      expect(database.prepare("SELECT version FROM schema_migrations").all()).toEqual([{ version: 1 }]);

      database.exec("DROP INDEX payment_attempts_user_intent");
      applyMigrations(database);
      expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
      ]);
    } finally {
      database.close();
      rmSync(filename);
      rmdirSync(directory);
    }
  });
});
