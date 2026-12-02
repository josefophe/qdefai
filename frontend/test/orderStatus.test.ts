import { describe, expect, it } from "vitest";
import type { Order } from "../src/api";
import { orderStatusLabel } from "../src/orderStatus";

const pendingOrder: Order = {
  id: "7c411808-617f-44fb-b891-fbb59579f2fd",
  serviceId: "airtime",
  serviceCode: "airtime",
  serviceName: "Airtime",
  category: "airtime",
  status: "pending_payment",
  amountBaseUnits: "10000",
  denom: "uqor",
  createdAt: 100,
  updatedAt: 100,
  paymentIntent: {
    id: "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6",
    orderId: "7c411808-617f-44fb-b891-fbb59579f2fd",
    recipient: "qor1merchant",
    denom: "uqor",
    amountBaseUnits: "10000",
    chainId: "qorechain-diana",
    memo: "qdefai-order-00000000000000000000000000000000",
    expiresAt: 1_000,
    status: "open",
    txHash: null,
  },
};

describe("order status label", () => {
  it("labels an expired unpaid order as expired, not awaiting payment", () => {
    expect(orderStatusLabel(pendingOrder, 1_000)).toBe("Expired");
    expect(orderStatusLabel(pendingOrder, 999)).toBe("Awaiting payment");
  });

  it("keeps terminal order statuses ahead of expiry", () => {
    expect(orderStatusLabel({ ...pendingOrder, status: "paid" }, 1_000)).toBe("Paid");
    expect(orderStatusLabel({ ...pendingOrder, status: "cancelled" }, 1_000)).toBe("Cancelled");
  });
});
