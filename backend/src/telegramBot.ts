import {
  BalanceService,
  BalanceServiceError,
  type WalletBalanceResponse,
} from "./balanceService";
import { StoreConflictError } from "./errors";
import {
  PaymentStore,
  TelegramStoreError,
  type NewTelegramUpdatePayload,
  type TelegramMenuAction,
  type TelegramUpdatePayload,
  type TransferIntentRecord,
} from "./store";
import { TransferService, TransferServiceError } from "./transferService";
import type { NetworkStatus } from "./networkStatus";
import { PaymentService, PaymentServiceError } from "./service";
import { formatAssetAmount } from "../../shared/formatAssetAmount";
import {
  QOR_DEMO_RATE_LABEL,
  formatQorDemoQuote,
} from "../../shared/qorPricing";
import {
  WalletAssociationService,
  WalletAssociationServiceError,
} from "./walletAssociation";

const TELEGRAM_API_BASE_URL = "https://api.telegram.org";
const POLL_TIMEOUT_SECONDS = 25;
const POLL_LIMIT = 100;
const TELEGRAM_API_REQUEST_TIMEOUT_MS = 35_000;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

type InlineKeyboardButton =
  | { text: string; callback_data: TelegramMenuAction }
  | { text: string; url: string }
  | { text: string; copy_text: { text: string } };

type InlineKeyboardMarkup = {
  inline_keyboard: Array<Array<InlineKeyboardButton>>;
};

const MAIN_MENU_KEYBOARD: InlineKeyboardMarkup = {
  inline_keyboard: [
    [
      { text: "1. My Wallet", callback_data: "my_wallet" },
      { text: "2. Airtime & Data", callback_data: "airtime_data" },
    ],
    [
      { text: "3. Electricity", callback_data: "electricity" },
      { text: "4. Send QOR", callback_data: "send_qor" },
    ],
    [
      { text: "5. Swap", callback_data: "swap" },
      { text: "6. Quests & Games", callback_data: "quests_games" },
    ],
    [
      { text: "7. AI Agents", callback_data: "ai_agents" },
      { text: "8. Transactions", callback_data: "transactions" },
    ],
    [
      { text: "Link wallet", callback_data: "link_wallet" },
      { text: "Help", callback_data: "help" },
    ],
    [
      { text: "Settings", callback_data: "settings" },
      { text: "Unlink wallet", callback_data: "unlink_wallet" },
    ],
  ],
};

const MAIN_MENU_BUTTON: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "Main menu", callback_data: "main_menu" }]],
};

const WALLET_MENU_KEYBOARD: InlineKeyboardMarkup = {
  inline_keyboard: [
    [
      { text: "Refresh Balances", callback_data: "refresh_balances" },
      { text: "Authorize Wallet on Web", callback_data: "change_wallet_address" },
    ],
    [{ text: "Main menu", callback_data: "main_menu" }],
  ],
};

function walletMenuKeyboard(copyAddress?: string): InlineKeyboardMarkup {
  if (!copyAddress) return WALLET_MENU_KEYBOARD;
  return {
    inline_keyboard: [
      [{ text: "Copy wallet address", copy_text: { text: copyAddress } }],
      ...WALLET_MENU_KEYBOARD.inline_keyboard,
    ],
  };
}

const MENU_ACTIONS = new Set<TelegramMenuAction>([
  "main_menu",
  "my_wallet",
  "airtime_data",
  "electricity",
  "send_qor",
  "swap",
  "quests_games",
  "ai_agents",
  "transactions",
  "link_wallet",
  "help",
  "settings",
  "unlink_wallet",
  "refresh_balances",
  "change_wallet_address",
]);

type TelegramBotErrorKind = "api" | "timeout" | "inbox" | "delivery" | "invalid-update";

export interface TelegramBotErrorDetails {
  message: string;
  method?: string;
  httpStatus?: number;
  telegramErrorCode?: number;
  description?: string;
  retryAfterSeconds?: number;
  transportErrorCode?: string | number;
  transportErrorMessage?: string;
  stack?: string;
}

class TelegramRequestTimeoutError extends Error {}

class TelegramRequestCancelledError extends Error {}

class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly details: Omit<TelegramBotErrorDetails, "message">,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }
}

export interface TelegramBotOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  onError?: (kind: TelegramBotErrorKind, details: TelegramBotErrorDetails) => void;
  requestTimeoutMs?: number;
  getNetworkStatus?: () => Promise<NetworkStatus>;
  balanceService?: BalanceService;
  walletAssociationService?: WalletAssociationService;
  transferService?: TransferService;
}

interface TelegramWalletLookup {
  address: string | null;
  linked: boolean;
  response?: WalletBalanceResponse;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function telegramSubject(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return String(value);
}

function telegramUsername(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value)) {
    throw new Error("Telegram update has a malformed username.");
  }
  return value.toLowerCase();
}

function telegramCallbackAction(value: unknown): TelegramMenuAction {
  return typeof value === "string" && MENU_ACTIONS.has(value as TelegramMenuAction)
    ? (value as TelegramMenuAction)
    : "unsupported";
}

const UQOR_PER_QOR = 1_000_000n;
const QOR_AMOUNT_PATTERN = /^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/;

