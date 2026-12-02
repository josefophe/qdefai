import { createHash, randomUUID } from "node:crypto";
import { toBech32 } from "@cosmjs/encoding";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import type { MessageSignature } from "@qorechain/qoresign";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { createApiServer } from "../src/http";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";
import { TransferService, TransferServiceError } from "../src/transferService";
import { WalletAssociationService } from "../src/walletAssociation";

const NOW = 1_800_000_000_000;
const SENDER_TELEGRAM_ID = "345678901";
const RECIPIENT_TELEGRAM_ID = "345678902";
const SENDER_ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x31));
const RECIPIENT_ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x42));
const OTHER_ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x53));
const TX_HASH = "A".repeat(64);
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
  merchantAddress: toBech32("qor", new Uint8Array(20).fill(0x64)),
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: DIANA_CHAIN_ID,
  denom: "uqor",
  webOrigin: "https://qdefai.example",
};

class FixtureChain implements ChainGateway {
  response: unknown | null = null;
  network = DIANA_CHAIN_ID;

  async getNetwork(): Promise<string> {
    return this.network;
  }

  async getRpcNetwork(): Promise<string> {
    return this.network;
  }

  async getTransaction(): Promise<unknown | null> {
    return this.response;
  }

  async searchTransactionsByRecipient() {
    return { totalCount: 0, hashes: [] };
  }
}

interface Fixture {
  store: PaymentStore;
  payment: PaymentService;
  association: WalletAssociationService;
  transfers: TransferService;
  chain: FixtureChain;
  senderUserId: string;
  recipientUserId: string;
  senderToken: string;
  senderCsrfToken: string;
  recipientToken: string;
  clock: { value: number };
}

const stores: PaymentStore[] = [];
const servers: ReturnType<typeof createApiServer>[] = [];

async function setup(): Promise<Fixture> {
  const store = new PaymentStore(":memory:");
  stores.push(store);
  const clock = { value: NOW };
  const chain = new FixtureChain();
  const payment = new PaymentService(config, store, chain, () => clock.value);
  const sender = payment.createWebSession();
  const recipient = payment.createWebSession();
  const association = new WalletAssociationService(
    config,
    store,
    chain,
    { async verifyMessageWithChain() { return { possessionProven: true }; } },
    () => clock.value,
  );
  await linkTelegramAccount(store, payment, association, sender.userId, SENDER_TELEGRAM_ID, "sender_qor", SENDER_ADDRESS, 100);
  await linkTelegramAccount(
    store,
    payment,
    association,
    recipient.userId,
    RECIPIENT_TELEGRAM_ID,
    "recipient_qor",
    RECIPIENT_ADDRESS,
    200,
  );
  return {
    store,
    payment,
    association,
    transfers: new TransferService(config, store, chain, () => clock.value),
    chain,
    senderUserId: sender.userId,
    recipientUserId: recipient.userId,
    senderToken: sender.token,
    senderCsrfToken: sender.csrfToken,
    recipientToken: recipient.token,
    clock,
  };
}

async function linkTelegramAccount(
  store: PaymentStore,
  payment: PaymentService,
  association: WalletAssociationService,
  userId: string,
  telegramUserId: string,
  username: string,
  address: string,
  updateId: number,
): Promise<void> {
  const link = payment.createTelegramLinkChallenge(userId);
  store.consumeTelegramLinkChallenge(
    createHash("sha256").update(link.challenge).digest("hex"),
    telegramUserId,
    NOW + 1,
  );
  store.persistTelegramUpdate(
    updateId,
    { telegramUserId, telegramUsername: username, command: "start" },
    NOW + 2,
  );
  const challenge = association.createChallenge(userId, address);
  await association.completeChallenge(userId, challenge.challengeId, SIGNATURE);
}

