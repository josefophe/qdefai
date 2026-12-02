import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { ApiError } from "./errors";
import {
  AirtimeFulfilmentError,
  AirtimeFulfilmentService,
} from "./airtimeFulfilment";
import { BalanceService, BalanceServiceError } from "./balanceService";
import { NetworkStatusService } from "./networkStatus";
import { PaymentService, PaymentServiceError } from "./service";
import type {
  OrderRecord,
  PaymentAttemptRecord,
  TransferAttemptRecord,
  TransferIntentRecord,
  WebSessionRecord,
} from "./store";
import type { MessageSignature } from "@qorechain/qoresign";
import {
  WalletAssociationService,
  WalletAssociationServiceError,
} from "./walletAssociation";
import {
  TransferService,
  TransferServiceError,
} from "./transferService";

const MAX_BODY_BYTES = 4096;
const MAX_SIGNATURE_BODY_BYTES = 16_384;
const SESSION_COOKIE = "qdefai_session";

async function readJson(
  request: IncomingMessage,
  maximumBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "Content-Type must be application/json.");
  }

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > maximumBytes) throw new ApiError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  if (length === 0) throw new ApiError(400, "A JSON request body is required.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function messageSignature(value: unknown): MessageSignature {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "A valid QoreX wallet signature is required.");
  }
  const signature = value as Record<string, unknown>;
  const classical = signature.classical;
  const pq = signature.pq;
  if (
    signature.signatureType !== "ml-dsa-87-hybrid" ||
    classical === null ||
    typeof classical !== "object" ||
    Array.isArray(classical) ||
    pq === null ||
    typeof pq !== "object" ||
    Array.isArray(pq)
  ) {
    throw new ApiError(400, "A valid hybrid QoreX wallet signature is required.");
  }
  const classicalSignature = classical as Record<string, unknown>;
  const postQuantumSignature = pq as Record<string, unknown>;
  if (
    (classicalSignature.keyType !== "secp256k1" &&
      classicalSignature.keyType !== "eth_secp256k1") ||
    typeof classicalSignature.publicKey !== "string" ||
    classicalSignature.publicKey.length > 256 ||
    typeof classicalSignature.signature !== "string" ||
    classicalSignature.signature.length > 256 ||
    postQuantumSignature.algorithmId !== 1 ||
    typeof postQuantumSignature.signature !== "string" ||
    postQuantumSignature.signature.length > 8192
  ) {
    throw new ApiError(400, "A valid hybrid QoreX wallet signature is required.");
  }
  return value as MessageSignature;
}

function requireExactKeys(body: Record<string, unknown>, keys: string[]): void {
  const actual = Object.keys(body).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new ApiError(400, `Request body must contain only: ${keys.join(", ")}.`);
  }
}

function requireNoBody(request: IncomingMessage): void {
  const contentLength = request.headers["content-length"];
  if (
    (contentLength !== undefined && contentLength !== "0") ||
    request.headers["transfer-encoding"] !== undefined
  ) {
    throw new ApiError(400, "This request must not include a body.");
  }
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const serialized = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(serialized),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(serialized);
}

function decodePathId(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, `${label} is malformed.`);
  }
}

function cookieValue(request: IncomingMessage, name: string): string | undefined {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const pair of cookieHeader.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }
  return undefined;
}

