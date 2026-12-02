// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const qorex = vi.hoisted(() => ({
  getQorexNative: vi.fn(),
  hasCapability: vi.fn(),
  qorexSignAndBroadcast: vi.fn(),
}));

vi.mock("@qorechain/qorex-types", () => qorex);

import { App } from "../src/App";
import { readPaymentAttempt } from "../src/paymentRecovery";

const ORDER_ID = "7c411808-617f-44fb-b891-fbb59579f2fd";
const SECOND_ORDER_ID = "ac6da425-bb2c-4c93-b341-90165be137ad";
const INTENT_ID = "c489c39c-9a7e-41a3-a34d-e9ac7cfd07a6";
const SECOND_INTENT_ID = "e359a11d-a792-4fc6-8ca0-cfdd634e5145";
const TX_HASH = "A".repeat(64);
const RECIPIENT = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";
const INCOMPLETE_MESSAGE =
  "Diana could not establish complete transaction-search coverage. Your payment remains unresolved. Do not pay again.";
const AMBIGUOUS_MESSAGE =
  "Multiple possible transactions were found. Your payment remains unresolved. Manual verification is required.";

interface FetchCall {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

interface BackendFixture {
  calls: FetchCall[];
  order: Record<string, unknown>;
  attempt: {
    id: string;
    paymentIntentId: string;
    status: string;
    txHash: string | null;
    createdAt: number;
    updatedAt: number;
  };
  setAssociationFailure(value: boolean): void;
  setRecoveryResponse(body: unknown, status?: number): void;
  setRecoveryPromise(promise: Promise<Response>): void;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let originalFetch: typeof fetch;
let originalClipboard: PropertyDescriptor | undefined;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeBackend(options: { unresolvedAttempt?: boolean; includeSecondOrder?: boolean } = {}): BackendFixture {
  const calls: FetchCall[] = [];
  let associationFailure = false;
  let recoveryBody: unknown = null;
  let recoveryStatus = 500;
  let recoveryPromise: Promise<Response> | null = null;
  const attempt = {
    id: options.unresolvedAttempt ? "attempt-recovery-a" : "",
    paymentIntentId: INTENT_ID,
    status: options.unresolvedAttempt ? "broadcast_unknown" : "reserved",
    txHash: null as string | null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const now = Date.now();
  const order = {
    id: ORDER_ID,
    serviceId: "airtime",
    serviceCode: "airtime",
    serviceName: "Airtime",
    category: "airtime",
    status: "pending_payment",
    amountBaseUnits: "10000",
    denom: "uqor",
    createdAt: now - 1_000,
    updatedAt: now,
    paymentIntent: {
      id: INTENT_ID,
      orderId: ORDER_ID,
      recipient: RECIPIENT,
      denom: "uqor",
      amountBaseUnits: "10000",
      chainId: "qorechain-diana",
      memo: `qdefai-order-${"a".repeat(32)}`,
      expiresAt: now + 60_000,
      status: "open",
      txHash: null,
    },
  };
  const secondOrder = {
    ...order,
    id: SECOND_ORDER_ID,
    serviceId: "mobile-data",
    serviceCode: "mobile-data",
    serviceName: "Mobile data",
    category: "mobile_data",
    paymentIntent: {
      ...order.paymentIntent,
      id: SECOND_INTENT_ID,
      orderId: SECOND_ORDER_ID,
      memo: `qdefai-order-${"b".repeat(32)}`,
    },
  };
  const orders = options.includeSecondOrder ? [order, secondOrder] : [order];

  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ url, method, body });

