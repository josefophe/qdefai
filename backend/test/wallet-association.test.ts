import { QoreSignError, type MessageSignature } from "@qorechain/qoresign";
import { toBech32 } from "@cosmjs/encoding";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { PaymentStore } from "../src/store";
import {
  WalletAssociationService,
  WalletAssociationServiceError,
  type WalletProofVerifier,
} from "../src/walletAssociation";

const NOW = 1_800_000_000_000;
const ADDRESS_A = toBech32("qor", new Uint8Array(20).fill(0x31));
const ADDRESS_B = toBech32("qor", new Uint8Array(20).fill(0x32));
const SIGNATURE: MessageSignature = {
  signatureType: "ml-dsa-87-hybrid",
  classical: {
    keyType: "secp256k1",
    publicKey: "cHVibGljLWtleQ==",
    signature: "Y2xhc3NpY2Fs",
  },
  pq: { algorithmId: 1, signature: "cG9zdC1xdWFudHVt" },
};

const config: RuntimeConfig = {
  merchantAddress: ADDRESS_A,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
  webOrigin: "https://qdefai.example",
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

function makeStore(): PaymentStore {
  const store = new PaymentStore(":memory:");
  stores.push(store);
  return store;
}

function makeVerifier(
  implementation: WalletProofVerifier["verifyMessageWithChain"] = async () => ({ possessionProven: true }),
): WalletProofVerifier {
  return { verifyMessageWithChain: vi.fn(implementation) };
}

function createService(
  store: PaymentStore,
  verifier: WalletProofVerifier = makeVerifier(),
  now: () => number = () => NOW,
  overrides: Partial<RuntimeConfig> = {},
  gateway: ChainGateway = chain,
): WalletAssociationService {
  return new WalletAssociationService({ ...config, ...overrides }, store, gateway, verifier, now);
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("verified QoreX wallet association", () => {
  it("issues a domain-, account-, chain-, purpose- and nonce-bound challenge and persists a verified wallet", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const verifier = makeVerifier();
    const service = createService(store, verifier);
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    expect(challenge.message).toContain("QDefAI wallet association");
    expect(challenge.message).toContain("Domain: https://qdefai.example");
    expect(challenge.message).toContain(`QDefAI account ID: ${session.userId}`);
    expect(challenge.message).toContain(`Wallet address: ${ADDRESS_A}`);
    expect(challenge.message).toContain("Chain ID: qorechain-diana");
    expect(challenge.message).toContain("Purpose: Associate this wallet with your QDefAI account.");
    expect(challenge.message).toContain("Nonce:");
    expect(challenge.message).toContain("Issued At:");
    expect(challenge.message).toContain("Expiration Time:");
    expect(challenge.expiresAt - NOW).toBe(5 * 60 * 1000);

    const result = await service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE);
    expect(result).toEqual({
      association: {
        userId: session.userId,
        address: ADDRESS_A,
        chainId: "qorechain-diana",
        verifiedAt: NOW,
        verificationMethod: "qorex-sign-arbitrary-qoresign",
      },
      telegramUserId: null,
    });
    expect(verifier.verifyMessageWithChain).toHaveBeenCalledWith({
      rest: config.restUrl,
      chainId: "qorechain-diana",
      signer: ADDRESS_A,
      data: challenge.message,
      signature: SIGNATURE,
    });
  });

  it("rejects a bad signature without creating an association", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const verifier = makeVerifier(async () => {
      throw new QoreSignError("PQ_SIGNATURE_INVALID", "invalid signature");
    });
    const service = createService(store, verifier);
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    await expect(
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 400 });
    expect(store.getWalletAssociation(session.userId)).toBeUndefined();
  });

  it("uses the challenge address as signer and does not accept a mismatched signer proof", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const verifier = makeVerifier(async (input) => {
      expect(input.signer).toBe(ADDRESS_A);
      throw new QoreSignError("ADDRESS_MISMATCH", "address mismatch");
    });
    const service = createService(store, verifier);
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    await expect(
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 400 });
    expect(store.getWalletAssociation(session.userId)).toBeUndefined();
  });

  it("rejects expired, replayed and cross-account challenges before association", async () => {
    const store = makeStore();
    const owner = store.createWebSession(NOW);
    const other = store.createWebSession(NOW);
    let now = NOW;
    const verifier = makeVerifier();
    const service = createService(store, verifier, () => now);
    const expired = service.createChallenge(owner.userId, ADDRESS_A);
    now = expired.expiresAt;
    await expect(
      service.completeChallenge(owner.userId, expired.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 410 });
    expect(verifier.verifyMessageWithChain).not.toHaveBeenCalled();

    now = NOW;
    const challenge = service.createChallenge(owner.userId, ADDRESS_A);
    await expect(
      service.completeChallenge(other.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 410 });
    await service.completeChallenge(owner.userId, challenge.challengeId, SIGNATURE);
    await expect(
      service.completeChallenge(owner.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 410 });
    expect(store.getWalletAssociation(other.userId)).toBeUndefined();
  });

  it("rejects a challenge issued for a different configured domain or chain", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const issuingService = createService(store);
    const challenge = issuingService.createChallenge(session.userId, ADDRESS_A);
    const wrongDomainService = createService(store, makeVerifier(), () => NOW, {
      webOrigin: "https://other.example",
    });
    await expect(
      wrongDomainService.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 400 });

    const wrongChainService = createService(store, makeVerifier(), () => NOW, {
      chainId: "qorechain-vladi",
    });
    await expect(
      wrongChainService.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 400 });
  });

  it("commits concurrent challenge completions at most once", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const service = createService(store);
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    const outcomes = await Promise.allSettled([
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect(store.getWalletAssociation(session.userId)?.address).toBe(ADDRESS_A);
  });

  it("requires a fresh proof to replace an association and prevents wallet reuse across accounts", async () => {
    const store = makeStore();
    const first = store.createWebSession(NOW);
    const second = store.createWebSession(NOW);
    const service = createService(store);
    const initial = service.createChallenge(first.userId, ADDRESS_A);
    await service.completeChallenge(first.userId, initial.challengeId, SIGNATURE);

    const replacement = service.createChallenge(first.userId, ADDRESS_B);
    await service.completeChallenge(first.userId, replacement.challengeId, SIGNATURE);
    expect(store.getWalletAssociation(first.userId)?.address).toBe(ADDRESS_B);

    const collision = service.createChallenge(second.userId, ADDRESS_B);
    await expect(
      service.completeChallenge(second.userId, collision.challengeId, SIGNATURE),
    ).rejects.toMatchObject<Partial<WalletAssociationServiceError>>({ statusCode: 409 });
    expect(store.getWalletAssociation(second.userId)).toBeUndefined();
    expect(store.getWalletAssociation(first.userId)?.address).toBe(ADDRESS_B);
  });

  it("maps an unregistered Diana ML-DSA-87 key to a clear non-transactional error", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const verifier = makeVerifier(async () => {
      throw new QoreSignError("KEY_NOT_REGISTERED", "key missing");
    });
    const service = createService(store, verifier);
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    await expect(
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining("QDefAI will not initiate one"),
    });
    expect(store.getWalletAssociation(session.userId)).toBeUndefined();
  });

  it("atomically completes Telegram-first pairing with the wallet proof", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const service = createService(store);
    const pairing = service.createTelegramPairing("345678901");
    const token = new URL(pairing.url).searchParams.get("telegramPair");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(service.inspectTelegramPairing(token!).telegramUserId).toBe("345678901");

    const challenge = service.createChallenge(session.userId, ADDRESS_A, token!);
    expect(challenge.message).toContain("Telegram pairing session:");
    const completed = await service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE);

    expect(completed.telegramUserId).toBe("345678901");
    expect(store.getUserIdByTelegramSubject("345678901")).toBe(session.userId);
    expect(store.getWalletAssociation(session.userId)?.address).toBe(ADDRESS_A);
    await expect(
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(() => service.inspectTelegramPairing(token!)).toThrow(
      "Telegram pairing is invalid, expired, or already used.",
    );
  });

  it("rejects cancelled pairings", () => {
    const store = makeStore();
    const service = createService(store);
    const pairing = service.createTelegramPairing("345678902");
    const token = new URL(pairing.url).searchParams.get("telegramPair")!;
    service.cancelTelegramPairing(token);

    expect(() => service.inspectTelegramPairing(token)).toThrow(
      "Telegram pairing is invalid, expired, or already used.",
    );
    expect(() => service.createChallenge(store.createWebSession(NOW).userId, ADDRESS_A, token)).toThrow(
      "Telegram pairing is invalid, expired, or already used.",
    );
  });

  it("fails safely when the configured REST endpoint is not Diana", async () => {
    const store = makeStore();
    const session = store.createWebSession(NOW);
    const verifier = makeVerifier();
    const service = createService(store, verifier, () => NOW, {}, {
      ...chain,
      async getNetwork() {
        return "qorechain-vladi";
      },
    });
    const challenge = service.createChallenge(session.userId, ADDRESS_A);

    await expect(
      service.completeChallenge(session.userId, challenge.challengeId, SIGNATURE),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(verifier.verifyMessageWithChain).not.toHaveBeenCalled();
    expect(store.getWalletAssociation(session.userId)).toBeUndefined();
  });
});
