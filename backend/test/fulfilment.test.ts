import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  FulfilmentStoreError,
  PaymentStore,
} from "../src/store";

const stores: PaymentStore[] = [];
const workers: Worker[] = [];
const tempDirectories: string[] = [];
const BASE_TIME = 1_800_000_000_000;

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
  for (const store of stores.splice(0)) store.close();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function setup(filename = ":memory:", serviceId = "airtime", paid = true): {
  store: PaymentStore;
  orderId: string;
  userId: string;
  database: Database.Database;
} {
  const store = new PaymentStore(filename);
  stores.push(store);
  const session = store.createWebSession(BASE_TIME);
  const order = store.createOrderWithIntent({
    userId: session.userId,
    serviceId,
    recipient: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
    denom: "uqor",
    amountBaseUnits: "10000",
    chainId: "qorechain-diana",
    memo: `fulfilment-test-${Math.random()}`,
    createdAt: BASE_TIME,
    expiresAt: BASE_TIME + 900_000,
  });
  const database = Reflect.get(store, "db") as Database.Database;
  if (paid) {
    const txHash = randomBytes(32).toString("hex").toUpperCase();
    const verifiedAt = BASE_TIME + 1;
    const transaction = database.transaction(() => {
      database
        .prepare("UPDATE payment_intents SET status = 'paid', tx_hash = ? WHERE id = ?")
        .run(txHash, order.paymentIntent.id);
      database
        .prepare("UPDATE orders SET status = 'paid', updated_at = ? WHERE id = ?")
        .run(verifiedAt, order.id);
      database
        .prepare(
          `INSERT INTO payment_transactions
            (tx_hash, payment_intent_id, order_id, user_id, sender_address, recipient_address,
             denom, amount_base_units, chain_id, verified_at, verification_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'chain_verifier')`,
        )
        .run(
          txHash,
          order.paymentIntent.id,
          order.id,
          session.userId,
          "qor1testsender",
          order.paymentIntent.recipient,
          order.paymentIntent.denom,
          order.paymentIntent.amountBaseUnits,
          order.paymentIntent.chainId,
          verifiedAt,
        );
    });
    transaction.immediate();
  }
  return {
    store,
    orderId: order.id,
    userId: session.userId,
    database,
  };
}

function expectFulfilmentError(action: () => unknown, reason: FulfilmentStoreError["reason"]): void {
  let caught: unknown;
  try {
    action();
  } catch (cause) {
    caught = cause;
  }
  expect(caught).toBeInstanceOf(FulfilmentStoreError);
  expect((caught as FulfilmentStoreError).reason).toBe(reason);
}

