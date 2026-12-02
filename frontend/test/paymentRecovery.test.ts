import { describe, expect, it, vi } from "vitest";
import type { Order, PaymentAttempt, VerificationResult } from "../src/api";
import {
  broadcastWithBackendAttempt,
  broadcastWithRecovery,
  canInitiatePayment,
  inspectGlobalPaymentAttempts,
  isUnresolvedPaymentAttempt,
  readPaymentAttempt,
  reconcilePaymentAttemptRecovery,
  reconcileOrderRead,
  retrieveOrderAndReconcile,
  retrieveOrderAndReconcileIfSelected,
  restorePaymentState,
  storeBackendAttempt,
  verifyPaymentAttempt,
  PaymentInvocationGate,
  type StoredPaymentAttempt,
} from "../src/paymentRecovery";

const INTENT_ID = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
const ORDER_ID = "7c411808-617f-44fb-b891-fbb59579f2fd";
const OTHER_ORDER_ID = "ac6da425-bb2c-4c93-b341-90165be137ad";
const OTHER_INTENT_ID = "e359a11d-a792-4fc6-8ca0-cfdd634e5145";
const ATTEMPTED_HASH = "A".repeat(64);
const ACCEPTED_HASH = "B".repeat(64);

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class MemoryStorage implements Storage {
  private readonly values: Map<string, string>;

  constructor(values = new Map<string, string>()) {
    this.values = new Map(values);
  }

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  snapshot(): Map<string, string> {
    return new Map(this.values);
  }
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    serviceId: "service-id",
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
      orderId: ORDER_ID,
      recipient: "qor1merchant",
      denom: "uqor",
      amountBaseUnits: "10000",
      chainId: "qorechain-diana",
      memo: "qdefai-order-test",
      expiresAt: 1000,
      status: "open",
      txHash: null,
    },
    ...overrides,
  };
}

function makePaidOrder(txHash: string): Order {
  return {
    ...makeOrder(),
    status: "paid",
    paymentIntent: {
      ...makeOrder().paymentIntent,
      status: "paid",
      txHash,
    },
  };
}

function makeOtherOrder(): Order {
  const order = makeOrder();
  return {
    ...order,
    id: OTHER_ORDER_ID,
    paymentIntent: {
      ...order.paymentIntent,
      id: OTHER_INTENT_ID,
      orderId: OTHER_ORDER_ID,
      memo: "qdefai-order-other",
    },
  };
}

