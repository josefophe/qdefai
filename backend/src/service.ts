import { randomBytes, randomUUID } from "node:crypto";
import { decodeQoreAddress, type RuntimeConfig } from "./config";
import { ChainGatewayError, StoreConflictError } from "./errors";
import type { ChainGateway } from "./chain";
import { PaymentStore, type PaymentIntentRecord } from "./store";
import { expectedPaymentFromIntent, verifyTransactionResponse } from "./verification";

const INTENT_LIFETIME_MS = 15 * 60 * 1000;

export type PaymentVerification =
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

export class PaymentServiceError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "PaymentServiceError";
  }
}

export class PaymentService {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: PaymentStore,
    private readonly chain: ChainGateway,
    private readonly now: () => number = Date.now,
  ) {}

  createIntent(): PaymentIntentRecord {
    const createdAt = this.now();
    return this.store.createIntent({
      id: randomUUID(),
      recipient: this.config.merchantAddress,
      denom: this.config.denom,
      amountBaseUnits: this.config.paymentAmountUqor,
      chainId: this.config.chainId,
      memo: `qdefai-poc-${randomBytes(16).toString("hex")}`,
      createdAt,
      expiresAt: createdAt + INTENT_LIFETIME_MS,
    });
  }

  bindSender(id: string, senderAddress: string): PaymentIntentRecord {
    const intent = this.requireIntent(id);
    if (intent.expiresAt <= this.now()) throw new PaymentServiceError(410, "Payment intent has expired.");
    let senderBytes: Uint8Array;
    try {
      senderBytes = decodeQoreAddress(senderAddress);
    } catch (cause) {
      throw new PaymentServiceError(
        400,
        `Connected wallet address is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (senderBytes.length !== this.config.merchantAddressBytes) {
      throw new PaymentServiceError(400, "Connected wallet address has an unexpected length.");
    }
    if (senderAddress === this.config.merchantAddress) {
      throw new PaymentServiceError(400, "The merchant address cannot be used as the paying wallet.");
    }
    try {
      return this.store.bindSender(intent.id, senderAddress, this.now());
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw new PaymentServiceError(409, cause.message);
      throw cause;
    }
  }

  async verify(id: string, untrustedTxHash: string): Promise<PaymentVerification> {
    const intent = this.requireIntent(id);
    if (intent.status === "paid") {
      return { status: "rejected", txHash: untrustedTxHash, reason: "Payment intent has already been paid." };
    }
    if (!intent.senderAddress) throw new PaymentServiceError(409, "Connect QoreX before verifying a payment.");
    const txHash = untrustedTxHash.trim().replace(/^0x/i, "").toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(txHash)) {
      throw new PaymentServiceError(400, "Transaction hash must contain exactly 64 hexadecimal characters.");
    }

    if (this.store.hasAcceptedHash(txHash)) {
      return { status: "rejected", txHash, reason: "Transaction hash has already been accepted." };
    }

    let network: string;
    try {
      network = await this.chain.getNetwork();
    } catch (cause) {
      if (cause instanceof ChainGatewayError) throw new PaymentServiceError(502, cause.message);
      throw cause;
    }
    if (network !== intent.chainId) {
      return {
        status: "rejected",
        txHash,
        reason: `Configured REST endpoint reports ${network}, not ${intent.chainId}.`,
      };
    }

    let response: unknown | null;
    try {
      response = await this.chain.getTransaction(txHash);
    } catch (cause) {
      if (cause instanceof ChainGatewayError) throw new PaymentServiceError(502, cause.message);
      throw cause;
    }
    if (response === null) return { status: "pending", txHash };

    const check = verifyTransactionResponse(response, expectedPaymentFromIntent(intent, txHash));
    if (!check.ok) return { status: "rejected", txHash, reason: check.reason };

    try {
      this.store.acceptPayment(intent.id, txHash, intent.senderAddress);
    } catch (cause) {
      if (cause instanceof StoreConflictError) {
        return { status: "rejected", txHash, reason: cause.message };
      }
      throw cause;
    }
    return { status: "verified", txHash };
  }

  private requireIntent(id: string): PaymentIntentRecord {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new PaymentServiceError(400, "Payment intent id is malformed.");
    const intent = this.store.getIntent(id);
    if (!intent) throw new PaymentServiceError(404, "Payment intent was not found.");
    return intent;
  }
}
