import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ChainGateway } from "./chain";
import { ChainGatewayError } from "./errors";
import type { RuntimeConfig } from "./config";
import {
  PaymentStore,
  TransferStoreError,
  type TransferAttemptRecord,
  type TransferIntentRecord,
} from "./store";
import { verifyTransactionResponse, type TransactionCheck } from "./verification";

const TRANSFER_LIFETIME_MS = 5 * 60 * 1000;
const MAX_UINT256 = (1n << 256n) - 1n;
const TRANSACTION_HASH_PATTERN = /^[0-9A-F]{64}$/;

export class TransferServiceError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 410 | 422 | 502 | 503,
    message: string,
  ) {
    super(message);
    this.name = "TransferServiceError";
  }
}

export interface PublicTransferIntent {
  id: string;
  senderAddress: string;
  recipientTelegramId: string;
  recipientUsername: string;
  recipientAddress: string;
  amountBaseUnits: string;
  denom: "uqor";
  chainId: "qorechain-diana";
  memo: string;
  status: TransferIntentRecord["status"];
  txHash: string | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  verifiedAt: number | null;
  currentAttempt: PublicTransferAttempt | null;
}

export interface PublicTransferAttempt {
  id: string;
  transferId: string;
  status: TransferAttemptRecord["status"];
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export type TransferVerification =
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeUsername(value: string): string {
  const username = value.trim().replace(/^@/, "");
  if (!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(username)) {
    throw new TransferServiceError(400, "Recipient must be a valid Telegram username.");
  }
  return username.toLowerCase();
}

function normalizeAmount(value: string): string {
  if (typeof value !== "string" || !/^[1-9]\d{0,77}$/.test(value)) {
    throw new TransferServiceError(400, "Amount must be a positive whole number of uqor.");
  }
  if (BigInt(value) > MAX_UINT256) {
    throw new TransferServiceError(400, "Amount exceeds the supported QoreChain coin range.");
  }
  return value;
}

function normalizeTxHash(value: string): string {
  const txHash = value.trim().replace(/^0x/i, "").toUpperCase();
  if (!TRANSACTION_HASH_PATTERN.test(txHash)) {
    throw new TransferServiceError(400, "Transaction hash must contain exactly 64 hexadecimal characters.");
  }
  return txHash;
}

function publicTransfer(
  transfer: TransferIntentRecord,
  currentAttempt: TransferAttemptRecord | undefined,
): PublicTransferIntent {
  return {
    id: transfer.id,
    senderAddress: transfer.senderAddress,
    recipientTelegramId: transfer.recipientTelegramId,
    recipientUsername: transfer.recipientUsername,
    recipientAddress: transfer.recipientAddress,
    amountBaseUnits: transfer.amountBaseUnits,
    denom: transfer.denom,
    chainId: transfer.chainId,
    memo: transfer.memo,
    status: transfer.status,
    txHash: transfer.txHash,
    createdAt: transfer.createdAt,
    expiresAt: transfer.expiresAt,
    confirmedAt: transfer.confirmedAt,
    verifiedAt: transfer.verifiedAt,
    currentAttempt: currentAttempt
      ? {
          id: currentAttempt.id,
          transferId: currentAttempt.transferId,
          status: currentAttempt.status,
          txHash: currentAttempt.txHash,
          createdAt: currentAttempt.createdAt,
          updatedAt: currentAttempt.updatedAt,
        }
      : null,
  };
}

function mapStoreError(cause: unknown): never {
  if (!(cause instanceof TransferStoreError)) throw cause;
  const statusCode =
    cause.reason === "invalid-input"
      ? 400
      : cause.reason === "not-found" || cause.reason === "recipient-not-found"
        ? 404
        : cause.reason === "expired"
          ? 410
          : cause.reason === "sender-not-linked" ||
              cause.reason === "sender-wallet-missing" ||
              cause.reason === "recipient-wallet-missing"
            ? 409
            : cause.reason === "self-transfer"
              ? 400
              : 409;
  throw new TransferServiceError(statusCode, cause.message);
}

export class TransferService {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: PaymentStore,
    private readonly chain: ChainGateway,
    private readonly now: () => number = Date.now,
  ) {}