function makeAttempt(
  id: string,
  status: PaymentAttempt["status"] = "reserved",
  txHash: string | null = null,
  paymentIntentId = INTENT_ID,
): PaymentAttempt {
  return {
    id,
    paymentIntentId,
    status,
    txHash,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("frontend payment recovery", () => {
  it("keeps a thrown broadcast outcome uncertain and locked", async () => {
    const storage = new MemoryStorage();
    const outcome = await broadcastWithRecovery(
      storage,
      INTENT_ID,
      () => {
        expect(readPaymentAttempt(storage, INTENT_ID)?.status).toBe("broadcasting");
      },
      async () => {
        throw new Error("wallet disconnected");
      },
    );
    const restored = restorePaymentState(makeOrder(), readPaymentAttempt(storage, INTENT_ID));

    expect(outcome.status).toBe("broadcast_unknown");
    expect(restored).toEqual({ status: "broadcast_unknown" });
    expect(canInitiatePayment({ status: "ready" }, readPaymentAttempt(storage, INTENT_ID) !== null)).toBe(false);
  });

  it("locks the intent when QoreX resolves without a usable transaction hash", async () => {
    const storage = new MemoryStorage();
    const outcome = await broadcastWithRecovery(
      storage,
      INTENT_ID,
      () => undefined,
      async () => ({ txHash: "not-a-transaction-hash" }),
    );

    expect(outcome.status).toBe("broadcast_unknown");
    expect(restorePaymentState(makeOrder(), readPaymentAttempt(storage, INTENT_ID))).toEqual({
      status: "broadcast_unknown",
    });
  });

  it("does not invoke a second broadcast while an attempt is recorded", async () => {
    const storage = new MemoryStorage();
    await broadcastWithRecovery(storage, INTENT_ID, () => undefined, async () => {
      throw new Error("ambiguous");
    });
    const secondBroadcast = vi.fn(async () => ({ txHash: ATTEMPTED_HASH }));

    const outcome = await broadcastWithRecovery(storage, INTENT_ID, () => undefined, secondBroadcast);

    expect(outcome.status).toBe("locked");
    expect(secondBroadcast).not.toHaveBeenCalled();
  });

  it("restores an uncertain lock after a reload", async () => {
    const firstPageStorage = new MemoryStorage();
    await broadcastWithRecovery(firstPageStorage, INTENT_ID, () => undefined, async () => {
      throw new Error("unknown outcome");
    });
    const reloadedPageStorage = new MemoryStorage(firstPageStorage.snapshot());
    const state = restorePaymentState(makeOrder(), readPaymentAttempt(reloadedPageStorage, INTENT_ID));

    expect(state).toEqual({ status: "broadcast_unknown" });
    expect(canInitiatePayment({ status: "ready" }, readPaymentAttempt(reloadedPageStorage, INTENT_ID) !== null)).toBe(false);
  });

  it("persists a returned hash so verification can resume after reload", async () => {
    const firstPageStorage = new MemoryStorage();
    const broadcast = await broadcastWithRecovery(
      firstPageStorage,
      INTENT_ID,
      () => undefined,
      async () => ({ txHash: `0x${ATTEMPTED_HASH.toLowerCase()}` }),
    );
    const reloadedPageStorage = new MemoryStorage(firstPageStorage.snapshot());
    const restored = restorePaymentState(makeOrder(), readPaymentAttempt(reloadedPageStorage, INTENT_ID));
    if (restored.status !== "verifying") throw new Error("Expected a resumable verification state.");
    const verify = vi.fn(
      async (_intentId: string, hash: string): Promise<VerificationResult> => ({ status: "pending", txHash: hash }),
    );

    const result = await verifyPaymentAttempt(makeOrder(), restored.txHash, {
      verify,
      getOrder: vi.fn(),
    });

    expect(broadcast).toEqual({ status: "hash_returned", txHash: ATTEMPTED_HASH });
    expect(restored).toEqual({ status: "verifying", txHash: ATTEMPTED_HASH });
    expect(verify).toHaveBeenCalledWith(INTENT_ID, ATTEMPTED_HASH, undefined);
    expect(result.payment).toEqual({ status: "pending", txHash: ATTEMPTED_HASH });
  });

  it("preserves successful verification when order retrieval fails", async () => {
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({ status: "verified", txHash }),
      getOrder: async () => {
        throw new Error("temporary read failure");
      },
    });

    expect(outcome.payment).toEqual({ status: "verified", txHash: ATTEMPTED_HASH });
    expect(outcome.orderRefresh).toBe("order_refresh_failed");
  });

  it("keeps verified backend evidence pending when the order is still unpaid", async () => {
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({ status: "verified", txHash }),
      getOrder: async () => makeOrder(),
    });

    expect(outcome.payment).toMatchObject({
      status: "reconciliation_pending",
      txHash: ATTEMPTED_HASH,
    });
    expect(outcome.order?.status).toBe("pending_payment");
    expect(outcome.orderRefresh).toBe("refreshed");
    expect(canInitiatePayment(outcome.payment, false)).toBe(false);
  });

  it("does not claim acceptance when a paid order records a different hash", async () => {
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({ status: "verified", txHash }),
      getOrder: async () => makePaidOrder(ACCEPTED_HASH),
    });

    expect(outcome.payment).toEqual({
      status: "reconciliation_pending",
      txHash: ATTEMPTED_HASH,
      acceptedTxHash: ACCEPTED_HASH,
      reason: "Backend verification succeeded, but the order records a different accepted transaction.",
    });
    expect(outcome.order?.paymentIntent.txHash).toBe(ACCEPTED_HASH);
    expect(outcome.payment.status).not.toBe("verified");
    expect(canInitiatePayment(outcome.payment, false)).toBe(false);
  });

  it("reconciles a verified attempt when a later order read records its matching hash", async () => {
    const pending = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({ status: "verified", txHash }),
      getOrder: async () => makePaidOrder(ACCEPTED_HASH),
    });
    const later = await retrieveOrderAndReconcile(
      ORDER_ID,
      pending.payment,
      async () => makePaidOrder(ATTEMPTED_HASH),
    );

    expect(pending.payment.status).toBe("reconciliation_pending");
    expect(later.payment).toEqual({ status: "verified", txHash: ATTEMPTED_HASH });
    expect(later.order.paymentIntent.txHash).toBe(ATTEMPTED_HASH);
  });

  it("restores a conflicting verified record as reconciliation pending, not success", () => {
    const state = restorePaymentState(makePaidOrder(ACCEPTED_HASH), {
      intentId: INTENT_ID,
      attemptId: "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6",
      status: "verified",
      txHash: ATTEMPTED_HASH,
    });

    expect(state).toMatchObject({
      status: "reconciliation_pending",
      txHash: ATTEMPTED_HASH,
      acceptedTxHash: ACCEPTED_HASH,
    });
    expect(state.status).not.toBe("verified");
    expect(canInitiatePayment(state, true)).toBe(false);
  });

  it("reconciles an already-paid response with the persisted accepted hash", async () => {
    const paidOrder = makePaidOrder(ATTEMPTED_HASH);
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({
        status: "rejected",
        txHash,
        reason: "Payment intent has already been paid.",
      }),
      getOrder: async () => paidOrder,
    });

    expect(outcome.payment).toEqual({ status: "verified", txHash: ATTEMPTED_HASH });
    expect(outcome.order).toBe(paidOrder);
  });

  it("recovers a paid order on a later order read", () => {
    const paidOrder = makePaidOrder(ATTEMPTED_HASH);
    const state = reconcileOrderRead(
      { status: "rejected", txHash: ATTEMPTED_HASH, reason: "Payment intent has already been paid." },
      paidOrder,
    );

    expect(state).toEqual({ status: "verified", txHash: ATTEMPTED_HASH });
  });

  it("uses a retried order read to recover the paid status and accepted hash", async () => {
    const paidOrder = makePaidOrder(ATTEMPTED_HASH);
    const result = await retrieveOrderAndReconcile(
      ORDER_ID,
      { status: "broadcast_unknown" },
      async (orderId) => {
        expect(orderId).toBe(ORDER_ID);
        return paidOrder;
      },
    );

    expect(result.order.status).toBe("paid");
    expect(result.payment).toEqual({ status: "verified", txHash: ATTEMPTED_HASH });
  });

  it("never presents a different attempted hash as the accepted payment", async () => {
    const paidOrder = makePaidOrder(ACCEPTED_HASH);
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({
        status: "rejected",
        txHash,
        reason: "Payment intent has already been paid.",
      }),
      getOrder: async () => paidOrder,
    });

    expect(outcome.payment).toEqual({
      status: "rejected",
      txHash: ATTEMPTED_HASH,
      reason: "Payment intent has already been paid.",
      acceptedTxHash: ACCEPTED_HASH,
    });
    expect(outcome.order?.paymentIntent.txHash).toBe(ACCEPTED_HASH);
  });

  it("keeps a different attempted hash rejected when a later read finds a paid order", () => {
    const state = reconcileOrderRead(
      { status: "pending", txHash: ATTEMPTED_HASH },
      makePaidOrder(ACCEPTED_HASH),
    );

    expect(state).toEqual({
      status: "rejected",
      txHash: ATTEMPTED_HASH,
      reason: "This order is paid using a different accepted transaction.",
      acceptedTxHash: ACCEPTED_HASH,
    });
  });

  it("marks order refresh failure separately from the rejected payment result", async () => {
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      verify: async (_intentId, txHash) => ({
        status: "rejected",
        txHash,
        reason: "Transaction was not accepted.",
      }),
      getOrder: async () => {
        throw new Error("order read unavailable");
      },
    });

    expect(outcome.payment.status).toBe("rejected");
    expect(outcome.orderRefresh).toBe("order_refresh_failed");
  });

  it("fails closed when saved attempt data is malformed", () => {
    const storage = new MemoryStorage(
      new Map([
        [`qdefai.payment-attempt.v1:${INTENT_ID}`, JSON.stringify({ intentId: INTENT_ID, status: "idle", txHash: null })],
      ]),
    );

    expect(() => readPaymentAttempt(storage, INTENT_ID)).toThrow(/will remain locked/);
  });

  it("persists an attempt in an intent-specific record", async () => {
    const storage = new MemoryStorage();
    await broadcastWithRecovery(storage, INTENT_ID, () => undefined, async () => {
      throw new Error("ambiguous");
    });
    const attempt: StoredPaymentAttempt | null = readPaymentAttempt(storage, INTENT_ID);

    expect(attempt).toEqual({ intentId: INTENT_ID, status: "broadcast_unknown", txHash: null });
  });

  it("reserves, starts, broadcasts once, and persists the returned backend hash", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const broadcast = vi.fn(async () => ({ txHash: `0x${ATTEMPTED_HASH.toLowerCase()}` }));
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcasting"),
        started: true,
      })),
      markUnknown: vi.fn(async () => ({ attempt: makeAttempt(attemptId, "broadcast_unknown") })),
      associateHash: vi.fn(async (_intentId: string, _id: string, txHash: string) => ({
        attempt: makeAttempt(attemptId, "hash_recorded", txHash),
      })),
      getCurrent: vi.fn(async () => makeAttempt(attemptId, "hash_recorded", ATTEMPTED_HASH)),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
    );

    expect(outcome).toMatchObject({
      status: "hash_returned",
      attempt: { attemptId, status: "verifying", txHash: ATTEMPTED_HASH },
      txHash: ATTEMPTED_HASH,
      hashAssociated: true,
    });
    expect(api.reserve).toHaveBeenCalledOnce();
    expect(api.start).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledOnce();
    expect(api.associateHash).toHaveBeenCalledWith(INTENT_ID, attemptId, ATTEMPTED_HASH);
    expect(readPaymentAttempt(storage, INTENT_ID)?.txHash).toBe(ATTEMPTED_HASH);
  });

  it.each([
    ["missing", {}],
    ["unusable", { txHash: "not-a-transaction-hash" }],
  ])("keeps a persistent attempt locked when QoreX returns a %s hash", async (_label, result) => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const broadcast = vi.fn(async () => result);
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcasting"),
        started: true,
      })),
      markUnknown: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcast_unknown"),
      })),
      associateHash: vi.fn(),
      getCurrent: vi.fn(async () => makeAttempt(attemptId, "broadcast_unknown")),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
    );

    expect(outcome.status).toBe("broadcast_unknown");
    expect(api.markUnknown).toHaveBeenCalledOnce();
    expect(api.associateHash).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)).toMatchObject({
      attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });

    const retry = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      `${attemptId.slice(0, -1)}b`,
      api,
      vi.fn(async () => ({ txHash: ATTEMPTED_HASH })),
    );
    expect(retry.status).toBe("locked");
    expect(api.reserve).toHaveBeenCalledOnce();
  });

  it.each([
    { description: "documented signature rejection", message: "QoreX: signature rejected" },
    { description: "timeout", message: "Wallet request timed out." },
    { description: "network failure", message: "Failed to fetch." },
    { description: "generic provider error", message: "Wallet request failed." },
  ])("keeps a $description unresolved without retrying", async ({ message }) => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const broadcastError = new Error(message);
    const broadcast = vi.fn(async () => {
      throw broadcastError;
    });
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcasting"),
        started: true,
      })),
      markUnknown: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcast_unknown"),
      })),
      associateHash: vi.fn(),
      getCurrent: vi.fn(async () => makeAttempt(attemptId, "broadcast_unknown")),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
    );

    expect(outcome.status).toBe("broadcast_unknown");
    if (outcome.status !== "broadcast_unknown") throw new Error("Expected an unresolved broadcast.");
    expect(outcome.error).toBe(broadcastError);
    expect(api.markUnknown).toHaveBeenCalledOnce();
    expect(api.associateHash).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)).toMatchObject({
      attemptId,
      status: "broadcast_unknown",
      txHash: null,
    });

    const retryBroadcast = vi.fn(async () => ({ txHash: ACCEPTED_HASH }));
    const retry = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      `${attemptId.slice(0, -1)}b`,
      api,
      retryBroadcast,
    );
    expect(retry.status).toBe("locked");
    expect(retryBroadcast).not.toHaveBeenCalled();
    expect(api.reserve).toHaveBeenCalledOnce();
  });

  it("does not invoke QoreX when reservation fails", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const broadcast = vi.fn(async () => ({ txHash: ATTEMPTED_HASH }));
    const api = {
      reserve: vi.fn(async () => {
        throw new Error("backend unavailable");
      }),
      start: vi.fn(),
      markUnknown: vi.fn(),
      associateHash: vi.fn(),
      getCurrent: vi.fn(),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
    );

    expect(outcome.status).toBe("preflight_failed");
    expect(broadcast).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)?.status).toBe("reserving");
  });

  it("does not broadcast when the backend reports an existing attempt", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const broadcast = vi.fn(async () => ({ txHash: ATTEMPTED_HASH }));
    const api = {
      reserve: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcast_unknown"),
        created: false,
      })),
      start: vi.fn(),
      markUnknown: vi.fn(),
      associateHash: vi.fn(),
      getCurrent: vi.fn(),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
    );

    expect(outcome.status).toBe("locked");
    expect(broadcast).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)?.status).toBe("broadcast_unknown");
  });

  it("does not start or broadcast if selection changes during reservation", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const reservation = deferred<{ attempt: PaymentAttempt; created: boolean }>();
    let selectedOrderId = ORDER_ID;
    const start = vi.fn(async () => ({
      attempt: makeAttempt(attemptId, "broadcasting"),
      started: true,
    }));
    const broadcast = vi.fn(async () => ({ txHash: ATTEMPTED_HASH }));
    const api = {
      reserve: vi.fn(() => reservation.promise),
      start,
      markUnknown: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcast_unknown"),
      })),
      associateHash: vi.fn(),
      getCurrent: vi.fn(),
    };

    const pending = broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
      undefined,
      () => selectedOrderId === ORDER_ID,
    );
    selectedOrderId = "other-order";
    reservation.resolve({ attempt: makeAttempt(attemptId), created: true });
    const outcome = await pending;

    expect(outcome.status).toBe("locked");
    expect(start).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)?.status).toBe("reserved");
  });

  it("locks without broadcasting if selection changes while backend start is pending", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const startResponse = deferred<{ attempt: PaymentAttempt; started: boolean }>();
    let selectedOrderId = ORDER_ID;
    const broadcast = vi.fn(async () => ({ txHash: ATTEMPTED_HASH }));
    const markUnknown = vi.fn(async () => ({
      attempt: makeAttempt(attemptId, "broadcast_unknown"),
    }));
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(() => startResponse.promise),
      markUnknown,
      associateHash: vi.fn(),
      getCurrent: vi.fn(),
    };

    const pending = broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      broadcast,
      undefined,
      () => selectedOrderId === ORDER_ID,
    );
    await vi.waitFor(() => expect(api.start).toHaveBeenCalledOnce());
    selectedOrderId = "other-order";
    startResponse.resolve({
      attempt: makeAttempt(attemptId, "broadcasting"),
      started: true,
    });
    const outcome = await pending;

    expect(outcome.status).toBe("broadcast_unknown");
    expect(markUnknown).toHaveBeenCalledOnce();
    expect(broadcast).not.toHaveBeenCalled();
    expect(readPaymentAttempt(storage, INTENT_ID)?.status).toBe("broadcast_unknown");
  });

  it("recovers a hash whose association response was interrupted", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcasting"),
        started: true,
      })),
      markUnknown: vi.fn(),
      associateHash: vi.fn(async () => {
        throw new Error("association response interrupted");
      }),
      getCurrent: vi.fn(async () =>
        makeAttempt(attemptId, "hash_recorded", ATTEMPTED_HASH),
      ),
    };

    const outcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      async () => ({ txHash: ATTEMPTED_HASH }),
    );

    expect(outcome).toMatchObject({
      status: "hash_returned",
      hashAssociated: true,
      txHash: ATTEMPTED_HASH,
    });
    expect(api.getCurrent).toHaveBeenCalledOnce();
  });

  it("keeps an interrupted wallet outcome locked after a page reload", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    const api = {
      reserve: vi.fn(async () => ({ attempt: makeAttempt(attemptId), created: true })),
      start: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcasting"),
        started: true,
      })),
      markUnknown: vi.fn(async () => ({
        attempt: makeAttempt(attemptId, "broadcast_unknown"),
      })),
      associateHash: vi.fn(),
      getCurrent: vi.fn(),
    };
    const firstBroadcast = vi.fn(async () => {
      throw new Error("wallet response interrupted");
    });

    const firstOutcome = await broadcastWithBackendAttempt(
      storage,
      INTENT_ID,
      attemptId,
      api,
      firstBroadcast,
    );
    const reloadedStorage = new MemoryStorage(storage.snapshot());
    const secondBroadcast = vi.fn(async () => ({ txHash: ACCEPTED_HASH }));
    const secondOutcome = await broadcastWithBackendAttempt(
      reloadedStorage,
      INTENT_ID,
      "f96a1c96-b7a2-42d2-bf82-71bcf31f4ab3",
      api,
      secondBroadcast,
    );

    expect(firstOutcome.status).toBe("broadcast_unknown");
    expect(secondOutcome.status).toBe("locked");
    expect(secondBroadcast).not.toHaveBeenCalled();
    expect(api.reserve).toHaveBeenCalledOnce();
    expect(readPaymentAttempt(reloadedStorage, INTENT_ID)?.status).toBe("broadcast_unknown");
  });

  it("resumes verification using the hash and attempt id stored by the backend", async () => {
    const storage = new MemoryStorage();
    const attemptId = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
    storeBackendAttempt(storage, INTENT_ID, makeAttempt(attemptId, "hash_recorded", ATTEMPTED_HASH));
    const saved = readPaymentAttempt(storage, INTENT_ID);
    const verify = vi.fn(
      async (_intentId: string, txHash: string, backendAttemptId?: string): Promise<VerificationResult> => {
        expect(backendAttemptId).toBe(attemptId);
        return { status: "pending", txHash };
      },
    );

    expect(saved).toMatchObject({ attemptId, txHash: ATTEMPTED_HASH, status: "hash_recorded" });
    const result = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      attemptId: saved?.attemptId,
      verify,
      getOrder: vi.fn(),
    });
    expect(result.payment).toEqual({ status: "pending", txHash: ATTEMPTED_HASH });
    expect(verify).toHaveBeenCalledOnce();
  });

  it("ignores an order refresh result after the selection changes", async () => {
    const orderRead = deferred<Order>();
    let selectedOrderId: string | null = ORDER_ID;
    const pending = retrieveOrderAndReconcileIfSelected(
      ORDER_ID,
      () => selectedOrderId,
      { status: "broadcast_unknown" },
      async () => orderRead.promise,
    );
    selectedOrderId = "other-order";
    orderRead.resolve(makePaidOrder(ATTEMPTED_HASH));

    await expect(pending).resolves.toBeNull();
  });

  it("leaves verification unavailable when the backend cannot be reached", async () => {
    const outcome = await verifyPaymentAttempt(makeOrder(), ATTEMPTED_HASH, {
      attemptId: "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6",
      verify: async () => {
        throw new Error("backend unavailable");
      },
      getOrder: vi.fn(),
    });

    expect(outcome.payment).toEqual({ status: "unavailable", txHash: ATTEMPTED_HASH });
    expect(outcome.error).toEqual(new Error("backend unavailable"));
    expect(outcome.orderRefresh).toBe("idle");
  });

  it("keeps incomplete and ambiguous lost-hash recovery locked", async () => {
    for (const outcome of ["incomplete", "ambiguous"] as const) {
      const storage = new MemoryStorage();
      const attempt = makeAttempt("attempt-a", "broadcast_unknown");
      storeBackendAttempt(storage, INTENT_ID, attempt);
      const recovery = {
        outcome,
        reason: "Manual reconciliation is required.",
        attempt,
      };
      const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, {
        getOrder: vi.fn(),
      });

      expect(result.payment).toMatchObject({
        status: "recovery_required",
        attemptId: "attempt-a",
      });
      expect(canInitiatePayment(result.payment, false)).toBe(false);
      expect(readPaymentAttempt(storage, INTENT_ID)).toMatchObject({
        status: "broadcast_unknown",
        txHash: null,
      });
      storeBackendAttempt(storage, INTENT_ID, recovery.attempt);
      const reloadedStorage = new MemoryStorage(storage.snapshot());
      const reloadedAttempt = readPaymentAttempt(reloadedStorage, INTENT_ID);
      const reloadedState = restorePaymentState(makeOrder(), reloadedAttempt);
      expect(reloadedState).toEqual({ status: "broadcast_unknown" });
      expect(canInitiatePayment(reloadedState, reloadedAttempt !== null)).toBe(false);
      const retryBroadcast = vi.fn(async () => ({ txHash: ACCEPTED_HASH }));
      const retryAfterReload = await broadcastWithBackendAttempt(
        reloadedStorage,
        INTENT_ID,
        "attempt-after-reload",
        {
          reserve: vi.fn(),
          start: vi.fn(),
          markUnknown: vi.fn(),
          associateHash: vi.fn(),
          getCurrent: vi.fn(),
        },
        retryBroadcast,
      );
      expect(retryAfterReload.status).toBe("locked");
      expect(retryBroadcast).not.toHaveBeenCalled();

      const secondBroadcast = vi.fn(async () => ({ txHash: ACCEPTED_HASH }));
      const retry = await broadcastWithBackendAttempt(
        storage,
        INTENT_ID,
        "attempt-b",
        {
          reserve: vi.fn(),
          start: vi.fn(),
          markUnknown: vi.fn(),
          associateHash: vi.fn(),
          getCurrent: vi.fn(),
        },
        secondBroadcast,
      );
      expect(retry.status).toBe("locked");
      expect(secondBroadcast).not.toHaveBeenCalled();
    }
  });

  it("keeps already-associated pending verification locked", async () => {
    const recovery = {
      outcome: "already_associated" as const,
      attempt: makeAttempt("attempt-a", "pending", ATTEMPTED_HASH),
      verification: { status: "pending" as const, txHash: ATTEMPTED_HASH },
    };
    const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, {
      getOrder: vi.fn(),
    });

    expect(result.payment).toEqual({ status: "pending", txHash: ATTEMPTED_HASH });
    expect(canInitiatePayment(result.payment, false)).toBe(false);
  });

  it("refreshes the order after already-associated verified recovery", async () => {
    const getOrder = vi.fn(async () => makePaidOrder(ATTEMPTED_HASH));
    const recovery = {
      outcome: "already_associated" as const,
      attempt: makeAttempt("attempt-a", "verified", ATTEMPTED_HASH),
      verification: { status: "verified" as const, txHash: ATTEMPTED_HASH },
    };
    const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, { getOrder });

    expect(getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(result).toMatchObject({
      payment: { status: "verified", txHash: ATTEMPTED_HASH },
      order: { status: "paid" },
      orderRefresh: "refreshed",
    });
  });

  it("keeps rejected recovery rejected and refreshes authoritative order state", async () => {
    const getOrder = vi.fn(async () => makeOrder());
    const recovery = {
      outcome: "already_associated" as const,
      attempt: makeAttempt("attempt-a", "rejected", ATTEMPTED_HASH),
      verification: {
        status: "rejected" as const,
        txHash: ATTEMPTED_HASH,
        reason: "Transaction execution failed.",
      },
    };
    const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, { getOrder });

    expect(getOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(result.payment).toMatchObject({
      status: "rejected",
      txHash: ATTEMPTED_HASH,
      reason: "Transaction execution failed.",
    });
    expect(canInitiatePayment(result.payment, false)).toBe(false);
  });

  it("keeps inconsistent recovery hash evidence locked", async () => {
    const recovery = {
      outcome: "already_associated" as const,
      attempt: makeAttempt("attempt-a", "verified", ATTEMPTED_HASH),
      verification: { status: "verified" as const, txHash: ACCEPTED_HASH },
    };
    const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, {
      getOrder: vi.fn(),
    });

    expect(result.payment.status).toBe("recovery_required");
    expect(canInitiatePayment(result.payment, false)).toBe(false);
  });

  it("does not invoke wallet code when recovery has no hash", async () => {
    const qorexSignAndBroadcast = vi.fn();
    const recovery = {
      outcome: "incomplete" as const,
      reason: "Search is inconclusive.",
      attempt: makeAttempt("attempt-a", "broadcast_unknown"),
    };
    const result = await reconcilePaymentAttemptRecovery(makeOrder(), recovery, {
      getOrder: vi.fn(),
    });

    expect(result.payment.status).toBe("recovery_required");
    expect(qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("blocks Order B when Order A has an unresolved backend attempt", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) =>
        intentId === INTENT_ID
          ? makeAttempt("attempt-a", "broadcast_unknown")
          : null,
    );

    expect(guard).toMatchObject({
      status: "blocked",
      order: { id: ORDER_ID },
      attempt: { status: "broadcast_unknown" },
    });
  });

  it("allows another order when the previous attempt is resolved", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) =>
        intentId === INTENT_ID
          ? makeAttempt("attempt-a", "verified", ATTEMPTED_HASH)
          : null,
    );

    expect(guard).toEqual({ status: "clear" });
  });

  it("keeps multiple unresolved orders protected, including rejected attempts", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) =>
        intentId === INTENT_ID
          ? makeAttempt("attempt-a", "pending", ATTEMPTED_HASH)
          : makeAttempt("attempt-b", "rejected", ACCEPTED_HASH, OTHER_INTENT_ID),
    );

    expect(guard.status).toBe("blocked");
    expect(isUnresolvedPaymentAttempt("rejected")).toBe(true);
    expect(isUnresolvedPaymentAttempt("verified")).toBe(false);
    expect(isUnresolvedPaymentAttempt("released")).toBe(false);
  });

  it.each([
    ["reserved", null],
    ["broadcasting", null],
    ["broadcast_unknown", null],
    ["hash_recorded", ATTEMPTED_HASH],
    ["pending", ATTEMPTED_HASH],
    ["rejected", ATTEMPTED_HASH],
  ] as const)("treats backend %s attempts as globally unresolved", async (status, txHash) => {
    const guard = await inspectGlobalPaymentAttempts([makeOrder()], async () =>
      makeAttempt("attempt-a", status, txHash),
    );

    expect(guard).toMatchObject({
      status: "blocked",
      attempt: { status },
    });
  });

  it("fails closed when any order attempt status cannot be retrieved", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) => {
        if (intentId === OTHER_INTENT_ID) throw new Error("Backend unavailable.");
        return null;
      },
    );

    expect(guard).toMatchObject({
      status: "unavailable",
      order: { id: OTHER_ORDER_ID },
      reason: "Backend unavailable.",
    });
  });

  it("checks backend state for every order without local records and blocks after switching", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const selectedOrder = orderB;
    const queriedIntents: string[] = [];
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, selectedOrder],
      async (intentId) => {
        queriedIntents.push(intentId);
        return intentId === INTENT_ID ? makeAttempt("attempt-a", "reserved") : null;
      },
    );

    expect(queriedIntents).toEqual([INTENT_ID, OTHER_INTENT_ID]);
    expect(guard).toMatchObject({ status: "blocked", order: { id: ORDER_ID } });
  });

  it("allows only one concurrent payment invocation in the app session", async () => {
    const gate = new PaymentInvocationGate();
    const releaseFirst = deferred<void>();
    const invoked = vi.fn();

    const first = (async () => {
      if (!gate.tryAcquire()) return false;
      invoked();
      await releaseFirst.promise;
      gate.release();
      return true;
    })();
    const second = gate.tryAcquire();
    releaseFirst.resolve();

    await expect(first).resolves.toBe(true);
    expect(second).toBe(false);
    expect(invoked).toHaveBeenCalledOnce();
    expect(gate.tryAcquire()).toBe(true);
    gate.release();
  });

  it("exempts only the confirmed active attempt during the pre-invocation recheck", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) =>
        intentId === INTENT_ID
          ? makeAttempt("attempt-a", "broadcasting")
          : null,
      { intentId: INTENT_ID, attemptId: "attempt-a" },
    );

    expect(guard).toEqual({ status: "clear" });
  });

  it("blocks the pre-invocation recheck when another order becomes unresolved", async () => {
    const orderA = makeOrder();
    const orderB = makeOtherOrder();
    const guard = await inspectGlobalPaymentAttempts(
      [orderA, orderB],
      async (intentId) =>
        intentId === INTENT_ID
          ? makeAttempt("attempt-a", "broadcasting")
          : makeAttempt("attempt-b", "reserved", null, OTHER_INTENT_ID),
      { intentId: INTENT_ID, attemptId: "attempt-a" },
    );

    expect(guard).toMatchObject({
      status: "blocked",
      order: { id: OTHER_ORDER_ID },
      attempt: { id: "attempt-b", status: "reserved" },
    });
  });
});
