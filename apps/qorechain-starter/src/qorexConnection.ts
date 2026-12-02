import {
  discoverQorexEip1193,
  type QorexEip1193Provider,
} from "@qorechain/qorex-types";

import { assertDianaChainId } from "./dianaNetwork.js";

export type QorexWalletStatus =
  | { kind: "idle" }
  | { kind: "wallet-unavailable"; message: string }
  | { kind: "not-connected"; chainId?: number; chainIdHex?: string }
  | {
      kind: "connected";
      account: string;
      chainId: number;
      chainIdHex: string;
    }
  | {
      kind: "wrong-network";
      account?: string;
      chainId: number;
      chainIdHex: string;
    }
  | { kind: "connection-rejected"; message: string }
  | {
      kind: "account-unavailable";
      message: string;
      chainId?: number;
      chainIdHex?: string;
    }
  | { kind: "network-unavailable"; message: string; account?: string };

export interface QorexConnectionResult {
  status: QorexWalletStatus;
  provider?: QorexEip1193Provider;
}

export type QorexProviderDiscovery = () => Promise<
  QorexEip1193Provider | undefined
>;

type ParsedChainId = { chainId: number; chainIdHex: string };
type ParsedAccounts =
  | { kind: "empty" }
  | { kind: "account"; account: string }
  | { kind: "invalid" };

const discoverProvider: QorexProviderDiscovery = () =>
  discoverQorexEip1193();

function parseChainId(value: unknown): ParsedChainId | undefined {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    return undefined;
  }

  const chainId = Number.parseInt(value.slice(2), 16);
  if (!Number.isSafeInteger(chainId)) {
    return undefined;
  }

  return { chainId, chainIdHex: value.toLowerCase() };
}

function parseAccounts(value: unknown): ParsedAccounts {
  if (!Array.isArray(value)) {
    return { kind: "invalid" };
  }
  if (value.length === 0) {
    return { kind: "empty" };
  }
  if (
    !value.every(
      (account) =>
        typeof account === "string" && /^0x[0-9a-f]{40}$/i.test(account),
    )
  ) {
    return { kind: "invalid" };
  }

  const account = value[0];
  if (typeof account !== "string") {
    return { kind: "invalid" };
  }
  return { kind: "account", account };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

function isUserRejection(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 4001
  );
}

function statusFromResponses(
  accountsResponse: unknown,
  chainResponse: unknown,
): QorexWalletStatus {
  const accounts = parseAccounts(accountsResponse);
  const chain = parseChainId(chainResponse);

  if (accounts.kind === "invalid") {
    return {
      kind: "account-unavailable",
      message: "QoreX returned an invalid account response.",
      ...(chain ? { chainId: chain.chainId, chainIdHex: chain.chainIdHex } : {}),
    };
  }
  if (!chain) {
    return {
      kind: "network-unavailable",
      message: "QoreX returned a missing or malformed EVM chain ID.",
      ...(accounts.kind === "account" ? { account: accounts.account } : {}),
    };
  }
  try {
    assertDianaChainId(chain.chainIdHex);
  } catch {
    return {
      kind: "wrong-network",
      chainId: chain.chainId,
      chainIdHex: chain.chainIdHex,
      ...(accounts.kind === "account" ? { account: accounts.account } : {}),
    };
  }

  if (accounts.kind === "empty") {
    return {
      kind: "not-connected",
      chainId: chain.chainId,
      chainIdHex: chain.chainIdHex,
    };
  }

  return {
    kind: "connected",
    account: accounts.account,
    chainId: chain.chainId,
    chainIdHex: chain.chainIdHex,
  };
}

function statusFromReadErrors(
  accountsResult: PromiseSettledResult<unknown>,
  chainResult: PromiseSettledResult<unknown>,
): QorexWalletStatus {
  const chain =
    chainResult.status === "fulfilled"
      ? parseChainId(chainResult.value)
      : undefined;
  const accounts =
    accountsResult.status === "fulfilled"
      ? parseAccounts(accountsResult.value)
      : undefined;

  if (
    accountsResult.status === "rejected" ||
    accounts?.kind === "invalid"
  ) {
    return {
      kind: "account-unavailable",
      message:
        accountsResult.status === "rejected"
          ? errorMessage(
              accountsResult.reason,
              "QoreX could not return the authorized account.",
            )
          : "QoreX returned an invalid account response.",
      ...(chain ? { chainId: chain.chainId, chainIdHex: chain.chainIdHex } : {}),
    };
  }

  if (chainResult.status === "rejected" || !chain) {
    return {
      kind: "network-unavailable",
      message:
        chainResult.status === "rejected"
          ? errorMessage(
              chainResult.reason,
              "QoreX could not return the active EVM chain.",
            )
          : "QoreX returned a missing or malformed EVM chain ID.",
      ...(accounts?.kind === "account" ? { account: accounts.account } : {}),
    };
  }

  return statusFromResponses(
    accountsResult.status === "fulfilled" ? accountsResult.value : undefined,
    chain.chainIdHex,
  );
}

