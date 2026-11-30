import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ApiError } from "./errors";
import { PaymentService, PaymentServiceError } from "./service";

const MAX_BODY_BYTES = 4096;

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "Content-Type must be application/json.");
  }

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_BODY_BYTES) throw new ApiError(413, "Request body is too large.");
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

function requireExactKeys(body: Record<string, unknown>, keys: string[]): void {
  const actual = Object.keys(body).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new ApiError(400, `Request body must contain only: ${keys.join(", ")}.`);
  }
}

function requireEmptyBody(request: IncomingMessage): void {
  const contentLength = request.headers["content-length"];
  const hasBodyLength = contentLength !== undefined && Number(contentLength) !== 0;
  if (hasBodyLength || request.headers["transfer-encoding"] !== undefined) {
    throw new ApiError(400, "Payment-intent creation does not accept client-supplied payment terms.");
  }
}

function decodeIntentId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "Payment intent id is malformed.");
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

function publicIntent(intent: ReturnType<PaymentService["createIntent"]>) {
  return {
    id: intent.id,
    recipient: intent.recipient,
    denom: intent.denom,
    amountBaseUnits: intent.amountBaseUnits,
    chainId: intent.chainId,
    memo: intent.memo,
    expiresAt: intent.expiresAt,
  };
}

async function handle(request: IncomingMessage, response: ServerResponse, service: PaymentService): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/payment-intents") {
    requireEmptyBody(request);
    const intent = service.createIntent();
    sendJson(response, 201, publicIntent(intent));
    return;
  }

  const bindMatch = url.pathname.match(/^\/api\/payment-intents\/([^/]+)\/bind$/);
  if (request.method === "POST" && bindMatch) {
    const body = await readJson(request);
    requireExactKeys(body, ["senderAddress"]);
    if (typeof body.senderAddress !== "string" || body.senderAddress.length > 128) {
      throw new ApiError(400, "senderAddress must be a string of at most 128 characters.");
    }
    service.bindSender(decodeIntentId(bindMatch[1]), body.senderAddress);
    sendJson(response, 200, { bound: true });
    return;
  }

  const verifyMatch = url.pathname.match(/^\/api\/payment-intents\/([^/]+)\/verify$/);
  if (request.method === "POST" && verifyMatch) {
    const body = await readJson(request);
    requireExactKeys(body, ["txHash"]);
    if (typeof body.txHash !== "string" || body.txHash.length > 128) {
      throw new ApiError(400, "txHash must be a string of at most 128 characters.");
    }
    sendJson(response, 200, await service.verify(decodeIntentId(verifyMatch[1]), body.txHash));
    return;
  }

  throw new ApiError(404, "API route was not found.");
}

export function createApiServer(service: PaymentService): Server {
  return createServer((request, response) => {
    void handle(request, response, service).catch((cause: unknown) => {
      if (cause instanceof ApiError || cause instanceof PaymentServiceError) {
        sendJson(response, cause.statusCode, { error: cause.message });
        return;
      }
      console.error("Unhandled API error:", cause);
      sendJson(response, 500, { error: "Internal server error." });
    });
  });
}
