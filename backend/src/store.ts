import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { StoreConflictError } from "./errors";
import { applyMigrations } from "./migrations";

const WEB_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const TELEGRAM_LINK_CHALLENGE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_ACTIVE_TELEGRAM_LINK_CHALLENGES = 5;
const TELEGRAM_PAIRING_SESSION_LIFETIME_MS = 10 * 60 * 1000;
const MAX_ACTIVE_TELEGRAM_PAIRING_SESSIONS = 3;
const WALLET_ASSOCIATION_CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;
const MAX_ACTIVE_WALLET_ASSOCIATION_CHALLENGES = 5;
const TELEGRAM_UPDATE_RESULT_MAX_LENGTH = 4096;

export type ServiceCategory = "airtime" | "mobile_data" | "electricity";

export interface ServiceRecord {
  id: string;
  code: string;
  category: ServiceCategory;
  name: string;
  active: boolean;
}

export interface PaymentIntentRecord {
  id: string;
  orderId: string;
  userId: string;
  recipient: string;
  denom: string;
  amountBaseUnits: string;
  chainId: string;
  memo: string;
  createdAt: number;
  expiresAt: number;
  senderAddress: string | null;
  status: "open" | "paid";
  txHash: string | null;
}

export type FulfilmentCategory = "airtime" | "mobile_data";
export type FulfilmentStatus = "pending" | "claimed" | "succeeded" | "failed" | "unknown";
export type FulfilmentAttemptStatus =
  | "running"
  | "succeeded"
  | "retryable_failed"
  | "permanently_failed"
  | "unknown"
  | "expired"
  | "released";

export interface FulfilmentRecord {
  id: string;
  orderId: string;
  category: FulfilmentCategory;
  status: FulfilmentStatus;
  createdAt: number;
  updatedAt: number;
  pendingAt: number | null;
  nextAttemptAt: number | null;
  claimToken: string | null;
  claimedBy: string | null;
  claimedAt: number | null;
  claimExpiresAt: number | null;
  activeAttemptId: string | null;
  succeededAt: number | null;
  failedAt: number | null;
  unknownAt: number | null;
}

export interface FulfilmentAttemptRecord {
  id: string;
  fulfilmentId: string;
  attemptNumber: number;
  workerId: string;
  claimToken: string;
  status: FulfilmentAttemptStatus;
  startedAt: number;
  operationStartedAt: number | null;
  finishedAt: number | null;
  errorClass: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface FulfilmentEventRecord {
  id: string;
  fulfilmentId: string;
  attemptId: string | null;
  eventType: string;
  fromStatus: FulfilmentStatus | null;
  toStatus: FulfilmentStatus | null;
  actor: string;
  reason: string | null;
  evidenceReference: string | null;
  createdAt: number;
}

export interface FulfilmentProviderReference {
  providerName: string;
  providerReference: string;
  metadata?: unknown;
}

export class FulfilmentStoreError extends Error {
  constructor(
    readonly reason:
      | "invalid-input"
      | "invalid-timestamp"
      | "order-not-found"
      | "unsupported-category"
      | "category-mismatch"
      | "order-not-paid"
      | "not-found"
      | "invalid-state"
      | "claim-conflict"
      | "claim-expired"
      | "claim-token-mismatch"
      | "attempt-mismatch"
      | "invalid-limit"
      | "invalid-reconciliation",
    message: string,
  ) {
    super(message);
    this.name = "FulfilmentStoreError";
  }
}

export type PaymentAttemptStatus =
  | "reserved"
  | "broadcasting"
  | "broadcast_unknown"
  | "hash_recorded"
  | "pending"
  | "rejected"
  | "verified"
  | "released";

export interface PaymentAttemptRecord {
  id: string;
  paymentIntentId: string;
  userId: string;
  status: PaymentAttemptStatus;
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrderRecord {
  id: string;
  userId: string;
  serviceId: string;
  serviceCode: string;
  serviceName: string;
  category: ServiceCategory | "legacy";
  status: "pending_payment" | "paid" | "cancelled";
  amountBaseUnits: string;
  denom: string;
  createdAt: number;
  updatedAt: number;
  paymentIntent: PaymentIntentRecord;
}

export interface ServiceOrderDetails {
  recipientPhone: string;
  operatorId: number;
  operatorName: string;
  amountNgn: string;
}

export interface FulfilmentOrderDetails extends ServiceOrderDetails {
  category: FulfilmentCategory;
}

export interface WebSessionRecord {
  userId: string;
  csrfToken: string;
  expiresAt: number;
}

export interface NewWebSession extends WebSessionRecord {
  token: string;
}

export type TelegramMenuAction =
  | "main_menu"
  | "my_wallet"
  | "airtime_data"
  | "electricity"
  | "send_qor"
  | "swap"
  | "quests_games"
  | "ai_agents"
  | "transactions"
  | "link_wallet"
  | "help"
  | "settings"
  | "unlink_wallet"
  | "refresh_balances"
  | "change_wallet_address"
  | "unsupported";

export interface WalletAssociationRecord {
  userId: string;
  address: string;
  chainId: "qorechain-diana";
  verifiedAt: number;
  verificationMethod: "qorex-sign-arbitrary-qoresign";
}

export type TransferStatus = "pending" | "confirmed" | "verified" | "failed";
export type TransferAttemptStatus = PaymentAttemptStatus;

export interface TransferIntentRecord {
  id: string;
  senderUserId: string;
  senderTelegramId: string;
  senderAddress: string;
  recipientUserId: string;
  recipientTelegramId: string;
  recipientUsername: string;
  recipientAddress: string;
  amountBaseUnits: string;
  denom: "uqor";
  chainId: "qorechain-diana";
  memo: string;
  checkoutTokenHash: string;
  status: TransferStatus;
  txHash: string | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  verifiedAt: number | null;
  failedAt: number | null;
}

export interface TransferAttemptRecord {
  id: string;
  transferId: string;
  userId: string;
  status: TransferAttemptStatus;
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TelegramUsernameAccountRecord {
  telegramUserId: string;
  username: string;
  userId: string | null;
  walletAddress: string | null;
  chainId: string | null;
}

export interface WalletAssociationChallengeRecord {
  id: string;
  userId: string;
  address: string;
  chainId: "qorechain-diana";
  domain: string;
  purpose: "wallet_association";
  nonce: string;
  message: string;
  pairingSessionId: string | null;
  previousAddress: string | null;
  issuedAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface TelegramPairingSessionRecord {
  id: string;
  telegramUserId: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  cancelledAt: number | null;
  userId: string | null;
}

export type NewTelegramUpdatePayload = {
  telegramUserId: string;
  telegramUsername?: string | null;
} & (
  | { command: "start" | "services" | "orders" | "help" | "unknown" }
  | { command: "create_order"; serviceId: string }
  | { command: "order_status"; orderId: string }
  | { command: "wallet_address"; address: string }
  | { command: "wallet" | "link_pairing" }
  | { command: "link"; challenge: string }
  | { command: "send_qor"; recipientUsername: string; amountBaseUnits: string }
  | { command: "callback"; callbackQueryId: string; action: TelegramMenuAction }
);

export type TelegramUpdatePayload =
  | {
      telegramUserId: string;
      command: "start" | "services" | "orders" | "help" | "unknown";
    }
  | { telegramUserId: string; command: "create_order"; serviceId: string }
  | { telegramUserId: string; command: "order_status"; orderId: string }
  | { telegramUserId: string; command: "wallet_address"; address: string }
  | { telegramUserId: string; command: "wallet" | "link_pairing" }
  | { telegramUserId: string; command: "link"; challengeHash: string }
  | { telegramUserId: string; command: "send_qor"; recipientUsername: string; amountBaseUnits: string }
  | {
      telegramUserId: string;
      command: "callback";
      callbackQueryId: string;
      action: TelegramMenuAction;
    };

export type TelegramUpdateProcessingState = "pending" | "processing" | "processed" | "delivered";

export interface TelegramUpdateResponse {
  text: string;
}

export interface TelegramUpdateRecord {
  updateId: number;
  payload: TelegramUpdatePayload;
  receivedAt: number;
  processingState: TelegramUpdateProcessingState;
  processedAt: number | null;
  deliveredAt: number | null;
  response: TelegramUpdateResponse | null;
}

export type TelegramUpdateProcessResult =
  | { status: "processed" | "already_processed"; response: TelegramUpdateResponse }
  | { status: "already_delivered"; response: null };

interface JoinedOrderRow {
  order_id: string;
  user_id: string;
  service_id: string;
  service_code: string;
  service_name: string;
  category: ServiceCategory | "legacy";
  order_status: OrderRecord["status"];
  order_amount_base_units: string;
  order_denom: string;
  order_created_at: number;
  order_updated_at: number;
  intent_id: string;
  intent_recipient: string;
  intent_denom: string;
  intent_amount_base_units: string;
  chain_id: string;
  memo: string;
  intent_created_at: number;
  expires_at: number;
  sender_address: string | null;
  intent_status: PaymentIntentRecord["status"];
  tx_hash: string | null;
}

interface PaymentAttemptRow {
  id: string;
  payment_intent_id: string;
  user_id: string;
  status: PaymentAttemptStatus;
  tx_hash: string | null;
  created_at: number;
  updated_at: number;
}

interface TransferIntentRow {
  id: string;
  sender_user_id: string;
  sender_telegram_id: string;
  sender_address: string;
  recipient_user_id: string;
  recipient_telegram_id: string;
  recipient_username: string;
  recipient_address: string;
  amount_base_units: string;
  denom: "uqor";
  chain_id: "qorechain-diana";
  memo: string;
  checkout_token_hash: string;
  status: TransferStatus;
  tx_hash: string | null;
  created_at: number;
  expires_at: number;
  confirmed_at: number | null;
  verified_at: number | null;
  failed_at: number | null;
}

interface TransferAttemptRow {
  id: string;
  transfer_id: string;
  user_id: string;
  status: TransferAttemptStatus;
  tx_hash: string | null;
  created_at: number;
  updated_at: number;
}

interface FulfilmentRow {
  id: string;
  order_id: string;
  category: FulfilmentCategory;
  status: FulfilmentStatus;
  created_at: number;
  updated_at: number;
  pending_at: number | null;
  next_attempt_at: number | null;
  claim_token: string | null;
  claimed_by: string | null;
  claimed_at: number | null;
  claim_expires_at: number | null;
  active_attempt_id: string | null;
  succeeded_at: number | null;
  failed_at: number | null;
  unknown_at: number | null;
}

interface FulfilmentAttemptRow {
  id: string;
  fulfilment_id: string;
  attempt_number: number;
  worker_id: string;
  claim_token: string;
  status: FulfilmentAttemptStatus;
  started_at: number;
  operation_started_at: number | null;
  finished_at: number | null;
  error_class: string | null;
  error_code: string | null;
  error_message: string | null;
}

interface FulfilmentEventRow {
  id: string;
  fulfilment_id: string;
  attempt_id: string | null;
  event_type: string;
  from_status: FulfilmentStatus | null;
  to_status: FulfilmentStatus | null;
  actor: string;
  reason: string | null;
  evidence_reference: string | null;
  created_at: number;
}

interface TelegramUpdateRow {
  update_id: number;
  telegram_user_id: string;
  command: string;
  argument: string | null;
  telegram_username: string | null;
  received_at: number;
  processing_state: TelegramUpdateProcessingState;
  processed_at: number | null;
  delivered_at: number | null;
  result_json: string | null;
}

export class TelegramStoreError extends Error {
  constructor(
    readonly reason:
      | "invalid-timestamp"
      | "invalid-subject"
      | "invalid-challenge"
      | "rate-limited"
      | "invalid-update"
      | "invalid-update-id"
      | "invalid-update-limit"
      | "link-challenge-invalid"
      | "user-not-found"
      | "update-conflict"
      | "update-not-found"
      | "update-state"
      | "invalid-response",
    message: string,
  ) {
    super(message);
    this.name = "TelegramStoreError";
  }
}

export class WalletAssociationStoreError extends Error {
  constructor(
    readonly reason:
      | "invalid-input"
      | "invalid-timestamp"
      | "challenge-invalid"
      | "pairing-invalid"
      | "identity-already-linked"
      | "wallet-already-associated"
      | "wallet-changed"
      | "user-not-found"
      | "rate-limited",
    message: string,
  ) {
    super(message);
    this.name = "WalletAssociationStoreError";
  }
}

export class TransferStoreError extends Error {
  constructor(
    readonly reason:
      | "invalid-input"
      | "not-found"
      | "sender-not-linked"
      | "sender-wallet-missing"
      | "recipient-not-found"
      | "recipient-wallet-missing"
      | "self-transfer"
      | "transfer-active"
      | "expired"
      | "invalid-state"
      | "attempt-exists"
      | "attempt-not-found"
      | "transaction-used"
      | "hash-conflict",
    message: string,
  ) {
    super(message);
    this.name = "TransferStoreError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function requireTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TelegramStoreError("invalid-timestamp", `${label} must be a non-negative safe integer.`);
  }
}

function requireTelegramUserId(value: string): string {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new TelegramStoreError("invalid-subject", "Telegram user ID must be a positive numeric ID.");
  }
  return value;
}

function requireTelegramUsername(value: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value)) {
    throw new TelegramStoreError("invalid-subject", "Telegram username is malformed.");
  }
  return value.toLowerCase();
}

function requireChallengeHash(value: string): string {
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new TelegramStoreError("invalid-challenge", "Telegram link challenge hash is malformed.");
  }
  return value.toLowerCase();
}

function requireOpaqueToken(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new WalletAssociationStoreError("invalid-input", `${label} is malformed.`);
  }
  return value;
}

function requireWalletChallengeInput(input: {
  id: string;
  userId: string;
  address: string;
  chainId: string;
  domain: string;
  purpose: string;
  nonce: string;
  message: string;
  pairingSessionId: string | null;
  issuedAt: number;
  expiresAt: number;
}): void {
  requireOpaqueToken(input.id, "Wallet challenge ID");
  requireOpaqueToken(input.nonce, "Wallet challenge nonce");
  if (
    !input.userId ||
    input.address.length < 1 ||
    input.address.length > 128 ||
    input.chainId !== "qorechain-diana" ||
    !input.domain ||
    input.domain.length > 255 ||
    input.purpose !== "wallet_association" ||
    input.message.length < 1 ||
    Buffer.byteLength(input.message, "utf8") > 4096 ||
    (input.pairingSessionId !== null && !/^[0-9a-f-]{36}$/i.test(input.pairingSessionId))
  ) {
    throw new WalletAssociationStoreError("invalid-input", "Wallet association challenge is malformed.");
  }
  requireTimestamp(input.issuedAt, "Wallet challenge issue time");
  requireTimestamp(input.expiresAt, "Wallet challenge expiration time");
  if (
    input.expiresAt <= input.issuedAt ||
    input.expiresAt - input.issuedAt > WALLET_ASSOCIATION_CHALLENGE_LIFETIME_MS
  ) {
    throw new WalletAssociationStoreError("invalid-input", "Wallet association challenge expiry is invalid.");
  }
}

function requireTelegramCallbackId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function isTelegramMenuAction(value: unknown): value is TelegramMenuAction {
  return (
    value === "main_menu" ||
    value === "my_wallet" ||
    value === "airtime_data" ||
    value === "electricity" ||
    value === "send_qor" ||
    value === "swap" ||
    value === "quests_games" ||
    value === "ai_agents" ||
    value === "transactions" ||
    value === "link_wallet" ||
    value === "help" ||
    value === "settings" ||
    value === "unlink_wallet" ||
    value === "refresh_balances" ||
    value === "change_wallet_address" ||
    value === "unsupported"
  );
}

