import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBech32 } from "@cosmjs/encoding";
import type { MessageSignature } from "@qorechain/qoresign";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIANA_ASSETS, DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import { BalanceService } from "../src/balanceService";
import type { BankCoin, ChainGateway, DianaBalanceGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { ChainGatewayError } from "../src/errors";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";
import {
  TelegramBot,
  parseQorAmountToUqor,
  type TelegramBotErrorDetails,
  type TelegramBotOptions,
} from "../src/telegramBot";
import { TransferService } from "../src/transferService";
import { WalletAssociationService } from "../src/walletAssociation";

const NOW = 1_800_000_000_000;
const WALLET_ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x33));
const SECOND_WALLET_ADDRESS = toBech32("qor", new Uint8Array(20).fill(0x44));
const ASSOCIATION_SIGNATURE: MessageSignature = {
  signatureType: "ml-dsa-87-hybrid",
  classical: {
    keyType: "secp256k1",
    publicKey: "cHVibGljLWtleQ==",
    signature: "Y2xhc3NpY2Fs",
  },
  pq: { algorithmId: 1, signature: "cG9zdC1xdWFudHVt" },
};
const stores: PaymentStore[] = [];
const config: RuntimeConfig = {
  merchantAddress: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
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

function setupStore(filename = ":memory:"): PaymentStore {
  const store = new PaymentStore(filename);
  stores.push(store);
  return store;
}

function makePaymentService(store: PaymentStore): PaymentService {
  return new PaymentService(config, store, chain);
}

function makeWalletAssociationService(store: PaymentStore): WalletAssociationService {
  return new WalletAssociationService(
    config,
    store,
    chain,
    { async verifyMessageWithChain() { return { possessionProven: true }; } },
    () => NOW,
  );
}

function makeBalanceService(options: {
  coins?: BankCoin[];
  balancesByAddress?: Map<string, BankCoin[]>;
  network?: string;
  networkError?: Error;
  balanceError?: Error;
} = {}): { service: BalanceService; queriedAddresses: string[] } {
  const queriedAddresses: string[] = [];
  const gateway: DianaBalanceGateway = {
    async getNetwork() {
      if (options.networkError) throw options.networkError;
      return options.network ?? DIANA_CHAIN_ID;
    },
    async getAllBalances(address) {
      queriedAddresses.push(address);
      if (options.balanceError) throw options.balanceError;
      if (options.balancesByAddress) return options.balancesByAddress.get(address) ?? [];
      return options.coins ?? [];
    },
  };
  return {
    service: new BalanceService(config, gateway, () => NOW),
    queriedAddresses,
  };
}

function makeBot(
  store: PaymentStore,
  options: TelegramBotOptions = {},
  paymentService = makePaymentService(store),
): TelegramBot {
  return new TelegramBot("mock-token", store, paymentService, {
    ...options,
    walletAssociationService:
      options.walletAssociationService ?? makeWalletAssociationService(store),
  });
}

function makeChallenge(store: PaymentStore, userId: string, createdAt = NOW) {
  const challenge = randomBytes(32).toString("base64url");
  const challengeHash = createHash("sha256").update(challenge).digest("hex");
  return {
    challenge,
    challengeHash,
    ...store.createTelegramLinkChallenge(userId, challengeHash, createdAt),
  };
}

async function linkAndVerifyWallet(
  store: PaymentStore,
  telegramUserId: number,
  address: string,
) {
  const webUser = store.createWebSession(NOW);
  const linkChallenge = makeChallenge(store, webUser.userId);
  store.consumeTelegramLinkChallenge(
    linkChallenge.challengeHash,
    String(telegramUserId),
    NOW + 1,
  );
  const associationService = makeWalletAssociationService(store);
  const challenge = associationService.createChallenge(webUser.userId, address);
  await associationService.completeChallenge(
    webUser.userId,
    challenge.challengeId,
    ASSOCIATION_SIGNATURE,
  );
  return { webUser, associationService };
}

function makeUpdate(
  updateId: number,
  telegramUserId: number,
  text: string,
  chatType = "private",
  username?: string,
) {
  return {
    update_id: updateId,
    message: {
      from: { id: telegramUserId, is_bot: false, ...(username ? { username } : {}) },
      chat: { id: chatType === "private" ? telegramUserId : -100123456789, type: chatType },
      text,
    },
  };
}

function registerTelegramUsername(
  store: PaymentStore,
  updateId: number,
  telegramUserId: number,
  username: string,
): void {
  store.persistTelegramUpdate(
    updateId,
    {
      telegramUserId: String(telegramUserId),
      telegramUsername: username,
      command: "start",
    },
    NOW + 10,
  );
  store.processTelegramUpdate(updateId, NOW + 11, () => ({ text: "Registered." }));
  store.markTelegramUpdateDelivered(updateId, NOW + 12);
}

function makeCallback(
  updateId: number,
  telegramUserId: number,
  data: string,
  options: { chatType?: string; chatId?: number; fromId?: number } = {},
) {
  const chatId = options.chatId ?? telegramUserId;
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: { id: options.fromId ?? telegramUserId, is_bot: false },
      message: { message_id: updateId, chat: { id: chatId, type: options.chatType ?? "private" } },
      data,
    },
  };
}

function apiResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function waitForAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const abort = () => {
      signal?.removeEventListener("abort", abort);
      reject(new Error("Mock request aborted."));
    };
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener("abort", abort, { once: true });
    }
  });
}

function mockTelegramApi(
  updates: unknown[],
  options: { failFirstPoll?: boolean; failFirstSend?: boolean; blockAfterUpdates?: boolean } = {},
) {
  let pollCount = 0;
  let sendCount = 0;
  const sentMessages: Array<Record<string, unknown>> = [];
  const answeredCallbacks: Array<Record<string, unknown>> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/getUpdates")) {
      pollCount += 1;
      if (options.failFirstPoll && pollCount === 1) {
        return apiResponse({ ok: false, description: "mocked failure" }, 503);
      }
      const updatePoll = options.failFirstPoll ? 2 : 1;
      if (pollCount === updatePoll) return apiResponse({ ok: true, result: updates });
      if (options.blockAfterUpdates) return waitForAbort(init?.signal);
      return apiResponse({ ok: true, result: [] });
    }
    if (path.endsWith("/answerCallbackQuery")) {
      answeredCallbacks.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return apiResponse({ ok: true, result: true });
    }
    sendCount += 1;
    sentMessages.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (options.failFirstSend && sendCount === 1) {
      return apiResponse({ ok: false, description: "mocked failure" }, 503);
    }
    return apiResponse({ ok: true, result: { message_id: 1 } });
  };
  return {
    fetcher,
    sentMessages,
    answeredCallbacks,
    pollCount: () => pollCount,
  };
}