export function parseQorAmountToUqor(amount: string): string | undefined {
  const match = QOR_AMOUNT_PATTERN.exec(amount);
  if (!match) return undefined;

  const wholeQor = BigInt(match[1]!);
  const fractionalUqor = BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  const amountBaseUnits = wholeQor * UQOR_PER_QOR + fractionalUqor;
  return amountBaseUnits > 0n ? amountBaseUnits.toString() : undefined;
}

function parseUpdate(input: unknown): { updateId: number; payload?: NewTelegramUpdatePayload } {
  if (!isRecord(input)) {
    throw new Error("Telegram update has an invalid update ID.");
  }
  const updateId = input.update_id;
  if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) {
    throw new Error("Telegram update has an invalid update ID.");
  }
  if (updateId >= Number.MAX_SAFE_INTEGER) throw new Error("Telegram update ID cannot be safely acknowledged.");

  const callbackQuery = input.callback_query;
  if (isRecord(callbackQuery)) {
    const callbackFrom = callbackQuery.from;
    const userId = telegramSubject(isRecord(callbackFrom) ? callbackFrom.id : undefined);
    const message = callbackQuery.message;
    if (
      !userId ||
      !isRecord(callbackFrom) ||
      callbackFrom.is_bot !== false ||
      !isRecord(message) ||
      !isRecord(message.chat) ||
      message.chat.type !== "private" ||
      message.chat.id !== Number(userId) ||
      typeof callbackQuery.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(callbackQuery.id)
    ) {
      return { updateId };
    }
    return {
      updateId,
      payload: {
        telegramUserId: userId,
        telegramUsername: telegramUsername(callbackFrom.username),
        command: "callback",
        callbackQueryId: callbackQuery.id,
        action: telegramCallbackAction(callbackQuery.data),
      },
    };
  }

  const message = input.message;
  if (!isRecord(message) || !isRecord(message.from) || !isRecord(message.chat)) return { updateId };

  const userId = telegramSubject(message.from.id);
  const chatId = message.chat.id;
  if (
    !userId ||
    message.from.is_bot !== false ||
    typeof chatId !== "number" ||
    !Number.isSafeInteger(chatId) ||
    typeof message.chat.type !== "string"
  ) {
    return { updateId };
  }

  if (message.chat.type !== "private") return { updateId };
  if (chatId !== Number(userId)) return { updateId };

  const telegramUser = {
    telegramUserId: userId,
    telegramUsername: telegramUsername(message.from.username),
  };
  const text = typeof message.text === "string" ? message.text.trim() : "";
  const commandMatch = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i.exec(text);
  const command = commandMatch?.[1]?.toLowerCase();
  const argument = commandMatch?.[2];
  if (command === "link" && argument && /^[A-Za-z0-9_-]{43}$/.test(argument)) {
    return { updateId, payload: { ...telegramUser, command: "link", challenge: argument } };
  }
  if (command === "link" && argument === undefined) {
    return { updateId, payload: { ...telegramUser, command: "link_pairing" } };
  }
  if (command === "wallet" && argument === undefined) {
    return { updateId, payload: { ...telegramUser, command: "wallet" } };
  }
  if (command === "orders" && argument === undefined) {
    return { updateId, payload: { ...telegramUser, command: "orders" } };
  }
  if (command === "order_status" && argument && /^[0-9a-f-]{36}$/i.test(argument)) {
    return { updateId, payload: { ...telegramUser, command: "order_status", orderId: argument } };
  }
  if (command === "send_qor") {
    const transferMatch = /^@?([a-zA-Z][a-zA-Z0-9_]{4,31})\s+(\S+)$/.exec(argument ?? "");
    if (transferMatch) {
      const amountBaseUnits = parseQorAmountToUqor(transferMatch[2]!);
      if (amountBaseUnits) {
        return {
          updateId,
          payload: {
            ...telegramUser,
            command: "send_qor",
            recipientUsername: transferMatch[1]!,
            amountBaseUnits,
          },
        };
      }
    }
    return { updateId, payload: { ...telegramUser, command: "unknown" } };
  }
  if (command === "wallet") {
    const address = argument ?? "";
    if (address.length <= 128) {
      return { updateId, payload: { ...telegramUser, command: "wallet_address", address } };
    }
    return { updateId, payload: { telegramUserId: userId, command: "unknown" } };
  }
  if (
    (command === "start" || command === "help" || command === "services") &&
    argument === undefined
  ) {
    return { updateId, payload: { ...telegramUser, command } };
  }
  return { updateId, payload: { ...telegramUser, command: "unknown" } };
}

function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

function abortError(
  shutdownSignal: AbortSignal,
  timeoutSignal: AbortSignal,
): TelegramRequestCancelledError | TelegramRequestTimeoutError | undefined {
  if (shutdownSignal.aborted) return new TelegramRequestCancelledError("Telegram request cancelled by shutdown.");
  if (timeoutSignal.aborted) return new TelegramRequestTimeoutError("Telegram API request timed out.");
  return undefined;
}

