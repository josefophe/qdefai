// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const qorexMocks = vi.hoisted(() => ({
  getQorexNative: vi.fn(),
  hasCapability: vi.fn(),
  qorexSignAndBroadcast: vi.fn(),
}));

const msgSendMocks = vi.hoisted(() => ({
  fromPartial: vi.fn(),
  encode: vi.fn(),
}));

vi.mock("@qorechain/qorex-types", () => qorexMocks);
vi.mock("cosmjs-types/cosmos/bank/v1beta1/tx", () => ({
  MsgSend: {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    fromPartial: msgSendMocks.fromPartial,
    encode: msgSendMocks.encode,
  },
}));

import { App } from "../src/App";

const ORDER_A_ID = "7c411808-617f-44fb-b891-fbb59579f2fd";
const ORDER_B_ID = "ac6da425-bb2c-4c93-b341-90165be137ad";
const INTENT_A_ID = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
const INTENT_B_ID = "e359a11d-a792-4fc6-8ca0-cfdd634e5145";
const ATTEMPT_ID = "f96a1c96-b7a2-42d2-bf82-71bcf31f4ab3";
const TEST_WALLET_ADDRESS = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const CONFLICT_MESSAGE = "An unresolved payment attempt already exists.";
const UNSUPPORTED_PAYMENT_TERMS_MESSAGE =
  "This order's stored payment terms are unsupported by the current Diana configuration. It can be viewed but not paid here.";