export async function connectQorexWallet(
  discover: QorexProviderDiscovery = discoverProvider,
): Promise<QorexConnectionResult> {
  let provider: QorexEip1193Provider | undefined;
  try {
    provider = await discover();
  } catch (error) {
    return {
      status: {
        kind: "wallet-unavailable",
        message: errorMessage(error, "QoreX provider discovery failed."),
      },
    };
  }

  if (!provider) {
    return {
      status: {
        kind: "wallet-unavailable",
        message: "No QoreX EVM provider was found.",
      },
    };
  }

  let requestedAccounts: unknown;
  try {
    requestedAccounts = await provider.request({
      method: "eth_requestAccounts",
    });
  } catch (error) {
    return {
      provider,
      status: isUserRejection(error)
        ? {
            kind: "connection-rejected",
            message: "The QoreX connection request was rejected.",
          }
        : {
            kind: "account-unavailable",
            message: errorMessage(
              error,
              "QoreX could not authorize an account.",
            ),
          },
    };
  }

  const requested = parseAccounts(requestedAccounts);
  const refreshed = await refreshQorexWallet(provider);
  if (requested.kind !== "account") {
    const chain =
      refreshed.status.kind === "connected" ||
      refreshed.status.kind === "wrong-network" ||
      refreshed.status.kind === "not-connected" ||
      refreshed.status.kind === "account-unavailable"
        ? {
            chainId: refreshed.status.chainId,
            chainIdHex: refreshed.status.chainIdHex,
          }
        : {};
    return {
      provider,
      status: {
        kind: "account-unavailable",
        message:
          requested.kind === "empty"
            ? "QoreX approved the request but returned no account."
            : "QoreX returned an invalid account response.",
        ...chain,
      },
    };
  }

  return refreshed;
}

export async function refreshQorexWallet(
  provider?: QorexEip1193Provider,
  discover: QorexProviderDiscovery = discoverProvider,
): Promise<QorexConnectionResult> {
  let activeProvider = provider;
  if (!activeProvider) {
    try {
      activeProvider = await discover();
    } catch (error) {
      return {
        status: {
          kind: "wallet-unavailable",
          message: errorMessage(error, "QoreX provider discovery failed."),
        },
      };
    }
  }

  if (!activeProvider) {
    return {
      status: {
        kind: "wallet-unavailable",
        message: "No QoreX EVM provider was found.",
      },
    };
  }

  const [accountsResult, chainResult] = await Promise.allSettled([
    activeProvider.request({ method: "eth_accounts" }),
    activeProvider.request({ method: "eth_chainId" }),
  ]);

  if (
    accountsResult.status === "rejected" ||
    chainResult.status === "rejected"
  ) {
    return {
      provider: activeProvider,
      status: statusFromReadErrors(accountsResult, chainResult),
    };
  }

  return {
    provider: activeProvider,
    status: statusFromResponses(accountsResult.value, chainResult.value),
  };
}

export function watchQorexWallet(
  provider: QorexEip1193Provider,
  onStatus: (status: QorexWalletStatus) => void,
): () => void {
  let active = true;
  const refresh = () => {
    void refreshQorexWallet(provider).then(({ status }) => {
      if (active) {
        onStatus(status);
      }
    });
  };
  const onAccountsChanged = (accounts: unknown) => {
    if (Array.isArray(accounts) && accounts.length === 0) {
      onStatus({ kind: "not-connected" });
    }
    refresh();
  };
  const onChainChanged = () => refresh();
  const onConnect = () => refresh();

  provider.on("accountsChanged", onAccountsChanged);
  provider.on("chainChanged", onChainChanged);
  provider.on("connect", onConnect);

  const browserWindow = typeof window === "undefined" ? undefined : window;
  browserWindow?.addEventListener("qorex_keystorechange", refresh);

  return () => {
    active = false;
    provider.removeListener("accountsChanged", onAccountsChanged);
    provider.removeListener("chainChanged", onChainChanged);
    provider.removeListener("connect", onConnect);
    browserWindow?.removeEventListener("qorex_keystorechange", refresh);
  };
}