function normalizedTelegramUpdate(
  input: unknown,
): {
  telegramUserId: string;
  telegramUsername: string | null;
  command: string;
  argument: string | null;
} {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TelegramStoreError("invalid-update", "Telegram update payload must be an object.");
  }
  const payload = input as Record<string, unknown>;
  if (typeof payload.telegramUserId !== "string" || typeof payload.command !== "string") {
    throw new TelegramStoreError("invalid-update", "Telegram update payload is incomplete.");
  }
  const telegramUserId = requireTelegramUserId(payload.telegramUserId);
  const hasUsername = Object.hasOwn(payload, "telegramUsername");
  const telegramUsername =
    payload.telegramUsername === null || payload.telegramUsername === undefined
      ? null
      : requireTelegramUsername(payload.telegramUsername as string);
  if (payload.telegramUsername !== undefined && payload.telegramUsername !== null && !telegramUsername) {
    throw new TelegramStoreError("invalid-update", "Telegram username is malformed.");
  }
  const exactKeys = (keys: string[]) => {
    const actual = Object.keys(payload).sort();
    const expected = [...keys, ...(hasUsername ? ["telegramUsername"] : [])].sort();
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  };
  const result = (command: string, argument: string | null) => ({
    telegramUserId,
    telegramUsername,
    command,
    argument,
  });

  switch (payload.command) {
    case "start":
    case "services":
    case "orders":
    case "help":
    case "unknown":
    case "wallet":
    case "link_pairing":
      if (!exactKeys(["telegramUserId", "command"])) {
        throw new TelegramStoreError("invalid-update", "Telegram update payload has unexpected fields.");
      }
      return result(payload.command, null);
    case "create_order":
      if (
        !exactKeys(["telegramUserId", "command", "serviceId"]) ||
        typeof payload.serviceId !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,63}$/.test(payload.serviceId)
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram order command is malformed.");
      }
      return result(payload.command, payload.serviceId);
    case "order_status":
      if (
        !exactKeys(["telegramUserId", "command", "orderId"]) ||
        typeof payload.orderId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(payload.orderId)
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram order-status command is malformed.");
      }
      return result(payload.command, payload.orderId);
    case "wallet_address":
      if (
        !exactKeys(["telegramUserId", "command", "address"]) ||
        typeof payload.address !== "string" ||
        payload.address.length > 128
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram wallet-address command is malformed.");
      }
      return result(payload.command, payload.address);
    case "link":
      if (
        !exactKeys(["telegramUserId", "command", "challenge"]) ||
        typeof payload.challenge !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(payload.challenge)
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram link command is malformed.");
      }
      return result(payload.command, sha256(payload.challenge));
    case "send_qor":
      if (
        !exactKeys(["telegramUserId", "command", "recipientUsername", "amountBaseUnits"]) ||
        typeof payload.recipientUsername !== "string" ||
        typeof payload.amountBaseUnits !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(payload.recipientUsername) ||
        !/^[1-9]\d{0,77}$/.test(payload.amountBaseUnits)
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram QOR transfer command is malformed.");
      }
      return result(
        payload.command,
        JSON.stringify({
          recipientUsername: payload.recipientUsername.toLowerCase(),
          amountBaseUnits: payload.amountBaseUnits,
        }),
      );
    case "callback":
      if (
        !exactKeys(["telegramUserId", "command", "callbackQueryId", "action"]) ||
        !requireTelegramCallbackId(payload.callbackQueryId) ||
        !isTelegramMenuAction(payload.action)
      ) {
        throw new TelegramStoreError("invalid-update", "Telegram callback update is malformed.");
      }
      return result(payload.command, `${payload.callbackQueryId}|${payload.action}`);
    default:
      throw new TelegramStoreError("invalid-update", "Telegram update command is not supported.");
  }
}

function telegramPayloadFromColumns(command: string, telegramUserId: string, argument: string | null): TelegramUpdatePayload {
  switch (command) {
    case "start":
    case "services":
    case "orders":
    case "help":
    case "unknown":
    case "wallet":
    case "link_pairing":
      if (argument !== null) throw new Error("Stored Telegram update has an unexpected argument.");
      return { telegramUserId, command };
    case "create_order":
      if (!argument) throw new Error("Stored Telegram order update is missing its service ID.");
      return { telegramUserId, command, serviceId: argument };
    case "order_status":
      if (!argument) throw new Error("Stored Telegram status update is missing its order ID.");
      return { telegramUserId, command, orderId: argument };
    case "wallet_address":
      if (argument === null || argument.length > 128) {
        throw new Error("Stored Telegram wallet-address update is malformed.");
      }
      return { telegramUserId, command, address: argument };
    case "link":
      if (!argument || !/^[0-9a-f]{64}$/.test(argument)) {
        throw new Error("Stored Telegram link update has a malformed challenge hash.");
      }
      return { telegramUserId, command, challengeHash: argument };
    case "send_qor": {
      if (!argument) throw new Error("Stored Telegram transfer update is missing its arguments.");
      let details: unknown;
      try {
        details = JSON.parse(argument);
      } catch {
        throw new Error("Stored Telegram transfer update is malformed.");
      }
      if (
        details === null ||
        typeof details !== "object" ||
        Array.isArray(details) ||
        typeof (details as Record<string, unknown>).recipientUsername !== "string" ||
        !/^[a-z][a-z0-9_]{4,31}$/.test((details as Record<string, unknown>).recipientUsername as string) ||
        typeof (details as Record<string, unknown>).amountBaseUnits !== "string" ||
        !/^[1-9]\d{0,77}$/.test((details as Record<string, unknown>).amountBaseUnits as string) ||
        Object.keys(details).length !== 2
      ) {
        throw new Error("Stored Telegram transfer update is malformed.");
      }
      return {
        telegramUserId,
        command,
        recipientUsername: (details as { recipientUsername: string }).recipientUsername,
        amountBaseUnits: (details as { amountBaseUnits: string }).amountBaseUnits,
      };
    }
    case "callback": {
      if (!argument) throw new Error("Stored Telegram callback update is missing its arguments.");
      const separator = argument.lastIndexOf("|");
      const callbackQueryId = argument.slice(0, separator);
      const action = argument.slice(separator + 1);
      if (!requireTelegramCallbackId(callbackQueryId) || !isTelegramMenuAction(action)) {
        throw new Error("Stored Telegram callback update is malformed.");
      }
      return { telegramUserId, command, callbackQueryId, action };
    }
    default:
      throw new Error("Stored Telegram update has an unknown command.");
  }
}

function telegramResponseFromJson(value: string): TelegramUpdateResponse {
  const response: unknown = JSON.parse(value);
  if (
    response === null ||
    typeof response !== "object" ||
    Array.isArray(response) ||
    typeof (response as Record<string, unknown>).text !== "string" ||
    ((response as Record<string, unknown>).text as string).length > TELEGRAM_UPDATE_RESULT_MAX_LENGTH ||
    Object.keys(response).length !== 1
  ) {
    throw new Error("Stored Telegram update response is malformed.");
  }
  return { text: (response as { text: string }).text };
}

function telegramUpdateFromRow(row: TelegramUpdateRow): TelegramUpdateRecord {
  return {
    updateId: row.update_id,
    payload: telegramPayloadFromColumns(row.command, row.telegram_user_id, row.argument),
    receivedAt: row.received_at,
    processingState: row.processing_state,
    processedAt: row.processed_at,
    deliveredAt: row.delivered_at,
    response: row.result_json === null ? null : telegramResponseFromJson(row.result_json),
  };
}

function paymentAttemptFromRow(row: PaymentAttemptRow): PaymentAttemptRecord {
  return {
    id: row.id,
    paymentIntentId: row.payment_intent_id,
    userId: row.user_id,
    status: row.status,
    txHash: row.tx_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function transferIntentFromRow(row: TransferIntentRow): TransferIntentRecord {
  return {
    id: row.id,
    senderUserId: row.sender_user_id,
    senderTelegramId: row.sender_telegram_id,
    senderAddress: row.sender_address,
    recipientUserId: row.recipient_user_id,
    recipientTelegramId: row.recipient_telegram_id,
    recipientUsername: row.recipient_username,
    recipientAddress: row.recipient_address,
    amountBaseUnits: row.amount_base_units,
    denom: row.denom,
    chainId: row.chain_id,
    memo: row.memo,
    checkoutTokenHash: row.checkout_token_hash,
    status: row.status,
    txHash: row.tx_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    confirmedAt: row.confirmed_at,
    verifiedAt: row.verified_at,
    failedAt: row.failed_at,
  };
}

function transferAttemptFromRow(row: TransferAttemptRow): TransferAttemptRecord {
  return {
    id: row.id,
    transferId: row.transfer_id,
    userId: row.user_id,
    status: row.status,
    txHash: row.tx_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function fulfilmentFromRow(row: FulfilmentRow): FulfilmentRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    category: row.category,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pendingAt: row.pending_at,
    nextAttemptAt: row.next_attempt_at,
    claimToken: row.claim_token,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    claimExpiresAt: row.claim_expires_at,
    activeAttemptId: row.active_attempt_id,
    succeededAt: row.succeeded_at,
    failedAt: row.failed_at,
    unknownAt: row.unknown_at,
  };
}

function fulfilmentAttemptFromRow(row: FulfilmentAttemptRow): FulfilmentAttemptRecord {
  return {
    id: row.id,
    fulfilmentId: row.fulfilment_id,
    attemptNumber: row.attempt_number,
    workerId: row.worker_id,
    claimToken: row.claim_token,
    status: row.status,
    startedAt: row.started_at,
    operationStartedAt: row.operation_started_at,
    finishedAt: row.finished_at,
    errorClass: row.error_class,
    errorCode: row.error_code,
    errorMessage: row.error_message,
  };
}

function fulfilmentEventFromRow(row: FulfilmentEventRow): FulfilmentEventRecord {
  return {
    id: row.id,
    fulfilmentId: row.fulfilment_id,
    attemptId: row.attempt_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actor: row.actor,
    reason: row.reason,
    evidenceReference: row.evidence_reference,
    createdAt: row.created_at,
  };
}

function requireFulfilmentTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new FulfilmentStoreError("invalid-timestamp", `${label} must be a non-negative safe integer.`);
  }
}

function requireFulfilmentText(value: string, label: string, maxLength = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new FulfilmentStoreError("invalid-input", `${label} is invalid.`);
  }
  return value.trim();
}

function requireFulfilmentReason(value: string): string {
  return requireFulfilmentText(value, "Fulfilment audit reason", 1000);
}

function requireFulfilmentEvidenceReference(value: string | undefined): string | null {
  if (value === undefined) return null;
  const reference = requireFulfilmentText(value, "Evidence reference", 512);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(reference)) {
    throw new FulfilmentStoreError("invalid-input", "Evidence reference must be an opaque non-sensitive identifier.");
  }
  return reference;
}

function requireFulfilmentErrorLabel(value: string | undefined, label: string): string | null {
  if (value === undefined) return null;
  const result = requireFulfilmentText(value, label, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) {
    throw new FulfilmentStoreError("invalid-input", `${label} must be a non-sensitive classification label.`);
  }
  return result;
}

function requireFulfilmentLease(now: number, leaseMs: number): number {
  requireFulfilmentTimestamp(now, "Claim time");
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || now + leaseMs > Number.MAX_SAFE_INTEGER) {
    throw new FulfilmentStoreError("invalid-input", "Claim lease must have a positive safe duration.");
  }
  return now + leaseMs;
}

function orderFromRow(row: JoinedOrderRow): OrderRecord {
  return {
    id: row.order_id,
    userId: row.user_id,
    serviceId: row.service_id,
    serviceCode: row.service_code,
    serviceName: row.service_name,
    category: row.category,
    status: row.order_status,
    amountBaseUnits: row.order_amount_base_units,
    denom: row.order_denom,
    createdAt: row.order_created_at,
    updatedAt: row.order_updated_at,
    paymentIntent: {
      id: row.intent_id,
      orderId: row.order_id,
      userId: row.user_id,
      recipient: row.intent_recipient,
      denom: row.intent_denom,
      amountBaseUnits: row.intent_amount_base_units,
      chainId: row.chain_id,
      memo: row.memo,
      createdAt: row.intent_created_at,
      expiresAt: row.expires_at,
      senderAddress: row.sender_address,
      status: row.intent_status,
      txHash: row.tx_hash,
    },
  };
}

const ORDER_SELECT = `
  SELECT
    o.id AS order_id,
    o.user_id,
    o.service_id,
    s.code AS service_code,
    s.name AS service_name,
    o.category,
    o.status AS order_status,
    o.amount_base_units AS order_amount_base_units,
    o.denom AS order_denom,
    o.created_at AS order_created_at,
    o.updated_at AS order_updated_at,
    p.id AS intent_id,
    p.recipient AS intent_recipient,
    p.denom AS intent_denom,
    p.amount_base_units AS intent_amount_base_units,
    p.chain_id,
    p.memo,
    p.created_at AS intent_created_at,
    p.expires_at,
    p.sender_address,
    p.status AS intent_status,
    p.tx_hash
  FROM orders o
  JOIN service_catalog s ON s.id = o.service_id
  JOIN payment_intents p ON p.order_id = o.id
`;

export class PaymentStore {
  private readonly db: InstanceType<typeof Database>;

  constructor(filename = ":memory:") {
    if (filename !== ":memory:") {
      const absolutePath = resolve(filename);
      mkdirSync(dirname(absolutePath), { recursive: true });
      filename = absolutePath;
    }

    this.db = new Database(filename);
    this.db.pragma("foreign_keys = ON");
    try {
      applyMigrations(this.db);
    } catch (cause) {
      this.db.close();
      throw cause;
    }
  }

