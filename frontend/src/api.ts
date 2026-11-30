export interface PaymentIntent {
  id: string;
  recipient: string;
  denom: string;
  amountBaseUnits: string;
  chainId: string;
  memo: string;
  expiresAt: number;
}

export type VerificationResult =
  | { status: "verified"; txHash: string }
  | { status: "pending"; txHash: string }
  | { status: "rejected"; txHash: string; reason: string };

interface ApiErrorBody {
  error?: unknown;
}

async function postJson<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Backend returned invalid JSON (HTTP ${response.status}).`);
  }

  if (!response.ok) {
    const error = payload as ApiErrorBody;
    throw new Error(
      typeof error?.error === "string" ? error.error : `Backend request failed (HTTP ${response.status}).`,
    );
  }

  return payload as T;
}

export function createPaymentIntent(): Promise<PaymentIntent> {
  return postJson<PaymentIntent>("/api/payment-intents");
}

export function bindSender(intentId: string, senderAddress: string): Promise<{ bound: true }> {
  return postJson(`/api/payment-intents/${encodeURIComponent(intentId)}/bind`, { senderAddress });
}

export function verifyTransaction(intentId: string, txHash: string): Promise<VerificationResult> {
  return postJson(`/api/payment-intents/${encodeURIComponent(intentId)}/verify`, { txHash });
}