function validTransaction(transfer: {
  senderAddress: string;
  recipientAddress: string;
  amountBaseUnits: string;
  memo: string;
}, txHash: string): Record<string, unknown> {
  return {
    tx: {
      body: {
        messages: [
          {
            "@type": MsgSend.typeUrl,
            from_address: transfer.senderAddress,
            to_address: transfer.recipientAddress,
            amount: [{ denom: "uqor", amount: transfer.amountBaseUnits }],
          },
        ],
        memo: transfer.memo,
        extension_options: [
          {
            "@type": "/qorechain.pqc.v1.PQCHybridSignature",
            algorithm_id: 1,
            pqc_signature: Buffer.alloc(4627, 7).toString("base64"),
          },
        ],
        non_critical_extension_options: [],
      },
    },
    tx_response: {
      txhash: txHash,
      height: "123",
      code: 0,
      events: [
        {
          type: "pqc_hybrid_verify",
          attributes: [
            { key: "address", value: transfer.senderAddress },
            { key: "algorithm_id", value: "dilithium5" },
            { key: "status", value: "verified" },
          ],
        },
      ],
    },
  };
}

function createTransfer(fixture: Fixture, amount = "1200000") {
  const created = fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "@RECIPIENT_QOR", amount);
  const token = new URL(created.checkoutUrl).searchParams.get("transfer");
  if (!token) throw new Error("Checkout URL is missing its transfer token.");
  return { ...created, token };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((cause) => (cause ? reject(cause) : resolve()));
        }),
    ),
  );
  for (const store of stores.splice(0)) store.close();
});

