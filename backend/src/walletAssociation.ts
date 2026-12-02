import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fromBech32, toBech32 } from "@cosmjs/encoding";
import { isQoreSignError, type MessageSignature } from "@qorechain/qoresign";
import { verifyMessageWithChain } from "@qorechain/qoresign/network";
import type { ChainGateway } from "./chain";
import type { RuntimeConfig } from "./config";
import { ChainGatewayError } from "./errors";
import {
  PaymentStore,
  WalletAssociationStoreError,
  type TelegramPairingSessionRecord,
  type WalletAssociationChallengeRecord,
  type WalletAssociationRecord,
} from "./store";

const WALLET_ASSOCIATION_CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;

export interface WalletProofVerifier {
  verifyMessageWithChain(input: {
    rest: string;
    chainId: string;
    signer: string;
    data: string;
    signature: MessageSignature;
  }): Promise<unknown>;
}

const qoreSignVerifier: WalletProofVerifier = {
  verifyMessageWithChain(input) {
    return verifyMessageWithChain(input);
  },
};

export class WalletAssociationServiceError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 410 | 422 | 429 | 502 | 503,
    message: string,
  ) {
    super(message);
    this.name = "WalletAssociationServiceError";
  }
}

export interface WalletAssociationChallenge {
  challengeId: string;
  message: string;
  expiresAt: number;
}

export interface TelegramPairingDetails {
  telegramUserId: string;
  expiresAt: number;
}

