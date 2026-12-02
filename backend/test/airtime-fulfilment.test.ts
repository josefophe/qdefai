import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { toBech32 } from "@cosmjs/encoding";
import {
  AirtimeFulfilmentService,
} from "../src/airtimeFulfilment";
import {
  ReloadlyProviderError,
  type ReloadlySandboxAdapter,
} from "../src/reloadly";
import { PaymentStore } from "../src/store";

const BASE_TIME = 1_800_000_000_000;
const MERCHANT = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const SENDER = toBech32("qor", new Uint8Array(20).fill(0x22));
const ENV = {
  RELOADLY_CLIENT_ID: "test-client",
  RELOADLY_CLIENT_SECRET: "test-secret",
  RELOADLY_AIRTIME_AMOUNT_NGN: "100",
  RELOADLY_DATA_OPERATOR_ID: "777",
  RELOADLY_DATA_AMOUNT_NGN: "200",
  RELOADLY_OPERATOR_ID: "999",
};

function providerAdapter(overrides: Partial<ReloadlySandboxAdapter> = {}): ReloadlySandboxAdapter {
  return {
    async listOperators(_countryCode, includeData) {
      return [
        {
          operatorId: includeData ? 777 : 341,
          name: includeData ? "Example Data Network" : "Example Network",
          countryCode: "NG",
          active: true,
          supportsData: includeData === true,
          isDataOperator: includeData === true,
          fixedAmounts: [100],
          localFixedAmounts: [includeData ? 200 : 100],
          suggestedAmounts: [],
          localSuggestedAmounts: [],
        },
      ];
    },
    async discoverProducts() {
      return [];
    },
    async getOperatorProducts() {
      return [];
    },
    async lookupOperator() {
      return {
        operatorId: 341,
        name: "Example Network",
        countryCode: "NG",
        active: true,
        supportsData: false,
        isDataOperator: false,
        fixedAmounts: [100],
        localFixedAmounts: [100],
        suggestedAmounts: [],
        localSuggestedAmounts: [],
      };
    },
    async createTopup(input) {
      return {
        transactionId: "12345",
        status: "SUCCESSFUL",
        operatorId: input.operatorId,
        recipientPhone: input.phoneNumber,
      };
    },
    async getTopupStatus(transactionId) {
      return { transactionId, status: "SUCCESSFUL" };
    },
    ...overrides,
  };
}

function setup(
  adapter: ReloadlySandboxAdapter = providerAdapter(),
  serviceId = "airtime",
  operatorId = serviceId === "mobile-data" ? 777 : 341,
) {
  const store = new PaymentStore(":memory:");
  const user = store.createWebSession(BASE_TIME);
  const order = store.createOrderWithIntent({
    userId: user.userId,
    serviceId,
    recipient: MERCHANT,
    denom: "uqor",
    amountBaseUnits: "10000",
    chainId: "qorechain-diana",
    memo: `fulfilment-${randomBytes(8).toString("hex")}`,
    createdAt: BASE_TIME,
    expiresAt: BASE_TIME + 900_000,
    serviceOrderDetails: {
      recipientPhone: "2348012345678",
      operatorId,
      operatorName: serviceId === "mobile-data" ? "Example Data Network" : "Example Network",
      amountNgn: serviceId === "mobile-data" ? "200.00" : "100.00",
    },
  });
  const service = new AirtimeFulfilmentService(store, ENV, adapter, () => BASE_TIME + 100);
  return { store, order, service };
}

function recordVerifiedPayment(
  store: PaymentStore,
  order: ReturnType<PaymentStore["createOrderWithIntent"]>,
): void {
  const database = Reflect.get(store, "db") as {
    prepare(sql: string): {
      run(...values: unknown[]): unknown;
    };
  };
  const txHash = randomBytes(32).toString("hex").toUpperCase();
  database
    .prepare("UPDATE payment_intents SET status = 'paid', tx_hash = ?, sender_address = ? WHERE order_id = ?")
    .run(txHash, SENDER, order.id);
  database.prepare("UPDATE orders SET status = 'paid', updated_at = ? WHERE id = ?").run(BASE_TIME + 1, order.id);
  database
    .prepare(
      `INSERT INTO payment_transactions
        (tx_hash, payment_intent_id, order_id, user_id, sender_address, recipient_address,
         denom, amount_base_units, chain_id, verified_at, verification_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'chain_verifier')`,
    )
    .run(
      txHash,
      order.paymentIntent.id,
      order.id,
      order.userId,
      SENDER,
      MERCHANT,
      "uqor",
      "10000",
      "qorechain-diana",
      BASE_TIME + 1,
    );
}

