import { createHash, randomBytes } from "node:crypto";
import { decodeQoreAddress, type RuntimeConfig } from "./config";
import {
  ChainGatewayError,
  StoreConflictError,
  type DianaSearchDiagnostic,
  type DianaSearchDiagnosticCategory,
} from "./errors";
import { MAX_TX_SEARCH_PAGE_SIZE, type ChainGateway } from "./chain";
import {
  PaymentStore,
  TelegramStoreError,
  type NewWebSession,
  type OrderRecord,
  type PaymentAttemptRecord,
  type PaymentIntentRecord,
  type ServiceOrderDetails,
  type ServiceRecord,
  type WebSessionRecord,
} from "./store";
import { expectedPaymentFromIntent, verifyTransactionResponse } from "./verification";

const INTENT_LIFETIME_MS = 15 * 60 * 1000;
const MAX_RECOVERY_SEARCH_RESULTS = 1_000;
const RECOVERY_REST_BATCH_SIZE = 10;

type MemoCandidateSearch =
  | { status: "incomplete"; reason: string; diagnostic?: DianaSearchDiagnostic }
  | { status: "pagination_consistent"; matches: string[] };

export type PaymentVerification =
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

export type PaymentAttemptRecoveryResult =
  | {
      outcome: "incomplete" | "ambiguous";
      attempt: PaymentAttemptRecord;
      reason: string;
      diagnostic?: DianaSearchDiagnostic;
    }
  | {
      outcome: "already_associated";
      attempt: PaymentAttemptRecord;
      verification: PaymentVerification;
    };

export interface PricedService extends ServiceRecord {
  amountBaseUnits: string;
  denom: string;
}

export class PaymentServiceError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "PaymentServiceError";
  }
}

function recoveryDiagnostic(
  category: DianaSearchDiagnosticCategory,
  pageNumber: number,
  phase: "primary" | "sentinel",
  extra: Pick<DianaSearchDiagnostic, "httpStatus" | "causeCategory"> = {},
): DianaSearchDiagnostic {
  return { category, pageNumber, phase, ...extra };
}

function chainFailureDiagnostic(
  cause: ChainGatewayError,
  pageNumber: number,
  phase: "primary" | "sentinel",
): DianaSearchDiagnostic {
  const source = cause.diagnostic;
  const extra = source?.httpStatus === undefined ? {} : { httpStatus: source.httpStatus };
  if (phase === "sentinel") {
    return recoveryDiagnostic("SENTINEL_PAGE_FAILURE", pageNumber, phase, {
      ...extra,
      ...(source ? { causeCategory: source.category } : {}),
    });
  }
  return recoveryDiagnostic(source?.category ?? "UNKNOWN_ERROR", pageNumber, phase, extra);
}

function transactionMemo(response: unknown): string {
  if (response === null || typeof response !== "object" || Array.isArray(response)) {
    throw new PaymentServiceError(502, "Diana REST returned a malformed transaction response.");
  }
  const tx = (response as Record<string, unknown>).tx;
  if (tx === null || typeof tx !== "object" || Array.isArray(tx)) {
    throw new PaymentServiceError(502, "Diana REST transaction response is missing tx.");
  }
  const body = (tx as Record<string, unknown>).body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new PaymentServiceError(502, "Diana REST transaction response is missing tx.body.");
  }
  const memo = (body as Record<string, unknown>).memo;
  if (typeof memo !== "string") {
    throw new PaymentServiceError(502, "Diana REST transaction response is missing a string memo.");
  }
  return memo;
}