function networkStatusText(status?: NetworkStatus): string {
  if (!status) return "Network status is unavailable because its service is not configured.";
  return [
    `Network: ${status.configuredNetwork}`,
    `Connectivity: ${status.connectivity}`,
    `Verified chain ID: ${status.verifiedChainId ?? "Unavailable"}`,
    `Latest block: ${status.latestBlockHeight ?? "Unavailable"}`,
    `Latest block time: ${status.latestBlockTime ?? "Unavailable"}`,
    `Last successful check: ${
      status.lastSuccessfulCheckAt === null
        ? "None recorded in this process"
        : new Date(status.lastSuccessfulCheckAt).toISOString()
    }`,
    ...(status.message ? [status.message] : []),
  ].join("\n");
}

export class TelegramBot {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly onError: (
    kind: TelegramBotErrorKind,
    details: TelegramBotErrorDetails,
  ) => void;
  private readonly requestTimeoutMs: number;
  private readonly getNetworkStatus?: () => Promise<NetworkStatus>;
  private readonly balanceService?: BalanceService;
  private readonly walletAssociationService?: WalletAssociationService;
  private readonly transferService?: TransferService;
  private controller: AbortController | undefined;
  private runPromise: Promise<void> | undefined;
  private nextOffset: number | undefined;

