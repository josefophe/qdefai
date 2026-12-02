import { fromBech32 } from "@cosmjs/encoding";
import {
  DIANA_ASSETS,
  DIANA_CHAIN_ID,
  type DianaAssetDenom,
} from "../../shared/dianaAssets";

export interface WebSession {
  user: { id: string };
  csrfToken: string;
  expiresAt: number;
}

export interface TelegramLinkChallenge {
  challenge: string;
  expiresAt: number;
}

export interface WalletAssociation {
  userId: string;
  address: string;
  chainId: typeof DIANA_CHAIN_ID;
  verifiedAt: number;
  verificationMethod: "qorex-sign-arbitrary-qoresign";
}

export interface WalletAssociationChallenge {
  challengeId: string;
  message: string;
  expiresAt: number;
}

export interface TelegramPairing {
  telegramUserId: string;
  expiresAt: number;
}

export interface NetworkStatus {
  configuredNetwork: string;
  configuredChainId: "qorechain-diana";
  connectivity: "connected" | "unavailable";
  verifiedChainId: "qorechain-diana" | null;
  latestBlockHeight: string | null;
  latestBlockTime: string | null;
  lastSuccessfulCheckAt: number | null;
  message: string | null;
}

export interface AssetBalance {
  denom: DianaAssetDenom;
  symbol: string;
  name: string;
  decimals: number;
  amountBaseUnits: string;
}

export interface WalletBalanceResponse {
  chainId: typeof DIANA_CHAIN_ID;
  address: string;
  balances: AssetBalance[];
  fetchedAt: string;
}

export type ServiceCategory = "airtime" | "mobile_data" | "electricity";

export interface Service {
  id: string;
  code: string;
  category: ServiceCategory;
  name: string;
  active: boolean;
  amountBaseUnits: string;
  denom: string;
}

export interface PaymentIntent {
  id: string;
  orderId: string;
  recipient: string;
  denom: string;
  amountBaseUnits: string;
  chainId: string;
  memo: string;
  expiresAt: number;
  status: "open" | "paid";
  txHash: string | null;
}

export interface Order {
  id: string;
  serviceId: string;
  serviceCode: string;
  serviceName: string;
  category: ServiceCategory | "legacy";
  status: "pending_payment" | "paid" | "cancelled";
  amountBaseUnits: string;
  denom: string;
  createdAt: number;
  updatedAt: number;
  fulfilmentStatus?: "pending" | "claimed" | "succeeded" | "failed" | "unknown";
  serviceDetails?: {
    recipientPhone: string;
    operatorName?: string;
    amountNgn: string;
  };
  paymentIntent: PaymentIntent;
}

export type VerificationResult =
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

export type PaymentAttemptStatus =
  | "reserved"
  | "broadcasting"
  | "broadcast_unknown"
  | "hash_recorded"
  | "pending"
  | "rejected"
  | "verified"
  | "released";

export interface PaymentAttempt {
  id: string;
  paymentIntentId: string;
  status: PaymentAttemptStatus;
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export type TransferAttemptStatus = PaymentAttemptStatus;

export interface TransferAttempt {
  id: string;
  transferId: string;
  status: TransferAttemptStatus;
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TransferIntent {
  id: string;
  senderAddress: string;
  recipientTelegramId: string;
  recipientUsername: string;
  recipientAddress: string;
  amountBaseUnits: string;
  denom: "uqor";
  chainId: typeof DIANA_CHAIN_ID;
  memo: string;
  status: "pending" | "confirmed" | "verified" | "failed";
  txHash: string | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  verifiedAt: number | null;
  currentAttempt: TransferAttempt | null;
}

export type PaymentAttemptRecoveryResult =
  | {
      outcome: "incomplete" | "ambiguous";
      attempt: PaymentAttempt;
      reason: string;
    }
  | {
      outcome: "already_associated";
      attempt: PaymentAttempt;
      verification: VerificationResult;
    };

export class ApiResponseError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiResponseError";
  }
}