function makeOrder(
  id: string,
  intentId: string,
  serviceName: string,
  serviceCode: string,
  category: "airtime" | "mobile_data",
) {
  return {
    id,
    serviceId: serviceCode,
    serviceCode,
    serviceName,
    category,
    status: "pending_payment",
    amountBaseUnits: "10000",
    denom: "uqor",
    createdAt: 1,
    updatedAt: 1,
    paymentIntent: {
      id: intentId,
      orderId: id,
      recipient: "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes",
      denom: "uqor",
      amountBaseUnits: "10000",
      chainId: "qorechain-diana",
      memo: `qdefai-order-${id.replace(/-/g, "")}`,
      expiresAt: Date.now() + 60 * 60 * 1000,
      status: "open",
      txHash: null,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buttonContaining(text: string): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const button =
    buttons.find((candidate) => candidate.textContent?.trim() === text) ??
    buttons.find((candidate) => candidate.textContent?.includes(text));
  if (!button) throw new Error(`Could not find button containing "${text}".`);
  return button;
}

async function flushUi(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }
}

describe("mounted App payment conflict handling", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.append(container);
    window.localStorage.clear();

    qorexMocks.getQorexNative.mockReturnValue({
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: TEST_WALLET_ADDRESS })),
      signAndBroadcast: vi.fn(),
    });
    qorexMocks.hasCapability.mockReturnValue(true);
    qorexMocks.qorexSignAndBroadcast.mockResolvedValue({ txHash: "A".repeat(64) });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
        await flushUi();
      });
      root = undefined;
    }
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function mountApp(): Promise<void> {
    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await flushUi();
    });
  }

  async function click(button: HTMLButtonElement): Promise<void> {
    await act(async () => {
      button.click();
      await flushUi();
    });
  }

  function installBackendMock(
    options: {
      malformedAfterInitialOrderList?: boolean;
      invalidPaymentTermsAfterInitialOrderList?: boolean;
      currentAttemptFailureAfterInitialLookup?: "unavailable" | "malformed" | "mismatched";
      unsupportedPaymentTerms?: "denomination" | "chain";
      unassociatedWallet?: boolean;
      airtimeServiceDetails?: {
        recipientPhone: string;
        operatorName: string;
        amountNgn: string;
      };
    } = {},
  ): {
    fetchMock: ReturnType<typeof vi.fn>;
    getCurrentAttemptReads: string[];
    currentAttemptFailureResponses: string[];
    reservationRequests: string[];
    senderBindingRequests: string[];
    injectUnsupportedTermsOnNextOrderList: (terms: "denomination" | "chain") => void;
  } {
    const orderA = {
      ...makeOrder(ORDER_A_ID, INTENT_A_ID, "Airtime", "airtime", "airtime"),
      ...(options.airtimeServiceDetails
        ? { serviceDetails: options.airtimeServiceDetails }
        : {}),
    };
    const baseOrderB = makeOrder(ORDER_B_ID, INTENT_B_ID, "Mobile data", "mobile-data", "mobile_data");
    const orderB =
      options.unsupportedPaymentTerms === "denomination"
        ? {
            ...baseOrderB,
            denom: "uold",
            paymentIntent: { ...baseOrderB.paymentIntent, denom: "uold" },
          }
        : options.unsupportedPaymentTerms === "chain"
          ? {
              ...baseOrderB,
              paymentIntent: { ...baseOrderB.paymentIntent, chainId: "qorechain-old" },
            }
          : baseOrderB;
    const orders = [orderA, orderB];
    const getCurrentAttemptReads: string[] = [];
    const currentAttemptFailureResponses: string[] = [];
    const currentAttemptReadCounts = new Map<string, number>();
    const reservationRequests: string[] = [];
    const senderBindingRequests: string[] = [];
    let orderListReads = 0;
    let conflictExists = false;
    let nextOrderListOverride: typeof orders | undefined;

    const injectUnsupportedTermsOnNextOrderList = (terms: "denomination" | "chain") => {
      const currentOrder = orders.find((order) => order.id === ORDER_B_ID);
      if (!currentOrder) throw new Error("Expected the Mobile data order in the mock.");
      const unsupportedOrder =
        terms === "denomination"
          ? {
              ...currentOrder,
              denom: "uold",
              paymentIntent: { ...currentOrder.paymentIntent, denom: "uold" },
            }
          : {
              ...currentOrder,
              paymentIntent: { ...currentOrder.paymentIntent, chainId: "qorechain-old" },
            };
      nextOrderListOverride = [orderA, unsupportedOrder];
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (path === "/api/session" && method === "GET") {
        return jsonResponse({
          user: { id: "session-user" },
          csrfToken: "csrf-test-token",
          expiresAt: Date.now() + 60 * 60 * 1000,
        });
      }
      if (path === "/api/services" && method === "GET") {
        return jsonResponse({
          services: [
            {
              id: "airtime",
              code: "airtime",
              category: "airtime",
              name: "Airtime",
              active: true,
              amountBaseUnits: "10000",
              denom: "uqor",
            },
          ],
        });
      }
      if (path === "/api/orders" && method === "GET") {
        orderListReads += 1;
        if (nextOrderListOverride) {
          const refreshedOrders = nextOrderListOverride;
          nextOrderListOverride = undefined;
          return jsonResponse({ orders: refreshedOrders });
        }
        if (options.malformedAfterInitialOrderList && orderListReads > 1) {
          return jsonResponse({ orders: null });
        }
        if (options.invalidPaymentTermsAfterInitialOrderList && orderListReads > 1) {
          return jsonResponse({
            orders: [
              orderA,
              {
                ...orderB,
                amountBaseUnits: "0",
                paymentIntent: { ...orderB.paymentIntent, amountBaseUnits: "0" },
              },
            ],
          });
        }
        return jsonResponse({ orders });
      }
      if (path === "/api/wallet/association" && method === "GET") {
        return jsonResponse({
          association: options.unassociatedWallet
            ? null
            : {
                userId: "session-user",
                address: TEST_WALLET_ADDRESS,
                chainId: "qorechain-diana",
                verifiedAt: 1,
                verificationMethod: "qorex-sign-arbitrary-qoresign",
              },
        });
      }

      const orderMatch = path.match(/^\/api\/orders\/([^/]+)$/);
      if (orderMatch && method === "GET") {
        const order = orders.find((candidate) => candidate.id === decodeURIComponent(orderMatch[1]));
        return order ? jsonResponse({ order }) : jsonResponse({ error: "Order was not found." }, 404);
      }

      const currentAttemptMatch = path.match(
        /^\/api\/payment-intents\/([^/]+)\/attempts\/current$/,
      );
      if (currentAttemptMatch && method === "GET") {
        const intentId = decodeURIComponent(currentAttemptMatch[1]);
        getCurrentAttemptReads.push(intentId);
        const readCount = (currentAttemptReadCounts.get(intentId) ?? 0) + 1;
        currentAttemptReadCounts.set(intentId, readCount);
        if (
          intentId === INTENT_A_ID &&
          readCount > 1 &&
          options.currentAttemptFailureAfterInitialLookup
        ) {
          currentAttemptFailureResponses.push(intentId);
          if (options.currentAttemptFailureAfterInitialLookup === "unavailable") {
            return jsonResponse({ error: "Current attempt endpoint unavailable." }, 503);
          }
          return jsonResponse({
            attempt: {
              id: ATTEMPT_ID,
              paymentIntentId:
                options.currentAttemptFailureAfterInitialLookup === "mismatched"
                  ? INTENT_B_ID
                  : INTENT_A_ID,
              status: "reserved",
              txHash: null,
              createdAt:
                options.currentAttemptFailureAfterInitialLookup === "malformed"
                  ? "invalid"
                  : 1,
              updatedAt: 1,
            },
          });
        }
        if (conflictExists && intentId === INTENT_A_ID) {
          return jsonResponse({
            attempt: {
              id: ATTEMPT_ID,
              paymentIntentId: INTENT_A_ID,
              status: "reserved",
              txHash: null,
              createdAt: 1,
              updatedAt: 1,
            },
          });
        }
        return jsonResponse({ error: "Payment attempt was not found." }, 404);
      }

      const bindMatch = path.match(/^\/api\/payment-intents\/([^/]+)\/bind$/);
      if (bindMatch && method === "POST") {
        senderBindingRequests.push(decodeURIComponent(bindMatch[1]));
        return jsonResponse({ bound: true });
      }

      const reserveMatch = path.match(/^\/api\/payment-intents\/([^/]+)\/attempts$/);
      if (reserveMatch && method === "POST") {
        const intentId = decodeURIComponent(reserveMatch[1]);
        reservationRequests.push(intentId);
        conflictExists = true;
        return jsonResponse({ error: CONFLICT_MESSAGE }, 409);
      }

      throw new Error(`Unexpected mocked request: ${method} ${path}`);
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("crypto", { randomUUID: () => "0e8a24d0-fcf2-4c20-99b1-a3e4edddf155" });
    return {
      fetchMock,
      getCurrentAttemptReads,
      currentAttemptFailureResponses,
      reservationRequests,
      senderBindingRequests,
      injectUnsupportedTermsOnNextOrderList,
    };
  }

  it("shows the Airtime recipient, detected network, NGN offer, and QOR payment in checkout review", async () => {
    installBackendMock({
      airtimeServiceDetails: {
        recipientPhone: "2348135678912",
        operatorName: "MTN Nigeria",
        amountNgn: "500.00",
      },
    });
    await mountApp();

    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Airtime"),
      )!,
    );

    expect(container.textContent).toContain("Recipient phone");
    expect(container.textContent).toContain("+2348135678912");
    expect(container.textContent).toContain("Detected network");
    expect(container.textContent).toContain("MTN Nigeria");
    expect(container.textContent).toContain("Airtime amount");
    expect(container.textContent).toContain("NGN 500.00");
    expect(container.textContent).toContain("QOR payment amount");
    expect(container.textContent).toContain("0.01 QOR");
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("keeps the active order and next wallet action together without duplicate connect prompts", async () => {
    installBackendMock({ unassociatedWallet: true });
    await mountApp();
    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Airtime"),
      )!,
    );
    const ordersPanel = container.querySelector(".orders-panel");
    const checkout = container.querySelector(".active-checkout");
    const telegramPanel = container.querySelector(".telegram-panel");
    expect(ordersPanel).not.toBeNull();
    expect(checkout).not.toBeNull();
    expect(telegramPanel).not.toBeNull();
    expect(
      Boolean(
        ordersPanel!.compareDocumentPosition(checkout!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      Boolean(
        checkout!.compareDocumentPosition(telegramPanel!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(container.querySelector(".active-order-layout")?.classList)
      .toContain("has-active-checkout");
    expect(checkout?.textContent).toContain(ORDER_A_ID);
    expect(checkout?.textContent).toContain("QOR payment amount");
    expect(checkout?.textContent).toContain("Expires");
    expect(checkout?.textContent).toContain("Payment status");
    expect(checkout?.textContent).toContain("Not submitted");
    expect(checkout?.querySelector("button")?.textContent).toContain("Connect QoreX");
    expect(container.querySelector("#wallet button")).toBeNull();

    await click(buttonContaining("Connect QoreX"));
    expect(buttonContaining("Authorize wallet")).toBeTruthy();
    expect(
      Array.from(container.querySelectorAll("button")).some((button) =>
        button.textContent?.includes("Approve QOR payment"),
      ),
    ).toBe(false);
  });

  it("shows QOR approval only after the selected wallet is connected and authorized", async () => {
    installBackendMock();
    await mountApp();
    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Mobile data"),
      )!,
    );

    expect(container.querySelector(".active-checkout")?.getAttribute("aria-label"))
      .toBe(`Checkout for order ${ORDER_B_ID}`);
    expect(container.querySelector("#payment-title")?.textContent).toContain("Mobile data");
    await click(buttonContaining("Connect QoreX"));

    expect(buttonContaining("Approve QOR payment")).toBeTruthy();
    expect(buttonContaining("Approve QOR payment").disabled).toBe(false);
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    expect(container.querySelector("#wallet .button")?.textContent).toContain("Load balances");
  });

  it("shows a clear locked state after a reservation 409 and never signs or retries", async () => {
    const backend = installBackendMock();
    await mountApp();

    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Mobile data"),
      )!,
    );
    await click(buttonContaining("Connect QoreX"));
    await click(buttonContaining("Approve QOR payment"));

    const globalAlert = container.querySelector('[aria-label="Global payment protection"]');
    expect(globalAlert?.textContent).toContain("An unresolved payment attempt exists for Airtime");
    expect(globalAlert?.textContent).toContain("Reconcile that order before paying for another.");
    expect(container.textContent).toContain(CONFLICT_MESSAGE);
    expect(qorexMocks.getQorexNative).toHaveBeenCalledTimes(1);
    expect(backend.senderBindingRequests).toEqual([INTENT_B_ID]);
    expect(backend.reservationRequests).toEqual([INTENT_B_ID]);
    expect(backend.getCurrentAttemptReads).toContain(INTENT_A_ID);
    expect(msgSendMocks.fromPartial).toHaveBeenCalledTimes(1);
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();

    expect(
      Array.from(container.querySelectorAll("button")).some((button) =>
        button.textContent?.includes("Approve QOR payment"),
      ),
    ).toBe(false);

    expect(backend.reservationRequests).toEqual([INTENT_B_ID]);
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();

    await click(buttonContaining("Open order requiring reconciliation"));
    expect(container.querySelector("#payment-title")?.textContent).toContain("Airtime");
  });

  it("keeps the payment guard unavailable when a successful order-list response is malformed", async () => {
    const backend = installBackendMock({ malformedAfterInitialOrderList: true });
    await mountApp();

    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Mobile data"),
      )!,
    );
    await click(buttonContaining("Connect QoreX"));
    await click(buttonContaining("Approve QOR payment"));

    const unavailableAlert = container.querySelector('[aria-label="Payment status unavailable"]');
    expect(unavailableAlert?.textContent).toContain("Payment is disabled");
    expect(unavailableAlert?.textContent).toContain("invalid order-list response");
    expect(buttonContaining("Approve QOR payment").disabled).toBe(true);
    expect(backend.reservationRequests).toHaveLength(0);
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("fails closed when another order's current-attempt endpoint is unavailable", async () => {
    const backend = installBackendMock({
      currentAttemptFailureAfterInitialLookup: "unavailable",
    });
    await mountApp();

    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Mobile data"),
      )!,
    );
    await click(buttonContaining("Connect QoreX"));
    const reviewButton = buttonContaining("Approve QOR payment");
    expect(reviewButton.disabled).toBe(false);
    await click(reviewButton);

    expect(backend.currentAttemptFailureResponses).toContain(INTENT_A_ID);
    expect(qorexMocks.getQorexNative).toHaveBeenCalledTimes(1);
    expect(backend.senderBindingRequests).toEqual([INTENT_B_ID]);
    expect(container.querySelector('[aria-label="Payment status unavailable"]')?.textContent)
      .toContain("Payment is disabled");
    expect(backend.reservationRequests).toHaveLength(0);
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed attempt fields", "malformed"],
    ["an attempt for a different intent", "mismatched"],
  ] as const)(
    "fails closed when another order returns %s",
    async (_description, failureKind) => {
      const backend = installBackendMock({
        currentAttemptFailureAfterInitialLookup: failureKind,
      });
      await mountApp();

      await click(
        Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
          button.textContent?.includes("Mobile data"),
        )!,
      );
      await click(buttonContaining("Connect QoreX"));
      const reviewButton = buttonContaining("Approve QOR payment");
      expect(reviewButton.disabled).toBe(false);
      await click(reviewButton);

      expect(backend.currentAttemptFailureResponses).toContain(INTENT_A_ID);
      expect(qorexMocks.getQorexNative).toHaveBeenCalledTimes(1);
      expect(backend.senderBindingRequests).toEqual([INTENT_B_ID]);
      expect(container.querySelector('[aria-label="Payment status unavailable"]')?.textContent)
        .toContain("Payment is disabled");
      expect(backend.reservationRequests).toHaveLength(0);
      expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    },
  );

  it("blocks invalid payment terms before MsgSend construction or QoreX invocation", async () => {
    const backend = installBackendMock({ invalidPaymentTermsAfterInitialOrderList: true });
    await mountApp();

    await click(
      Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
        button.textContent?.includes("Mobile data"),
      )!,
    );
    await click(buttonContaining("Connect QoreX"));
    await click(buttonContaining("Approve QOR payment"));

    expect(container.querySelector('[aria-label="Payment status unavailable"]')?.textContent)
      .toContain("Payment is disabled");
    expect(backend.reservationRequests).toHaveLength(0);
    expect(msgSendMocks.fromPartial).not.toHaveBeenCalled();
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it.each(["denomination", "chain"] as const)(
    "displays but blocks an unsupported historical %s before wallet or reservation",
    async (unsupportedPaymentTerms) => {
      const backend = installBackendMock({ unsupportedPaymentTerms });
      await mountApp();

      await click(
        Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
          button.textContent?.includes("Mobile data"),
        )!,
      );

      expect(container.textContent).toContain(UNSUPPORTED_PAYMENT_TERMS_MESSAGE);
      expect(container.textContent).toContain(
        unsupportedPaymentTerms === "denomination" ? "10000 uold" : "qorechain-old",
      );
      const connectButton = buttonContaining("Connect QoreX");
      expect(connectButton.disabled).toBe(true);
      await click(connectButton);

      expect(qorexMocks.getQorexNative).not.toHaveBeenCalled();
      expect(backend.senderBindingRequests).toHaveLength(0);
      expect(backend.reservationRequests).toHaveLength(0);
      expect(msgSendMocks.fromPartial).not.toHaveBeenCalled();
      expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    },
  );

  it.each(["denomination", "chain"] as const)(
    "blocks a refreshed unsupported %s after the wallet has connected",
    async (unsupportedTerms) => {
      const backend = installBackendMock();
      await mountApp();

      await click(
        Array.from(container.querySelectorAll<HTMLButtonElement>(".order-row")).find((button) =>
          button.textContent?.includes("Mobile data"),
        )!,
      );
      await click(buttonContaining("Connect QoreX"));

      expect(qorexMocks.getQorexNative).toHaveBeenCalledTimes(1);
      expect(backend.senderBindingRequests).toEqual([INTENT_B_ID]);
      expect(buttonContaining("Approve QOR payment").disabled).toBe(false);

      backend.injectUnsupportedTermsOnNextOrderList(unsupportedTerms);
      await click(buttonContaining("Approve QOR payment"));

      expect(container.textContent).toContain(UNSUPPORTED_PAYMENT_TERMS_MESSAGE);
      expect(container.textContent).not.toContain("invalid order-list response");
      expect(msgSendMocks.fromPartial).not.toHaveBeenCalled();
      expect(backend.reservationRequests).toHaveLength(0);
      expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    },
  );
});
