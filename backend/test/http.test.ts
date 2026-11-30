import { afterEach, describe, expect, it } from "vitest";
import { toBech32 } from "@cosmjs/encoding";
import type { AddressInfo } from "node:net";
import type { ChainGateway } from "../src/chain";
import type { RuntimeConfig } from "../src/config";
import { createApiServer } from "../src/http";
import { PaymentService } from "../src/service";
import { PaymentStore } from "../src/store";

const merchant = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const payer = toBech32("qor", new Uint8Array(20).fill(0x22));
const config: RuntimeConfig = {
  merchantAddress: merchant,
  merchantAddressBytes: 20,
  paymentAmountUqor: "10000",
  restUrl: "https://api-testnet.qore.host",
  chainId: "qorechain-diana",
  denom: "uqor",
};

const stores: PaymentStore[] = [];
const servers: ReturnType<typeof createApiServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const store of stores.splice(0)) store.close();
});

async function startApi(): Promise<string> {
  const store = new PaymentStore(":memory:");
  stores.push(store);
  const chain: ChainGateway = {
    async getNetwork() {
      return "qorechain-diana";
    },
    async getTransaction() {
      return null;
    },
  };
  const server = createApiServer(new PaymentService(config, store, chain));
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("payment intent HTTP API", () => {
  it("returns fixed backend terms and binds only a valid public Qore address", async () => {
    const baseUrl = await startApi();
    const createResponse = await fetch(`${baseUrl}/api/payment-intents`, { method: "POST" });
    const intent = (await createResponse.json()) as Record<string, unknown>;

    expect(createResponse.status).toBe(201);
    expect(intent).toMatchObject({
      recipient: merchant,
      denom: "uqor",
      amountBaseUnits: "10000",
      chainId: "qorechain-diana",
    });
    expect(intent.memo).toMatch(/^qdefai-poc-[0-9a-f]{32}$/);
    expect(intent).not.toHaveProperty("senderAddress");
    expect(intent).not.toHaveProperty("txHash");

    const bindResponse = await fetch(`${baseUrl}/api/payment-intents/${intent.id}/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ senderAddress: payer }),
    });
    expect(bindResponse.status).toBe(200);
  });

  it("rejects extra client-supplied intent terms", async () => {
    const baseUrl = await startApi();
    const createResponse = await fetch(`${baseUrl}/api/payment-intents`, { method: "POST" });
    const intent = (await createResponse.json()) as { id: string };
    const response = await fetch(`${baseUrl}/api/payment-intents/${intent.id}/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ senderAddress: payer, recipient: payer, amountBaseUnits: "1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "Request body must contain only: senderAddress." });
  });

  it("rejects client-supplied terms when creating an intent", async () => {
    const baseUrl = await startApi();
    const response = await fetch(`${baseUrl}/api/payment-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipient: payer, amountBaseUnits: "1", memo: "client-choice" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Payment-intent creation does not accept client-supplied payment terms.",
    });
  });
});