export interface CompletedWalletAssociation {
  association: WalletAssociationRecord;
  telegramUserId: string | null;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeAddress(address: string, expectedLength: number): string {
  if (typeof address !== "string" || address.length > 128) {
    throw new WalletAssociationServiceError(400, "A valid Diana qor address is required.");
  }
  try {
    const decoded = fromBech32(address);
    if (decoded.prefix !== "qor" || decoded.data.length !== expectedLength) {
      throw new Error("Address payload does not match Diana.");
    }
    return toBech32("qor", decoded.data);
  } catch {
    throw new WalletAssociationServiceError(400, "A valid Diana qor address is required.");
  }
}

function challengeMessage(challenge: Pick<
  WalletAssociationChallengeRecord,
  "domain" | "userId" | "address" | "chainId" | "purpose" | "pairingSessionId" | "nonce" | "issuedAt" | "expiresAt"
>): string {
  return [
    "QDefAI wallet association",
    `Domain: ${challenge.domain}`,
    `QDefAI account ID: ${challenge.userId}`,
    `Wallet address: ${challenge.address}`,
    `Chain ID: ${challenge.chainId}`,
    "Purpose: Associate this wallet with your QDefAI account.",
    ...(challenge.pairingSessionId
      ? [`Telegram pairing session: ${challenge.pairingSessionId}`]
      : []),
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${new Date(challenge.issuedAt).toISOString()}`,
    `Expiration Time: ${new Date(challenge.expiresAt).toISOString()}`,
  ].join("\n");
}

function serviceError(cause: unknown): never {
  if (!(cause instanceof WalletAssociationStoreError)) throw cause;
  switch (cause.reason) {
    case "invalid-input":
    case "invalid-timestamp":
      throw new WalletAssociationServiceError(400, "Wallet association request is malformed.");
    case "challenge-invalid":
    case "pairing-invalid":
      throw new WalletAssociationServiceError(410, cause.message);
    case "identity-already-linked":
    case "wallet-already-associated":
    case "wallet-changed":
      throw new WalletAssociationServiceError(409, cause.message);
    case "user-not-found":
      throw new WalletAssociationServiceError(404, "QDefAI account was not found.");
    case "rate-limited":
      throw new WalletAssociationServiceError(429, cause.message);
  }
}

export class WalletAssociationService {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: PaymentStore,
    private readonly chain: ChainGateway,
    private readonly verifier: WalletProofVerifier = qoreSignVerifier,
    private readonly now: () => number = Date.now,
  ) {}

  getAssociation(userId: string): WalletAssociationRecord | undefined {
    return this.store.getWalletAssociation(userId);
  }

  getWebOrigin(): string | null {
    return this.config.webOrigin ?? null;
  }

  createTelegramPairing(telegramUserId: string): { url: string; expiresAt: number } {
    const webOrigin = this.requireWebOrigin();
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    try {
      const session = this.store.createTelegramPairingSession(
        id,
        hash(token),
        telegramUserId,
        this.now(),
      );
      const url = new URL("/", webOrigin);
      url.searchParams.set("telegramPair", token);
      return { url: url.toString(), expiresAt: session.expiresAt };
    } catch (cause) {
      return serviceError(cause);
    }
  }

  inspectTelegramPairing(token: string): TelegramPairingDetails {
    const normalizedToken = this.requireToken(token, "Telegram pairing token");
    try {
      const session = this.store.getPendingTelegramPairingSession(
        hash(normalizedToken),
        this.now(),
      );
      return { telegramUserId: session.telegramUserId, expiresAt: session.expiresAt };
    } catch (cause) {
      return serviceError(cause);
    }
  }

  cancelTelegramPairing(token: string): void {
    const normalizedToken = this.requireToken(token, "Telegram pairing token");
    try {
      this.store.cancelTelegramPairingSession(hash(normalizedToken), this.now());
    } catch (cause) {
      return serviceError(cause);
    }
  }

  createChallenge(
    userId: string,
    address: string,
    pairingToken?: string,
  ): WalletAssociationChallenge {
    const webOrigin = this.requireWebOrigin();
    const normalizedAddress = normalizeAddress(address, this.config.merchantAddressBytes);
    let pairingSession: TelegramPairingSessionRecord | undefined;
    if (pairingToken !== undefined) {
      const token = this.requireToken(pairingToken, "Telegram pairing token");
      try {
        pairingSession = this.store.getPendingTelegramPairingSession(hash(token), this.now());
      } catch (cause) {
        return serviceError(cause);
      }
    }

    const issuedAt = this.now();
    const expiresAt = issuedAt + WALLET_ASSOCIATION_CHALLENGE_LIFETIME_MS;
    const challenge = {
      id: randomBytes(32).toString("base64url"),
      userId,
      address: normalizedAddress,
      chainId: "qorechain-diana",
      domain: webOrigin,
      purpose: "wallet_association",
      nonce: randomBytes(32).toString("base64url"),
      message: "",
      pairingSessionId: pairingSession?.id ?? null,
      issuedAt,
      expiresAt,
    } as const;
    const message = challengeMessage(challenge);
    try {
      const saved = this.store.createWalletAssociationChallenge({ ...challenge, message });
      return { challengeId: saved.id, message: saved.message, expiresAt: saved.expiresAt };
    } catch (cause) {
      return serviceError(cause);
    }
  }

  async completeChallenge(
    userId: string,
    challengeId: string,
    signature: MessageSignature,
  ): Promise<CompletedWalletAssociation> {
    const id = this.requireToken(challengeId, "Wallet challenge ID");
    const challenge = this.store.getWalletAssociationChallenge(id, userId);
    const now = this.now();
    if (!challenge || challenge.consumedAt !== null || challenge.issuedAt > now || challenge.expiresAt <= now) {
      throw new WalletAssociationServiceError(
        410,
        "Wallet authorization challenge is invalid, expired, or already used.",
      );
    }

    const webOrigin = this.requireWebOrigin();
    if (
      challenge.chainId !== "qorechain-diana" ||
      challenge.chainId !== this.config.chainId ||
      challenge.domain !== webOrigin ||
      challenge.purpose !== "wallet_association" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge.nonce) ||
      challenge.expiresAt <= challenge.issuedAt ||
      challenge.expiresAt - challenge.issuedAt > WALLET_ASSOCIATION_CHALLENGE_LIFETIME_MS ||
      challenge.message !== challengeMessage(challenge)
    ) {
      throw new WalletAssociationServiceError(400, "Wallet authorization challenge is invalid.");
    }
    const address = normalizeAddress(challenge.address, this.config.merchantAddressBytes);
    if (address !== challenge.address) {
      throw new WalletAssociationServiceError(400, "Wallet authorization challenge is invalid.");
    }

    let network: string;
    try {
      network = await this.chain.getNetwork();
    } catch (cause) {
      if (!(cause instanceof ChainGatewayError)) throw cause;
      throw new WalletAssociationServiceError(503, "Diana network identity could not be verified.");
    }
    if (network !== "qorechain-diana") {
      throw new WalletAssociationServiceError(503, "Diana network identity could not be verified.");
    }

    try {
      await this.verifier.verifyMessageWithChain({
        rest: this.config.restUrl,
        chainId: "qorechain-diana",
        signer: challenge.address,
        data: challenge.message,
        signature,
      });
    } catch (cause) {
      if (isQoreSignError(cause, "KEY_NOT_REGISTERED")) {
        throw new WalletAssociationServiceError(
          422,
          "This QoreX wallet has no registered ML-DSA-87 key on Diana. Complete a transaction in QoreX first; QDefAI will not initiate one.",
        );
      }
      if (isQoreSignError(cause, "NETWORK_UNAVAILABLE")) {
        throw new WalletAssociationServiceError(503, "Diana wallet proof could not be checked. Try again later.");
      }
      if (isQoreSignError(cause)) {
        throw new WalletAssociationServiceError(400, "QoreX wallet proof could not be verified.");
      }
      throw new WalletAssociationServiceError(503, "Diana wallet proof could not be checked. Try again later.");
    }

    try {
      return this.store.completeWalletAssociationChallenge(id, userId, now);
    } catch (cause) {
      return serviceError(cause);
    }
  }

  private requireWebOrigin(): string {
    const origin = this.config.webOrigin;
    if (!origin) {
      throw new WalletAssociationServiceError(
        503,
        "Wallet authorization is not configured for this QDefAI deployment.",
      );
    }
    return origin;
  }

  private requireToken(value: string, label: string): string {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new WalletAssociationServiceError(400, `${label} is malformed.`);
    }
    return value;
  }
}
