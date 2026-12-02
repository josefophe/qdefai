import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { toBech32 } from "@cosmjs/encoding";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";
import { decodeMsgSend, verifyTransactionResponse } from "../src/verification";

const HASH = "A".repeat(64);
const recipient = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const sender = toBech32("qor", new Uint8Array(20).fill(0x11));

const config: RuntimeConfig = {
  merchantAddress: recipient,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  rpcUrl: "https://rpc-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
};

const DIANA_HASH = "1CFB373EFA4BAF1928B6017E8FCF26DFD528F9A83DD83FE3E2DA8D41660EB8F7";
const DIANA_SENDER = "qor12q0l47kk5ggjpgy8a9wmjdxgqsn5whvxtal0vq";
const DIANA_RECIPIENT = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const DIANA_MEMO = "qdefai-order-07921f244353ba1e31188f72c8ae6c7e";

interface DianaResponseOptions {
  eventAddress?: string;
  includeEventAddress?: boolean;
  eventAlgorithm?: string;
  extensionAlgorithmId?: string | number;
  eventCount?: number;
}

function sanitizedDianaResponse(options: DianaResponseOptions = {}): Record<string, unknown> {
  const attributes = [
    ...(options.includeEventAddress === false
      ? []
      : [{ key: "address", value: options.eventAddress ?? DIANA_SENDER }]),
    { key: "algorithm_id", value: options.eventAlgorithm ?? "dilithium5" },
    { key: "status", value: "verified" },
  ];
  const event = { type: "pqc_hybrid_verify", attributes };

  return {
    tx: {
      body: {
        messages: [
          {
            "@type": MsgSend.typeUrl,
            from_address: DIANA_SENDER,
            to_address: DIANA_RECIPIENT,
            amount: [{ denom: "uqor", amount: "10000" }],
          },
        ],
        memo: DIANA_MEMO,
        extension_options: [
          {
            "@type": "/qorechain.pqc.v1.PQCHybridSignature",
            algorithm_id: options.extensionAlgorithmId ?? 1,
            pqc_signature: Buffer.alloc(4627, 7).toString("base64"),
          },
        ],
        non_critical_extension_options: [],
      },
    },
    tx_response: {
      txhash: DIANA_HASH,
      height: "11031442",
      code: 0,
      events: Array.from({ length: options.eventCount ?? 1 }, () => event),
    },
  };
}

const dianaExpectedPayment = {
  txHash: DIANA_HASH,
  senderAddress: DIANA_SENDER,
  recipient: DIANA_RECIPIENT,
  denom: "uqor",
  amountBaseUnits: "10000",
  memo: DIANA_MEMO,
};

function validResponse(memo: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  const signature = Buffer.alloc(4627, 7).toString("base64");
  const message = {
    "@type": MsgSend.typeUrl,
    from_address: sender,
    to_address: recipient,
    amount: [{ denom: "uqor", amount: "10000" }],
    ...(changes.message as Record<string, unknown> | undefined),
  };
  const body = {
    messages: [message],
    memo,
    extension_options: [
      {
        "@type": "/qorechain.pqc.v1.PQCHybridSignature",
        algorithm_id: "1",
        pqc_signature: signature,
      },
    ],
    non_critical_extension_options: [],
    ...(changes.body as Record<string, unknown> | undefined),
  };
  const txResponse = {
    txhash: HASH,
    height: "123",
    code: 0,
    events: [
      {
        type: "pqc_hybrid_verify",
        attributes: [
          { key: "address", value: sender },
          { key: "algorithm_id", value: "dilithium5" },
          { key: "status", value: "verified" },
        ],
      },
    ],
    ...(changes.txResponse as Record<string, unknown> | undefined),
  };
  return {
    tx: { body, ...(changes.tx as Record<string, unknown> | undefined) },
    tx_response: txResponse,
    ...(changes.root as Record<string, unknown> | undefined),
  };
}

class FixtureChain implements ChainGateway {
  network = "qorechain-diana";
  rpcNetwork = "qorechain-diana";
  response: unknown | null = null;
  transactionCalls = 0;

  async getNetwork(): Promise<string> {
    return this.network;
  }

  async getRpcNetwork(): Promise<string> {
    return this.rpcNetwork;
  }

  async getTransaction(): Promise<unknown | null> {
    this.transactionCalls += 1;
    return this.response;
  }

  async searchTransactionsByRecipient() {
    return { totalCount: 0, hashes: [] };
  }
}

interface Fixture {
  service: PaymentService;
  store: PaymentStore;
  chain: FixtureChain;
  userId: string;
  orderId: string;
  intentId: string;
  memo: string;
  clock: { value: number };
}