  createWebSession(now: number): NewWebSession {
    const userId = randomUUID();
    const identityId = randomUUID();
    const sessionId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const expiresAt = now + WEB_SESSION_LIFETIME_MS;
    const operation = this.db.transaction(() => {
      this.db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").run(userId, now);
      this.db
        .prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
           VALUES (?, ?, 'web', ?, ?)`,
        )
        .run(identityId, userId, userId, now);
      this.db
        .prepare(
          `INSERT INTO web_sessions (id, user_id, token_hash, csrf_token, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(sessionId, userId, sha256(token), csrfToken, now, expiresAt);
    });
    operation();
    return { token, userId, csrfToken, expiresAt };
  }

  getWebSession(token: string, now: number): WebSessionRecord | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const row = this.db
      .prepare(
        `SELECT user_id, csrf_token, expires_at
         FROM web_sessions
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(sha256(token), now) as
      | { user_id: string; csrf_token: string; expires_at: number }
      | undefined;
    if (!row) return undefined;
    return { userId: row.user_id, csrfToken: row.csrf_token, expiresAt: row.expires_at };
  }

  createTelegramLinkChallenge(userId: string, challengeHash: string, now: number): { expiresAt: number } {
    requireTimestamp(now, "Creation time");
    const normalizedHash = requireChallengeHash(challengeHash);
    const expiresAt = now + TELEGRAM_LINK_CHALLENGE_LIFETIME_MS;
    requireTimestamp(expiresAt, "Expiration time");
    const operation = this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) {
        throw new TelegramStoreError("user-not-found", "Web user was not found.");
      }
      if (
        this.db
          .prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'telegram'")
          .get(userId)
      ) {
        throw new StoreConflictError("identity-already-linked", "This user already has a Telegram identity.");
      }
      const activeChallenges = this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM telegram_link_challenges
           WHERE user_id = ? AND expires_at > ?`,
        )
        .get(userId, now) as { count: number };
      if (activeChallenges.count >= MAX_ACTIVE_TELEGRAM_LINK_CHALLENGES) {
        throw new TelegramStoreError(
          "rate-limited",
          "Too many active Telegram link challenges. Wait for one to expire before trying again.",
        );
      }
      this.db
        .prepare(
          `INSERT INTO telegram_link_challenges
            (challenge_hash, user_id, created_at, expires_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(normalizedHash, userId, now, expiresAt);
    });
    operation.immediate();
    return { expiresAt };
  }

  consumeTelegramLinkChallenge(challengeHash: string, telegramUserId: string, now: number): string {
    const normalizedHash = requireChallengeHash(challengeHash);
    const subject = requireTelegramUserId(telegramUserId);
    requireTimestamp(now, "Consumption time");
    const operation = this.db.transaction(() => {
      const challenge = this.db
        .prepare(
          `SELECT user_id, created_at, expires_at, consumed_at
           FROM telegram_link_challenges WHERE challenge_hash = ?`,
        )
        .get(normalizedHash) as
        | { user_id: string; created_at: number; expires_at: number; consumed_at: number | null }
        | undefined;
      if (
        !challenge ||
        challenge.consumed_at !== null ||
        challenge.created_at > now ||
        challenge.expires_at <= now
      ) {
        throw new TelegramStoreError(
          "link-challenge-invalid",
          "Telegram link challenge is invalid, expired, or already consumed.",
        );
      }

      const existingUserIdentity = this.db
        .prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'telegram'")
        .get(challenge.user_id);
      if (existingUserIdentity) {
        throw new StoreConflictError("identity-already-linked", "This user already has a Telegram identity.");
      }
      const existingTelegramIdentity = this.db
        .prepare("SELECT 1 FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
        .get(subject);
      if (existingTelegramIdentity) {
        throw new StoreConflictError("identity-already-linked", "This Telegram identity is already linked.");
      }

      this.db
        .prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
           VALUES (?, ?, 'telegram', ?, ?)`,
        )
        .run(randomUUID(), challenge.user_id, subject, now);
      const consumed = this.db
        .prepare(
          `UPDATE telegram_link_challenges
           SET consumed_at = ?
           WHERE challenge_hash = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(now, normalizedHash, now);
      if (consumed.changes !== 1) {
        throw new TelegramStoreError(
          "link-challenge-invalid",
          "Telegram link challenge is invalid, expired, or already consumed.",
        );
      }
      return challenge.user_id;
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new StoreConflictError("identity-already-linked", "This Telegram identity is already linked.");
      }
      throw cause;
    }
  }

  getUserIdByTelegramSubject(telegramUserId: string): string | undefined {
    const subject = requireTelegramUserId(telegramUserId);
    const row = this.db
      .prepare("SELECT user_id FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
      .get(subject) as { user_id: string } | undefined;
    return row?.user_id;
  }

  getTelegramAccountByUsername(username: string): TelegramUsernameAccountRecord | undefined {
    const normalizedUsername = requireTelegramUsername(username);
    const row = this.db
      .prepare(
        `SELECT n.telegram_user_id, n.username, i.user_id, w.address, w.chain_id
         FROM telegram_usernames n
         LEFT JOIN user_identities i
           ON i.provider = 'telegram' AND i.provider_subject = n.telegram_user_id
         LEFT JOIN wallet_associations w ON w.user_id = i.user_id
         WHERE n.username = ? COLLATE NOCASE`,
      )
      .get(normalizedUsername) as
      | {
          telegram_user_id: string;
          username: string;
          user_id: string | null;
          address: string | null;
          chain_id: string | null;
        }
      | undefined;
    return row
      ? {
          telegramUserId: row.telegram_user_id,
          username: row.username,
          userId: row.user_id,
          walletAddress: row.address,
          chainId: row.chain_id,
        }
      : undefined;
  }

  getTelegramWalletAddress(telegramUserId: string): string | undefined {
    const subject = requireTelegramUserId(telegramUserId);
    const row = this.db
      .prepare("SELECT address FROM telegram_wallet_addresses WHERE telegram_user_id = ?")
      .get(subject) as { address: string } | undefined;
    return row?.address;
  }

  private upsertTelegramUsername(
    telegramUserId: string,
    username: string | null,
    updateId: number,
    updatedAt: number,
  ): void {
    const current = this.db
      .prepare("SELECT last_update_id FROM telegram_usernames WHERE telegram_user_id = ?")
      .get(telegramUserId) as { last_update_id: number } | undefined;
    if (current && current.last_update_id >= updateId) return;

    if (username === null) {
      this.db
        .prepare("DELETE FROM telegram_usernames WHERE telegram_user_id = ? AND last_update_id < ?")
        .run(telegramUserId, updateId);
      return;
    }

    const occupied = this.db
      .prepare(
        `SELECT telegram_user_id, last_update_id FROM telegram_usernames
         WHERE username = ? COLLATE NOCASE`,
      )
      .get(username) as { telegram_user_id: string; last_update_id: number } | undefined;
    if (occupied && occupied.telegram_user_id !== telegramUserId) {
      if (occupied.last_update_id >= updateId) return;
      this.db
        .prepare("DELETE FROM telegram_usernames WHERE telegram_user_id = ?")
        .run(occupied.telegram_user_id);
    }

    this.db
      .prepare(
        `INSERT INTO telegram_usernames (telegram_user_id, username, last_update_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET
           username = excluded.username,
           last_update_id = excluded.last_update_id,
           updated_at = excluded.updated_at
         WHERE excluded.last_update_id > telegram_usernames.last_update_id`,
      )
      .run(telegramUserId, username, updateId, updatedAt);
  }

  createTransferIntent(input: {
    id: string;
    senderTelegramId: string;
    recipientUsername: string;
    amountBaseUnits: string;
    denom: string;
    chainId: string;
    memo: string;
    checkoutTokenHash: string;
    createdAt: number;
    expiresAt: number;
  }): TransferIntentRecord {
    const senderTelegramId = requireTelegramUserId(input.senderTelegramId);
    const recipientUsername = requireTelegramUsername(input.recipientUsername);
    requireTimestamp(input.createdAt, "Transfer creation time");
    requireTimestamp(input.expiresAt, "Transfer expiry time");
    if (
      !/^[0-9a-f-]{36}$/i.test(input.id) ||
      !/^[1-9]\d{0,77}$/.test(input.amountBaseUnits) ||
      input.denom !== "uqor" ||
      input.chainId !== "qorechain-diana" ||
      !/^qdefai-transfer-[0-9a-f]{32}$/.test(input.memo) ||
      !/^[0-9a-f]{64}$/.test(input.checkoutTokenHash) ||
      input.expiresAt <= input.createdAt
    ) {
      throw new TransferStoreError("invalid-input", "Transfer intent fields are malformed.");
    }

    const operation = this.db.transaction(() => {
      const sender = this.db
        .prepare(
          `SELECT i.user_id, i.provider_subject AS telegram_user_id, w.address, w.chain_id
           FROM user_identities i
           LEFT JOIN wallet_associations w ON w.user_id = i.user_id
           WHERE i.provider = 'telegram' AND i.provider_subject = ?`,
        )
        .get(senderTelegramId) as
        | { user_id: string; telegram_user_id: string; address: string | null; chain_id: string | null }
        | undefined;
      if (!sender) throw new TransferStoreError("sender-not-linked", "Link your Telegram account to QDefAI first.");
      if (!sender.address || sender.chain_id !== input.chainId) {
        throw new TransferStoreError("sender-wallet-missing", "Authorize a QoreX wallet on QDefAI before sending QOR.");
      }

      const recipient = this.db
        .prepare(
          `SELECT n.telegram_user_id, n.username, i.user_id, w.address, w.chain_id
           FROM telegram_usernames n
           LEFT JOIN user_identities i
             ON i.provider = 'telegram' AND i.provider_subject = n.telegram_user_id
           LEFT JOIN wallet_associations w ON w.user_id = i.user_id
           WHERE n.username = ? COLLATE NOCASE`,
        )
        .get(recipientUsername) as
        | {
            telegram_user_id: string;
            username: string;
            user_id: string | null;
            address: string | null;
            chain_id: string | null;
          }
        | undefined;
      if (!recipient?.user_id) {
        throw new TransferStoreError("recipient-not-found", "That Telegram username is not linked to a QDefAI account.");
      }
      if (!recipient.address || recipient.chain_id !== input.chainId) {
        throw new TransferStoreError("recipient-wallet-missing", "That Telegram user has no verified QoreX wallet.");
      }
      if (sender.user_id === recipient.user_id || senderTelegramId === recipient.telegram_user_id) {
        throw new TransferStoreError("self-transfer", "You cannot send QOR to your own Telegram account.");
      }

      this.db
        .prepare(
          `UPDATE transfer_intents
           SET status = 'failed', failed_at = ?
           WHERE sender_user_id = ? AND status IN ('pending', 'confirmed') AND expires_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM transfer_attempts a
               WHERE a.transfer_id = transfer_intents.id
                 AND a.status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                                  'hash_recorded', 'pending', 'rejected')
             )`,
        )
        .run(input.createdAt, sender.user_id, input.createdAt);
      const activeTransfer = this.db
        .prepare(
          `SELECT 1 FROM transfer_intents
           WHERE sender_user_id = ? AND status IN ('pending', 'confirmed')
           LIMIT 1`,
        )
        .get(sender.user_id);
      if (activeTransfer) {
        throw new TransferStoreError(
          "transfer-active",
          "Another QOR transfer is awaiting confirmation or reconciliation.",
        );
      }

      this.db
        .prepare(
          `INSERT INTO transfer_intents
            (id, sender_user_id, sender_telegram_id, sender_address,
             recipient_user_id, recipient_telegram_id, recipient_username, recipient_address,
             amount_base_units, denom, chain_id, memo, checkout_token_hash, status,
             created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          input.id,
          sender.user_id,
          senderTelegramId,
          sender.address,
          recipient.user_id,
          recipient.telegram_user_id,
          recipient.username,
          recipient.address,
          input.amountBaseUnits,
          input.denom,
          input.chainId,
          input.memo,
          input.checkoutTokenHash.toLowerCase(),
          input.createdAt,
          input.expiresAt,
        );
      return this.requireTransferIntent(input.id);
    });

    try {
      return transferIntentFromRow(operation.immediate());
    } catch (cause) {
      if (cause instanceof TransferStoreError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new TransferStoreError("transfer-active", "A transfer with these active terms already exists.");
      }
      throw cause;
    }
  }

  getTransferIntentForUser(transferId: string, userId: string): TransferIntentRecord | undefined {
    if (!/^[0-9a-f-]{36}$/i.test(transferId)) return undefined;
    const row = this.db
      .prepare("SELECT * FROM transfer_intents WHERE id = ? AND sender_user_id = ?")
      .get(transferId, userId) as TransferIntentRow | undefined;
    return row ? transferIntentFromRow(row) : undefined;
  }

  getTransferIntentByCheckoutToken(
    userId: string,
    checkoutTokenHash: string,
  ): TransferIntentRecord | undefined {
    if (!/^[0-9a-f]{64}$/i.test(checkoutTokenHash)) return undefined;
    const row = this.db
      .prepare(
        "SELECT * FROM transfer_intents WHERE sender_user_id = ? AND checkout_token_hash = ?",
      )
      .get(userId, checkoutTokenHash.toLowerCase()) as TransferIntentRow | undefined;
    return row ? transferIntentFromRow(row) : undefined;
  }

  confirmTransferIntent(
    userId: string,
    checkoutTokenHash: string,
    now: number,
  ): TransferIntentRecord {
    requireTimestamp(now, "Transfer confirmation time");
    const operation = this.db.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT * FROM transfer_intents WHERE sender_user_id = ? AND checkout_token_hash = ?",
        )
        .get(userId, checkoutTokenHash.toLowerCase()) as TransferIntentRow | undefined;
      if (!row) throw new TransferStoreError("not-found", "Transfer request was not found.");
      if (row.status === "verified" || row.status === "confirmed") return row;
      if (row.status === "failed") throw new TransferStoreError("invalid-state", "This transfer cannot be approved.");
      if (now < row.created_at) {
        throw new TransferStoreError("invalid-input", "Transfer confirmation time is invalid.");
      }
      if (row.expires_at <= now) {
        this.db
          .prepare(
            `UPDATE transfer_intents             SET status = 'failed', failed_at = MAX(created_at, ?)
             WHERE id = ? AND status IN ('pending', 'confirmed')`,
          )
          .run(now, row.id);
        return this.requireTransferIntent(row.id);
      }

      const currentWallets = this.db
        .prepare(
          `SELECT
             (SELECT address FROM wallet_associations WHERE user_id = ?) AS sender_address,
             (SELECT chain_id FROM wallet_associations WHERE user_id = ?) AS sender_chain,
             (SELECT address FROM wallet_associations WHERE user_id = ?) AS recipient_address,
             (SELECT chain_id FROM wallet_associations WHERE user_id = ?) AS recipient_chain`,
        )
        .get(row.sender_user_id, row.sender_user_id, row.recipient_user_id, row.recipient_user_id) as
        | {
            sender_address: string | null;
            sender_chain: string | null;
            recipient_address: string | null;
            recipient_chain: string | null;
          }
        | undefined;
      if (
        !currentWallets ||
        currentWallets.sender_address !== row.sender_address ||
        currentWallets.sender_chain !== row.chain_id ||
        currentWallets.recipient_address !== row.recipient_address ||
        currentWallets.recipient_chain !== row.chain_id
      ) {
        this.db
          .prepare(
            `UPDATE transfer_intents             SET status = 'failed', failed_at = MAX(created_at, ?)
             WHERE id = ? AND status IN ('pending', 'confirmed')`,
          )
          .run(now, row.id);
        return this.requireTransferIntent(row.id);
      }

      if (row.status === "pending") {
        this.db
          .prepare(
            `UPDATE transfer_intents SET status = 'confirmed', confirmed_at = ?
             WHERE id = ? AND sender_user_id = ? AND status = 'pending'`,
          )
          .run(now, row.id, userId);
      }
      return this.requireTransferIntent(row.id);
    });
    return transferIntentFromRow(operation.immediate());
  }

  getTransferAttemptForIntent(
    transferId: string,
    userId: string,
    attemptId: string,
  ): TransferAttemptRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, transfer_id, user_id, status, tx_hash, created_at, updated_at
         FROM transfer_attempts WHERE id = ? AND transfer_id = ? AND user_id = ?`,
      )
      .get(attemptId, transferId, userId) as TransferAttemptRow | undefined;
    return row ? transferAttemptFromRow(row) : undefined;
  }

  getCurrentTransferAttempt(transferId: string, userId: string): TransferAttemptRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, transfer_id, user_id, status, tx_hash, created_at, updated_at
         FROM transfer_attempts
         WHERE transfer_id = ? AND user_id = ?
         ORDER BY created_at DESC, id LIMIT 1`,
      )
      .get(transferId, userId) as TransferAttemptRow | undefined;
    return row ? transferAttemptFromRow(row) : undefined;
  }

  reserveTransferAttempt(
    attemptId: string,
    transferId: string,
    userId: string,
    now: number,
  ): { attempt: TransferAttemptRecord; created: boolean } {
    requireTimestamp(now, "Transfer-attempt reservation time");
    const operation = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM transfer_attempts WHERE id = ?")
        .get(attemptId) as TransferAttemptRow | undefined;
      if (existing) {
        if (existing.transfer_id !== transferId || existing.user_id !== userId) {
          throw new TransferStoreError("attempt-exists", "Transfer attempt ID is already in use.");
        }
        return { attempt: transferAttemptFromRow(existing), created: false };
      }

      const transfer = this.getTransferIntentForUser(transferId, userId);
      if (!transfer || transfer.status !== "confirmed") {
        throw new TransferStoreError("invalid-state", "Explicitly approve the transfer before starting QoreX.");
      }
      if (transfer.expiresAt <= now) {
        throw new TransferStoreError("expired", "This transfer checkout has expired.");
      }
      const unresolved = this.db
        .prepare(
          `SELECT 1
           WHERE EXISTS (
             SELECT 1 FROM payment_attempts
             WHERE user_id = ? AND status IN
               ('reserved', 'broadcasting', 'broadcast_unknown', 'hash_recorded', 'pending', 'rejected')
           )
           OR EXISTS (
             SELECT 1 FROM transfer_attempts
             WHERE user_id = ? AND status IN
               ('reserved', 'broadcasting', 'broadcast_unknown', 'hash_recorded', 'pending', 'rejected')
           )`,
        )
        .get(userId, userId);
      if (unresolved) {
        throw new TransferStoreError("attempt-exists", "Another payment or transfer attempt needs reconciliation first.");
      }

      this.db
        .prepare(
          `INSERT INTO transfer_attempts
            (id, transfer_id, user_id, status, tx_hash, created_at, updated_at)
           VALUES (?, ?, ?, 'reserved', NULL, ?, ?)`,
        )
        .run(attemptId, transferId, userId, now, now);
      const row = this.db
        .prepare("SELECT * FROM transfer_attempts WHERE id = ?")
        .get(attemptId) as TransferAttemptRow;
      return { attempt: transferAttemptFromRow(row), created: true };
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof TransferStoreError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new TransferStoreError("attempt-exists", "Another transfer attempt needs reconciliation first.");
      }
      throw cause;
    }
  }

  startTransferAttempt(
    transferId: string,
    userId: string,
    attemptId: string,
    now: number,
  ): { attempt: TransferAttemptRecord; started: boolean } {
    requireTimestamp(now, "Transfer broadcast time");
    const operation = this.db.transaction(() => {
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!attempt) throw new TransferStoreError("attempt-not-found", "Transfer attempt was not found.");
      if (attempt.status !== "reserved") return { attempt, started: false };
      const transfer = this.getTransferIntentForUser(transferId, userId);
      if (!transfer || transfer.status !== "confirmed") {
        throw new TransferStoreError("invalid-state", "Transfer is not eligible for broadcast.");
      }
      if (transfer.expiresAt <= now) {
        throw new TransferStoreError("expired", "This transfer checkout has expired.");
      }
      const changed = this.db
        .prepare(
          `UPDATE transfer_attempts SET status = 'broadcasting', updated_at = ?
           WHERE id = ? AND transfer_id = ? AND user_id = ? AND status = 'reserved'`,
        )
        .run(now, attemptId, transferId, userId);
      const updated = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!updated) throw new Error("Transfer attempt disappeared while starting broadcast.");
      return { attempt: updated, started: changed.changes === 1 };
    });
    return operation.immediate();
  }

  markTransferAttemptUnknown(
    transferId: string,
    userId: string,
    attemptId: string,
    now: number,
  ): TransferAttemptRecord {
    requireTimestamp(now, "Unknown transfer outcome time");
    const operation = this.db.transaction(() => {
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!attempt) throw new TransferStoreError("attempt-not-found", "Transfer attempt was not found.");
      if (attempt.status === "broadcast_unknown") return attempt;
      if (attempt.status !== "broadcasting") {
        if (["hash_recorded", "pending", "rejected", "verified", "released"].includes(attempt.status)) {
          return attempt;
        }
        throw new TransferStoreError("invalid-state", "Transfer attempt has not entered broadcast.");
      }
      this.db
        .prepare(
          `UPDATE transfer_attempts SET status = 'broadcast_unknown', updated_at = ?
           WHERE id = ? AND transfer_id = ? AND user_id = ? AND status = 'broadcasting'`,
        )
        .run(now, attemptId, transferId, userId);
      const updated = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!updated) throw new Error("Transfer attempt disappeared while recording an unknown outcome.");
      return updated;
    });
    return operation.immediate();
  }

  releaseReservedTransferAttempt(
    transferId: string,
    userId: string,
    attemptId: string,
    now: number,
  ): TransferAttemptRecord {
    requireTimestamp(now, "Transfer reservation release time");
    const operation = this.db.transaction(() => {
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!attempt) throw new TransferStoreError("attempt-not-found", "Transfer attempt was not found.");
      if (attempt.status === "released") return attempt;
      if (attempt.status !== "reserved" || attempt.txHash !== null) {
        throw new TransferStoreError(
          "invalid-state",
          "Only a transfer reservation that has not entered broadcast can be released.",
        );
      }
      this.db
        .prepare(
          `UPDATE transfer_attempts SET status = 'released', updated_at = ?
           WHERE id = ? AND transfer_id = ? AND user_id = ? AND status = 'reserved' AND tx_hash IS NULL`,
        )
        .run(now, attemptId, transferId, userId);
      const updated = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!updated) throw new Error("Transfer attempt disappeared while releasing reservation.");
      return updated;
    });
    return operation.immediate();
  }

  associateTransferAttemptHash(
    transferId: string,
    userId: string,
    attemptId: string,
    txHash: string,
    now: number,
  ): TransferAttemptRecord {
    requireTimestamp(now, "Transfer hash association time");
    const normalizedHash = txHash.trim().replace(/^0x/i, "").toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(normalizedHash)) {
      throw new TransferStoreError("invalid-input", "Transfer transaction hash is malformed.");
    }
    const operation = this.db.transaction(() => {
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!attempt) throw new TransferStoreError("attempt-not-found", "Transfer attempt was not found.");
      if (attempt.txHash !== null) {
        if (attempt.txHash !== normalizedHash) {
          throw new TransferStoreError("hash-conflict", "A different transaction hash is already associated with this transfer.");
        }
        return attempt;
      }
      if (attempt.status !== "broadcasting" && attempt.status !== "broadcast_unknown") {
        throw new TransferStoreError("invalid-state", "Transfer attempt is not awaiting a transaction hash.");
      }
      if (this.hasAcceptedHash(normalizedHash, undefined, attemptId)) {
        throw new TransferStoreError("transaction-used", "Transaction hash has already been accepted or associated.");
      }
      this.db
        .prepare(
          `UPDATE transfer_attempts
           SET status = 'hash_recorded', tx_hash = ?, updated_at = ?
           WHERE id = ? AND transfer_id = ? AND user_id = ? AND tx_hash IS NULL
             AND status IN ('broadcasting', 'broadcast_unknown')`,
        )
        .run(normalizedHash, now, attemptId, transferId, userId);
      this.db
        .prepare(
          `UPDATE transfer_intents SET tx_hash = ?
           WHERE id = ? AND sender_user_id = ? AND tx_hash IS NULL AND status = 'confirmed'`,
        )
        .run(normalizedHash, transferId, userId);
      const updated = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!updated) throw new Error("Transfer attempt disappeared while associating its hash.");
      return updated;
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof TransferStoreError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new TransferStoreError("transaction-used", "Transaction hash has already been associated.");
      }
      throw cause;
    }
  }

  updateTransferAttemptVerification(
    transferId: string,
    userId: string,
    attemptId: string,
    txHash: string,
    status: "pending" | "rejected",
    now: number,
  ): TransferAttemptRecord {
    requireTimestamp(now, "Transfer verification time");
    const operation = this.db.transaction(() => {
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!attempt) throw new TransferStoreError("attempt-not-found", "Transfer attempt was not found.");
      if (attempt.txHash !== txHash) {
        throw new TransferStoreError("hash-conflict", "Verification hash does not match the transfer attempt.");
      }
      if (attempt.status === "verified") return attempt;
      if (attempt.status === "released") {
        throw new TransferStoreError("invalid-state", "Released transfer attempts cannot be verified.");
      }
      this.db
        .prepare("UPDATE transfer_attempts SET status = ?, updated_at = ? WHERE id = ? AND tx_hash = ?")
        .run(status, now, attemptId, txHash);
      if (status === "rejected") {
        this.db
          .prepare(
            `UPDATE transfer_intents SET status = 'failed', failed_at = ?
             WHERE id = ? AND sender_user_id = ? AND status = 'confirmed'`,
          )
          .run(now, transferId, userId);
      }
      const updated = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!updated) throw new Error("Transfer attempt disappeared while recording verification.");
      return updated;
    });
    return operation.immediate();
  }

  acceptTransfer(
    transferId: string,
    userId: string,
    attemptId: string,
    txHash: string,
    verifiedAt: number,
  ): { transfer: TransferIntentRecord; accepted: boolean } {
    requireTimestamp(verifiedAt, "Transfer verification time");
    const operation = this.db.transaction(() => {
      const transfer = this.getTransferIntentForUser(transferId, userId);
      const attempt = this.getTransferAttemptForIntent(transferId, userId, attemptId);
      if (!transfer || !attempt) {
        throw new TransferStoreError("attempt-not-found", "Transfer or attempt was not found.");
      }
      if (transfer.status === "verified" && transfer.txHash === txHash && attempt.status === "verified") {
        return { transfer: transferIntentFromRow(this.requireTransferIntent(transferId)), accepted: false };
      }
      if (transfer.status !== "confirmed" || attempt.txHash !== txHash) {
        throw new TransferStoreError("invalid-state", "Transfer is not eligible for verification acceptance.");
      }
      if (this.hasAcceptedHash(txHash, undefined, attemptId)) {
        throw new TransferStoreError("transaction-used", "Transaction hash has already been accepted or associated.");
      }
      const changed = this.db
        .prepare(
          `UPDATE transfer_intents SET status = 'verified', verified_at = ?, tx_hash = ?
           WHERE id = ? AND sender_user_id = ? AND status = 'confirmed' AND tx_hash = ?`,
        )
        .run(verifiedAt, txHash, transferId, userId, txHash);
      if (changed.changes !== 1) {
        throw new TransferStoreError("invalid-state", "Transfer changed before verification could be recorded.");
      }
      this.db
        .prepare(
          `UPDATE transfer_attempts SET status = 'verified', updated_at = ?
           WHERE id = ? AND transfer_id = ? AND user_id = ? AND tx_hash = ?`,
        )
        .run(verifiedAt, attemptId, transferId, userId, txHash);
      return { transfer: transferIntentFromRow(this.requireTransferIntent(transferId)), accepted: true };
    });
    return operation.immediate();
  }

  createTelegramPairingSession(
    id: string,
    tokenHash: string,
    telegramUserId: string,
    now: number,
  ): TelegramPairingSessionRecord {
    const subject = requireTelegramUserId(telegramUserId);
    requireTimestamp(now, "Pairing creation time");
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      throw new WalletAssociationStoreError("invalid-input", "Telegram pairing ID is malformed.");
    }
    const normalizedHash = requireChallengeHash(tokenHash);
    const expiresAt = now + TELEGRAM_PAIRING_SESSION_LIFETIME_MS;
    const operation = this.db.transaction(() => {
      if (
        this.db
          .prepare("SELECT 1 FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
          .get(subject)
      ) {
        throw new WalletAssociationStoreError(
          "identity-already-linked",
          "This Telegram identity is already linked to QDefAI.",
        );
      }
      const active = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM telegram_pairing_sessions
           WHERE telegram_user_id = ? AND consumed_at IS NULL
             AND cancelled_at IS NULL AND expires_at > ?`,
        )
        .get(subject, now) as { count: number };
      if (active.count >= MAX_ACTIVE_TELEGRAM_PAIRING_SESSIONS) {
        throw new WalletAssociationStoreError(
          "rate-limited",
          "Too many active Telegram pairing sessions. Try again after one expires.",
        );
      }
      this.db
        .prepare(
          `INSERT INTO telegram_pairing_sessions
            (id, token_hash, telegram_user_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, normalizedHash, subject, now, expiresAt);
      return {
        id,
        telegramUserId: subject,
        createdAt: now,
        expiresAt,
        consumedAt: null,
        cancelledAt: null,
        userId: null,
      };
    });
    return operation.immediate();
  }

  getPendingTelegramPairingSession(
    tokenHash: string,
    now: number,
  ): TelegramPairingSessionRecord {
    const normalizedHash = requireChallengeHash(tokenHash);
    requireTimestamp(now, "Pairing lookup time");
    const row = this.db
      .prepare(
        `SELECT id, telegram_user_id, created_at, expires_at, consumed_at, cancelled_at, user_id
         FROM telegram_pairing_sessions WHERE token_hash = ?`,
      )
      .get(normalizedHash) as
      | {
          id: string;
          telegram_user_id: string;
          created_at: number;
          expires_at: number;
          consumed_at: number | null;
          cancelled_at: number | null;
          user_id: string | null;
        }
      | undefined;
    if (
      !row ||
      row.consumed_at !== null ||
      row.cancelled_at !== null ||
      row.created_at > now ||
      row.expires_at <= now
    ) {
      throw new WalletAssociationStoreError(
        "pairing-invalid",
        "Telegram pairing is invalid, expired, or already used.",
      );
    }
    if (
      this.db
        .prepare("SELECT 1 FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
        .get(row.telegram_user_id)
    ) {
      throw new WalletAssociationStoreError(
        "identity-already-linked",
        "This Telegram identity is already linked to QDefAI.",
      );
    }
    return {
      id: row.id,
      telegramUserId: row.telegram_user_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      consumedAt: row.consumed_at,
      cancelledAt: row.cancelled_at,
      userId: row.user_id,
    };
  }

  cancelTelegramPairingSession(tokenHash: string, now: number): void {
    const normalizedHash = requireChallengeHash(tokenHash);
    requireTimestamp(now, "Pairing cancellation time");
    const cancelled = this.db
      .prepare(
        `UPDATE telegram_pairing_sessions SET cancelled_at = ?
         WHERE token_hash = ? AND consumed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?`,
      )
      .run(now, normalizedHash, now);
    if (cancelled.changes !== 1) {
      throw new WalletAssociationStoreError(
        "pairing-invalid",
        "Telegram pairing is invalid, expired, or already used.",
      );
    }
  }

  getWalletAssociation(userId: string): WalletAssociationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT user_id, address, chain_id, verified_at, verification_method
         FROM wallet_associations WHERE user_id = ?`,
      )
      .get(userId) as
      | {
          user_id: string;
          address: string;
          chain_id: "qorechain-diana";
          verified_at: number;
          verification_method: "qorex-sign-arbitrary-qoresign";
        }
      | undefined;
    return row
      ? {
          userId: row.user_id,
          address: row.address,
          chainId: row.chain_id,
          verifiedAt: row.verified_at,
          verificationMethod: row.verification_method,
        }
      : undefined;
  }

  createWalletAssociationChallenge(input: {
    id: string;
    userId: string;
    address: string;
    chainId: string;
    domain: string;
    purpose: string;
    nonce: string;
    message: string;
    pairingSessionId: string | null;
    issuedAt: number;
    expiresAt: number;
  }): WalletAssociationChallengeRecord {
    requireWalletChallengeInput(input);
    const operation = this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM users WHERE id = ?").get(input.userId)) {
        throw new WalletAssociationStoreError("user-not-found", "QDefAI account was not found.");
      }
      if (input.pairingSessionId) {
        const pairing = this.db
          .prepare(
            `SELECT telegram_user_id, created_at, expires_at, consumed_at, cancelled_at, user_id
             FROM telegram_pairing_sessions WHERE id = ?`,
          )
          .get(input.pairingSessionId) as
          | {
              telegram_user_id: string;
              created_at: number;
              expires_at: number;
              consumed_at: number | null;
              cancelled_at: number | null;
              user_id: string | null;
            }
          | undefined;
        if (
          !pairing ||
          pairing.consumed_at !== null ||
          pairing.cancelled_at !== null ||
          pairing.user_id !== null ||
          pairing.created_at > input.issuedAt ||
          pairing.expires_at <= input.issuedAt
        ) {
          throw new WalletAssociationStoreError(
            "pairing-invalid",
            "Telegram pairing is invalid, expired, or already used.",
          );
        }
        if (
          this.db
            .prepare("SELECT 1 FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
            .get(pairing.telegram_user_id)
        ) {
          throw new WalletAssociationStoreError(
            "identity-already-linked",
            "This Telegram identity is already linked to QDefAI.",
          );
        }
      }
      const active = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM wallet_association_challenges
           WHERE user_id = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .get(input.userId, input.issuedAt) as { count: number };
      if (active.count >= MAX_ACTIVE_WALLET_ASSOCIATION_CHALLENGES) {
        throw new WalletAssociationStoreError(
          "rate-limited",
          "Too many active wallet authorization requests. Wait for one to expire.",
        );
      }
      const previous = this.db
        .prepare("SELECT address FROM wallet_associations WHERE user_id = ?")
        .get(input.userId) as { address: string } | undefined;
      this.db
        .prepare(
          `INSERT INTO wallet_association_challenges
            (id, user_id, address, chain_id, domain, purpose, nonce, message,
             pairing_session_id, previous_address, issued_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.userId,
          input.address,
          input.chainId,
          input.domain,
          input.purpose,
          input.nonce,
          input.message,
          input.pairingSessionId,
          previous?.address ?? null,
          input.issuedAt,
          input.expiresAt,
        );
      return {
        ...input,
        previousAddress: previous?.address ?? null,
        consumedAt: null,
      } as WalletAssociationChallengeRecord;
    });
    return operation.immediate();
  }

  getWalletAssociationChallenge(
    id: string,
    userId: string,
  ): WalletAssociationChallengeRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, user_id, address, chain_id, domain, purpose, nonce, message,
                pairing_session_id, previous_address, issued_at, expires_at, consumed_at
         FROM wallet_association_challenges WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId) as
      | {
          id: string;
          user_id: string;
          address: string;
          chain_id: "qorechain-diana";
          domain: string;
          purpose: "wallet_association";
          nonce: string;
          message: string;
          pairing_session_id: string | null;
          previous_address: string | null;
          issued_at: number;
          expires_at: number;
          consumed_at: number | null;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          userId: row.user_id,
          address: row.address,
          chainId: row.chain_id,
          domain: row.domain,
          purpose: row.purpose,
          nonce: row.nonce,
          message: row.message,
          pairingSessionId: row.pairing_session_id,
          previousAddress: row.previous_address,
          issuedAt: row.issued_at,
          expiresAt: row.expires_at,
          consumedAt: row.consumed_at,
        }
      : undefined;
  }

  completeWalletAssociationChallenge(
    challengeId: string,
    userId: string,
    now: number,
  ): { association: WalletAssociationRecord; telegramUserId: string | null } {
    requireOpaqueToken(challengeId, "Wallet challenge ID");
    requireTimestamp(now, "Wallet challenge completion time");
    const operation = this.db.transaction(() => {
      const challenge = this.getWalletAssociationChallenge(challengeId, userId);
      if (
        !challenge ||
        challenge.consumedAt !== null ||
        challenge.issuedAt > now ||
        challenge.expiresAt <= now
      ) {
        throw new WalletAssociationStoreError(
          "challenge-invalid",
          "Wallet authorization challenge is invalid, expired, or already used.",
        );
      }
      const current = this.getWalletAssociation(userId);
      if ((current?.address ?? null) !== challenge.previousAddress) {
        throw new WalletAssociationStoreError(
          "wallet-changed",
          "The wallet association changed while authorization was in progress. Start again.",
        );
      }
      const assigned = this.db
        .prepare("SELECT user_id FROM wallet_associations WHERE chain_id = ? AND address = ?")
        .get(challenge.chainId, challenge.address) as { user_id: string } | undefined;
      if (assigned && assigned.user_id !== userId) {
        throw new WalletAssociationStoreError(
          "wallet-already-associated",
          "This wallet is already associated with another QDefAI account.",
        );
      }

      let telegramUserId: string | null = null;
      if (challenge.pairingSessionId) {
        const pairing = this.db
          .prepare(
            `SELECT telegram_user_id, created_at, expires_at, consumed_at, cancelled_at, user_id
             FROM telegram_pairing_sessions WHERE id = ?`,
          )
          .get(challenge.pairingSessionId) as
          | {
              telegram_user_id: string;
              created_at: number;
              expires_at: number;
              consumed_at: number | null;
              cancelled_at: number | null;
              user_id: string | null;
            }
          | undefined;
        if (
          !pairing ||
          pairing.consumed_at !== null ||
          pairing.cancelled_at !== null ||
          pairing.user_id !== null ||
          pairing.created_at > now ||
          pairing.expires_at <= now
        ) {
          throw new WalletAssociationStoreError(
            "pairing-invalid",
            "Telegram pairing is invalid, expired, or already used.",
          );
        }
        if (
          this.db
            .prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'telegram'")
            .get(userId) ||
          this.db
            .prepare("SELECT 1 FROM user_identities WHERE provider = 'telegram' AND provider_subject = ?")
            .get(pairing.telegram_user_id)
        ) {
          throw new WalletAssociationStoreError(
            "identity-already-linked",
            "This Telegram identity or QDefAI account is already linked.",
          );
        }
        telegramUserId = pairing.telegram_user_id;
        this.db
          .prepare(
            `INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
             VALUES (?, ?, 'telegram', ?, ?)`,
          )
          .run(randomUUID(), userId, telegramUserId, now);
        const consumedPairing = this.db
          .prepare(
            `UPDATE telegram_pairing_sessions
             SET consumed_at = ?, user_id = ?
             WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`,
          )
          .run(now, userId, challenge.pairingSessionId, now);
        if (consumedPairing.changes !== 1) {
          throw new WalletAssociationStoreError(
            "pairing-invalid",
            "Telegram pairing is invalid, expired, or already used.",
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO wallet_associations
            (user_id, chain_id, address, verified_at, verification_method)
           VALUES (?, ?, ?, ?, 'qorex-sign-arbitrary-qoresign')
           ON CONFLICT(user_id) DO UPDATE SET
             chain_id = excluded.chain_id,
             address = excluded.address,
             verified_at = excluded.verified_at,
             verification_method = excluded.verification_method`,
        )
        .run(userId, challenge.chainId, challenge.address, now);
      const consumedChallenge = this.db
        .prepare(
          `UPDATE wallet_association_challenges
           SET consumed_at = ?
           WHERE id = ? AND user_id = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(now, challengeId, userId, now);
      if (consumedChallenge.changes !== 1) {
        throw new WalletAssociationStoreError(
          "challenge-invalid",
          "Wallet authorization challenge is invalid, expired, or already used.",
        );
      }
      const association = this.getWalletAssociation(userId);
      if (!association) throw new Error("Verified wallet association was not persisted.");
      return { association, telegramUserId };
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof WalletAssociationStoreError) throw cause;
      if (
        cause instanceof Error &&
        cause.message.includes("UNIQUE constraint failed: wallet_associations.chain_id, wallet_associations.address")
      ) {
        throw new WalletAssociationStoreError(
          "wallet-already-associated",
          "This wallet is already associated with another QDefAI account.",
        );
      }
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed: user_identities")) {
        throw new WalletAssociationStoreError(
          "identity-already-linked",
          "This Telegram identity or QDefAI account is already linked.",
        );
      }
      throw cause;
    }
  }

  setTelegramWalletAddress(telegramUserId: string, address: string, now: number): void {
    const subject = requireTelegramUserId(telegramUserId);
    requireTimestamp(now, "Wallet-address update time");
    if (typeof address !== "string" || address.trim().length === 0 || address.length > 128) {
      throw new TelegramStoreError("invalid-update", "Telegram wallet address is malformed.");
    }

    this.db
      .prepare(
        `INSERT INTO telegram_wallet_addresses (telegram_user_id, address, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET
           address = excluded.address,
           updated_at = MAX(telegram_wallet_addresses.updated_at, excluded.updated_at)`,
      )
      .run(subject, address, now, now);
  }

  persistTelegramUpdate(
    updateId: number,
    payload: NewTelegramUpdatePayload,
    receivedAt: number,
  ): { inserted: boolean; update: TelegramUpdateRecord } {
    if (!Number.isSafeInteger(updateId) || updateId < 0) {
      throw new TelegramStoreError("invalid-update-id", "Telegram update ID must be a non-negative safe integer.");
    }
    requireTimestamp(receivedAt, "Received time");
    const normalized = normalizedTelegramUpdate(payload);
    const operation = this.db.transaction(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO telegram_updates
            (update_id, telegram_user_id, command, argument, telegram_username,
             received_at, processing_state)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(
          updateId,
          normalized.telegramUserId,
          normalized.command,
          normalized.argument,
          normalized.telegramUsername,
          receivedAt,
        )
        .changes === 1;
      const row = this.db
        .prepare(
          `SELECT update_id, telegram_user_id, command, argument, telegram_username, received_at,
                  processing_state, processed_at, delivered_at, result_json
           FROM telegram_updates WHERE update_id = ?`,
        )
        .get(updateId) as TelegramUpdateRow | undefined;
      if (!row) throw new Error("Telegram update was not persisted.");
      if (
        row.telegram_user_id !== normalized.telegramUserId ||
        row.command !== normalized.command ||
        row.argument !== normalized.argument ||
        row.telegram_username !== normalized.telegramUsername
      ) {
        throw new TelegramStoreError(
          "update-conflict",
          "Telegram update ID was reused with different content.",
        );
      }
      if (inserted) {
        this.upsertTelegramUsername(
          normalized.telegramUserId,
          normalized.telegramUsername,
          updateId,
          receivedAt,
        );
      }
      return { inserted, update: telegramUpdateFromRow(row) };
    });
    return operation.immediate();
  }

  getPendingTelegramUpdates(limit = 100): TelegramUpdateRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new TelegramStoreError("invalid-update-limit", "Telegram update limit must be between 1 and 1000.");
    }
    const rows = this.db
      .prepare(
        `SELECT update_id, telegram_user_id, command, argument, telegram_username, received_at,
                processing_state, processed_at, delivered_at, result_json
         FROM telegram_updates
         WHERE processing_state IN ('pending', 'processing', 'processed')
         ORDER BY update_id
         LIMIT ?`,
      )
      .all(limit) as TelegramUpdateRow[];
    return rows.map(telegramUpdateFromRow);
  }

  processTelegramUpdate(
    updateId: number,
    processedAt: number,
    handler: (payload: TelegramUpdatePayload) => TelegramUpdateResponse,
  ): TelegramUpdateProcessResult {
    if (!Number.isSafeInteger(updateId) || updateId < 0) {
      throw new TelegramStoreError("invalid-update-id", "Telegram update ID must be a non-negative safe integer.");
    }
    requireTimestamp(processedAt, "Processed time");
    const operation = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT update_id, telegram_user_id, command, argument, telegram_username, received_at,
                  processing_state, processed_at, delivered_at, result_json
           FROM telegram_updates WHERE update_id = ?`,
        )
        .get(updateId) as TelegramUpdateRow | undefined;
      if (!row) throw new TelegramStoreError("update-not-found", "Telegram update was not found.");
      if (row.processing_state === "delivered") return { status: "already_delivered", response: null } as const;
      if (row.processing_state === "processed") {
        if (row.result_json === null) throw new Error("Processed Telegram update has no saved response.");
        return { status: "already_processed", response: telegramResponseFromJson(row.result_json) } as const;
      }
      if (row.processing_state !== "pending" && row.processing_state !== "processing") {
        throw new TelegramStoreError("update-state", "Telegram update cannot be processed from its current state.");
      }
      if (processedAt < row.received_at) {
        throw new TelegramStoreError("invalid-timestamp", "Processed time cannot precede received time.");
      }

      const started = this.db
        .prepare(
          `UPDATE telegram_updates SET processing_state = 'processing'
           WHERE update_id = ? AND processing_state = ?`,
        )
        .run(updateId, row.processing_state);
      if (started.changes !== 1) {
        throw new TelegramStoreError("update-state", "Telegram update is already being processed.");
      }

      const response = handler(telegramPayloadFromColumns(row.command, row.telegram_user_id, row.argument));
      if (
        response === null ||
        typeof response !== "object" ||
        Array.isArray(response) ||
        typeof response.text !== "string" ||
        response.text.length > TELEGRAM_UPDATE_RESULT_MAX_LENGTH ||
        Object.keys(response).length !== 1
      ) {
        throw new TelegramStoreError("invalid-response", "Telegram update handler returned an invalid response.");
      }
      const resultJson = JSON.stringify({ text: response.text });
      const finished = this.db
        .prepare(
          `UPDATE telegram_updates
           SET processing_state = 'processed', processed_at = ?, result_json = ?
           WHERE update_id = ? AND processing_state = 'processing'`,
        )
        .run(processedAt, resultJson, updateId);
      if (finished.changes !== 1) {
        throw new TelegramStoreError("update-state", "Telegram update could not be marked processed.");
      }
      return { status: "processed", response: { text: response.text } } as const;
    });
    return operation.immediate();
  }

  markTelegramUpdateDelivered(updateId: number, deliveredAt: number): boolean {
    if (!Number.isSafeInteger(updateId) || updateId < 0) {
      throw new TelegramStoreError("invalid-update-id", "Telegram update ID must be a non-negative safe integer.");
    }
    requireTimestamp(deliveredAt, "Delivery time");
    const operation = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT processing_state, processed_at FROM telegram_updates WHERE update_id = ?")
        .get(updateId) as { processing_state: TelegramUpdateProcessingState; processed_at: number | null } | undefined;
      if (!row) throw new TelegramStoreError("update-not-found", "Telegram update was not found.");
      if (row.processing_state === "delivered") return false;
      if (row.processing_state !== "processed" || row.processed_at === null) {
        throw new TelegramStoreError("update-state", "Only processed Telegram updates can be marked delivered.");
      }
      if (deliveredAt < row.processed_at) {
        throw new TelegramStoreError("invalid-timestamp", "Delivery time cannot precede processing time.");
      }
      const updated = this.db
        .prepare(
          `UPDATE telegram_updates
           SET processing_state = 'delivered', delivered_at = ?
           WHERE update_id = ? AND processing_state = 'processed'`,
        )
        .run(deliveredAt, updateId);
      if (updated.changes !== 1) {
        throw new TelegramStoreError("update-state", "Telegram update could not be marked delivered.");
      }
      return true;
    });
    return operation.immediate();
  }

  listServices(): ServiceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, code, category, name, active
         FROM service_catalog
         WHERE active = 1 AND category != 'legacy'
         ORDER BY id`,
      )
      .all() as Array<{
      id: string;
      code: string;
      category: ServiceCategory;
      name: string;
      active: number;
    }>;
    return rows.map((row) => ({ ...row, active: row.active === 1 }));
  }

  createOrderWithIntent(input: {
    userId: string;
    serviceId: string;
    recipient: string;
    denom: string;
    amountBaseUnits: string;
    chainId: string;
    memo: string;
    createdAt: number;
    expiresAt: number;
    serviceOrderDetails?: ServiceOrderDetails;
  }): OrderRecord {
    const orderId = randomUUID();
    const intentId = randomUUID();
    const operation = this.db.transaction(() => {
      const service = this.db
        .prepare("SELECT category FROM service_catalog WHERE id = ? AND active = 1")
        .get(input.serviceId) as { category: ServiceCategory } | undefined;
      if (!service) throw new StoreConflictError("service-unavailable", "Selected service is not available.");

      this.db
        .prepare(
          `INSERT INTO orders
            (id, user_id, service_id, category, status, amount_base_units, denom, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?)`,
        )
        .run(
          orderId,
          input.userId,
          input.serviceId,
          service.category,
          input.amountBaseUnits,
          input.denom,
          input.createdAt,
          input.createdAt,
        );
      if (input.serviceOrderDetails) {
        if (service.category !== "airtime" && service.category !== "mobile_data") {
          throw new StoreConflictError("service-unavailable", "This service cannot have fulfilment details.");
        }
        this.db
          .prepare(
            `INSERT INTO service_order_details
              (order_id, recipient_phone, operator_id, operator_name, amount_ngn)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            orderId,
            input.serviceOrderDetails.recipientPhone,
            input.serviceOrderDetails.operatorId,
            input.serviceOrderDetails.operatorName,
            input.serviceOrderDetails.amountNgn,
          );
      }
      this.db
        .prepare(
          `INSERT INTO payment_intents
            (id, order_id, user_id, recipient, denom, amount_base_units, chain_id, memo,
             created_at, expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        )
        .run(
          intentId,
          orderId,
          input.userId,
          input.recipient,
          input.denom,
          input.amountBaseUnits,
          input.chainId,
          input.memo,
          input.createdAt,
          input.expiresAt,
        );
    });
    operation();

    const order = this.getOrder(input.userId, orderId);
    if (!order) throw new Error("Order and payment intent were not persisted.");
    return order;
  }

  listOrders(userId: string): OrderRecord[] {
    const rows = this.db
      .prepare(`${ORDER_SELECT} WHERE o.user_id = ? ORDER BY o.created_at DESC, o.id`)
      .all(userId) as JoinedOrderRow[];
    return rows.map(orderFromRow);
  }

  getOrder(userId: string, orderId: string): OrderRecord | undefined {
    const row = this.db
      .prepare(`${ORDER_SELECT} WHERE o.user_id = ? AND o.id = ?`)
      .get(userId, orderId) as JoinedOrderRow | undefined;
    return row ? orderFromRow(row) : undefined;
  }

  getServiceOrderDetails(orderId: string): ServiceOrderDetails | undefined {
    const row = this.db
      .prepare(
        `SELECT recipient_phone, operator_id, operator_name, amount_ngn
         FROM service_order_details WHERE order_id = ?`,
      )
      .get(orderId) as
      | {
          recipient_phone: string;
          operator_id: number;
          operator_name: string;
          amount_ngn: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      recipientPhone: row.recipient_phone,
      operatorId: row.operator_id,
      operatorName: row.operator_name,
      amountNgn: row.amount_ngn,
    };
  }

  getFulfilmentOrderDetails(orderId: string): FulfilmentOrderDetails | undefined {
    const row = this.db
      .prepare(
        `SELECT o.category, d.recipient_phone, d.operator_id, d.operator_name, d.amount_ngn
         FROM orders o
         JOIN service_order_details d ON d.order_id = o.id
         WHERE o.id = ?`,
      )
      .get(orderId) as
      | {
          category: string;
          recipient_phone: string;
          operator_id: number;
          operator_name: string;
          amount_ngn: string;
        }
      | undefined;
    if (
      !row ||
      (row.category !== "airtime" && row.category !== "mobile_data")
    ) {
      return undefined;
    }
    return {
      category: row.category,
      recipientPhone: row.recipient_phone,
      operatorId: row.operator_id,
      operatorName: row.operator_name,
      amountNgn: row.amount_ngn,
    };
  }

  createFulfilment(
    orderId: string,
    category: string,
    now: number,
  ): FulfilmentRecord {
    requireFulfilmentTimestamp(now, "Fulfilment creation time");
    const normalizedOrderId = requireFulfilmentText(orderId, "Order ID", 128);
    if (category !== "airtime" && category !== "mobile_data") {
      throw new FulfilmentStoreError("unsupported-category", "This service category cannot be fulfilled.");
    }

    const fulfilmentId = randomUUID();
    const operation = this.db.transaction(() => {
      const order = this.db
        .prepare(
          `SELECT o.category AS order_category, s.category AS service_category,
                  o.status, o.created_at, o.updated_at,
                  EXISTS (SELECT 1 FROM payment_transactions t WHERE t.order_id = o.id)
                    AS has_verified_payment
           FROM orders o
           JOIN service_catalog s ON s.id = o.service_id
           WHERE o.id = ?`,
        )
        .get(normalizedOrderId) as
        | {
            order_category: string;
            service_category: string;
            status: string;
            created_at: number;
            updated_at: number;
            has_verified_payment: number;
          }
        | undefined;
      if (!order) throw new FulfilmentStoreError("order-not-found", "Order was not found.");
      if (
        order.service_category !== "airtime" &&
        order.service_category !== "mobile_data"
      ) {
        throw new FulfilmentStoreError("unsupported-category", "This order's service cannot be fulfilled.");
      }
      if (order.order_category !== order.service_category || order.order_category !== category) {
        throw new FulfilmentStoreError("category-mismatch", "Fulfilment category does not match the order service.");
      }
      if (order.status !== "paid" || order.has_verified_payment !== 1) {
        throw new FulfilmentStoreError("order-not-paid", "Only backend-verified paid orders can be fulfilled.");
      }
      if (now < order.created_at || now < order.updated_at) {
        throw new FulfilmentStoreError(
          "invalid-timestamp",
          "Fulfilment creation time cannot precede the order's latest update.",
        );
      }

      this.db
        .prepare(
          `INSERT INTO fulfilments
            (id, order_id, category, status, created_at, updated_at, pending_at, next_attempt_at)
           VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(fulfilmentId, normalizedOrderId, category, now, now, now, now);
      this.insertFulfilmentEvent({
        fulfilmentId,
        eventType: "created",
        fromStatus: null,
        toStatus: "pending",
        actor: "system",
        reason: "Fulfilment record created.",
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });

    try {
      return fulfilmentFromRow(operation.immediate());
    } catch (cause) {
      if (cause instanceof FulfilmentStoreError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new FulfilmentStoreError("invalid-state", "This order already has a fulfilment record.");
      }
      throw cause;
    }
  }

  getFulfilment(fulfilmentId: string): FulfilmentRecord | undefined {
    const row = this.readFulfilment(fulfilmentId);
    return row ? fulfilmentFromRow(row) : undefined;
  }

  getFulfilmentForOrder(orderId: string): FulfilmentRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM fulfilments WHERE order_id = ?")
      .get(orderId) as FulfilmentRow | undefined;
    return row ? fulfilmentFromRow(row) : undefined;
  }

  getFulfilmentAttempts(fulfilmentId: string): FulfilmentAttemptRecord[] {
    return (this.db
      .prepare(
        `SELECT * FROM fulfilment_attempts
         WHERE fulfilment_id = ? ORDER BY attempt_number`,
      )
      .all(fulfilmentId) as FulfilmentAttemptRow[]).map(fulfilmentAttemptFromRow);
  }

  getFulfilmentEvents(fulfilmentId: string): FulfilmentEventRecord[] {
    return (this.db
      .prepare(
        `SELECT * FROM fulfilment_events
         WHERE fulfilment_id = ? ORDER BY created_at, rowid`,
      )
      .all(fulfilmentId) as FulfilmentEventRow[]).map(fulfilmentEventFromRow);
  }

  getPendingFulfilments(now: number, limit = 100): FulfilmentRecord[] {
    requireFulfilmentTimestamp(now, "Pending-work query time");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new FulfilmentStoreError("invalid-limit", "Pending-work limit must be between 1 and 1000.");
    }
    return (this.db
      .prepare(
        `SELECT * FROM fulfilments
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at, created_at, id
         LIMIT ?`,
      )
      .all(now, limit) as FulfilmentRow[]).map(fulfilmentFromRow);
  }

  claimFulfilment(
    fulfilmentId: string,
    workerId: string,
    now: number,
    leaseMs: number,
  ): { fulfilment: FulfilmentRecord; attempt: FulfilmentAttemptRecord } {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const expiresAt = requireFulfilmentLease(now, leaseMs);
    const operation = this.db.transaction(() => {
      const fulfilment = this.requireFulfilment(fulfilmentId);
      if (fulfilment.status !== "pending" || fulfilment.next_attempt_at === null) {
        throw new FulfilmentStoreError("claim-conflict", "Fulfilment is not available for claiming.");
      }
      if (fulfilment.next_attempt_at > now) {
        throw new FulfilmentStoreError("claim-conflict", "Fulfilment is not yet eligible for claiming.");
      }
      if (now < fulfilment.updated_at) {
        throw new FulfilmentStoreError("invalid-timestamp", "Claim time cannot precede the last fulfilment update.");
      }
      const claimToken = randomBytes(32).toString("base64url");
      const attemptId = randomUUID();
      const attemptNumberRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_attempt FROM fulfilment_attempts WHERE fulfilment_id = ?",
        )
        .get(fulfilmentId) as { next_attempt: number };
      this.db
        .prepare(
          `INSERT INTO fulfilment_attempts
            (id, fulfilment_id, attempt_number, worker_id, claim_token, status, started_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?)`,
        )
        .run(attemptId, fulfilmentId, attemptNumberRow.next_attempt, normalizedWorker, claimToken, now);
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = 'claimed', updated_at = ?, pending_at = NULL, next_attempt_at = NULL,
               claim_token = ?, claimed_by = ?, claimed_at = ?, claim_expires_at = ?,
               active_attempt_id = ?
           WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?`,
        )
        .run(now, claimToken, normalizedWorker, now, expiresAt, attemptId, fulfilmentId, now);
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("claim-conflict", "Fulfilment was claimed by another worker.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: "claimed",
        fromStatus: "pending",
        toStatus: "claimed",
        actor: normalizedWorker,
        createdAt: now,
      });
      const updatedFulfilment = this.requireFulfilment(fulfilmentId);
      const attempt = this.readFulfilmentAttempt(attemptId);
      if (!attempt) throw new Error("Claimed fulfilment attempt was not persisted.");
      return { fulfilment: updatedFulfilment, attempt };
    });
    const result = operation.immediate();
    return {
      fulfilment: fulfilmentFromRow(result.fulfilment),
      attempt: fulfilmentAttemptFromRow(result.attempt),
    };
  }

  renewFulfilmentClaim(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    leaseMs: number,
  ): FulfilmentRecord {
    const expiresAt = requireFulfilmentLease(now, leaseMs);
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const operation = this.db.transaction(() => {
      const current = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      if (current.fulfilment.claim_expires_at !== null && expiresAt <= current.fulfilment.claim_expires_at) {
        throw new FulfilmentStoreError("invalid-input", "Claim renewal must extend the current lease.");
      }
      const changed = this.db
        .prepare(
          `UPDATE fulfilments SET claim_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'claimed' AND claim_token = ?
             AND claimed_by = ? AND active_attempt_id = ? AND claim_expires_at > ?`,
        )
        .run(expiresAt, now, fulfilmentId, claimToken, normalizedWorker, attemptId, now);
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("claim-expired", "Fulfilment claim has expired.");
      }
      return this.requireFulfilment(current.fulfilment.id);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  markFulfilmentOperationStarted(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
  ): FulfilmentAttemptRecord {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const operation = this.db.transaction(() => {
      const { attempt } = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      if (attempt.operation_started_at !== null) return attempt;
      const attemptUpdate = this.db
        .prepare(
          `UPDATE fulfilment_attempts SET operation_started_at = ?
           WHERE id = ? AND fulfilment_id = ? AND worker_id = ?
             AND claim_token = ? AND status = 'running' AND operation_started_at IS NULL`,
        )
        .run(now, attemptId, fulfilmentId, normalizedWorker, claimToken);
      if (attemptUpdate.changes !== 1) {
        throw new FulfilmentStoreError("attempt-mismatch", "Active fulfilment attempt could not be started.");
      }
      const fulfilmentUpdate = this.db
        .prepare(
          `UPDATE fulfilments SET updated_at = ?
           WHERE id = ? AND status = 'claimed' AND claim_token = ?
             AND claimed_by = ? AND active_attempt_id = ? AND claim_expires_at > ?`,
        )
        .run(now, fulfilmentId, claimToken, normalizedWorker, attemptId, now);
      if (fulfilmentUpdate.changes !== 1) {
        throw new FulfilmentStoreError("claim-token-mismatch", "Fulfilment claim is no longer current.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: "operation_started",
        fromStatus: "claimed",
        toStatus: "claimed",
        actor: normalizedWorker,
        reason: "External operation start recorded before dispatch.",
        createdAt: now,
      });
      const updated = this.readFulfilmentAttempt(attemptId);
      if (!updated) throw new Error("Started fulfilment attempt was not persisted.");
      return updated;
    });
    return fulfilmentAttemptFromRow(operation.immediate());
  }

  completeFulfilment(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    providerReference?: FulfilmentProviderReference,
  ): FulfilmentRecord {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const operation = this.db.transaction(() => {
      const { attempt } = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      if (attempt.operation_started_at === null) {
        throw new FulfilmentStoreError(
          "invalid-state",
          "A fulfilment cannot be completed before its external operation is recorded as started.",
        );
      }
      this.finalizeFulfilmentAttempt(attempt, "succeeded", now);
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = 'succeeded', updated_at = ?, pending_at = NULL, next_attempt_at = NULL,
               claim_token = NULL, claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL,
               active_attempt_id = NULL, succeeded_at = ?, failed_at = NULL, unknown_at = NULL
           WHERE id = ? AND status = 'claimed' AND claim_token = ? AND claimed_by = ?
             AND active_attempt_id = ? AND claim_expires_at > ?`,
        )
        .run(now, now, fulfilmentId, claimToken, normalizedWorker, attemptId, now);
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("claim-token-mismatch", "Fulfilment claim is no longer current.");
      }
      if (providerReference !== undefined) {
        this.insertFulfilmentProviderReference(fulfilmentId, attemptId, providerReference, now);
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: "succeeded",
        fromStatus: "claimed",
        toStatus: "succeeded",
        actor: normalizedWorker,
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  failFulfilment(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    retryable: boolean,
    nextAttemptAt: number | null,
    error: { errorClass?: string; errorCode?: string } = {},
  ): FulfilmentRecord {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    requireFulfilmentTimestamp(now, "Failure time");
    if (typeof retryable !== "boolean") {
      throw new FulfilmentStoreError("invalid-input", "Failure retry classification must be explicit.");
    }
    if (retryable) {
      if (nextAttemptAt === null) {
        throw new FulfilmentStoreError("invalid-input", "Retryable failures require a retry time.");
      }
      requireFulfilmentTimestamp(nextAttemptAt, "Next attempt time");
      if (nextAttemptAt < now) {
        throw new FulfilmentStoreError("invalid-timestamp", "Next attempt time cannot precede failure time.");
      }
    } else if (nextAttemptAt !== null) {
      throw new FulfilmentStoreError("invalid-input", "Permanent failures cannot be scheduled for retry.");
    }
    const normalizedError = {
      errorClass: requireFulfilmentErrorLabel(error.errorClass, "Error class"),
      errorCode: requireFulfilmentErrorLabel(error.errorCode, "Error code"),
      errorMessage: null,
    };
    const operation = this.db.transaction(() => {
      const { attempt } = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      this.finalizeFulfilmentAttempt(
        attempt,
        retryable ? "retryable_failed" : "permanently_failed",
        now,
        normalizedError,
      );
      const toStatus = retryable ? "pending" : "failed";
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = ?, updated_at = ?, pending_at = ?, next_attempt_at = ?,
               claim_token = NULL, claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL,
               active_attempt_id = NULL, succeeded_at = NULL, failed_at = ?, unknown_at = NULL
           WHERE id = ? AND status = 'claimed' AND claim_token = ? AND claimed_by = ?
             AND active_attempt_id = ? AND claim_expires_at > ?`,
        )
        .run(
          toStatus,
          now,
          retryable ? now : null,
          retryable ? nextAttemptAt : null,
          retryable ? null : now,
          fulfilmentId,
          claimToken,
          normalizedWorker,
          attemptId,
          now,
        );
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("claim-token-mismatch", "Fulfilment claim is no longer current.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: retryable ? "retryable_failure" : "permanent_failure",
        fromStatus: "claimed",
        toStatus,
        actor: normalizedWorker,
        reason: normalizedError.errorClass ?? normalizedError.errorCode ?? undefined,
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  markFulfilmentUnknown(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    reason: string,
  ): FulfilmentRecord {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const normalizedReason = requireFulfilmentReason(reason);
    const operation = this.db.transaction(() => {
      const { attempt } = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      if (attempt.operation_started_at === null) {
        throw new FulfilmentStoreError(
          "invalid-state",
          "An unknown outcome requires a recorded external operation start.",
        );
      }
      this.finalizeFulfilmentAttempt(attempt, "unknown", now);
      this.updateClaimedFulfilmentToTerminal(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
        "unknown",
      );
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: "unknown_outcome",
        fromStatus: "claimed",
        toStatus: "unknown",
        actor: normalizedWorker,
        reason: normalizedReason,
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  releaseFulfilmentClaim(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    reason: string,
  ): FulfilmentRecord {
    const normalizedWorker = requireFulfilmentText(workerId, "Worker ID", 128);
    const normalizedReason = requireFulfilmentReason(reason);
    const operation = this.db.transaction(() => {
      const { attempt } = this.requireActiveFulfilmentClaim(
        fulfilmentId,
        attemptId,
        normalizedWorker,
        claimToken,
        now,
      );
      if (attempt.operation_started_at !== null) {
        throw new FulfilmentStoreError(
          "invalid-state",
          "A started external operation cannot be released as unattempted work.",
        );
      }
      this.finalizeFulfilmentAttempt(attempt, "released", now);
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = 'pending', updated_at = ?, pending_at = ?, next_attempt_at = ?,
               claim_token = NULL, claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL,
               active_attempt_id = NULL, succeeded_at = NULL, failed_at = NULL, unknown_at = NULL
           WHERE id = ? AND status = 'claimed' AND claim_token = ? AND claimed_by = ?
             AND active_attempt_id = ? AND claim_expires_at > ?`,
        )
        .run(now, now, now, fulfilmentId, claimToken, normalizedWorker, attemptId, now);
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("claim-token-mismatch", "Fulfilment claim is no longer current.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        attemptId,
        eventType: "released",
        fromStatus: "claimed",
        toStatus: "pending",
        actor: normalizedWorker,
        reason: normalizedReason,
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  recoverExpiredFulfilmentClaims(now: number, limit = 100): FulfilmentRecord[] {
    requireFulfilmentTimestamp(now, "Claim recovery time");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new FulfilmentStoreError("invalid-limit", "Recovery limit must be between 1 and 1000.");
    }
    const operation = this.db.transaction(() => {
      const expired = this.db
        .prepare(
          `SELECT * FROM fulfilments
           WHERE status = 'claimed' AND claim_expires_at <= ?
           ORDER BY claim_expires_at, id LIMIT ?`,
        )
        .all(now, limit) as FulfilmentRow[];
      const recovered: FulfilmentRow[] = [];
      for (const fulfilment of expired) {
        const attempt = this.db
          .prepare(
            `SELECT * FROM fulfilment_attempts
             WHERE id = ? AND fulfilment_id = ? AND status = 'running'
               AND worker_id = ? AND claim_token = ?`,
          )
          .get(
            fulfilment.active_attempt_id,
            fulfilment.id,
            fulfilment.claimed_by,
            fulfilment.claim_token,
          ) as
          | FulfilmentAttemptRow
          | undefined;
        if (!attempt) {
          throw new FulfilmentStoreError("attempt-mismatch", "Expired fulfilment has no matching running attempt.");
        }
        const outcomeUnknown = attempt.operation_started_at !== null;
        const recoveredStatus: FulfilmentStatus = outcomeUnknown ? "unknown" : "pending";
        this.finalizeFulfilmentAttempt(attempt, outcomeUnknown ? "unknown" : "expired", now);
        const changed = this.db
          .prepare(
            `UPDATE fulfilments
             SET status = ?, updated_at = ?, pending_at = ?, next_attempt_at = ?,
                 claim_token = NULL, claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL,
                 active_attempt_id = NULL, succeeded_at = NULL, failed_at = ?, unknown_at = ?
             WHERE id = ? AND status = 'claimed' AND claim_token = ?
               AND claimed_by = ? AND active_attempt_id = ? AND claim_expires_at <= ?`,
          )
          .run(
            recoveredStatus,
            now,
            outcomeUnknown ? null : now,
            outcomeUnknown ? null : now,
            null,
            outcomeUnknown ? now : null,
            fulfilment.id,
            fulfilment.claim_token,
            fulfilment.claimed_by,
            attempt.id,
            now,
          );
        if (changed.changes !== 1) {
          throw new FulfilmentStoreError("claim-conflict", "Expired claim changed during recovery.");
        }
        this.insertFulfilmentEvent({
          fulfilmentId: fulfilment.id,
          attemptId: attempt.id,
          eventType: "lease_expired",
          fromStatus: "claimed",
          toStatus: recoveredStatus,
          actor: "lease-recovery",
          reason: outcomeUnknown
            ? "Lease expired after external operation start; reconciliation is required."
            : "Lease expired before external operation start; safe to retry.",
          createdAt: now,
        });
        recovered.push(this.requireFulfilment(fulfilment.id));
      }
      return recovered;
    });
    return operation.immediate().map(fulfilmentFromRow);
  }

  retryFailedFulfilment(
    fulfilmentId: string,
    actor: string,
    reason: string,
    now: number,
  ): FulfilmentRecord {
    const normalizedActor = requireFulfilmentText(actor, "Retry actor", 128);
    const normalizedReason = requireFulfilmentReason(reason);
    requireFulfilmentTimestamp(now, "Retry time");
    const operation = this.db.transaction(() => {
      const current = this.requireFulfilment(fulfilmentId);
      if (current.status !== "failed") {
        throw new FulfilmentStoreError("invalid-state", "Only failed fulfilments can be explicitly retried.");
      }
      if (now < current.updated_at) {
        throw new FulfilmentStoreError("invalid-timestamp", "Retry time cannot precede the last fulfilment update.");
      }
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = 'pending', updated_at = ?, pending_at = ?, next_attempt_at = ?,
               succeeded_at = NULL, failed_at = NULL, unknown_at = NULL
           WHERE id = ? AND status = 'failed'`,
        )
        .run(now, now, now, fulfilmentId);
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("invalid-state", "Fulfilment failed state changed during retry.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId,
        eventType: "explicit_retry",
        fromStatus: "failed",
        toStatus: "pending",
        actor: normalizedActor,
        reason: normalizedReason,
        createdAt: now,
      });
      return this.requireFulfilment(fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  reconcileUnknownFulfilment(input: {
    fulfilmentId: string;
    outcome: "confirmed_delivery" | "confirmed_permanent_failure" | "insufficient_evidence" | "confirmed_no_purchase_retry";
    actor: string;
    reason: string;
    now: number;
    evidenceReference?: string;
  }): FulfilmentRecord {
    if (
      input.outcome !== "confirmed_delivery" &&
      input.outcome !== "confirmed_permanent_failure" &&
      input.outcome !== "insufficient_evidence" &&
      input.outcome !== "confirmed_no_purchase_retry"
    ) {
      throw new FulfilmentStoreError("invalid-reconciliation", "Reconciliation outcome is unsupported.");
    }
    const actor = requireFulfilmentText(input.actor, "Reconciliation actor", 128);
    const reason = requireFulfilmentReason(input.reason);
    const evidenceReference = requireFulfilmentEvidenceReference(input.evidenceReference);
    requireFulfilmentTimestamp(input.now, "Reconciliation time");
    if (input.outcome === "confirmed_no_purchase_retry" && evidenceReference === null) {
      throw new FulfilmentStoreError(
        "invalid-reconciliation",
        "Retry reconciliation requires an authoritative evidence reference.",
      );
    }
    const operation = this.db.transaction(() => {
      const current = this.requireFulfilment(input.fulfilmentId);
      if (current.status !== "unknown") {
        throw new FulfilmentStoreError("invalid-reconciliation", "Only unknown fulfilments can be reconciled.");
      }
      if (input.now < current.updated_at) {
        throw new FulfilmentStoreError(
          "invalid-timestamp",
          "Reconciliation time cannot precede the last fulfilment update.",
        );
      }
      let toStatus: FulfilmentStatus = "unknown";
      let eventType:
        | "reconciled_delivery"
        | "reconciled_failure"
        | "reconciliation_insufficient"
        | "reconciliation_retry";
      if (input.outcome === "confirmed_delivery") {
        toStatus = "succeeded";
        eventType = "reconciled_delivery";
      } else if (input.outcome === "confirmed_permanent_failure") {
        toStatus = "failed";
        eventType = "reconciled_failure";
      } else if (input.outcome === "confirmed_no_purchase_retry") {
        toStatus = "pending";
        eventType = "reconciliation_retry";
      } else {
        eventType = "reconciliation_insufficient";
      }

      if (toStatus === "unknown") {
        const changed = this.db
          .prepare(
            `UPDATE fulfilments
             SET updated_at = ?
             WHERE id = ? AND status = 'unknown'`,
          )
          .run(input.now, input.fulfilmentId);
        if (changed.changes !== 1) {
          throw new FulfilmentStoreError(
            "invalid-reconciliation",
            "Unknown fulfilment changed during reconciliation.",
          );
        }
        this.insertFulfilmentEvent({
          fulfilmentId: input.fulfilmentId,
          eventType,
          fromStatus: "unknown",
          toStatus: "unknown",
          actor,
          reason,
          evidenceReference,
          createdAt: input.now,
        });
        return this.requireFulfilment(input.fulfilmentId);
      }

      const pending = toStatus === "pending";
      const changed = this.db
        .prepare(
          `UPDATE fulfilments
           SET status = ?, updated_at = ?, pending_at = ?, next_attempt_at = ?,
               succeeded_at = ?, failed_at = ?, unknown_at = NULL
           WHERE id = ? AND status = 'unknown'`,
        )
        .run(
          toStatus,
          input.now,
          pending ? input.now : null,
          pending ? input.now : null,
          toStatus === "succeeded" ? input.now : null,
          toStatus === "failed" ? input.now : null,
          input.fulfilmentId,
        );
      if (changed.changes !== 1) {
        throw new FulfilmentStoreError("invalid-reconciliation", "Unknown fulfilment changed during reconciliation.");
      }
      this.insertFulfilmentEvent({
        fulfilmentId: input.fulfilmentId,
        eventType,
        fromStatus: "unknown",
        toStatus,
        actor,
        reason,
        evidenceReference,
        createdAt: input.now,
      });
      return this.requireFulfilment(input.fulfilmentId);
    });
    return fulfilmentFromRow(operation.immediate());
  }

  getIntentForUser(intentId: string, userId: string): PaymentIntentRecord | undefined {
    const order = this.db
      .prepare(`${ORDER_SELECT} WHERE p.id = ? AND p.user_id = ?`)
      .get(intentId, userId) as JoinedOrderRow | undefined;
    return order ? orderFromRow(order).paymentIntent : undefined;
  }

  getPaymentAttemptForIntent(
    intentId: string,
    userId: string,
    attemptId: string,
  ): PaymentAttemptRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at
         FROM payment_attempts
         WHERE id = ? AND payment_intent_id = ? AND user_id = ?`,
      )
      .get(attemptId, intentId, userId) as PaymentAttemptRow | undefined;
    return row ? paymentAttemptFromRow(row) : undefined;
  }

  getPaymentStateForAttempt(
    intentId: string,
    userId: string,
    attemptId: string,
  ): { intent: PaymentIntentRecord | undefined; attempt: PaymentAttemptRecord | undefined } {
    const operation = this.db.transaction(() => ({
      intent: this.getIntentForUser(intentId, userId),
      attempt: this.getPaymentAttemptForIntent(intentId, userId, attemptId),
    }));
    return operation();
  }

  getCurrentPaymentAttempt(intentId: string, userId: string): PaymentAttemptRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at
         FROM payment_attempts
         WHERE payment_intent_id = ? AND user_id = ?
         ORDER BY
           CASE WHEN status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                                'hash_recorded', 'pending', 'rejected') THEN 0 ELSE 1 END,
           created_at DESC, id
         LIMIT 1`,
      )
      .get(intentId, userId) as PaymentAttemptRow | undefined;
    return row ? paymentAttemptFromRow(row) : undefined;
  }

  reservePaymentAttempt(
    attemptId: string,
    intentId: string,
    userId: string,
    now: number,
  ): { attempt: PaymentAttemptRecord; created: boolean } {
    const operation = this.db.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at
           FROM payment_attempts WHERE id = ?`,
        )
        .get(attemptId) as PaymentAttemptRow | undefined;
      if (existing) {
        if (existing.payment_intent_id !== intentId || existing.user_id !== userId) {
          throw new StoreConflictError("attempt-exists", "Payment attempt id is already in use.");
        }
        return { attempt: paymentAttemptFromRow(existing), created: false };
      }

      const intent = this.getIntentForUser(intentId, userId);
      if (!intent) throw new StoreConflictError("attempt-not-found", "Payment intent was not found.");
      if (intent.status === "paid") {
        throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      }
      if (intent.expiresAt <= now) {
        throw new StoreConflictError("intent-expired", "Payment intent has expired.");
      }
      if (!intent.senderAddress) {
        throw new StoreConflictError("attempt-invalid-state", "Bind the paying address before reserving an attempt.");
      }

      const unresolved = this.db
        .prepare(
          `SELECT id FROM payment_attempts
           WHERE user_id = ?
             AND status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                            'hash_recorded', 'pending', 'rejected')
           LIMIT 1`,
        )
        .get(userId);
      const unresolvedTransfer = this.db
        .prepare(
          `SELECT 1 FROM transfer_attempts
           WHERE user_id = ?
             AND status IN ('reserved', 'broadcasting', 'broadcast_unknown',
                            'hash_recorded', 'pending', 'rejected')
           LIMIT 1`,
        )
        .get(userId);
      if (unresolved || unresolvedTransfer) {
        throw new StoreConflictError("attempt-exists", "An unresolved payment attempt already exists.");
      }

      this.db
        .prepare(
          `INSERT INTO payment_attempts
            (id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at)
           VALUES (?, ?, ?, 'reserved', NULL, ?, ?)`,
        )
        .run(attemptId, intentId, userId, now, now);
      const row = this.db
        .prepare(
          `SELECT id, payment_intent_id, user_id, status, tx_hash, created_at, updated_at
           FROM payment_attempts WHERE id = ?`,
        )
        .get(attemptId) as PaymentAttemptRow;
      return { attempt: paymentAttemptFromRow(row), created: true };
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new StoreConflictError("attempt-exists", "An unresolved payment attempt already exists.");
      }
      throw cause;
    }
  }

  startPaymentAttempt(
    attemptId: string,
    intentId: string,
    userId: string,
    now: number,
  ): { attempt: PaymentAttemptRecord; started: boolean } {
    const operation = this.db.transaction(() => {
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.status !== "reserved") return { attempt, started: false };
      const intent = this.getIntentForUser(intentId, userId);
      if (!intent) throw new StoreConflictError("attempt-not-found", "Payment intent was not found.");
      if (intent.status === "paid") {
        throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      }
      if (intent.expiresAt <= now) {
        throw new StoreConflictError("intent-expired", "Payment intent has expired.");
      }

      const update = this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = 'broadcasting', updated_at = ?
           WHERE id = ? AND payment_intent_id = ? AND user_id = ? AND status = 'reserved'`,
        )
        .run(now, attemptId, intentId, userId);
      const current = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!current) throw new Error("Payment attempt disappeared while starting broadcast.");
      return { attempt: current, started: update.changes === 1 };
    });
    return operation.immediate();
  }

  markPaymentAttemptUnknown(
    attemptId: string,
    intentId: string,
    userId: string,
    now: number,
  ): PaymentAttemptRecord {
    const operation = this.db.transaction(() => {
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.status === "broadcast_unknown") return attempt;
      if (attempt.status !== "broadcasting") {
        if (["hash_recorded", "pending", "rejected", "verified", "released"].includes(attempt.status)) {
          return attempt;
        }
        throw new StoreConflictError("attempt-invalid-state", "Payment attempt has not entered broadcast.");
      }
      this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = 'broadcast_unknown', updated_at = ?
           WHERE id = ? AND status = 'broadcasting'`,
        )
        .run(now, attemptId);
      const updated = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!updated) throw new Error("Payment attempt disappeared while recording an unknown outcome.");
      return updated;
    });
    return operation.immediate();
  }

  releaseReservedPaymentAttempt(
    attemptId: string,
    intentId: string,
    userId: string,
    now: number,
  ): PaymentAttemptRecord {
    const operation = this.db.transaction(() => {
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.status === "released") return attempt;
      if (attempt.status !== "reserved" || attempt.txHash !== null) {
        throw new StoreConflictError(
          "attempt-invalid-state",
          "Only an attempt that has not entered broadcast can be released.",
        );
      }
      this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = 'released', updated_at = ?
           WHERE id = ? AND status = 'reserved' AND tx_hash IS NULL`,
        )
        .run(now, attemptId);
      const updated = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!updated) throw new Error("Payment attempt disappeared while releasing reservation.");
      return updated;
    });
    return operation.immediate();
  }

  associatePaymentAttemptHash(
    attemptId: string,
    intentId: string,
    userId: string,
    txHash: string,
    now: number,
  ): PaymentAttemptRecord {
    const operation = this.db.transaction(() => {
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.txHash !== null) {
        if (attempt.txHash !== txHash) {
          throw new StoreConflictError("attempt-hash-conflict", "A different transaction hash is already associated with this attempt.");
        }
        return attempt;
      }
      if (attempt.status !== "broadcasting" && attempt.status !== "broadcast_unknown") {
        throw new StoreConflictError("attempt-invalid-state", "Payment attempt is not awaiting a transaction hash.");
      }
      if (this.hasAcceptedHash(txHash, attemptId)) {
        throw new StoreConflictError("transaction-used", "Transaction hash has already been accepted or associated.");
      }

      this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = 'hash_recorded', tx_hash = ?, updated_at = ?
           WHERE id = ? AND tx_hash IS NULL
             AND status IN ('broadcasting', 'broadcast_unknown')`,
        )
        .run(txHash, now, attemptId);
      const updated = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!updated) throw new Error("Payment attempt disappeared while recording transaction hash.");
      return updated;
    });

    try {
      return operation.immediate();
    } catch (cause) {
      if (cause instanceof StoreConflictError) throw cause;
      if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
        throw new StoreConflictError("transaction-used", "Transaction hash has already been associated.");
      }
      throw cause;
    }
  }

  updatePaymentAttemptVerification(
    attemptId: string,
    intentId: string,
    userId: string,
    txHash: string,
    status: "pending" | "rejected",
    now: number,
  ): PaymentAttemptRecord {
    const operation = this.db.transaction(() => {
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.txHash !== txHash) {
        throw new StoreConflictError("attempt-hash-conflict", "Verification hash does not match the payment attempt.");
      }
      if (attempt.status === "verified") return attempt;
      if (attempt.status === "released") {
        throw new StoreConflictError("attempt-invalid-state", "Released payment attempts cannot be verified.");
      }

      const intent = this.getIntentForUser(intentId, userId);
      if (!intent) throw new StoreConflictError("attempt-not-found", "Payment intent was not found.");
      const nextStatus =
        intent.status === "paid" && intent.txHash === txHash ? "verified" : status;
      if (intent.status === "paid" && intent.txHash !== txHash) {
        throw new StoreConflictError("intent-paid", "Payment intent was paid with a different transaction.");
      }
      this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = ?, updated_at = ?
           WHERE id = ? AND tx_hash = ? AND status != 'released'`,
        )
        .run(nextStatus, now, attemptId, txHash);
      const updated = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!updated) throw new Error("Payment attempt disappeared while recording verification.");
      return updated;
    });
    return operation.immediate();
  }

  bindSender(intentId: string, userId: string, senderAddress: string, now: number): PaymentIntentRecord {
    const operation = this.db.transaction(() => {
      const intent = this.getIntentForUser(intentId, userId);
      if (!intent) throw new StoreConflictError("intent-expired", "Payment intent was not found.");
      if (intent.expiresAt <= now) throw new StoreConflictError("intent-expired", "Payment intent has expired.");
      if (intent.status === "paid") throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      if (intent.senderAddress) {
        if (intent.senderAddress !== senderAddress) {
          throw new StoreConflictError("sender-already-bound", "A different sender is already bound to this intent.");
        }
        return intent;
      }

      this.db
        .prepare(
          `UPDATE payment_intents
           SET sender_address = ?
           WHERE id = ? AND user_id = ? AND sender_address IS NULL AND status = 'open'`,
        )
        .run(senderAddress, intentId, userId);
      const updated = this.getIntentForUser(intentId, userId);
      if (!updated?.senderAddress) throw new Error("Could not bind sender to payment intent.");
      return updated;
    });
    return operation();
  }

  hasAcceptedHash(
    txHash: string,
    exceptAttemptId?: string,
    exceptTransferAttemptId?: string,
  ): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1
           WHERE EXISTS (SELECT 1 FROM payment_transactions WHERE tx_hash = ?)
              OR EXISTS (SELECT 1 FROM payment_intents WHERE tx_hash = ?)
              OR EXISTS (
                SELECT 1 FROM payment_attempts
                WHERE tx_hash = ? AND (? IS NULL OR id != ?)
              )
              OR EXISTS (
                SELECT 1 FROM transfer_attempts
                WHERE tx_hash = ? AND (? IS NULL OR id != ?)
              )`,
        )
        .get(
          txHash,
          txHash,
          txHash,
          exceptAttemptId ?? null,
          exceptAttemptId ?? null,
          txHash,
          exceptTransferAttemptId ?? null,
          exceptTransferAttemptId ?? null,
        ),
    );
  }

  acceptPayment(
    intentId: string,
    userId: string,
    attemptId: string,
    txHash: string,
    senderAddress: string,
    verifiedAt: number,
  ): void {
    const operation = this.db.transaction(() => {
      const intent = this.getIntentForUser(intentId, userId);
      if (!intent) throw new StoreConflictError("intent-expired", "Payment intent was not found.");
      const attempt = this.getPaymentAttemptForIntent(intentId, userId, attemptId);
      if (!attempt) throw new StoreConflictError("attempt-not-found", "Payment attempt was not found.");
      if (attempt.txHash !== txHash) {
        throw new StoreConflictError("attempt-hash-conflict", "Transaction hash does not match the payment attempt.");
      }
      if (!["hash_recorded", "pending", "rejected", "verified"].includes(attempt.status)) {
        throw new StoreConflictError("attempt-invalid-state", "Payment attempt is not ready for verification.");
      }
      if (intent.status === "paid") {
        if (intent.txHash !== txHash) {
          throw new StoreConflictError("intent-paid", "Payment intent was paid with a different transaction.");
        }
        this.db
          .prepare(
            `UPDATE payment_attempts SET status = 'verified', updated_at = ?
             WHERE id = ? AND tx_hash = ?`,
          )
          .run(verifiedAt, attemptId, txHash);
        return;
      }
      if (intent.senderAddress !== senderAddress) {
        throw new StoreConflictError("sender-already-bound", "Payment sender does not match the bound address.");
      }
      if (this.hasAcceptedHash(txHash, attemptId)) {
        throw new StoreConflictError("transaction-used", "Transaction hash has already been accepted.");
      }

      this.db
        .prepare(
          `INSERT INTO payment_transactions
            (tx_hash, payment_intent_id, order_id, user_id, sender_address, recipient_address,
             denom, amount_base_units, chain_id, verified_at, verification_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'chain_verifier')`,
        )
        .run(
          txHash,
          intent.id,
          intent.orderId,
          intent.userId,
          senderAddress,
          intent.recipient,
          intent.denom,
          intent.amountBaseUnits,
          intent.chainId,
          verifiedAt,
        );
      const intentUpdate = this.db
        .prepare("UPDATE payment_intents SET status = 'paid', tx_hash = ? WHERE id = ? AND status = 'open'")
        .run(txHash, intentId);
      if (intentUpdate.changes !== 1) {
        throw new StoreConflictError("intent-paid", "Payment intent is already paid.");
      }
      const orderUpdate = this.db
        .prepare("UPDATE orders SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'pending_payment'")
        .run(verifiedAt, intent.orderId);
      if (orderUpdate.changes !== 1) {
        throw new StoreConflictError("intent-paid", "Order is not awaiting payment.");
      }
      this.db
        .prepare(
          `UPDATE payment_attempts SET status = 'verified', updated_at = ?
           WHERE id = ? AND tx_hash = ?`,
        )
        .run(verifiedAt, attemptId, txHash);
    });
    operation.immediate();
  }

  private requireTransferIntent(transferId: string): TransferIntentRow {
    const row = this.db
      .prepare("SELECT * FROM transfer_intents WHERE id = ?")
      .get(transferId) as TransferIntentRow | undefined;
    if (!row) throw new TransferStoreError("not-found", "Transfer request was not found.");
    return row;
  }

  private readFulfilment(fulfilmentId: string): FulfilmentRow | undefined {
    return this.db
      .prepare("SELECT * FROM fulfilments WHERE id = ?")
      .get(fulfilmentId) as FulfilmentRow | undefined;
  }

  private requireFulfilment(fulfilmentId: string): FulfilmentRow {
    const row = this.readFulfilment(fulfilmentId);
    if (!row) throw new FulfilmentStoreError("not-found", "Fulfilment was not found.");
    return row;
  }

  private readFulfilmentAttempt(attemptId: string): FulfilmentAttemptRow | undefined {
    return this.db
      .prepare("SELECT * FROM fulfilment_attempts WHERE id = ?")
      .get(attemptId) as FulfilmentAttemptRow | undefined;
  }

  private requireActiveFulfilmentClaim(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
  ): { fulfilment: FulfilmentRow; attempt: FulfilmentAttemptRow } {
    requireFulfilmentTimestamp(now, "Claim operation time");
    const normalizedToken = requireFulfilmentText(claimToken, "Claim token", 128);
    const fulfilment = this.requireFulfilment(fulfilmentId);
    if (fulfilment.status !== "claimed") {
      throw new FulfilmentStoreError("invalid-state", "Fulfilment is not currently claimed.");
    }
    if (fulfilment.claim_token !== normalizedToken || fulfilment.claimed_by !== workerId) {
      throw new FulfilmentStoreError("claim-token-mismatch", "Claim token does not match the current worker claim.");
    }
    if (fulfilment.active_attempt_id !== attemptId) {
      throw new FulfilmentStoreError("attempt-mismatch", "Attempt is not the active attempt for this claim.");
    }
    if (fulfilment.claim_expires_at === null || fulfilment.claim_expires_at <= now) {
      throw new FulfilmentStoreError("claim-expired", "Fulfilment claim has expired.");
    }
    if (now < fulfilment.updated_at) {
      throw new FulfilmentStoreError("invalid-timestamp", "Claim operation time cannot precede the last update.");
    }
    const attempt = this.db
      .prepare(
        `SELECT * FROM fulfilment_attempts
         WHERE id = ? AND fulfilment_id = ? AND worker_id = ?
           AND claim_token = ? AND status = 'running'`,
      )
      .get(attemptId, fulfilmentId, workerId, normalizedToken) as
      | FulfilmentAttemptRow
      | undefined;
    if (!attempt) {
      throw new FulfilmentStoreError("attempt-mismatch", "Attempt is not the active attempt for this claim.");
    }
    return { fulfilment, attempt };
  }

  private finalizeFulfilmentAttempt(
    attempt: FulfilmentAttemptRow,
    status: Exclude<FulfilmentAttemptStatus, "running">,
    finishedAt: number,
    error: { errorClass: string | null; errorCode: string | null; errorMessage: string | null } = {
      errorClass: null,
      errorCode: null,
      errorMessage: null,
    },
  ): void {
    requireFulfilmentTimestamp(finishedAt, "Attempt finish time");
    const changed = this.db
      .prepare(
        `UPDATE fulfilment_attempts
         SET status = ?, finished_at = ?, error_class = ?, error_code = ?, error_message = ?
         WHERE id = ? AND fulfilment_id = ? AND worker_id = ?
           AND claim_token = ? AND status = 'running' AND finished_at IS NULL`,
      )
      .run(
        status,
        finishedAt,
        error.errorClass,
        error.errorCode,
        error.errorMessage,
        attempt.id,
        attempt.fulfilment_id,
        attempt.worker_id,
        attempt.claim_token,
      );
    if (changed.changes !== 1) {
      throw new FulfilmentStoreError("attempt-mismatch", "Active fulfilment attempt could not be finalized.");
    }
  }

  private updateClaimedFulfilmentToTerminal(
    fulfilmentId: string,
    attemptId: string,
    workerId: string,
    claimToken: string,
    now: number,
    status: "succeeded" | "failed" | "unknown",
  ): void {
    const changed = this.db
      .prepare(
        `UPDATE fulfilments
         SET status = ?, updated_at = ?, pending_at = NULL, next_attempt_at = NULL,
             claim_token = NULL, claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL,
             active_attempt_id = NULL, succeeded_at = ?, failed_at = ?, unknown_at = ?
         WHERE id = ? AND status = 'claimed' AND claim_token = ? AND claimed_by = ?
           AND active_attempt_id = ? AND claim_expires_at > ?`,
      )
      .run(
        status,
        now,
        status === "succeeded" ? now : null,
        status === "failed" ? now : null,
        status === "unknown" ? now : null,
        fulfilmentId,
        claimToken,
        workerId,
        attemptId,
        now,
      );
    if (changed.changes !== 1) {
      throw new FulfilmentStoreError("claim-token-mismatch", "Fulfilment claim is no longer current.");
    }
  }

  private insertFulfilmentEvent(input: {
    fulfilmentId: string;
    attemptId?: string;
    eventType: string;
    fromStatus: FulfilmentStatus | null;
    toStatus: FulfilmentStatus | null;
    actor: string;
    reason?: string;
    evidenceReference?: string | null;
    createdAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO fulfilment_events
          (id, fulfilment_id, attempt_id, event_type, from_status, to_status,
           actor, reason, evidence_reference, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.fulfilmentId,
        input.attemptId ?? null,
        input.eventType,
        input.fromStatus,
        input.toStatus,
        input.actor,
        input.reason ?? null,
        input.evidenceReference ?? null,
        input.createdAt,
      );
  }

  private insertFulfilmentProviderReference(
    fulfilmentId: string,
    attemptId: string,
    reference: FulfilmentProviderReference,
    createdAt: number,
  ): void {
    if (
      reference === null ||
      typeof reference !== "object" ||
      Array.isArray(reference)
    ) {
      throw new FulfilmentStoreError("invalid-input", "Provider reference must be an object.");
    }
    const providerName = requireFulfilmentText(reference.providerName, "Provider name", 128);
    const providerReference = requireFulfilmentText(reference.providerReference, "Provider reference", 512);
    let metadataJson: string | null = null;
    if (reference.metadata !== undefined) {
      try {
        metadataJson = JSON.stringify(reference.metadata);
      } catch {
        throw new FulfilmentStoreError("invalid-input", "Provider metadata must be JSON serializable.");
      }
      if (metadataJson === undefined || metadataJson.length > 8192) {
        throw new FulfilmentStoreError("invalid-input", "Provider metadata exceeds the supported size.");
      }
    }
    this.db
      .prepare(
        `INSERT INTO fulfilment_provider_references
          (id, fulfilment_id, attempt_id, provider_name, provider_reference, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), fulfilmentId, attemptId, providerName, providerReference, metadataJson, createdAt);
  }

  close(): void {
    this.db.close();
  }
}