describe("Telegram username registration and QOR transfers", () => {
  it("persists usernames and resolves them case-insensitively without stale updates replacing newer data", async () => {
    const fixture = await setup();
    expect(fixture.store.getTelegramAccountByUsername("ReCiPiEnT_QoR")).toMatchObject({
      telegramUserId: RECIPIENT_TELEGRAM_ID,
      username: "recipient_qor",
      userId: fixture.recipientUserId,
      walletAddress: RECIPIENT_ADDRESS,
      chainId: DIANA_CHAIN_ID,
    });

    fixture.store.persistTelegramUpdate(
      199,
      { telegramUserId: RECIPIENT_TELEGRAM_ID, telegramUsername: "old_name", command: "start" },
      NOW + 3,
    );
    expect(fixture.store.getTelegramAccountByUsername("recipient_qor")?.telegramUserId).toBe(
      RECIPIENT_TELEGRAM_ID,
    );
    expect(fixture.store.getTelegramAccountByUsername("old_name")).toBeUndefined();
  });

  it("creates a short-lived checkout bound to the sender, recipient wallet, amount and memo", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);

    expect(created.transfer).toMatchObject({
      senderAddress: SENDER_ADDRESS,
      recipientTelegramId: RECIPIENT_TELEGRAM_ID,
      recipientUsername: "recipient_qor",
      recipientAddress: RECIPIENT_ADDRESS,
      amountBaseUnits: "1200000",
      denom: "uqor",
      chainId: DIANA_CHAIN_ID,
      status: "pending",
      currentAttempt: null,
    });
    expect(created.transfer.memo).toMatch(/^qdefai-transfer-[0-9a-f]{32}$/);
    expect(created.transfer.expiresAt - created.transfer.createdAt).toBe(5 * 60 * 1000);
    expect(fixture.transfers.getCheckout(fixture.senderUserId, created.token).id).toBe(
      created.transfer.id,
    );
    expect(() => fixture.transfers.getCheckout(fixture.recipientUserId, created.token)).toThrow(
      TransferServiceError,
    );
  });

  it("does not allow opening a checkout after its expiry", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);
    fixture.clock.value = created.transfer.expiresAt;

    expect(() => fixture.transfers.getCheckout(fixture.senderUserId, created.token)).toThrow(
      "expired",
    );
  });

  it("rejects absent recipients, walletless recipients, self-transfers, and malformed amounts", async () => {
    const fixture = await setup();
    expect(() => fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "missing_qor", "1")).toThrow(
      "not linked to a QDefAI account",
    );
    expect(() => fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "sender_qor", "1")).toThrow(
      "own Telegram account",
    );
    expect(() =>
      fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "recipient_qor", "0"),
    ).toThrow("positive whole number");
    expect(() =>
      fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "recipient_qor", (1n << 256n).toString()),
    ).toThrow("supported QoreChain coin range");

    const walletless = fixture.payment.createWebSession();
    const link = fixture.payment.createTelegramLinkChallenge(walletless.userId);
    const walletlessTelegramId = "345678903";
    fixture.store.consumeTelegramLinkChallenge(
      createHash("sha256").update(link.challenge).digest("hex"),
      walletlessTelegramId,
      NOW + 3,
    );
    fixture.store.persistTelegramUpdate(
      300,
      {
        telegramUserId: walletlessTelegramId,
        telegramUsername: "walletless_qor",
        command: "start",
      },
      NOW + 4,
    );
    expect(() =>
      fixture.transfers.createIntent(SENDER_TELEGRAM_ID, "walletless_qor", "1"),
    ).toThrow("no verified QoreX wallet");
  });

  it("requires explicit confirmation and allows only one unresolved transfer attempt", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);
    const confirmed = fixture.transfers.confirmCheckout(fixture.senderUserId, created.token);
    expect(confirmed.status).toBe("confirmed");

    const attemptId = randomUUID();
    const reservation = fixture.transfers.reserveAttempt(
      fixture.senderUserId,
      created.transfer.id,
      attemptId,
    );
    expect(reservation.created).toBe(true);
    expect(fixture.transfers.reserveAttempt(
      fixture.senderUserId,
      created.transfer.id,
      attemptId,
    ).created).toBe(false);
    expect(() =>
      fixture.transfers.reserveAttempt(
        fixture.senderUserId,
        created.transfer.id,
        "00000000-0000-4000-8000-000000000001",
      ),
    ).toThrow("needs reconciliation");

    expect(fixture.transfers.startAttempt(
      fixture.senderUserId,
      created.transfer.id,
      attemptId,
    ).started).toBe(true);
  });

  it("does not start a reserved attempt after the checkout expires", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);
    fixture.transfers.confirmCheckout(fixture.senderUserId, created.token);
    const expiringAttemptId = randomUUID();
    fixture.transfers.reserveAttempt(
      fixture.senderUserId,
      created.transfer.id,
      expiringAttemptId,
    );
    fixture.clock.value = created.transfer.expiresAt;
    expect(() =>
      fixture.transfers.startAttempt(
        fixture.senderUserId,
        created.transfer.id,
        expiringAttemptId,
      ),
    ).toThrow("expired");
  });

  it("prevents replay after verification", async () => {
    const fixture = await setup();
    const second = createTransfer(fixture);
    const confirmed = fixture.transfers.confirmCheckout(fixture.senderUserId, second.token);
    const attemptId = randomUUID();
    fixture.transfers.reserveAttempt(fixture.senderUserId, second.transfer.id, attemptId);
    fixture.transfers.startAttempt(fixture.senderUserId, second.transfer.id, attemptId);
    fixture.transfers.associateHash(fixture.senderUserId, second.transfer.id, attemptId, TX_HASH);
    fixture.chain.response = validTransaction(confirmed, TX_HASH);

    await expect(
      fixture.transfers.verifyAttempt(fixture.senderUserId, second.transfer.id, attemptId),
    ).resolves.toMatchObject({
      verification: { status: "verified", txHash: TX_HASH },
      newlyVerified: true,
    });
    await expect(
      fixture.transfers.verifyAttempt(fixture.senderUserId, second.transfer.id, attemptId),
    ).resolves.toMatchObject({ newlyVerified: false });
    expect(() => fixture.transfers.confirmCheckout(fixture.senderUserId, second.token)).not.toThrow();
  });

  it("protects transfer routes with the sender session and CSRF token and notifies only after verification", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);
    const notify = vi.fn(async () => true);
    const server = createApiServer(
      fixture.payment,
      undefined,
      undefined,
      fixture.association,
      undefined,
      fixture.transfers,
      notify,
    );
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const sessionHeaders = {
      cookie: `qdefai_session=${fixture.senderToken}`,
    };
    const csrfHeaders = {
      ...sessionHeaders,
      "x-csrf-token": fixture.senderCsrfToken,
    };
    const checkoutResponse = await fetch(
      `${baseUrl}/api/transfers/checkout?token=${encodeURIComponent(created.token)}`,
      { headers: sessionHeaders },
    );
    expect(checkoutResponse.status).toBe(200);
    expect(await checkoutResponse.json()).toMatchObject({
      transfer: { id: created.transfer.id, recipientAddress: RECIPIENT_ADDRESS },
    });

    const recipientCheckout = await fetch(
      `${baseUrl}/api/transfers/checkout?token=${encodeURIComponent(created.token)}`,
      { headers: { cookie: `qdefai_session=${fixture.recipientToken}` } },
    );
    expect(recipientCheckout.status).toBe(404);
    const missingCsrf = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/confirm`,
      { method: "POST", headers: sessionHeaders },
    );
    expect(missingCsrf.status).toBe(403);

    const confirmedResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/confirm`,
      {
        method: "POST",
        headers: csrfHeaders,
      },
    );
    expect(confirmedResponse.status).toBe(200);
    const confirmed = (await confirmedResponse.json() as { transfer: ReturnType<typeof createTransfer>["transfer"] }).transfer;
    const attemptId = randomUUID();
    const reservedResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/attempts`,
      {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: JSON.stringify({ attemptId }),
      },
    );
    expect(reservedResponse.status).toBe(201);
    const startResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/attempts/${attemptId}/broadcasting`,
      { method: "POST", headers: csrfHeaders },
    );
    expect(startResponse.status).toBe(200);
    const hashResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/attempts/${attemptId}/hash`,
      {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: JSON.stringify({ txHash: TX_HASH }),
      },
    );
    expect(hashResponse.status).toBe(200);
    expect(notify).not.toHaveBeenCalled();

    fixture.chain.response = validTransaction(confirmed, TX_HASH);
    const verificationResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/attempts/${attemptId}/verify`,
      { method: "POST", headers: csrfHeaders },
    );
    expect(verificationResponse.status).toBe(200);
    expect(await verificationResponse.json()).toMatchObject({
      verification: { status: "verified", txHash: TX_HASH },
      transfer: { status: "verified" },
    });
    expect(notify).toHaveBeenCalledOnce();

    const replayResponse = await fetch(
      `${baseUrl}/api/transfers/${created.transfer.id}/attempts/${attemptId}/verify`,
      { method: "POST", headers: csrfHeaders },
    );
    expect(replayResponse.status).toBe(200);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("independently rejects a transaction sent to a different wallet", async () => {
    const fixture = await setup();
    const created = createTransfer(fixture);
    const confirmed = fixture.transfers.confirmCheckout(fixture.senderUserId, created.token);
    const attemptId = randomUUID();
    fixture.transfers.reserveAttempt(fixture.senderUserId, created.transfer.id, attemptId);
    fixture.transfers.startAttempt(fixture.senderUserId, created.transfer.id, attemptId);
    fixture.transfers.associateHash(fixture.senderUserId, created.transfer.id, attemptId, TX_HASH);
    fixture.chain.response = validTransaction(
      { ...confirmed, recipientAddress: OTHER_ADDRESS },
      TX_HASH,
    );

    await expect(
      fixture.transfers.verifyAttempt(fixture.senderUserId, created.transfer.id, attemptId),
    ).resolves.toMatchObject({
      verification: {
        status: "rejected",
        reason: "Transaction recipient does not match the expected recipient.",
      },
      newlyVerified: false,
    });
    expect(fixture.transfers.getTransfer(fixture.senderUserId, created.transfer.id).status).toBe("failed");
  });
});