export class PaymentService {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: PaymentStore,
    private readonly chain: ChainGateway,
    private readonly now: () => number = Date.now,
    private readonly onVerifiedPayment?: (orderId: string) => Promise<void>,
  ) {}

  createWebSession(): NewWebSession {
    return this.store.createWebSession(this.now());
  }

  getWebSession(token: string): WebSessionRecord | undefined {
    return this.store.getWebSession(token, this.now());
  }

  createTelegramLinkChallenge(userId: string): { challenge: string; expiresAt: number } {
    const challenge = randomBytes(32).toString("base64url");
    const challengeHash = createHash("sha256").update(challenge).digest("hex");
    try {
      const { expiresAt } = this.store.createTelegramLinkChallenge(
        userId,
        challengeHash,
        this.now(),
      );
      return { challenge, expiresAt };
    } catch (cause) {
      if (cause instanceof StoreConflictError && cause.reason === "identity-already-linked") {
        throw new PaymentServiceError(409, cause.message);
      }
      if (cause instanceof TelegramStoreError && cause.reason === "rate-limited") {
        throw new PaymentServiceError(429, cause.message);
      }
      if (cause instanceof TelegramStoreError && cause.reason === "user-not-found") {
        throw new PaymentServiceError(404, "Web account was not found.");
      }
      throw cause;
    }
  }

  listServices(): PricedService[] {
    return this.store.listServices().map((service) => ({
      ...service,
      amountBaseUnits: this.config.paymentAmountUqor,
      denom: this.config.denom,
    }));
  }

  createOrder(
    userId: string,
    serviceId: string,
    serviceOrderDetails?: ServiceOrderDetails,
  ): OrderRecord {
    const createdAt = this.now();
    try {
      return this.store.createOrderWithIntent({
        userId,
        serviceId,
        recipient: this.config.merchantAddress,
        denom: this.config.denom,
        amountBaseUnits: this.config.paymentAmountUqor,
        chainId: this.config.chainId,
        memo: `qdefai-order-${randomBytes(16).toString("hex")}`,
        createdAt,
        expiresAt: createdAt + INTENT_LIFETIME_MS,
        serviceOrderDetails,
      });
    } catch (cause) {
      if (cause instanceof StoreConflictError && cause.reason === "service-unavailable") {
        throw new PaymentServiceError(404, cause.message);
      }
      throw cause;
    }
  }

  listOrders(userId: string): OrderRecord[] {
    return this.store.listOrders(userId);
  }

  getOrder(userId: string, orderId: string): OrderRecord {
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new PaymentServiceError(400, "Order id is malformed.");
    const order = this.store.getOrder(userId, orderId);
    if (!order) throw new PaymentServiceError(404, "Order was not found.");
    return order;
  }

  getFulfilmentForOrder(orderId: string) {
    return this.store.getFulfilmentForOrder(orderId);
  }

  getServiceOrderDetails(orderId: string): ServiceOrderDetails | undefined {
    return this.store.getServiceOrderDetails(orderId);
  }

  bindSender(intentId: string, userId: string, senderAddress: string): PaymentIntentRecord {
    const intent = this.requireIntent(intentId, userId);
    if (intent.expiresAt <= this.now()) throw new PaymentServiceError(410, "Payment intent has expired.");
    let senderBytes: Uint8Array;
    let merchantBytes: Uint8Array;
    try {
      senderBytes = decodeQoreAddress(senderAddress);
      merchantBytes = decodeQoreAddress(this.config.merchantAddress);
    } catch (cause) {
      throw new PaymentServiceError(
        400,
        `Connected wallet address is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (senderBytes.length !== this.config.merchantAddressBytes) {
      throw new PaymentServiceError(400, "Connected wallet address has an unexpected length.");
    }
    if (
      senderBytes.length === merchantBytes.length &&
      senderBytes.every((value, index) => value === merchantBytes[index])
    ) {
      throw new PaymentServiceError(400, "The merchant address cannot be used as the paying wallet.");
    }
    try {
      return this.store.bindSender(intent.id, userId, senderAddress, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw new PaymentServiceError(409, cause.message);
      throw cause;
    }
  }

  getCurrentPaymentAttempt(intentId: string, userId: string): PaymentAttemptRecord | undefined {
    const intent = this.requireIntent(intentId, userId);
    return this.store.getCurrentPaymentAttempt(intent.id, userId);
  }

  reservePaymentAttempt(
    intentId: string,
    userId: string,
    attemptId: string,
  ): { attempt: PaymentAttemptRecord; created: boolean } {
    if (!/^[0-9a-f-]{36}$/i.test(attemptId)) {
      throw new PaymentServiceError(400, "Payment attempt id is malformed.");
    }
    const intent = this.requireIntent(intentId, userId);
    const existing = this.store.getPaymentAttemptForIntent(intent.id, userId, attemptId);
    if (existing) return { attempt: existing, created: false };
    if (intent.status === "paid") throw new PaymentServiceError(409, "Payment intent is already paid.");
    if (intent.expiresAt <= this.now()) throw new PaymentServiceError(410, "Payment intent has expired.");
    if (!intent.senderAddress) throw new PaymentServiceError(409, "Bind the paying address before reserving an attempt.");

    try {
      return this.store.reservePaymentAttempt(attemptId, intent.id, userId, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw this.paymentAttemptError(cause);
      throw cause;
    }
  }

  startPaymentAttempt(
    intentId: string,
    userId: string,
    attemptId: string,
  ): { attempt: PaymentAttemptRecord; started: boolean } {
    const intent = this.requireIntent(intentId, userId);
    try {
      return this.store.startPaymentAttempt(attemptId, intent.id, userId, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw this.paymentAttemptError(cause);
      throw cause;
    }
  }

  markPaymentAttemptUnknown(
    intentId: string,
    userId: string,
    attemptId: string,
  ): PaymentAttemptRecord {
    const intent = this.requireIntent(intentId, userId);
    try {
      return this.store.markPaymentAttemptUnknown(attemptId, intent.id, userId, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw this.paymentAttemptError(cause);
      throw cause;
    }
  }

  releaseReservedPaymentAttempt(
    intentId: string,
    userId: string,
    attemptId: string,
  ): PaymentAttemptRecord {
    const intent = this.requireIntent(intentId, userId);
    try {
      return this.store.releaseReservedPaymentAttempt(attemptId, intent.id, userId, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw this.paymentAttemptError(cause);
      throw cause;
    }
  }

  associatePaymentAttemptHash(
    intentId: string,
    userId: string,
    attemptId: string,
    untrustedTxHash: string,
  ): PaymentAttemptRecord {
    const intent = this.requireIntent(intentId, userId);
    const txHash = this.normalizeTxHash(untrustedTxHash);
    try {
      return this.store.associatePaymentAttemptHash(
        attemptId,
        intent.id,
        userId,
        txHash,
        this.now(),
      );
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw this.paymentAttemptError(cause);
      throw cause;
    }
  }

  async verify(intentId: string, userId: string, untrustedTxHash: string): Promise<PaymentVerification> {
    const intent = this.requireIntent(intentId, userId);
    const txHash = this.normalizeTxHash(untrustedTxHash);
    const attempt = this.store.getCurrentPaymentAttempt(intent.id, userId);
    if (!attempt || attempt.txHash !== txHash) {
      throw new PaymentServiceError(409, "Transaction hash is not associated with an owned payment attempt.");
    }
    return this.verifyAttemptHash(intent, userId, attempt, txHash);
  }

  async verifyPaymentAttempt(
    intentId: string,
    userId: string,
    attemptId: string,
  ): Promise<{ verification: PaymentVerification; attempt: PaymentAttemptRecord }> {
    const intent = this.requireIntent(intentId, userId);
    const attempt = this.store.getPaymentAttemptForIntent(intent.id, userId, attemptId);
    if (!attempt) throw new PaymentServiceError(404, "Payment attempt was not found.");
    if (!attempt.txHash) throw new PaymentServiceError(409, "Payment attempt has no recorded transaction hash.");
    const verification = await this.verifyAttemptHash(intent, userId, attempt, attempt.txHash);
    const updated = this.store.getPaymentAttemptForIntent(intent.id, userId, attemptId);
    if (!updated) throw new Error("Payment attempt disappeared after verification.");
    return { verification, attempt: updated };
  }

  async recoverPaymentAttempt(
    intentId: string,
    userId: string,
  ): Promise<PaymentAttemptRecoveryResult> {
    const intent = this.requireIntent(intentId, userId);
    const attempt = this.store.getCurrentPaymentAttempt(intent.id, userId);
    if (!attempt) throw new PaymentServiceError(404, "Payment attempt was not found.");

    if (attempt.txHash) {
      const result = await this.verifyPaymentAttempt(intent.id, userId, attempt.id);
      return {
        outcome: "already_associated",
        attempt: result.attempt,
        verification: result.verification,
      };
    }
    if (intent.status === "paid") {
      throw new PaymentServiceError(409, "Payment intent is already paid.");
    }
    if (attempt.status !== "broadcasting" && attempt.status !== "broadcast_unknown") {
      throw new PaymentServiceError(409, "Only an unresolved broadcast attempt can recover a lost transaction hash.");
    }
    if (!intent.senderAddress) {
      throw new PaymentServiceError(409, "Payment intent has no bound sender.");
    }

    let rpcNetwork: string;
    try {
      rpcNetwork = await this.chain.getRpcNetwork();
    } catch (cause) {
      if (cause instanceof ChainGatewayError) throw new PaymentServiceError(502, cause.message);
      throw cause;
    }
    if (rpcNetwork !== intent.chainId) {
      throw new PaymentServiceError(
        502,
        `Configured Diana RPC endpoint reports ${rpcNetwork}, not ${intent.chainId}.`,
      );
    }

    const search = await this.findMemoCandidates(intent.recipient, intent.memo);
    if (search.status === "incomplete") {
      if (search.diagnostic) {
        console.warn("Diana transaction recovery search incomplete", search.diagnostic);
      }
      return {
        outcome: "incomplete",
        attempt,
        reason: search.reason,
        ...(search.diagnostic ? { diagnostic: search.diagnostic } : {}),
      };
    }
    if (search.matches.length > 1) {
      return {
        outcome: "ambiguous",
        attempt,
        reason: "Multiple transactions match this payment memo; manual reconciliation is required.",
      };
    }

    return {
      outcome: "incomplete",
      attempt,
      reason:
        "Diana RPC cannot certify transaction-index completeness; manual reconciliation is required.",
    };
  }

  private async findMemoCandidates(
    recipient: string,
    expectedMemo: string,
  ): Promise<MemoCandidateSearch> {
    const totalHashes = new Set<string>();
    let totalCount: number | undefined;

    for (let pageNumber = 1; ; pageNumber += 1) {
      let page;
      try {
        page = await this.chain.searchTransactionsByRecipient(
          recipient,
          pageNumber,
          MAX_TX_SEARCH_PAGE_SIZE,
        );
      } catch (cause) {
        if (cause instanceof ChainGatewayError) {
          return {
            status: "incomplete",
            reason: "Diana RPC search could not establish complete page coverage.",
            diagnostic: chainFailureDiagnostic(cause, pageNumber, "primary"),
          };
        }
        throw cause;
      }

      if (
        !page ||
        !Number.isSafeInteger(page.totalCount) ||
        page.totalCount < 0 ||
        !Array.isArray(page.hashes)
      ) {
        return {
          status: "incomplete",
          reason: "Diana RPC returned invalid transaction-search pagination metadata.",
          diagnostic: recoveryDiagnostic("INVALID_RESPONSE_SHAPE", pageNumber, "primary"),
        };
      }
      if (totalCount === undefined) {
        totalCount = page.totalCount;
        if (totalCount >= MAX_RECOVERY_SEARCH_RESULTS) {
          return {
            status: "incomplete",
            reason: "Diana transaction search reached the safe recovery scan limit.",
            diagnostic: recoveryDiagnostic("SCAN_LIMIT_REACHED", pageNumber, "primary"),
          };
        }
      } else if (page.totalCount !== totalCount) {
        return {
          status: "incomplete",
          reason: "Diana transaction search totals changed while pages were being retrieved.",
          diagnostic: recoveryDiagnostic("PAGINATION_INCONSISTENCY", pageNumber, "primary"),
        };
      }

      const expectedRows = Math.min(
        MAX_TX_SEARCH_PAGE_SIZE,
        Math.max(0, totalCount - (pageNumber - 1) * MAX_TX_SEARCH_PAGE_SIZE),
      );
      if (page.hashes.length !== expectedRows) {
        return {
          status: "incomplete",
          reason: "Diana transaction search returned an incomplete page.",
          diagnostic: recoveryDiagnostic("INCOMPLETE_PAGE", pageNumber, "primary"),
        };
      }
      for (const hash of page.hashes) {
        let normalizedHash: string;
        try {
          normalizedHash = this.normalizeTxHash(hash);
        } catch {
          return {
            status: "incomplete",
            reason: "Diana transaction search returned a malformed hash.",
            diagnostic: recoveryDiagnostic("INVALID_RESPONSE_SHAPE", pageNumber, "primary"),
          };
        }
        if (totalHashes.has(normalizedHash)) {
          return {
            status: "incomplete",
            reason: "Diana transaction search returned overlapping pages.",
            diagnostic: recoveryDiagnostic("DUPLICATE_TRANSACTION_HASH", pageNumber, "primary"),
          };
        }
        totalHashes.add(normalizedHash);
      }
      const requiredPages = Math.max(1, Math.ceil(totalCount / MAX_TX_SEARCH_PAGE_SIZE));
      if (pageNumber >= requiredPages) break;
    }

    const sentinelPageNumber =
      Math.max(1, Math.ceil((totalCount ?? 0) / MAX_TX_SEARCH_PAGE_SIZE)) + 1;
    let sentinelPage: Awaited<ReturnType<ChainGateway["searchTransactionsByRecipient"]>>;
    try {
      sentinelPage = await this.chain.searchTransactionsByRecipient(
        recipient,
        sentinelPageNumber,
        MAX_TX_SEARCH_PAGE_SIZE,
      );
    } catch (cause) {
      if (cause instanceof ChainGatewayError) {
        return {
          status: "incomplete",
          reason: "Diana RPC could not verify the end of the reported result pages.",
          diagnostic: chainFailureDiagnostic(cause, sentinelPageNumber, "sentinel"),
        };
      }
      throw cause;
    }
    if (
      !sentinelPage ||
      sentinelPage.totalCount !== totalCount ||
      !Array.isArray(sentinelPage.hashes) ||
      sentinelPage.hashes.length !== 0
    ) {
      return {
        status: "incomplete",
        reason: "Diana RPC returned results beyond or inconsistent with its reported page range.",
        diagnostic: recoveryDiagnostic(
          "PAGINATION_INCONSISTENCY",
          sentinelPageNumber,
          "sentinel",
        ),
      };
    }

    const hashes = [...totalHashes];
    const memoMatches: string[] = [];
    for (let offset = 0; offset < hashes.length; offset += RECOVERY_REST_BATCH_SIZE) {
      const batch = hashes.slice(offset, offset + RECOVERY_REST_BATCH_SIZE);
      let transactions: Array<{ hash: string; response: unknown | null }>;
      try {
        transactions = await Promise.all(
          batch.map(async (hash) => ({
            hash,
            response: await this.chain.getTransaction(hash),
          })),
        );
      } catch (cause) {
        if (cause instanceof ChainGatewayError) {
          return {
            status: "incomplete",
            reason: "Diana REST candidate retrieval was unavailable.",
          };
        }
        throw cause;
      }
      for (const transaction of transactions) {
        if (transaction.response === null) {
          return {
            status: "incomplete",
            reason: "Diana RPC indexed a transaction that Diana REST could not retrieve.",
          };
        }
        let memo: string;
        try {
          memo = transactionMemo(transaction.response);
        } catch {
          return {
            status: "incomplete",
            reason: "Diana REST returned an incomplete candidate transaction.",
          };
        }
        if (memo === expectedMemo) {
          memoMatches.push(transaction.hash);
          if (memoMatches.length > 1) {
            return { status: "pagination_consistent", matches: memoMatches };
          }
        }
      }
    }
    return { status: "pagination_consistent", matches: memoMatches };
  }

  private async verifyAttemptHash(
    intent: PaymentIntentRecord,
    userId: string,
    attempt: PaymentAttemptRecord,
    txHash: string,
  ): Promise<PaymentVerification> {
    if (attempt.txHash !== txHash) {
      throw new PaymentServiceError(409, "Transaction hash does not match the payment attempt.");
    }
    if (intent.status === "paid") {
      if (intent.txHash === txHash) {
        this.store.updatePaymentAttemptVerification(
          attempt.id,
          intent.id,
          userId,
          txHash,
          "rejected",
          this.now(),
        );
        await this.onVerifiedPayment?.(intent.orderId);
        return { status: "verified", txHash };
      }
      return { status: "rejected", txHash, reason: "Payment intent has already been paid by a different transaction." };
    }
    if (!intent.senderAddress) throw new PaymentServiceError(409, "Connect QoreX before verifying a payment.");

    if (this.store.hasAcceptedHash(txHash, attempt.id)) {
      const persisted = this.store.getPaymentStateForAttempt(intent.id, userId, attempt.id);
      if (
        persisted.intent?.status === "paid" &&
        persisted.intent.txHash === txHash &&
        persisted.attempt?.status === "verified" &&
        persisted.attempt.txHash === txHash
      ) {
        await this.onVerifiedPayment?.(intent.orderId);
        return { status: "verified", txHash };
      }

      const result = { status: "rejected" as const, txHash, reason: "Transaction hash has already been accepted." };
      this.store.updatePaymentAttemptVerification(
        attempt.id,
        intent.id,
        userId,
        txHash,
        result.status,
        this.now(),
      );
      return result;
    }

    let network: string;
    try {
      network = await this.chain.getNetwork();
    } catch (cause) {
      if (cause instanceof ChainGatewayError) throw new PaymentServiceError(502, cause.message);
      throw cause;
    }
    if (network !== intent.chainId) {
      const result = {
        status: "rejected" as const,
        txHash,
        reason: `Configured REST endpoint reports ${network}, not ${intent.chainId}.`,
      };
      this.store.updatePaymentAttemptVerification(
        attempt.id,
        intent.id,
        userId,
        txHash,
        result.status,
        this.now(),
      );
      return result;
    }

    let response: unknown | null;
    try {
      response = await this.chain.getTransaction(txHash);
    } catch (cause) {
      if (cause instanceof ChainGatewayError) throw new PaymentServiceError(502, cause.message);
      throw cause;
    }
    if (response === null) {
      this.store.updatePaymentAttemptVerification(
        attempt.id,
        intent.id,
        userId,
        txHash,
        "pending",
        this.now(),
      );
      return { status: "pending", txHash };
    }

    const check = verifyTransactionResponse(response, expectedPaymentFromIntent(intent, txHash));
    if (!check.ok) {
      this.store.updatePaymentAttemptVerification(
        attempt.id,
        intent.id,
        userId,
        txHash,
        "rejected",
        this.now(),
      );
      return { status: "rejected", txHash, reason: check.reason };
    }

    try {
      this.store.acceptPayment(intent.id, userId, attempt.id, txHash, intent.senderAddress, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) {
        this.store.updatePaymentAttemptVerification(
          attempt.id,
          intent.id,
          userId,
          txHash,
          "rejected",
          this.now(),
        );
        return { status: "rejected", txHash, reason: cause.message };
      }
      throw cause;
    }
    await this.onVerifiedPayment?.(intent.orderId);
    return { status: "verified", txHash };
  }

  private normalizeTxHash(untrustedTxHash: string): string {
    const txHash = untrustedTxHash.trim().replace(/^0x/i, "").toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(txHash)) {
      throw new PaymentServiceError(400, "Transaction hash must contain exactly 64 hexadecimal characters.");
    }
    return txHash;
  }

  private paymentAttemptError(cause: StoreConflictError): PaymentServiceError {
    const statusCode =
      cause.reason === "attempt-not-found" ? 404 : cause.reason === "intent-expired" ? 410 : 409;
    return new PaymentServiceError(statusCode, cause.message);
  }

  private requireIntent(intentId: string, userId: string): PaymentIntentRecord {
    if (!/^[0-9a-f-]{36}$/i.test(intentId)) throw new PaymentServiceError(400, "Payment intent id is malformed.");
    const intent = this.store.getIntentForUser(intentId, userId);
    if (!intent) throw new PaymentServiceError(404, "Payment intent was not found.");
    return intent;
  }
}
