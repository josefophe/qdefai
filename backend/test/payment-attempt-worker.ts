import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import type { ChainGateway, TransactionSearchPage } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";

interface WorkerInput {
  operation:
    | "associate"
    | "reserve"
    | "verify"
    | "verify-stale"
    | "recover"
    | "hold-reservation"
    | "reserve-contended"
    | "consume-telegram-link";
  databasePath: string;
  config: RuntimeConfig;
  userId: string;
  intentId: string;
  attemptId: string;
  challengeHash?: string;
  telegramUserId?: string;
  staleIntentReadBarrier?: SharedArrayBuffer;
  now?: number;
  txHash?: string;
  chainResponse?: unknown;
  searchPages?: Record<number, TransactionSearchPage>;
  transactions?: Record<string, unknown | null>;
}

const WORKER_SYNC_TIMEOUT_MS = 15_000;

function waitForParentMessage(port: NonNullable<typeof parentPort>): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = () => {
      clearTimeout(timer);
      port.removeListener("message", onMessage);
      resolve();
    };
    const timer = setTimeout(() => {
      port.removeListener("message", onMessage);
      reject(new Error(`Timed out waiting for parent synchronization after ${WORKER_SYNC_TIMEOUT_MS}ms.`));
    }, WORKER_SYNC_TIMEOUT_MS);
    port.once("message", onMessage);
  });
}

function sqliteErrorCode(cause: unknown): string | undefined {
  return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
}

async function run(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error("Payment-attempt test worker has no parent port.");
  const input = workerData as WorkerInput;
  const store = new PaymentStore(input.databasePath);
  const searchPages = new Map(
    Object.entries(input.searchPages ?? {}).map(([page, result]) => [Number(page), result]),
  );
  const transactions = new Map(Object.entries(input.transactions ?? {}));
  const chain: ChainGateway = {
    async getNetwork() {
      return input.config.chainId;
    },
    async getRpcNetwork() {
      return input.config.chainId;
    },
    async getTransaction(txHash) {
      if (transactions.has(txHash)) return transactions.get(txHash) ?? null;
      return input.chainResponse ?? null;
    },
    async searchTransactionsByRecipient(_recipient, page) {
      return searchPages.get(page) ?? { totalCount: 0, hashes: [] };
    },
  };
  const service = new PaymentService(input.config, store, chain);
  try {
    if (input.operation === "verify-stale") {
      if (!input.staleIntentReadBarrier) {
        throw new Error("Stale verification worker requires a shared read barrier.");
      }
      const barrier = new Int32Array(input.staleIntentReadBarrier);
      const getIntentForUser = store.getIntentForUser.bind(store);
      let paused = false;
      store.getIntentForUser = (intentId, userId) => {
        const intent = getIntentForUser(intentId, userId);
        if (!paused && intent?.status === "open") {
          paused = true;
          port.postMessage({ phase: "stale-intent-captured" });
          while (Atomics.load(barrier, 0) === 0) Atomics.wait(barrier, 0, 0);
        }
        return intent;
      };
    }

    if (input.operation === "consume-telegram-link") {
      if (!input.challengeHash || !input.telegramUserId) {
        throw new Error("Telegram-link worker requires a challenge hash and Telegram user ID.");
      }
      if (input.now === undefined) throw new Error("Telegram-link worker requires a controlled timestamp.");
      const startSignal = waitForParentMessage(port);
      port.postMessage({ phase: "waiting" });
      await startSignal;
      const consumeSignal = waitForParentMessage(port);
      port.postMessage({ phase: "ready" });
      await consumeSignal;
      try {
        const userId = store.consumeTelegramLinkChallenge(
          input.challengeHash,
          input.telegramUserId,
          input.now,
        );
        port.postMessage({ phase: "result", ok: true, userId });
      } catch (cause) {
        port.postMessage({
          phase: "result",
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
      return;
    }

    if (input.operation === "hold-reservation") {
      // The test holds the store's own connection open without adding a production synchronization hook.
      const database = Reflect.get(store, "db");
      if (!(database instanceof Database)) {
        throw new Error("Payment-attempt worker could not access its SQLite connection.");
      }
      try {
        database.exec("BEGIN IMMEDIATE");
        const reservation = service.reservePaymentAttempt(
          input.intentId,
          input.userId,
          input.attemptId,
        );
        if (!reservation.created) {
          throw new Error("Payment-attempt lock worker did not create its reservation.");
        }
        port.postMessage({ phase: "lock-held", ok: true, reservation });
        await waitForParentMessage(port);
        database.exec("COMMIT");
        port.postMessage({ phase: "released" });
      } finally {
        if (database.inTransaction) database.exec("ROLLBACK");
      }
      return;
    }

    if (input.operation === "reserve-contended") {
      const database = Reflect.get(store, "db");
      if (!(database instanceof Database)) {
        throw new Error("Payment-attempt contention worker could not access its SQLite connection.");
      }
      database.pragma("busy_timeout = 0");
      await waitForParentMessage(port);
      port.postMessage({ phase: "ready" });
      await waitForParentMessage(port);
      try {
        const reservation = service.reservePaymentAttempt(
          input.intentId,
          input.userId,
          input.attemptId,
        );
        port.postMessage({ phase: "unexpected-success", ok: true, reservation });
        return;
      } catch (cause) {
        const errorCode = sqliteErrorCode(cause);
        if (errorCode !== "SQLITE_BUSY") throw cause;
        port.postMessage({ phase: "sqlite-busy", errorCode });
      }

      await waitForParentMessage(port);
      try {
        const reservation = service.reservePaymentAttempt(
          input.intentId,
          input.userId,
          input.attemptId,
        );
        port.postMessage({ phase: "result", ok: true, reservation });
      } catch (cause) {
        port.postMessage({
          phase: "result",
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
      return;
    }

    if (input.operation === "associate") {
      if (!input.txHash) throw new Error("Worker hash association requires a transaction hash.");
      const attempt = service.associatePaymentAttemptHash(
        input.intentId,
        input.userId,
        input.attemptId,
        input.txHash,
      );
      port.postMessage({ ok: true, attempt });
      return;
    }

    if (input.operation === "reserve") {
      const reservation = service.reservePaymentAttempt(
        input.intentId,
        input.userId,
        input.attemptId,
      );
      port.postMessage({ ok: true, reservation });
      return;
    }

    if (input.operation === "recover") {
      const recovery = await service.recoverPaymentAttempt(input.intentId, input.userId);
      port.postMessage({ ok: true, recovery });
      return;
    }

    if (!input.txHash) throw new Error("Worker verification requires a transaction hash.");
    const result = await service.verifyPaymentAttempt(input.intentId, input.userId, input.attemptId);
    port.postMessage({ ok: true, result });
  } catch (cause) {
    port.postMessage({
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  } finally {
    store.close();
  }
}

void run();
