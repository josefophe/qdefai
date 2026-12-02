import assert from "node:assert/strict";
import test from "node:test";

import type {
  QorexEip1193Provider,
  Eip1193RequestArguments,
} from "@qorechain/qorex-types";

import {
  connectQorexWallet,
  refreshQorexWallet,
  watchQorexWallet,
  type QorexProviderDiscovery,
  type QorexWalletStatus,
} from "./qorexConnection.js";

const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const OTHER_ACCOUNT = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const READ_METHODS = new Set([
  "eth_accounts",
  "eth_chainId",
  "eth_requestAccounts",
]);

class MockQorexProvider implements QorexEip1193Provider {
  readonly isQoreX = true as const;
  requests: string[] = [];
  accounts: unknown = [ACCOUNT];
  requestedAccounts: unknown = [ACCOUNT];
  chainId: unknown = "0x2648";
  requestErrors = new Map<string, unknown>();
  listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  async request(args: Eip1193RequestArguments): Promise<unknown> {
    this.requests.push(args.method);
    if (!READ_METHODS.has(args.method)) {
      throw new Error(`Unexpected wallet method: ${args.method}`);
    }
    if (this.requestErrors.has(args.method)) {
      throw this.requestErrors.get(args.method);
    }
    if (args.method === "eth_requestAccounts") {
      return this.requestedAccounts;
    }
    if (args.method === "eth_accounts") {
      return this.accounts;
    }
    return this.chainId;
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  removeListener(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

function discovery(provider?: QorexEip1193Provider): QorexProviderDiscovery {
  return async () => provider;
}

function assertOnlyReadMethods(provider: MockQorexProvider): void {
  assert.ok(provider.requests.every((method) => READ_METHODS.has(method)));
}

async function settleEventUpdates(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

test("reports provider unavailable without making provider requests", async () => {
  const result = await refreshQorexWallet(undefined, discovery());
  assert.equal(result.status.kind, "wallet-unavailable");
});

test("connects explicitly and confirms Diana through read-only RPC methods", async () => {
  const provider = new MockQorexProvider();
  const result = await connectQorexWallet(discovery(provider));

  assert.equal(result.status.kind, "connected");
  if (result.status.kind === "connected") {
    assert.equal(result.status.account, ACCOUNT);
    assert.equal(result.status.chainId, 9800);
    assert.equal(result.status.chainIdHex, "0x2648");
  }
  assert.deepEqual(provider.requests, [
    "eth_requestAccounts",
    "eth_accounts",
    "eth_chainId",
  ]);
  assertOnlyReadMethods(provider);
});

test("reports user rejection without signing or additional requests", async () => {
  const provider = new MockQorexProvider();
  provider.requestErrors.set("eth_requestAccounts", {
    code: 4001,
    message: "User rejected",
  });
  const result = await connectQorexWallet(discovery(provider));

  assert.equal(result.status.kind, "connection-rejected");
  assert.deepEqual(provider.requests, ["eth_requestAccounts"]);
  assertOnlyReadMethods(provider);
});

test("treats an empty authorized account list as not connected", async () => {
  const provider = new MockQorexProvider();
  provider.accounts = [];
  const result = await refreshQorexWallet(provider);

  assert.deepEqual(result.status, {
    kind: "not-connected",
    chainId: 9800,
    chainIdHex: "0x2648",
  });
  assertOnlyReadMethods(provider);
});

test("rejects malformed account responses", async () => {
  const provider = new MockQorexProvider();
  provider.accounts = ["not-an-address"];
  const result = await refreshQorexWallet(provider);

  assert.equal(result.status.kind, "account-unavailable");
  assertOnlyReadMethods(provider);
});

test("accepts Diana chain ID 9800 and rejects mainnet chain ID 9801", async () => {
  const diana = new MockQorexProvider();
  const dianaResult = await refreshQorexWallet(diana);
  assert.equal(dianaResult.status.kind, "connected");

  const mainnet = new MockQorexProvider();
  mainnet.chainId = "0x2649";
  const mainnetResult = await refreshQorexWallet(mainnet);
  assert.equal(mainnetResult.status.kind, "wrong-network");
  if (mainnetResult.status.kind === "wrong-network") {
    assert.equal(mainnetResult.status.chainId, 9801);
    assert.equal(mainnetResult.status.account, ACCOUNT);
  }
  assertOnlyReadMethods(diana);
  assertOnlyReadMethods(mainnet);
});

test("treats malformed chain IDs as unavailable, not as a valid network", async () => {
  for (const chainId of ["0xZZ", undefined, "9800"]) {
    const provider = new MockQorexProvider();
    provider.chainId = chainId;
    const result = await refreshQorexWallet(provider);

    assert.equal(result.status.kind, "network-unavailable");
    assertOnlyReadMethods(provider);
  }
});

test("surfaces account and chain RPC errors", async () => {
  const accountFailure = new MockQorexProvider();
  accountFailure.requestErrors.set("eth_accounts", new Error("account RPC failed"));
  const accountResult = await refreshQorexWallet(accountFailure);
  assert.equal(accountResult.status.kind, "account-unavailable");

  const chainFailure = new MockQorexProvider();
  chainFailure.requestErrors.set("eth_chainId", new Error("chain RPC failed"));
  const chainResult = await refreshQorexWallet(chainFailure);
  assert.equal(chainResult.status.kind, "network-unavailable");
  if (chainResult.status.kind === "network-unavailable") {
    assert.equal(chainResult.status.account, ACCOUNT);
  }
  assertOnlyReadMethods(accountFailure);
  assertOnlyReadMethods(chainFailure);
});

test("updates account state on changes and clears it when accounts become empty", async () => {
  const provider = new MockQorexProvider();
  const states: QorexWalletStatus[] = [];
  const stop = watchQorexWallet(provider, (status) => states.push(status));

  provider.accounts = [OTHER_ACCOUNT];
  provider.emit("accountsChanged", [OTHER_ACCOUNT]);
  await settleEventUpdates();
  const connectedState = states.at(-1);
  assert.equal(connectedState?.kind, "connected");
  assert.equal(
    connectedState?.kind === "connected" ? connectedState.account : undefined,
    OTHER_ACCOUNT,
  );

  provider.accounts = [];
  provider.emit("accountsChanged", []);
  assert.equal(states.at(-1)?.kind, "not-connected");
  await settleEventUpdates();
  assert.equal(states.at(-1)?.kind, "not-connected");

  stop();
  assertOnlyReadMethods(provider);
});

test("rechecks the active chain when QoreX emits a chain change", async () => {
  const provider = new MockQorexProvider();
  const states: QorexWalletStatus[] = [];
  const stop = watchQorexWallet(provider, (status) => states.push(status));

  provider.chainId = "0x2649";
  provider.emit("chainChanged", "0x2649");
  await settleEventUpdates();

  assert.equal(states.at(-1)?.kind, "wrong-network");
  stop();
  assertOnlyReadMethods(provider);
});

test("manual refresh supports the in-app browser when account and chain events are absent", async () => {
  const provider = new MockQorexProvider();
  const states: QorexWalletStatus[] = [];
  const stop = watchQorexWallet(provider, (status) => states.push(status));

  provider.chainId = "0x2649";
  const result = await refreshQorexWallet(provider);
  states.push(result.status);

  assert.equal(states.at(-1)?.kind, "wrong-network");
  stop();
  assertOnlyReadMethods(provider);
});

test("a successful connection with no returned account is not marked connected", async () => {
  const provider = new MockQorexProvider();
  provider.requestedAccounts = [];
  provider.accounts = [];
  const result = await connectQorexWallet(discovery(provider));

  assert.equal(result.status.kind, "account-unavailable");
  assertOnlyReadMethods(provider);
});