function setup(): Fixture {
  const store = new PaymentStore(":memory:");
  const chain = new FixtureChain();
  const clock = { value: 1_800_000_000_000 };
  const service = new PaymentService(config, store, chain, () => clock.value);
  const session = service.createWebSession();
  const order = service.createOrder(session.userId, "airtime");
  service.bindSender(order.paymentIntent.id, session.userId, sender);
  chain.response = validResponse(order.paymentIntent.memo);
  return {
    service,
    store,
    chain,
    userId: session.userId,
    orderId: order.id,
    intentId: order.paymentIntent.id,
    memo: order.paymentIntent.memo,
    clock,
  };
}

const openStores: PaymentStore[] = [];

function trackedSetup(): Fixture {
  const fixture = setup();
  prepareAttempt(fixture, fixture.intentId);
  openStores.push(fixture.store);
  return fixture;
}

function prepareAttempt(fixture: Fixture, intentId: string, txHash = HASH): string {
  const attemptId = randomUUID();
  fixture.service.reservePaymentAttempt(intentId, fixture.userId, attemptId);
  fixture.service.startPaymentAttempt(intentId, fixture.userId, attemptId);
  fixture.service.associatePaymentAttemptHash(intentId, fixture.userId, attemptId, txHash);
  return attemptId;
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
});

describe("MsgSend decoding", () => {
  it("decodes generated protobuf bytes from an Any value", () => {
    const bytes = MsgSend.encode(
      MsgSend.fromPartial({
        fromAddress: sender,
        toAddress: recipient,
        amount: [{ denom: "uqor", amount: "10000" }],
      }),
    ).finish();
    const decoded = decodeMsgSend({
      "@type": MsgSend.typeUrl,
      value: Buffer.from(bytes).toString("base64"),
    });

    expect(decoded).toEqual({
      fromAddress: sender,
      toAddress: recipient,
      amount: [{ denom: "uqor", amount: "10000" }],
    });
  });

  it("reads the expanded REST MsgSend form demonstrated by the workshop", () => {
    const decoded = decodeMsgSend({
      "@type": MsgSend.typeUrl,
      from_address: sender,
      to_address: recipient,
      amount: [{ denom: "uqor", amount: "10000" }],
    });
    expect(decoded.toAddress).toBe(recipient);
    expect(decoded.amount).toEqual([{ denom: "uqor", amount: "10000" }]);
  });
});

describe("PQC verification event validation", () => {
  it("accepts a sanitized response matching the actual Diana transaction shape", () => {
    expect(verifyTransactionResponse(sanitizedDianaResponse(), dianaExpectedPayment)).toEqual({ ok: true });
  });

  it("rejects a verification event for another account", () => {
    const otherAccount = toBech32("qor", new Uint8Array(20).fill(0x33));
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ eventAddress: otherAccount }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Hybrid-verification event address does not match the bound wallet." });
  });

  it("rejects a verification event with no address attribute", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ includeEventAddress: false }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Hybrid-verification event address is missing or malformed." });
  });

  it("rejects a malformed verification event address", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ eventAddress: "not-a-qore-address" }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Hybrid-verification event address is malformed." });
  });

  it("rejects an event algorithm that disagrees with the extension algorithm", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ eventAlgorithm: "dilithium3" }),
      dianaExpectedPayment,
    )).toMatchObject({
      ok: false,
      reason: "Hybrid-verification event algorithm does not match the signature extension.",
    });
  });

  it("rejects unsupported extension algorithm IDs", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ extensionAlgorithmId: 2 }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Unsupported hybrid signature algorithm_id: 2." });
  });

  it("rejects a missing PQC verification event", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ eventCount: 0 }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Required hybrid-verification event is missing or ambiguous." });
  });

  it("rejects duplicate PQC verification events", () => {
    expect(verifyTransactionResponse(
      sanitizedDianaResponse({ eventCount: 2 }),
      dianaExpectedPayment,
    )).toMatchObject({ ok: false, reason: "Required hybrid-verification event is missing or ambiguous." });
  });
});