function setSessionCookie(response: ServerResponse, token: string): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "set-cookie",
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`,
  );
}

function getOrCreateSession(
  request: IncomingMessage,
  response: ServerResponse,
  service: PaymentService,
): WebSessionRecord {
  const token = cookieValue(request, SESSION_COOKIE);
  const existing = token ? service.getWebSession(token) : undefined;
  if (existing) return existing;

  const created = service.createWebSession();
  setSessionCookie(response, created.token);
  return { userId: created.userId, csrfToken: created.csrfToken, expiresAt: created.expiresAt };
}

function requireSession(request: IncomingMessage, service: PaymentService, requireCsrf: boolean): WebSessionRecord {
  const token = cookieValue(request, SESSION_COOKIE);
  const session = token ? service.getWebSession(token) : undefined;
  if (!session) throw new ApiError(401, "A valid web session is required.");

  if (requireCsrf) {
    const supplied = request.headers["x-csrf-token"];
    if (typeof supplied !== "string") throw new ApiError(403, "A valid CSRF token is required.");
    const expectedBuffer = Buffer.from(session.csrfToken);
    const suppliedBuffer = Buffer.from(supplied);
    if (
      expectedBuffer.length !== suppliedBuffer.length ||
      !timingSafeEqual(expectedBuffer, suppliedBuffer)
    ) {
      throw new ApiError(403, "A valid CSRF token is required.");
    }
  }

  return session;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === "::1") return true;
  const ipv4 = address?.startsWith("::ffff:") ? address.slice(7) : address;
  return Boolean(ipv4 && isIP(ipv4) === 4 && ipv4.split(".")[0] === "127");
}

function canInspectReloadlyCatalogue(request: IncomingMessage): boolean {
  const environment = process.env.NODE_ENV;
  const localEnvironment =
    environment === undefined || environment === "development" || environment === "test";
  return (
    localEnvironment &&
    process.env.QDEFAI_ENABLE_RELOADLY_CATALOGUE_INSPECTION === "true" &&
    isLoopbackAddress(request.socket.remoteAddress)
  );
}

function publicIntent(intent: OrderRecord["paymentIntent"]) {
  return {
    id: intent.id,
    orderId: intent.orderId,
    recipient: intent.recipient,
    denom: intent.denom,
    amountBaseUnits: intent.amountBaseUnits,
    chainId: intent.chainId,
    memo: intent.memo,
    expiresAt: intent.expiresAt,
    status: intent.status,
    txHash: intent.txHash,
  };
}

function publicOrder(
  order: OrderRecord,
  fulfilment?: ReturnType<PaymentService["getFulfilmentForOrder"]>,
  serviceDetails?: ReturnType<PaymentService["getServiceOrderDetails"]>,
) {
  return {
    id: order.id,
    serviceId: order.serviceId,
    serviceCode: order.serviceCode,
    serviceName: order.serviceName,
    category: order.category,
    status: order.status,
    amountBaseUnits: order.amountBaseUnits,
    denom: order.denom,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    paymentIntent: publicIntent(order.paymentIntent),
    ...(serviceDetails
      ? {
          serviceDetails: {
            recipientPhone: serviceDetails.recipientPhone,
            ...(serviceDetails.operatorName
              ? { operatorName: serviceDetails.operatorName }
              : {}),
            amountNgn: serviceDetails.amountNgn,
          },
        }
      : {}),
    ...(fulfilment ? { fulfilmentStatus: fulfilment.status } : {}),
  };
}

function publicPaymentAttempt(attempt: PaymentAttemptRecord) {
  return {
    id: attempt.id,
    paymentIntentId: attempt.paymentIntentId,
    status: attempt.status,
    txHash: attempt.txHash,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
  };
}

function publicTransferAttempt(attempt: TransferAttemptRecord) {
  return {
    id: attempt.id,
    transferId: attempt.transferId,
    status: attempt.status,
    txHash: attempt.txHash,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
  };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  service: PaymentService,
  networkStatus?: NetworkStatusService,
  balanceService?: BalanceService,
  walletAssociationService?: WalletAssociationService,
  notifyTelegramPairing?: (telegramUserId: string) => Promise<boolean>,
  transferService?: TransferService,
  notifyTelegramTransfer?: (transfer: TransferIntentRecord) => Promise<boolean>,
  airtimeFulfilment?: AirtimeFulfilmentService,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/network/status") {
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!networkStatus) {
      sendJson(response, 503, { error: "Network status service is not configured." });
      return;
    }
    sendJson(response, 200, await networkStatus.getStatus());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/session") {
    const session = getOrCreateSession(request, response, service);
    sendJson(response, 200, {
      user: { id: session.userId },
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/services") {
    sendJson(response, 200, { services: service.listServices() });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/reloadly/catalogue") {
    if (!canInspectReloadlyCatalogue(request)) {
      throw new ApiError(404, "API route was not found.");
    }
    requireSession(request, service, false);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    requireNoBody(request);
    if (!airtimeFulfilment) {
      throw new AirtimeFulfilmentError(503, "Reloadly Airtime & Data fulfilment is not configured.");
    }
    sendJson(response, 200, await airtimeFulfilment.listOperatorCatalogues());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/wallet/association") {
    const session = requireSession(request, service, false);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!walletAssociationService) {
      throw new WalletAssociationServiceError(503, "Wallet authorization is not configured.");
    }
    sendJson(response, 200, { association: walletAssociationService.getAssociation(session.userId) ?? null });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/telegram/pairings/inspect") {
    requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!walletAssociationService) {
      throw new WalletAssociationServiceError(503, "Wallet authorization is not configured.");
    }
    const body = await readJson(request);
    requireExactKeys(body, ["pairingToken"]);
    if (typeof body.pairingToken !== "string" || body.pairingToken.length > 128) {
      throw new ApiError(400, "A valid Telegram pairing token is required.");
    }
    sendJson(response, 200, {
      pairing: walletAssociationService.inspectTelegramPairing(body.pairingToken),
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/telegram/pairings/cancel") {
    requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!walletAssociationService) {
      throw new WalletAssociationServiceError(503, "Wallet authorization is not configured.");
    }
    const body = await readJson(request);
    requireExactKeys(body, ["pairingToken"]);
    if (typeof body.pairingToken !== "string" || body.pairingToken.length > 128) {
      throw new ApiError(400, "A valid Telegram pairing token is required.");
    }
    walletAssociationService.cancelTelegramPairing(body.pairingToken);
    sendJson(response, 200, { cancelled: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/wallet/association/challenges") {
    const session = requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!walletAssociationService) {
      throw new WalletAssociationServiceError(503, "Wallet authorization is not configured.");
    }
    const body = await readJson(request);
    const keys = Object.keys(body).sort().join(",");
    if (keys !== "address" && keys !== "address,pairingToken") {
      throw new ApiError(400, "Request body must contain address and an optional pairingToken.");
    }
    if (
      typeof body.address !== "string" ||
      body.address.length > 128 ||
      (body.pairingToken !== undefined && typeof body.pairingToken !== "string")
    ) {
      throw new ApiError(400, "A valid Diana qor address and pairing token are required.");
    }
    sendJson(
      response,
      201,
      walletAssociationService.createChallenge(
        session.userId,
        body.address,
        typeof body.pairingToken === "string" ? body.pairingToken : undefined,
      ),
    );
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/wallet/association/complete") {
    const session = requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!walletAssociationService) {
      throw new WalletAssociationServiceError(503, "Wallet authorization is not configured.");
    }
    const body = await readJson(request, MAX_SIGNATURE_BODY_BYTES);
    requireExactKeys(body, ["challengeId", "signature"]);
    if (typeof body.challengeId !== "string" || body.challengeId.length > 128) {
      throw new ApiError(400, "A valid wallet challenge ID is required.");
    }
    const result = await walletAssociationService.completeChallenge(
      session.userId,
      body.challengeId,
      messageSignature(body.signature),
    );
    const telegramNotified =
      result.telegramUserId && notifyTelegramPairing
        ? await notifyTelegramPairing(result.telegramUserId)
        : false;
    sendJson(response, 200, {
      association: result.association,
      telegramNotified,
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/wallet/balances") {
    const session = requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!balanceService) throw new BalanceServiceError(503, "Balance service is not configured.");
    const body = await readJson(request);
    requireExactKeys(body, ["address"]);
    if (typeof body.address !== "string" || body.address.length > 128) {
      throw new ApiError(400, "address must be a valid Diana qor address.");
    }
    sendJson(response, 200, await balanceService.getBalances(body.address, session.userId));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/telegram/link-challenges") {
    const session = requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    requireNoBody(request);
    sendJson(response, 201, service.createTelegramLinkChallenge(session.userId));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/orders") {
    const session = requireSession(request, service, true);
    const body = await readJson(request);
    if (typeof body.serviceId !== "string" || body.serviceId.length > 64) {
      throw new ApiError(400, "serviceId must be a string of at most 64 characters.");
    }
    const selectedService = service.listServices().find((item) => item.id === body.serviceId);
    if (
      selectedService?.category === "airtime" ||
      selectedService?.category === "mobile_data"
    ) {
      requireExactKeys(body, ["serviceId", "recipientPhone"]);
      if (typeof body.recipientPhone !== "string" || body.recipientPhone.length > 40) {
        throw new ApiError(400, "recipientPhone must be a string of at most 40 characters.");
      }
      if (!airtimeFulfilment) {
        throw new AirtimeFulfilmentError(503, "Reloadly Airtime & Data fulfilment is not configured.");
      }
      const details = await airtimeFulfilment.prepareOrder(
        selectedService.category,
        body.recipientPhone,
      );
      const order = service.createOrder(session.userId, body.serviceId, details);
      sendJson(response, 201, {
        order: publicOrder(order, undefined, service.getServiceOrderDetails(order.id)),
      });
      return;
    }
    requireExactKeys(body, ["serviceId"]);
    const order = service.createOrder(session.userId, body.serviceId);
    sendJson(response, 201, { order: publicOrder(order) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/orders") {
    const session = requireSession(request, service, false);
    sendJson(response, 200, {
      orders: service.listOrders(session.userId).map((order) =>
        publicOrder(
          order,
          service.getFulfilmentForOrder(order.id),
          service.getServiceOrderDetails(order.id),
        ),
      ),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/transfers/checkout") {
    const session = requireSession(request, service, false);
    const tokens = url.searchParams.getAll("token");
    if (tokens.length !== 1 || [...url.searchParams.keys()].some((key) => key !== "token")) {
      throw new ApiError(400, "A single transfer checkout token is required.");
    }
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");
    const transfer = transferService.getCheckout(session.userId, tokens[0]!);
    sendJson(response, 200, { transfer });
    return;
  }

  const transferConfirmMatch = url.pathname.match(/^\/api\/transfers\/([^/]+)\/confirm$/);
  if (request.method === "POST" && transferConfirmMatch) {
    const session = requireSession(request, service, true);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    requireNoBody(request);
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");
    sendJson(
      response,
      200,
      {
        transfer: transferService.confirmTransfer(
          session.userId,
          decodePathId(transferConfirmMatch[1]!, "Transfer id"),
        ),
      },
    );
    return;
  }

  const transferCurrentAttemptMatch = url.pathname.match(
    /^\/api\/transfers\/([^/]+)\/attempts\/current$/,
  );
  if (request.method === "GET" && transferCurrentAttemptMatch) {
    const session = requireSession(request, service, false);
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");
    const attempt = transferService.getCurrentAttempt(
      session.userId,
      decodePathId(transferCurrentAttemptMatch[1]!, "Transfer id"),
    );
    if (!attempt) throw new TransferServiceError(404, "Transfer attempt was not found.");
    sendJson(response, 200, { attempt: publicTransferAttempt(attempt) });
    return;
  }

  const transferAttemptsMatch = url.pathname.match(/^\/api\/transfers\/([^/]+)\/attempts$/);
  if (request.method === "POST" && transferAttemptsMatch) {
    const session = requireSession(request, service, true);
    const body = await readJson(request);
    requireExactKeys(body, ["attemptId"]);
    if (typeof body.attemptId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.attemptId)) {
      throw new ApiError(400, "Transfer attempt ID is malformed.");
    }
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");
    const result = transferService.reserveAttempt(
      session.userId,
      decodePathId(transferAttemptsMatch[1]!, "Transfer id"),
      body.attemptId,
    );
    sendJson(response, result.created ? 201 : 200, {
      attempt: publicTransferAttempt(result.attempt),
      created: result.created,
    });
    return;
  }

  const transferAttemptActionMatch = url.pathname.match(
    /^\/api\/transfers\/([^/]+)\/attempts\/([^/]+)\/(broadcasting|unknown|release|hash|verify)$/,
  );
  if (request.method === "POST" && transferAttemptActionMatch) {
    const session = requireSession(request, service, true);
    const transferId = decodePathId(transferAttemptActionMatch[1]!, "Transfer id");
    const attemptId = decodePathId(transferAttemptActionMatch[2]!, "Transfer attempt id");
    if (!/^[0-9a-f-]{36}$/i.test(attemptId)) throw new ApiError(400, "Transfer attempt ID is malformed.");
    const action = transferAttemptActionMatch[3];
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");

    if (action === "hash") {
      const body = await readJson(request);
      requireExactKeys(body, ["txHash"]);
      if (typeof body.txHash !== "string" || body.txHash.length > 128) {
        throw new ApiError(400, "txHash must be a string of at most 128 characters.");
      }
      const attempt = transferService.associateHash(session.userId, transferId, attemptId, body.txHash);
      sendJson(response, 200, { attempt: publicTransferAttempt(attempt) });
      return;
    }

    requireNoBody(request);
    if (action === "broadcasting") {
      const result = transferService.startAttempt(session.userId, transferId, attemptId);
      sendJson(response, 200, {
        attempt: publicTransferAttempt(result.attempt),
        started: result.started,
      });
      return;
    }
    if (action === "unknown") {
      const attempt = transferService.markAttemptUnknown(session.userId, transferId, attemptId);
      sendJson(response, 200, { attempt: publicTransferAttempt(attempt) });
      return;
    }
    if (action === "release") {
      const attempt = transferService.releaseAttempt(session.userId, transferId, attemptId);
      sendJson(response, 200, { attempt: publicTransferAttempt(attempt) });
      return;
    }
    const result = await transferService.verifyAttempt(session.userId, transferId, attemptId);
    if (result.newlyVerified && notifyTelegramTransfer) {
      await notifyTelegramTransfer(result.transferRecord);
    }
    sendJson(response, 200, {
      verification: result.verification,
      attempt: publicTransferAttempt(result.attempt),
      transfer: result.transfer,
    });
    return;
  }

  const transferReadMatch = url.pathname.match(/^\/api\/transfers\/([^/]+)$/);
  if (request.method === "GET" && transferReadMatch) {
    const session = requireSession(request, service, false);
    if (url.search) throw new ApiError(400, "This request must not include query parameters.");
    if (!transferService) throw new TransferServiceError(503, "QOR transfer service is not configured.");
    sendJson(response, 200, {
      transfer: transferService.getTransfer(
        session.userId,
        decodePathId(transferReadMatch[1]!, "Transfer id"),
      ),
    });
    return;
  }

  const orderMatch = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (request.method === "GET" && orderMatch) {
    const session = requireSession(request, service, false);
    const order = service.getOrder(session.userId, decodePathId(orderMatch[1], "Order id"));
    sendJson(response, 200, {
      order: publicOrder(
        order,
        service.getFulfilmentForOrder(order.id),
        service.getServiceOrderDetails(order.id),
      ),
    });
    return;
  }

  const bindMatch = url.pathname.match(/^\/api\/payment-intents\/([^/]+)\/bind$/);
  if (request.method === "POST" && bindMatch) {
    const session = requireSession(request, service, true);
    const body = await readJson(request);
    requireExactKeys(body, ["senderAddress"]);
    if (typeof body.senderAddress !== "string" || body.senderAddress.length > 128) {
      throw new ApiError(400, "senderAddress must be a string of at most 128 characters.");
    }
    service.bindSender(decodePathId(bindMatch[1], "Payment intent id"), session.userId, body.senderAddress);
    sendJson(response, 200, { bound: true });
    return;
  }

  const attemptCollectionMatch = url.pathname.match(/^\/api\/payment-intents\/([^/]+)\/attempts$/);
  if (request.method === "POST" && attemptCollectionMatch) {
    const session = requireSession(request, service, true);
    const body = await readJson(request);
    requireExactKeys(body, ["attemptId"]);
    if (typeof body.attemptId !== "string" || body.attemptId.length > 64) {
      throw new ApiError(400, "attemptId must be a string of at most 64 characters.");
    }
    const result = service.reservePaymentAttempt(
      decodePathId(attemptCollectionMatch[1], "Payment intent id"),
      session.userId,
      body.attemptId,
    );
    sendJson(response, result.created ? 201 : 200, {
      attempt: publicPaymentAttempt(result.attempt),
      created: result.created,
    });
    return;
  }

  const currentAttemptMatch = url.pathname.match(
    /^\/api\/payment-intents\/([^/]+)\/attempts\/current$/,
  );
  if (request.method === "GET" && currentAttemptMatch) {
    const session = requireSession(request, service, false);
    const attempt = service.getCurrentPaymentAttempt(
      decodePathId(currentAttemptMatch[1], "Payment intent id"),
      session.userId,
    );
    if (!attempt) throw new PaymentServiceError(404, "Payment attempt was not found.");
    sendJson(response, 200, { attempt: publicPaymentAttempt(attempt) });
    return;
  }

  const attemptRecoveryMatch = url.pathname.match(
    /^\/api\/payment-intents\/([^/]+)\/attempts\/recover$/,
  );
  if (request.method === "POST" && attemptRecoveryMatch) {
    const session = requireSession(request, service, true);
    requireNoBody(request);
    const recovery = await service.recoverPaymentAttempt(
      decodePathId(attemptRecoveryMatch[1], "Payment intent id"),
      session.userId,
    );
    sendJson(
      response,
      200,
      "verification" in recovery
        ? {
            outcome: recovery.outcome,
            verification: recovery.verification,
            attempt: publicPaymentAttempt(recovery.attempt),
          }
        : {
            outcome: recovery.outcome,
            ...("reason" in recovery ? { reason: recovery.reason } : {}),
            attempt: publicPaymentAttempt(recovery.attempt),
          },
    );
    return;
  }

  const attemptActionMatch = url.pathname.match(
    /^\/api\/payment-intents\/([^/]+)\/attempts\/([^/]+)\/(broadcasting|unknown|release|hash|verify)$/,
  );
  if (request.method === "POST" && attemptActionMatch) {
    const session = requireSession(request, service, true);
    const intentId = decodePathId(attemptActionMatch[1], "Payment intent id");
    const attemptId = decodePathId(attemptActionMatch[2], "Payment attempt id");
    const action = attemptActionMatch[3];

    if (action === "hash") {
      const body = await readJson(request);
      requireExactKeys(body, ["txHash"]);
      if (typeof body.txHash !== "string" || body.txHash.length > 128) {
        throw new ApiError(400, "txHash must be a string of at most 128 characters.");
      }
      const attempt = service.associatePaymentAttemptHash(intentId, session.userId, attemptId, body.txHash);
      sendJson(response, 200, { attempt: publicPaymentAttempt(attempt) });
      return;
    }

    requireNoBody(request);
    if (action === "broadcasting") {
      const result = service.startPaymentAttempt(intentId, session.userId, attemptId);
      sendJson(response, 200, {
        attempt: publicPaymentAttempt(result.attempt),
        started: result.started,
      });
      return;
    }
    if (action === "unknown") {
      const attempt = service.markPaymentAttemptUnknown(intentId, session.userId, attemptId);
      sendJson(response, 200, { attempt: publicPaymentAttempt(attempt) });
      return;
    }
    if (action === "release") {
      const attempt = service.releaseReservedPaymentAttempt(intentId, session.userId, attemptId);
      sendJson(response, 200, { attempt: publicPaymentAttempt(attempt) });
      return;
    }
    const result = await service.verifyPaymentAttempt(intentId, session.userId, attemptId);
    sendJson(response, 200, {
      verification: result.verification,
      attempt: publicPaymentAttempt(result.attempt),
    });
    return;
  }

  const verifyMatch = url.pathname.match(/^\/api\/payment-intents\/([^/]+)\/verify$/);
  if (request.method === "POST" && verifyMatch) {
    const session = requireSession(request, service, true);
    const body = await readJson(request);
    requireExactKeys(body, ["txHash"]);
    if (typeof body.txHash !== "string" || body.txHash.length > 128) {
      throw new ApiError(400, "txHash must be a string of at most 128 characters.");
    }
    sendJson(
      response,
      200,
      await service.verify(decodePathId(verifyMatch[1], "Payment intent id"), session.userId, body.txHash),
    );
    return;
  }

  throw new ApiError(404, "API route was not found.");
}

export function createApiServer(
  service: PaymentService,
  networkStatus?: NetworkStatusService,
  balanceService?: BalanceService,
  walletAssociationService?: WalletAssociationService,
  notifyTelegramPairing?: (telegramUserId: string) => Promise<boolean>,
  transferService?: TransferService,
  notifyTelegramTransfer?: (transfer: TransferIntentRecord) => Promise<boolean>,
  airtimeFulfilment?: AirtimeFulfilmentService,
): Server {
  return createServer((request, response) => {
    void handle(
      request,
      response,
      service,
      networkStatus,
      balanceService,
      walletAssociationService,
      notifyTelegramPairing,
      transferService,
      notifyTelegramTransfer,
      airtimeFulfilment,
    ).catch((cause: unknown) => {
      if (
        cause instanceof ApiError ||
        cause instanceof PaymentServiceError ||
        cause instanceof BalanceServiceError ||
        cause instanceof WalletAssociationServiceError ||
        cause instanceof TransferServiceError ||
        cause instanceof AirtimeFulfilmentError
      ) {
        sendJson(response, cause.statusCode, { error: cause.message });
        return;
      }
      console.error("Unhandled API error:", cause);
      sendJson(response, 500, { error: "Internal server error." });
    });
  });
}