function runClaimWorker(
  databasePath: string,
  fulfilmentId: string,
  workerId: string,
): Promise<{ ok: boolean; workerId: string; attemptId?: string; token?: string; reason?: string }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fulfilment-worker.ts", import.meta.url), {
      workerData: { databasePath, fulfilmentId, workerId },
      execArgv: ["--import", "tsx"],
    });
    workers.push(worker);
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error("Timed out waiting for fulfilment claim worker."));
    }, 15_000);
    worker.once("message", (message) => {
      clearTimeout(timer);
      resolve(message as { ok: boolean; workerId: string; attemptId?: string; token?: string; reason?: string });
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once("exit", (code) => {
      if (code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Fulfilment claim worker exited with code ${code}.`));
      }
    });
  });
}

describe("provider-independent fulfilment store", () => {
  it("creates and retrieves a fulfilment and enforces order/category constraints", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);

    expect(store.getFulfilment(fulfilment.id)).toEqual(fulfilment);
    expect(store.getFulfilmentForOrder(orderId)).toEqual(fulfilment);
    expect(store.getPendingFulfilments(BASE_TIME + 1)).toEqual([fulfilment]);
    expect(() => store.createFulfilment(orderId, "airtime", BASE_TIME + 2)).toThrow(
      "already has a fulfilment",
    );
    expectFulfilmentError(() => store.createFulfilment("missing-order", "airtime", BASE_TIME + 2), "order-not-found");
    expectFulfilmentError(
      () => store.createFulfilment(orderId, "mobile_data", BASE_TIME + 2),
      "category-mismatch",
    );
  });

  it("does not create fulfilment work before a verified payment is persisted", () => {
    const { store, orderId } = setup(":memory:", "airtime", false);
    expectFulfilmentError(
      () => store.createFulfilment(orderId, "airtime", BASE_TIME + 1),
      "order-not-paid",
    );
    expect(store.getFulfilmentForOrder(orderId)).toBeUndefined();
  });

  it("supports matching mobile-data orders", () => {
    const { store, orderId } = setup(":memory:", "mobile-data");
    expect(store.createFulfilment(orderId, "mobile_data", BASE_TIME + 1)).toMatchObject({
      category: "mobile_data",
      status: "pending",
    });
  });

  it("rejects unsupported services and requested categories", () => {
    const electricity = setup(":memory:", "electricity");
    const legacy = electricity.store.createWebSession(BASE_TIME + 1);
    const legacyOrder = electricity.store.createOrderWithIntent({
      userId: legacy.userId,
      serviceId: "legacy-payment",
      recipient: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
      denom: "uqor",
      amountBaseUnits: "10000",
      chainId: "qorechain-diana",
      memo: "fulfilment-legacy-test",
      createdAt: BASE_TIME + 1,
      expiresAt: BASE_TIME + 900_001,
    });

    expectFulfilmentError(
      () => electricity.store.createFulfilment(electricity.orderId, "airtime", BASE_TIME + 2),
      "unsupported-category",
    );
    expectFulfilmentError(
      () => electricity.store.createFulfilment(legacyOrder.id, "mobile_data", BASE_TIME + 2),
      "unsupported-category",
    );
    expectFulfilmentError(
      () => electricity.store.createFulfilment(electricity.orderId, "electricity", BASE_TIME + 2),
      "unsupported-category",
    );
  });

  it("rejects fulfilment when the persisted order category disagrees with its service catalog entry", () => {
    const { store, orderId, database } = setup();
    database
      .prepare("UPDATE orders SET category = 'mobile_data' WHERE id = ?")
      .run(orderId);
    expectFulfilmentError(
      () => store.createFulfilment(orderId, "mobile_data", BASE_TIME + 2),
      "category-mismatch",
    );
  });

  it("claims, renews and completes only with the matching active attempt and token", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const firstClaim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    const token = firstClaim.fulfilment.claimToken;
    expect(token).toBeTruthy();

    expectFulfilmentError(
      () => store.completeFulfilment(
        fulfilment.id,
        firstClaim.attempt.id,
        "worker-a",
        "wrong-token",
        BASE_TIME + 3,
      ),
      "claim-token-mismatch",
    );
    expectFulfilmentError(
      () => store.completeFulfilment(
        fulfilment.id,
        "different-attempt",
        "worker-a",
        token!,
        BASE_TIME + 3,
      ),
      "attempt-mismatch",
    );
    expectFulfilmentError(
      () =>
        store.completeFulfilment(
          fulfilment.id,
          firstClaim.attempt.id,
          "worker-a",
          token!,
          BASE_TIME + 4,
        ),
      "invalid-state",
    );
    expectFulfilmentError(
      () =>
        store.renewFulfilmentClaim(
          fulfilment.id,
          firstClaim.attempt.id,
          "worker-a",
          token!,
          BASE_TIME + 50,
          10,
        ),
      "invalid-input",
    );

    const renewed = store.renewFulfilmentClaim(
      fulfilment.id,
      firstClaim.attempt.id,
      "worker-a",
      token!,
      BASE_TIME + 50,
      100,
    );
    expect(renewed.claimExpiresAt).toBe(BASE_TIME + 150);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      firstClaim.attempt.id,
      "worker-a",
      token!,
      BASE_TIME + 60,
    );
    expectFulfilmentError(
      () => store.completeFulfilment(
        fulfilment.id,
        firstClaim.attempt.id,
        "worker-a",
        token!,
        BASE_TIME + 151,
      ),
      "claim-expired",
    );

    const completed = store.completeFulfilment(
      fulfilment.id,
      firstClaim.attempt.id,
      "worker-a",
      token!,
      BASE_TIME + 110,
      { providerName: "example-provider", providerReference: "opaque-ref-1" },
    );
    expect(completed).toMatchObject({
      status: "succeeded",
      succeededAt: BASE_TIME + 110,
      claimToken: null,
      pendingAt: null,
      nextAttemptAt: null,
    });
    expect(store.getFulfilmentAttempts(fulfilment.id)[0]).toMatchObject({
      status: "succeeded",
      finishedAt: BASE_TIME + 110,
    });
    expect(store.getFulfilmentEvents(fulfilment.id).map((event) => event.eventType)).toEqual([
      "created",
      "claimed",
      "operation_started",
      "succeeded",
    ]);
  });

  it("fences every worker mutation with the current claim token", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const claim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    const wrongToken = "incorrect-claim-token";

    expectFulfilmentError(
      () =>
        store.renewFulfilmentClaim(
          fulfilment.id,
          claim.attempt.id,
          "worker-a",
          wrongToken,
          BASE_TIME + 3,
          100,
        ),
      "claim-token-mismatch",
    );
    expectFulfilmentError(
      () =>
        store.failFulfilment(
          fulfilment.id,
          claim.attempt.id,
          "worker-a",
          wrongToken,
          BASE_TIME + 3,
          false,
          null,
        ),
      "claim-token-mismatch",
    );
    expectFulfilmentError(
      () =>
        store.releaseFulfilmentClaim(
          fulfilment.id,
          claim.attempt.id,
          "worker-a",
          wrongToken,
          BASE_TIME + 3,
          "Wrong token release must not change state.",
        ),
      "claim-token-mismatch",
    );
    expectFulfilmentError(
      () =>
        store.markFulfilmentOperationStarted(
          fulfilment.id,
          claim.attempt.id,
          "worker-a",
          wrongToken,
          BASE_TIME + 3,
        ),
      "claim-token-mismatch",
    );
    expect(store.getFulfilment(fulfilment.id)).toMatchObject({
      status: "claimed",
      claimToken: claim.fulfilment.claimToken,
      activeAttemptId: claim.attempt.id,
    });
    expect(store.getFulfilmentAttempts(fulfilment.id)[0]).toMatchObject({
      status: "running",
      operationStartedAt: null,
    });
  });

  it("distinguishes retryable and permanent failures and audits deliberate retries", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const first = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      first.attempt.id,
      "worker-a",
      first.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    const retryable = store.failFulfilment(
      fulfilment.id,
      first.attempt.id,
      "worker-a",
      first.fulfilment.claimToken!,
      BASE_TIME + 3,
      true,
      BASE_TIME + 50,
      { errorClass: "TemporaryProviderError", errorCode: "E_TEMP" },
    );
    expect(retryable).toMatchObject({
      status: "pending",
      pendingAt: BASE_TIME + 3,
      nextAttemptAt: BASE_TIME + 50,
      failedAt: null,
    });
    expect(store.getPendingFulfilments(BASE_TIME + 49)).toEqual([]);
    expect(store.getPendingFulfilments(BASE_TIME + 50)).toHaveLength(1);

    const second = store.claimFulfilment(fulfilment.id, "worker-b", BASE_TIME + 50, 100);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      second.attempt.id,
      "worker-b",
      second.fulfilment.claimToken!,
      BASE_TIME + 50,
    );
    const failed = store.failFulfilment(
      fulfilment.id,
      second.attempt.id,
      "worker-b",
      second.fulfilment.claimToken!,
      BASE_TIME + 51,
      false,
      null,
    );
    expect(failed).toMatchObject({
      status: "failed",
      pendingAt: null,
      nextAttemptAt: null,
      failedAt: BASE_TIME + 51,
    });
    expect(store.getPendingFulfilments(BASE_TIME + 100)).toEqual([]);

    const retried = store.retryFailedFulfilment(
      fulfilment.id,
      "operator-1",
      "Manual retry approved after review.",
      BASE_TIME + 52,
    );
    expect(retried).toMatchObject({
      status: "pending",
      pendingAt: BASE_TIME + 52,
      nextAttemptAt: BASE_TIME + 52,
      failedAt: null,
    });
    expect(store.getFulfilmentAttempts(fulfilment.id).map((attempt) => attempt.status)).toEqual([
      "retryable_failed",
      "permanently_failed",
    ]);
    expect(store.getFulfilmentEvents(fulfilment.id).at(-1)).toMatchObject({
      eventType: "explicit_retry",
      actor: "operator-1",
      reason: "Manual retry approved after review.",
      fromStatus: "failed",
      toStatus: "pending",
    });
  });

  it("keeps unknown outcomes out of the automatic queue until explicit evidence-backed reconciliation", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const claim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    expectFulfilmentError(
      () =>
        store.releaseFulfilmentClaim(
          fulfilment.id,
          claim.attempt.id,
          "worker-a",
          claim.fulfilment.claimToken!,
          BASE_TIME + 3,
          "Started external work cannot be released for retry.",
        ),
      "invalid-state",
    );
    const unknown = store.markFulfilmentUnknown(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 3,
      "Provider result could not be established.",
    );
    expect(unknown).toMatchObject({ status: "unknown", unknownAt: BASE_TIME + 3 });
    expect(store.getPendingFulfilments(BASE_TIME + 10)).toEqual([]);
    expectFulfilmentError(
      () =>
        store.reconcileUnknownFulfilment({
          fulfilmentId: fulfilment.id,
          outcome: "confirmed_no_purchase_retry",
          actor: "operator-1",
          reason: "Retry was requested without authoritative evidence.",
          now: BASE_TIME + 4,
        }),
      "invalid-reconciliation",
    );

    const insufficient = store.reconcileUnknownFulfilment({
      fulfilmentId: fulfilment.id,
      outcome: "insufficient_evidence",
      actor: "operator-1",
      reason: "Available evidence is inconclusive.",
      evidenceReference: "case-123",
      now: BASE_TIME + 4,
    });
    expect(insufficient.status).toBe("unknown");
    expect(store.getPendingFulfilments(BASE_TIME + 10)).toEqual([]);

    const pending = store.reconcileUnknownFulfilment({
      fulfilmentId: fulfilment.id,
      outcome: "confirmed_no_purchase_retry",
      actor: "operator-1",
      reason: "Authoritative evidence confirms no purchase was created.",
      evidenceReference: "provider-audit-456",
      now: BASE_TIME + 5,
    });
    expect(pending).toMatchObject({
      status: "pending",
      pendingAt: BASE_TIME + 5,
      unknownAt: null,
    });
    expect(store.getFulfilmentEvents(fulfilment.id).slice(-2)).toMatchObject([
      {
        eventType: "reconciliation_insufficient",
        actor: "operator-1",
        evidenceReference: "case-123",
        fromStatus: "unknown",
        toStatus: "unknown",
      },
      {
        eventType: "reconciliation_retry",
        evidenceReference: "provider-audit-456",
        fromStatus: "unknown",
        toStatus: "pending",
      },
    ]);
  });

  it("advances updated_at for each insufficient-evidence reconciliation and rejects backdated events", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const claim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    store.markFulfilmentUnknown(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 3,
      "Uncertain response.",
    );

    const first = store.reconcileUnknownFulfilment({
      fulfilmentId: fulfilment.id,
      outcome: "insufficient_evidence",
      actor: "operator-1",
      reason: "Evidence remains inconclusive.",
      now: BASE_TIME + 4,
    });
    expect(first).toMatchObject({ status: "unknown", updatedAt: BASE_TIME + 4 });

    const second = store.reconcileUnknownFulfilment({
      fulfilmentId: fulfilment.id,
      outcome: "insufficient_evidence",
      actor: "operator-1",
      reason: "Further evidence is still inconclusive.",
      now: BASE_TIME + 5,
    });
    expect(second).toMatchObject({ status: "unknown", updatedAt: BASE_TIME + 5 });
    expect(store.getFulfilmentEvents(fulfilment.id).slice(-2)).toMatchObject([
      { eventType: "reconciliation_insufficient", createdAt: BASE_TIME + 4 },
      { eventType: "reconciliation_insufficient", createdAt: BASE_TIME + 5 },
    ]);

    expectFulfilmentError(
      () =>
        store.reconcileUnknownFulfilment({
          fulfilmentId: fulfilment.id,
          outcome: "insufficient_evidence",
          actor: "operator-1",
          reason: "Backdated evidence review.",
          now: BASE_TIME + 4,
        }),
      "invalid-timestamp",
    );
    expect(store.getFulfilmentEvents(fulfilment.id)).toHaveLength(6);
  });

  it("reconciles confirmed delivery and permanent failure without creating new attempts", () => {
    const delivery = setup();
    const deliveryJob = delivery.store.createFulfilment(delivery.orderId, "airtime", BASE_TIME + 1);
    const deliveryClaim = delivery.store.claimFulfilment(deliveryJob.id, "worker-a", BASE_TIME + 2, 100);
    delivery.store.markFulfilmentOperationStarted(
      deliveryJob.id,
      deliveryClaim.attempt.id,
      "worker-a",
      deliveryClaim.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    delivery.store.markFulfilmentUnknown(
      deliveryJob.id,
      deliveryClaim.attempt.id,
      "worker-a",
      deliveryClaim.fulfilment.claimToken!,
      BASE_TIME + 3,
      "Uncertain response.",
    );
    expect(
      delivery.store.reconcileUnknownFulfilment({
        fulfilmentId: deliveryJob.id,
        outcome: "confirmed_delivery",
        actor: "operator",
        reason: "Delivery confirmed by authoritative evidence.",
        evidenceReference: "delivery-record",
        now: BASE_TIME + 4,
      }),
    ).toMatchObject({ status: "succeeded", succeededAt: BASE_TIME + 4 });

    const permanent = setup();
    const permanentJob = permanent.store.createFulfilment(permanent.orderId, "airtime", BASE_TIME + 1);
    const permanentClaim = permanent.store.claimFulfilment(permanentJob.id, "worker-b", BASE_TIME + 2, 100);
    permanent.store.markFulfilmentOperationStarted(
      permanentJob.id,
      permanentClaim.attempt.id,
      "worker-b",
      permanentClaim.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    permanent.store.markFulfilmentUnknown(
      permanentJob.id,
      permanentClaim.attempt.id,
      "worker-b",
      permanentClaim.fulfilment.claimToken!,
      BASE_TIME + 3,
      "Uncertain response.",
    );
    expect(
      permanent.store.reconcileUnknownFulfilment({
        fulfilmentId: permanentJob.id,
        outcome: "confirmed_permanent_failure",
        actor: "operator",
        reason: "Permanent failure confirmed.",
        evidenceReference: "failure-record",
        now: BASE_TIME + 4,
      }),
    ).toMatchObject({ status: "failed", failedAt: BASE_TIME + 4 });
    expect(permanent.store.getFulfilmentAttempts(permanentJob.id)).toHaveLength(1);
  });

  it("isolates provider references and preserves fulfilment audit history with restrictive foreign keys", () => {
    const { store, orderId, database } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const claim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100);
    store.markFulfilmentOperationStarted(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 2,
    );
    store.completeFulfilment(
      fulfilment.id,
      claim.attempt.id,
      "worker-a",
      claim.fulfilment.claimToken!,
      BASE_TIME + 3,
      {
        providerName: "provider-neutral-name",
        providerReference: "opaque-reference",
        metadata: { trace: "non-sensitive-test-value" },
      },
    );

    expect(
      database
        .prepare("SELECT provider_name, provider_reference, metadata_json FROM fulfilment_provider_references")
        .get(),
    ).toEqual({
      provider_name: "provider-neutral-name",
      provider_reference: "opaque-reference",
      metadata_json: JSON.stringify({ trace: "non-sensitive-test-value" }),
    });
    expect(() =>
      database.prepare("DELETE FROM fulfilment_attempts WHERE id = ?").run(claim.attempt.id),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(
      database.prepare("PRAGMA foreign_key_list(fulfilments)").all(),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "orders", from: "order_id", on_delete: "RESTRICT" }),
        expect.objectContaining({
          table: "fulfilment_attempts",
          from: "active_attempt_id",
          on_delete: "RESTRICT",
        }),
      ]),
    );
    expect(() =>
      database
        .prepare(
          `INSERT INTO fulfilment_provider_references
            (id, fulfilment_id, attempt_id, provider_name, provider_reference, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "duplicate-provider-reference",
          fulfilment.id,
          claim.attempt.id,
          "provider-neutral-name",
          "opaque-reference",
          BASE_TIME + 3,
        ),
    ).toThrow(/UNIQUE constraint failed/);
  });

  it("rejects stale worker completion after a released claim is reclaimed", () => {
    const { store, orderId } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);
    const oldClaim = store.claimFulfilment(fulfilment.id, "worker-old", BASE_TIME + 2, 10);
    store.releaseFulfilmentClaim(
      fulfilment.id,
      oldClaim.attempt.id,
      "worker-old",
      oldClaim.fulfilment.claimToken!,
      BASE_TIME + 3,
      "Worker confirms no external operation was started.",
    );
    const newClaim = store.claimFulfilment(fulfilment.id, "worker-new", BASE_TIME + 4, 100);

    expectFulfilmentError(
      () => store.completeFulfilment(
        fulfilment.id,
        oldClaim.attempt.id,
        "worker-old",
        oldClaim.fulfilment.claimToken!,
        BASE_TIME + 5,
      ),
      "claim-token-mismatch",
    );
    expect(store.getFulfilment(fulfilment.id)).toMatchObject({
      status: "claimed",
      claimToken: newClaim.fulfilment.claimToken,
      claimedBy: "worker-new",
    });
    expect(store.getFulfilmentAttempts(fulfilment.id).map((attempt) => attempt.status)).toEqual([
      "released",
      "running",
    ]);
  });

  it("requeues expired pre-operation claims but makes post-start expiries unknown", () => {
    const beforeStart = setup();
    const safeJob = beforeStart.store.createFulfilment(beforeStart.orderId, "airtime", BASE_TIME + 1);
    const safeClaim = beforeStart.store.claimFulfilment(safeJob.id, "worker-safe", BASE_TIME + 2, 10);
    expect(beforeStart.store.recoverExpiredFulfilmentClaims(BASE_TIME + 12)).toMatchObject([
      { status: "pending", pendingAt: BASE_TIME + 12 },
    ]);
    expect(beforeStart.store.getFulfilmentAttempts(safeJob.id)[0]).toMatchObject({
      status: "expired",
      operationStartedAt: null,
    });
    expect(beforeStart.store.getPendingFulfilments(BASE_TIME + 12)).toHaveLength(1);
    expect(safeClaim.attempt.id).toBeTruthy();

    const afterStart = setup();
    const uncertainJob = afterStart.store.createFulfilment(afterStart.orderId, "airtime", BASE_TIME + 1);
    const uncertainClaim = afterStart.store.claimFulfilment(
      uncertainJob.id,
      "worker-uncertain",
      BASE_TIME + 2,
      10,
    );
    afterStart.store.markFulfilmentOperationStarted(
      uncertainJob.id,
      uncertainClaim.attempt.id,
      "worker-uncertain",
      uncertainClaim.fulfilment.claimToken!,
      BASE_TIME + 3,
    );
    expect(afterStart.store.recoverExpiredFulfilmentClaims(BASE_TIME + 12)).toMatchObject([
      { status: "unknown", unknownAt: BASE_TIME + 12 },
    ]);
    expect(afterStart.store.getFulfilmentAttempts(uncertainJob.id)[0]?.status).toBe("unknown");
    expect(afterStart.store.getPendingFulfilments(BASE_TIME + 100)).toEqual([]);
    expect(
      afterStart.store.getFulfilmentEvents(uncertainJob.id).at(-1),
    ).toMatchObject({
      eventType: "lease_expired",
      fromStatus: "claimed",
      toStatus: "unknown",
      reason: expect.stringContaining("reconciliation is required"),
    });
  });

  it("claims a fulfilment at most once across concurrent workers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-fulfilment-race-"));
    tempDirectories.push(directory);
    const filename = join(directory, "qdefai.sqlite");
    const { store, orderId } = setup(filename);
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);

    const results = await Promise.all([
      runClaimWorker(filename, fulfilment.id, "worker-a"),
      runClaimWorker(filename, fulfilment.id, "worker-b"),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    expect(store.getFulfilmentAttempts(fulfilment.id)).toHaveLength(1);
  });

  it("rolls back claim, completion and expiry recovery atomically when a write fails", () => {
    const { store, orderId, database } = setup();
    const fulfilment = store.createFulfilment(orderId, "airtime", BASE_TIME + 1);

    database.exec(`
      CREATE TRIGGER reject_claim_event
      BEFORE INSERT ON fulfilment_events
      WHEN NEW.event_type = 'claimed'
      BEGIN SELECT RAISE(ABORT, 'forced claim event failure'); END;
    `);
    expect(() =>
      store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 100),
    ).toThrow("forced claim event failure");
    expect(store.getFulfilment(fulfilment.id)?.status).toBe("pending");
    expect(store.getFulfilmentAttempts(fulfilment.id)).toEqual([]);
    database.exec("DROP TRIGGER reject_claim_event");

    const claim = store.claimFulfilment(fulfilment.id, "worker-a", BASE_TIME + 2, 10);
    store.markFulfilmentOperationStarted(
    fulfilment.id,
    claim.attempt.id,
    "worker-a",
    claim.fulfilment.claimToken!,
    BASE_TIME + 3,
    );
    database.exec(`
      CREATE TRIGGER reject_success_event
      BEFORE INSERT ON fulfilment_events
      WHEN NEW.event_type = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'forced completion event failure'); END;
    `);
    expect(() =>
      store.completeFulfilment(
        fulfilment.id,
        claim.attempt.id,
        "worker-a",
        claim.fulfilment.claimToken!,
        BASE_TIME + 4,
      ),
    ).toThrow("forced completion event failure");
    expect(store.getFulfilment(fulfilment.id)).toMatchObject({
      status: "claimed",
      claimToken: claim.fulfilment.claimToken,
    });
    expect(store.getFulfilmentAttempts(fulfilment.id)[0]?.status).toBe("running");
    database.exec("DROP TRIGGER reject_success_event");

    database.exec(`
      CREATE TRIGGER reject_expiry_finalization
      BEFORE UPDATE OF status ON fulfilment_attempts
      WHEN NEW.status = 'unknown'
      BEGIN SELECT RAISE(ABORT, 'forced expiry finalization failure'); END;
    `);
    expect(() => store.recoverExpiredFulfilmentClaims(BASE_TIME + 12)).toThrow(
      "forced expiry finalization failure",
    );
    expect(store.getFulfilment(fulfilment.id)).toMatchObject({
      status: "claimed",
      claimToken: claim.fulfilment.claimToken,
    });
    expect(store.getFulfilmentAttempts(fulfilment.id)[0]?.status).toBe("running");
  });

  it("migrates existing databases without creating fulfilments or changing orders", () => {
    const { store, orderId, userId, database } = setup(":memory:", "airtime", false);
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
    expect(database.prepare("SELECT COUNT(*) AS count FROM fulfilments").get()).toEqual({ count: 0 });
    expect(database.prepare("SELECT status FROM orders WHERE id = ?").get(orderId)).toEqual({
      status: "pending_payment",
    });
    expect(store.getOrder(userId, orderId)?.id).toBe(orderId);
  });
});
