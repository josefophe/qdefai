import type {
  Order,
  PaymentAttempt,
  PaymentAttemptRecoveryResult,
  PaymentAttemptStatus,
  VerificationResult,
} from "./api";

export type PaymentState =
  | { status: "idle" }
  | { status: "connecting" }
  | { status: "binding" }
  | { status: "ready" }
  | { status: "reserving"; attemptId: string }
  | { status: "reserved"; attemptId: string }
  | { status: "broadcasting" }
  | { status: "broadcast_unknown" }
  | { status: "recovery_required"; attemptId?: string; txHash?: string; reason: string }
  | { status: "verifying"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "verified"; txHash: string }
  | {
      status: "reconciliation_pending";
      txHash: string;
      reason: string;
      acceptedTxHash?: string;
    }
  | { status: "rejected"; txHash: string; reason: string; acceptedTxHash?: string }
  | { status: "unavailable"; txHash: string };

export type OrderRefreshState = "idle" | "refreshing" | "refreshed" | "order_refresh_failed";

export type StoredAttemptStatus =
  | "reserving"
  | "reserved"
  | "broadcasting"
  | "broadcast_unknown"
  | "verifying"
  | "hash_recorded"
  | "pending"
  | "reconciliation_pending"
  | "unavailable"
  | "rejected"
  | "verified"
  | "released";

export interface StoredPaymentAttempt {
  intentId: string;
  attemptId?: string;
  status: StoredAttemptStatus;
  txHash: string | null;
}

export type VerificationRecoveryResult = {
  payment: PaymentState;
  order?: Order;
  orderRefresh: "idle" | "refreshed" | "order_refresh_failed";
  error?: unknown;
};

export type GlobalPaymentGuardResult =
  | { status: "clear" }
  | { status: "blocked"; order: Order; attempt: PaymentAttempt }
  | { status: "unavailable"; order?: Order; reason: string };

export interface ExpectedBroadcastAttempt {
  intentId: string;
  attemptId: string;
}

type AttemptCheck =
  | { order: Order; attempt: PaymentAttempt | null }
  | { order: Order; error: string };

const UNRESOLVED_ATTEMPT_STATUSES: readonly PaymentAttemptStatus[] = [
  "reserved",
  "broadcasting",
  "broadcast_unknown",
  "hash_recorded",
  "pending",
  "rejected",
];

export class PaymentInvocationGate {
  private active = false;

  tryAcquire(): boolean {
    if (this.active) return false;
    this.active = true;
    return true;
  }

  release(): void {
    this.active = false;
  }

  isActive(): boolean {
    return this.active;
  }
}

export function isUnresolvedPaymentAttempt(status: PaymentAttemptStatus): boolean {
  return UNRESOLVED_ATTEMPT_STATUSES.includes(status);
}

export async function inspectGlobalPaymentAttempts(
  orders: Order[],
  getCurrentAttempt: (intentId: string) => Promise<PaymentAttempt | null>,
  expectedBroadcast?: ExpectedBroadcastAttempt,
): Promise<GlobalPaymentGuardResult> {
  const uniqueOrders = Array.from(
    new Map(orders.map((order) => [order.paymentIntent.id, order])).values(),
  );
  const expectedOrder = expectedBroadcast
    ? uniqueOrders.find((order) => order.paymentIntent.id === expectedBroadcast.intentId)
    : undefined;
  if (expectedBroadcast && !expectedOrder) {
    return {
      status: "unavailable",
      reason: "The active order is missing from the current order history.",
    };
  }

  const checks: AttemptCheck[] = await Promise.all(
    uniqueOrders.map(async (order) => {
      try {
        const attempt = await getCurrentAttempt(order.paymentIntent.id);
        if (attempt && attempt.paymentIntentId !== order.paymentIntent.id) {
          throw new Error("Backend returned an attempt for a different payment intent.");
        }
        return { order, attempt };
      } catch (cause) {
        return {
          order,
          error: cause instanceof Error ? cause.message : String(cause),
        };
      }
    }),
  );

  let expectedAttemptConfirmed = false;
  for (const check of checks) {
    if ("error" in check || !check.attempt) continue;
    const isExpectedAttempt =
      check.order.paymentIntent.id === expectedBroadcast?.intentId &&
      check.attempt.id === expectedBroadcast?.attemptId;
    if (
      isExpectedAttempt &&
      check.attempt.status === "broadcasting" &&
      check.attempt.txHash === null
    ) {
      expectedAttemptConfirmed = true;
      continue;
    }
    if (isUnresolvedPaymentAttempt(check.attempt.status)) {
      return { status: "blocked", order: check.order, attempt: check.attempt };
    }
  }

  const failed = checks.find((check) => "error" in check);
  if (failed && "error" in failed) {
    return { status: "unavailable", order: failed.order, reason: failed.error };
  }
  if (expectedBroadcast && !expectedAttemptConfirmed) {
    return {
      status: "unavailable",
      order: expectedOrder,
      reason: "The backend did not confirm the active payment attempt is broadcasting.",
    };
  }
  return { status: "clear" };
}