interface ApiErrorBody {
  error?: unknown;
}

const TX_HASH_PATTERN = /^(?:0x)?[0-9a-f]{64}$/i;
const PAYMENT_AMOUNT_PATTERN = /^[1-9]\d*$/;
const PAYMENT_MEMO_PATTERN = /^qdefai-order-[0-9a-f]{32}$/;
const PAYMENT_DENOM = "uqor";
const PAYMENT_CHAIN_ID = "qorechain-diana";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveBaseUnitAmount(value: unknown): value is string {
  return typeof value === "string" && PAYMENT_AMOUNT_PATTERN.test(value);
}

function isQoreAddress(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  try {
    const decoded = fromBech32(value);
    return decoded.prefix === "qor" && decoded.data.length > 0;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNetworkStatus(value: unknown): value is NetworkStatus {
  if (!isRecord(value)) return false;
  const connected = value.connectivity === "connected";
  const unavailable = value.connectivity === "unavailable";
  return (
    value.configuredNetwork === "Diana testnet" &&
    value.configuredChainId === PAYMENT_CHAIN_ID &&
    (connected || unavailable) &&
    (connected
      ? value.verifiedChainId === PAYMENT_CHAIN_ID
      : value.verifiedChainId === null) &&
    (value.latestBlockHeight === null ||
      (typeof value.latestBlockHeight === "string" && /^\d+$/.test(value.latestBlockHeight))) &&
    (value.latestBlockTime === null ||
      (typeof value.latestBlockTime === "string" &&
        Number.isFinite(Date.parse(value.latestBlockTime)))) &&
    (value.lastSuccessfulCheckAt === null ||
      (typeof value.lastSuccessfulCheckAt === "number" &&
        Number.isSafeInteger(value.lastSuccessfulCheckAt) &&
        value.lastSuccessfulCheckAt >= 0)) &&
    (value.message === null || typeof value.message === "string") &&
    (connected
      ? value.latestBlockHeight !== null && value.latestBlockTime !== null
      : value.latestBlockHeight === null && value.latestBlockTime === null)
  );
}

function isWalletBalanceResponse(
  value: unknown,
  expectedAddress: string,
): value is WalletBalanceResponse {
  if (
    !isRecord(value) ||
    value.chainId !== DIANA_CHAIN_ID ||
    value.address !== expectedAddress ||
    typeof value.fetchedAt !== "string" ||
    !Number.isFinite(Date.parse(value.fetchedAt)) ||
    !Array.isArray(value.balances) ||
    value.balances.length !== DIANA_ASSETS.length
  ) {
    return false;
  }

  return value.balances.every((balance, index) => {
    const asset = DIANA_ASSETS[index];
    if (!asset || !isRecord(balance)) return false;
    return (
      balance.denom === asset.denom &&
      balance.symbol === asset.symbol &&
      balance.name === asset.name &&
      balance.decimals === asset.decimals &&
      typeof balance.amountBaseUnits === "string" &&
      /^(0|[1-9]\d*)$/.test(balance.amountBaseUnits)
    );
  });
}

function isPaymentAttempt(value: unknown): value is PaymentAttempt {
  if (!isRecord(value)) return false;
  const noHashStatus =
    value.status === "reserved" ||
    value.status === "broadcasting" ||
    value.status === "broadcast_unknown" ||
    value.status === "released";
  const hashStatus =
    value.status === "hash_recorded" ||
    value.status === "pending" ||
    value.status === "rejected" ||
    value.status === "verified";
  return (
    typeof value.id === "string" &&
    typeof value.paymentIntentId === "string" &&
    (noHashStatus || hashStatus) &&
    (noHashStatus
      ? value.txHash === null
      : typeof value.txHash === "string" && TX_HASH_PATTERN.test(value.txHash.trim())) &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

function isTransferAttempt(value: unknown, transferId: string): value is TransferAttempt {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.transferId === transferId &&
    (value.status === "reserved" ||
      value.status === "broadcasting" ||
      value.status === "broadcast_unknown" ||
      value.status === "hash_recorded" ||
      value.status === "pending" ||
      value.status === "rejected" ||
      value.status === "verified" ||
      value.status === "released") &&
    ((value.status === "reserved" ||
      value.status === "broadcasting" ||
      value.status === "broadcast_unknown" ||
      value.status === "released")
      ? value.txHash === null
      : typeof value.txHash === "string" && TX_HASH_PATTERN.test(value.txHash)) &&
    typeof value.createdAt === "number" &&
    Number.isSafeInteger(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isSafeInteger(value.updatedAt)
  );
}

function isTransferIntent(value: unknown): value is TransferIntent {
  if (!isRecord(value)) return false;
  const validAttempt =
    value.currentAttempt === null || isTransferAttempt(value.currentAttempt, String(value.id));
  return (
    isNonEmptyString(value.id) &&
    isQoreAddress(value.senderAddress) &&
    typeof value.recipientTelegramId === "string" &&
    /^[1-9]\d*$/.test(value.recipientTelegramId) &&
    typeof value.recipientUsername === "string" &&
    /^[a-z][a-z0-9_]{4,31}$/.test(value.recipientUsername) &&
    isQoreAddress(value.recipientAddress) &&
    typeof value.amountBaseUnits === "string" &&
    /^[1-9]\d{0,77}$/.test(value.amountBaseUnits) &&
    value.denom === "uqor" &&
    value.chainId === DIANA_CHAIN_ID &&
    typeof value.memo === "string" &&
    /^qdefai-transfer-[0-9a-f]{32}$/.test(value.memo) &&
    (value.status === "pending" ||
      value.status === "confirmed" ||
      value.status === "verified" ||
      value.status === "failed") &&
    (value.txHash === null ||
      (typeof value.txHash === "string" && TX_HASH_PATTERN.test(value.txHash))) &&
    typeof value.createdAt === "number" &&
    Number.isSafeInteger(value.createdAt) &&
    typeof value.expiresAt === "number" &&
    Number.isSafeInteger(value.expiresAt) &&
    (value.confirmedAt === null ||
      (typeof value.confirmedAt === "number" && Number.isSafeInteger(value.confirmedAt))) &&
    (value.verifiedAt === null ||
      (typeof value.verifiedAt === "number" && Number.isSafeInteger(value.verifiedAt))) &&
    validAttempt
  );
}

function isOrder(value: unknown): value is Order {
  if (!isRecord(value) || !isRecord(value.paymentIntent)) return false;
  const intent = value.paymentIntent;
  const validServiceDetails =
    value.serviceDetails === undefined ||
    ((value.category === "airtime" || value.category === "mobile_data") &&
      isRecord(value.serviceDetails) &&
      isNonEmptyString(value.serviceDetails.recipientPhone) &&
      (value.serviceDetails.operatorName === undefined ||
        isNonEmptyString(value.serviceDetails.operatorName)) &&
      isNonEmptyString(value.serviceDetails.amountNgn) &&
      /^\d+(?:\.\d{1,2})?$/.test(value.serviceDetails.amountNgn));
  const validCategory =
    value.category === "airtime" ||
    value.category === "mobile_data" ||
    value.category === "electricity" ||
    value.category === "legacy";
  const validOrderStatus =
    value.status === "pending_payment" || value.status === "paid" || value.status === "cancelled";
  const validIntentStatus = intent.status === "open" || intent.status === "paid";

  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.serviceId) &&
    isNonEmptyString(value.serviceCode) &&
    isNonEmptyString(value.serviceName) &&
    validCategory &&
    validServiceDetails &&
    validOrderStatus &&
    isPositiveBaseUnitAmount(value.amountBaseUnits) &&
    isNonEmptyString(value.denom) &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    isNonEmptyString(intent.id) &&
    intent.orderId === value.id &&
    isQoreAddress(intent.recipient) &&
    isNonEmptyString(intent.denom) &&
    intent.denom === value.denom &&
    isPositiveBaseUnitAmount(intent.amountBaseUnits) &&
    intent.amountBaseUnits === value.amountBaseUnits &&
    isNonEmptyString(intent.chainId) &&
    // Migrated intents retain opaque memo text; backend verification compares it exactly.
    typeof intent.memo === "string" &&
    typeof intent.expiresAt === "number" &&
    Number.isFinite(intent.expiresAt) &&
    intent.expiresAt > value.createdAt &&
    validIntentStatus &&
    (value.status === "paid") === (intent.status === "paid") &&
    (intent.txHash === null || typeof intent.txHash === "string") &&
    (value.fulfilmentStatus === undefined ||
      value.fulfilmentStatus === "pending" ||
      value.fulfilmentStatus === "claimed" ||
      value.fulfilmentStatus === "succeeded" ||
      value.fulfilmentStatus === "failed" ||
      value.fulfilmentStatus === "unknown")
  );
}

export function hasCurrentPaymentTerms(order: Order): boolean {
  return (
    order.denom === PAYMENT_DENOM &&
    order.paymentIntent.denom === PAYMENT_DENOM &&
    order.paymentIntent.chainId === PAYMENT_CHAIN_ID
  );
}

function isNewlyCreatedOrder(value: unknown): value is Order {
  return (
    isOrder(value) &&
    hasCurrentPaymentTerms(value) &&
    PAYMENT_MEMO_PATTERN.test(value.paymentIntent.memo)
  );
}

function isOrderArray(value: unknown): value is Order[] {
  return Array.isArray(value) && value.every(isOrder);
}

function isVerificationResult(value: unknown): value is VerificationResult {
  if (!isRecord(value) || typeof value.txHash !== "string") return false;
  return (
    value.status === "verified" ||
    value.status === "pending" ||
    (value.status === "rejected" && typeof value.reason === "string")
  );
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin" });
  return readResponse<T>(response);
}

async function postJson<T>(path: string, csrfToken: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  return readResponse<T>(response);
}

async function readResponse<T>(response: Response): Promise<T> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Backend returned invalid JSON (HTTP ${response.status}).`);
  }

  if (!response.ok) {
    const error = payload as ApiErrorBody;
    throw new ApiResponseError(
      response.status,
      typeof error?.error === "string" ? error.error : `Backend request failed (HTTP ${response.status}).`,
    );
  }
  return payload as T;
}

async function postWithoutBody<T>(path: string, csrfToken: string): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-csrf-token": csrfToken },
  });
  return readResponse<T>(response);
}

function paymentAttemptPath(intentId: string, attemptId: string): string {
  return `/api/payment-intents/${encodeURIComponent(intentId)}/attempts/${encodeURIComponent(attemptId)}`;
}

export function getWebSession(): Promise<WebSession> {
  return getJson<WebSession>("/api/session");
}

export async function getWalletAssociation(): Promise<WalletAssociation | null> {
  const result = await getJson<unknown>("/api/wallet/association");
  if (!isRecord(result) || !("association" in result)) {
    throw new Error("Backend returned an invalid wallet-association response.");
  }
  if (result.association === null) return null;
  if (
    !isRecord(result.association) ||
    typeof result.association.userId !== "string" ||
    !isQoreAddress(result.association.address) ||
    result.association.chainId !== DIANA_CHAIN_ID ||
    typeof result.association.verifiedAt !== "number" ||
    !Number.isSafeInteger(result.association.verifiedAt) ||
    result.association.verifiedAt < 0 ||
    result.association.verificationMethod !== "qorex-sign-arbitrary-qoresign"
  ) {
    throw new Error("Backend returned an invalid wallet-association record.");
  }
  return {
    userId: result.association.userId,
    address: result.association.address,
    chainId: DIANA_CHAIN_ID,
    verifiedAt: result.association.verifiedAt,
    verificationMethod: "qorex-sign-arbitrary-qoresign",
  };
}

export async function inspectTelegramPairing(
  csrfToken: string,
  pairingToken: string,
): Promise<TelegramPairing> {
  const result = await postJson<unknown>("/api/telegram/pairings/inspect", csrfToken, {
    pairingToken,
  });
  if (
    !isRecord(result) ||
    !isRecord(result.pairing) ||
    typeof result.pairing.telegramUserId !== "string" ||
    !/^[1-9]\d*$/.test(result.pairing.telegramUserId) ||
    typeof result.pairing.expiresAt !== "number" ||
    !Number.isSafeInteger(result.pairing.expiresAt)
  ) {
    throw new Error("Backend returned an invalid Telegram pairing response.");
  }
  return {
    telegramUserId: result.pairing.telegramUserId,
    expiresAt: result.pairing.expiresAt,
  };
}

export async function cancelTelegramPairing(
  csrfToken: string,
  pairingToken: string,
): Promise<void> {
  const result = await postJson<unknown>("/api/telegram/pairings/cancel", csrfToken, {
    pairingToken,
  });
  if (!isRecord(result) || result.cancelled !== true) {
    throw new Error("Backend did not confirm Telegram pairing cancellation.");
  }
}

export async function createWalletAssociationChallenge(
  csrfToken: string,
  address: string,
  pairingToken?: string,
): Promise<WalletAssociationChallenge> {
  const result = await postJson<unknown>("/api/wallet/association/challenges", csrfToken, {
    address,
    ...(pairingToken ? { pairingToken } : {}),
  });
  if (
    !isRecord(result) ||
    typeof result.challengeId !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(result.challengeId) ||
    typeof result.message !== "string" ||
    result.message.length === 0 ||
    new TextEncoder().encode(result.message).length > 4096 ||
    typeof result.expiresAt !== "number" ||
    !Number.isSafeInteger(result.expiresAt)
  ) {
    throw new Error("Backend returned an invalid wallet-authorization challenge.");
  }
  return {
    challengeId: result.challengeId,
    message: result.message,
    expiresAt: result.expiresAt,
  };
}

export async function completeWalletAssociation(
  csrfToken: string,
  challengeId: string,
  signature: unknown,
): Promise<{ association: WalletAssociation; telegramNotified: boolean }> {
  const result = await postJson<unknown>("/api/wallet/association/complete", csrfToken, {
    challengeId,
    signature,
  });
  if (
    !isRecord(result) ||
    !isRecord(result.association) ||
    typeof result.association.userId !== "string" ||
    !isQoreAddress(result.association.address) ||
    result.association.chainId !== DIANA_CHAIN_ID ||
    typeof result.association.verifiedAt !== "number" ||
    !Number.isSafeInteger(result.association.verifiedAt) ||
    result.association.verificationMethod !== "qorex-sign-arbitrary-qoresign" ||
    typeof result.telegramNotified !== "boolean"
  ) {
    throw new Error("Backend returned an invalid wallet-association completion response.");
  }
  return {
    association: {
      userId: result.association.userId,
      address: result.association.address,
      chainId: DIANA_CHAIN_ID,
      verifiedAt: result.association.verifiedAt,
      verificationMethod: "qorex-sign-arbitrary-qoresign",
    },
    telegramNotified: result.telegramNotified,
  };
}

export async function getNetworkStatus(): Promise<NetworkStatus> {
  const result = await getJson<unknown>("/api/network/status");
  if (!isNetworkStatus(result)) {
    throw new Error("Backend returned an invalid network-status response.");
  }
  return result;
}

export async function getWalletBalances(
  csrfToken: string,
  address: string,
): Promise<WalletBalanceResponse> {
  const result = await postJson<unknown>("/api/wallet/balances", csrfToken, { address });
  if (!isWalletBalanceResponse(result, address)) {
    throw new Error("Backend returned an invalid Diana wallet-balance response.");
  }
  return result;
}

export async function listServices(): Promise<Service[]> {
  const result = await getJson<{ services: Service[] }>("/api/services");
  return result.services;
}

export async function listOrders(): Promise<Order[]> {
  const result = await getJson<unknown>("/api/orders");
  if (!isRecord(result) || !isOrderArray(result.orders)) {
    throw new Error("Backend returned an invalid order-list response.");
  }
  return result.orders;
}

export async function getOrder(orderId: string): Promise<Order> {
  const result = await getJson<{ order: Order }>(`/api/orders/${encodeURIComponent(orderId)}`);
  return result.order;
}

export async function createOrder(
  csrfToken: string,
  serviceId: string,
  recipientPhone?: string,
): Promise<Order> {
  const body =
    recipientPhone === undefined
      ? { serviceId }
      : { serviceId, recipientPhone };
  const result = await postJson<unknown>("/api/orders", csrfToken, body);
  if (!isRecord(result) || !isNewlyCreatedOrder(result.order)) {
    throw new Error("Backend returned an invalid order-creation response.");
  }
  return result.order;
}

export async function createTelegramLinkChallenge(
  csrfToken: string,
): Promise<TelegramLinkChallenge> {
  const result = await postWithoutBody<unknown>("/api/telegram/link-challenges", csrfToken);
  if (
    !isRecord(result) ||
    Object.keys(result).length !== 2 ||
    typeof result.challenge !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(result.challenge) ||
    typeof result.expiresAt !== "number" ||
    !Number.isSafeInteger(result.expiresAt) ||
    result.expiresAt <= 0
  ) {
    throw new Error("Backend returned an invalid Telegram link-challenge response.");
  }
  return { challenge: result.challenge, expiresAt: result.expiresAt };
}

export function bindSender(
  csrfToken: string,
  intentId: string,
  senderAddress: string,
): Promise<{ bound: true }> {
  return postJson(`/api/payment-intents/${encodeURIComponent(intentId)}/bind`, csrfToken, {
    senderAddress,
  });
}

export function verifyTransaction(
  csrfToken: string,
  intentId: string,
  txHash: string,
): Promise<VerificationResult> {
  return postJson(`/api/payment-intents/${encodeURIComponent(intentId)}/verify`, csrfToken, {
    txHash,
  });
}

export async function getCurrentPaymentAttempt(intentId: string): Promise<PaymentAttempt | null> {
  try {
    const result = await getJson<unknown>(
      `/api/payment-intents/${encodeURIComponent(intentId)}/attempts/current`,
    );
    if (!isRecord(result) || !isPaymentAttempt(result.attempt)) {
      throw new Error("Backend returned an invalid payment-attempt response.");
    }
    if (result.attempt.paymentIntentId !== intentId) {
      throw new Error("Backend returned an attempt for a different payment intent.");
    }
    return result.attempt;
  } catch (cause) {
    if (
      cause instanceof ApiResponseError &&
      cause.statusCode === 404 &&
      cause.message === "Payment attempt was not found."
    ) {
      return null;
    }
    throw cause;
  }
}

export async function recoverPaymentAttempt(
  csrfToken: string,
  intentId: string,
): Promise<PaymentAttemptRecoveryResult> {
  const result = await postWithoutBody<unknown>(
    `/api/payment-intents/${encodeURIComponent(intentId)}/attempts/recover`,
    csrfToken,
  );
  if (!isRecord(result) || !isPaymentAttempt(result.attempt)) {
    throw new Error("Backend returned an invalid payment-recovery response.");
  }
  if (result.attempt.paymentIntentId !== intentId) {
    throw new Error("Backend returned a recovery attempt for a different payment intent.");
  }
  if (
    (result.outcome === "incomplete" || result.outcome === "ambiguous") &&
    typeof result.reason === "string"
  ) {
    return {
      outcome: result.outcome,
      reason: result.reason,
      attempt: result.attempt,
    };
  }
  if (
    result.outcome === "already_associated" &&
    isVerificationResult(result.verification)
  ) {
    return {
      outcome: result.outcome,
      attempt: result.attempt,
      verification: result.verification,
    };
  }
  throw new Error("Backend returned an unsupported payment-recovery outcome.");
}

export function reservePaymentAttempt(
  csrfToken: string,
  intentId: string,
  attemptId: string,
): Promise<{ attempt: PaymentAttempt; created: boolean }> {
  return postJson(
    `/api/payment-intents/${encodeURIComponent(intentId)}/attempts`,
    csrfToken,
    { attemptId },
  );
}

export function startPaymentAttempt(
  csrfToken: string,
  intentId: string,
  attemptId: string,
): Promise<{ attempt: PaymentAttempt; started: boolean }> {
  return postWithoutBody(`${paymentAttemptPath(intentId, attemptId)}/broadcasting`, csrfToken);
}

export function markPaymentAttemptUnknown(
  csrfToken: string,
  intentId: string,
  attemptId: string,
): Promise<{ attempt: PaymentAttempt }> {
  return postWithoutBody(`${paymentAttemptPath(intentId, attemptId)}/unknown`, csrfToken);
}

export function releasePaymentAttempt(
  csrfToken: string,
  intentId: string,
  attemptId: string,
): Promise<{ attempt: PaymentAttempt }> {
  return postWithoutBody(`${paymentAttemptPath(intentId, attemptId)}/release`, csrfToken);
}

export function associatePaymentAttemptHash(
  csrfToken: string,
  intentId: string,
  attemptId: string,
  txHash: string,
): Promise<{ attempt: PaymentAttempt }> {
  return postJson(`${paymentAttemptPath(intentId, attemptId)}/hash`, csrfToken, { txHash });
}

export function verifyRecordedPaymentAttempt(
  csrfToken: string,
  intentId: string,
  attemptId: string,
): Promise<{ verification: VerificationResult; attempt: PaymentAttempt }> {
  return postWithoutBody(`${paymentAttemptPath(intentId, attemptId)}/verify`, csrfToken);
}

function transferAttemptPath(transferId: string, attemptId: string): string {
  return `/api/transfers/${encodeURIComponent(transferId)}/attempts/${encodeURIComponent(attemptId)}`;
}

export async function getTransferCheckout(token: string): Promise<TransferIntent> {
  const result = await getJson<unknown>(
    `/api/transfers/checkout?token=${encodeURIComponent(token)}`,
  );
  if (!isRecord(result) || !isTransferIntent(result.transfer)) {
    throw new Error("Backend returned an invalid transfer-checkout response.");
  }
  return result.transfer;
}

export async function getTransfer(transferId: string): Promise<TransferIntent> {
  const result = await getJson<unknown>(`/api/transfers/${encodeURIComponent(transferId)}`);
  if (!isRecord(result) || !isTransferIntent(result.transfer)) {
    throw new Error("Backend returned an invalid transfer response.");
  }
  return result.transfer;
}

export async function confirmTransferById(
  csrfToken: string,
  transferId: string,
): Promise<TransferIntent> {
  const result = await postWithoutBody(
    `/api/transfers/${encodeURIComponent(transferId)}/confirm`,
    csrfToken,
  );
  if (!isRecord(result) || !isTransferIntent(result.transfer)) {
    throw new Error("Backend returned an invalid confirmed-transfer response.");
  }
  return result.transfer;
}

export async function getCurrentTransferAttempt(
  transferId: string,
): Promise<TransferAttempt | null> {
  try {
    const result = await getJson<unknown>(
      `/api/transfers/${encodeURIComponent(transferId)}/attempts/current`,
    );
    if (!isRecord(result) || !isTransferAttempt(result.attempt, transferId)) {
      throw new Error("Backend returned an invalid transfer-attempt response.");
    }
    return result.attempt;
  } catch (cause) {
    if (
      cause instanceof ApiResponseError &&
      cause.statusCode === 404 &&
      cause.message === "Transfer attempt was not found."
    ) {
      return null;
    }
    throw cause;
  }
}

export async function reserveTransferAttempt(
  csrfToken: string,
  transferId: string,
  attemptId: string,
): Promise<{ attempt: TransferAttempt; created: boolean }> {
  const result = await postJson<unknown>(
    `/api/transfers/${encodeURIComponent(transferId)}/attempts`,
    csrfToken,
    { attemptId },
  );
  if (
    !isRecord(result) ||
    !isTransferAttempt(result.attempt, transferId) ||
    typeof result.created !== "boolean"
  ) {
    throw new Error("Backend returned an invalid transfer-attempt reservation.");
  }
  return { attempt: result.attempt, created: result.created };
}

export async function startTransferAttempt(
  csrfToken: string,
  transferId: string,
  attemptId: string,
): Promise<{ attempt: TransferAttempt; started: boolean }> {
  const result = await postWithoutBody(
    `${transferAttemptPath(transferId, attemptId)}/broadcasting`,
    csrfToken,
  );
  if (
    !isRecord(result) ||
    !isTransferAttempt(result.attempt, transferId) ||
    typeof result.started !== "boolean"
  ) {
    throw new Error("Backend returned an invalid transfer-broadcast response.");
  }
  return { attempt: result.attempt, started: result.started };
}

export async function markTransferAttemptUnknown(
  csrfToken: string,
  transferId: string,
  attemptId: string,
): Promise<TransferAttempt> {
  const result = await postWithoutBody(
    `${transferAttemptPath(transferId, attemptId)}/unknown`,
    csrfToken,
  );
  if (!isRecord(result) || !isTransferAttempt(result.attempt, transferId)) {
    throw new Error("Backend returned an invalid transfer-attempt response.");
  }
  return result.attempt;
}

export async function releaseTransferAttempt(
  csrfToken: string,
  transferId: string,
  attemptId: string,
): Promise<TransferAttempt> {
  const result = await postWithoutBody(
    `${transferAttemptPath(transferId, attemptId)}/release`,
    csrfToken,
  );
  if (!isRecord(result) || !isTransferAttempt(result.attempt, transferId)) {
    throw new Error("Backend returned an invalid transfer-attempt response.");
  }
  return result.attempt;
}

export async function associateTransferAttemptHash(
  csrfToken: string,
  transferId: string,
  attemptId: string,
  txHash: string,
): Promise<TransferAttempt> {
  const result = await postJson<unknown>(
    `${transferAttemptPath(transferId, attemptId)}/hash`,
    csrfToken,
    { txHash },
  );
  if (!isRecord(result) || !isTransferAttempt(result.attempt, transferId)) {
    throw new Error("Backend returned an invalid transfer-hash association response.");
  }
  return result.attempt;
}

export async function verifyRecordedTransferAttempt(
  csrfToken: string,
  transferId: string,
  attemptId: string,
): Promise<{
  verification: VerificationResult;
  attempt: TransferAttempt;
  transfer: TransferIntent;
}> {
  const result = await postWithoutBody(
    `${transferAttemptPath(transferId, attemptId)}/verify`,
    csrfToken,
  );
  if (
    !isRecord(result) ||
    !isVerificationResult(result.verification) ||
    !isTransferAttempt(result.attempt, transferId) ||
    !isTransferIntent(result.transfer)
  ) {
    throw new Error("Backend returned an invalid transfer-verification response.");
  }
  return {
    verification: result.verification,
    attempt: result.attempt,
    transfer: result.transfer,
  };
}