async function stopBot(bot: TelegramBot, runPromise: Promise<void>): Promise<void> {
  await bot.stop();
  await runPromise;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("Telegram bot private account linking", () => {
  it.each([
    ["3", "3000000"],
    ["0.5", "500000"],
    ["0.000001", "1"],
    ["1.234567", "1234567"],
  ])("converts %s QOR to %s uqor exactly", (amount, expectedBaseUnits) => {
    expect(parseQorAmountToUqor(amount)).toBe(expectedBaseUnits);
  });

  it.each([
    "0",
    "0.000000",
    "-1",
    "-0.5",
    "+3",
    "abc",
    "1e3",
    "1,000",
    ".5",
    "3.",
    "1.0000001",
    "03",
    " 3",
    "3 ",
  ])("rejects invalid QOR command amount %j", (amount) => {
    expect(parseQorAmountToUqor(amount)).toBeUndefined();
  });

  it("persists wallet addresses by Telegram user ID across store restarts", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-wallet-"));
    const filename = join(directory, "qdefai.sqlite");
    let store = setupStore(filename);
    try {
      store.setTelegramWalletAddress("345678876", WALLET_ADDRESS, NOW);
      store.setTelegramWalletAddress("345678875", SECOND_WALLET_ADDRESS, NOW);
      expect(store.getTelegramWalletAddress("345678876")).toBe(WALLET_ADDRESS);
      expect(store.getTelegramWalletAddress("345678875")).toBe(SECOND_WALLET_ADDRESS);

      store.close();
      stores.splice(stores.indexOf(store), 1);
      store = setupStore(filename);
      expect(store.getTelegramWalletAddress("345678876")).toBe(WALLET_ADDRESS);
      expect(store.getTelegramWalletAddress("345678875")).toBe(SECOND_WALLET_ADDRESS);
    } finally {
      const storeIndex = stores.indexOf(store);
      if (storeIndex >= 0) {
        store.close();
        stores.splice(storeIndex, 1);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("welcomes an unlinked user and explains how to link an account", async () => {
    const store = setupStore();
    const telegramUserId = 345678899;
    const telegram = mockTelegramApi([makeUpdate(1000, telegramUserId, "/start")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    const text = String(telegram.sentMessages[0].text);
    expect(text).toContain("Welcome to QDefAI");
    expect(text).toContain("QoreChain service-payment application");
    expect(text).toContain("Send /link to securely pair this Telegram account");
    expect(text).toContain("/services");
    expect(text).toContain("Telegram account: Not linked to QDefAI.");
    expect(text).toContain("/wallet");
    const keyboard = telegram.sentMessages[0].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(keyboard.inline_keyboard.flat().map((button) => button.text)).toEqual([
      "1. My Wallet",
      "2. Airtime & Data",
      "3. Electricity",
      "4. Send QOR",
      "5. Swap",
      "6. Quests & Games",
      "7. AI Agents",
      "8. Transactions",
      "Link wallet",
      "Help",
      "Settings",
      "Unlink wallet",
    ]);
  });

  it("/help lists supported commands and linking instructions", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([makeUpdate(1013, 345678898, "/help")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    const text = String(telegram.sentMessages[0].text);
    expect(text).toContain("/start");
    expect(text).toContain("/help");
    expect(text).toContain("/services");
    expect(text).toContain("/link <challenge>");
    expect(text).toContain("authorize your QoreX wallet");
  });

  it("/services lists PaymentService catalog entries for a linked user", async () => {
    const store = setupStore();
    const telegramUserId = 345678897;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const paymentService = makePaymentService(store);
    const listServices = vi.spyOn(paymentService, "listServices");
    const telegram = mockTelegramApi([makeUpdate(1014, telegramUserId, "/services")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(
      store,
      {
        fetcher: telegram.fetcher,
        sleep: async () => undefined,
      },
      paymentService,
    );
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(listServices).toHaveBeenCalledOnce();
    expect(telegram.sentMessages[0].text).toBe(
      "Available services:\n- Airtime\n- Electricity\n- Mobile data",
    );
    expect(telegram.sentMessages[0].text).not.toContain("10000");
  });

  it("/services prompts an unlinked user without reading the catalog", async () => {
    const store = setupStore();
    const telegramUserId = 345678896;
    const paymentService = makePaymentService(store);
    const listServices = vi.spyOn(paymentService, "listServices");
    const telegram = mockTelegramApi([makeUpdate(1015, telegramUserId, "/services")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(
      store,
      {
        fetcher: telegram.fetcher,
        sleep: async () => undefined,
      },
      paymentService,
    );
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(listServices).not.toHaveBeenCalled();
    expect(telegram.sentMessages[0].text).toContain("Link your QDefAI account");
    expect(telegram.sentMessages[0].text).toContain("Send /link here");
    expect(telegram.sentMessages[0].text).not.toContain("Airtime");
  });

  it("/orders lists only a linked account's orders", async () => {
    const store = setupStore();
    const telegramUserId = 345678894;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const paymentService = makePaymentService(store);
    paymentService.createOrder(webUser.userId, "airtime");
    const listOrders = vi.spyOn(paymentService, "listOrders");
    const telegram = mockTelegramApi([makeUpdate(1017, telegramUserId, "/orders")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(listOrders).toHaveBeenCalledOnce();
    expect(listOrders).toHaveBeenCalledWith(webUser.userId);
    expect(telegram.sentMessages[0].text).toContain("Airtime");
    expect(telegram.sentMessages[0].text).toContain("pending_payment");
  });

  it("/orders prompts an unlinked user without reading account orders", async () => {
    const store = setupStore();
    const paymentService = makePaymentService(store);
    const listOrders = vi.spyOn(paymentService, "listOrders");
    const telegram = mockTelegramApi([makeUpdate(1018, 345678893, "/orders")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(listOrders).not.toHaveBeenCalled();
    expect(telegram.sentMessages[0].text).toContain("Link your QDefAI account");
  });

  it("/order_status returns an owned order and rejects another user's order", async () => {
    const store = setupStore();
    const ownerTelegramId = 345678892;
    const otherTelegramId = 345678891;
    const owner = store.createWebSession(NOW);
    const other = store.createWebSession(NOW + 1);
    const ownerChallenge = makeChallenge(store, owner.userId);
    const otherChallenge = makeChallenge(store, other.userId, NOW + 2);
    store.consumeTelegramLinkChallenge(ownerChallenge.challengeHash, String(ownerTelegramId), NOW + 3);
    store.consumeTelegramLinkChallenge(otherChallenge.challengeHash, String(otherTelegramId), NOW + 4);
    const paymentService = makePaymentService(store);
    const ownerOrder = paymentService.createOrder(owner.userId, "electricity");
    const telegram = mockTelegramApi([
      makeUpdate(1019, ownerTelegramId, `/order_status ${ownerOrder.id}`),
      makeUpdate(1020, otherTelegramId, `/order_status ${ownerOrder.id}`),
    ], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain(`Order: ${ownerOrder.id}`);
    expect(telegram.sentMessages[0].text).toContain("Service: Electricity");
    expect(telegram.sentMessages[0].text).toContain("Status: pending_payment");
    expect(telegram.sentMessages[1].text).toContain("does not belong to your linked QDefAI account");
  });

  it("rejects malformed order_status input without querying PaymentService", async () => {
    const store = setupStore();
    const telegramUserId = 345678890;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const paymentService = makePaymentService(store);
    const getOrder = vi.spyOn(paymentService, "getOrder");
    const telegram = mockTelegramApi([
      makeUpdate(1021, telegramUserId, "/order_status not-a-uuid"),
    ], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(getOrder).not.toHaveBeenCalled();
    expect(telegram.sentMessages[0].text).toContain("/order_status <order-id>");
  });

  it("deduplicates repeated /orders update IDs", async () => {
    const store = setupStore();
    const telegramUserId = 345678889;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const paymentService = makePaymentService(store);
    paymentService.createOrder(webUser.userId, "mobile-data");
    const listOrders = vi.spyOn(paymentService, "listOrders");
    const update = makeUpdate(1022, telegramUserId, "/orders");
    const telegram = mockTelegramApi([update, update], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(listOrders).toHaveBeenCalledOnce();
    expect(telegram.sentMessages).toHaveLength(1);
  });

  it("creates a QOR-denominated recipient-bound checkout after checking sender balance", async () => {
    const store = setupStore();
    const senderTelegramId = 345678881;
    const recipientTelegramId = 345678882;
    await linkAndVerifyWallet(store, senderTelegramId, WALLET_ADDRESS);
    await linkAndVerifyWallet(store, recipientTelegramId, SECOND_WALLET_ADDRESS);
    registerTelegramUsername(store, 9000, recipientTelegramId, "recipient_qor");
    const balances = makeBalanceService({
      balancesByAddress: new Map([
        [WALLET_ADDRESS, [{ denom: "uqor", amount: "4000000" }]],
      ]),
    });
    const transferService = new TransferService(config, store, chain, () => NOW);
    const createIntent = vi.spyOn(transferService, "createIntent");
    const telegram = mockTelegramApi(
      [makeUpdate(9001, senderTelegramId, "/send_qor @recipient_qor 3", "private", "sender_qor")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
      transferService,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(createIntent).toHaveBeenCalledWith(
      String(senderTelegramId),
      "recipient_qor",
      "3000000",
    );
    expect(store.getTelegramAccountByUsername("SENDER_QOR")?.telegramUserId).toBe(
      String(senderTelegramId),
    );
    expect(telegram.sentMessages[0].text).toContain(SECOND_WALLET_ADDRESS);
    expect(telegram.sentMessages[0].text).toContain("Amount: 3 QOR");
    expect(telegram.sentMessages[0].text).toContain(
      "Demo reference rate — indicative only: 3 QOR ≈ 0.009492 USDT ≈ ₦14.238. No swap is executed.",
    );
    expect(telegram.sentMessages[0].reply_markup).toMatchObject({
      inline_keyboard: [[{ text: "Review transfer in QDefAI", url: expect.stringContaining("?transfer=") }]],
    });
    expect(balances.queriedAddresses).toContain(WALLET_ADDRESS);
  });

  it("confirms verified transfers to both users in human-readable QOR", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([]);
    const bot = makeBot(store, { fetcher: telegram.fetcher });

    expect(
      await bot.notifyTransferVerified({
        id: "transfer-id",
        senderUserId: "sender-user",
        senderTelegramId: "345678881",
        senderAddress: WALLET_ADDRESS,
        recipientUserId: "recipient-user",
        recipientTelegramId: "345678882",
        recipientUsername: "recipient_qor",
        recipientAddress: SECOND_WALLET_ADDRESS,
        amountBaseUnits: "3000000",
        denom: "uqor",
        chainId: DIANA_CHAIN_ID,
        memo: "qdefai-transfer-test",
        checkoutTokenHash: "token-hash",
        status: "verified",
        txHash: "verified-transaction-hash",
        createdAt: NOW,
        expiresAt: NOW + 60_000,
        confirmedAt: NOW,
        verifiedAt: NOW,
        failedAt: null,
      }),
    ).toBe(true);

    expect(telegram.sentMessages).toHaveLength(2);
    for (const message of telegram.sentMessages) {
      expect(message.text).toContain("Amount: 3 QOR");
      expect(message.text).not.toContain("uqor");
    }
  });

  it("does not create a transfer when the verified sender balance is insufficient", async () => {
    const store = setupStore();
    const senderTelegramId = 345678883;
    const recipientTelegramId = 345678884;
    await linkAndVerifyWallet(store, senderTelegramId, WALLET_ADDRESS);
    await linkAndVerifyWallet(store, recipientTelegramId, SECOND_WALLET_ADDRESS);
    registerTelegramUsername(store, 9010, recipientTelegramId, "recipient_qor");
    const balances = makeBalanceService({
      balancesByAddress: new Map([
        [WALLET_ADDRESS, [{ denom: "uqor", amount: "499" }]],
      ]),
    });
    const transferService = new TransferService(config, store, chain, () => NOW);
    const createIntent = vi.spyOn(transferService, "createIntent");
    const telegram = mockTelegramApi(
      [makeUpdate(9011, senderTelegramId, "/send_qor recipient_qor 500", "private", "sender_qor")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
      transferService,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("Insufficient available QOR balance.");
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("opens each menu action and safely rejects unsupported actions", async () => {
    const store = setupStore();
    const telegramUserId = 345678888;
    const actions = [
      ["my_wallet", "Link your Telegram identity"],
      ["refresh_balances", "Link your Telegram identity"],
      ["change_wallet_address", "QDefAI connects this Telegram identity"],
      ["airtime_data", "Airtime & Data purchases are placed in QDefAI and paid with QoreX on Diana."],
      ["electricity", "Electricity is coming soon."],
      ["send_qor", "Send QOR using a registered Telegram username."],
      ["swap", "Swap is coming soon."],
      ["quests_games", "Quests & Games are coming soon."],
      ["ai_agents", "AI Agents are coming soon."],
      ["transactions", "Transaction history is coming soon."],
      ["link_wallet", "QDefAI connects this Telegram identity"],
      ["help", "QDefAI Help"],
      ["settings", "No security or account settings can be changed"],
      ["unlink_wallet", "Unlinking is not available in Telegram yet."],
      ["invalid_action", "That menu action is unsupported."],
    ] as const;
    const telegram = mockTelegramApi(
      actions.map(([action], index) => makeCallback(1100 + index, telegramUserId, action)),
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(actions.length));
    } finally {
      await stopBot(bot, running);
    }

    actions.forEach(([, expectedText], index) => {
      expect(telegram.sentMessages[index].text).toContain(expectedText);
      if (index < 2) {
        expect(telegram.sentMessages[index].reply_markup).toMatchObject({
          inline_keyboard: [
            [
              { text: "Refresh Balances", callback_data: "refresh_balances" },
              { text: "Authorize Wallet on Web", callback_data: "change_wallet_address" },
            ],
            [{ text: "Main menu", callback_data: "main_menu" }],
          ],
        });
      } else if (index === 2 || index === 10) {
        expect(telegram.sentMessages[index].reply_markup).toMatchObject({
          inline_keyboard: [[{ text: "Connect QoreX Wallet", url: expect.stringContaining("telegramPair=") }]],
        });
      } else {
        expect(telegram.sentMessages[index].reply_markup).toEqual({
          inline_keyboard: [[{ text: "Main menu", callback_data: "main_menu" }]],
        });
      }
    });
    expect(telegram.sentMessages[5].text).toContain(
      "Format: /send_qor @username <amount-in-QOR>",
    );
    expect(telegram.sentMessages[5].text).toContain("Enter QOR");
    expect(telegram.sentMessages[5].text).toContain("not uqor");
    expect(telegram.answeredCallbacks).toHaveLength(actions.length);
  });

  it("prompts a linked user without a verified wallet to authorize it on QDefAI", async () => {
    const store = setupStore();
    const telegramUserId = 345678887;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const telegram = mockTelegramApi([
      makeUpdate(1113, telegramUserId, "/start"),
      makeUpdate(1114, telegramUserId, "/wallet"),
      makeCallback(1115, telegramUserId, "my_wallet"),
    ], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(3));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("Telegram account: Linked to QDefAI.");
    expect(telegram.sentMessages[1].text).toContain("No verified QoreX wallet is associated");
    expect(telegram.sentMessages[1].text).toContain(config.webOrigin);
    expect(telegram.sentMessages[2].text).toContain("No verified QoreX wallet is associated");
    expect(telegram.sentMessages[1].text).not.toContain(config.merchantAddress);
  });

  it("does not allow an unlinked user to submit an address or access another account's orders", async () => {
    const store = setupStore();
    const owner = store.createWebSession(NOW);
    const paymentService = makePaymentService(store);
    const privateOrder = paymentService.createOrder(owner.userId, "airtime");
    const listOrders = vi.spyOn(paymentService, "listOrders");
    const getOrder = vi.spyOn(paymentService, "getOrder");
    const telegram = mockTelegramApi(
      [
        makeUpdate(1120, 345678882, `/wallet ${WALLET_ADDRESS}`),
        makeCallback(1121, 345678882, "my_wallet"),
      ],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    }, paymentService);
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(listOrders).not.toHaveBeenCalled();
    expect(getOrder).not.toHaveBeenCalled();
    expect(store.getTelegramWalletAddress("345678882")).toBeUndefined();
    expect(telegram.sentMessages[0].text).toContain("Manual wallet addresses are no longer accepted");
    expect(telegram.sentMessages[1].text).toContain("Link your Telegram identity");
    expect(telegram.sentMessages.every((message) => !String(message.text).includes(privateOrder.id))).toBe(true);
  });

  it("rejects manual wallet address submissions", async () => {
    const store = setupStore();
    const telegramUserId = 345678881;
    const balances = makeBalanceService();
    const telegram = mockTelegramApi(
      [
        makeUpdate(1121, telegramUserId, `/wallet ${WALLET_ADDRESS}`),
        makeUpdate(1122, telegramUserId, "/wallet qor1invalid"),
      ],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(store.getTelegramWalletAddress(String(telegramUserId))).toBeUndefined();
    expect(telegram.sentMessages[0].text).toContain("Manual wallet addresses are no longer accepted");
    expect(telegram.sentMessages[1].text).toContain("Manual wallet addresses are no longer accepted");
    expect(balances.queriedAddresses).toEqual([]);
  });

  it("shows all four balances, refreshes from the current web wallet, and isolates Telegram users", async () => {
    const store = setupStore();
    const firstTelegramUserId = 345678880;
    const secondTelegramUserId = 345678879;
    const replacementAddress = toBech32("qor", new Uint8Array(20).fill(0x55));
    const first = await linkAndVerifyWallet(store, firstTelegramUserId, WALLET_ADDRESS);
    await linkAndVerifyWallet(store, secondTelegramUserId, SECOND_WALLET_ADDRESS);
    const supportedCoins: BankCoin[] = DIANA_ASSETS.map((asset, index) => ({
      denom: asset.denom,
      amount: ["1234567", "0", "1", "1234"][index] ?? "0",
    }));
    const balances = makeBalanceService({
      balancesByAddress: new Map([
        [WALLET_ADDRESS, supportedCoins],
        [replacementAddress, [{ denom: "uqor", amount: "0" }]],
      ]),
    });
    const telegram = mockTelegramApi(
      [
        makeUpdate(1130, firstTelegramUserId, "/wallet"),
        makeUpdate(1131, secondTelegramUserId, "/wallet"),
        makeCallback(1132, firstTelegramUserId, "my_wallet"),
        makeCallback(1133, firstTelegramUserId, "refresh_balances"),
        makeCallback(1134, firstTelegramUserId, "change_wallet_address"),
      ],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(5));
    } finally {
      await stopBot(bot, running);
    }

    expect(store.getWalletAssociation(first.webUser.userId)?.address).toBe(WALLET_ADDRESS);
    expect(balances.queriedAddresses).toEqual([
      WALLET_ADDRESS,
      SECOND_WALLET_ADDRESS,
      WALLET_ADDRESS,
      WALLET_ADDRESS,
    ]);
    for (const index of [0, 2, 3]) {
      expect(telegram.sentMessages[index].text).toContain("1.234567 QOR");
      expect(telegram.sentMessages[index].text).toContain("0 fUSD");
      expect(telegram.sentMessages[index].text).toContain("0.000000000000000001 fETH");
      expect(telegram.sentMessages[index].text).toContain("0.00001234 fBTC");
      expect(telegram.sentMessages[index].text).toContain("Last fetched:");
      expect(telegram.sentMessages[index].text).toContain(`Address: ${WALLET_ADDRESS}`);
      expect(telegram.sentMessages[index].text).not.toContain("...");
      expect(telegram.sentMessages[index].reply_markup).toMatchObject({
        inline_keyboard: expect.arrayContaining([
          expect.arrayContaining([
            { text: "Copy wallet address", copy_text: { text: WALLET_ADDRESS } },
          ]),
        ]),
      });
    }
    expect(telegram.sentMessages[1].text).toContain(`Address: ${SECOND_WALLET_ADDRESS}`);
    expect(telegram.sentMessages[1].reply_markup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([
          { text: "Copy wallet address", copy_text: { text: SECOND_WALLET_ADDRESS } },
        ]),
      ]),
    });
    expect(telegram.sentMessages[1].text).not.toContain(WALLET_ADDRESS);
    expect(telegram.sentMessages[4].text).toContain("Authorize or change your QoreX wallet");
    expect(telegram.sentMessages[4].text).toContain(config.webOrigin);
    expect(telegram.sentMessages.every((message) => !String(message.text).includes("private key"))).toBe(true);

    const replacementChallenge = first.associationService.createChallenge(
      first.webUser.userId,
      replacementAddress,
    );
    await first.associationService.completeChallenge(
      first.webUser.userId,
      replacementChallenge.challengeId,
      ASSOCIATION_SIGNATURE,
    );
    const refreshed = mockTelegramApi(
      [
        makeCallback(1135, firstTelegramUserId, "refresh_balances"),
        makeUpdate(1136, secondTelegramUserId, "/wallet"),
      ],
      { blockAfterUpdates: true },
    );
    const refreshedBot = makeBot(store, {
      fetcher: refreshed.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
    });
    const refreshedRun = refreshedBot.start();
    try {
      await vi.waitFor(() => expect(refreshed.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(refreshedBot, refreshedRun);
    }

    expect(store.getWalletAssociation(first.webUser.userId)?.address).toBe(replacementAddress);
    expect(balances.queriedAddresses.slice(4)).toEqual([
      replacementAddress,
      SECOND_WALLET_ADDRESS,
    ]);
    expect(refreshed.sentMessages[0].text).toContain(`Address: ${replacementAddress}`);
    expect(refreshed.sentMessages[0].reply_markup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([
          { text: "Copy wallet address", copy_text: { text: replacementAddress } },
        ]),
      ]),
    });
    expect(refreshed.sentMessages[1].text).toContain(`Address: ${SECOND_WALLET_ADDRESS}`);
  });

  it("reports a Diana network identity mismatch without querying an address", async () => {
    const store = setupStore();
    const telegramUserId = 345678877;
    await linkAndVerifyWallet(store, telegramUserId, WALLET_ADDRESS);
    const balances = makeBalanceService({ network: "qorechain-mainnet" });
    const telegram = mockTelegramApi(
      [makeCallback(1141, telegramUserId, "my_wallet")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain(
      "Diana network identity could not be verified.",
    );
    expect(balances.queriedAddresses).toEqual([]);
  });

  it("reports sanitized balance API errors", async () => {
    const store = setupStore();
    const telegramUserId = 345678878;
    await linkAndVerifyWallet(store, telegramUserId, WALLET_ADDRESS);
    const balances = makeBalanceService({
      balanceError: new ChainGatewayError("secret upstream URL and token"),
    });
    const telegram = mockTelegramApi(
      [makeCallback(1140, telegramUserId, "my_wallet")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      balanceService: balances.service,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain(
      "Diana balances could not be retrieved completely.",
    );
    expect(telegram.sentMessages[0].text).not.toContain("secret upstream");
    expect(telegram.sentMessages[0].text).not.toContain("https://");
    expect(balances.queriedAddresses).toEqual([WALLET_ADDRESS]);
  });

  it("returns to the main menu from a section", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([
      makeCallback(1115, 345678886, "electricity"),
      makeCallback(1116, 345678886, "main_menu"),
    ], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("Electricity is coming soon.");
    expect(telegram.sentMessages[1].text).toContain("Welcome to QDefAI");
    const keyboard = telegram.sentMessages[1].reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(keyboard.inline_keyboard.flat()).toHaveLength(12);
  });

  it("does not process callback queries outside the user's private chat", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([
      makeCallback(1117, 345678885, "my_wallet", { chatType: "group", chatId: -1001 }),
      makeCallback(1118, 345678885, "my_wallet", { fromId: 345678884 }),
    ], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.pollCount()).toBeGreaterThanOrEqual(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages).toHaveLength(0);
    expect(telegram.answeredCallbacks).toHaveLength(0);
    expect(store.getPendingTelegramUpdates()).toHaveLength(0);
  });

  it("deduplicates repeated callback update IDs and cached responses", async () => {
    const store = setupStore();
    const telegramUserId = 345678883;
    const update = makeCallback(1119, telegramUserId, "airtime_data");
    const telegram = mockTelegramApi([update, update], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text)
      .toContain("Airtime & Data purchases are placed in QDefAI and paid with QoreX on Diana.");
    expect(telegram.sentMessages).toHaveLength(1);
    expect(telegram.answeredCallbacks).toHaveLength(1);
  });

  it("shows network status in Settings and reuses the cached reply for duplicate updates", async () => {
    const store = setupStore();
    const telegramUserId = 345678882;
    const update = makeCallback(1120, telegramUserId, "settings");
    const telegram = mockTelegramApi([update, update], { blockAfterUpdates: true });
    const getNetworkStatus = vi.fn().mockResolvedValue({
      configuredNetwork: "Diana testnet",
      configuredChainId: "qorechain-diana",
      connectivity: "connected",
      verifiedChainId: "qorechain-diana",
      latestBlockHeight: "12345",
      latestBlockTime: "2026-12-01T10:20:30Z",
      lastSuccessfulCheckAt: NOW,
      message: null,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
      getNetworkStatus,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("Network: Diana testnet");
    expect(telegram.sentMessages[0].text).toContain("Connectivity: connected");
    expect(telegram.sentMessages[0].text).toContain("Latest block: 12345");
    expect(getNetworkStatus).toHaveBeenCalledOnce();
    expect(telegram.sentMessages).toHaveLength(1);
  });

  it("shows help for unknown private commands", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([makeUpdate(1016, 345678895, "/pay")], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("QDefAI commands:");
    expect(telegram.sentMessages[0].text).toContain("/services");
    expect(telegram.sentMessages[0].text).toContain("/send_qor @username <amount-in-QOR>");
    expect(telegram.sentMessages[0].text).toContain("Enter QOR");
    expect(telegram.sentMessages[0].text).toContain("not uqor");
    expect(telegram.sentMessages[0].text).not.toContain("/pay -");
  });

  it("links a web user from a private /link command", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const telegramUserId = 345678901;
    const telegram = mockTelegramApi([makeUpdate(1001, telegramUserId, `/link ${challenge.challenge}`)], {
      blockAfterUpdates: true,
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => {
        expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
        expect(telegram.sentMessages).toHaveLength(1);
      });
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0]).toMatchObject({
      chat_id: String(telegramUserId),
      text: "Your Telegram account is linked. Return to QDefAI to continue.",
    });
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
  });

  it("creates a short-lived Telegram-first pairing link without linking before web approval", async () => {
    const store = setupStore();
    const telegramUserId = 345678899;
    const telegram = mockTelegramApi(
      [makeUpdate(1000, telegramUserId, "/link")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    const text = String(telegram.sentMessages[0].text);
    const urlMatch = /https:\/\/qdefai\.example\/\?telegramPair=([A-Za-z0-9_-]+)/.exec(text);
    expect(text).toContain("explicitly approve");
    expect(urlMatch).not.toBeNull();
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBeUndefined();
    const pairing = makeWalletAssociationService(store).inspectTelegramPairing(urlMatch![1]);
    expect(pairing.telegramUserId).toBe(String(telegramUserId));
    expect(telegram.sentMessages[0].reply_markup).toMatchObject({
      inline_keyboard: [[{ text: "Connect QoreX Wallet", url: urlMatch![0] }]],
    });
  });

  it("reports an already-linked Telegram identity instead of creating another pairing", async () => {
    const store = setupStore();
    const telegramUserId = 345678898;
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.consumeTelegramLinkChallenge(challenge.challengeHash, String(telegramUserId), NOW + 1);
    const telegram = mockTelegramApi(
      [makeUpdate(1000, telegramUserId, "/link")],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const running = bot.start();

    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toContain("already linked to QDefAI");
    expect(telegram.sentMessages[0].text).not.toContain("one-time link");
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
  });

  it.each(["invalid", "expired", "replayed"] as const)(
    "rejects an %s challenge without linking an account",
    async (challengeKind) => {
      const store = setupStore();
      const webUser = store.createWebSession(NOW);
      let challenge = randomBytes(32).toString("base64url");
      if (challengeKind === "expired") {
        challenge = makeChallenge(store, webUser.userId, NOW - 10 * 60 * 1000).challenge;
      } else if (challengeKind === "replayed") {
        const consumed = makeChallenge(store, webUser.userId);
        store.consumeTelegramLinkChallenge(consumed.challengeHash, "555000111", NOW + 1);
        challenge = consumed.challenge;
      }
      const telegramUserId = 555000222;
      const telegram = mockTelegramApi([makeUpdate(1002, telegramUserId, `/link ${challenge}`)], {
        blockAfterUpdates: true,
      });
      const bot = makeBot(store, {
        fetcher: telegram.fetcher,
        now: () => NOW + 1,
        sleep: async () => undefined,
      });

      const running = bot.start();
      try {
        await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
      } finally {
        await stopBot(bot, running);
      }

      expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBeUndefined();
      expect(telegram.sentMessages[0].text).toBe(
        "That link challenge is invalid, expired, or already used. Generate a new one in QDefAI.",
      );
    },
  );

  it("deduplicates repeated update IDs and does not repeat the link effect or response", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const telegramUserId = 345678902;
    const update = makeUpdate(1003, telegramUserId, `/link ${challenge.challenge}`);
    const telegram = mockTelegramApi([update, update], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
    expect(telegram.sentMessages).toHaveLength(1);
  });

  it("does not consume a challenge when the Telegram identity is already linked", async () => {
    const store = setupStore();
    const firstUser = store.createWebSession(NOW);
    const secondUser = store.createWebSession(NOW + 1);
    const firstChallenge = makeChallenge(store, firstUser.userId);
    store.consumeTelegramLinkChallenge(firstChallenge.challengeHash, "345678903", NOW + 2);
    const secondChallenge = makeChallenge(store, secondUser.userId, NOW + 3);
    const telegram = mockTelegramApi(
      [
        makeUpdate(1004, 345678903, `/link ${secondChallenge.challenge}`),
        makeUpdate(1005, 345678904, `/link ${secondChallenge.challenge}`),
      ],
      { blockAfterUpdates: true },
    );
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 4,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.sentMessages[0].text).toBe(
      "This Telegram account or QDefAI account is already linked.",
    );
    expect(store.getUserIdByTelegramSubject("345678903")).toBe(firstUser.userId);
    expect(store.getUserIdByTelegramSubject("345678904")).toBe(secondUser.userId);
  });

  it("ignores group linking commands and malformed Telegram senders", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const groupUpdate = makeUpdate(1006, 345678905, `/link ${challenge.challenge}`, "group");
    const malformedUpdate = {
      update_id: 1007,
      message: {
        from: { id: "345678906", is_bot: false },
        chat: { id: 345678906, type: "private" },
        text: `/link ${challenge.challenge}`,
      },
    };
    const telegram = mockTelegramApi([groupUpdate, malformedUpdate], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => expect(telegram.pollCount()).toBeGreaterThanOrEqual(2));
    } finally {
      await stopBot(bot, running);
    }

    expect(store.getUserIdByTelegramSubject("345678905")).toBeUndefined();
    expect(store.getUserIdByTelegramSubject("345678906")).toBeUndefined();
    expect(telegram.sentMessages).toHaveLength(0);
  });

  it("retries Telegram API failures without losing the update", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const telegramUserId = 345678907;
    const telegram = mockTelegramApi([makeUpdate(1008, telegramUserId, `/link ${challenge.challenge}`)], {
      failFirstPoll: true,
      blockAfterUpdates: true,
    });
    const failures: string[] = [];
    const delays: number[] = [];
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      onError: (kind) => failures.push(kind),
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => expect(telegram.sentMessages).toHaveLength(1));
    } finally {
      await stopBot(bot, running);
    }

    expect(telegram.pollCount()).toBeGreaterThanOrEqual(2);
    expect(failures).toContain("api");
    expect(delays).toContain(1_000);
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
  });

  it.each([
    {
      status: 401,
      errorCode: 401,
      description: "Unauthorized",
    },
    {
      status: 409,
      errorCode: 409,
      description: "Conflict: can't use getUpdates while webhook is active",
    },
    {
      status: 409,
      errorCode: 409,
      description: "Conflict: terminated by other getUpdates request",
    },
  ])(
    "exposes Telegram HTTP/API details and retries one polling loop after $status",
    async ({ status, errorCode, description }) => {
      const store = setupStore();
      const failures: Array<{ kind: string; details: TelegramBotErrorDetails }> = [];
      const delays: number[] = [];
      let requestCount = 0;
      let bot: TelegramBot;
      const fetcher: typeof fetch = async () => {
        requestCount += 1;
        return apiResponse(
          { ok: false, error_code: errorCode, description },
          status,
        );
      };
      bot = new TelegramBot("123456:test-token-for-redaction", store, makePaymentService(store), {
        fetcher,
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
        onError: (kind, details) => {
          failures.push({ kind, details });
          if (failures.length === 2) void bot.stop();
        },
      });

      await bot.start();

      expect(requestCount).toBe(2);
      expect(delays).toEqual([1_000, 2_000]);
      expect(failures).toHaveLength(2);
      expect(failures[0]).toMatchObject({
        kind: "api",
        details: {
          method: "getUpdates",
          httpStatus: status,
          telegramErrorCode: errorCode,
          description,
        },
      });
    },
  );

  it("redacts the bot token from logged network failures and preserves the transport code", async () => {
    const store = setupStore();
    const token = "123456:secret-test-token";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let bot: TelegramBot;
    const fetcher: typeof fetch = async () => {
      const failure = new TypeError(
        `fetch failed for https://api.telegram.org/bot${token}/getUpdates`,
        { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) },
      );
      throw failure;
    };
    bot = new TelegramBot(token, store, makePaymentService(store), {
      fetcher,
      sleep: async () => {
        void bot.stop();
      },
    });

    await bot.start();

    expect(consoleError).toHaveBeenCalledOnce();
    const loggedDetails = JSON.stringify(consoleError.mock.calls[0][1]);
    expect(loggedDetails).not.toContain(token);
    expect(loggedDetails).toContain("[REDACTED_BOT_TOKEN]");
    expect(loggedDetails).toContain("ECONNREFUSED");
    consoleError.mockRestore();
  });

  it("times out stalled API requests and retries with backoff", async () => {
    const store = setupStore();
    const failures: string[] = [];
    const delays: number[] = [];
    let requestCount = 0;
    let bot: TelegramBot;
    const fetcher: typeof fetch = async (_input, init) => {
      requestCount += 1;
      return waitForAbort(init?.signal);
    };
    bot = makeBot(store, {
      fetcher,
      requestTimeoutMs: 10,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      onError: (kind) => {
        failures.push(kind);
        if (failures.filter((failure) => failure === "timeout").length === 2) {
          void bot.stop();
        }
      },
    });

    await bot.start();

    expect(requestCount).toBe(2);
    expect(failures).toEqual(["timeout", "timeout"]);
    expect(delays).toEqual([1_000, 2_000]);
  });

  it("clears acknowledged offsets after an empty poll response", async () => {
    const store = setupStore();
    const pollBodies: Array<Record<string, unknown>> = [];
    const fetcher: typeof fetch = async (input, init) => {
      if (!new URL(String(input)).pathname.endsWith("/getUpdates")) {
        return apiResponse({ ok: true, result: { message_id: 1 } });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      pollBodies.push(body);
      if (pollBodies.length === 1) {
        return apiResponse({ ok: true, result: [makeUpdate(1011, 345678910, "/link", "group")] });
      }
      if (pollBodies.length === 2) return apiResponse({ ok: true, result: [] });
      return waitForAbort(init?.signal);
    };
    const bot = makeBot(store, {
      fetcher,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => expect(pollBodies).toHaveLength(3));
    } finally {
      await stopBot(bot, running);
    }

    expect(pollBodies[1].offset).toBe(1012);
    expect(pollBodies[2]).not.toHaveProperty("offset");
  });

  it("retries failed response delivery from the durable processed update", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const telegramUserId = 345678909;
    const telegram = mockTelegramApi([makeUpdate(1010, telegramUserId, `/link ${challenge.challenge}`)], {
      failFirstSend: true,
      blockAfterUpdates: true,
    });
    const failures: string[] = [];
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
      onError: (kind) => failures.push(kind),
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => {
        expect(telegram.sentMessages).toHaveLength(2);
        expect(store.getPendingTelegramUpdates()).toHaveLength(0);
      });
    } finally {
      await stopBot(bot, running);
    }

    expect(failures).toContain("delivery");
    expect(telegram.sentMessages[0]).toEqual(telegram.sentMessages[1]);
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
  });

  it("keeps the link effect committed and retries a cached reply if delivery marking fails", async () => {
    const store = setupStore();
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    const telegramUserId = 345678911;
    const telegram = mockTelegramApi([makeUpdate(1012, telegramUserId, `/link ${challenge.challenge}`)], {
      blockAfterUpdates: true,
    });
    const markSpy = vi.spyOn(store, "markTelegramUpdateDelivered").mockImplementationOnce(() => {
      throw new Error("simulated delivery-state write failure");
    });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
    });

    const running = bot.start();
    try {
      await vi.waitFor(() => {
        expect(telegram.sentMessages).toHaveLength(2);
        expect(store.getPendingTelegramUpdates()).toHaveLength(0);
      });
    } finally {
      await stopBot(bot, running);
    }

    expect(markSpy).toHaveBeenCalledTimes(2);
    expect(telegram.sentMessages[0]).toEqual(telegram.sentMessages[1]);
    expect(store.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
  });

  it("recovers a persisted pending link update after restarting the bot", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-bot-recovery-"));
    const filename = join(directory, "qdefai.sqlite");
    const store = setupStore(filename);
    const webUser = store.createWebSession(NOW);
    const challenge = makeChallenge(store, webUser.userId);
    store.persistTelegramUpdate(
      1009,
      { telegramUserId: "345678908", command: "link", challenge: challenge.challenge },
      NOW,
    );
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopenedStore = setupStore(filename);
    const telegram = mockTelegramApi([], { blockAfterUpdates: true });
    const bot = makeBot(reopenedStore, {
      fetcher: telegram.fetcher,
      now: () => NOW + 1,
      sleep: async () => undefined,
    });
    const running = bot.start();
    try {
      await vi.waitFor(() => {
        expect(reopenedStore.getUserIdByTelegramSubject("345678908")).toBe(webUser.userId);
        expect(telegram.sentMessages).toHaveLength(1);
      });
    } finally {
      await stopBot(bot, running);
      reopenedStore.close();
      stores.splice(stores.indexOf(reopenedStore), 1);
      rmSync(filename);
      rmdirSync(directory);
    }

    expect(telegram.sentMessages[0].text).toBe("Your Telegram account is linked. Return to QDefAI to continue.");
  });

  it("re-fetches the remainder of a batch after restart during partial persistence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-partial-batch-"));
    const filename = join(directory, "qdefai.sqlite");
    let firstStore: PaymentStore | undefined;
    let reopenedStore: PaymentStore | undefined;
    let firstBot: TelegramBot | undefined;
    let secondBot: TelegramBot | undefined;
    let firstRun: Promise<void> | undefined;
    let secondRun: Promise<void> | undefined;

    try {
      firstStore = setupStore(filename);
      const firstUser = firstStore.createWebSession(NOW);
      const secondUser = firstStore.createWebSession(NOW + 1);
      const firstChallenge = makeChallenge(firstStore, firstUser.userId);
      const secondChallenge = makeChallenge(firstStore, secondUser.userId, NOW + 2);
      const batch = [
        makeUpdate(2001, 456789011, `/link ${firstChallenge.challenge}`),
        makeUpdate(2002, 456789012, `/link ${secondChallenge.challenge}`),
      ];
      let returnedBatch = false;
      const firstFetcher: typeof fetch = async (input, init) => {
        if (!new URL(String(input)).pathname.endsWith("/getUpdates")) {
          return apiResponse({ ok: true, result: { message_id: 1 } });
        }
        if (!returnedBatch) {
          returnedBatch = true;
          return apiResponse({ ok: true, result: batch });
        }
        return waitForAbort(init?.signal);
      };
      firstBot = makeBot(firstStore, {
        fetcher: firstFetcher,
        now: () => NOW + 3,
        sleep: async () => undefined,
        onError: () => undefined,
      });

      const persist = firstStore.persistTelegramUpdate.bind(firstStore);
      let simulateCrash = true;
      vi.spyOn(firstStore, "persistTelegramUpdate").mockImplementation((updateId, payload, receivedAt) => {
        if (updateId === 2002 && simulateCrash) {
          simulateCrash = false;
          void firstBot?.stop();
          throw new Error("simulated process interruption after the first row persisted");
        }
        return persist(updateId, payload, receivedAt);
      });

      firstRun = firstBot.start();
      await firstRun;
      expect(firstStore.getPendingTelegramUpdates().map((update) => update.updateId)).toEqual([2001]);

      firstStore.close();
      stores.splice(stores.indexOf(firstStore), 1);
      reopenedStore = setupStore(filename);
      const replay = mockTelegramApi(batch, { blockAfterUpdates: true });
      secondBot = makeBot(reopenedStore, {
        fetcher: replay.fetcher,
        now: () => NOW + 3,
        sleep: async () => undefined,
      });
      secondRun = secondBot.start();

      await vi.waitFor(() => {
        expect(reopenedStore?.getUserIdByTelegramSubject("456789011")).toBe(firstUser.userId);
        expect(reopenedStore?.getUserIdByTelegramSubject("456789012")).toBe(secondUser.userId);
        expect(replay.sentMessages).toHaveLength(2);
      });
    } finally {
      if (firstBot && firstRun) await stopBot(firstBot, firstRun);
      if (secondBot && secondRun) await stopBot(secondBot, secondRun);
      for (const store of [firstStore, reopenedStore]) {
        if (store && stores.includes(store)) {
          store.close();
          stores.splice(stores.indexOf(store), 1);
        }
      }
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("does not reprocess a duplicate update delivered after process restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "qdefai-telegram-duplicate-restart-"));
    const filename = join(directory, "qdefai.sqlite");
    let store: PaymentStore | undefined;
    let reopenedStore: PaymentStore | undefined;
    let firstBot: TelegramBot | undefined;
    let secondBot: TelegramBot | undefined;
    let firstRun: Promise<void> | undefined;
    let secondRun: Promise<void> | undefined;

    try {
      store = setupStore(filename);
      const webUser = store.createWebSession(NOW);
      const challenge = makeChallenge(store, webUser.userId);
      const telegramUserId = 456789013;
      const update = makeUpdate(2003, telegramUserId, `/link ${challenge.challenge}`);
      const firstApi = mockTelegramApi([update], { blockAfterUpdates: true });
      firstBot = makeBot(store, {
        fetcher: firstApi.fetcher,
        now: () => NOW + 1,
        sleep: async () => undefined,
      });
      firstRun = firstBot.start();
      await vi.waitFor(() => {
        expect(store?.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
        expect(firstApi.sentMessages).toHaveLength(1);
      });
      await stopBot(firstBot, firstRun);
      store.close();
      stores.splice(stores.indexOf(store), 1);

      reopenedStore = setupStore(filename);
      const replayApi = mockTelegramApi([update], { blockAfterUpdates: true });
      secondBot = makeBot(reopenedStore, {
        fetcher: replayApi.fetcher,
        now: () => NOW + 2,
        sleep: async () => undefined,
      });
      secondRun = secondBot.start();
      await vi.waitFor(() => expect(replayApi.pollCount()).toBeGreaterThanOrEqual(2));

      expect(reopenedStore.getUserIdByTelegramSubject(String(telegramUserId))).toBe(webUser.userId);
      expect(replayApi.sentMessages).toHaveLength(0);
    } finally {
      if (firstBot && firstRun) await stopBot(firstBot, firstRun);
      if (secondBot && secondRun) await stopBot(secondBot, secondRun);
      for (const openedStore of [store, reopenedStore]) {
        if (openedStore && stores.includes(openedStore)) {
          openedStore.close();
          stores.splice(stores.indexOf(openedStore), 1);
        }
      }
      rmSync(filename);
      rmdirSync(directory);
    }
  });

  it("runs a single polling loop and stops promptly on graceful shutdown", async () => {
    const store = setupStore();
    const telegram = mockTelegramApi([], { blockAfterUpdates: true });
    const bot = makeBot(store, {
      fetcher: telegram.fetcher,
      sleep: async () => undefined,
    });
    const firstRun = bot.start();
    const secondRun = bot.start();

    await vi.waitFor(() => expect(telegram.pollCount()).toBeGreaterThanOrEqual(1));
    expect(secondRun).toBe(firstRun);
    await bot.stop();
    await expect(firstRun).resolves.toBeUndefined();
    expect(telegram.pollCount()).toBe(2);
  });
});
