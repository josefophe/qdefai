import type { Order } from "./api";

export function orderStatusLabel(order: Order, now = Date.now()): string {
  if (order.status === "paid") return "Paid";
  if (order.status === "cancelled") return "Cancelled";
  if (now >= order.paymentIntent.expiresAt) return "Expired";
  return "Awaiting payment";
}