describe("Airtime & Data fulfilment", () => {
  it("auto-detects the Airtime network using a normalized Nigerian number", async () => {
    const lookupOperator = vi.fn(providerAdapter().lookupOperator);
    const { store, service } = setup(providerAdapter({ lookupOperator }));
    try {
      await expect(service.prepareOrder("airtime", "08135678912")).resolves.toEqual({
        recipientPhone: "2348135678912",
        operatorId: 341,
        operatorName: "Example Network",
        amountNgn: "100.00",
      });
      expect(lookupOperator).toHaveBeenCalledWith("2348135678912");
    } finally {
      store.close();
    }
  });

  it("rejects invalid numbers before calling Reloadly", async () => {
    const lookupOperator = vi.fn(providerAdapter().lookupOperator);
    const { store, service } = setup(providerAdapter({ lookupOperator }));
    try {
      await expect(service.prepareOrder("airtime", "080123")).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(lookupOperator).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("rejects a detected operator that does not offer the configured denomination", async () => {
    const lookupOperator = vi.fn(async () => ({
      ...await providerAdapter().lookupOperator("2348135678912"),
      localFixedAmounts: [],
    }));
    const { store, service } = setup(providerAdapter({ lookupOperator }));
    try {
      await expect(service.prepareOrder("airtime", "08135678912")).rejects.toMatchObject({
        statusCode: 422,
      });
    } finally {
      store.close();
    }
  });

  it("uses the detected operator ID for fulfilment instead of a legacy operator setting", async () => {
    const detectedOperator = {
      ...await providerAdapter().lookupOperator("2348135678912"),
      operatorId: 777,
      name: "Detected Network",
    };
    const createTopup = vi.fn(providerAdapter().createTopup);
    const { store, service } = setup(
      providerAdapter({
        async lookupOperator() {
          return detectedOperator;
        },
        createTopup,
      }),
    );
    try {
      const details = await service.prepareOrder("airtime", "08135678912");
      const user = store.createWebSession(BASE_TIME + 1);
      const order = store.createOrderWithIntent({
        userId: user.userId,
        serviceId: "airtime",
        recipient: MERCHANT,
        denom: "uqor",
        amountBaseUnits: "10000",
        chainId: "qorechain-diana",
        memo: `detected-operator-${randomBytes(8).toString("hex")}`,
        createdAt: BASE_TIME + 1,
        expiresAt: BASE_TIME + 900_001,
        serviceOrderDetails: details,
      });
      recordVerifiedPayment(store, order);
      await service.fulfilVerifiedOrder(order.id);

      expect(details.operatorId).toBe(777);
      expect(createTopup).toHaveBeenCalledWith({
        operatorId: 777,
        amount: 100,
        phoneNumber: "2348135678912",
        customIdentifier: expect.stringMatching(/^qdefai-/),
      });
    } finally {
      store.close();
    }
  });

  it("preflights the configured data operator and denomination", async () => {
    const adapter = providerAdapter();
    const { store, service } = setup(adapter, "mobile-data");
    try {
      await expect(service.prepareOrder("mobile_data", "08012345678")).resolves.toEqual({
        recipientPhone: "2348012345678",
        operatorId: 777,
        operatorName: "Example Data Network",
        amountNgn: "200.00",
      });
    } finally {
      store.close();
    }
  });

  it("fulfils exactly once and only after a persisted verified payment", async () => {
    const createTopup = vi.fn(providerAdapter().createTopup);
    const { store, order, service } = setup(providerAdapter({ createTopup }), "airtime", 777);
    try {
      await expect(service.fulfilVerifiedOrder(order.id)).rejects.toMatchObject({
        reason: "order-not-paid",
      });
      expect(createTopup).not.toHaveBeenCalled();

      recordVerifiedPayment(store, order);
      await service.fulfilVerifiedOrder(order.id);
      await service.fulfilVerifiedOrder(order.id);

      expect(createTopup).toHaveBeenCalledTimes(1);
      expect(createTopup).toHaveBeenCalledWith({
        operatorId: 777,
        amount: 100,
        phoneNumber: "2348012345678",
        customIdentifier: expect.stringMatching(/^qdefai-/),
      });
      expect(store.getFulfilmentForOrder(order.id)).toMatchObject({ status: "succeeded" });
      const database = Reflect.get(store, "db") as {
        prepare(sql: string): { get(...values: unknown[]): unknown };
      };
      expect(
        database
          .prepare("SELECT provider_name, provider_reference FROM fulfilment_provider_references WHERE fulfilment_id = ?")
          .get(store.getFulfilmentForOrder(order.id)?.id),
      ).toEqual({ provider_name: "reloadly", provider_reference: "12345" });
    } finally {
      store.close();
    }
  });

  it("locks ambiguous provider outcomes as unknown without automatic resubmission", async () => {
    const createTopup = vi.fn().mockRejectedValue(
      new ReloadlyProviderError("timeout", "Reloadly sandbox request timed out."),
    );
    const { store, order, service } = setup(providerAdapter({ createTopup }));
    try {
      recordVerifiedPayment(store, order);
      await service.fulfilVerifiedOrder(order.id);
      await service.fulfilVerifiedOrder(order.id);

      expect(createTopup).toHaveBeenCalledTimes(1);
      expect(store.getFulfilmentForOrder(order.id)).toMatchObject({ status: "unknown" });
    } finally {
      store.close();
    }
  });
});
