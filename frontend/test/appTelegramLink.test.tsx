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

const CHALLENGE = "a".repeat(43);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushUi(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }
}

describe("mounted App Telegram linking", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.append(container);
    window.localStorage.clear();
    window.sessionStorage.clear();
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

  function installBackendMock(
    challengeResponse: () => Promise<Response> = async () =>
      jsonResponse({ challenge: CHALLENGE, expiresAt: Date.now() + 10 * 60 * 1000 }, 201),
  ) {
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
      if (path === "/api/network/status" && method === "GET") {
        return jsonResponse({
          configuredNetwork: "Diana testnet",
          configuredChainId: "qorechain-diana",
          connectivity: "connected",
          verifiedChainId: "qorechain-diana",
          latestBlockHeight: "12345",
          latestBlockTime: "2026-12-01T10:20:30Z",
          lastSuccessfulCheckAt: Date.now(),
          message: null,
        });
      }
      if (path === "/api/services" && method === "GET") return jsonResponse({ services: [] });
      if (path === "/api/orders" && method === "GET") return jsonResponse({ orders: [] });
      if (path === "/api/wallet/association" && method === "GET") {
        return jsonResponse({ association: null });
      }
      if (path === "/api/telegram/link-challenges" && method === "POST") {
        return challengeResponse();
      }
      throw new Error(`Unexpected mocked request: ${method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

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

  function generateButton(): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Telegram link challenge") ||
      candidate.textContent?.includes("Generate a new challenge") ||
      candidate.textContent?.includes("Generating challenge"),
    );
    if (!button) throw new Error("Could not find the Telegram challenge button.");
    return button;
  }

  it("shows loading, then displays the command and expiry without claiming a completed link", async () => {
    let resolveChallenge!: (response: Response) => void;
    const fetchMock = installBackendMock(
      () =>
        new Promise<Response>((resolve) => {
          resolveChallenge = resolve;
        }),
    );
    await mountApp();

    await click(generateButton());
    expect(generateButton().disabled).toBe(true);
    expect(generateButton().textContent).toContain("Generating challenge");

    await act(async () => {
      resolveChallenge(
        jsonResponse({ challenge: CHALLENGE, expiresAt: Date.now() + 10 * 60 * 1000 }, 201),
      );
      await flushUi();
    });

    expect(container.textContent).toContain(`/link ${CHALLENGE}`);
    expect(container.textContent).toContain("Expires");
    expect(container.textContent).toContain("does not mean your Telegram account is linked");
    expect(container.textContent).toContain("DIANA TESTNET · CONNECTED · BLOCK 12345");
    expect(container.textContent).not.toContain("Telegram linked successfully");
    expect(container.textContent).not.toContain("t.me/");
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith("/api/telegram/link-challenges", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-csrf-token": "csrf-test-token" },
    });
  });

  it("reports an expired challenge and allows regeneration", async () => {
    installBackendMock(async () => jsonResponse({ challenge: CHALLENGE, expiresAt: Date.now() - 1 }, 201));
    await mountApp();
    await click(generateButton());
    await flushUi();

    expect(container.textContent).toContain("This challenge has expired.");
    expect(generateButton().disabled).toBe(false);
    expect(generateButton().textContent).toContain("Generate a new challenge");
  });

  it("presents rate-limit errors without displaying challenge material", async () => {
    installBackendMock(async () =>
      jsonResponse(
        { error: "Too many active Telegram link challenges. Wait for one to expire before trying again." },
        429,
      ),
    );
    await mountApp();
    await click(generateButton());

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Too many active Telegram link challenges",
    );
    expect(container.textContent).not.toContain(CHALLENGE);
  });
});
