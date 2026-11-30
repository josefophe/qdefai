import { afterEach, describe, expect, it } from "vitest";
import { toBech32 } from "@cosmjs/encoding";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";
import { decodeMsgSend } from "../src/verification";

const HASH = "A".repeat(64);
const recipient = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const sender = toBech32("qor", new Uint8Array(20).fill(0x11));

const config: RuntimeConfig = {
  merchantAddress: recipient,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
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
          { key: "status", value: "verified" },
          { key: "address", value: sender },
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
  response: unknown | null = null;
  transactionCalls = 0;

  async getNetwork(): Promise<string> {
    return this.network;
  }

  async getTransaction(): Promise<unknown | null> {
    this.transactionCalls += 1;
    return this.response;
  }
}

interface Fixture {
  service: PaymentService;
  store: PaymentStore;
  chain: FixtureChain;
  intentId: string;
  memo: string;
  clock: { value: number };
}

function setup(): Fixture {
  const store = new PaymentStore(":memory:");
  const chain = new FixtureChain();
  const clock = { value: 1_800_000_000_000 };
  const service = new PaymentService(config, store, chain, () => clock.value);
  const intent = service.createIntent();
  service.bindSender(intent.id, sender);
  chain.response = validResponse(intent.memo);
  return { service, store, chain, intentId: intent.id, memo: intent.memo, clock };
}

const openStores: PaymentStore[] = [];

function trackedSetup(): Fixture {
  const fixture = setup();
  openStores.push(fixture.store);
  return fixture;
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

describe("independent transaction verification", () => {
  it("accepts a committed, exact single MsgSend with chain-reported hybrid evidence", async () => {
    const fixture = trackedSetup();
    const result = await fixture.service.verify(fixture.intentId, HASH);
    expect(result).toEqual({ status: "verified", txHash: HASH });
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
    const result = await fixture.service.verify(fixture.intentId, HASH);
    expect(result.status).toBe("rejected");
  });

  it("rejects a transaction from the wrong network without querying its hash", async () => {
    const fixture = trackedSetup();
    fixture.chain.network = "qorechain-vladi";
    const result = await fixture.service.verify(fixture.intentId, HASH);
    expect(result.status).toBe("rejected");
    expect(fixture.chain.transactionCalls).toBe(0);
  });

  it("returns pending when the transaction is not yet committed", async () => {
    const fixture = trackedSetup();
    fixture.chain.response = null;
    expect(await fixture.service.verify(fixture.intentId, HASH)).toEqual({ status: "pending", txHash: HASH });
  });

  it("rejects a transaction hash already accepted for another intent", async () => {
    const fixture = trackedSetup();
    expect(await fixture.service.verify(fixture.intentId, HASH)).toEqual({ status: "verified", txHash: HASH });

    const secondIntent = fixture.service.createIntent();
    fixture.service.bindSender(secondIntent.id, sender);
    const result = await fixture.service.verify(secondIntent.id, HASH);
    expect(result).toEqual({
      status: "rejected",
      txHash: HASH,
      reason: "Transaction hash has already been accepted.",
    });
  });

  it("rejects an already-paid payment intent", async () => {
    const fixture = trackedSetup();
    expect(await fixture.service.verify(fixture.intentId, HASH)).toEqual({ status: "verified", txHash: HASH });
    const result = await fixture.service.verify(fixture.intentId, "B".repeat(64));
    expect(result).toEqual({
      status: "rejected",
      txHash: "B".repeat(64),
      reason: "Payment intent has already been paid.",
    });
  });

  it("allows verification of a matching committed payment after the intent expires", async () => {
    const fixture = trackedSetup();
    const intent = fixture.service.createIntent();
    fixture.service.bindSender(intent.id, sender);
    fixture.chain.response = validResponse(intent.memo);
    fixture.clock.value = intent.expiresAt + 1;

    expect(await fixture.service.verify(intent.id, HASH)).toEqual({ status: "verified", txHash: HASH });
  });

  it("does not allow binding a wallet after the intent expires", () => {
    const fixture = trackedSetup();
    const intent = fixture.service.createIntent();
    fixture.clock.value = intent.expiresAt + 1;
    expect(() => fixture.service.bindSender(intent.id, sender)).toThrow("Payment intent has expired.");
  });

  it("rejects malformed or non-hex transaction hashes before querying the chain", async () => {
    const fixture = trackedSetup();
    await expect(fixture.service.verify(fixture.intentId, "not-a-hash")).rejects.toThrow(
      "Transaction hash must contain exactly 64 hexadecimal characters.",
    );
    expect(fixture.chain.transactionCalls).toBe(0);
  });

  it("does not allow binding the merchant address as the paying wallet", () => {
    const fixture = trackedSetup();
    const unbound = fixture.service.createIntent();
    expect(() => fixture.service.bindSender(unbound.id, recipient)).toThrow(
      "The merchant address cannot be used as the paying wallet.",
    );
  });
});