  createIntent(
    senderTelegramId: string,
    rawRecipientUsername: string,
    rawAmountBaseUnits: string,
  ): { transfer: PublicTransferIntent; checkoutUrl: string } {
    if (!this.config.webOrigin) {
      throw new TransferServiceError(503, "QDefAI web checkout is not configured.");
    }
    const recipientUsername = normalizeUsername(rawRecipientUsername);
    const amountBaseUnits = normalizeAmount(rawAmountBaseUnits);
    const now = this.now();
    const checkoutToken = randomBytes(32).toString("base64url");
    const id = randomUUID();

    try {
      const transfer = this.store.createTransferIntent({
        id,
        senderTelegramId,
        recipientUsername,
        amountBaseUnits,
        denom: "uqor",
        chainId: this.config.chainId,
        memo: `qdefai-transfer-${randomBytes(16).toString("hex")}`,
        checkoutTokenHash: hash(checkoutToken),
        createdAt: now,
        expiresAt: now + TRANSFER_LIFETIME_MS,
      });
      const checkout = new URL("/", this.config.webOrigin);
      checkout.searchParams.set("transfer", checkoutToken);
      return {
        transfer: publicTransfer(transfer, undefined),
        checkoutUrl: checkout.toString(),
      };
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  getCheckout(userId: string, checkoutToken: string): PublicTransferIntent {
    const token = this.requireCheckoutToken(checkoutToken);
    const transfer = this.store.getTransferIntentByCheckoutToken(userId, hash(token));
    if (!transfer) throw new TransferServiceError(404, "Transfer checkout was not found for this QDefAI account.");
    if (transfer.expiresAt <= this.now()) {
      throw new TransferServiceError(410, "This transfer checkout has expired.");
    }
    const attempt = this.store.getCurrentTransferAttempt(transfer.id, userId);
    return publicTransfer(transfer, attempt);
  }

  confirmCheckout(userId: string, checkoutToken: string): PublicTransferIntent {
    const token = this.requireCheckoutToken(checkoutToken);
    return this.confirmByCheckoutHash(userId, hash(token));
  }

  confirmTransfer(userId: string, transferId: string): PublicTransferIntent {
    const existing = this.store.getTransferIntentForUser(transferId, userId);
    if (!existing) throw new TransferServiceError(404, "Transfer request was not found.");
    return this.confirmByCheckoutHash(userId, existing.checkoutTokenHash);
  }

  private confirmByCheckoutHash(userId: string, checkoutTokenHash: string): PublicTransferIntent {
    try {
      const transfer = this.store.confirmTransferIntent(userId, checkoutTokenHash, this.now());
      if (transfer.status === "failed") {
        if (transfer.expiresAt <= this.now()) {
          throw new TransferServiceError(410, "This transfer checkout has expired.");
        }
        throw new TransferServiceError(
          409,
          "A verified wallet association changed. Create a new transfer request.",
        );
      }
      const attempt = this.store.getCurrentTransferAttempt(transfer.id, userId);
      return publicTransfer(transfer, attempt);
    } catch (cause) {
      if (cause instanceof TransferServiceError) throw cause;
      return mapStoreError(cause);
    }
  }

  getTransfer(userId: string, transferId: string): PublicTransferIntent {
    const transfer = this.store.getTransferIntentForUser(transferId, userId);
    if (!transfer) throw new TransferServiceError(404, "Transfer request was not found.");
    return publicTransfer(transfer, this.store.getCurrentTransferAttempt(transfer.id, userId));
  }

  reserveAttempt(
    userId: string,
    transferId: string,
    attemptId: string,
  ): { attempt: TransferAttemptRecord; created: boolean } {
    try {
      return this.store.reserveTransferAttempt(attemptId, transferId, userId, this.now());
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  startAttempt(userId: string, transferId: string, attemptId: string) {
    try {
      return this.store.startTransferAttempt(transferId, userId, attemptId, this.now());
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  markAttemptUnknown(userId: string, transferId: string, attemptId: string): TransferAttemptRecord {
    try {
      return this.store.markTransferAttemptUnknown(transferId, userId, attemptId, this.now());
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  releaseAttempt(userId: string, transferId: string, attemptId: string): TransferAttemptRecord {
    try {
      return this.store.releaseReservedTransferAttempt(transferId, userId, attemptId, this.now());
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  associateHash(
    userId: string,
    transferId: string,
    attemptId: string,
    rawTxHash: string,
  ): TransferAttemptRecord {
    const txHash = normalizeTxHash(rawTxHash);
    try {
      return this.store.associateTransferAttemptHash(
        transferId,
        userId,
        attemptId,
        txHash,
        this.now(),
      );
    } catch (cause) {
      return mapStoreError(cause);
    }
  }

  getCurrentAttempt(userId: string, transferId: string): TransferAttemptRecord | undefined {
    if (!this.store.getTransferIntentForUser(transferId, userId)) {
      throw new TransferServiceError(404, "Transfer request was not found.");
    }
    return this.store.getCurrentTransferAttempt(transferId, userId);
  }

  async verifyAttempt(
    userId: string,
    transferId: string,
    attemptId: string,
  ): Promise<{
    verification: TransferVerification;
    attempt: TransferAttemptRecord;
    transfer: PublicTransferIntent;
    newlyVerified: boolean;
    transferRecord: TransferIntentRecord;
  }> {
    const transfer = this.store.getTransferIntentForUser(transferId, userId);
    if (!transfer) throw new TransferServiceError(404, "Transfer request was not found.");
    const attempt = this.store.getTransferAttemptForIntent(transferId, userId, attemptId);
    if (!attempt) throw new TransferServiceError(404, "Transfer attempt was not found.");
    if (!attempt.txHash) throw new TransferServiceError(409, "Transfer attempt has no associated transaction hash.");
    const txHash = attempt.txHash;
    if (transfer.status === "verified" && transfer.txHash === txHash && attempt.status === "verified") {
      return {
        verification: { status: "verified", txHash },
        attempt,
        transfer: publicTransfer(transfer, attempt),
        newlyVerified: false,
        transferRecord: transfer,
      };
    }
    if (transfer.status !== "confirmed") {
      throw new TransferServiceError(409, "Transfer is not eligible for verification.");
    }
    if (this.store.hasAcceptedHash(txHash, undefined, attemptId)) {
      const reason = "Transaction hash has already been accepted for another payment or transfer.";
      const updatedAttempt = this.store.updateTransferAttemptVerification(
        transferId,
        userId,
        attemptId,
        txHash,
        "rejected",
        this.now(),
      );
      return {
        verification: { status: "rejected", txHash, reason },
        attempt: updatedAttempt,
        transfer: this.getTransfer(userId, transferId),
        newlyVerified: false,
        transferRecord: this.requireTransferRecord(userId, transferId),
      };
    }

    let network: string;
    try {
      network = await this.chain.getNetwork();
    } catch (cause) {
      if (cause instanceof ChainGatewayError) {
        throw new TransferServiceError(502, "Diana network identity could not be verified.");
      }
      throw cause;
    }
    if (network !== transfer.chainId) {
      return this.rejectAttempt(
        userId,
        transfer,
        attempt,
        txHash,
        `Configured REST endpoint reports ${network}, not ${transfer.chainId}.`,
      );
    }

    let response: unknown | null;
    try {
      response = await this.chain.getTransaction(txHash);
    } catch (cause) {
      if (cause instanceof ChainGatewayError) {
        throw new TransferServiceError(502, "Diana transaction could not be independently retrieved.");
      }
      throw cause;
    }
    if (response === null) {
      const updatedAttempt = this.store.updateTransferAttemptVerification(
        transferId,
        userId,
        attemptId,
        txHash,
        "pending",
        this.now(),
      );
      return {
        verification: { status: "pending", txHash },
        attempt: updatedAttempt,
        transfer: this.getTransfer(userId, transferId),
        newlyVerified: false,
        transferRecord: this.requireTransferRecord(userId, transferId),
      };
    }

    const check: TransactionCheck = verifyTransactionResponse(response, {
      txHash,
      senderAddress: transfer.senderAddress,
      recipient: transfer.recipientAddress,
      denom: transfer.denom,
      amountBaseUnits: transfer.amountBaseUnits,
      memo: transfer.memo,
    });
    if (!check.ok) return this.rejectAttempt(userId, transfer, attempt, txHash, check.reason);

    let verifiedTransfer: TransferIntentRecord;
    let newlyVerified: boolean;
    try {
      const acceptance = this.store.acceptTransfer(
        transferId,
        userId,
        attemptId,
        txHash,
        this.now(),
      );
      verifiedTransfer = acceptance.transfer;
      newlyVerified = acceptance.accepted;
    } catch (cause) {
      return mapStoreError(cause);
    }
    const verifiedAttempt = this.store.getTransferAttemptForIntent(transferId, userId, attemptId);
    if (!verifiedAttempt) throw new Error("Verified transfer attempt disappeared.");
    return {
      verification: { status: "verified", txHash },
      attempt: verifiedAttempt,
      transfer: publicTransfer(verifiedTransfer, verifiedAttempt),
      newlyVerified,
      transferRecord: verifiedTransfer,
    };
  }

  private rejectAttempt(
    userId: string,
    transfer: TransferIntentRecord,
    attempt: TransferAttemptRecord,
    txHash: string,
    reason: string,
  ) {
    const updatedAttempt = this.store.updateTransferAttemptVerification(
      transfer.id,
      userId,
      attempt.id,
      txHash,
      "rejected",
      this.now(),
    );
    const updatedTransfer = this.requireTransferRecord(userId, transfer.id);
    return {
      verification: { status: "rejected" as const, txHash, reason },
      attempt: updatedAttempt,
      transfer: this.getTransfer(userId, transfer.id),
      newlyVerified: false,
      transferRecord: updatedTransfer,
    };
  }

  private requireTransferRecord(userId: string, transferId: string): TransferIntentRecord {
    const transfer = this.store.getTransferIntentForUser(transferId, userId);
    if (!transfer) throw new Error("Transfer disappeared while recording verification.");
    return transfer;
  }

  private requireCheckoutToken(value: string): string {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new TransferServiceError(400, "Transfer checkout token is malformed.");
    }
    return value;
  }
}