describe("independent transaction verification", () => {
  it("accepts a committed, exact single MsgSend with chain-reported hybrid evidence", async () => {
    const fixture = trackedSetup();
    const result = await fixture.service.verify(fixture.intentId, fixture.userId, HASH);
    expect(result).toEqual({ status: "verified", txHash: HASH });
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId).status).toBe("paid");
    expect(fixture.store.hasAcceptedHash(HASH)).toBe(true);
  });

  it.each([
    ["wrong recipient", { message: { to_address: sender } }],
    ["wrong amount", { message: { amount: [{ denom: "uqor", amount: "10001" }] } }],
    ["wrong denomination", { message: { amount: [{ denom: "other", amount: "10000" }] } }],
    ["wrong sender", { message: { from_address: recipient } }],
    ["wrong memo", { body: { memo: "not-this-intent" } }],
    ["multiple messages", { body: { messages: [{ "@type": MsgSend.typeUrl }, { "@type": MsgSend.typeUrl }] } }],
    ["failed execution", { txResponse: { code: 7 } }],
    ["mismatched transaction hash", { txResponse: { txhash: "B".repeat(64) } }],
    ["uncommitted transaction height", { txResponse: { height: "0" } }],
    ["missing hybrid evidence", { txResponse: { events: [] } }],
    ["missing hybrid extension", { body: { extension_options: [], non_critical_extension_options: [] } }],
    ["wrong hybrid signature size", {
      body: {
        extension_options: [{
          "@type": "/qorechain.pqc.v1.PQCHybridSignature",
          algorithm_id: "1",
          pqc_signature: Buffer.alloc(100).toString("base64"),
        }],
      },
    }],
    ["malformed transaction response", { root: { tx_response: null } }],
  ])("rejects %s", async (_label, changes) => {
    const fixture = trackedSetup();
    fixture.chain.response = validResponse(fixture.memo, changes);
    const result = await fixture.service.verify(fixture.intentId, fixture.userId, HASH);
    expect(result.status).toBe("rejected");
    expect(fixture.service.getOrder(fixture.userId, fixture.orderId).status).toBe("pending_payment");
  });

  it("rejects a transaction from the wrong network without querying its hash", async () => {
    const fixture = trackedSetup();
    fixture.chain.network = "qorechain-vladi";
    const result = await fixture.service.verify(fixture.intentId, fixture.userId, HASH);
    expect(result.status).toBe("rejected");
    expect(fixture.chain.transactionCalls).toBe(0);
  });

  it("returns pending when the transaction is not yet committed", async () => {
    const fixture = trackedSetup();
    fixture.chain.response = null;
    expect(await fixture.service.verify(fixture.intentId, fixture.userId, HASH)).toEqual({ status: "pending", txHash: HASH });
  });

  it("rejects a transaction hash already accepted for another intent", async () => {
    const fixture = trackedSetup();
    expect(await fixture.service.verify(fixture.intentId, fixture.userId, HASH)).toEqual({ status: "verified", txHash: HASH });

    const secondOrder = fixture.service.createOrder(fixture.userId, "mobile-data");
    fixture.service.bindSender(secondOrder.paymentIntent.id, fixture.userId, sender);
    expect(() => prepareAttempt(fixture, secondOrder.paymentIntent.id, HASH)).toThrow(
      "Transaction hash has already been accepted or associated.",
    );
  });

  it("rejects an already-paid payment intent", async () => {
    const fixture = trackedSetup();
    expect(await fixture.service.verify(fixture.intentId, fixture.userId, HASH)).toEqual({ status: "verified", txHash: HASH });
    expect(await fixture.service.verify(fixture.intentId, fixture.userId, HASH)).toEqual({ status: "verified", txHash: HASH });
    expect(() =>
      fixture.service.reservePaymentAttempt(fixture.intentId, fixture.userId, randomUUID()),
    ).toThrow("Payment intent is already paid.");
  });

  it("allows verification of a matching committed payment after the intent expires", async () => {
    const fixture = trackedSetup();
    fixture.chain.response = validResponse(fixture.memo);
    const intent = fixture.service.getCurrentPaymentAttempt(fixture.intentId, fixture.userId);
    expect(intent).toBeDefined();
    fixture.clock.value = fixture.clock.value + 15 * 60 * 1000 + 1;

    expect(await fixture.service.verify(fixture.intentId, fixture.userId, HASH)).toEqual({ status: "verified", txHash: HASH });
  });

  it("does not allow binding a wallet after the intent expires", () => {
    const fixture = trackedSetup();
    const order = fixture.service.createOrder(fixture.userId, "electricity");
    fixture.clock.value = order.paymentIntent.expiresAt + 1;
    expect(() => fixture.service.bindSender(order.paymentIntent.id, fixture.userId, sender)).toThrow(
      "Payment intent has expired.",
    );
  });

  it("rejects malformed or non-hex transaction hashes before querying the chain", async () => {
    const fixture = trackedSetup();
    await expect(fixture.service.verify(fixture.intentId, fixture.userId, "not-a-hash")).rejects.toThrow(
      "Transaction hash must contain exactly 64 hexadecimal characters.",
    );
    expect(fixture.chain.transactionCalls).toBe(0);
  });

  it("does not allow binding the merchant address as the paying wallet", () => {
    const fixture = trackedSetup();
    const unbound = fixture.service.createOrder(fixture.userId, "electricity");
    expect(() => fixture.service.bindSender(unbound.paymentIntent.id, fixture.userId, recipient)).toThrow(
      "The merchant address cannot be used as the paying wallet.",
    );
  });
});
