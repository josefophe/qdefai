import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { decodeQoreAddress } from "./config";
import type { PaymentIntentRecord } from "./store";

const HYBRID_SIGNATURE_BYTES = 4627;
const HYBRID_ALGORITHM_ID_TO_NAME: Readonly<Record<string, string>> = {
  "1": "dilithium5",
};

export interface ExpectedPayment {
  txHash: string;
  senderAddress: string;
  recipient: string;
  denom: string;
  amountBaseUnits: string;
  memo: string;
}

export type TransactionCheck =
  | { ok: true }
  | { ok: false; reason: string };

interface DecodedSend {
  fromAddress: string;
  toAddress: string;
  amount: Array<{ denom: string; amount: string }>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function fail(reason: string): never {
  throw new Error(reason);
}

function decodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return fail("Malformed base64 value.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== value) return fail("Malformed or empty base64 value.");
  return bytes;
}

function decodeExpandedMsgSend(message: Record<string, unknown>): DecodedSend {
  const fromAddress = message.from_address;
  const toAddress = message.to_address;
  const rawAmount = message.amount;
  if (typeof fromAddress !== "string" || typeof toAddress !== "string" || !Array.isArray(rawAmount)) {
    return fail("Expanded MsgSend is missing from_address, to_address, or amount.");
  }

  const amount = rawAmount.map((entry) => {
    const coin = asRecord(entry);
    if (!coin || typeof coin.denom !== "string" || typeof coin.amount !== "string") {
      return fail("MsgSend contains a malformed Coin.");
    }
    return { denom: coin.denom, amount: coin.amount };
  });

  return { fromAddress, toAddress, amount };
}

export function decodeMsgSend(messageValue: unknown): DecodedSend {
  const message = asRecord(messageValue);
  if (!message || message["@type"] !== MsgSend.typeUrl) {
    return fail("Transaction message is not /cosmos.bank.v1beta1.MsgSend.");
  }

  const hasExpandedField = ["from_address", "to_address", "amount"].some((key) =>
    Object.hasOwn(message, key),
  );
  if (hasExpandedField) return decodeExpandedMsgSend(message);

  if (typeof message.value !== "string") {
    return fail("MsgSend has neither expanded fields nor an encoded Any value.");
  }

  try {
    const decoded = MsgSend.decode(decodeBase64(message.value));
    return {
      fromAddress: decoded.fromAddress,
      toAddress: decoded.toAddress,
      amount: decoded.amount.map((coin) => ({ denom: coin.denom, amount: coin.amount })),
    };
  } catch (cause) {
    return fail(`Could not decode MsgSend protobuf: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) return fail(`Malformed transaction response: ${name} is missing or invalid.`);
  return record;
}

function hybridAlgorithmName(algorithmId: unknown): string {
  let normalizedId: string;
  if (typeof algorithmId === "number" && Number.isSafeInteger(algorithmId) && algorithmId >= 0) {
    normalizedId = String(algorithmId);
  } else if (typeof algorithmId === "string" && /^(0|[1-9]\d*)$/.test(algorithmId)) {
    normalizedId = algorithmId;
  } else {
    return fail("Hybrid signature algorithm_id is missing or malformed.");
  }

  const algorithmName = HYBRID_ALGORITHM_ID_TO_NAME[normalizedId];
  if (!algorithmName) return fail(`Unsupported hybrid signature algorithm_id: ${normalizedId}.`);
  return algorithmName;
}

function verifyHybridEvidence(
  body: Record<string, unknown>,
  txResponse: Record<string, unknown>,
  expectedSenderAddress: string,
): void {
  const extensions: unknown[] = [];
  for (const key of ["extension_options", "non_critical_extension_options"]) {
    const candidate = body[key];
    if (candidate === undefined || candidate === null) continue;
    if (!Array.isArray(candidate)) return fail(`Malformed transaction response: ${key} is not an array.`);
    extensions.push(...candidate);
  }

  const hybridExtensions = extensions
    .map(asRecord)
    .filter((extension): extension is Record<string, unknown> =>
      typeof extension?.["@type"] === "string" && extension["@type"].includes("PQCHybridSignature"),
    );
  if (hybridExtensions.length !== 1) return fail("Required hybrid signature extension is missing or ambiguous.");

  const hybrid = hybridExtensions[0];
  const extensionAlgorithmName = hybridAlgorithmName(hybrid.algorithm_id);
  if (typeof hybrid.pqc_signature !== "string") return fail("Hybrid PQC signature is missing.");
  if (decodeBase64(hybrid.pqc_signature).length !== HYBRID_SIGNATURE_BYTES) {
    return fail(`Hybrid PQC signature is not ${HYBRID_SIGNATURE_BYTES} bytes.`);
  }

  if (!Array.isArray(txResponse.events)) return fail("Required hybrid-verification events are missing.");
  const hybridEvents = txResponse.events
    .map(asRecord)
    .filter((event) => event?.type === "pqc_hybrid_verify");
  if (hybridEvents.length !== 1) return fail("Required hybrid-verification event is missing or ambiguous.");

  const hybridEvent = hybridEvents[0];
  if (!hybridEvent) return fail("Required hybrid-verification event is missing.");
  const attributes = hybridEvent.attributes;
  if (!Array.isArray(attributes)) return fail("Hybrid-verification event attributes are missing.");
  const values = new Map<string, string>();
  for (const rawAttribute of attributes) {
    const attribute = asRecord(rawAttribute);
    if (
      !attribute ||
      typeof attribute.key !== "string" ||
      typeof attribute.value !== "string" ||
      values.has(attribute.key)
    ) {
      return fail("Hybrid-verification event attributes are malformed or duplicated.");
    }
    values.set(attribute.key, attribute.value);
  }

  const eventAddress = values.get("address");
  if (!eventAddress) return fail("Hybrid-verification event address is missing or malformed.");
  try {
    decodeQoreAddress(eventAddress);
  } catch {
    return fail("Hybrid-verification event address is malformed.");
  }
  if (eventAddress !== expectedSenderAddress) {
    return fail("Hybrid-verification event address does not match the bound wallet.");
  }

  const eventAlgorithmName = values.get("algorithm_id");
  if (!eventAlgorithmName) return fail("Hybrid-verification event algorithm_id is missing.");
  if (eventAlgorithmName !== extensionAlgorithmName) {
    return fail("Hybrid-verification event algorithm does not match the signature extension.");
  }
  if (values.get("status") !== "verified") return fail("QoreChain did not report verified hybrid signing.");
}

export function verifyTransactionResponse(
  responseValue: unknown,
  expected: ExpectedPayment,
): TransactionCheck {
  try {
    const response = requireRecord(responseValue, "root");
    const txResponse = requireRecord(response.tx_response, "tx_response");
    const tx = requireRecord(response.tx, "tx");
    const txHash = txResponse.txhash;
    if (typeof txHash !== "string" || txHash.toUpperCase() !== expected.txHash.toUpperCase()) {
      return { ok: false, reason: "Returned transaction hash does not match the requested hash." };
    }

    const height = txResponse.height;
    if (typeof height !== "string" || !/^[1-9]\d*$/.test(height)) {
      return { ok: false, reason: "Transaction is not committed at a positive block height." };
    }
    if (typeof txResponse.code !== "number" || !Number.isInteger(txResponse.code)) {
      return { ok: false, reason: "Transaction execution code is missing or malformed." };
    }
    if (txResponse.code !== 0) return { ok: false, reason: "Transaction execution failed on QoreChain." };

    const body = requireRecord(tx.body, "tx.body");
    if (body.memo !== expected.memo) return { ok: false, reason: "Transaction memo does not match this payment intent." };
    if (!Array.isArray(body.messages) || body.messages.length !== 1) {
      return { ok: false, reason: "Transaction must contain exactly one message." };
    }

    const send = decodeMsgSend(body.messages[0]);
    if (send.fromAddress !== expected.senderAddress) return { ok: false, reason: "Transaction sender does not match the bound wallet." };
    if (send.toAddress !== expected.recipient) return { ok: false, reason: "Transaction recipient does not match the expected recipient." };
    if (send.amount.length !== 1) return { ok: false, reason: "MsgSend must contain exactly one coin." };
    if (send.amount[0].denom !== expected.denom) return { ok: false, reason: "Payment denomination does not match uqor." };
    if (send.amount[0].amount !== expected.amountBaseUnits) {
      return { ok: false, reason: "Payment amount does not match the fixed base-unit amount." };
    }

    verifyHybridEvidence(body, txResponse, expected.senderAddress);
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      reason: cause instanceof Error ? cause.message : "Malformed transaction response.",
    };
  }
}

export function expectedPaymentFromIntent(intent: PaymentIntentRecord, txHash: string): ExpectedPayment {
  if (!intent.senderAddress) throw new Error("Payment intent has no bound sender.");
  return {
    txHash,
    senderAddress: intent.senderAddress,
    recipient: intent.recipient,
    denom: intent.denom,
    amountBaseUnits: intent.amountBaseUnits,
    memo: intent.memo,
  };
}