  constructor(
    private readonly token: string,
    private readonly store: PaymentStore,
    private readonly paymentService: PaymentService,
    options: TelegramBotOptions = {},
  ) {
    if (!token.trim()) throw new Error("Telegram bot token is required.");
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.getNetworkStatus = options.getNetworkStatus;
    this.balanceService = options.balanceService;
    this.walletAssociationService = options.walletAssociationService;
    this.transferService = options.transferService;
    this.requestTimeoutMs = options.requestTimeoutMs ?? TELEGRAM_API_REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1) {
      throw new Error("Telegram API request timeout must be a positive safe integer.");
    }
    this.onError =
      options.onError ??
      ((kind, details) => {
        console.error(
          "Telegram bot encountered an error; retrying.",
          JSON.stringify({ kind, ...details }),
        );
      });
  }

  private reportError(kind: TelegramBotErrorKind, cause: unknown): void {
    const redact = (value: string): string => value.split(this.token).join("[REDACTED_BOT_TOKEN]");
    let details: TelegramBotErrorDetails;
    if (cause instanceof TelegramApiError) {
      const transportErrorCode =
        typeof cause.details.transportErrorCode === "string"
          ? redact(cause.details.transportErrorCode)
          : cause.details.transportErrorCode;
      details = {
        message: redact(cause.message),
        ...cause.details,
        ...(transportErrorCode !== undefined ? { transportErrorCode } : {}),
        ...(cause.details.description
          ? { description: redact(cause.details.description) }
          : {}),
        ...(cause.details.transportErrorMessage
          ? { transportErrorMessage: redact(cause.details.transportErrorMessage) }
          : {}),
        ...(cause.details.stack ? { stack: redact(cause.details.stack) } : {}),
      };
    } else {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      const causeCode =
        isRecord(cause) &&
        (typeof cause.code === "string" || typeof cause.code === "number")
          ? cause.code
          : undefined;
      details = {
        message: redact(error.message),
        ...(causeCode !== undefined
          ? {
              transportErrorCode:
                typeof causeCode === "string" ? redact(causeCode) : causeCode,
            }
          : {}),
        ...(error.stack ? { stack: redact(error.stack) } : {}),
      };
    }
    this.onError(kind, details);
  }

  async notifyPairingCompleted(telegramUserId: string): Promise<boolean> {
    try {
      await this.callTelegramApi(
        "sendMessage",
        {
          chat_id: telegramUserId,
          text: "Your QDefAI account and verified QoreX wallet are now linked. Use /wallet or My Wallet to view read-only Diana balances.",
        },
        new AbortController().signal,
      );
      return true;
    } catch (cause) {
      this.reportError(cause instanceof TelegramRequestTimeoutError ? "timeout" : "delivery", cause);
      return false;
    }
  }

  async notifyTransferVerified(transfer: TransferIntentRecord): Promise<boolean> {
    const txHash = transfer.txHash;
    if (transfer.status !== "verified" || !txHash) return false;
    const amount = formatAssetAmount(transfer.amountBaseUnits, 6, "QOR");
    const messages: Array<{ telegramUserId: string; text: string }> = [
      {
        telegramUserId: transfer.senderTelegramId,
        text: [
          "QOR transfer independently verified.",
          `Recipient: @${transfer.recipientUsername}`,
          `Amount: ${amount}`,
          `Transaction: ${txHash}`,
        ].join("\n"),
      },
      {
        telegramUserId: transfer.recipientTelegramId,
        text: [
          "You received a verified QOR transfer.",
          `From Telegram user ID: ${transfer.senderTelegramId}`,
          `Amount: ${amount}`,
          `Transaction: ${txHash}`,
        ].join("\n"),
      },
    ];
    let delivered = true;
    for (const message of messages) {
      try {
        await this.callTelegramApi(
          "sendMessage",
          { chat_id: message.telegramUserId, text: message.text },
          new AbortController().signal,
        );
      } catch (cause) {
        delivered = false;
        this.reportError(
          cause instanceof TelegramRequestTimeoutError ? "timeout" : "delivery",
          cause,
        );
      }
    }
    return delivered;
  }

  start(): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.nextOffset = undefined;
    const controller = new AbortController();
    this.controller = controller;
    const runPromise = this.runLoop(controller.signal).finally(() => {
      if (this.controller === controller) {
        this.controller = undefined;
        this.runPromise = undefined;
      }
    });
    this.runPromise = runPromise;
    return runPromise;
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.runPromise;
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    let retryDelay = MIN_RETRY_DELAY_MS;
    while (!signal.aborted) {
      try {
        if (!(await this.deliverPending(signal))) {
          await this.sleep(retryDelay, signal);
          retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
          continue;
        }
      } catch (cause) {
        if (signal.aborted) return;
        this.reportError("inbox", cause);
        await this.sleep(retryDelay, signal);
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
        continue;
      }

      let updates: unknown[];
      try {
        updates = await this.getUpdates(signal);
      } catch (cause) {
        if (signal.aborted || cause instanceof TelegramRequestCancelledError) return;
        this.reportError(cause instanceof TelegramRequestTimeoutError ? "timeout" : "api", cause);
        await this.sleep(retryDelay, signal);
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
        continue;
      }

      let failed = false;
      for (const rawUpdate of updates) {
        let parsed: ReturnType<typeof parseUpdate>;
        try {
          parsed = parseUpdate(rawUpdate);
        } catch (cause) {
          this.reportError("invalid-update", cause);
          failed = true;
          break;
        }
        try {
          if (parsed.payload) {
            this.store.persistTelegramUpdate(parsed.updateId, parsed.payload, this.now());
          }
        } catch (cause) {
          this.reportError("inbox", cause);
          failed = true;
          break;
        }
        this.nextOffset = parsed.updateId + 1;
      }
      if (failed) {
        await this.sleep(retryDelay, signal);
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
      } else {
        if (updates.length === 0) this.nextOffset = undefined;
        retryDelay = MIN_RETRY_DELAY_MS;
      }
    }
  }

  private async getUpdates(signal: AbortSignal): Promise<unknown[]> {
    const request: Record<string, unknown> = {
      timeout: POLL_TIMEOUT_SECONDS,
      limit: POLL_LIMIT,
      allowed_updates: ["message", "callback_query"],
    };
    if (this.nextOffset !== undefined) request.offset = this.nextOffset;
    const updates = await this.callTelegramApi("getUpdates", request, signal);
    if (!Array.isArray(updates)) throw new Error("Telegram returned a malformed update list.");
    return updates;
  }

  private async getTelegramWalletLookup(telegramUserId: string): Promise<TelegramWalletLookup> {
    const userId = this.store.getUserIdByTelegramSubject(telegramUserId);
    if (!userId) return { address: null, linked: false };
    const association = this.store.getWalletAssociation(userId);
    if (!association) return { address: null, linked: true };
    const { address } = association;
    if (!this.balanceService) {
      return { address, linked: true, error: "Diana wallet balance service is unavailable." };
    }

    try {
      return {
        address,
        linked: true,
        response: await this.balanceService.getBalances(address, `telegram:${telegramUserId}`),
      };
    } catch (cause) {
      if (!(cause instanceof BalanceServiceError)) this.reportError("inbox", cause);
      return {
        address,
        linked: true,
        error:
          cause instanceof BalanceServiceError
            ? cause.message
            : "Diana balances could not be retrieved completely.",
      };
    }
  }

  private async deliverPending(signal: AbortSignal): Promise<boolean> {
    let healthy = true;
    const pending = this.store.getPendingTelegramUpdates();
    for (const update of pending) {
      if (signal.aborted) return false;
      let result;
      let walletAddress: string | undefined;
      try {
        const networkStatus =
          update.processingState !== "processed" &&
          update.payload.command === "callback" &&
          update.payload.action === "settings" &&
          this.getNetworkStatus
            ? await this.getNetworkStatus()
            : undefined;
        const needsWalletLookup =
          update.processingState !== "processed" &&
          (update.payload.command === "wallet" ||
            update.payload.command === "send_qor" ||
            (update.payload.command === "callback" &&
              (update.payload.action === "my_wallet" ||
                update.payload.action === "refresh_balances")));
        const walletLookup = needsWalletLookup
          ? await this.getTelegramWalletLookup(update.payload.telegramUserId)
          : undefined;
        walletAddress = walletLookup?.address ?? undefined;
        result = this.store.processTelegramUpdate(
          update.updateId,
          Math.max(this.now(), update.receivedAt),
          (payload) => this.handleUpdate(payload, networkStatus, walletLookup),
        );
      } catch (cause) {
        this.reportError("inbox", cause);
        healthy = false;
        continue;
      }

      if (result.status === "already_delivered") continue;
      if (update.payload.command === "callback") {
        try {
          await this.callTelegramApi(
            "answerCallbackQuery",
            { callback_query_id: update.payload.callbackQueryId },
            signal,
          );
        } catch (cause) {
          if (signal.aborted || cause instanceof TelegramRequestCancelledError) return false;
          this.reportError(cause instanceof TelegramRequestTimeoutError ? "timeout" : "delivery", cause);
        }
      }
      if (result.response.text) {
        const replyMarkup = this.replyMarkupFor(
          update.payload,
          result.response.text,
          walletAddress,
        );
        try {
          await this.callTelegramApi(
            "sendMessage",
            {
              chat_id: update.payload.telegramUserId,
              text: result.response.text,
              ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            },
            signal,
          );
        } catch (cause) {
          if (signal.aborted || cause instanceof TelegramRequestCancelledError) return false;
          this.reportError(cause instanceof TelegramRequestTimeoutError ? "timeout" : "delivery", cause);
          healthy = false;
          continue;
        }
      }

      try {
        this.store.markTelegramUpdateDelivered(update.updateId, Math.max(this.now(), update.receivedAt));
      } catch (cause) {
        this.reportError("inbox", cause);
        healthy = false;
      }
    }
    return healthy;
  }

  private handleUpdate(
    payload: TelegramUpdatePayload,
    networkStatus?: NetworkStatus,
    walletLookup?: TelegramWalletLookup,
  ): { text: string } {
    if (payload.command === "callback") {
      return this.handleMenuAction(payload.telegramUserId, payload.action, networkStatus, walletLookup);
    }
    if (payload.command === "wallet_address") {
      return {
        text: "Manual wallet addresses are no longer accepted. Link your QDefAI account and authorize the wallet through QoreX on the QDefAI web app.",
      };
    }
    if (payload.command === "link_pairing") {
      return { text: this.telegramPairingText(payload.telegramUserId) };
    }
    if (payload.command === "link") {
      try {
        this.store.consumeTelegramLinkChallenge(payload.challengeHash, payload.telegramUserId, this.now());
        return { text: "Your Telegram account is linked. Return to QDefAI to continue." };
      } catch (cause) {
        if (cause instanceof TelegramStoreError && cause.reason === "link-challenge-invalid") {
          return { text: "That link challenge is invalid, expired, or already used. Generate a new one in QDefAI." };
        }
        if (cause instanceof StoreConflictError && cause.reason === "identity-already-linked") {
          return { text: "This Telegram account or QDefAI account is already linked." };
        }
        throw cause;
      }
    }
    if (payload.command === "wallet") {
      return { text: this.walletBalancesText(walletLookup) };
    }
    if (payload.command === "start") {
      return { text: this.mainMenuText(payload.telegramUserId) };
    }
    if (payload.command === "services") {
      const userId = this.store.getUserIdByTelegramSubject(payload.telegramUserId);
      if (!userId) {
        return {
          text: "Link your QDefAI account to view services. Send /link here to begin secure Telegram-first onboarding.",
        };
      }
      const services = [...new Set(this.paymentService.listServices().map((service) => service.name))];
      return {
        text: services.length
          ? `Available services:\n${services.map((service) => `- ${service}`).join("\n")}`
          : "No services are currently available.",
      };
    }
    if (payload.command === "orders") {
      const userId = this.store.getUserIdByTelegramSubject(payload.telegramUserId);
      if (!userId) {
        return {
          text: "Link your QDefAI account to view orders. Send /link here to begin secure Telegram-first onboarding.",
        };
      }
      const orders = this.paymentService.listOrders(userId);
      if (!orders.length) return { text: "You have no orders." };
      return {
        text: [
        "Your orders:",
        ...orders.map((order) =>
          `- ${order.serviceName} — ${order.status}${this.paymentService.getFulfilmentForOrder(order.id) ? ` / service ${this.paymentService.getFulfilmentForOrder(order.id)?.status}` : ""}\n  Order: ${order.id}\n  Amount: ${order.amountBaseUnits} ${order.denom}`,
        ),
        ].join("\n"),
      };
    }
    if (payload.command === "order_status") {
      const userId = this.store.getUserIdByTelegramSubject(payload.telegramUserId);
      if (!userId) {
        return {
          text: "Link your QDefAI account to view order status. Send /link here to begin secure Telegram-first onboarding.",
        };
      }
      try {
        const order = this.paymentService.getOrder(userId, payload.orderId);
        const fulfilment = this.paymentService.getFulfilmentForOrder(order.id);
        return {
        text: [
          `Order: ${order.id}`,
          `Service: ${order.serviceName}`,
          `Status: ${order.status}`,
          `Amount: ${order.amountBaseUnits} ${order.denom}`,
          `Payment intent: ${order.paymentIntent.status}`,
          ...(fulfilment ? [`Service fulfilment: ${fulfilment.status}`] : []),
        ].join("\n"),
        };
      } catch (cause) {
        if (cause instanceof PaymentServiceError && (cause.statusCode === 400 || cause.statusCode === 404)) {
        return { text: "That order ID is invalid or does not belong to your linked QDefAI account." };
        }
        throw cause;
      }
    }
    if (payload.command === "send_qor") {
      if (!this.transferService) {
        return { text: "QOR transfers are temporarily unavailable. Try again later." };
      }
      if (!walletLookup?.linked) {
        return { text: "Link your Telegram account to QDefAI with /link before sending QOR." };
      }
      if (!walletLookup.address) {
        return {
          text: `Authorize a verified QoreX wallet through QDefAI before sending QOR: ${this.webOriginText()}`,
        };
      }
      if (!walletLookup.response) {
        return {
          text: `Your Diana balance could not be verified, so no transfer was created. ${walletLookup.error ?? ""}`.trim(),
        };
      }
      const qorBalance = walletLookup.response.balances.find((asset) => asset.denom === "uqor");
      if (!qorBalance || BigInt(payload.amountBaseUnits) > BigInt(qorBalance.amountBaseUnits)) {
        const availableBalance = qorBalance
          ? formatAssetAmount(qorBalance.amountBaseUnits, 6, "QOR")
          : "unavailable";
        return {
          text: `Insufficient available QOR balance. Current verified balance: ${availableBalance}. No transfer was created.`,
        };
      }
      try {
        const { transfer, checkoutUrl } = this.transferService.createIntent(
          payload.telegramUserId,
          payload.recipientUsername,
          payload.amountBaseUnits,
        );
        const amount = formatAssetAmount(transfer.amountBaseUnits, 6, "QOR");
        return {
          text: [
            "QOR transfer preview",
            `Recipient: @${transfer.recipientUsername}`,
            `Wallet: ${transfer.recipientAddress}`,
            `Amount: ${amount}`,
            `${QOR_DEMO_RATE_LABEL}: ${formatQorDemoQuote(transfer.amountBaseUnits)}. No swap is executed.`,
            "Network fee: QoreX will display the fee before you approve; it is separate from the transfer amount.",
            `Intent: ${transfer.id}`,
            `Expires: ${new Date(transfer.expiresAt).toISOString()}`,
            "Open the QDefAI checkout to review and explicitly approve before QoreX signing:",
            "Use the same browser session where this Telegram account was linked to QDefAI.",
            checkoutUrl,
            "The transaction is not complete until QDefAI independently verifies it on Diana.",
          ].join("\n"),
        };
      } catch (cause) {
        if (cause instanceof TransferServiceError) {
          return { text: cause.message };
        }
        throw cause;
      }
    }
    if (payload.command === "help" || payload.command === "unknown") {
      return {
        text: [
          "QDefAI commands:",
          "/start - Welcome and account status.",
          "/help - Show these instructions.",
          "/services - View available service categories.",
        "/orders - List your account orders.",
        "/order_status <order-id> - View the status of one of your orders.",
        "/send_qor @username <amount-in-QOR> - Create a recipient-bound QOR transfer for web approval.",
        "Enter QOR (for example 3 or 0.5), not uqor; up to 6 decimal places are accepted.",
        "/link - Securely pair Telegram with QDefAI and authorize your QoreX wallet.",
        "/link <challenge> - Link an existing QDefAI account from the web.",
        "/wallet - Show balances for your verified QoreX wallet.",
        "Wallet authorization happens on the QDefAI web app. Never send an address, seed phrase, or private key here.",
        "Use the inline menu to navigate QDefAI features.",
        ].join("\n"),
      };
    }
    return { text: "" };
  }

  private mainMenuText(telegramUserId: string): string {
    const linked = Boolean(this.store.getUserIdByTelegramSubject(telegramUserId));
    return [
      "Welcome to QDefAI",
      "Your QoreChain financial and Web3 assistant.",
      `Telegram account: ${linked ? "Linked to QDefAI" : "Not linked to QDefAI"}.`,
      "QDefAI is a QoreChain service-payment application.",
      linked
        ? "Your Telegram identity is linked to your QDefAI account."
        : "Send /link to securely pair this Telegram account with QDefAI and authorize a QoreX wallet.",
      "Commands: /help, /services, /link, /wallet.",
      "Choose an option:",
    ].join("\n");
  }

  private walletAuthorizationPrompt(linked: boolean): string {
    if (!linked) {
      return [
        "My Wallet — Diana read-only balances",
        "Link your Telegram identity to a QDefAI account first with /link.",
        "Wallet authorization is completed on the QDefAI web app using QoreX.",
        "Anyone can look up public balances; never send a seed phrase, private key, password, or signature.",
      ].join("\n");
    }
    return [
      "My Wallet — Diana read-only balances",
      "No verified QoreX wallet is associated with your linked QDefAI account.",
      `Connect and authorize a wallet through QDefAI: ${this.webOriginText()}`,
      "Authorization uses a readable QoreX message signature; no seed phrase or private key is requested.",
      "Anyone can look up balances for a public address.",
    ].join("\n");
  }

  private webOriginText(): string {
    return this.walletAssociationService?.getWebOrigin() ??
      "the QDefAI web origin is not configured; contact the QDefAI administrator";
  }

  private telegramPairingText(telegramUserId: string): string {
    if (!this.walletAssociationService) {
      return "Secure Telegram-first onboarding is temporarily unavailable. Try again later.";
    }
    try {
      const pairing = this.walletAssociationService.createTelegramPairing(telegramUserId);
      return [
        "QDefAI connects this Telegram identity to a cookie-bound QDefAI web account and a verified QoreX wallet.",
        `Open this one-time link in QDefAI: ${pairing.url}`,
        `The link expires ${new Date(pairing.expiresAt).toISOString()}.`,
        "Review the Telegram account ID and wallet address on the web page, then explicitly approve and sign the readable QoreX message.",
        "No seed phrase, private key, password, or transaction is requested.",
      ].join("\n");
    } catch (cause) {
      if (cause instanceof WalletAssociationServiceError) {
        if (cause.statusCode === 409) {
          return "Your Telegram account is already linked to QDefAI. Use /wallet to view its verified wallet balances.";
        }
        if (cause.statusCode === 429) return "Too many active pairing links. Wait for one to expire before trying again.";
        if (cause.statusCode === 503) return "Secure Telegram-first onboarding is not configured for this QDefAI deployment.";
      }
      throw cause;
    }
  }

  private walletBalancesText(lookup?: TelegramWalletLookup): string {
    if (!lookup) {
      return "Wallet lookup is temporarily unavailable. Try again shortly.";
    }
    if (!lookup.linked) return this.walletAuthorizationPrompt(false);
    if (!lookup.address) return this.walletAuthorizationPrompt(true);
    if (!lookup.response) {
      return [
        "My Wallet — Diana read-only balances",
        `Address: ${lookup.address}`,
        `Balance lookup failed: ${lookup.error ?? "Diana balances could not be retrieved completely."}`,
        "This address has a verified wallet-association proof. Choose Refresh Balances to try again.",
      ].join("\n");
    }

    return [
      "My Wallet — Diana read-only balances",
      `Address: ${lookup.address}`,
      ...lookup.response.balances.map(
        (asset) => formatAssetAmount(asset.amountBaseUnits, asset.decimals, asset.symbol),
      ),
      `Last fetched: ${new Date(lookup.response.fetchedAt).toISOString()}`,
      "Anyone can look up public balances. This association does not authorize payments.",
    ].join("\n");
  }

  private handleMenuAction(
    telegramUserId: string,
    action: TelegramMenuAction,
    networkStatus?: NetworkStatus,
    walletLookup?: TelegramWalletLookup,
  ): { text: string } {
    if (action === "main_menu") return { text: this.mainMenuText(telegramUserId) };
    if (action === "my_wallet") {
      return { text: this.walletBalancesText(walletLookup) };
    }
    if (action === "refresh_balances") {
      return { text: this.walletBalancesText(walletLookup) };
    }
    if (action === "change_wallet_address") {
      const userId = this.store.getUserIdByTelegramSubject(telegramUserId);
      return {
        text: userId
          ? [
              "Authorize or change your QoreX wallet",
              `Open QDefAI in the browser where you use your account: ${this.webOriginText()}`,
              "Connect the new wallet and approve the readable association message in QoreX.",
              "A fresh wallet proof is required before the account association changes.",
            ].join("\n")
          : this.telegramPairingText(telegramUserId),
      };
    }
    if (action === "airtime_data") {
      return {
        text: [
          "Airtime & Data purchases are placed in QDefAI and paid with QoreX on Diana.",
          `Open QDefAI: ${this.webOriginText()}`,
          "The backend verifies the QOR payment before sending the Reloadly request.",
        ].join("\n"),
      };
    }
    if (action === "electricity") return { text: "Electricity is coming soon." };
    if (action === "send_qor") {
      return {
        text: [
          "Send QOR using a registered Telegram username.",
          "Format: /send_qor @username <amount-in-QOR>",
          "Enter QOR (for example 3 or 0.5), not uqor; up to 6 decimal places are accepted.",
          "The recipient must have linked Telegram to QDefAI and authorized a verified QoreX wallet.",
          "Review and explicitly approve the transfer in QDefAI before QoreX signing.",
        ].join("\n"),
      };
    }
    if (action === "swap") return { text: "Swap is coming soon." };
    if (action === "quests_games") return { text: "Quests & Games are coming soon." };
    if (action === "ai_agents") return { text: "AI Agents are coming soon." };
    if (action === "transactions") return { text: "Transaction history is coming soon." };
    if (action === "link_wallet") {
      const linked = Boolean(this.store.getUserIdByTelegramSubject(telegramUserId));
      return {
        text: linked
          ? `Your Telegram account is already linked. To authorize or change its wallet, open QDefAI in your account browser: ${this.webOriginText()}`
          : this.telegramPairingText(telegramUserId),
      };
    }
    if (action === "help") {
      return {
        text: [
        "QDefAI Help",
        "/start - Show the main menu and account-link status.",
        "/help - Show help.",
        "/services - View available service categories.",
        "/orders - List your account orders.",
        "/order_status <order-id> - View your order status.",
        "/link - Securely pair Telegram and authorize your QoreX wallet.",
        "/link <challenge> - Link an existing QDefAI account from the web.",
        "/wallet - Show balances for your verified QoreX wallet.",
        "Do not send wallet addresses, seed phrases, private keys, passwords, or signatures in Telegram.",
        ].join("\n"),
      };
    }
    if (action === "settings") {
      return {
        text: [
          "Settings",
          networkStatusText(networkStatus),
          "No security or account settings can be changed in Telegram yet.",
        ].join("\n"),
      };
    }
    if (action === "unlink_wallet") {
      return { text: "Unlinking is not available in Telegram yet. No account or wallet links were changed." };
    }
    return { text: "That menu action is unsupported. Choose an option from the main menu." };
  }

  private replyMarkupFor(
    payload: TelegramUpdatePayload,
    responseText = "",
    walletAddress?: string,
  ): InlineKeyboardMarkup | undefined {
    if (payload.command === "start") return MAIN_MENU_KEYBOARD;
    if (
      payload.command === "link_pairing" ||
      (payload.command === "callback" &&
        ["link_wallet", "change_wallet_address"].includes(payload.action))
    ) {
      const url = /https?:\/\/[^\s]+/.exec(responseText)?.[0];
      if (url) {
        return {
          inline_keyboard: [[{ text: "Connect QoreX Wallet", url }]],
        };
      }
      return MAIN_MENU_BUTTON;
    }
    if (payload.command === "callback" && payload.action === "main_menu") return MAIN_MENU_KEYBOARD;
    if (
      payload.command === "wallet_address" ||
      payload.command === "wallet" ||
      (payload.command === "callback" &&
        ["my_wallet", "refresh_balances", "change_wallet_address"].includes(payload.action))
    ) {
      return walletMenuKeyboard(walletAddress);
    }
    if (payload.command === "callback") return MAIN_MENU_BUTTON;
    if (payload.command === "send_qor") {
      const url = /https?:\/\/[^\s]+/.exec(responseText)?.[0];
      return url
        ? { inline_keyboard: [[{ text: "Review transfer in QDefAI", url }]] }
        : MAIN_MENU_BUTTON;
    }
    if (payload.command === "help" || payload.command === "unknown") return MAIN_MENU_KEYBOARD;
    if (payload.command === "services" || payload.command === "orders" || payload.command === "order_status") {
      return MAIN_MENU_BUTTON;
    }
    return undefined;
  }

  private async callTelegramApi(
    method: "getUpdates" | "sendMessage" | "answerCallbackQuery",
    body: Record<string, unknown>,
    shutdownSignal: AbortSignal,
  ): Promise<unknown> {
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), this.requestTimeoutMs);
    const requestSignal = AbortSignal.any([shutdownSignal, timeoutController.signal]);
    try {
      let response: Response;
      try {
        response = await this.fetcher(`${TELEGRAM_API_BASE_URL}/bot${this.token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: requestSignal,
        });
      } catch (cause) {
        const aborted = abortError(shutdownSignal, timeoutController.signal);
        if (aborted) throw aborted;
        const error = cause instanceof Error ? cause : undefined;
        const nestedCause = isRecord(cause) ? cause.cause : undefined;
        const nestedError = nestedCause instanceof Error ? nestedCause : undefined;
        const errorCode =
          isRecord(cause) &&
          (typeof cause.code === "string" || typeof cause.code === "number")
            ? cause.code
            : undefined;
        const nestedErrorCode =
          isRecord(nestedCause) &&
          (typeof nestedCause.code === "string" || typeof nestedCause.code === "number")
            ? nestedCause.code
            : undefined;
        throw new TelegramApiError(`Telegram API ${method} transport failed.`, {
          method,
          ...((error || nestedError)
            ? {
                transportErrorMessage: [
                  error?.message,
                  nestedError?.message,
                ]
                  .filter((message): message is string => Boolean(message))
                  .join(" -> "),
              }
            : {}),
          ...(errorCode !== undefined || nestedErrorCode !== undefined
            ? { transportErrorCode: errorCode ?? nestedErrorCode }
            : {}),
          ...(error?.stack ? { stack: error.stack } : {}),
        });
      }

      const requestAbort = abortError(shutdownSignal, timeoutController.signal);
      if (requestAbort) throw requestAbort;

      let result: unknown;
      try {
        result = await response.json();
      } catch (cause) {
        const aborted = abortError(shutdownSignal, timeoutController.signal);
        if (aborted) throw aborted;
        throw new TelegramApiError(`Telegram API ${method} returned invalid JSON.`, {
          method,
          httpStatus: response.status,
          ...(cause instanceof Error && cause.stack ? { stack: cause.stack } : {}),
        });
      }

      const bodyAbort = abortError(shutdownSignal, timeoutController.signal);
      if (bodyAbort) throw bodyAbort;
      if (!response.ok || !isRecord(result) || result.ok !== true || !("result" in result)) {
        const parameters = isRecord(result) && isRecord(result.parameters)
          ? result.parameters
          : undefined;
        const telegramErrorCode =
          isRecord(result) &&
          typeof result.error_code === "number" &&
          Number.isSafeInteger(result.error_code)
            ? result.error_code
            : undefined;
        const retryAfterSeconds =
          parameters &&
          typeof parameters.retry_after === "number" &&
          Number.isSafeInteger(parameters.retry_after)
            ? parameters.retry_after
            : undefined;
        throw new TelegramApiError(`Telegram API ${method} request failed.`, {
          method,
          httpStatus: response.status,
          ...(telegramErrorCode !== undefined ? { telegramErrorCode } : {}),
          ...(isRecord(result) && typeof result.description === "string"
            ? { description: result.description }
            : {}),
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        });
      }
      return result.result;
    } finally {
      clearTimeout(timeout);
    }
  }
}