    if (url === "/api/session") {
      return jsonResponse({
        user: { id: "test-user" },
        csrfToken: "test-csrf",
        expiresAt: now + 60_000,
      });
    }
    if (url === "/api/services") {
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
          {
            id: "mobile-data",
            code: "mobile-data",
            category: "mobile_data",
            name: "Mobile data",
            active: true,
            amountBaseUnits: "10000",
            denom: "uqor",
          },
        ],
      });
    }
    if (url === "/api/orders" && method === "GET") {
      return jsonResponse({ orders });
    }
    if (url === "/api/wallet/association" && method === "GET") {
      return jsonResponse({
        association: {
          userId: "session-user",
          address: RECIPIENT,
          chainId: "qorechain-diana",
          verifiedAt: 1,
          verificationMethod: "qorex-sign-arbitrary-qoresign",
        },
      });
    }
    const orderMatch = url.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && method === "GET") {
      const currentOrder = orders.find((item) => item.id === decodeURIComponent(orderMatch[1]));
      return currentOrder
        ? jsonResponse({ order: currentOrder })
        : jsonResponse({ error: "Order was not found." }, 404);
    }
    const recoveryMatch = url.match(/^\/api\/payment-intents\/([^/]+)\/attempts\/recover$/);
    if (recoveryMatch && method === "POST") {
      if (recoveryPromise) return recoveryPromise;
      return jsonResponse(recoveryBody, recoveryStatus);
    }
    const currentAttemptMatch = url.match(
      /^\/api\/payment-intents\/([^/]+)\/attempts\/current$/,
    );
    if (currentAttemptMatch) {
      return decodeURIComponent(currentAttemptMatch[1]) === INTENT_ID && attempt.id
        ? jsonResponse({ attempt })
        : jsonResponse({ error: "Payment attempt was not found." }, 404);
    }
    if (url === `/api/payment-intents/${INTENT_ID}/bind` && method === "POST") {
      return jsonResponse({ bound: true });
    }
    if (url === `/api/payment-intents/${INTENT_ID}/attempts` && method === "POST") {
      attempt.id = String(body?.attemptId);
      attempt.status = "reserved";
      return jsonResponse({ attempt, created: true }, 201);
    }
    const attemptPath = `/api/payment-intents/${INTENT_ID}/attempts/${attempt.id}`;
    if (url === `${attemptPath}/broadcasting` && method === "POST") {
      attempt.status = "broadcasting";
      return jsonResponse({ attempt, started: true });
    }
    if (url === `${attemptPath}/unknown` && method === "POST") {
      attempt.status = "broadcast_unknown";
      return jsonResponse({ attempt });
    }
    if (url === `${attemptPath}/hash` && method === "POST") {
      if (associationFailure) {
        return jsonResponse({ error: "association unavailable" }, 503);
      }
      attempt.status = "hash_recorded";
      attempt.txHash = String(body?.txHash);
      return jsonResponse({ attempt });
    }
    if (url === `${attemptPath}/verify` && method === "POST") {
      attempt.status = "pending";
      return jsonResponse({
        attempt,
        verification: { status: "pending", txHash: attempt.txHash },
      });
    }
    throw new Error(`Unexpected mocked request: ${method} ${url}`);
  }) as typeof fetch;

  return {
    calls,
    order,
    attempt,
    setAssociationFailure(value) {
      associationFailure = value;
    },
    setRecoveryResponse(body, status = 200) {
      recoveryBody = body;
      recoveryStatus = status;
      recoveryPromise = null;
    },
    setRecoveryPromise(promise) {
      recoveryPromise = promise;
    },
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (check()) return;
    await settle();
  }
  throw new Error("Timed out waiting for the app state.");
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll("button") ?? []).find(
    (button) => button.textContent?.trim() === text,
  );
}

async function openOrder(): Promise<void> {
  await waitFor(() => Boolean(container?.querySelector(".order-row")));
  const row = container?.querySelector<HTMLButtonElement>(".order-row");
  if (!row) throw new Error("Airtime order row did not render.");
  await act(async () => {
    row.click();
  });
  await waitFor(() => Boolean(buttonByText("Connect QoreX")));
}

async function openRecoveryOrder(serviceName = "Airtime"): Promise<void> {
  await waitFor(() => Boolean(container?.querySelector(".order-row")));
  const row = Array.from(container?.querySelectorAll<HTMLButtonElement>(".order-row") ?? []).find(
    (candidate) => candidate.textContent?.includes(serviceName),
  );
  if (!row) throw new Error(`Could not find the ${serviceName} order.`);
  await act(async () => {
    row.click();
  });
  await waitFor(() => Boolean(buttonByText("Reconcile payment status")));
}