const STORAGE_PREFIX = "qdefai.payment-attempt.v1:";
const HASH_PATTERN = /^[0-9A-F]{64}$/;

function storageKey(intentId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(intentId)}`;
}

function isStoredAttemptStatus(value: unknown): value is StoredAttemptStatus {
  return (
    value === "reserving" ||
    value === "reserved" ||
    value === "broadcasting" ||
    value === "broadcast_unknown" ||
    value === "verifying" ||
    value === "hash_recorded" ||
    value === "pending" ||
    value === "reconciliation_pending" ||
    value === "unavailable" ||
    value === "rejected" ||
    value === "verified" ||
    value === "released"
  );
}

function statusHasNoHash(status: StoredAttemptStatus): boolean {
  return (
    status === "reserving" ||
    status === "reserved" ||
    status === "broadcasting" ||
    status === "broadcast_unknown" ||
    status === "released"
  );
}

export function normalizeTransactionHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hash = value.trim().replace(/^0x/i, "").toUpperCase();
  return HASH_PATTERN.test(hash) ? hash : null;
}

export function readPaymentAttempt(storage: Storage, intentId: string): StoredPaymentAttempt | null {
  const serialized = storage.getItem(storageKey(intentId));
  if (serialized === null) return null;

  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error("Saved payment recovery data is unreadable. This intent will remain locked.");
  }
  if (!value || typeof value !== "object") {
    throw new Error("Saved payment recovery data is invalid. This intent will remain locked.");
  }

  const attempt = value as Partial<StoredPaymentAttempt>;
  const validHash = normalizeTransactionHash(attempt.txHash);
  if (
    attempt.intentId !== intentId ||
    !isStoredAttemptStatus(attempt.status) ||
    (statusHasNoHash(attempt.status) ? attempt.txHash !== null : validHash === null) ||
    (attempt.attemptId !== undefined && typeof attempt.attemptId !== "string")
  ) {
    throw new Error("Saved payment recovery data is invalid. This intent will remain locked.");
  }

  return {
    intentId,
    ...(attempt.attemptId ? { attemptId: attempt.attemptId } : {}),
    status: attempt.status,
    txHash: validHash,
  };
}

export function writePaymentAttempt(storage: Storage, attempt: StoredPaymentAttempt): void {
  if (
    !isStoredAttemptStatus(attempt.status) ||
    (statusHasNoHash(attempt.status)
      ? attempt.txHash !== null
      : normalizeTransactionHash(attempt.txHash) === null) ||
    (attempt.attemptId !== undefined && typeof attempt.attemptId !== "string")
  ) {
    throw new Error("Cannot save invalid payment recovery data.");
  }

  storage.setItem(storageKey(attempt.intentId), JSON.stringify(attempt));
}

export function clearPaymentAttempt(storage: Storage, intentId: string): void {
  storage.removeItem(storageKey(intentId));
}

export function storeBackendAttempt(
  storage: Storage,
  intentId: string,
  attempt: PaymentAttempt,
): StoredPaymentAttempt {
  const local: StoredPaymentAttempt = {
    intentId,
    attemptId: attempt.id,
    status: attempt.status,
    txHash: normalizeTransactionHash(attempt.txHash),
  };
  writePaymentAttempt(storage, local);
  return local;
}

export function restorePaymentState(order: Order, attempt: StoredPaymentAttempt | null): PaymentState {
  const acceptedHash = normalizeTransactionHash(order.paymentIntent.txHash);
  if (order.status === "paid" && acceptedHash) {
    const attemptedHash = attempt ? normalizeTransactionHash(attempt.txHash) : null;
    if (attemptedHash && attemptedHash !== acceptedHash) {
      if (
        attempt &&
        (attempt.status === "verified" || attempt.status === "reconciliation_pending")
      ) {
        return {
          status: "reconciliation_pending",
          txHash: attemptedHash,
          acceptedTxHash: acceptedHash,
          reason: "Backend verification succeeded, but the order records a different accepted transaction.",
        };
      }
      return reconcileOrderRead({ status: "pending", txHash: attemptedHash }, order);
    }
    return { status: "verified", txHash: acceptedHash };
  }
  if (!attempt) return { status: "idle" };
  if (attempt.status === "released") return { status: "idle" };
  if (attempt.status === "reserving" || attempt.status === "reserved") {
    return {
      status: "reserved",
      attemptId: attempt.attemptId ?? "",
    };
  }
  if (attempt.status === "broadcast_unknown" || attempt.status === "broadcasting") {
    return { status: "broadcast_unknown" };
  }

  const txHash = normalizeTransactionHash(attempt.txHash);
  if (!txHash) {
    return {
      status: "recovery_required",
      attemptId: attempt.attemptId,
      reason: "This payment attempt has no recoverable transaction hash. Do not submit payment again.",
    };
  }
  if (attempt.status === "rejected") {
    return { status: "rejected", txHash, reason: "This transaction was not accepted." };
  }
  if (attempt.status === "verified") {
    return {
      status: "recovery_required",
      attemptId: attempt.attemptId,
      txHash,
      reason: "The backend marked this attempt verified, but the order does not show the accepted payment.",
    };
  }
  if (attempt.status === "hash_recorded") {
    return { status: "verifying", txHash };
  }
  if (attempt.status === "verifying") {
    return { status: "verifying", txHash };
  }
  if (attempt.status === "pending" || attempt.status === "unavailable") {
    return { status: attempt.status, txHash };
  }
  if (attempt.status === "reconciliation_pending") {
    return {
      status: "reconciliation_pending",
      txHash,
      reason: "Backend verification succeeded, but the order still needs reconciliation.",
    };
  }
  return {
    status: "recovery_required",
    attemptId: attempt.attemptId,
    txHash,
    reason: "This payment attempt needs backend reconciliation before any further action.",
  };
}

export function canInitiatePayment(state: PaymentState, hasSavedAttempt: boolean): boolean {
  return state.status === "ready" && !hasSavedAttempt;
}

export function reconcileOrderRead(state: PaymentState, order: Order): PaymentState {
  const acceptedHash = normalizeTransactionHash(order.paymentIntent.txHash);
  if (state.status === "reconciliation_pending") {
    if (order.status === "paid" && acceptedHash === state.txHash) {
      return { status: "verified", txHash: acceptedHash };
    }
    return {
      ...state,
      ...(order.status === "paid" && acceptedHash ? { acceptedTxHash: acceptedHash } : {}),
      reason:
        order.status === "paid" && acceptedHash
          ? "Backend verification succeeded, but this order records a different accepted transaction."
          : "Backend verification succeeded, but the order is not yet recorded as paid.",
    };
  }
  if (order.status !== "paid" || !acceptedHash) return state;

  if ("txHash" in state && state.txHash) {
    if (state.txHash === acceptedHash) return { status: "verified", txHash: acceptedHash };
    return {
      status: "rejected",
      txHash: state.txHash,
      reason:
        state.status === "rejected"
          ? state.reason
          : "This order is paid using a different accepted transaction.",
      acceptedTxHash: acceptedHash,
    };
  }
  return { status: "verified", txHash: acceptedHash };
}

export async function retrieveOrderAndReconcile(
  orderId: string,
  payment: PaymentState,
  getOrder: (orderId: string) => Promise<Order>,
): Promise<{ order: Order; payment: PaymentState }> {
  const order = await getOrder(orderId);
  return { order, payment: reconcileOrderRead(payment, order) };
}

export async function retrieveOrderAndReconcileIfSelected(
  orderId: string,
  selectedOrderId: () => string | null,
  payment: PaymentState,
  getOrder: (orderId: string) => Promise<Order>,
): Promise<{ order: Order; payment: PaymentState } | null> {
  const order = await getOrder(orderId);
  if (selectedOrderId() !== orderId) return null;
  return { order, payment: reconcileOrderRead(payment, order) };
}

export type BroadcastOutcome =
  | { status: "locked"; attempt: StoredPaymentAttempt }
  | { status: "broadcast_unknown"; error: unknown; persistenceError?: unknown }
  | { status: "hash_returned"; txHash: string; persistenceError?: unknown };

export async function broadcastWithRecovery(
  storage: Storage,
  intentId: string,
  onBroadcastStarted: () => void,
  broadcast: () => Promise<{ txHash?: unknown }>,
): Promise<BroadcastOutcome> {
  const existing = readPaymentAttempt(storage, intentId);
  if (existing) return { status: "locked", attempt: existing };

  const broadcastingAttempt: StoredPaymentAttempt = {
    intentId,
    status: "broadcasting",
    txHash: null,
  };
  writePaymentAttempt(storage, broadcastingAttempt);
  onBroadcastStarted();

  const recordUnknownOutcome = (error: unknown): BroadcastOutcome => {
    let persistenceError: unknown;
    try {
      writePaymentAttempt(storage, { ...broadcastingAttempt, status: "broadcast_unknown" });
    } catch (cause) {
      persistenceError = cause;
    }
    return { status: "broadcast_unknown", error, persistenceError };
  };

  let result: { txHash?: unknown };
  try {
    result = await broadcast();
  } catch (error) {
    return recordUnknownOutcome(error);
  }

  const txHash = normalizeTransactionHash(result?.txHash);
  if (!txHash) {
    return recordUnknownOutcome(new Error("QoreX returned no usable transaction hash."));
  }

  let persistenceError: unknown;
  try {
    writePaymentAttempt(storage, { intentId, status: "verifying", txHash });
  } catch (error) {
    persistenceError = error;
  }
  return { status: "hash_returned", txHash, persistenceError };
}

export interface PersistentAttemptApi {
  reserve: (
    intentId: string,
    attemptId: string,
  ) => Promise<{ attempt: PaymentAttempt; created: boolean }>;
  start: (
    intentId: string,
    attemptId: string,
  ) => Promise<{ attempt: PaymentAttempt; started: boolean }>;
  markUnknown: (intentId: string, attemptId: string) => Promise<{ attempt: PaymentAttempt }>;
  associateHash: (
    intentId: string,
    attemptId: string,
    txHash: string,
  ) => Promise<{ attempt: PaymentAttempt }>;
  getCurrent: (intentId: string) => Promise<PaymentAttempt | null>;
}

export type PersistentBroadcastOutcome =
  | { status: "locked"; attempt: StoredPaymentAttempt; error?: unknown; persistenceError?: unknown }
  | { status: "preflight_failed"; attempt: StoredPaymentAttempt; error: unknown }
  | {
      status: "broadcast_unknown";
      attempt: StoredPaymentAttempt;
      error: unknown;
      persistenceError?: unknown;
      backendError?: unknown;
    }
  | {
      status: "hash_returned";
      attempt: StoredPaymentAttempt;
      txHash: string;
      hashAssociated: boolean;
      persistenceError?: unknown;
      associationError?: unknown;
    };

export async function broadcastWithBackendAttempt(
  storage: Storage,
  intentId: string,
  attemptId: string,
  api: PersistentAttemptApi,
  broadcast: () => Promise<{ txHash?: unknown }>,
  onState?: (state: PaymentState) => void,
  isCurrentOperation?: () => boolean,
): Promise<PersistentBroadcastOutcome> {
  let existing: StoredPaymentAttempt | null;
  try {
    existing = readPaymentAttempt(storage, intentId);
  } catch (error) {
    return {
      status: "locked",
      attempt: { intentId, status: "broadcast_unknown", txHash: null },
      error,
    };
  }
  if (existing) return { status: "locked", attempt: existing };

  let local: StoredPaymentAttempt = { intentId, attemptId, status: "reserving", txHash: null };
  try {
    writePaymentAttempt(storage, local);
  } catch (error) {
    return { status: "preflight_failed", attempt: local, error };
  }
  onState?.({ status: "reserving", attemptId });

  let reservation: { attempt: PaymentAttempt; created: boolean };
  try {
    reservation = await api.reserve(intentId, attemptId);
  } catch (error) {
    return { status: "preflight_failed", attempt: local, error };
  }
  if (reservation.attempt.id !== attemptId) {
    const attempt: StoredPaymentAttempt = {
      intentId,
      attemptId: reservation.attempt.id,
      status: reservation.attempt.status,
      txHash: normalizeTransactionHash(reservation.attempt.txHash),
    };
    try {
      writePaymentAttempt(storage, attempt);
    } catch (persistenceError) {
      return { status: "locked", attempt, persistenceError };
    }
    return { status: "locked", attempt };
  }

  const reservedAttempt = {
    intentId,
    attemptId: reservation.attempt.id,
    status: reservation.attempt.status,
    txHash: normalizeTransactionHash(reservation.attempt.txHash),
  } satisfies StoredPaymentAttempt;
  if (!reservation.created || reservation.attempt.status !== "reserved") {
    let persistenceError: unknown;
    try {
      writePaymentAttempt(storage, reservedAttempt);
    } catch (error) {
      persistenceError = error;
    }
    return { status: "locked", attempt: reservedAttempt, persistenceError };
  }

  local = reservedAttempt;
  try {
    writePaymentAttempt(storage, local);
  } catch (error) {
    return { status: "preflight_failed", attempt: local, error };
  }
  if (isCurrentOperation && !isCurrentOperation()) {
    return { status: "locked", attempt: local };
  }

  const broadcastingAttempt: StoredPaymentAttempt = { ...local, status: "broadcasting" };
  try {
    writePaymentAttempt(storage, broadcastingAttempt);
  } catch (error) {
    return { status: "preflight_failed", attempt: local, error };
  }

  let started: { attempt: PaymentAttempt; started: boolean };
  try {
    started = await api.start(intentId, attemptId);
  } catch (error) {
    return { status: "preflight_failed", attempt: broadcastingAttempt, error };
  }
  if (
    !started.started ||
    started.attempt.id !== attemptId ||
    started.attempt.status !== "broadcasting"
  ) {
    const attempt: StoredPaymentAttempt = {
      intentId,
      attemptId: started.attempt.id,
      status: started.attempt.status,
      txHash: normalizeTransactionHash(started.attempt.txHash),
    };
    let persistenceError: unknown;
    try {
      writePaymentAttempt(storage, attempt);
    } catch (error) {
      persistenceError = error;
    }
    return { status: "locked", attempt, persistenceError };
  }
  onState?.({ status: "broadcasting" });
  if (isCurrentOperation && !isCurrentOperation()) {
    return recordBackendUnknown(
      storage,
      intentId,
      attemptId,
      broadcastingAttempt,
      api,
      new Error("Checkout selection changed after broadcasting began; outcome remains locked."),
    );
  }

  let result: { txHash?: unknown };
  try {
    result = await broadcast();
  } catch (error) {
    return recordBackendUnknown(storage, intentId, attemptId, broadcastingAttempt, api, error);
  }

  const txHash = normalizeTransactionHash(result?.txHash);
  if (!txHash) {
    return recordBackendUnknown(
      storage,
      intentId,
      attemptId,
      broadcastingAttempt,
      api,
      new Error("QoreX returned no usable transaction hash."),
    );
  }

  const hashAttempt: StoredPaymentAttempt = { ...broadcastingAttempt, status: "verifying", txHash };
  let persistenceError: unknown;
  try {
    writePaymentAttempt(storage, hashAttempt);
  } catch (error) {
    persistenceError = error;
  }

  let hashAssociated = false;
  let associationError: unknown;
  try {
    const associated = await api.associateHash(intentId, attemptId, txHash);
    if (
      associated.attempt.id !== attemptId ||
      normalizeTransactionHash(associated.attempt.txHash) !== txHash
    ) {
      throw new Error("Backend associated a different payment-attempt hash.");
    }
    hashAssociated = true;
  } catch (error) {
    associationError = error;
    try {
      const current = await api.getCurrent(intentId);
      hashAssociated =
        current?.id === attemptId && normalizeTransactionHash(current.txHash) === txHash;
    } catch (recoveryError) {
      associationError = recoveryError;
    }
  }

  if (!hashAssociated) {
    const unavailableAttempt: StoredPaymentAttempt = { ...hashAttempt, status: "unavailable" };
    try {
      writePaymentAttempt(storage, unavailableAttempt);
    } catch (error) {
      persistenceError ??= error;
    }
    return {
      status: "hash_returned",
      attempt: unavailableAttempt,
      txHash,
      hashAssociated: false,
      persistenceError,
      associationError,
    };
  }

  return {
    status: "hash_returned",
    attempt: hashAttempt,
    txHash,
    hashAssociated: true,
    persistenceError,
  };
}

async function recordBackendUnknown(
  storage: Storage,
  intentId: string,
  attemptId: string,
  attempt: StoredPaymentAttempt,
  api: PersistentAttemptApi,
  error: unknown,
): Promise<PersistentBroadcastOutcome> {
  let persistenceError: unknown;
  try {
    writePaymentAttempt(storage, { ...attempt, status: "broadcast_unknown" });
  } catch (cause) {
    persistenceError = cause;
  }
  let backendError: unknown;
  try {
    await api.markUnknown(intentId, attemptId);
  } catch (cause) {
    backendError = cause;
  }
  return {
    status: "broadcast_unknown",
    attempt: { ...attempt, status: "broadcast_unknown" },
    error,
    persistenceError,
    backendError,
  };
}

export async function verifyPaymentAttempt(
  order: Order,
  txHash: string,
  dependencies: {
    attemptId?: string;
    verify: (
      intentId: string,
      txHash: string,
      attemptId?: string,
    ) => Promise<VerificationResult>;
    getOrder: (orderId: string) => Promise<Order>;
    onOrderRefreshStart?: () => void;
  },
): Promise<VerificationRecoveryResult> {
  let result: VerificationResult;
  try {
    result = await dependencies.verify(order.paymentIntent.id, txHash, dependencies.attemptId);
  } catch (error) {
    return {
      payment: { status: "unavailable", txHash },
      orderRefresh: "idle",
      error,
    };
  }

  const returnedHash = normalizeTransactionHash(result.txHash);
  if (!returnedHash || returnedHash !== txHash) {
    const reason = "The backend returned a different or invalid transaction hash.";
    dependencies.onOrderRefreshStart?.();
    try {
      const refreshedOrder = await dependencies.getOrder(order.id);
      return {
        payment: reconcileOrderRead({ status: "rejected", txHash, reason }, refreshedOrder),
        order: refreshedOrder,
        orderRefresh: "refreshed",
      };
    } catch (error) {
      return {
        payment: { status: "rejected", txHash, reason },
        orderRefresh: "order_refresh_failed",
        error,
      };
    }
  }

  if (result.status === "pending") {
    return { payment: { status: "pending", txHash }, orderRefresh: "idle" };
  }

  if (result.status === "verified") {
    dependencies.onOrderRefreshStart?.();
    try {
      const refreshedOrder = await dependencies.getOrder(order.id);
      const acceptedHash = normalizeTransactionHash(refreshedOrder.paymentIntent.txHash);
      if (refreshedOrder.status !== "paid" || acceptedHash !== txHash) {
        return {
          payment: {
            status: "reconciliation_pending",
            txHash,
            ...(refreshedOrder.status === "paid" && acceptedHash
              ? { acceptedTxHash: acceptedHash }
              : {}),
            reason:
              refreshedOrder.status === "paid"
                ? "Backend verification succeeded, but the order records a different accepted transaction."
                : "Backend verification succeeded, but the order is not yet recorded as paid.",
          },
          order: refreshedOrder,
          orderRefresh: "refreshed",
        };
      }
      return { payment: { status: "verified", txHash }, order: refreshedOrder, orderRefresh: "refreshed" };
    } catch (error) {
      return {
        payment: { status: "verified", txHash },
        orderRefresh: "order_refresh_failed",
        error,
      };
    }
  }

  dependencies.onOrderRefreshStart?.();
  try {
    const refreshedOrder = await dependencies.getOrder(order.id);
    const acceptedHash = normalizeTransactionHash(refreshedOrder.paymentIntent.txHash);
    if (refreshedOrder.status === "paid" && acceptedHash) {
      return {
        payment: reconcileOrderRead(
          { status: "rejected", txHash, reason: result.reason },
          refreshedOrder,
        ),
        order: refreshedOrder,
        orderRefresh: "refreshed",
      };
    }
    return {
      payment: { status: "rejected", txHash, reason: result.reason },
      order: refreshedOrder,
      orderRefresh: "refreshed",
    };
  } catch (error) {
    return {
      payment: { status: "rejected", txHash, reason: result.reason },
      orderRefresh: "order_refresh_failed",
      error,
    };
  }
}

export async function reconcilePaymentAttemptRecovery(
  order: Order,
  recovery: PaymentAttemptRecoveryResult,
  dependencies: {
    getOrder: (orderId: string) => Promise<Order>;
    onOrderRefreshStart?: () => void;
  },
): Promise<VerificationRecoveryResult> {
  const attempt = recovery.attempt;
  if (attempt.paymentIntentId !== order.paymentIntent.id) {
    return {
      payment: {
        status: "recovery_required",
        attemptId: attempt.id,
        reason: "Backend recovery returned an attempt for a different payment intent.",
      },
      orderRefresh: "idle",
    };
  }
  if (recovery.outcome !== "already_associated") {
    return {
      payment: {
        status: "recovery_required",
        attemptId: attempt.id,
        reason:
          recovery.outcome === "incomplete"
            ? "Diana could not establish complete transaction-search coverage. Your payment remains unresolved. Do not pay again."
            : "Multiple possible transactions were found. Your payment remains unresolved. Manual verification is required.",
      },
      orderRefresh: "idle",
    };
  }

  const txHash = normalizeTransactionHash(attempt.txHash);
  const verificationHash = normalizeTransactionHash(recovery.verification.txHash);
  if (!txHash || verificationHash !== txHash) {
    return {
      payment: {
        status: "recovery_required",
        attemptId: attempt.id,
        txHash: txHash ?? undefined,
        reason: "Backend recovery returned inconsistent transaction evidence. The attempt remains locked.",
      },
      orderRefresh: "idle",
    };
  }

  return verifyPaymentAttempt(order, txHash, {
    attemptId: attempt.id,
    verify: async () => recovery.verification,
    getOrder: dependencies.getOrder,
    onOrderRefreshStart: dependencies.onOrderRefreshStart,
  });
}
