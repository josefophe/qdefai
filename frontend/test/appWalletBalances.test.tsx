// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const qorexMocks = vi.hoisted(() => ({
  getQorexNative: vi.fn(),
  hasCapability: vi.fn(),
  qorexSignAndBroadcast: vi.fn(),
}));

vi.mock("@qorechain/qorex-types", () => qorexMocks);
vi.mock("cosmjs-types/cosmos/bank/v1beta1/tx", () => ({
  MsgSend: {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    fromPartial: vi.fn(),
    encode: vi.fn(),
  },
}));

import { DIANA_ASSETS, DIANA_CHAIN_ID } from "../../shared/dianaAssets";
import { App } from "../src/App";

const ADDRESS = "qor16ek9uz04rfefjk6synqzefaysw0gg8fphpgxes";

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

describe("mounted App wallet balances", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  let native: {
    enable: ReturnType<typeof vi.fn>;
    getKey: ReturnType<typeof vi.fn>;
    signArbitrary: ReturnType<typeof vi.fn>;
    signAndBroadcast: ReturnType<typeof vi.fn>;
  };
  const signature = {
    signatureType: "ml-dsa-87-hybrid",
    classical: {
      keyType: "secp256k1",
      publicKey: "cHVibGljLWtleQ==",
      signature: "Y2xhc3NpY2Fs",
    },
    pq: { algorithmId: 1, signature: "cG9zdC1xdWFudHVt" },
  };

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.append(container);
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    native = {
      enable: vi.fn(async () => undefined),
      getKey: vi.fn(async () => ({ bech32Address: ADDRESS })),
      signArbitrary: vi.fn(async () => signature),
      signAndBroadcast: vi.fn(),
    };
    qorexMocks.getQorexNative.mockReturnValue(native);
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
    window.history.replaceState({}, "", "/");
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

  async function clickBalances(): Promise<void> {
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Connect QoreX and authorize") ||
      candidate.textContent?.includes("Approve and connect QoreX") ||
      candidate.textContent?.includes("Refresh balances"),
    );
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error("Could not find the wallet balance action.");
    }
    await act(async () => {
      button.click();
      await flushUi();
    });
  }

  it("verifies wallet ownership, loads balances read-only, and preserves stale data on refresh error", async () => {
    let resolveFirstBalance!: (response: Response) => void;
    let balanceRequestCount = 0;
    const clipboardWriteText = vi.fn(async (_value: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: clipboardWriteText } });
    const challengeMessage = "QDefAI wallet association\nDomain: https://qdefai.example";
    const association = {
      userId: "session-user",
      address: ADDRESS,
      chainId: DIANA_CHAIN_ID,
      verifiedAt: Date.now(),
      verificationMethod: "qorex-sign-arbitrary-qoresign",
    };
    const balanceResponse = {
      chainId: DIANA_CHAIN_ID,
      address: ADDRESS,
      fetchedAt: "2026-12-02T10:00:00.000Z",
      balances: DIANA_ASSETS.map((asset, index) => ({
        ...asset,
        amountBaseUnits: ["1000000", "0", "1", "1234"][index],
      })),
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
      if (path === "/api/network/status" && method === "GET") {
        return jsonResponse({
          configuredNetwork: "Diana testnet",
          configuredChainId: DIANA_CHAIN_ID,
          connectivity: "connected",
          verifiedChainId: DIANA_CHAIN_ID,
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
      if (path === "/api/wallet/association/challenges" && method === "POST") {
        return jsonResponse({
          challengeId: "c".repeat(43),
          message: challengeMessage,
          expiresAt: Date.now() + 5 * 60 * 1000,
        }, 201);
      }
      if (path === "/api/wallet/association/complete" && method === "POST") {
        return jsonResponse({ association, telegramNotified: false });
      }
      if (path === "/api/wallet/balances" && method === "POST") {
        balanceRequestCount += 1;
        if (balanceRequestCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstBalance = resolve;
          });
        }
        return jsonResponse({ error: "Diana balances could not be retrieved completely." }, 502);
      }
      throw new Error(`Unexpected mocked request: ${method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await mountApp();

    await clickBalances();
    expect(container.textContent).toContain("Loading balances...");
    expect(native.enable).toHaveBeenCalledWith(DIANA_CHAIN_ID);
    expect(native.getKey).toHaveBeenCalledWith(DIANA_CHAIN_ID);

    await act(async () => {
      resolveFirstBalance(jsonResponse(balanceResponse));
      await flushUi();
    });
    expect(container.textContent).toContain("Current QoreX address:");
    expect(container.textContent).toContain("Verified QoreX wallet:");
    expect(container.textContent).toContain("1 QOR");
    expect(container.textContent).toContain("0 fUSD");
    expect(container.textContent).toContain("0.000000000000000001 fETH");
    expect(container.textContent).toContain("0.00001234 fBTC");
    expect(container.textContent).toContain("Last fetched:");
    expect(container.textContent).toContain(ADDRESS);
    expect(container.querySelector(".wallet-address-code")?.textContent).toBe(ADDRESS);

    const copyVerifiedAddress = container.querySelector(
      '[aria-label="Copy verified QoreX wallet address"]',
    );
    const copyCurrentAddress = container.querySelector(
      '[aria-label="Copy current QoreX address"]',
    );
    if (!(copyVerifiedAddress instanceof HTMLButtonElement) ||
        !(copyCurrentAddress instanceof HTMLButtonElement)) {
      throw new Error("Could not find both wallet address copy buttons.");
    }
    await act(async () => {
      copyVerifiedAddress.click();
      await flushUi();
    });
    expect(clipboardWriteText).toHaveBeenCalledWith(ADDRESS);
    expect(copyVerifiedAddress.textContent).toBe("Copied");
    await act(async () => {
      copyCurrentAddress.click();
      await flushUi();
    });
    expect(clipboardWriteText).toHaveBeenCalledTimes(2);

    await clickBalances();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Diana balances could not be retrieved completely.",
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The balances below are from the last successful fetch and may be stale.",
    );
    expect(container.textContent).toContain("Last successful fetch:");
    expect(container.textContent).toContain("1 QOR");
    expect(fetchMock).toHaveBeenCalledWith("/api/wallet/balances", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "csrf-test-token",
      },
      body: JSON.stringify({ address: ADDRESS }),
    });
    expect(native.signArbitrary).toHaveBeenCalledOnce();
    expect(native.signArbitrary).toHaveBeenCalledWith(
      DIANA_CHAIN_ID,
      ADDRESS,
      challengeMessage,
    );
    expect(native.signAndBroadcast).not.toHaveBeenCalled();
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("approves Telegram-first pairing only after the user connects and signs with QoreX", async () => {
    const pairingToken = "p".repeat(43);
    const challengeMessage = "QDefAI wallet association\nPurpose: Associate this wallet with your QDefAI account.";
    const association = {
      userId: "session-user",
      address: ADDRESS,
      chainId: DIANA_CHAIN_ID,
      verifiedAt: Date.now(),
      verificationMethod: "qorex-sign-arbitrary-qoresign",
    };
    const balanceResponse = {
      chainId: DIANA_CHAIN_ID,
      address: ADDRESS,
      fetchedAt: "2026-12-02T10:00:00.000Z",
      balances: DIANA_ASSETS.map((asset) => ({ ...asset, amountBaseUnits: "0" })),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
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
          configuredChainId: DIANA_CHAIN_ID,
          connectivity: "connected",
          verifiedChainId: DIANA_CHAIN_ID,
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
      if (path === "/api/telegram/pairings/inspect" && method === "POST") {
        expect(body).toEqual({ pairingToken });
        return jsonResponse({
          pairing: { telegramUserId: "7654321", expiresAt: Date.now() + 10 * 60 * 1000 },
        });
      }
      if (path === "/api/wallet/association/challenges" && method === "POST") {
        expect(body).toEqual({ address: ADDRESS, pairingToken });
        return jsonResponse({
          challengeId: "d".repeat(43),
          message: challengeMessage,
          expiresAt: Date.now() + 5 * 60 * 1000,
        }, 201);
      }
      if (path === "/api/wallet/association/complete" && method === "POST") {
        expect(body).toMatchObject({
          challengeId: "d".repeat(43),
          signature,
        });
        return jsonResponse({ association, telegramNotified: true });
      }
      if (path === "/api/wallet/balances" && method === "POST") {
        return jsonResponse(balanceResponse);
      }
      throw new Error(`Unexpected mocked request: ${method} ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", `/?telegramPair=${pairingToken}`);
    await mountApp();

    expect(container.textContent).toContain("Telegram user ID 7654321");
    expect(container.textContent).toContain("Approving links this Telegram identity");
    expect(window.location.search).toBe("");
    await clickBalances();

    expect(native.signArbitrary).toHaveBeenCalledWith(
      DIANA_CHAIN_ID,
      ADDRESS,
      challengeMessage,
    );
    expect(container.textContent).toContain(
      "Telegram is now linked to this QDefAI account and verified wallet.",
    );
    expect(container.textContent).toContain("0 QOR");
    expect(fetchMock).toHaveBeenCalledWith("/api/wallet/association/complete", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "csrf-test-token",
      },
      body: JSON.stringify({
        challengeId: "d".repeat(43),
        signature,
      }),
    });
    expect(native.signAndBroadcast).not.toHaveBeenCalled();
    expect(qorexMocks.qorexSignAndBroadcast).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });
});