async function mountApp(): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(App));
  });
  await waitFor(() => Boolean(container?.querySelector(".order-row")));
}

async function connectAndOpenPayment(): Promise<void> {
  const connectButton = buttonByText("Connect QoreX");
  if (!connectButton) throw new Error("Connect QoreX button did not render.");
  await act(async () => {
    connectButton.click();
  });
  await waitFor(() => Boolean(buttonByText("Approve QOR payment")));
}

async function clickButton(text: string): Promise<void> {
  const button = buttonByText(text);
  if (!button) throw new Error(`Button "${text}" did not render.`);
  await act(async () => {
    button.click();
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

beforeEach(() => {
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  window.localStorage.clear();
  vi.clearAllMocks();
  qorex.getQorexNative.mockReturnValue(null);
  qorex.hasCapability.mockReturnValue(true);
  qorex.qorexSignAndBroadcast.mockReset();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  root = undefined;
  container?.remove();
  container = undefined;
  globalThis.fetch = originalFetch;
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  originalClipboard = undefined;
  vi.clearAllMocks();
});

describe("QoreX payment gating", () => {
  it("shows backend-verified transaction history details and copies its recorded hash", async () => {
    const backend = makeBackend();
    backend.order.status = "paid";
    const paymentIntent = backend.order.paymentIntent as Record<string, unknown>;
    paymentIntent.status = "paid";
    paymentIntent.txHash = TX_HASH;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    await mountApp();
    const paidOrderRow = Array.from(container?.querySelectorAll<HTMLButtonElement>(".order-row") ?? [])
      .find((button) => button.textContent?.includes("Airtime"));
    if (!paidOrderRow) throw new Error("The paid Airtime order did not render.");
    await act(async () => {
      paidOrderRow.click();
      await settle();
    });

    const orderCard = container?.querySelector(".order-card");
    expect(orderCard?.textContent).toContain(ORDER_ID);
    expect(orderCard?.textContent).toContain("Airtime");
    expect(orderCard?.textContent).toContain("0.01 QOR");
    expect(orderCard?.textContent).toContain("Verified by backend");
    expect(orderCard?.textContent).toContain(TX_HASH);
    expect(orderCard?.querySelector("time")?.textContent).toBeTruthy();
    expect(container?.querySelector(".payment-card")?.textContent)
      .toContain("Payment statusVerified by the backend");
    expect(container?.querySelector(".payment-card")?.textContent)
      .toContain("QOR payment is verified");

    await clickButton("Copy hash");
    await waitFor(() => buttonByText("Copied") !== undefined);
    expect(writeText).toHaveBeenCalledWith(TX_HASH);
  });

  it("does not label a pending order as verified", async () => {
    makeBackend();
    await mountApp();

    expect(container?.querySelector(".verification-state")?.textContent).toBe("Not verified");
    expect(container?.querySelector(".order-status")?.textContent).toBe("Awaiting payment");
    expect(container?.querySelector('nav a[href="#history"]')?.textContent).toBe("Activity");
    const roadmap = container?.querySelector(".roadmap-grid")?.textContent ?? "";
    for (const section of [
      "My Wallet",
      "Airtime & Data",
      "Electricity",
      "Send QOR",
      "Swap",
      "Quests & Games",
      "AI Agents",
      "Transactions",
      "Settings",
      "Help",
    ]) {
      expect(roadmap).toContain(section);
    }
    expect(roadmap).toContain("Fixed offers are fulfilled only after Diana verifies the QOR payment.");
    expect(roadmap).not.toContain("no airtime or data is delivered");
    expect(roadmap).toContain("Coming soon");
  });

  it("does not show a paid order as verified when its accepted hash is missing", async () => {
    const backend = makeBackend();
    backend.order.status = "paid";
    const paymentIntent = backend.order.paymentIntent as Record<string, unknown>;
    paymentIntent.status = "paid";
    paymentIntent.txHash = null;

    await mountApp();

    const orderCard = container?.querySelector(".order-card");
    expect(orderCard?.querySelector(".order-status")?.textContent).toBe("Review required");
    expect(orderCard?.querySelector(".verification-state")?.textContent)
      .toBe("Verification details unavailable");
    expect(orderCard?.textContent).not.toContain("Verified by backend");
    const selectOrder = orderCard?.querySelector<HTMLButtonElement>(".order-row");
    if (!selectOrder) throw new Error("Order selection button did not render.");
    await act(async () => {
      selectOrder.click();
    });
    await waitFor(() => Boolean(container?.querySelector("#payment-title")));
    expect(container?.textContent)
      .toContain("The backend order is marked paid, but verification details are unavailable.");
  });

  it("reports when a transaction hash cannot be copied", async () => {
    const backend = makeBackend();
    backend.order.status = "paid";
    const paymentIntent = backend.order.paymentIntent as Record<string, unknown>;
    paymentIntent.status = "paid";
    paymentIntent.txHash = TX_HASH;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")) },
    });

    await mountApp();
    await clickButton("Copy hash");
    await waitFor(() =>
      container?.querySelector('[role="alert"]')?.textContent?.includes("Select the transaction hash"),
    );
    expect(container?.textContent).toContain("Could not access the clipboard.");
  });

  it.each(["missing provider", "failed provider connection"])(
    "does not initiate an attempt when the provider is %s",
    async (failure) => {
      const backend = makeBackend();
      if (failure === "failed provider connection") {
        qorex.getQorexNative.mockReturnValue({
          enable: vi.fn().mockRejectedValue(new Error("wallet connection rejected")),
          getKey: vi.fn(),
          signAndBroadcast: vi.fn(),
        });
      }

      await mountApp();
      await openOrder();
      await clickButton("Connect QoreX");
      await waitFor(() =>
        Boolean(
          container?.querySelector('[role="alert"]')?.textContent?.includes(
            failure === "missing provider" ? "QoreX was not found" : "wallet connection rejected",
          ),
        ),
      );

      expect(
        backend.calls.some(
          (call) =>
            call.method === "POST" &&
            (/\/attempts$/.test(call.url) || /\/attempts\/[^/]+\/broadcasting$/.test(call.url)),
        ),
      ).toBe(false);
      expect(backend.calls.some((call) => call.method === "POST" && call.url.endsWith("/bind"))).toBe(false);
      expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
      expect(buttonByText("Approve QOR payment")).toBeUndefined();
    },
  );

  it("does not automatically retry when no backend attempt exists", async () => {
    const backend = makeBackend();
    await mountApp();
    await openOrder();

    expect(backend.calls.some((call) => call.method === "GET" && call.url.endsWith("/attempts/current"))).toBe(true);
    expect(
      backend.calls.some(
        (call) =>
          call.method === "POST" &&
          (/\/attempts$/.test(call.url) || /\/attempts\/recover$/.test(call.url)),
      ),
    ).toBe(false);
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it.each(["shielded", "pending", "downgraded", "classical"] as const)(
    "associates the documented response and relies on backend verification for %s shield metadata",
    async (shield) => {
      const backend = makeBackend();
      const provider = {
        enable: vi.fn(async () => undefined),
        getKey: vi.fn(async () => ({ bech32Address: RECIPIENT })),
        signAndBroadcast: vi.fn(),
      };
      qorex.getQorexNative.mockReturnValue(provider);
      qorex.qorexSignAndBroadcast.mockResolvedValue({
        txHash: TX_HASH,
        code: 0,
        height: 123,
        shield,
      });

      await mountApp();
      await openOrder();
      await connectAndOpenPayment();
      await waitFor(() => {
        const button = buttonByText("Approve QOR payment");
        return Boolean(button && !button.disabled);
      });
      await clickButton("Approve QOR payment");
      await waitFor(() =>
        backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url)),
      );
      await waitFor(() => backend.attempt.status === "pending");

      const hashRequest = backend.calls.find(
        (call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url),
      );
      const verifyIndex = backend.calls.findIndex(
        (call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url),
      );
      const hashIndex = backend.calls.findIndex(
        (call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url),
      );
      expect(qorex.qorexSignAndBroadcast).toHaveBeenCalledOnce();
      expect(hashRequest?.body).toEqual({ txHash: TX_HASH });
      expect(hashIndex).toBeGreaterThanOrEqual(0);
      expect(verifyIndex).toBeGreaterThan(hashIndex);
      expect(container?.querySelector("#result-title")?.textContent).toBe(
        "Pending chain confirmation; verification was not accepted",
      );
      expect(container?.querySelector(".payment-card")?.textContent)
        .toContain("Payment statusPending chain confirmation; verification was not accepted");
      expect(container?.textContent).not.toContain("Verified by the backend");
      expect(backend.order.status).toBe("pending_payment");
    },
  );

  it("preserves a hash from a nonzero-code result for independent backend verification", async () => {
    const backend = makeBackend();
    const provider = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: RECIPIENT })),
      signAndBroadcast: vi.fn(),
    };
    qorex.getQorexNative.mockReturnValue(provider);
    qorex.qorexSignAndBroadcast.mockResolvedValue({
      txHash: TX_HASH,
      code: 7,
      height: 123,
      shield: "downgraded",
    });

    await mountApp();
    await openOrder();
    await connectAndOpenPayment();
    await waitFor(() => {
      const button = buttonByText("Approve QOR payment");
      return Boolean(button && !button.disabled);
    });
    await clickButton("Approve QOR payment");
    await waitFor(() =>
      backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url)),
    );

    const hashRequest = backend.calls.find(
      (call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url),
    );
    const hashIndex = backend.calls.findIndex(
      (call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url),
    );
    const verifyIndex = backend.calls.findIndex(
      (call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url),
    );
    expect(hashRequest?.body).toEqual({ txHash: TX_HASH });
    expect(verifyIndex).toBeGreaterThan(hashIndex);
    expect(backend.attempt).toMatchObject({ status: "pending", txHash: TX_HASH });
    expect(backend.order.status).toBe("pending_payment");
    expect(container?.textContent).not.toContain("Verified by the backend");
  });

  it("keeps a delayed wallet request locked and safely handles its late hash", async () => {
    const backend = makeBackend({ includeSecondOrder: true });
    const walletResult = deferred<{
      txHash: string;
      code: number;
      height: number;
      shield: string;
    }>();
    const provider = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: RECIPIENT })),
      signAndBroadcast: vi.fn(),
    };
    qorex.getQorexNative.mockReturnValue(provider);
    qorex.qorexSignAndBroadcast.mockReturnValue(walletResult.promise);

    await mountApp();
    await openOrder();
    await connectAndOpenPayment();
    await waitFor(() => {
      const button = buttonByText("Approve QOR payment");
      return Boolean(button && !button.disabled);
    });
    await clickButton("Approve QOR payment");
    await waitFor(() => {
      const button = buttonByText("Waiting for QoreX...");
      return Boolean(button?.disabled && backend.attempt.status === "broadcasting");
    });

    const secondOrderRow = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(".order-row") ?? [],
    ).find((row) => row.textContent?.includes("Mobile data"));
    if (!secondOrderRow) throw new Error("Could not find the second order row.");
    await act(async () => {
      secondOrderRow.click();
    });
    expect(container?.querySelector("#payment-title")?.textContent).toContain("Airtime");
    expect(buttonByText("Waiting for QoreX...")?.disabled).toBe(true);
    expect(backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url))).toBe(
      false,
    );
    expect(backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url))).toBe(
      false,
    );

    await act(async () => {
      walletResult.resolve({
        txHash: TX_HASH,
        code: 0,
        height: 123,
        shield: "pending",
      });
      await walletResult.promise;
      for (let index = 0; index < 4; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    await waitFor(() =>
      backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url)),
    );

    const hashIndex = backend.calls.findIndex(
      (call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url),
    );
    const verifyIndex = backend.calls.findIndex(
      (call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url),
    );
    expect(qorex.qorexSignAndBroadcast).toHaveBeenCalledOnce();
    expect(hashIndex).toBeGreaterThanOrEqual(0);
    expect(verifyIndex).toBeGreaterThan(hashIndex);
    expect(backend.attempt).toMatchObject({ status: "pending", txHash: TX_HASH });
    expect(backend.order.status).toBe("pending_payment");
  });

  it("keeps a documented QoreX signature rejection unresolved without retry or release", async () => {
    const backend = makeBackend();
    const provider = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: RECIPIENT })),
      signAndBroadcast: vi.fn(),
    };
    qorex.getQorexNative.mockReturnValue(provider);
    qorex.qorexSignAndBroadcast.mockRejectedValue(new Error("QoreX: signature rejected"));

    await mountApp();
    await openOrder();
    await connectAndOpenPayment();
    await waitFor(() => {
      const button = buttonByText("Approve QOR payment");
      return Boolean(button && !button.disabled);
    });
    await clickButton("Approve QOR payment");
    await waitFor(() =>
      Array.from(container?.querySelectorAll('[role="alert"]') ?? []).some((node) =>
        node.textContent?.includes("QoreX: signature rejected"),
      ),
    );

    expect(container?.querySelector("#result-title")?.textContent).toBe("Broadcast outcome unknown");
    expect(backend.attempt).toMatchObject({ status: "broadcast_unknown", txHash: null });
    expect(readPaymentAttempt(window.localStorage, INTENT_ID)).toMatchObject({
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url))).toBe(
      false,
    );
    expect(backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url))).toBe(
      false,
    );
    expect(backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/release$/.test(call.url))).toBe(
      false,
    );
    expect(buttonByText("Approve QOR payment")).toBeUndefined();
    expect(qorex.qorexSignAndBroadcast).toHaveBeenCalledOnce();
  });

  it("does not request verification when backend hash association fails", async () => {
    const backend = makeBackend();
    backend.setAssociationFailure(true);
    const provider = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: RECIPIENT })),
      signAndBroadcast: vi.fn(),
    };
    qorex.getQorexNative.mockReturnValue(provider);
    qorex.qorexSignAndBroadcast.mockResolvedValue({
      txHash: TX_HASH,
      code: 0,
      shield: "shielded",
    });

    await mountApp();
    await openOrder();
    await connectAndOpenPayment();
    await waitFor(() => {
      const button = buttonByText("Approve QOR payment");
      return Boolean(button && !button.disabled);
    });
    await clickButton("Approve QOR payment");
    await waitFor(() =>
      backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/hash$/.test(call.url)),
    );

    expect(qorex.qorexSignAndBroadcast).toHaveBeenCalledOnce();
    expect(
      backend.calls.some((call) => call.method === "POST" && /\/attempts\/[^/]+\/verify$/.test(call.url)),
    ).toBe(false);
  });

  it("announces Diana search loading and preserves the unresolved attempt after incomplete recovery", async () => {
    const backend = makeBackend({ unresolvedAttempt: true });
    const pendingResponse = deferred<Response>();
    backend.setRecoveryPromise(pendingResponse.promise);

    await mountApp();
    await openRecoveryOrder();
    await clickButton("Reconcile payment status");

    await waitFor(() =>
      backend.calls.some((call) => call.method === "POST" && call.url.endsWith("/attempts/recover")),
    );
    expect(buttonByText("Searching Diana…")).toBeDefined();
    expect(
      Array.from(container?.querySelectorAll('[role="status"][aria-live="polite"]') ?? []).some(
        (node) => node.textContent?.includes("Searching Diana…"),
      ),
    ).toBe(true);

    await act(async () => {
      pendingResponse.resolve(
        jsonResponse({
          outcome: "incomplete",
          reason: "The RPC could not prove complete coverage.",
          attempt: backend.attempt,
        }),
      );
      await pendingResponse.promise;
      for (let index = 0; index < 4; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });

    await waitFor(() =>
      Array.from(container?.querySelectorAll('[role="status"][aria-live="polite"]') ?? []).some(
        (node) => node.textContent === INCOMPLETE_MESSAGE,
      ),
    );
    expect(container?.querySelector("#result-title")?.textContent).toBe("Recovery required");
    expect(buttonByText("Reconcile payment status")).toBeDefined();
    expect(readPaymentAttempt(window.localStorage, INTENT_ID)).toMatchObject({
      attemptId: backend.attempt.id,
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("renders ambiguous recovery distinctly from incomplete recovery", async () => {
    const backend = makeBackend({ unresolvedAttempt: true });
    backend.setRecoveryResponse({
      outcome: "ambiguous",
      reason: "There were multiple candidates.",
      attempt: backend.attempt,
    });

    await mountApp();
    await openRecoveryOrder();
    await clickButton("Reconcile payment status");
    await waitFor(() =>
      Array.from(container?.querySelectorAll('[role="status"][aria-live="polite"]') ?? []).some(
        (node) => node.textContent === AMBIGUOUS_MESSAGE,
      ),
    );
    expect(container?.textContent).not.toContain(INCOMPLETE_MESSAGE);
    expect(container?.querySelector("#result-title")?.textContent).toBe("Recovery required");
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("shows an already-associated pending verification without claiming success", async () => {
    const backend = makeBackend({ unresolvedAttempt: true });
    const recoveredHash = "B".repeat(64);
    const recoveredAttempt = {
      ...backend.attempt,
      status: "pending",
      txHash: recoveredHash,
    };
    backend.setRecoveryResponse({
      outcome: "already_associated",
      attempt: recoveredAttempt,
      verification: { status: "pending", txHash: recoveredHash },
    });

    await mountApp();
    await openRecoveryOrder();
    await clickButton("Reconcile payment status");

    await waitFor(() =>
      container?.querySelector("#result-title")?.textContent ===
      "Pending chain confirmation; verification was not accepted",
    );
    expect(container?.textContent).not.toContain("Verified by the backend");
    expect(container?.textContent).toContain(recoveredHash);
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("shows recovery API errors without changing the existing payment state", async () => {
    const backend = makeBackend({ unresolvedAttempt: true });
    backend.setRecoveryResponse({ error: "Diana search is temporarily unavailable." }, 503);

    await mountApp();
    await openRecoveryOrder();
    await clickButton("Reconcile payment status");

    await waitFor(() =>
      Array.from(container?.querySelectorAll('[role="alert"]') ?? []).some((node) =>
        node.textContent?.includes("Diana search is temporarily unavailable."),
      ),
    );
    expect(container?.querySelector("#result-title")?.textContent).toBe("Broadcast outcome unknown");
    expect(backend.attempt).toMatchObject({
      status: "broadcast_unknown",
      txHash: null,
    });
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });

  it("does not show an in-flight recovery result against a newly selected order", async () => {
    const backend = makeBackend({ unresolvedAttempt: true, includeSecondOrder: true });
    const pendingResponse = deferred<Response>();
    backend.setRecoveryPromise(pendingResponse.promise);

    await mountApp();
    await openRecoveryOrder("Airtime");
    await clickButton("Reconcile payment status");
    await waitFor(() =>
      backend.calls.some((call) => call.method === "POST" && call.url.endsWith("/attempts/recover")),
    );
    expect(buttonByText("Searching Diana…")).toBeDefined();

    const secondOrderRow = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(".order-row") ?? [],
    ).find((row) => row.textContent?.includes("Mobile data"));
    if (!secondOrderRow) throw new Error("Could not find the second order row.");
    await act(async () => {
      secondOrderRow.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      container?.querySelector("#payment-title")?.textContent?.includes("Mobile data"),
    );
    expect(container?.textContent).not.toContain(INCOMPLETE_MESSAGE);
    expect(container?.textContent).not.toContain(AMBIGUOUS_MESSAGE);
    expect(container?.textContent).not.toContain("Searching Diana…");

    await act(async () => {
      pendingResponse.resolve(
        jsonResponse({
          outcome: "incomplete",
          reason: "The RPC could not prove complete coverage.",
          attempt: backend.attempt,
        }),
      );
      await pendingResponse.promise;
      for (let index = 0; index < 4; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });

    expect(container?.querySelector("#payment-title")?.textContent).toContain("Mobile data");
    expect(container?.textContent).not.toContain(INCOMPLETE_MESSAGE);
    expect(container?.textContent).not.toContain(AMBIGUOUS_MESSAGE);
    expect(qorex.qorexSignAndBroadcast).not.toHaveBeenCalled();
  });
});
